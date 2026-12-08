// /quota HTTP 端点测试：mock CNB charge API，不打真实接口
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MOCK_PORT = 19121;
const PROXY_PORT = 19122;
const KEY = 'quota-key-12345';
const STATE_PATH = join(tmpdir(), `cnb2api-quota-route-test-${process.pid}.json`);
const state = { calls: 0, fail: 0 };

const mockServer = http.createServer((req, res) => {
  state.calls += 1;
  if (state.fail) {
    res.writeHead(state.fail, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ msg: 'internal detail that must not leak' }));
    return;
  }
  const body = req.url.endsWith('/charge/quota')
    ? { credit_in_milli: { total: 1_000_000 }, dev_in_sec: { total: 5_760_000 }, ci_in_sec: { total: 576_000 } }
    : { credit_in_milli: 390, dev_in_sec: 7200, ci_in_sec: 0 };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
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
      PROXY_MODELS_STATE: STATE_PATH, PROXY_QUOTA_BASE: `http://127.0.0.1:${MOCK_PORT}`,
      PROXY_QUOTA_CACHE_MS: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitPort(PROXY_PORT);
});
test.after(() => { proxy?.kill('SIGTERM'); mockServer.close(); });

function quota(headers = { Authorization: `Bearer ${KEY}` }) {
  return fetch(`http://127.0.0.1:${PROXY_PORT}/quota`, { headers });
}

test('/quota 需要鉴权', async () => {
  assert.equal((await quota({})).status, 401);
});

test('/quota 返回规范化快照且命中缓存', async () => {
  const r = await quota();
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.org, 'test');
  assert.equal(j.credits.total, 1000);
  assert.equal(j.credits.used, 0.39);
  assert.equal(j.dev.total, 1600);
  const afterFirst = state.calls;
  assert.equal(afterFirst, 2);
  await quota();
  assert.equal(state.calls, afterFirst, 'TTL 内不应再次打 CNB charge API');
});

test('/quota 上游 429 映射且不泄漏原始 body', async () => {
  await new Promise((r) => setTimeout(r, 100));
  state.fail = 429;
  try {
    const r = await quota();
    assert.equal(r.status, 429);
    const j = await r.json();
    assert.equal(j.error.type, 'rate_limit_error');
    assert.ok(!JSON.stringify(j).includes('internal detail'), '原始上游错误体不得回给客户端');
  } finally {
    state.fail = 0;
  }
});
