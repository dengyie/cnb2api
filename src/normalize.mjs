// 通用出站规范化：把各类 OpenAI 兼容客户端的变体收敛成上游能吃的形式。
// 纯函数模块，刻意不读 config：anthropic.mjs / proxy.mjs 共用，单元测试无需 env。

const PRIMITIVES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);
const MAX_DEPTH = 32;

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

// JSON Schema 里常见的几种上游不认的形状，逐项收敛：
//   根 union（无 type）→ object + 合并字段；tuple items → anyOf；
//   enum 推类型 / 空 enum 删除；pattern 的 \0 → \u0000；
//   boolean schema → {} / {"not":{}}；非法 type/required 剔除。
export function normalizeSchema(schema, seen = new WeakSet(), depth = 0) {
  if (typeof schema === 'boolean') return schema ? {} : { not: {} };
  if (!plain(schema) || depth > MAX_DEPTH || seen.has(schema)) return {};
  seen.add(schema);
  const out = { ...schema };

  // 根 union 必须先处理：后面 tuple items 会新增 anyOf，不能被这里再摊平一次。
  if (!out.type && (Array.isArray(out.anyOf) || Array.isArray(out.oneOf) || Array.isArray(out.allOf))) {
    const props = {};
    const required = new Set();
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      for (const opt of Array.isArray(out[key]) ? out[key] : []) {
        if (!plain(opt)) continue;
        for (const [name, s] of Object.entries(plain(opt.properties) ? opt.properties : {})) {
          props[name] = normalizeSchema(s, seen, depth + 1);
        }
        if (Array.isArray(opt.required)) {
          for (const r of opt.required) if (typeof r === 'string') required.add(r);
        }
      }
    }
    out.type = 'object';
    if (Object.keys(props).length) out.properties = props;
    if (required.size) out.required = [...required];
    delete out.anyOf;
    delete out.oneOf;
    delete out.allOf;
  }

  if (typeof out.type === 'string') {
    const t = out.type.toLowerCase();
    out.type = PRIMITIVES.has(t) ? t : undefined;
    if (!out.type) delete out.type;
  } else if (Array.isArray(out.type)) {
    const types = out.type.filter((t) => typeof t === 'string' && PRIMITIVES.has(t.toLowerCase())).map((t) => t.toLowerCase());
    if (types.length) out.type = types;
    else delete out.type;
  }

  if (typeof out.pattern === 'string') out.pattern = out.pattern.replace(/\\0/g, '\\u0000');

  if (Array.isArray(out.items)) {
    out.items = out.items.map((s) => normalizeSchema(s, seen, depth + 1));
    out.anyOf = [...(Array.isArray(out.anyOf) ? out.anyOf : []), ...out.items];
    delete out.items;
  } else if (plain(out.items)) {
    out.items = normalizeSchema(out.items, seen, depth + 1);
  }

  if (Array.isArray(out.enum)) {
    if (!out.enum.length) {
      delete out.enum;
    } else if (!out.type) {
      const types = [...new Set(out.enum.map(typeOf))];
      if (types.length === 1) {
        out.type = types[0];
      } else {
        out.anyOf = [...(Array.isArray(out.anyOf) ? out.anyOf : []), ...types.map((t) => ({ type: t, enum: out.enum.filter((v) => typeOf(v) === t) }))];
        delete out.enum;
      }
    }
  }

  if (plain(out.properties)) {
    for (const [k, v] of Object.entries(out.properties)) out.properties[k] = normalizeSchema(v, seen, depth + 1);
  }
  if (plain(out.additionalProperties)) out.additionalProperties = normalizeSchema(out.additionalProperties, seen, depth + 1);
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(out[key])) out[key] = out[key].map((s) => normalizeSchema(s, seen, depth + 1));
  }
  for (const key of ['$defs', 'definitions']) {
    if (plain(out[key])) {
      for (const [k, v] of Object.entries(out[key])) out[key][k] = normalizeSchema(v, seen, depth + 1);
    }
  }
  if ('required' in out && (!Array.isArray(out.required) || !out.required.every((r) => typeof r === 'string'))) delete out.required;

  seen.delete(schema);
  return out;
}

// Responses function tool → chat function tool；非 function 工具（如内置检索）跳过。
export function toChatTool(t) {
  if (!plain(t) || t.type !== 'function' || typeof t.name !== 'string' || !t.name) return null;
  return {
    type: 'function',
    function: {
      name: t.name,
      description: typeof t.description === 'string' ? t.description : '',
      parameters: plain(t.parameters) ? normalizeSchema(t.parameters) : { type: 'object' },
    },
  };
}

export function normalizeTools(tools, { renameNames = false } = {}) {
  if (!Array.isArray(tools)) return { tools: undefined, nameMap: {} };
  const nameMap = {};
  const out = tools.map((t) => {
    if (!plain(t)) return t;
    const n = { ...t };
    if (n.type === 'function' && plain(n.function)) {
      const f = { ...n.function };
      if ('parameters' in f) f.parameters = normalizeSchema(f.parameters);
      if (renameNames && typeof f.name === 'string') {
        const safe = f.name.replace(/[^A-Za-z0-9_-]/g, '_');
        if (safe !== f.name) {
          nameMap[safe] = f.name;
          f.name = safe;
        }
      }
      n.function = f;
    }
    return n;
  });
  return { tools: out, nameMap };
}

export function mapToolName(name, nameMap = {}) {
  return typeof name === 'string' && Object.hasOwn(nameMap, name) ? nameMap[name] : name;
}

// 改名只在出站生效，回包要把模型调用的工具名换回客户端原名。
export function restoreToolNames(value, nameMap = {}) {
  if (!value || typeof value !== 'object' || !Object.keys(nameMap).length) return value;
  if (Array.isArray(value)) return value.map((v) => restoreToolNames(v, nameMap));
  const out = { ...value };
  if (Array.isArray(out.tool_calls)) {
    out.tool_calls = out.tool_calls.map((tc) => {
      if (!plain(tc) || !plain(tc.function)) return tc;
      return { ...tc, function: { ...tc.function, name: mapToolName(tc.function.name, nameMap) } };
    });
  }
  for (const [key, v] of Object.entries(out)) {
    if (key === 'tool_calls' || !v || typeof v !== 'object') continue;
    out[key] = restoreToolNames(v, nameMap);
  }
  return out;
}

import { normalizeReasoningField as canonicalReasoning, applyToolIdSafety } from './anthropic-shapes.mjs';

// 入站前的形状归一化。不改动调用方传入的对象；高风险改名由调用方显式开启。
export function normalizeOutbound(payload, {
  normalizeTools: doTools = true,
  renameToolNames = false,
  reasoningField = true,
  toolIdSafe = true,
} = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { payload, nameMap: {}, idMap: new Map() };
  const out = { ...payload };
  let nameMap = {};
  const idMap = new Map();

  if (doTools && Array.isArray(out.tools)) {
    const r = normalizeTools(out.tools, { renameNames: renameToolNames });
    out.tools = r.tools;
    nameMap = r.nameMap;
  }
  if (doTools && plain(out.tool_choice)) {
    const tc = out.tool_choice;
    const name = tc.name || tc.function?.name;
    if ((tc.type === 'tool' || tc.type === 'function') && typeof name === 'string') {
      out.tool_choice = { type: 'function', function: { name } };
    } else {
      out.tool_choice = 'auto';
    }
  }
  // thinking policy 优先认 max_completion_tokens；统一成 max_tokens 后它仍会抬预算。
  if (out.max_completion_tokens !== undefined && out.max_tokens === undefined) {
    out.max_tokens = out.max_completion_tokens;
    delete out.max_completion_tokens;
  }
  if (Array.isArray(out.messages)) {
    // WorkBuddy/CodeBuddy 上游只认 reasoning，reasoning_content / reasoning_details 会被丢弃。
    out.messages = canonicalReasoning(out.messages, { enabled: reasoningField });
    if (doTools) {
      out.messages = out.messages.map((m) => {
        if (!plain(m) || m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) return m;
        if (m.content === undefined || m.content === null || m.content === '') return { ...m, content: ' ' };
        return m;
      });
    }
    out.messages = applyToolIdSafety(out.messages, idMap, { enabled: toolIdSafe });
  }
  return { payload: out, nameMap, idMap };
}
