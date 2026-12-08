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

const STOP_REASON_MAP = {
  'stop': 'end_turn',
  'length': 'max_tokens',
  'tool_calls': 'tool_use',
  'function_call': 'tool_use',
  'content_filter': 'refusal',
};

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
import { ensureThinkingBudget, effortForBudget, DEFAULT_THINKING_MIN_TOKENS, DEFAULT_THINKING_MAX_TOKENS } from './thinking.mjs';
import { mergeExtraFields, ReasoningCoalescer } from './reasoning.mjs';
import { mapToolName } from './normalize.mjs';

export function fromAnthropicRequest(body, {
  allowThinking = false,
  thinkingMinTokens = DEFAULT_THINKING_MIN_TOKENS,
  thinkingMaxTokens = DEFAULT_THINKING_MAX_TOKENS,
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

  // system：Anthropic 是顶级字段，OpenAI 塞进 messages[0]
  const systemText = normalizeSystem(body.system);
  const messages = [];
  if (systemText) messages.push({ role: 'system', content: neutralize(systemText) });

  for (const m of body.messages) {
    // system 角色虽非 Anthropic 规范，但真实客户端（claude code 部分版本/new-api 转发链）
    // 会直接塞进 messages；上游 OpenAI 端点原生支持，按序透传即可。
    // developer 是 OpenAI 新版 system 别名（DSH 等新客户端会发），统一降级成
    // system：既避免 400，也满足上游「首条必须是 system」的形状要求。
    if (!m || (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'system' && m.role !== 'developer')) {
      throw new ProtocolError(`messages[].role: unsupported role ${JSON.stringify(m?.role)}`);
    }
    messages.push(...convertMessage(m.role === 'developer' ? { ...m, role: 'system' } : m));
  }
  out.messages = messages;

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
  }
  if (body.tool_choice) {
    const tc = convertToolChoice(body.tool_choice);
    if (tc) out.tool_choice = tc;
  }

  // 思考开关（默认丢弃，见下）：Anthropic 用 thinking:{type,budget_tokens} 表达，
  // 上游 OpenAI 端点认 thinking:{type:enabled} + reasoning_effort。仅当部署显式开启
  // CNB2API_ALLOW_THINKING=1 时映射透传；默认丢弃，理由见 src/thinking.mjs。
  // budget_tokens 上游没有对应字段，只能折进 max_tokens：thinking 变体的推理与
  // 正文共享同一个预算，不叠加的话推理会吃光预算、正文为空（2026-10-04 生产抓帧）。
  if (allowThinking && body.thinking && typeof body.thinking === 'object'
    && body.thinking.type === 'enabled') {
    out.thinking = { type: 'enabled' };
    if (typeof body.thinking.effort === 'string') out.reasoning_effort = body.thinking.effort;
    // 上游只认 reasoning_effort：只有 budget_tokens 时按档位折算强度，
    // 否则 thinking:{type:enabled} 发过去只是叫了个名字，不切变体
    else if (typeof body.reasoning_effort !== 'string') {
      out.reasoning_effort = effortForBudget(body.thinking.budget_tokens);
    }
    const budget = Number(body.thinking.budget_tokens);
    Object.assign(out, ensureThinkingBudget(out, {
      minTokens: thinkingMinTokens,
      maxTokens: thinkingMaxTokens,
      extraTokens: Number.isFinite(budget) && budget > 0 ? budget : 0,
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
function convertMessage(m) {
  // content 缺失/null（部分转发链只带 role 占位）：按空 content 处理
  if (m.content === undefined || m.content === null) return [{ role: m.role, content: '' }];

  // 纯字符串 content：直接映射
  if (typeof m.content === 'string') return [{ role: m.role, content: neutralize(m.content) }];

  if (!Array.isArray(m.content)) throw new ProtocolError(`messages[].content: unsupported shape (${typeof m.content})`);

  if (m.role === 'assistant') {
    return convertAssistantBlocks(m.content);
  }
  return convertUserBlocks(m.content, m.role);
}

// assistant：text 块拼 content；tool_use 块拼 tool_calls。
// 带 signature 的 thinking 块要连签名一起回传（签名型上游据此认出自家推理块）；
// 无签名块上游不消费，继续丢弃。
function convertAssistantBlocks(blocks) {
  const text = [];
  const toolCalls = [];
  const reasoning = [];
  let extraFields = null;
  for (const b of blocks) {
    if (b?.type === 'text') text.push(b.text || '');
    else if (b?.type === 'thinking') {
      if (typeof b.signature === 'string' && b.signature) {
        reasoning.push(b.thinking || '');
        extraFields = mergeExtraFields(extraFields, {
          reasoning_detail: { content_signature: b.signature, text: b.thinking || '' },
        });
      }
    } else if (b?.type === 'tool_use') {
      toolCalls.push({
        id: b.id || `call_${toolCalls.length}`,
        type: 'function',
        // arguments 同样过改写：会话回放里模型生成的工具参数可能携带被拦短语
        function: { name: b.name || '', arguments: neutralize(safeJsonStringify(b.input)) },
      });
    } else if (b?.type === 'redacted_thinking' && typeof b.data === 'string' && b.data) {
      extraFields = mergeExtraFields(extraFields, { reasoning_detail: { content_signature: b.data, text: '' } });
    }
  }
  const msg = { role: 'assistant', content: neutralize(text.join('')) };
  if (reasoning.length) msg.reasoning_content = reasoning.join('');
  if (extraFields) msg.extra_fields = extraFields;
  if (toolCalls.length) msg.tool_calls = toolCalls;
  return [msg];
}

// 非 assistant 消息（user/system）→ 0..n 条 OpenAI 消息（tool_result 拆成独立 tool 消息）
// role 由调用方传入：字符串 content 的 system 路径与块数组路径保持同一角色，不再降级
function convertUserBlocks(blocks, role = 'user') {
  const out = [];
  const textParts = [];
  const flushText = () => {
    if (textParts.length) {
      out.push({ role, content: neutralize(textParts.join('')) });
      textParts.length = 0;
    }
  };
  for (const b of blocks) {
    if (b?.type === 'text') {
      textParts.push(b.text || '');
    } else if (b?.type === 'tool_result') {
      flushText();
      out.push({ role: 'tool', tool_call_id: b.tool_use_id || '', content: neutralize(toolResultContent(b)) });
    } else if (b?.type === 'image') {
      textParts.push(imageToDataUrl(b));
    } else if (b?.type === 'document' || b?.type === 'thinking' || b?.type === 'redacted_thinking') {
      // 上游无对应概念：document 降级为文件名占位，thinking 丢弃
      if (b?.type === 'document') textParts.push(`[document: ${b?.source?.media_type || 'unknown'}]`);
    } else {
      // 未知块类型不拒：Anthropic 是前向兼容协议（客户端可能带更新的块类型），
      // 降级为类型占位符保序通过，与 document/thinking 同一处理哲学
      textParts.push(`[${b?.type || 'unknown'} block]`);
    }
  }
  flushText();
  if (!out.length) out.push({ role, content: '' });
  return out;
}

function toolResultContent(b) {
  const c = b.content;
  if (c === undefined || c === null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => {
      if (typeof p === 'string') return p;
      if (p?.type === 'text') return p.text || '';
      if (p?.type === 'image') return imageToDataUrl(p);
      return '';
    }).join('');
  }
  return JSON.stringify(c);
}

function imageToDataUrl(b) {
  const src = b?.source;
  if (src?.type === 'base64' && src.media_type && src.data) {
    return `[image: data:${src.media_type};base64,<${String(src.data).length} base64 chars>]`;
  }
  if (src?.type === 'url' && src.url) {
    // Anthropic 3.5+ 支持 url source；OpenAI 兼容端一般吃 data URL，占位最稳
    return `[image: ${src.url}]`;
  }
  // 未知/残缺 source 不拒（同前向兼容哲学）：给文本占位保序通过
  return '[image: unsupported source]';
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

export function toAnthropicResponse(body, { model, requestId, nameMap = {} }) {
  const choice = body?.choices?.[0] || {};
  const msg = choice.message || {};
  const usage = body.usage || {};
  const signature = msg.extra_fields?.reasoning_detail?.content_signature;

  const content = [];
  if (msg.reasoning_content) {
    const block = { type: 'thinking', thinking: msg.reasoning_content };
    if (signature) block.signature = signature;
    content.push(block);
  }
  if (typeof msg.content === 'string' ? msg.content.length : msg.content) {
    content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) });
  }
  for (const tc of msg.tool_calls || []) {
    content.push({
      type: 'tool_use',
      id: tc.id || `toolu_${requestId}`,
      name: mapToolName(tc.function?.name || '', nameMap),
      input: safeJsonParse(tc.function?.arguments || '{}'),
    });
  }
  if (!content.length) content.push({ type: 'text', text: '' });

  return {
    id: `msg_${requestId}`,
    type: 'message',
    role: 'assistant',
    model: model || body?.model || 'claude-code',
    content,
    stop_reason: STOP_REASON_MAP[choice.finish_reason] || 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
    },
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
  constructor({ model, requestId, mergeReasoning = true }) {
    this.model = model || 'claude-code';
    this.requestId = requestId;
    this.started = false;
    this.finished = false;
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
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }));
      this.out.push(evt('ping', { type: 'ping' }));
    }
    if (chunk.usage) this.usage = chunk.usage; // 末尾 chunk 约定带 usage

    const choice = chunk.choices?.[0];
    if (!choice) return this.out; // usage-only 末 chunk 也要保证调用方可安全展开
    const d = choice.delta || {};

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
      delta: { stop_reason: STOP_REASON_MAP[this.stopReason] || 'end_turn', stop_sequence: null },
      usage: { output_tokens: this.usage?.completion_tokens || 0 },
    }));
    this.out.push(evt('message_stop', { type: 'message_stop' }));
    return [...head, ...this.out];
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
      block = { index: this.nextIndex++, type: 'tool_use', id: tc.id || `toolu_${this.requestId}_${tc.index ?? 0}`, name: mapToolName(tc.function?.name || '', this.nameMap) };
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
      this.out.push(evt('content_block_delta', {
        type: 'content_block_delta',
        index: block.index,
        delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
      }));
    }
  }

  closeAllBlocks() {
    for (const block of this.openBlocks.values()) {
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
  let chars = 0;
  const walk = (v) => {
    if (typeof v === 'string') chars += v.length;
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(body.system);
  walk(body.messages);
  walk(body.tools);
  return { input_tokens: Math.ceil(chars / 4) };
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
