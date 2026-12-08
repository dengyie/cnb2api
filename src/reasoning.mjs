// 推理签名的收集/回填与流式 reasoning 合并。纯模块（不读 config）：
// proxy.mjs / sse.mjs / anthropic.mjs 共享同一份内存缓存，避免重复实现。
import { createHash } from 'node:crypto';

const REFUSAL_LINES = [
  "sorry, i can't respond to this question.",
  '抱歉，我无法回答这个问题。',
];
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isRefusalText(text) {
  const norm = String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return REFUSAL_LINES.includes(norm);
}

// 只清「恰好是固定拒答行」的正文；混合了其他内容的回答原样保留。
export function contentFilterText(text, finishReason) {
  if (finishReason !== 'content_filter' || typeof text !== 'string') return text;
  return isRefusalText(text) ? '' : text;
}

// 一层深度合并（与 WorkBuddy 客户端的 mergeExtraFields 同形）：
// 对象键逐项覆盖，数组/标量整体替换。
export function mergeExtraFields(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = plain(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    out[k] = plain(v) && plain(out[k]) ? { ...out[k], ...v } : v;
  }
  return out;
}

export function extraFieldsOf(delta) {
  if (!plain(delta) || !('extra_fields' in delta)) return null;
  return delta.extra_fields;
}

export class SignatureCollector {
  constructor() {
    this.extraFields = null;
    this.toolIds = [];
    this.text = '';
    this.reasoning = '';
    this.seen = false;
  }

  feed(chunk) {
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    const d = choice.delta || choice.message || {};
    const patch = extraFieldsOf(d);
    if (patch !== null) {
      this.extraFields = mergeExtraFields(this.extraFields, patch);
      this.seen = true;
    }
    if (typeof d.content === 'string') this.text += d.content;
    if (typeof d.reasoning_content === 'string') this.reasoning += d.reasoning_content;
    for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      if (typeof tc?.id === 'string' && tc.id && !this.toolIds.includes(tc.id)) this.toolIds.push(tc.id);
    }
  }

  entry(conversationKey, model) {
    if (!this.seen || !this.extraFields) return null;
    return {
      conversationKey,
      model,
      toolIds: [...this.toolIds],
      text: this.text,
      reasoning: this.reasoning,
      extraFields: this.extraFields,
    };
  }
}

function identity(toolIds, text) {
  if (Array.isArray(toolIds) && toolIds.length) return `tools:${[...toolIds].sort().join(',')}`;
  const src = typeof text === 'string' ? text : '';
  return `text:${createHash('sha256').update(src).digest('hex').slice(0, 16)}`;
}

export class SignatureStore {
  constructor({ maxEntries = 2048, ttlMs = 1_800_000 } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  configure({ maxEntries, ttlMs } = {}) {
    if (Number.isFinite(maxEntries) && maxEntries > 0) this.maxEntries = maxEntries;
    if (Number.isFinite(ttlMs) && ttlMs > 0) this.ttlMs = ttlMs;
  }

  save(entry) {
    if (!entry || !entry.extraFields) return;
    const key = `${entry.conversationKey}\u0000${entry.model}\u0000${identity(entry.toolIds, entry.text)}`;
    this.map.delete(key);
    this.map.set(key, { ...entry, at: Date.now() });
    this.evict();
  }

  find({ conversationKey, model, toolIds, text }) {
    const fullKey = (id) => `${conversationKey}\u0000${model}\u0000${id}`;
    const keys = [];
    if (Array.isArray(toolIds) && toolIds.length) keys.push(fullKey(identity(toolIds, '')));
    if (typeof text === 'string' && text) keys.push(fullKey(identity([], text)));
    const now = Date.now();
    for (const key of keys) {
      const e = this.map.get(key);
      if (e && now - e.at <= this.ttlMs && e.conversationKey === conversationKey && e.model === model) return e;
    }
    // 无工具的历史轮次允许正文前缀匹配（客户端常在末尾追加新消息）。
    if (typeof text === 'string' && text) {
      for (const e of this.map.values()) {
        if (e.conversationKey !== conversationKey || e.model !== model || e.toolIds.length) continue;
        if (now - e.at > this.ttlMs) continue;
        if (e.text && (text.startsWith(e.text) || e.text.startsWith(text))) return e;
      }
    }
    return null;
  }

  drop(entry) {
    if (!entry) return;
    const key = `${entry.conversationKey}\u0000${entry.model}\u0000${identity(entry.toolIds, entry.text)}`;
    this.map.delete(key);
  }

  evict() {
    const now = Date.now();
    for (const [k, e] of this.map) if (now - e.at > this.ttlMs) this.map.delete(k);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

export const signatureStore = new SignatureStore();
export function configureSignatureStore(opts) { signatureStore.configure(opts); }

// conversation_id 优先；没有时用首条 user 文本的哈希，保证同一会话的多轮复用同一 key。
export function conversationKeyFor(payload) {
  const id = payload?.conversation_id || payload?.metadata?.conversation_id || payload?.metadata?.user_id;
  if (typeof id === 'string' && id) return id;
  let text = '';
  if (Array.isArray(payload?.messages)) {
    const first = payload.messages.find((m) => m?.role === 'user');
    if (first) text = typeof first.content === 'string' ? first.content : JSON.stringify(first.content ?? '');
  }
  return `h:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

// 回填只补缺：客户端自己带了 extra_fields / reasoning_content 就不覆盖。
export function applySignaturesToMessages(messages, store, { conversationKey, model }) {
  if (!Array.isArray(messages) || !store) return { messages, applied: 0, entries: [] };
  const entries = [];
  let applied = 0;
  const out = messages.map((m) => {
    if (!plain(m) || m.role !== 'assistant' || m.extra_fields) return m;
    const toolIds = (Array.isArray(m.tool_calls) ? m.tool_calls : []).map((tc) => tc?.id).filter((id) => typeof id === 'string' && id);
    const text = typeof m.content === 'string' ? m.content : '';
    const entry = store.find({ conversationKey, model, toolIds, text });
    if (!entry) return m;
    applied += 1;
    entries.push(entry);
    const next = { ...m, extra_fields: entry.extraFields };
    if (!next.reasoning_content && entry.reasoning) next.reasoning_content = entry.reasoning;
    return next;
  });
  return { messages: out, applied, entries };
}

// reasoning delta 聚合：按累计字节 / 300ms / 块结束三类条件冲刷，
// 避免长推理在 SSE 里碎成成千上万条（客户端恢复会话时会卡死）。
export class ReasoningCoalescer {
  constructor({ maxBytes = 8192, flushMs = 300, enabled = true } = {}) {
    this.maxBytes = maxBytes;
    this.flushMs = flushMs;
    this.enabled = enabled;
    this.buf = '';
    this.bytes = 0;
    this.firstAt = 0;
  }

  push(text) {
    if (typeof text !== 'string' || !text) return [];
    if (!this.enabled) return [text];
    if (!this.buf) this.firstAt = Date.now();
    this.buf += text;
    this.bytes += Buffer.byteLength(text);
    if (this.bytes < this.maxBytes && Date.now() - this.firstAt < this.flushMs) return [];
    return this.flush();
  }

  flush() {
    if (!this.buf) return [];
    const out = this.buf;
    this.buf = '';
    this.bytes = 0;
    this.firstAt = 0;
    return [out];
  }
}

export function isInvalidSignatureError(status, text) {
  if (status !== 400) return false;
  const s = String(text || '');
  return /\b11159\b/.test(s) || /invalid\s*`?signature`?/i.test(s);
}
