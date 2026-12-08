// OpenAI Responses 协议端到端测试：mock 上游，不打真实 CNB API
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MOCK_PORT = 19111;
const PROXY_PORT = 19112;
const KEY = 'resp-key-12345';
const STATE_PATH = join(tmpdir(), `cnb2api-responses-test-${process.pid}.json`);
const state = { lastBody: null, calls: 0 };

const mockServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const parsed = JSON.parse(raw);
    state.lastBody = parsed;
    state.calls += 1;
    if (parsed.model === 'mock-context') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'prompt is too long: 200000 > 131072', requestId: 'req_ctx' } }));
      return;
    }
    const chunks = [];
    if (parsed.model === 'mock-tool') {
      chunks.push({ id: 'c1', model: parsed.model, choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city"' } }] } }] });
      chunks.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"SF"}' } }] } }] });
      chunks.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } });
    } else if (parsed.model === 'mock-reasoning') {
      chunks.push({ id: 'c2', model: parsed.model, choices: [{ delta: { reasoning_content: 'thinking' } }] });
      chunks.push({ choices: [{ delta: { content: 'answer' } }] });
      chunks.push({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 } });
    } else if (parsed.model === 'mock-refusal') {
      chunks.push({ id: 'c3', model: parsed.model, choices: [{ delta: { content: "Sorry, I can't respond to this question." } }] });
      chunks.push({ choices: [{ delta: {}, finish_reason: 'content_filter' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
    } else {
      chunks.push({ id: 'c4', model: parsed.model, choices: [{ delta: { content: 'hello' } }] });
      chunks.push({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function waitPort(port) {
  const t0 = Date.now();
  for (;;) {
    try { await fetch(`http://127.0.0.1:${port}/health`); return; } catch {}
    if (Date.now() - t0 > 5000) throw new Error(`port ${port} not up`);
    await new Promise((r) => setTimeout(r, 80));
  }
}

let proxy;
test.before(async () => {
  rmSync(STATE_PATH, { force: true });
  await new Promise((r) => mockServer.listen(MOCK_PORT, r));
  proxy = spawn(process.execPath, ['src/server.mjs'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env, PROXY_PORT: String(PROXY_PORT), PROXY_KEY: KEY, CNB_REPO_SLUG: 'test/repo',
      CNB_TOKEN: 'test-token', UPSTREAM_OVERRIDE: `http://127.0.0.1:${MOCK_PORT}`,
      PROXY_MODELS_STATE: STATE_PATH, PROXY_RESPONSES_TTL_MS: '60000',
      PROXY_MODEL_META: JSON.stringify({ 'mock-model': { context_window: 131072, max_output_tokens: 8192 } }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitPort(PROXY_PORT);
});
test.after(() => { proxy?.kill('SIGTERM'); mockServer.close(); });

function responses(body, headers = { Authorization: `Bearer ${KEY}` }) {
  return fetch(`http://127.0.0.1:${PROXY_PORT}/v1/responses`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}

function parseSse(text) {
  return text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
}

test('鉴权失败返回 401', async () => {
  const r = await responses({ model: 'mock-model', input: 'hi' }, {});
  assert.equal(r.status, 401);
});

test('非流式：response 对象、output_text 与 usage', async () => {
  const r = await responses({ model: 'mock-model', input: 'hi', stream: false, store: false });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.object, 'response');
  assert.equal(j.status, 'completed');
  assert.equal(j.store, false);
  assert.equal(j.output[0].type, 'message');
  assert.equal(j.output[0].content[0].type, 'output_text');
  assert.equal(j.output[0].content[0].text, 'hello');
  assert.deepEqual(j.usage, {
    input_tokens: 10, output_tokens: 2, total_tokens: 12,
    input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
  });
  assert.equal(state.lastBody.messages.at(-1).content, 'hi');
});

test('instructions / tools / max_output_tokens 映射到 chat 请求', async () => {
  const r = await responses({
    model: 'mock-model', input: 'hi', instructions: 'be brief', store: false,
    max_output_tokens: 512,
    tools: [{ type: 'function', name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    tool_choice: { type: 'function', name: 'get_weather' },
  });
  assert.equal(r.status, 200);
  await r.json();
  assert.equal(state.lastBody.messages[0].role, 'system');
  assert.equal(state.lastBody.messages[0].content, 'be brief');
  assert.equal(state.lastBody.tools[0].function.name, 'get_weather');
  assert.equal(state.lastBody.max_tokens, 512);
  assert.deepEqual(state.lastBody.tool_choice, { type: 'function', function: { name: 'get_weather' } });
});

test('流式：事件序列与 completed 快照', async () => {
  const r = await responses({ model: 'mock-model', input: 'hi', stream: true, store: false });
  assert.equal(r.status, 200);
  const events = parseSse(await r.text());
  const names = events.map((e) => e.type);
  assert.ok(names.includes('response.created'));
  assert.ok(names.includes('response.output_text.delta'));
  assert.ok(names.includes('response.output_text.done'));
  assert.ok(names.includes('response.output_item.done'));
  const completed = events.find((e) => e.type === 'response.completed');
  assert.equal(completed.response.status, 'completed');
  assert.equal(completed.response.output[0].content[0].text, 'hello');
});

test('工具调用 → function_call item', async () => {
  const r = await responses({ model: 'mock-tool', input: 'weather?', store: false });
  const j = await r.json();
  const fc = j.output.find((o) => o.type === 'function_call');
  assert.equal(fc.call_id, 'call_1');
  assert.equal(fc.name, 'get_weather');
  assert.equal(JSON.parse(fc.arguments).city, 'SF');
});

test('reasoning item + previous_response_id 回放上下文', async () => {
  const first = await responses({ model: 'mock-reasoning', input: 'why?', store: true });
  const saved = await first.json();
  assert.ok(saved.output.some((o) => o.type === 'reasoning'));

  const second = await responses({ model: 'mock-model', input: 'next', previous_response_id: saved.id, store: false });
  assert.equal(second.status, 200);
  await second.json();
  const roles = state.lastBody.messages.map((m) => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'user']);
  // CodeBuddy 上游只认 reasoning；reasoning_content 在出站前已归一。
  assert.equal(state.lastBody.messages[1].reasoning, 'thinking');
  assert.equal(state.lastBody.messages[1].content, 'answer');
  assert.equal(state.lastBody.messages[2].content, 'next');
});

test('content_filter 拒答行被清空', async () => {
  const r = await responses({ model: 'mock-refusal', input: 'bad', store: false });
  const j = await r.json();
  assert.equal(j.status, 'incomplete');
  assert.equal(j.incomplete_details.reason, 'content_filter');
  assert.equal(j.output[0].content[0].text, '');
});

test('未知 previous_response_id / item_reference / 非法 input → 400', async () => {
  for (const body of [
    { model: 'mock-model', input: 'hi', previous_response_id: 'resp_unknown' },
    { model: 'mock-model', input: [{ type: 'item_reference', id: 'item_unknown' }] },
    { model: 'mock-model', input: 42 },
  ]) {
    const r = await responses(body);
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.equal(j.error.type, 'invalid_request_error');
  }
});

test('上下文超限：Responses error envelope 带 context 与 request_id', async () => {
  const r = await responses({ model: 'mock-context', input: 'hi', store: false });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error.code, 'context_length_exceeded');
  assert.equal(j.error.request_id, 'req_ctx');
  assert.equal(j.error.context.limit, 131072);
});

test('响应携带模型上下文窗口与输出上限', async () => {
  const r = await responses({ model: 'mock-model', input: 'hi', store: false });
  const j = await r.json();
  assert.equal(j.context_window, 131072);
  assert.equal(j.max_output_tokens, 8192);
  assert.equal(j.usage.input_tokens, 10);
});

test('input_image / input_file 真实转发为 chat 多段 content', async () => {
  const r = await responses({
    model: 'mock-model', store: false,
    input: [{
      type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'look' },
        { type: 'input_image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
        { type: 'input_file', file: { filename: 'a.txt', file_data: 'data:text/plain;base64,QQ==' } },
      ],
    }],
  });
  assert.equal(r.status, 200);
  await r.json();
  assert.deepEqual(state.lastBody.messages[0].content, [
    { type: 'text', text: 'look' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    { type: 'file', file: { filename: 'a.txt', file_data: 'data:text/plain;base64,QQ==' } },
  ]);
});
