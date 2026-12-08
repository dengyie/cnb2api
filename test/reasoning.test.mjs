import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRefusalText, contentFilterText, mergeExtraFields, SignatureCollector,
  SignatureStore, applySignaturesToMessages, ReasoningCoalescer, isInvalidSignatureError,
} from '../src/reasoning.mjs';

test('content_filter 只清独立拒答行', () => {
  assert.equal(isRefusalText("\nSorry, I can't respond to this question.\n"), true);
  assert.equal(contentFilterText("Sorry, I can't respond to this question.", 'content_filter'), '');
  assert.equal(contentFilterText('部分回答。', 'content_filter'), '部分回答。');
  assert.equal(contentFilterText("Sorry, I can't respond to this question.", 'stop'), "Sorry, I can't respond to this question.");
});

test('extra_fields 一层深度合并', () => {
  const merged = mergeExtraFields(
    { reasoning_detail: { content_signature: 'sig', text: 'a' }, _meta: { x: 1 } },
    { reasoning_detail: { text: 'b' }, _meta: { y: 2 } },
  );
  assert.deepEqual(merged, { reasoning_detail: { content_signature: 'sig', text: 'b' }, _meta: { x: 1, y: 2 } });
});

test('签名收集 → 存储 → 按 tool id / 正文回填与失效丢弃', () => {
  const c = new SignatureCollector();
  c.feed({ choices: [{ delta: { reasoning_content: 'think', extra_fields: { reasoning_detail: { content_signature: 'sig1', text: 'thin' } } } }] });
  c.feed({ choices: [{ delta: { extra_fields: { reasoning_detail: { text: 'k' } }, tool_calls: [{ id: 'call_1' }] } }] });
  const entry = c.entry('conv', 'm1');
  assert.equal(entry.extraFields.reasoning_detail.content_signature, 'sig1');
  assert.equal(entry.extraFields.reasoning_detail.text, 'k');
  assert.deepEqual(entry.toolIds, ['call_1']);

  const store = new SignatureStore({ maxEntries: 4, ttlMs: 60_000 });
  store.save(entry);
  const applied = applySignaturesToMessages(
    [{ role: 'assistant', content: '', tool_calls: [{ id: 'call_1' }] }], store,
    { conversationKey: 'conv', model: 'm1' },
  );
  assert.equal(applied.applied, 1);
  assert.equal(applied.messages[0].extra_fields.reasoning_detail.content_signature, 'sig1');
  assert.equal(applied.messages[0].reasoning_content, 'think');
  applySignaturesToMessages(
    [{ role: 'assistant', content: '', tool_calls: [{ id: 'call_1' }] }], store,
    { conversationKey: 'other', model: 'm1' },
  ).applied === 0;

  store.drop(entry);
  assert.equal(applySignaturesToMessages(
    [{ role: 'assistant', content: '', tool_calls: [{ id: 'call_1' }] }], store,
    { conversationKey: 'conv', model: 'm1' },
  ).applied, 0);
});

test('签名缓存 TTL 与条数上限', () => {
  const store = new SignatureStore({ maxEntries: 2, ttlMs: 10 });
  const mk = (i) => ({ conversationKey: 'c', model: 'm', toolIds: [`id_${i}`], text: '', extraFields: { reasoning_detail: { content_signature: `s${i}` } } });
  store.save(mk(1));
  store.save(mk(2));
  store.save(mk(3));
  assert.equal(store.map.size, 2);
  assert.equal(store.find({ conversationKey: 'c', model: 'm', toolIds: ['id_1'], text: '' }), null);
});

test('reasoning 合并按大小与收尾冲刷', () => {
  const c = new ReasoningCoalescer({ maxBytes: 8, flushMs: 100_000 });
  assert.deepEqual(c.push('abc'), []);
  assert.deepEqual(c.push('defghi'), ['abcdefghi']);
  assert.deepEqual(c.flush(), []);
  const c2 = new ReasoningCoalescer({ maxBytes: 1024, flushMs: 100_000 });
  c2.push('x');
  assert.deepEqual(c2.flush(), ['x']);
});

test('11159 签名错误识别', () => {
  assert.equal(isInvalidSignatureError(400, '{"code":11159,"msg":"Invalid `signature` in `thinking` block"}'), true);
  assert.equal(isInvalidSignatureError(400, 'bad parameter'), false);
  assert.equal(isInvalidSignatureError(500, '11159'), false);
});
