import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateTokens, normalizeModelMeta, stripModelSuffix, advertiseModelId,
  parseContextLimit, classifyRefusalShape, safeErrorDetails, stripRefusalShape,
} from '../src/context-usage.mjs';

test('零依赖 token 估算：ASCII / CJK / emoji 与消息工具开销', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.ok(estimateTokens('你好世界') >= 4);
  assert.ok(estimateTokens('😀😀') >= 2);
  assert.ok(estimateTokens('aaaa') < estimateTokens('你你你你'));
  const payload = {
    system: 'be brief',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
      { role: 'assistant', content: 'ok', tool_calls: [{ function: { name: 'f', arguments: '{}' } }] },
    ],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
  };
  const n = estimateTokens(payload);
  assert.ok(n > 100, '媒体 part 不能按 0 token 计');
  assert.equal(estimateTokens(payload), n, '纯函数可重复');
});

test('模型能力元数据归一化与 1m 后缀', () => {
  assert.deepEqual(normalizeModelMeta({ contextWindow: 1_000_000, maxOutputTokens: 8192, reasoningEfforts: ['high', 'HIGH', 'none'] }), {
    context_window: 1_000_000, max_output_tokens: 8192, reasoning_efforts: ['high', 'none'],
  });
  assert.equal(normalizeModelMeta({}), null);
  assert.equal(stripModelSuffix('deepseek-v4.1-flash[1m]'), 'deepseek-v4.1-flash');
  assert.equal(advertiseModelId('deepseek-v4.1-flash', true), 'deepseek-v4.1-flash[1m]');
  assert.equal(advertiseModelId('deepseek-v4.1-flash[1m]', true), 'deepseek-v4.1-flash[1m]');
});

test('prompt-too-long 解析：只认明确上限', () => {
  assert.deepEqual(parseContextLimit(400, '{"error":{"message":"prompt is too long: 150000 > 131072"}}'), { used: 150000, limit: 131072 });
  assert.deepEqual(parseContextLimit(400, 'maximum context length is 8192 tokens'), { used: undefined, limit: 8192 });
  assert.equal(parseContextLimit(400, 'bad parameter'), null);
  assert.equal(parseContextLimit(500, 'prompt is too long: 1 > 2'), null);
  assert.equal(parseContextLimit(400, 'code 11128 unapproved channel'), null);
});

test('拒绝形状归因：明确字段才记忆，11128/11159 不误判', () => {
  assert.equal(classifyRefusalShape(400, 'unsupported output_config.effort'), 'output_config');
  assert.equal(classifyRefusalShape(400, 'image_url not supported'), 'media');
  assert.equal(classifyRefusalShape(400, 'invalid function call parameters'), 'tool_schema');
  assert.equal(classifyRefusalShape(400, 'code 11128 unapproved channel'), null);
  assert.equal(classifyRefusalShape(400, 'Invalid `signature` in `thinking` block 11159'), null);
  assert.equal(classifyRefusalShape(500, 'output_config'), null);
});

test('安全错误细节：只保留短字段并去掉 URL', () => {
  const d = safeErrorDetails('{"requestId":"req_1","msg":"see https://secret.example/x","param":"messages.0","token":"SECRET"}');
  assert.equal(d.request_id, 'req_1');
  assert.equal(d.param, 'messages.0');
  assert.equal(d.message, 'see [url]');
  assert.equal(d.token, undefined);
  assert.deepEqual(safeErrorDetails('{"requestId":"x"}', { enabled: false }), {});
});

test('拒绝形状降级：output_config / media / 内嵌 system', () => {
  const p = {
    output_config: { effort: 'high' },
    messages: [
      { role: 'system', content: 'first' },
      { role: 'system', content: 'inner' },
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'u' } }] },
    ],
  };
  const out = stripRefusalShape(stripRefusalShape(p, 'output_config'), 'media');
  assert.equal(out.output_config, undefined);
  assert.equal(out.messages[2].content.length, 1);
  const inner = stripRefusalShape(p, 'inner_system');
  assert.equal(inner.messages[0].role, 'system');
  assert.equal(inner.messages[1].role, 'user');
  assert.equal(p.messages[1].role, 'system', '不改动调用方对象');
});
