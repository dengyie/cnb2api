// OpenAI Responses API ⇄ OpenAI chat.completions 协议适配。
// CNB 上游只讲 chat.completions，Responses 请求在这里翻成 chat 请求，
// 复用 proxy.mjs 的整条转发链；回包再翻回 Responses 对象 / SSE 事件。
//
// 会话延续：上游无状态，previous_response_id 用进程内 LRU + TTL 保存的
// input/output items 回放成 chat messages。工作区重启即清空，不落盘。
import { randomUUID } from 'node:crypto';
import { config } from './config.mjs';
import { frame } from './anthropic.mjs';
import { normalizeTools, toChatTool, mapToolName } from './normalize.mjs';
import { ReasoningCoalescer, contentFilterText } from './reasoning.mjs';
import { responsesPart, joinContent, restoreToolId } from './anthropic-shapes.mjs';
import { metaFor } from './models.mjs';

export class ResponsesProtocolError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const uid = (prefix) => `${prefix}_${randomUUID()}`;

// ---- 会话存储 ------------------------------------------------------------

class ResponseStore {
  constructor({ ttlMs, max, maxItems }) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.maxItems = maxItems;
    this.map = new Map();
  }

  save(id, record) {
    const now = Date.now();
    this.map.delete(id);
    this.map.set(id, { ...record, at: now });
    for (const [k, v] of this.map) if (now - v.at > this.ttlMs) this.map.delete(k);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }

  load(id) {
    const rec = this.map.get(id);
    if (!rec) return null;
    if (Date.now() - rec.at > this.ttlMs) {
      this.map.delete(id);
      return null;
    }
    // 命中即刷新 LRU 顺序（TTL 仍按首次保存时间计）
    this.map.delete(id);
    this.map.set(id, rec);
    return rec;
  }

  items(id) {
    const rec = this.load(id);
    if (!rec) throw new ResponsesProtocolError(`previous_response_id not found or expired: ${id}`);
    return [...rec.inputItems, ...rec.outputItems].slice(-this.maxItems);
  }
}

export const responseStore = new ResponseStore({
  ttlMs: config.responsesTtlMs,
  max: config.responsesMax,
  maxItems: config.responsesMaxItems,
});

// ---- 请求侧：Responses → chat.completions --------------------------------

function partsContent(parts, { media = true } = {}) {
  const list = (Array.isArray(parts) ? parts : [parts]).map((p) => {
    if (typeof p === 'string') return { type: 'text', text: p };
    return responsesPart(p, { media });
  });
  return joinContent(list);
}

function appendItems(items, messages, depth = 0) {
  let pendingReasoning = '';
  const attachReasoning = (m) => {
    if (pendingReasoning) {
      m.reasoning_content = pendingReasoning;
      pendingReasoning = '';
    }
    return m;
  };
  for (const raw of Array.isArray(items) ? items : []) {
    if (!plain(raw)) continue;
    if (raw.type === 'item_reference') {
      if (depth >= 4) throw new ResponsesProtocolError('item_reference: nesting too deep');
      const id = typeof raw.id === 'string' ? raw.id : '';
      if (!id) throw new ResponsesProtocolError('item_reference: id is required');
      appendItems(responseStore.items(id), messages, depth + 1);
      continue;
    }
    if (raw.type === 'reasoning') {
      for (const s of Array.isArray(raw.summary) ? raw.summary : []) {
        if (typeof s?.text === 'string') pendingReasoning += s.text;
      }
      continue;
    }
    if (raw.type === 'function_call') {
      messages.push(attachReasoning({
        role: 'assistant',
        content: ' ',
        tool_calls: [{
          id: raw.call_id || raw.id || uid('call'),
          type: 'function',
          function: { name: raw.name || '', arguments: typeof raw.arguments === 'string' ? raw.arguments : '{}' },
        }],
      }));
      continue;
    }
    if (raw.type === 'function_call_output') {
      const content = Array.isArray(raw.output)
        ? partsContent(raw.output, { media: config.responsesMedia })
        : (typeof raw.output === 'string' ? raw.output : JSON.stringify(raw.output ?? ''));
      messages.push({ role: 'tool', tool_call_id: raw.call_id || '', content: typeof content === 'string' ? content : JSON.stringify(content) });
      continue;
    }
    if (raw.type !== 'message') continue;
    const role = raw.role === 'developer' ? 'system' : raw.role;
    if (!['user', 'assistant', 'system', 'tool'].includes(role)) {
      throw new ResponsesProtocolError(`input[].role: unsupported role ${JSON.stringify(raw.role)}`);
    }
    const parts = Array.isArray(raw.content) ? raw.content : [raw.content];
    const content = partsContent(parts, { media: config.responsesMedia });
    if (role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: raw.call_id || '', content: typeof content === 'string' ? content : JSON.stringify(content) });
    } else {
      messages.push(attachReasoning({ role, content }));
    }
  }
}

function normalizeInput(input) {
  if (input === undefined || input === null) return [];
  if (typeof input === 'string') return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }];
  if (Array.isArray(input)) return input;
  throw new ResponsesProtocolError('input: must be a string or an array of items');
}

function convertToolChoice(tc) {
  if (tc === undefined) return undefined;
  if (typeof tc === 'string') return tc;
  if (!plain(tc)) return 'auto';
  const name = tc.name || tc.function?.name;
  if (typeof name === 'string' && name) return { type: 'function', function: { name } };
  return 'auto';
}

function mapEffort(e) {
  if (typeof e !== 'string') return undefined;
  return { minimal: 'none' }[e] || e;
}

export function toChatPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ResponsesProtocolError('request body must be a JSON object');
  if (body.input === undefined && body.previous_response_id === undefined) {
    throw new ResponsesProtocolError('input is required (or provide previous_response_id)');
  }

  const context = {
    store: body.store !== false,
    metadata: plain(body.metadata) ? body.metadata : {},
    temperature: body.temperature,
    top_p: body.top_p,
    parallel_tool_calls: body.parallel_tool_calls !== false,
    tool_choice: body.tool_choice ?? 'auto',
    tools: Array.isArray(body.tools) ? body.tools : [],
    max_output_tokens: body.max_output_tokens,
    previousResponseId: typeof body.previous_response_id === 'string' ? body.previous_response_id : null,
  };

  let inputItems = normalizeInput(body.input);
  if (context.previousResponseId) {
    inputItems = [...responseStore.items(context.previousResponseId), ...inputItems].slice(-config.responsesMaxItems);
  }

  const messages = [];
  if (typeof body.instructions === 'string' && body.instructions) messages.push({ role: 'system', content: body.instructions });
  appendItems(inputItems, messages);
  if (!messages.length) throw new ResponsesProtocolError('input: must contain at least one item');

  const out = {
    model: typeof body.model === 'string' && body.model ? body.model : (config.models[0] || 'unknown'),
    messages,
    stream: body.stream === true,
  };
  if (body.max_output_tokens !== undefined) out.max_completion_tokens = body.max_output_tokens;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;

  const tools = context.tools.map(toChatTool).filter(Boolean);
  if (tools.length) out.tools = normalizeTools(tools).tools;
  const tc = convertToolChoice(body.tool_choice);
  if (tc !== undefined) out.tool_choice = tc;
  const effort = mapEffort(body.reasoning?.effort);
  if (effort) out.reasoning_effort = effort;

  return { payload: out, context, inputItems };
}

// ---- 响应侧：chat → Responses --------------------------------------------

function usageFrom(usage = {}) {
  const input = Number(usage.prompt_tokens) || 0;
  const output = Number(usage.completion_tokens) || 0;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: Number(usage.total_tokens) || input + output,
    input_tokens_details: { cached_tokens: Number(usage.prompt_tokens_details?.cached_tokens) || 0 },
    output_tokens_details: { reasoning_tokens: Number(usage.completion_tokens_details?.reasoning_tokens) || 0 },
  };
}

function statusFrom(finishReason) {
  if (finishReason === 'length') return { status: 'incomplete', details: { reason: 'max_output_tokens' } };
  if (finishReason === 'content_filter') return { status: 'incomplete', details: { reason: 'content_filter' } };
  return { status: 'completed', details: null };
}

function outputFromCompletion(body, { nameMap = {}, idMap = null } = {}) {
  const choice = body?.choices?.[0] || {};
  const msg = choice.message || {};
  const output = [];
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    output.push({ type: 'reasoning', id: uid('rs'), summary: [{ type: 'summary_text', text: msg.reasoning_content }], status: 'completed' });
  }
  let text = msg.content;
  if (typeof text === 'string') text = contentFilterText(text, choice.finish_reason);
  if (typeof text === 'string' && text) {
    output.push({ type: 'message', id: uid('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    output.push({
      type: 'function_call',
      id: uid('fc'),
      call_id: restoreToolId(tc.id || uid('call'), idMap),
      name: mapToolName(tc.function?.name || '', nameMap),
      arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : '{}',
      status: 'completed',
    });
  }
  if (!output.length) {
    output.push({ type: 'message', id: uid('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '', annotations: [] }] });
  }
  return { output, finishReason: choice.finish_reason || 'stop', usage: body?.usage || {} };
}

function buildResponse({ id, model, createdAt, output = [], usage = {}, context = {}, status = 'completed', details = null, error = null, meta = {} }) {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status,
    error,
    incomplete_details: details,
    model,
    output,
    parallel_tool_calls: context.parallel_tool_calls !== false,
    temperature: context.temperature ?? 1,
    top_p: context.top_p ?? 1,
    max_output_tokens: context.max_output_tokens ?? meta.max_output_tokens ?? null,
    ...(meta.context_window ? { context_window: meta.context_window } : {}),
    tool_choice: context.tool_choice ?? 'auto',
    tools: context.tools || [],
    store: context.store !== false,
    metadata: context.metadata || {},
    previous_response_id: context.previousResponseId || null,
    usage: usageFrom(usage),
  };
}

// ---- 流式状态机 -----------------------------------------------------------

export class ResponsesStream {
  constructor({ id, model, createdAt, context, nameMap = {}, mergeReasoning = true, idMap = null, meta = {} }) {
    this.id = id;
    this.model = model;
    this.createdAt = createdAt;
    this.context = context;
    this.meta = meta;
    this.nameMap = nameMap;
    this.idMap = idMap;
    this.coalescer = new ReasoningCoalescer({ enabled: mergeReasoning });
    this.started = false;
    this.finished = false;
    this.out = [];
    this.output = [];
    this.slots = new Map();
    this.usage = {};
    this.finishReason = null;
    this.result = null;
    this.skeleton = buildResponse({ id, model, createdAt, context, meta });
  }

  evt(name, data) { return { event: name, data: JSON.stringify(data) }; }

  start() {
    if (this.started) return;
    this.started = true;
    this.out.push(this.evt('response.created', { type: 'response.created', response: { ...this.skeleton, status: 'in_progress' } }));
    this.out.push(this.evt('response.in_progress', { type: 'response.in_progress', response: { ...this.skeleton, status: 'in_progress' } }));
  }

  feed(chunk, ctx = {}) {
    this.out.length = 0;
    if (this.nameMap === undefined || Object.keys(ctx.nameMap || {}).length) this.nameMap = ctx.nameMap || this.nameMap;
    if (ctx.idMap instanceof Map) this.idMap = ctx.idMap;
    this.start();
    if (chunk?.usage) this.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return this.out;
    const d = choice.delta || {};
    if (choice.finish_reason) this.finishReason = choice.finish_reason;

    if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
      for (const piece of this.coalescer.push(d.reasoning_content)) this.reasoningDelta(piece);
    }
    if (typeof d.content === 'string' && d.content) {
      const piece = contentFilterText(d.content, choice.finish_reason);
      if (piece) this.textDelta(piece);
    }
    for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) this.toolDelta(tc);
    return this.out;
  }

  slot(key, item, kind) {
    let s = this.slots.get(key);
    if (!s) {
      const index = this.output.length;
      this.output.push(item);
      s = { item, kind, text: '', index };
      this.slots.set(key, s);
      this.out.push(this.evt('response.output_item.added', { type: 'response.output_item.added', output_index: index, item }));
    }
    return s;
  }

  reasoningDelta(text) {
    const s = this.slot('reasoning', {
      type: 'reasoning', id: uid('rs'), summary: [{ type: 'summary_text', text: '' }], status: 'in_progress',
    }, 'reasoning');
    s.text += text;
    this.out.push(this.evt('response.reasoning_summary_text.delta', {
      type: 'response.reasoning_summary_text.delta', output_index: s.index, item_id: s.item.id, summary_index: 0, delta: text,
    }));
  }

  textDelta(text) {
    const s = this.slot('message', {
      type: 'message', id: uid('msg'), role: 'assistant', status: 'in_progress',
      content: [{ type: 'output_text', text: '', annotations: [] }],
    }, 'message');
    s.text += text;
    this.out.push(this.evt('response.output_text.delta', {
      type: 'response.output_text.delta', output_index: s.index, item_id: s.item.id, content_index: 0, delta: text,
    }));
  }

  toolDelta(tc) {
    const key = `tool_${tc.index ?? 0}`;
    const s = this.slot(key, {
      type: 'function_call', id: uid('fc'), call_id: tc.id || '', name: mapToolName(tc.function?.name || '', this.nameMap), arguments: '', status: 'in_progress',
    }, 'function_call');
    if (tc.id) s.item.call_id = restoreToolId(tc.id, this.idMap);
    if (tc.function?.name) {
      const name = mapToolName(tc.function.name, this.nameMap);
      if (name) s.item.name = name;
    }
    if (tc.function?.arguments) {
      s.text += tc.function.arguments;
      this.out.push(this.evt('response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta', output_index: s.index, item_id: s.item.id, delta: tc.function.arguments,
      }));
    }
  }

  complete() {
    for (const piece of this.coalescer.flush()) this.reasoningDelta(piece);
    for (const s of this.slots.values()) {
      if (s.kind === 'reasoning') {
        s.item.summary[0].text = s.text;
        this.out.push(this.evt('response.reasoning_summary_text.done', {
          type: 'response.reasoning_summary_text.done', output_index: s.index, item_id: s.item.id, summary_index: 0, text: s.text,
        }));
      } else if (s.kind === 'message') {
        s.item.content[0].text = contentFilterText(s.text, this.finishReason);
        this.out.push(this.evt('response.output_text.done', {
          type: 'response.output_text.done', output_index: s.index, item_id: s.item.id, content_index: 0, text: s.item.content[0].text,
        }));
      } else {
        s.item.arguments = s.text;
        this.out.push(this.evt('response.function_call_arguments.done', {
          type: 'response.function_call_arguments.done', output_index: s.index, item_id: s.item.id, arguments: s.text,
        }));
      }
      s.item.status = 'completed';
      this.out.push(this.evt('response.output_item.done', { type: 'response.output_item.done', output_index: s.index, item: s.item }));
    }
    if (!this.output.length) {
      const item = { type: 'message', id: uid('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '', annotations: [] }] };
      this.output.push(item);
      this.out.push(this.evt('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item }));
      this.out.push(this.evt('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }));
    }
    const { status, details } = statusFrom(this.finishReason || 'stop');
    this.result = buildResponse({
      id: this.id, model: this.model, createdAt: this.createdAt, output: this.output,
      usage: this.usage, context: this.context, status, details, meta: this.meta,
    });
    this.out.push(this.evt('response.completed', { type: 'response.completed', response: this.result }));
  }

  end() {
    if (this.finished) return [];
    this.finished = true;
    this.out.length = 0;
    this.start();
    this.complete();
    return this.out;
  }

  abort() {
    if (this.finished) return [];
    this.finished = true;
    this.out.length = 0;
    const failed = buildResponse({
      id: this.id, model: this.model, createdAt: this.createdAt, output: this.output,
      usage: this.usage, context: this.context, status: 'failed',
      error: { code: 'stream_aborted', message: 'upstream stream interrupted' },
      meta: this.meta,
    });
    this.out.push(this.evt('response.failed', { type: 'response.failed', response: failed }));
    this.out.push(this.evt('error', { type: 'error', code: 'stream_aborted', message: 'upstream stream interrupted', param: null, event_id: uid('evt') }));
    return this.out;
  }
}

// ---- 适配器 ---------------------------------------------------------------

export function createResponsesAdapter(body) {
  const { payload, context, inputItems } = toChatPayload(body);
  const id = uid('resp');
  const createdAt = Math.floor(Date.now() / 1000);
  const meta = metaFor(payload.model);
  const stream = new ResponsesStream({
    id, model: payload.model, createdAt, context, meta,
    mergeReasoning: config.reasoningMerge,
  });

  const transform = {
    stream,
    frame,
    response: (chatBody, ctx = {}) => {
      const { output, finishReason, usage } = outputFromCompletion(chatBody, {
        nameMap: ctx.nameMap || {}, idMap: ctx.idMap || null,
      });
      const { status, details } = statusFrom(finishReason);
      return buildResponse({
        id, model: chatBody?.model || payload.model, createdAt, output, usage,
        context, status, details, meta,
      });
    },
  };

  // forward() 在流写完后才返回，因此这里拿到的是已完成的 stream.result()。
  function finish(nonStreamBody) {
    const response = nonStreamBody && nonStreamBody.object === 'response' ? nonStreamBody : stream.result();
    if (response && context.store) {
      responseStore.save(id, { createdAt, inputItems, outputItems: response.output || [], context });
    }
    return response;
  }

  return { payload, wantStream: payload.stream === true, transform, finish };
}
