// src/models.mjs 单元测试：回退 / 去重 / 忽略无效 / 持久化跨进程重载
// 运行：node --test test/models.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

// config.mjs 在 import 时就 fail-fast 校验必需 env，故先注入再动态 import。
const STATE = join(tmpdir(), `cnb2api-models-unit-${process.pid}.json`);
process.env.PROXY_KEY = 'test-key';
process.env.CNB_TOKEN = 'test-token';
process.env.CNB_REPO_SLUG = 'test/repo';
process.env.PROXY_MODELS = 'fallback-a,fallback-b';
process.env.PROXY_MODELS_STATE = STATE;

const models = await import('../src/models.mjs');

test.before(() => rmSync(STATE, { force: true }));
test.after(() => rmSync(STATE, { force: true }));

test('尚无嗅探样本时 list() 回退 PROXY_MODELS', () => {
  assert.deepEqual(models.list(), ['fallback-a', 'fallback-b']);
  assert.equal(models.snapshot().source, 'configured');
});

test('observe() 登记真实名并切换为 upstream 来源', () => {
  models.observe('deepseek-v4.1-flash');
  assert.deepEqual(models.list(), ['deepseek-v4.1-flash']);
  assert.equal(models.snapshot().source, 'upstream');
});

test('observe() 去重：同名只登记一次，保持首见顺序', () => {
  models.observe('deepseek-v4.1-flash');
  models.observe('glm-5.3-flash');
  assert.deepEqual(models.list(), ['deepseek-v4.1-flash', 'glm-5.3-flash']);
});

test('observe() 忽略空串 / 非字符串 / "unknown" 占位', () => {
  models.observe('');
  models.observe('   ');
  models.observe(undefined);
  models.observe(null);
  models.observe(42);
  models.observe('unknown');
  assert.deepEqual(models.list(), ['deepseek-v4.1-flash', 'glm-5.3-flash']);
});

test('observe() 落盘持久化', () => {
  assert.ok(existsSync(STATE), 'state file should be written after discovery');
  const parsed = JSON.parse(readFileSync(STATE, 'utf8'));
  assert.deepEqual(parsed.models, ['deepseek-v4.1-flash', 'glm-5.3-flash']);
  assert.ok(typeof parsed.updated_at === 'string');
});

test('重启后从状态文件加载（跨进程）', () => {
  // 全新进程重新 import：等价于 workspace 热重启后 boot。
  // 注意 models.mjs 加载状态时会 log.info 到 stdout，故用 RESULT 前缀标记解析。
  const script = `import('${new URL('../src/models.mjs', import.meta.url).pathname}').then((m)=>process.stdout.write('RESULT' + JSON.stringify(m.list()) + '\\n'))`;
  const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT'));
  assert.ok(line, `no RESULT line in child stdout: ${r.stdout}`);
  assert.deepEqual(JSON.parse(line.slice('RESULT'.length)), ['deepseek-v4.1-flash', 'glm-5.3-flash']);
});

test('observeModelMeta 记录能力字段并持久化，listWithMeta 输出附加字段', () => {
  models.observeModelMeta('deepseek-v4.1-flash', {
    context_window: 1_000_000, max_output_tokens: 8192, reasoning_efforts: ['none', 'high'],
  }, 'upstream');
  assert.equal(models.metaFor('deepseek-v4.1-flash').context_window, 1_000_000);
  const m = models.listWithMeta().find((x) => x.id === 'deepseek-v4.1-flash');
  assert.equal(m.context_window, 1_000_000);
  assert.equal(m.max_output_tokens, 8192);
  assert.deepEqual(m.reasoning_efforts, ['none', 'high']);
  const parsed = JSON.parse(readFileSync(STATE, 'utf8'));
  assert.equal(parsed.meta['deepseek-v4.1-flash'].context_window, 1_000_000);
  assert.deepEqual(parsed.models, ['deepseek-v4.1-flash', 'glm-5.3-flash']);
});

test('旧字符串状态文件仍可加载', () => {
  const legacy = join(tmpdir(), `cnb2api-models-legacy-${process.pid}.json`);
  writeFileSync(legacy, JSON.stringify({ models: ['legacy-a'] }));
  const script = `import('${new URL('../src/models.mjs', import.meta.url).pathname}').then((m)=>process.stdout.write('RESULT' + JSON.stringify(m.list()) + '\\n'))`;
  const r = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, PROXY_MODELS_STATE: legacy }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT'));
  assert.deepEqual(JSON.parse(line.slice('RESULT'.length)), ['legacy-a']);
  rmSync(legacy, { force: true });
});

test('静态目录：国内 provider 提供完整模型列表与已知能力', async () => {
  const { catalogIds, catalogMeta } = await import('../src/models-catalog.mjs');
  const ids = catalogIds('workbuddy');
  for (const id of ['auto', 'hy4-preview', 'deepseek-v4.1-flash', 'glm-5.3-flash', 'kimi-k3']) {
    assert.ok(ids.includes(id), `missing ${id}`);
  }
  const flash = catalogMeta('deepseek-v4.1-flash', 'workbuddy');
  assert.equal(flash.context_window, 1_000_000);
  assert.equal(flash.max_output_tokens, 128_000);
  assert.ok(flash.reasoning_efforts.includes('none'));
  assert.deepEqual(flash.input_modalities, ['text', 'image']);
  assert.deepEqual(catalogMeta('glm-5.3', 'workbuddy-ai').input_modalities, ['text']);
});

test('PROXY_MODELS_PROVIDER=workbuddy-ai 切换目录', () => {
  const script = `import('${new URL('../src/models.mjs', import.meta.url).pathname}').then((m)=>process.stdout.write('RESULT' + JSON.stringify(m.listWithMeta().map(x=>x.id)) + '\\n'))`;
  const r = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, PROXY_MODELS_PROVIDER: 'workbuddy-ai' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT')).slice('RESULT'.length));
  assert.ok(out.includes('gpt-5.5'));
  assert.ok(!out.includes('hy4-preview'), 'China-only catalog entries must not leak');
});

test('PROXY_MODELS_CATALOG=strict 只暴露嗅探到的模型', () => {
  const script = `import('${new URL('../src/models.mjs', import.meta.url).pathname}').then((m)=>process.stdout.write('RESULT' + JSON.stringify(m.listWithMeta().map(x=>x.id)) + '\\n'))`;
  const r = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, PROXY_MODELS_CATALOG: 'strict', PROXY_MODEL_1M_SUFFIX: '0' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT')).slice('RESULT'.length));
  assert.deepEqual(out, ['deepseek-v4.1-flash', 'glm-5.3-flash']);
});

test('PROXY_MODELS_CATALOG_FILE 注入本地插件目录', () => {
  const file = join(tmpdir(), `cnb2api-catalog-${process.pid}.json`);
  writeFileSync(file, JSON.stringify([{ id: 'local-hy', name: 'Local HY', context_window: 65536, input_modalities: ['text'] }]));
  const script = `import('${new URL('../src/models.mjs', import.meta.url).pathname}').then((m)=>process.stdout.write('RESULT' + JSON.stringify(m.listWithMeta().find(x=>x.id==='local-hy')) + '\\n'))`;
  const r = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, PROXY_MODELS_CATALOG_FILE: file }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT')).slice('RESULT'.length));
  assert.equal(out.context_window, 65536);
  assert.equal(out.meta_source, 'catalog_file');
  rmSync(file, { force: true });
});

test('PROXY_MODEL_1M_SUFFIX=1 广告 [1m]，但 metaFor 按基础 ID 命中', () => {
  const script = `import('${new URL('../src/models.mjs', import.meta.url).pathname}').then((m)=>process.stdout.write('RESULT' + JSON.stringify({ids:m.listWithMeta().map(x=>x.id),meta:m.metaFor('deepseek-v4.1-flash[1m]')}) + '\\n'))`;
  const r = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, PROXY_MODEL_1M_SUFFIX: '1' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT'));
  const out = JSON.parse(line.slice('RESULT'.length));
  assert.ok(out.ids.includes('deepseek-v4.1-flash[1m]'));
  assert.equal(out.meta.context_window, 1_000_000);
});
