// 三协议共享的纯转换层：媒体块、工具配对、工具 ID、reasoning 字段、空增量、
// effort/display、usage 与 stop_reason 归一化。无状态、无 IO，可独立单测。
// 规则来源：magpie internal/gateway/anthropic.go 与 WorkBuddy provider 插件。
import { effortForBudget } from './thinking.mjs';

const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ID_MAP = 512;
const SYNTHETIC_RESULT = '[The result of this tool call is unavailable: the turn was interrupted.]';

// ---- 媒体与内容块 ---------------------------------------------------------

export function anthropicBlockParts(block, { media = true } = {}) {
  if (!plain(block)) return [];
  switch (block.type) {
    case 'text':
      return [{ type: 'text', text: typeof block.text === 'string' ? block.text : '' }];
    case 'image': {
      const src = block.source;
      if (!media || !plain(src)) return [{ type: 'text', text: '[image: unsupported source]' }];
      if (src.type === 'base64' && src.data) {
        return [{ type: 'image_url', image_url: { url: `data:${src.media_type || 'image/png'};base64,${src.data}` } }];
      }
      if (src.type === 'url' && src.url) return [{ type: 'image_url', image_url: { url: String(src.url) } }];
      return [{ type: 'text', text: '[image: unsupported source]' }];
    }
    case 'document': {
      const src = block.source;
      if (!plain(src)) return [];
      if (src.type === 'text' && typeof (src.data ?? src.text) === 'string') {
        return [{ type: 'text', text: String(src.data ?? src.text) }];
      }
      // 上游 chat 端点没有通用文件 part；不伪造类型，只保留来源说明，避免静默丢块。
      const kind = src.media_type || 'unknown';
      return [{ type: 'text', text: `[document: ${kind}, ${src.type || 'unknown'} source]` }];
    }
    case 'video': {
      const src = block.source;
      const kind = src?.media_type || 'video/mp4';
      return [{ type: 'text', text: `[video: ${kind}, ${src?.type || 'unknown'} source]` }];
    }
    default:
      return [{ type: 'text', text: `[${block.type || 'unknown'} block]` }];
  }
}

export function responsesPart(part, { media = true } = {}) {
  if (!plain(part)) return null;
  switch (part.type) {
    case 'text':
    case 'input_text':
    case 'output_text':
    case 'refusal':
      return { type: 'text', text: typeof part.text === 'string' ? part.text : '' };
    case 'input_image': {
      if (!media) return null;
      let url = '';
      if (typeof part.image_url === 'string') url = part.image_url;
      else if (plain(part.source)) {
        if (part.source.type === 'base64' && part.source.data) {
          url = `data:${part.source.media_type || 'image/png'};base64,${part.source.data}`;
        } else if (part.source.type === 'url' && part.source.url) url = String(part.source.url);
      }
      return url ? { type: 'image_url', image_url: { url } } : null;
    }
    case 'image_url': {
      if (!media) return null;
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      return url ? { type: 'image_url', image_url: { url: String(url), ...(part.image_url?.detail ? { detail: part.image_url.detail } : {}) } } : null;
    }
    case 'input_file': {
      if (!media) return null;
      // chat 端点没有 Responses 的 input_file part：有内联数据时按 file part 尽力转发，
      // 只有 file_id 时退化为引用文本，不伪造 base64 内容。
      const file = plain(part.file) ? part.file : part;
      if (file.file_data || file.data) {
        return { type: 'file', file: { filename: file.filename || 'file', file_data: file.file_data || file.data } };
      }
      const ref = file.file_id || file.filename || 'unknown';
      return { type: 'text', text: `[file: ${ref}]` };
    }
    default:
      return null;
  }
}

export function joinContent(parts) {
  // 相邻文本片合并：纯文本消息仍回字符串（兼容既有客户端与测试），
  // 只有真的夹着媒体片时才返回多段 content 数组。
  const list = [];
  for (const p of (parts || []).filter(Boolean)) {
    if (p?.type === 'text' && list.length && list.at(-1)?.type === 'text') {
      list[list.length - 1] = { type: 'text', text: list.at(-1).text + (p.text || '') };
    } else list.push(p);
  }
  if (!list.length) return '';
  if (list.length === 1 && list[0].type === 'text') return list[0].text;
  return list;
}

// ---- 工具配对与 ID --------------------------------------------------------

export function repairToolPairing(messages, { enabled = true } = {}) {
  if (!enabled || !Array.isArray(messages)) return messages;
  const out = [];
  const open = new Set();
  const seen = new Set();
  const flushOpen = () => {
    for (const id of open) out.push({ role: 'tool', tool_call_id: id, content: SYNTHETIC_RESULT });
    open.clear();
  };
  for (const m of messages) {
    if (!plain(m)) continue;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) if (tc?.id) open.add(tc.id);
      out.push(m);
      continue;
    }
    if (m.role === 'tool') {
      const id = m.tool_call_id;
      if (id && seen.has(id)) continue; // 重复结果直接丢弃
      if (!id || !open.has(id)) {
        // 孤儿结果在 Anthropic 侧本就是文本块，降级为 user 文本保序；
        // 降级前先补齐更早的未应答调用，避免合成结果掉到文本之后。
        flushOpen();
        out.push({ role: 'user', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') });
        continue;
      }
      seen.add(id);
      open.delete(id);
      out.push(m);
      continue;
    }
    // 新轮用户消息开始前，补齐上一轮未应答的工具调用。
    if (m.role === 'user' && open.size) flushOpen();
    // assistant 的纯文本若紧跟在工具调用之后，合并到调用前的正文里。
    const prev = out.at(-1);
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content
      && plain(prev) && prev.role === 'assistant' && Array.isArray(prev.tool_calls) && prev.tool_calls.length) {
      out[out.length - 1] = { ...prev, content: m.content + (typeof prev.content === 'string' ? prev.content : '') };
      continue;
    }
    out.push(m);
  }
  flushOpen();
  return out;
}

export function safeToolId(id, idMap, { enabled = true } = {}) {
  const s = typeof id === 'string' ? id : String(id ?? '');
  if (!enabled || SAFE_ID.test(s)) return s;
  const encoded = `mp_${Buffer.from(s).toString('base64url')}`;
  if (idMap instanceof Map && idMap.size < MAX_ID_MAP && !idMap.has(encoded)) idMap.set(encoded, s);
  return encoded;
}

export function restoreToolId(id, idMap) {
  if (typeof id !== 'string' || !(idMap instanceof Map)) return id;
  return idMap.get(id) || id;
}

export function applyToolIdSafety(messages, idMap, { enabled = true } = {}) {
  if (!enabled || !Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m) => {
    if (!plain(m)) return m;
    let next = m;
    if (m.tool_call_id !== undefined) {
      const id = safeToolId(m.tool_call_id, idMap, { enabled });
      if (id !== m.tool_call_id) { next = { ...next, tool_call_id: id }; changed = true; }
    }
    if (Array.isArray(m.tool_calls)) {
      const calls = m.tool_calls.map((tc) => {
        if (!plain(tc) || tc.id === undefined) return tc;
        const id = safeToolId(tc.id, idMap, { enabled });
        return id === tc.id ? tc : { ...tc, id };
      });
      if (calls.some((tc, i) => tc !== m.tool_calls[i])) { next = { ...next, tool_calls: calls }; changed = true; }
    }
    return next;
  });
  return changed ? out : messages;
}

export function restoreToolIds(value, idMap) {
  if (!value || typeof value !== 'object' || !(idMap instanceof Map)) return value;
  if (Array.isArray(value)) return value.map((v) => restoreToolIds(v, idMap));
  const out = { ...value };
  for (const [key, v] of Object.entries(out)) {
    if ((key === 'tool_call_id' || key === 'call_id') && typeof v === 'string') {
      out[key] = restoreToolId(v, idMap);
    } else if (Array.isArray(v)) {
      out[key] = v.map((item) => {
        if (!plain(item)) return restoreToolIds(item, idMap);
        return item.id === undefined ? restoreToolIds(item, idMap) : { ...item, id: restoreToolId(item.id, idMap) };
      });
    } else if (v && typeof v === 'object') {
      out[key] = restoreToolIds(v, idMap);
    }
  }
  return out;
}

// ---- reasoning 字段与空增量 ----------------------------------------------

export function normalizeReasoningField(messages, { enabled = true } = {}) {
  if (!enabled || !Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!plain(m) || m.role !== 'assistant') return m;
    const parts = [];
    if (typeof m.reasoning_content === 'string' && m.reasoning_content) parts.push(m.reasoning_content);
    const rd = m.reasoning_details;
    if (typeof rd === 'string' && rd) parts.push(rd);
    else if (Array.isArray(rd)) for (const d of rd) {
      if (typeof d === 'string') parts.push(d);
      else if (plain(d) && typeof d.text === 'string' && d.text) parts.push(d.text);
    }
    else if (plain(rd) && typeof rd.text === 'string' && rd.text) parts.push(rd.text);
    if (!parts.length) return m;
    const reasoning = parts.join('');
    if (m.reasoning === reasoning && m.reasoning_content === undefined && m.reasoning_details === undefined) return m;
    const { reasoning_content, reasoning_details, ...rest } = m;
    return { ...rest, reasoning };
  });
}

export function stripEmptyToolCalls(chunk, { enabled = true } = {}) {
  if (!enabled || !plain(chunk) || !Array.isArray(chunk.choices)) return chunk;
  let changed = false;
  const choices = chunk.choices.map((choice) => {
    const d = choice?.delta;
    if (!plain(d) || !Array.isArray(d.tool_calls) || d.tool_calls.length) return choice;
    const { tool_calls, ...rest } = d;
    changed = true;
    return { ...choice, delta: rest };
  });
  return changed ? { ...chunk, choices } : chunk;
}

// ---- thinking / effort / display -----------------------------------------

export function normalizeEffort(effort) {
  if (typeof effort !== 'string') return undefined;
  const v = effort.toLowerCase();
  if (v === 'minimal') return 'none';
  if (v === 'xhigh') return 'high'; // CNB/CodeBuddy 上游不认 xhigh
  return ['none', 'low', 'medium', 'high'].includes(v) ? v : undefined;
}

export function resolveEffort(body, messages) {
  // magpie：budget_tokens 折算 → 顶层 output_config → 最后一条消息的 output_config。
  let effort;
  if (Array.isArray(messages)) {
    for (const m of messages) {
      const e = plain(m?.output_config) ? normalizeEffort(m.output_config.effort) : undefined;
      if (e) effort = e;
    }
  }
  if (!effort && plain(body?.output_config)) effort = normalizeEffort(body.output_config.effort);
  if (!effort) effort = normalizeEffort(body?.thinking?.effort);
  if (!effort && body?.thinking && Object.hasOwn(body.thinking, 'budget_tokens')) {
    effort = effortForBudget(body.thinking.budget_tokens); // 非法/缺失预算由 effortForBudget 兜底
  }
  return effort;
}

export function normalizeThinkingDisplay(display) {
  if (display === 'summarized' || display === 'omitted') return display;
  if (display === 'highlights') return 'summarized';
  return undefined;
}

export function thinkingDisabled(body) {
  const t = body?.thinking;
  return t?.type === 'disabled' || t?.type === 'between_tools';
}

export function ensureStubTools(out, messages) {
  if (Array.isArray(out.tools) && out.tools.length) return;
  const names = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    for (const tc of m?.tool_calls || []) if (tc?.function?.name) names.add(tc.function.name);
  }
  if (!names.size) return;
  out.tools = [...names].map((name) => ({
    type: 'function',
    function: { name, description: 'Stub tool declared for replayed tool calls.', parameters: { type: 'object', properties: {} } },
  }));
  out.tool_choice = 'none';
}

// ---- usage / stop_reason --------------------------------------------------

export function anthropicUsageFrom(usage, { details = true } = {}) {
  const u = plain(usage) ? usage : {};
  const out = {
    input_tokens: n(u.prompt_tokens ?? u.input_tokens),
    output_tokens: n(u.completion_tokens ?? u.output_tokens),
  };
  if (!details) return out;
  const pd = plain(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const cacheRead = u.cache_read_input_tokens ?? pd.cache_read_tokens;
  if (cacheRead !== undefined) out.cache_read_input_tokens = n(cacheRead);
  const cacheWrite = u.cache_creation_input_tokens ?? pd.cache_creation_tokens;
  if (cacheWrite !== undefined) out.cache_creation_input_tokens = n(cacheWrite);
  const creation = plain(u.cache_creation) ? u.cache_creation : {};
  const oneHour = creation.ephemeral_1h_input_tokens ?? u.cache_creation_ephemeral_1h_input_tokens;
  if (oneHour !== undefined) {
    out.cache_creation = { ephemeral_1h_input_tokens: n(oneHour) };
    if (cacheWrite !== undefined) out.cache_creation.ephemeral_5m_input_tokens = Math.max(0, n(cacheWrite) - n(oneHour));
  }
  const thinking = u.output_tokens_details?.thinking_tokens ?? u.reasoning_tokens;
  if (thinking !== undefined) out.output_tokens_details = { thinking_tokens: n(thinking) };
  return out;
}

export function normalizeStopReason(reason) {
  const v = String(reason || '');
  if (v === 'length' || v === 'max_tokens' || v === 'model_context_window_exceeded') return 'max_tokens';
  if (v === 'tool_calls' || v === 'tool_use' || v === 'function_call') return 'tool_use';
  if (v === 'content_filter' || v === 'refusal') return 'refusal';
  return 'end_turn';
}

// ---- sealed thinking ------------------------------------------------------

export function sealedExtraFields(data) {
  return { reasoning_detail: { content_signature: String(data), text: '', sealed: true } };
}

export function sealedFromExtraFields(extraFields) {
  const rd = plain(extraFields) ? extraFields.reasoning_detail : null;
  return plain(rd) && rd.sealed === true && typeof rd.content_signature === 'string' ? rd.content_signature : null;
}
