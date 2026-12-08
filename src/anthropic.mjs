// Anthropic Messages API ⇄ OpenAI chat.completions 协议适配。
// claude code 等客户端用 ANTHROPIC_BASE_URL 直连本反代时，/v1/messages 走这里：
// 请求侧把 Messages 协议翻成上游唯一支持的 OpenAI 格式；响应侧把 OpenAI 结果
// （流式 chunk 流或聚合对象）翻回 Messages。上游只讲 OpenAI（平台设计），本模块
// 是链路里唯一的协议翻译点。
//
// 覆盖面（按 claude code 实际用量排优先级）：
//   请求：system（顶级 str/块数组）、messages（text / tool_use / tool_result /
//         image 块）、tools、tool_choice、max_tokens、temperature/top_p、stop_sequences
//   响应：content blocks（text / thinking / tool_use）、stop_reason 映射、
//         usage 字段名映射（input_tokens/output_tokens）
//   流式：message_start / ping / content_block_* / message_delta / message_stop
//   裁剪：请求侧 thinking/redacted_thinking 块丢弃（上游无对应概念）；响应侧
//         reasoning_content → thinking 块回传；document/未知块降级占位符保序

export class ProtocolError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// 请求侧：Messages → OpenAI chat.completions
// ---------------------------------------------------------------------------

// 出站中性化与 proxy.mjs 共用同一张表（src/neutralize.mjs）：这里在转换时就改写，
// 让 /v1/messages 的单元测试直接覆盖到；proxy.mjs 在 fetch 前还会再跑一遍
// （幂等），保证 /v1/chat/completions 透传路径同样被覆盖。
import { neutralize } from './neutralize.mjs';
import { ensureThinkingBudget, DEFAULT_THINKING_MIN_TOKENS, DEFAULT_THINKING_MAX_TOKENS } from './thinking.mjs';
import { mergeExtraFields, ReasoningCoalescer } from './reasoning.mjs';
import { mapToolName, normalizeTools as normalizeToolList } from './normalize.mjs';
import { estimateTokens } from './context-usage.mjs';
import {
  anthropicBlockParts, joinContent, repairToolPairing, applyToolIdSafety, restoreToolId,
  normalizeEffort, resolveEffort, thinkingDisabled, ensureStubTools,
  anthropicUsageFrom, normalizeStopReason, sealedExtraFields, sealedFromExtraFields,
} from './anthropic-shapes.mjs';

export function fromAnthropicRequest(body, {
  allowThinking = false,
  thinkingMinTokens = DEFAULT_THINKING_MIN_TOKENS,
  thinkingMaxTokens = DEFAULT_THINKING_MAX_TOKENS,
  shapeFix = true,
  media = true,
  toolIdSafe = true,
} = {}) {
  if (!body || typeof body !== 'object') throw new ProtocolError('request body must be a JSON object');
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new ProtocolError('messages: must be a non-empty array');
  }
  // max_tokens 是 Anthropic 必填项，但部分客户端/转发链会塞 null（OpenAI 风格"不限制"）；
  // 按缺失处理给兜底值，而不是 400 拒掉
  if (body.max_tokens !== undefined && body.max_tokens !== null && typeof body.max_tokens !== 'number') {
    throw new ProtocolError('max_tokens: must be a number');
  }

  const out = {
    model: body.model || 'claude-code',
    // 上游强制 stream:true（见 proxy.mjs），这里声明的 stream 只是客户端意图
    stream: body.stream === true,
    max_tokens: body.max_tokens ?? 4096,
  };
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;

  // system：Anthropic 是顶级字段，OpenAI 塞进 messages[0]。形状修复开启时，
  // 内嵌 system 消息也上提到这里（magpie withSystemOnTop），避免上游中途 system 被拒。
  let systemText = normalizeSystem(body.system);
  if (shapeFix) {
    for (const m of body.messages) {
      if (m?.role !== 'system') continue;
      const t = typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('') : '';
      if (t) systemText += (systemText ? '\n' : '') + t;
    }
  }
  const messages = [];
  if (systemText) messages.push({ role: 'system', content: neutralize(systemText) });

  for (const m of body.messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'system' && m.role !== 'developer')) {
      throw new ProtocolError(`messages[].role: unsupported role ${JSON.stringify(m?.role)}`);
    }
    if (shapeFix && m.role === 'system') continue; // 已上提
    // developer 是 OpenAI 新版 system 别名，统一降级成 system。
    const role = m.role === 'developer' ? 'system' : m.role;
    messages.push(...convertMessage(role === m.role ? m : { ...m, role }, { media }));
  }
  const idMap = new Map();
  let normalized = repairToolPairing(messages, { enabled: shapeFix });
  normalized = applyToolIdSafety(normalized, idMap, { enabled: toolIdSafe });
  out.messages = normalized;
  // 映射只在本进程内用于回包还原；不可枚举，避免被 JSON.stringify 发给上游。
  Object.defineProperty(out, 'idMap', { value: idMap, enumerable: false });

  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map((t, i) => {
      // input_schema 缺失（如 OpenAI 风格直接给 function 体）时给空 object 兜底：
      // 上游只用 name 驱动工具选择，schema 缺失不影响本轮生成
      if (!t?.name) throw new ProtocolError(`tools[${i}]: name is required`);
      return {
        type: 'function',
        function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object' } },
      };
    });
    if (shapeFix) out.tools = normalizeToolList(out.tools).tools;
  }
  if (shapeFix) ensureStubTools(out, out.messages);
  if (body.tool_choice) {
    const tc = convertToolChoice(body.tool_choice);
    if (tc) out.tool_choice = tc;
  }

  // 思考开关：默认丢弃（理由见 src/thinking.mjs）；显式开启时按 magpie 的优先级
  // output_config.effort > message 级 effort > thinking.effort > budget_tokens 折算，
  // xhigh 按 CNB 兼容性收敛为 high，display 白名单归一后不发给上游。
  if (allowThinking && body.thinking && typeof body.thinking === 'object'
    && body.thinking.type === 'enabled' && !thinkingDisabled(body)) {
    out.thinking = { type: 'enabled' };
    const effort = resolveEffort(body, body.messages);
    if (effort) out.reasoning_effort = effort;
    else if (typeof body.reasoning_effort === 'string') out.reasoning_effort = normalizeEffort(body.reasoning_effort);
    const budget = Number(body.thinking.budget_tokens);
    // budget 与正文共享 max_tokens：先按当前预算截顶，避免推理吃光正文（magpie 规则）。
    const capped = Number.isFinite(budget) && budget > 0 ? Math.min(budget, Math.max(0, out.max_tokens - 1024)) : 0;
    Object.assign(out, ensureThinkingBudget(out, {
      minTokens: thinkingMinTokens,
      maxTokens: thinkingMaxTokens,
      extraTokens: capped,
    }));
  }
  return out;
}

function normalizeSystem(system) {
  if (system === undefined || system === null) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('');
  }
  throw new ProtocolError('system: must be a string or an array of blocks');
}

// 单条 Messages 消息 → 0..n 条 OpenAI 消息（tool_result 拆成独立 tool 消息）
function convertMessage(m, { media = true } = {}) {
  if (m.content === undefined || m.content === null) return [{ role: m.role, content: '' }];
  if (typeof m.content === 'string') return [{ role: m.role, content: neutralize(m.content) }];
  if (!Array.isArray(m.content)) throw new ProtocolError(`messages[].content: unsupported shape (${typeof m.content})`);
  return m.role === 'assistant'
    ? convertAssistantBlocks(m.content, { media })
    : convertUserBlocks(m.content, m.role, { media });
}

function neutralizeContent(content) {
  if (typeof content === 'string') return neutralize(content);
  if (!Array.isArray(content)) return content;
  return content.map((p) => (p?.type === 'text' ? { ...p, text: neutralize(p.text || '') } : p));
}

// assistant：text/图片块拼 content；tool_use 块拼 tool_calls。
// 带签名（或 sealed 数据）的 thinking 块连签名一起回传；无签名块上游不消费，丢弃。
function convertAssistantBlocks(blocks, { media = true } = {}) {
  const parts = [];
  const toolCalls = [];
  const reasoning = [];
  let extraFields = null;
  for (const b of blocks) {
    if (b?.type === 'thinking') {
      if (typeof b.signature === 'string' && b.signature) {
        reasoning.push(b.thinking || '');
        extraFields = mergeExtraFields(extraFields, {
          reasoning_detail: { content_signature: b.signature, text: b.thinking || '' },
        });
      }
    } else if (b?.type === 'redacted_thinking' && typeof b.data === 'string' && b.data) {
      extraFields = mergeExtraFields(extraFields, sealedExtraFields(b.data));
    } else if (b?.type === 'tool_use') {
      toolCalls.push({
        id: b.id || `call_${toolCalls.length}`,
        type: 'function',
        function: { name: b.name || '', arguments: neutralize(safeJsonStringify(b.input)) },
      });
    } else {
      parts.push(...anthropicBlockParts(b, { media }));
    }
  }
  const msg = { role: 'assistant', content: neutralizeContent(joinContent(parts)) };
  if (reasoning.length) msg.reasoning_content = reasoning.join('');
  if (extraFields) msg.extra_fields = extraFields;
  if (toolCalls.length) msg.tool_calls = toolCalls;
  return [msg];
}

// 非 assistant 消息（user/system）→ 0..n 条 OpenAI 消息（tool_result 拆成独立 tool 消息）
function convertUserBlocks(blocks, role = 'user', { media = true } = {}) {
  const out = [];
  let parts = [];
  const flushText = () => {
    if (parts.length) {
      out.push({ role, content: neutralizeContent(joinContent(parts)) });
      parts = [];
    }
  };
  for (const b of blocks) {
    if (b?.type === 'tool_result') {
      flushText();
      out.push({ role: 'tool', tool_call_id: b.tool_use_id || '', content: neutralizeContent(toolResultContent(b, { media })) });
    } else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') {
      continue; // 用户侧思考块上游无对应概念
    } else {
      parts.push(...anthropicBlockParts(b, { media }));
    }
  }
  flushText();
  if (!out.length) out.push({ role, content: '' });
  return out;
}

function toolResultContent(b, { media = true } = {}) {
  const c = b.content;
  if (c === undefined || c === null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const parts = [];
    for (const p of c) {
      if (typeof p === 'string') parts.push({ type: 'text', text: p });
      else if (plain(p)) parts.push(...anthropicBlockParts(p, { media }));
    }
    return joinContent(parts);
  }
  return JSON.stringify(c);
}

function plain(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function convertToolChoice(tc) {
  if (tc.type === 'auto') return 'auto';
  if (tc.type === 'none') return 'none';
  if (tc.type === 'any') return 'required';
  if (tc.type === 'tool' && tc.name) return { type: 'function', function: { name: tc.name } };
  if (tc.type === 'tool') throw new ProtocolError("tool_choice: 'name' is required when type is 'tool'");
  return null;
}

// ---------------------------------------------------------------------------
// 响应侧：OpenAI 聚合对象 → Messages（非流式）
// ---------------------------------------------------------------------------

export function toAnthropicResponse(body, {
  model, requestId, nameMap = {}, idMap = null, stopSequence = null, usageDetails = true,
}) {
  const choice = body?.choices?.[0] || {};
  const msg = choice.message || {};
  const signature = msg.extra_fields?.reasoning_detail?.content_signature;
  const sealed = sealedFromExtraFields(msg.extra_fields);

  const content = [];
  if (sealed) content.push({ type: 'redacted_thinking', data: sealed });
  else if (msg.reasoning_content) {
    const block = { type: 'thinking', thinking: msg.reasoning_content };
    if (signature) block.signature = signature;
    content.push(block);
  }
  if (typeof msg.content === 'string' ? msg.content.length : msg.content) {
    content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) });
  }
  for (const tc of msg.tool_calls || []) {
    const input = safeJsonParse(tc.function?.arguments || '{}');
    content.push({
      type: 'tool_use',
      id: restoreToolId(tc.id || `toolu_${requestId}`, idMap),
      name: mapToolName(tc.function?.name || '', nameMap),
      input: plain(input) ? input : {},
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  return {
    id: `msg_${requestId}`,
    type: 'message',
    role: 'assistant',
    model: model || body?.model || 'claude-code',
    content,
    stop_reason: normalizeStopReason(choice.finish_reason),
    stop_sequence: stopSequence || null,
    usage: anthropicUsageFrom(body.usage, { details: usageDetails }),
  };
}

// ---------------------------------------------------------------------------
// 流式侧：OpenAI chunk 流 → Anthropic SSE 事件流（有状态机）
//
// 事件序列（Anthropic 规范）：
//   message_start → (ping*) → content_block_start → content_block_delta* →
//   content_block_stop → … → message_delta(stop_reason, usage) → message_stop
// 上游 chunk 的 text / reasoning_content / tool_calls(增量) 分别驱动对应 block；
// usage 从末尾 chunk 提取，在 message_delta 里回给客户端。
// ---------------------------------------------------------------------------

export class AnthropicStream {
  constructor({ model, requestId, mergeReasoning = true, usageDetails = true, estimatedInputTokens = 0 }) {
    this.model = model || 'claude-code';
    this.requestId = requestId;
    this.estimatedInputTokens = Number.isFinite(estimatedInputTokens) && estimatedInputTokens > 0 ? Math.ceil(estimatedInputTokens) : 0;
    this.started = false;
    this.finished = false;
    this.usageDetails = usageDetails;
    this.idMap = null;
    this.stopSequence = null;
    this.nextIndex = 0;
    // 已开启的 block：key → { index, type, started }；text/reasoning 各一块，
    // tool_calls 按 OpenAI 的 index 分块
    this.openBlocks = new Map();
    this.stopReason = null;
    this.usage = null;
    this.out = []; // 待发送的 {event, data} 序列
    this.coalescer = new ReasoningCoalescer({ enabled: mergeReasoning });
    this.pendingSignature = null;
    this.nameMap = {};
  }

  // 喂一个上游 OpenAI chunk（已 JSON.parse），返回待写事件数组
  feed(chunk, ctx = {}) {
    if (this.finished) return [];
    this.out.length = 0;
    if (Object.keys(ctx.nameMap || {}).length) this.nameMap = ctx.nameMap;
    if (ctx.idMap instanceof Map) this.idMap = ctx.idMap;
    if (ctx.stopSequence) this.stopSequence = ctx.stopSequence;
    if (!this.started) {
      this.started = true;
      this.out.push(evt('message_start', {
        type: 'message_start',
        message: {
          id: `msg_${this.requestId}`,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: this.estimatedInputTokens, output_tokens: 0 },
        },
      }));
      this.out.push(evt('ping', { type: 'ping' }));
    }
    if (chunk.usage) this.usage = chunk.usage; // 末尾 chunk 约定带 usage

    const choice = chunk.choices?.[0];
    if (!choice) return this.out; // usage-only 末 chunk 也要保证调用方可安全展开
    const d = choice.delta || {};

    const sealed = sealedFromExtraFields(d.extra_fields);
    if (sealed && !this.openBlocks.has('sealed')) {
      const b = { index: this.nextIndex++, type: 'redacted_thinking' };
      this.openBlocks.set('sealed', b);
      this.out.push(evt('content_block_start', {
        type: 'content_block_start', index: b.index,
        content_block: { type: 'redacted_thinking', data: sealed },
      }));
      this.out.push(evt('content_block_stop', { type: 'content_block_stop', index: b.index }));
      this.openBlocks.delete('sealed'); // 原样块无需后续 delta
    }
    const signature = d.extra_fields?.reasoning_detail?.content_signature;
    if (typeof signature === 'string' && signature && signature !== this.pendingSignature) {
      this.pendingSignature = signature;
      const thinking = this.openBlocks.get('thinking');
      if (thinking) {
        this.out.push(evt('content_block_delta', {
          type: 'content_block_delta', index: thinking.index, delta: { type: 'signature_delta', signature },
        }));
      }
    }
    if (d.reasoning_content) {
      // 块本身立刻开，只合并 delta：thinking 块必须早于后续 text 块（Anthropic 规范）
      this.openBlock('thinking');
      for (const piece of this.coalescer.push(d.reasoning_content)) {
        this.deltaFor('thinking', 'thinking_delta', { thinking: piece });
      }
    }
    if (d.content) this.deltaFor('text', 'text_delta', { text: d.content });
    for (const tc of d.tool_calls || []) {
      this.toolDelta(tc);
    }
    if (choice.finish_reason) this.stopReason = choice.finish_reason;
    return this.out;
  }

  // 上游流正常结束：关闭所有块，补 message_delta + message_stop
  end(ctx = {}) {
    if (this.finished) return [];
    if (Object.keys(ctx.nameMap || {}).length) this.nameMap = ctx.nameMap;
    if (ctx.idMap instanceof Map) this.idMap = ctx.idMap;
    if (ctx.stopSequence) this.stopSequence = ctx.stopSequence;
    let head = [];
    if (!this.started) {
      // 上游 200 但零 data 事件：先补 message_start+ping 头部，再走统一收尾，
      // 保证 message_delta/message_stop 必达（缺 message_stop 客户端会挂起等流结束）
      this.feed({});
      head = this.out.splice(0);
    }
    this.finished = true;
    this.out.length = 0;
    for (const piece of this.coalescer.flush()) {
      this.deltaFor('thinking', 'thinking_delta', { thinking: piece });
    }
    this.closeAllBlocks();
    this.out.push(evt('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: normalizeStopReason(this.stopReason), stop_sequence: this.stopSequence || null },
      usage: {
        // 上游 usage 最后才到：有真实 prompt_tokens 就回填，否则沿用 message_start 的估算值。
        input_tokens: this.usage?.prompt_tokens || this.estimatedInputTokens,
        output_tokens: this.usage?.completion_tokens || 0,
      },
    }));
    this.out.push(evt('message_stop', { type: 'message_stop' }));
    return [...head, ...this.out];
  }

  // 周期性 ping：只在 message_start 之后发，避免客户端拒绝流前事件。
  ping() {
    if (!this.started || this.finished) return [];
    return [evt('ping', { type: 'ping' })];
  }

  // 响应头写出后的上游中断：安全 SSE error 事件，不泄漏上游原文。
  error(status, body) {
    if (!this.started || this.finished) return [];
    const type = status === 401 || status === 403 ? 'authentication_error'
      : status === 429 ? 'rate_limit_error'
      : status >= 500 ? 'api_error'
      : 'invalid_request_error';
    const message = typeof body?.error?.message === 'string' ? body.error.message.slice(0, 200) : 'upstream stream error';
    return [evt('error', { type: 'error', error: { type, message } })];
  }

  // 上游中途夭折：Anthropic 规范无 abort 事件，尽力收尾（客户端看到的是截断的完整消息）
  abort() {
    if (this.finished) return [];
    return this.end();
  }

  openBlock(type) {
    let block = this.openBlocks.get(type);
    if (!block) {
      block = { index: this.nextIndex++, type };
      this.openBlocks.set(type, block);
      const snapshot = type === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', ...(this.pendingSignature ? { signature: this.pendingSignature } : {}) };
      this.out.push(evt('content_block_start', { type: 'content_block_start', index: block.index, content_block: snapshot }));
    }
    return block;
  }

  deltaFor(type, deltaEvent, partial) {
    const block = this.openBlock(type);
    this.out.push(evt('content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: deltaEvent, ...partial } }));
  }

  toolDelta(tc) {
    const key = `tool_${tc.index ?? 0}`;
    let block = this.openBlocks.get(key);
    if (!block) {
      block = {
        index: this.nextIndex++, type: 'tool_use',
        id: restoreToolId(tc.id || `toolu_${this.requestId}_${tc.index ?? 0}`, this.idMap),
        name: mapToolName(tc.function?.name || '', this.nameMap),
        sawArgs: false,
      };
      this.openBlocks.set(key, block);
      this.out.push(evt('content_block_start', {
        type: 'content_block_start',
        index: block.index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      }));
    } else if (tc.function?.name) {
      // name 晚到时无法修复已发出的 content_block_start（Anthropic 协议无 name 增量事件），
      // 只能记录到块上供后续引用；依赖上游首片带全 name 的实测行为（CNB→deepseek 满足）
      block.name += tc.function.name;
    }
    if (tc.function?.arguments) {
      block.sawArgs = true;
      this.out.push(evt('content_block_delta', {
        type: 'content_block_delta',
        index: block.index,
        delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
      }));
    }
  }

  closeAllBlocks() {
    for (const block of this.openBlocks.values()) {
      // magpie：工具块关闭时若没有参数增量，补一条 {}，客户端才能解析出 input 对象。
      if (block.type === 'tool_use' && !block.sawArgs) {
        this.out.push(evt('content_block_delta', {
          type: 'content_block_delta', index: block.index,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        }));
      }
      this.out.push(evt('content_block_stop', { type: 'content_block_stop', index: block.index }));
    }
    this.openBlocks.clear();
  }
}

function evt(event, data) {
  return { event, data: JSON.stringify(data) };
}

// ---------------------------------------------------------------------------
// count_tokens：上游无对应接口，按 ~4 chars/token 粗估（claude code 只用它做
// 上下文百分比展示，估算值不影响功能正确性）
// ---------------------------------------------------------------------------

export function countTokensEstimate(body) {
  // 与 message_start 的估算共用同一启发式；不伪装成 tokenizer 精确值。
  return { input_tokens: estimateTokens(body) };
}

// SSE 帧序列化（Anthropic 事件流格式）
export function frame(e) {
  return `event: ${e.event}\ndata: ${e.data}\n\n`;
}

function safeJsonStringify(v) {
  if (v === undefined || v === null) return '{}';
  try { return JSON.stringify(v); } catch { return '{}'; }
}

function safeJsonParse(s) {
  try { return JSON.parse(s); } catch { return {}; }
}
