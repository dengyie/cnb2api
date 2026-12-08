import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anthropicBlockParts, responsesPart, joinContent, repairToolPairing,
  safeToolId, restoreToolId, applyToolIdSafety, restoreToolIds,
  normalizeReasoningField, stripEmptyToolCalls,
  normalizeEffort, resolveEffort, thinkingDisabled, ensureStubTools,
  anthropicUsageFrom, normalizeStopReason, sealedExtraFields, sealedFromExtraFields,
} from '../src/anthropic-shapes.mjs';

test('Anthropic 图片/文档块转为 OpenAI content part', () => {
  assert.deepEqual(anthropicBlockParts({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }),
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }]);
  assert.deepEqual(anthropicBlockParts({ type: 'image', source: { type: 'url', url: 'https://x/y.png' } }),
    [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }]);
  assert.deepEqual(anthropicBlockParts({ type: 'document', source: { type: 'text', data: 'hello' } }),
    [{ type: 'text', text: 'hello' }]);
  assert.match(anthropicBlockParts({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAA' } })[0].text,
    /^\[document: application\/pdf, base64 source\]$/);
  assert.deepEqual(joinContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'ab');
  assert.deepEqual(joinContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }, { type: 'image_url', image_url: { url: 'u' } }]),
    [{ type: 'text', text: 'ab' }, { type: 'image_url', image_url: { url: 'u' } }]);
});

test('Responses image/input_file part 真实转发或安全降级', () => {
  assert.deepEqual(responsesPart({ type: 'input_image', source: { type: 'base64', media_type: 'image/jpeg', data: 'XX' } }),
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,XX' } });
  assert.deepEqual(responsesPart({ type: 'image_url', image_url: 'https://x/i.png' }),
    { type: 'image_url', image_url: { url: 'https://x/i.png' } });
  assert.deepEqual(responsesPart({ type: 'input_file', file: { filename: 'a.txt', file_data: 'data:text/plain;base64,QQ==' } }),
    { type: 'file', file: { filename: 'a.txt', file_data: 'data:text/plain;base64,QQ==' } });
  assert.deepEqual(responsesPart({ type: 'input_file', filename: 'a.txt', file_id: 'f1' }), { type: 'text', text: '[file: f1]' });
  assert.equal(responsesPart({ type: 'input_image', image_url: 'u' }, { media: false }), null);
});

test('工具配对：补未应答结果、孤儿降级、重复去重、结果先于文本', () => {
  const msgs = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: 'working', tool_calls: [{ id: 'a' }, { id: 'b' }] },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'tool', tool_call_id: 'a', content: 'A2' },
    { role: 'tool', tool_call_id: 'orphan', content: 'O' },
  ];
  const out = repairToolPairing(msgs);
  assert.deepEqual(out.map((m) => [m.role, m.tool_call_id || '']), [
    ['user', ''], ['assistant', ''], ['tool', 'a'], ['tool', 'b'], ['user', ''],
  ]);
  assert.equal(out[1].content, 'working');
  assert.equal(out[2].content, 'A');
  assert.match(out[3].content, /unavailable/);
  assert.equal(out[4].content, 'O');
});

test('工具 ID 安全化与回映射', () => {
  const map = new Map();
  const safe = safeToolId('call.a/b', map);
  assert.match(safe, /^mp_[A-Za-z0-9_-]+$/);
  assert.equal(restoreToolId(safe, map), 'call.a/b');
  assert.equal(safeToolId('call_1', map), 'call_1');
  const msgs = applyToolIdSafety([
    { role: 'assistant', tool_calls: [{ id: 'bad id' }] },
    { role: 'tool', tool_call_id: 'bad id', content: 'ok' },
  ], map);
  assert.equal(msgs[0].tool_calls[0].id, msgs[1].tool_call_id, '同一原始 ID 得到同一安全 ID');
  const restored = restoreToolIds({ choices: [{ message: { tool_calls: [{ id: msgs[0].tool_calls[0].id }] } }] }, map);
  assert.equal(restored.choices[0].message.tool_calls[0].id, 'bad id');
});

test('reasoning 字段归一与空 tool_calls 增量过滤', () => {
  const out = normalizeReasoningField([
    { role: 'assistant', content: 'x', reasoning_content: 'a', reasoning_details: [{ text: 'b' }] },
    { role: 'user', content: 'y' },
  ]);
  assert.deepEqual(out[0], { role: 'assistant', content: 'x', reasoning: 'ab' });
  assert.equal(out[0].reasoning_content, undefined);

  const chunk = { choices: [{ delta: { content: 'x', tool_calls: [] } }] };
  assert.deepEqual(stripEmptyToolCalls(chunk), { choices: [{ delta: { content: 'x' } }] });
  assert.equal(stripEmptyToolCalls({ choices: [{ delta: { tool_calls: [{ id: 'c' }] } }] }).choices[0].delta.tool_calls.length, 1);
});

test('effort/display 优先级与 disabled 判定', () => {
  assert.equal(normalizeEffort('minimal'), 'none');
  assert.equal(normalizeEffort('xhigh'), 'high');
  assert.equal(normalizeEffort('weird'), undefined);
  const body = { thinking: { type: 'enabled', effort: 'low', budget_tokens: 20_000 }, output_config: { effort: 'high' } };
  assert.equal(resolveEffort(body, [{ output_config: { effort: 'medium' } }]), 'medium', 'message 级最后覆盖');
  assert.equal(resolveEffort(body, []), 'high');
  assert.equal(thinkingDisabled({ thinking: { type: 'between_tools' } }), true);
  assert.equal(thinkingDisabled({ thinking: { type: 'enabled' } }), false);
});

test('stub tools / usage 明细 / stop_reason / sealed thinking', () => {
  const out = { messages: [{ role: 'assistant', tool_calls: [{ function: { name: 'Write' } }] }] };
  ensureStubTools(out, out.messages);
  assert.equal(out.tools[0].function.name, 'Write');
  assert.equal(out.tool_choice, 'none');

  const usage = anthropicUsageFrom({
    prompt_tokens: 10, completion_tokens: 5,
    prompt_tokens_details: { cache_read_tokens: 4, cache_creation_tokens: 3 },
    cache_creation: { ephemeral_1h_input_tokens: 1 },
    output_tokens_details: { thinking_tokens: 2 },
  });
  assert.equal(usage.cache_read_input_tokens, 4);
  assert.equal(usage.cache_creation.ephemeral_5m_input_tokens, 2);
  assert.equal(usage.output_tokens_details.thinking_tokens, 2);
  assert.deepEqual(anthropicUsageFrom({ prompt_tokens: 1, completion_tokens: 2 }, { details: false }),
    { input_tokens: 1, output_tokens: 2 });

  assert.equal(normalizeStopReason('model_context_window_exceeded'), 'max_tokens');
  assert.equal(normalizeStopReason('tool_calls'), 'tool_use');
  assert.equal(normalizeStopReason('content_filter'), 'refusal');
  assert.equal(normalizeStopReason('stop'), 'end_turn');

  const ef = sealedExtraFields('sealed-data');
  assert.equal(sealedFromExtraFields(ef), 'sealed-data');
  assert.equal(sealedFromExtraFields({ reasoning_detail: { content_signature: 'sig' } }), null);
});
