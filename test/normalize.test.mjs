import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSchema, normalizeTools, normalizeOutbound, mapToolName, restoreToolNames,
} from '../src/normalize.mjs';

test('root union 无 type → object 并合并字段', () => {
  const out = normalizeSchema({
    anyOf: [
      { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
      { type: 'object', properties: { b: { type: 'number' } }, required: ['b', 'a'] },
    ],
  });
  assert.equal(out.type, 'object');
  assert.deepEqual(Object.keys(out.properties), ['a', 'b']);
  assert.deepEqual(out.required, ['a', 'b']);
  assert.equal(out.anyOf, undefined);
});

test('tuple items / enum / pattern / boolean schema 收敛', () => {
  const tuple = normalizeSchema({ items: [{ type: 'string' }, { type: 'number' }] });
  assert.equal(tuple.items, undefined);
  assert.equal(tuple.anyOf.length, 2);

  const enumNoType = normalizeSchema({ enum: ['a', 'b'] });
  assert.equal(enumNoType.type, 'string');
  assert.deepEqual(normalizeSchema({ enum: [] }).enum, undefined);

  const mixed = normalizeSchema({ enum: ['a', 1, null] });
  assert.equal(mixed.type, undefined);
  assert.equal(mixed.anyOf.length, 3);
  assert.equal(normalizeSchema({ pattern: '\\0abc' }).pattern, '\\u0000abc');
  assert.deepEqual(normalizeSchema(true), {});
  assert.deepEqual(normalizeSchema(false), { not: {} });
});

test('非法 type/required 剔除，循环引用不炸', () => {
  const cyc = { type: 'object', properties: {} };
  cyc.properties.self = cyc;
  const out = normalizeSchema(cyc);
  assert.deepEqual(out.properties.self, {});
  assert.equal(normalizeSchema({ type: 'String', required: 'a' }).type, 'string');
  assert.equal(normalizeSchema({ type: 'String', required: 'a' }).required, undefined);
});

test('工具名改名与回包映射', () => {
  const r = normalizeTools([{ type: 'function', function: { name: 'a.b:c', parameters: {} } }], { renameNames: true });
  assert.equal(r.tools[0].function.name, 'a_b_c');
  assert.equal(mapToolName('a_b_c', r.nameMap), 'a.b:c');
  const body = { choices: [{ message: { tool_calls: [{ function: { name: 'a_b_c' } }] } }] };
  assert.equal(restoreToolNames(body, r.nameMap).choices[0].message.tool_calls[0].function.name, 'a.b:c');
});

test('normalizeOutbound：max_completion_tokens / tool_choice / 空 tool_calls 轮次', () => {
  const payload = {
    max_completion_tokens: 2048,
    tool_choice: { type: 'tool', name: 'x' },
    messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] },
      { role: 'assistant', content: 'ok', tool_calls: [{ id: 'c2' }] },
    ],
  };
  const out = normalizeOutbound(payload).payload;
  assert.equal(out.max_tokens, 2048);
  assert.equal(out.max_completion_tokens, undefined);
  assert.deepEqual(out.tool_choice, { type: 'function', function: { name: 'x' } });
  assert.equal(out.messages[0].content, ' ');
  assert.equal(out.messages[1].content, 'ok');
  assert.equal(payload.messages[0].content, null, '不改动调用方对象');
});
