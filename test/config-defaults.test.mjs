import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = `import('${new URL('../src/config.mjs', import.meta.url).pathname}').then(({config})=>process.stdout.write('RESULT'+JSON.stringify({
  allowThinking: config.allowThinking,
  model1mSuffix: config.model1mSuffix,
  quotaCacheMs: config.quotaCacheMs,
  responsesTtlMs: config.responsesTtlMs,
  signatureTtlMs: config.signatureTtlMs,
  shapeMemoryTtlMs: config.shapeMemoryTtlMs,
  modelsCatalog: config.modelsCatalog,
})+'\\n'))`;

function load(env = {}) {
  const r = spawnSync(process.execPath, ['-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env, PROXY_KEY: 'k', CNB_TOKEN: 't', CNB_REPO_SLUG: 'o/r',
      UPSTREAM_OVERRIDE: 'http://127.0.0.1:1', ...env,
    },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT'));
  assert.ok(line, `no RESULT line: ${r.stdout}`);
  return JSON.parse(line.slice('RESULT'.length));
}

test('magpie 对齐的默认值：思考放行、1m 别名、3 分钟额度缓存、长会话 TTL', () => {
  const c = load();
  assert.equal(c.allowThinking, true);
  assert.equal(c.model1mSuffix, true);
  assert.equal(c.quotaCacheMs, 180_000);
  assert.equal(c.responsesTtlMs, 21_600_000);
  assert.equal(c.signatureTtlMs, 21_600_000);
  assert.equal(c.shapeMemoryTtlMs, 21_600_000);
  assert.equal(c.modelsCatalog, '1');
});

test('所有新默认均可由环境变量关闭/覆盖', () => {
  const c = load({
    CNB2API_ALLOW_THINKING: '0', PROXY_MODEL_1M_SUFFIX: '0', PROXY_QUOTA_CACHE_MS: '1000',
    PROXY_RESPONSES_TTL_MS: '1000', PROXY_SIGNATURE_TTL_MS: '1000', PROXY_SHAPE_MEMORY_TTL_MS: '1000',
    PROXY_MODELS_CATALOG: 'strict',
  });
  assert.equal(c.allowThinking, false);
  assert.equal(c.model1mSuffix, false);
  assert.equal(c.quotaCacheMs, 1000);
  assert.equal(c.responsesTtlMs, 1000);
  assert.equal(c.signatureTtlMs, 1000);
  assert.equal(c.shapeMemoryTtlMs, 1000);
  assert.equal(c.modelsCatalog, 'strict');
});
