// 零依赖的上下文占用辅助：启发式 token 估算、模型能力归一化、
// prompt-too-long / 拒绝形状归因、安全错误细节与 [1m] 模型 id 处理。
// 所有函数保持纯函数，便于单测；不访问网络、不读运行时状态。

const CJK = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const EMOJI = /[\u{1f300}-\u{1faff}\u{2600}-\u{27bf}]/u;
const SAFE_SCALAR = /[A-Za-z0-9]/;

function textTokens(text) {
  let n = 0;
  const s = String(text ?? '');
  for (const ch of s) {
    if (CJK.test(ch)) n += 1;
    else if (EMOJI.test(ch)) n += 1;
    else if (SAFE_SCALAR.test(ch)) n += 0.25;
    else n += 0.2;
  }
  return n;
}

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 媒体/文件 part 没有精确 token 定义，给保守占位值，避免把这些内容算成 0。
function partTokens(p) {
  if (typeof p === 'string') return textTokens(p);
  if (!plain(p)) return 0;
  if (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image') return 85 + textTokens(p.image_url || p.url || '');
  if (p.type === 'file' || p.type === 'input_file') {
    const f = p.file || {};
    return 32 + textTokens(f.filename || p.filename || '') + textTokens(f.file_data || p.file_data || '');
  }
  if (typeof p.text === 'string') return textTokens(p.text);
  if (typeof p.content === 'string') return textTokens(p.content);
  return 0;
}

function contentTokens(content) {
  if (Array.isArray(content)) return content.reduce((n, p) => n + partTokens(p), 0);
  if (typeof content === 'string') return textTokens(content);
  return 0;
}

/**
 * 零依赖启发式输入 token 估算。只用于客户端上下文占用显示与粗估，
 * 不能替代上游计费 usage。
 */
export function estimateTokens(input) {
  if (input === undefined || input === null) return 0;
  if (typeof input === 'string' || Array.isArray(input)) return Math.ceil(contentTokens(input));

  let n = 0;
  if (typeof input.system === 'string' || Array.isArray(input.system)) n += contentTokens(input.system);
  if (typeof input.instructions === 'string') n += textTokens(input.instructions);
  if (Array.isArray(input.input)) n += input.input.reduce((sum, item) => sum + contentTokens(item?.content), 0);
  if (Array.isArray(input.messages)) {
    for (const m of input.messages) {
      if (!plain(m)) continue;
      n += 4; // 每条消息的角色与分隔符开销
      n += contentTokens(m.content);
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) n += 8 + textTokens(tc?.function?.name) + textTokens(tc?.function?.arguments);
      }
      if (m.tool_call_id) n += 4;
    }
  }
  if (Array.isArray(input.tools)) {
    for (const t of input.tools) n += 12 + textTokens(JSON.stringify(t));
  }
  return Math.ceil(n);
}

// ---- 模型能力元数据 -------------------------------------------------------

const positive = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

export function normalizeModelMeta(raw) {
  if (!plain(raw)) return null;
  const contextWindow = positive(raw.context_window ?? raw.contextWindow ?? raw.maxInputTokens);
  const maxOutputTokens = positive(raw.max_output_tokens ?? raw.maxOutputTokens ?? raw.maxOutputTokens);
  const rawEfforts = raw.reasoning_efforts ?? raw.reasoningEfforts ?? raw.efforts;
  const efforts = Array.isArray(rawEfforts)
    ? [...new Set(rawEfforts.filter((e) => typeof e === 'string' && e).map((e) => String(e).toLowerCase()))]
    : [];
  const meta = {};
  if (contextWindow) meta.context_window = contextWindow;
  if (maxOutputTokens) meta.max_output_tokens = maxOutputTokens;
  if (efforts.length) meta.reasoning_efforts = efforts;
  if (typeof raw.source === 'string' && raw.source) meta.source = raw.source;
  return Object.keys(meta).length ? meta : null;
}

export function stripModelSuffix(model) {
  return typeof model === 'string' ? model.replace(/\[1m\]$/i, '') : model;
}

export function advertiseModelId(model, enabled) {
  return enabled && typeof model === 'string' && /\[1m\]$/i.test(model) === false ? `${model}[1m]` : model;
}

// ---- 错误解析 -------------------------------------------------------------

/** 上游上下文超限：只在明确写出上限时返回，避免把普通 400 误判。 */
export function parseContextLimit(status, text) {
  if (status !== 400 && status !== 413) return null;
  const s = String(text ?? '');
  let body = {};
  try { body = JSON.parse(s); } catch {}
  const msg = typeof body?.error?.message === 'string' ? body.error.message : s;
  const code = body?.error?.code ?? body?.code;
  const isContextCode = /context_length_exceeded|request_too_large|prompt_too_long/i.test(String(code ?? ''));
  const usedMatch = msg.match(/(?:prompt|input|context)\s*(?:is\s*)?too long:\s*(\d+)\s*>\s*(\d+)/i)
    || msg.match(/(\d+)\s*(?:input|prompt)\s*tokens?\s*>?\s*(?:exceeds?\s*)?(\d+)/i);
  const limitMatch = msg.match(/(?:maximum|max(?:imum)?\s*context\s*length|context\s*(?:window|length))\s*(?:is|of|:)?\s*(\d{3,})/i)
    || msg.match(/>\s*(\d{3,})/);
  const limit = usedMatch ? Number(usedMatch[2]) : (limitMatch ? Number(limitMatch[1]) : undefined);
  if (!Number.isFinite(limit) || limit < 100) return null;
  if (!isContextCode && !/context|too long|maximum/i.test(msg)) return null;
  return { used: usedMatch ? Number(usedMatch[1]) : undefined, limit };
}

/** 上游对请求形状的明确拒绝；11128/11159 由调用方先排除。 */
export function classifyRefusalShape(status, text) {
  if (status !== 400) return null;
  const s = String(text ?? '');
  if (/11128|unapproved channel|invalid signature|11159/i.test(s)) return null;
  const tests = [
    [/output_config|per-message effort/i, 'output_config'],
    [/thinking\.?display|display.*(?:unsupported|not supported)/i, 'thinking_display'],
    [/safeguards/i, 'safeguards'],
    [/tool_reference|deferred_tool|tool_definition/i, 'deferred_tools'],
    [/image_url|multimodal|vision.*not supported|image.*not supported/i, 'media'],
    [/input_schema|tool parameters|function call parameters|invalid function call parameters/i, 'tool_schema'],
    [/messages\.\d+\.content|system (?:role|message).*not supported/i, 'inner_system'],
  ];
  for (const [re, shape] of tests) if (re.test(s)) return shape;
  return null;
}

/** 只保留可安全回显的字段；正文/凭据/完整上游响应一律不返回。 */
export function safeErrorDetails(text, { enabled = true } = {}) {
  if (!enabled) return {};
  const s = String(text ?? '');
  let body = {};
  try { body = JSON.parse(s); } catch {}
  const pick = (v, max = 80) => {
    if (typeof v !== 'string' && typeof v !== 'number') return undefined;
    const out = String(v).replace(/https?:\/\/\S+/g, '[url]').slice(0, max);
    return out || undefined;
  };
  const out = {
    request_id: pick(body?.requestId ?? body?.request_id ?? body?.error?.requestId ?? body?.error?.request_id),
    param: pick(body?.param ?? body?.error?.param, 60),
    code: pick(body?.code ?? body?.error?.code ?? body?.extError?.code, 40),
    message: pick(body?.msg ?? body?.error?.message ?? body?.extError?.msg, 200),
  };
  for (const [k, v] of Object.entries(out)) if (v === undefined) delete out[k];
  return out;
}

// ---- 拒绝形状降级 ---------------------------------------------------------

function stripContent(content, shape) {
  if (Array.isArray(content)) {
    return content.filter((p) => {
      if (shape === 'media' && plain(p) && (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image')) return false;
      if (shape === 'deferred_tools' && plain(p) && /^(tool_reference|tool_definition|tool_addition|tool_removal)$/.test(p.type || '')) return false;
      return true;
    }).map((p) => (shape === 'deferred_tools' && plain(p) && Array.isArray(p.content)
      ? { ...p, content: stripContent(p.content, shape) }
      : p));
  }
  return content;
}

/** 已记住上游拒收该形状时，出站前做最小降级；不改变调用方对象。 */
export function stripRefusalShape(payload, shape) {
  if (!plain(payload) || !shape) return payload;
  const out = { ...payload };
  if (shape === 'output_config') {
    delete out.output_config;
    if (Array.isArray(out.messages)) out.messages = out.messages.map((m) => {
      if (!plain(m) || !plain(m.output_config)) return m;
      const copy = { ...m };
      delete copy.output_config;
      return copy;
    });
  }
  if (shape === 'thinking_display' && plain(out.thinking)) {
    out.thinking = { ...out.thinking };
    delete out.thinking.display;
  }
  if (shape === 'safeguards') delete out.safeguards;
  if (shape === 'inner_system' && Array.isArray(out.messages)) {
    let first = true;
    out.messages = out.messages.map((m) => {
      if (!plain(m) || m.role !== 'system') return m;
      if (first) { first = false; return m; }
      return { role: 'user', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') };
    });
  }
  if ((shape === 'media' || shape === 'deferred_tools') && Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => (plain(m) ? { ...m, content: stripContent(m.content, shape) } : m));
  }
  if (shape === 'deferred_tools' && Array.isArray(out.tools)) {
    out.tools = out.tools.map((t) => {
      if (!plain(t)) return t;
      const copy = { ...t };
      delete copy.defer_loading;
      return copy;
    });
  }
  if (shape === 'tool_schema' && Array.isArray(out.tools)) {
    out.tools = out.tools.map((t) => (plain(t) && plain(t.function)
      ? { ...t, function: { ...t.function, parameters: { type: 'object', properties: {} } } }
      : t));
  }
  return out;
}
