// http server + 路由
import http from 'node:http';
import { config } from './config.mjs';
import { checkAuth } from './auth.mjs';
import { forward } from './proxy.mjs';
import { log, newReqId } from './log.mjs';
import { snapshot as usageSnapshot } from './usage.mjs';
import { listWithMeta } from './models.mjs';
import { fromAnthropicRequest, toAnthropicResponse, AnthropicStream, countTokensEstimate, frame, ProtocolError } from './anthropic.mjs';
import { createResponsesAdapter, ResponsesProtocolError } from './responses.mjs';
import { fetchQuota } from './quota.mjs';
import { estimateTokens } from './context-usage.mjs';

function send(res, status, body, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  res.writeHead(status, headers);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let oversized = false;
    let settled = false;
    const settle = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    req.on('data', (c) => {
      if (oversized) return; // 超限后继续丢弃到达的数据，让 413 响应能干净送达
      size += c.length;
      if (size > maxBytes) {
        oversized = true;
        chunks.length = 0;
        settle(reject, Object.assign(new Error('body too large'), { code: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!oversized) { settle(resolve, Buffer.concat(chunks).toString('utf8')); } });
    // 客户端 body 未读完就断开（ECONNRESET/半途 FIN）：必须 settle 挂起的 Promise，
    // 否则 await readJsonBody 的 handler 永久悬挂（闭包泄漏 + finally 访问日志永不落）。
    // req.complete 保证正常读完后的 close 不误伤。
    const onGone = () => {
      if (settled || oversized || req.complete) return;
      settle(reject, Object.assign(new Error('client aborted mid-body'), { code: 'CLIENT_ABORTED' }));
    };
    req.on('error', onGone);
    req.on('close', onGone);
  });
}

// 鉴权失败统一出口（带失败计数限速 + Retry-After）
function sendAuthFailure(res, auth, reqId, path) {
  log.warn(reqId, 'auth failed', { status: auth.status, path });
  const h = auth.retryAfterSec ? { 'Retry-After': String(auth.retryAfterSec) } : {};
  return send(res, auth.status, auth.body, h);
}

// OpenAI 形态错误体 → Anthropic error envelope（/v1/messages 专用；上游透传体只有 error.message 可靠）
function anthropicError(status, body) {
  const message = body?.error?.message || `upstream error (HTTP ${status})`;
  let type = status === 401 || status === 403 ? 'authentication_error'
    : status === 429 ? 'rate_limit_error'
    : status >= 500 ? 'api_error'
    : 'invalid_request_error';
  if (body?.error?.code === 'context_length_exceeded') type = 'request_too_large';
  const error = { type, message };
  if (body?.error?.request_id) error.request_id = body.error.request_id;
  if (body?.error?.param) error.param = body.error.param;
  if (body?.error?.context) error.context = body.error.context;
  return { type: 'error', error };
}

// Responses 协议错误体：协议校验错误回本地消息；上游错误只回安全分类，
// 原始 body（可能含内部路由/凭据片段）只进日志。
function responsesProtocolError(message) {
  return { error: { message: String(message).slice(0, 300), type: 'invalid_request_error', param: null, code: null } };
}

function responsesUpstreamError(status, body) {
  const context = body?.error?.context;
  const code = body?.error?.code || null;
  const type = context ? 'invalid_request_error'
    : status === 401 || status === 403 ? 'authentication_error'
    : status === 429 ? 'rate_limit_error'
    : status >= 500 ? 'server_error'
    : 'invalid_request_error';
  const message = context ? 'context length exceeded, compress or shorten the conversation'
    : status === 429 ? 'upstream rate limited'
    : status >= 500 ? 'upstream error'
    : `upstream rejected request (HTTP ${status})`;
  return {
    error: {
      message, type, code,
      param: body?.error?.param || null,
      ...(body?.error?.request_id ? { request_id: body.error.request_id } : {}),
      ...(context ? { context } : {}),
    },
  };
}

// 读请求体并校验 JSON；失败时已写响应并返回 null。envelope=true 时错误包 Anthropic 形态
async function readJsonBody(req, res, reqId, { envelope = false } = {}) {
  let raw;
  try {
    raw = await readBody(req, config.maxBodyBytes);
  } catch (e) {
    if (e.code === 413) send(res, 413, envelope ? anthropicError(413, { error: { message: 'request body exceeds limit' } }) : { error: { message: 'request body exceeds limit', type: 'invalid_request_error' } });
    else if (e.code !== 'CLIENT_ABORTED') throw e; // 客户端断开无响应可写，静默终结
    return null;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    send(res, 400, envelope ? anthropicError(400, { error: { message: 'request body is not valid JSON' } }) : { error: { message: 'request body is not valid JSON', type: 'invalid_request_error' } });
    return null;
  }
  // 合法 JSON ≠ 合法请求体：null/数字/字符串/数组都是合法 JSON，但流入下游会
  // 退化（null 体会静默挂起不回包、原始类型触发内部 TypeError 变误导性 502），
  // 在唯一解析点统一 400，三条路由（chat/messages/count_tokens）一并兜住
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    send(res, 400, envelope ? anthropicError(400, { error: { message: 'request body must be a JSON object' } }) : { error: { message: 'request body must be a JSON object', type: 'invalid_request_error' } });
    return null;
  }
  return parsed;
}

async function handleChatCompletions(req, res, reqId) {
  const auth = checkAuth(req);
  if (!auth.ok) return sendAuthFailure(res, auth, reqId, req.url);

  const parsed = await readJsonBody(req, res, reqId);
  if (parsed === null) return;

  const wantStream = parsed.stream === true;
  const out = await forward({ reqId, payload: parsed, wantStream, res });
  if (out.handled) return; // 流式：proxy.mjs 已写完响应
  return send(res, out.status, out.body);
}

async function handleResponses(req, res, reqId) {
  const auth = checkAuth(req);
  if (!auth.ok) return sendAuthFailure(res, auth, reqId, req.url);

  const parsed = await readJsonBody(req, res, reqId);
  if (parsed === null) return;

  let adapter;
  try {
    adapter = createResponsesAdapter(parsed);
  } catch (e) {
    if (e instanceof ResponsesProtocolError) return send(res, e.status, responsesProtocolError(e.message));
    throw e;
  }

  const out = await forward({
    reqId, payload: adapter.payload, wantStream: adapter.wantStream, res, transform: adapter.transform,
  });
  if (out.handled) {
    adapter.finish(); // 流式：forward 已等流结束，适配器此时能拿到完整 result
    return;
  }
  if (out.status >= 400) return send(res, out.status, responsesUpstreamError(out.status, out.body));
  const body = adapter.finish(out.body); // 非流式：forward 已调用 transform.response
  return send(res, out.status, body);
}

// /quota 的短缓存 + 并发去重：CNB charge API 不该被每个监控轮询打穿。
let quotaCache = null;
async function cachedQuota(org, token) {
  const now = Date.now();
  if (quotaCache && quotaCache.org === org && quotaCache.token === token
    && quotaCache.value && now - quotaCache.at < config.quotaCacheMs) return quotaCache.value;
  if (quotaCache && quotaCache.org === org && quotaCache.token === token && quotaCache.pending) return quotaCache.pending;
  const pending = fetchQuota({ org, token, base: config.quotaBase });
  quotaCache = { org, token, at: now, pending };
  try {
    const value = await pending;
    quotaCache = { org, token, at: Date.now(), value };
    return value;
  } catch (e) {
    if (quotaCache && quotaCache.pending) quotaCache = null;
    throw e;
  }
}

async function handleQuota(req, res, reqId) {
  const auth = checkAuth(req);
  if (!auth.ok) return sendAuthFailure(res, auth, reqId, req.url);
  const org = (config.repo || '').split('/')[0];
  if (!org) return send(res, 400, { error: { message: 'CNB_REPO_SLUG is not configured', type: 'invalid_request_error' } });
  try {
    return send(res, 200, await cachedQuota(org, config.upstreamToken));
  } catch (e) {
    // 原始错误体可能带 CNB 路由与请求细节：只进日志，回包给安全分类。
    const message = String(e?.message || e);
    log.error(reqId, 'quota fetch failed', { err: message.slice(0, 200) });
    const code = Number(message.match(/HTTP (\d{3})/)?.[1] || 0);
    const status = code === 400 || code === 429 ? code : 502;
    const text = code === 400 ? 'invalid quota request'
      : code === 429 ? 'upstream quota rate limited'
      : code === 401 || code === 403 ? 'upstream quota authorization failed'
      : 'failed to fetch quota from upstream';
    return send(res, status, { error: { message: text, type: status === 429 ? 'rate_limit_error' : 'server_error' } });
  }
}

const server = http.createServer(async (req, res) => {
  const reqId = newReqId();
  const started = Date.now();
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  try {
    if (req.method === 'OPTIONS') return send(res, 204, '');

    if (req.url === '/health') {
      // /health is unauthenticated by design (probing): it must leak nothing
      // about where the proxy lives — no repo identity here.
      return send(res, 200, { status: 'ok', uptime_sec: Math.round(process.uptime()) });
    }

    // token usage snapshot (auth required). Expose it for external sync/monitoring
    // if you want; totals are per-boot in-memory and reset on restart.
    if (req.url === '/usage') {
      const auth = checkAuth(req);
      if (!auth.ok) return sendAuthFailure(res, auth, reqId, req.url);
      return send(res, 200, usageSnapshot());
    }

    if (req.url.split('?')[0] === '/quota') {
      await handleQuota(req, res, reqId);
      return;
    }

    if (req.url === '/v1/models' || req.url === '/models') {
      // 模型列表需要鉴权（key 不对同样计失败）；health 保持免鉴权供探测
      const auth = checkAuth(req);
      if (!auth.ok) return sendAuthFailure(res, auth, reqId, req.url);
      // 优先返回嗅探到的上游真实模型名；尚无样本时回退 PROXY_MODELS（见 models.mjs）
      return send(res, 200, { object: 'list', data: listWithMeta() });
    }

    if (req.method === 'POST' && req.url.split('?')[0].endsWith('/chat/completions')) {
      // 必须 await：裸 return 让外层 try/catch 捕不到 handler 内的异常
      //（async 函数异常变 unhandledRejection），finally 也会提前执行、ms 记成假数据
      await handleChatCompletions(req, res, reqId);
      return;
    }

    // OpenAI Responses 协议（codex 等客户端）：入站 item 翻成 chat 消息后再走同一转发链
    if (req.method === 'POST' && req.url.split('?')[0].endsWith('/responses')) {
      await handleResponses(req, res, reqId);
      return;
    }

    // Anthropic Messages 协议（claude code 直连）：翻译成上游 OpenAI 端点
    if (req.method === 'POST' && req.url.split('?')[0].endsWith('/messages/count_tokens')) {
      const auth = checkAuth(req);
      if (!auth.ok) return sendAuthFailure(res, auth, reqId, req.url);
      const bodyRes = await readJsonBody(req, res, reqId, { envelope: true });
      if (!bodyRes) return; // 错误响应已写
      return send(res, 200, countTokensEstimate(bodyRes));
    }

    if (req.method === 'POST' && req.url.split('?')[0].endsWith('/messages')) {
      const auth = checkAuth(req);
      if (!auth.ok) return sendAuthFailure(res, auth, reqId, req.url);

      const anthropicBody = await readJsonBody(req, res, reqId, { envelope: true });
      if (!anthropicBody) return;
      const requestId = `${reqId}${Date.now().toString(36)}`;

      let openaiPayload;
      try {
        openaiPayload = fromAnthropicRequest(anthropicBody, {
          allowThinking: config.allowThinking,
          thinkingMinTokens: config.thinkingMinTokens,
          thinkingMaxTokens: config.thinkingMaxTokens,
          shapeFix: config.shapeFix,
          media: config.anthropicMedia,
          toolIdSafe: config.toolIdSafe,
        });
      } catch (e) {
        if (e instanceof ProtocolError) {
          return send(res, e.status, { type: 'error', error: { type: 'invalid_request_error', message: e.message } });
        }
        throw e;
      }
      const clientModel = anthropicBody.model || '';
      const wantStream = openaiPayload.stream === true;

      const transform = {
        // 流式：OpenAI chunk → Anthropic 事件
        stream: new AnthropicStream({
          model: clientModel, requestId,
          mergeReasoning: config.reasoningMerge,
          usageDetails: config.usageDetails,
          estimatedInputTokens: config.contextEstimate ? estimateTokens(openaiPayload) : 0,
        }),
        frame,
        pingMs: config.anthropicPingMs,
        // 非流式：OpenAI 聚合对象 → Messages
        response: (body, ctx) => toAnthropicResponse(body, {
          model: clientModel, requestId,
          nameMap: ctx?.nameMap || {},
          idMap: openaiPayload.idMap || ctx?.idMap || null,
          stopSequence: ctx?.stopSequence || null,
          usageDetails: config.usageDetails,
        }),
      };

      const out = await forward({ reqId, payload: openaiPayload, wantStream, res, transform });
      if (out.handled) return; // 流式已写完
      // 非流式：成功 → Messages；上游错误 → 包 Anthropic error envelope
      if (out.status >= 400) return send(res, out.status, anthropicError(out.status, out.body));
      return send(res, out.status, out.body);
    }

    return send(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });
  } catch (e) {
    log.error(reqId, 'handler crash', { err: String(e).slice(0, 300) });
    return send(res, 500, { error: { message: 'internal error' } });
  } finally {
    log.info(reqId, 'request', { method: req.method, path: req.url, ms: Date.now() - started });
  }
});

server.listen(config.port, '0.0.0.0', () => {
  log.info('-', 'listening', { port: config.port, upstream: config.upstreamUrl, models: config.models });
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { log.info('-', `got ${sig}, closing`); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
}
