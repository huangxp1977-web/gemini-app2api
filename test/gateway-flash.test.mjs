// Current explicit Gemini 4 Hydrogen (FAST=1) model coverage, with labelled estimated usage
// and strict upstream field-30 Hydrogen attribution verification.
// Provider fixtures are synthetic; this is not live entitlement evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NATIVE_MODELS, MODEL_MODES, normalizeChatRequest, normalizeResponsesRequest } from '../src/openai-contract.mjs';
import { safeAccountError } from '../src/gateway/native-evidence.mjs';
import { safeQuota } from '../src/gateway/quota.mjs';
import { modelStates, verifiedState } from '../src/gateway/provider-state.mjs';
import { buildConsumerToolInitial } from '../native-wire/consumer-tool-codec.mjs';
import { parse, lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { fixture, tools, responseTools, toolBlock } from './gateway-fixture.mjs';
const HYDROGEN = 'gemini-hydrogen';
const input = { model: HYDROGEN, messages: [{ role: 'user', content: 'Synthetic Hydrogen request' }] };
const only = (bytes, n) => { const values = parse(bytes).filter(f => f.number === n); assert.equal(values.length, 1); return values[0]; };
async function setup(t, options = {}) { const f = await fixture({ accountCount: 1, allowFailover: false, ...options }); t.after(f.close); return f; }

const fallbackFrame = (text, { mode = 1, attribution = 'Used 4 Hydrogen High model', reason = 5, complete = true } = {}) => ({ type: 'frame', bytes: m(1003, m(1, Buffer.concat([
  m(1, m(2, m(1, Buffer.from(text)))), v(9, Number(complete)), v(31, reason),
  ...(attribution === null ? [] : [m(30, Buffer.from(attribution))]), v(41, mode), v(42, 1),
]))) });
const nativeEnd = { type: 'end', httpStatus: 200, grpcStatus: 0 };
const neonInput = { ...input, model: 'gemini-neon' };

function providerEvents(f, events) {
  f.app.provider.openTurn = () => ({ events: (async function* () { yield* events; })(), cancel() {} });
}

test('verified Neon to Hydrogen uses actual model only with opt-in', async t => {
  const f = await setup(t);
  providerEvents(f, [{ type: 'headers' }, fallbackFrame('Synthetic answer'), nativeEnd]);
  const strictEvents = [];
  await assert.rejects(f.app.provider.runTurn('acc-0', neonInput, event => strictEvents.push(event), { incrementalOutput: true }), { code: 'MODEL_DOWNGRADE_REJECTED' });
  assert.ok(strictEvents.every(event => !event.content && !event.call));
  const deltas = [];
  const result = await f.app.provider.runTurn('acc-0', neonInput, event => deltas.push(event), { incrementalOutput: true, allowNeonFallback: true });
  assert.equal(result.content, 'Synthetic answer');
  assert.equal(result.model, HYDROGEN);
  assert.equal(result.requestedModel, 'gemini-neon');
  assert.equal(result.modelDowngraded, true);
  assert.ok(deltas.some(event => event.content));
  assert.ok(deltas.every(event => !event.response || event.response.model === HYDROGEN));
});

test('reported fallback still rejects unproven identity, quota and late model switches', async t => {
  const f = await setup(t);
  for (const [options, code] of [
    [{ attribution: null }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ attribution: 'Used 4 Neon High model' }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ attribution: 'Used Hydrogen or Neon model' }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ mode: 6 }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ reason: 0 }, 'MODEL_DOWNGRADE_REJECTED'],
    [{ reason: 6 }, 'NATIVE_QUOTA_EXHAUSTED'],
  ]) {
    providerEvents(f, [fallbackFrame('Must not publish', options), nativeEnd]);
    const deltas = [];
    await assert.rejects(f.app.provider.runTurn('acc-0', neonInput, event => deltas.push(event), { incrementalOutput: true, allowNeonFallback: true }), { code });
    assert.ok(deltas.every(event => !event.content && !event.call));
  }
  providerEvents(f, [fallbackFrame('First sentence.\n', { mode: 3, attribution: 'Used 4 Neon High model', reason: 0, complete: false }), fallbackFrame('First sentence.\nWrong model'), nativeEnd]);
  const deltas = [];
  await assert.rejects(f.app.provider.runTurn('acc-0', neonInput, event => deltas.push(event), { incrementalOutput: true, allowNeonFallback: true }), { code: 'MODEL_DOWNGRADE_REJECTED' });
  assert.equal(deltas.map(event => event.content ?? '').join(''), 'First sentence.\n');
});

test('reported fallback identifies the actual model in Chat and Responses JSON and SSE', async t => {
  const f = await setup(t);
  for (const route of ['chat/completions', 'responses']) for (const stream of [false, true]) {
    providerEvents(f, [{ type: 'headers' }, fallbackFrame('Synthetic answer'), nativeEnd]);
    const r = await f.api(`/v1/${route}`, { method: 'POST', body: route === 'responses' ? { model: 'gemini-argon', input: 'Synthetic', stream } : { ...neonInput, stream } });
    assert.equal(r.status, 200);
    const raw = await r.text();
    const events = stream ? raw.split(/\r?\n/).filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))) : [JSON.parse(raw)];
    const models = events.flatMap(event => event.response?.model ? [event.response] : event.model ? [event] : []);
    assert.ok(models.length >= (stream ? 2 : 1));
    for (const m of models) {
      assert.equal(m.model, 'gemini-hydrogen');
      assert.equal(m.requested_model, 'gemini-neon');
      assert.equal(m.model_downgraded, true);
    }
    assert.match(raw, /Synthetic answer/);
    assert.ok(!raw.includes('"incomplete":true'));
  }
  providerEvents(f, [fallbackFrame('Neon answer', { mode: 3, attribution: 'Used 4 Neon High model', reason: 0 }), nativeEnd]);
  const normal = await (await f.api('/v1/chat/completions', { method: 'POST', body: neonInput })).json();
  assert.equal(normal.model, 'gemini-neon');
  assert.ok(!Object.hasOwn(normal, 'model_downgraded') && !Object.hasOwn(normal, 'requested_model'));
});

test('reported fallback stall delivers only the validated prefix with the actual model', async t => {
  const f = await setup(t);
  f.app.provider.postOutputToolIdleMs = 50;
  const prefix = 'Synthetic prefix.\n';
  f.app.provider.openTurn = () => ({ events: (async function* () {
    yield fallbackFrame(prefix + '```tool_call\n{"name":"fixture_lookup","arguments":', { complete: false });
    await new Promise(() => {});
  })(), cancel() {} });
  const r = await f.api('/v1/chat/completions', { method: 'POST', body: { ...neonInput, tools, stream: true } });
  assert.equal(r.status, 200);
  const wire = await r.text();
  const events = wire.split(/\r?\n/).filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  assert.equal(events.map(e => e.choices?.[0]?.delta?.content ?? '').join(''), prefix);
  const end = events.at(-1);
  assert.equal(end.model, 'gemini-hydrogen');
  assert.equal(end.model_downgraded, true);
  assert.equal(end.incomplete, true);
  assert.equal(end.incomplete_details.code, 'NATIVE_TURN_TIMEOUT');
  assert.doesNotMatch(wire, /tool_call|fixture_lookup/);
});

test('reported fallback does not repeat the prefix when a validated tool turn is interrupted', async () => {
  const { createResponseDelivery } = await import('../src/gateway/response-delivery.mjs');
  const chunks = [];
  const sink = { writeHead() { this.headersSent = true; }, write(chunk) { chunks.push(chunk); return true; }, end() { this.writableEnded = true; }, off() {}, once() {} };
  const delivery = createResponseDelivery(sink, { stream: true, route: 'chat', model: 'gemini-neon', deferEmptyStart: true, keepaliveHeadersDelayMs: 0, keepaliveMs: 0 });
  const response = { model: HYDROGEN, requestedModel: 'gemini-neon', modelDowngraded: true };
  const call = { id: 'call_synthetic', type: 'function', function: { name: 'fixture_lookup', arguments: '{"key":"x"}' } };
  const prefix = ' \n';
  await delivery.accept({ content: prefix, response });
  await delivery.accept({ call, response });
  assert.equal(await delivery.interrupt({ code: 'NATIVE_TURN_TIMEOUT', status: 504, partialResult: { ...response, content: prefix, calls: [call] } }), true);
  const events = chunks.join('').split(/\r?\n/).filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  assert.equal(events.map(e => e.choices?.[0]?.delta?.content ?? '').join(''), prefix);
  assert.equal(events.at(-1).model, HYDROGEN);
  assert.equal(events.at(-1).incomplete, true);
});

test('default Neon fallback remains separate from Neon account verification and success counts', async t => {
  const f = await setup(t);
  providerEvents(f, [fallbackFrame('Synthetic fallback'), nativeEnd]);
  const normal = await f.api('/v1/chat/completions', { method: 'POST', body: neonInput });
  assert.equal(normal.status, 200);
  assert.equal((await normal.json()).model, HYDROGEN);
  const o = f.app.overview();
  assert.equal(o.requests[0].actualModel, HYDROGEN);
  assert.equal(o.requests[0].modelDowngraded, true);
  assert.equal(o.modelTelemetry.byModel['gemini-neon'].successes, 0);
  assert.equal(o.modelTelemetry.byModel['gemini-neon'].reportedDowngrades, 1);
  assert.equal(f.app.accounts.list()[0].modelStates['gemini-neon'].state, 'unverified');
  assert.equal(f.app.pool.available('gemini-neon').length, 1);

  const testAccount = await f.request('/admin/api/accounts/acc-0/test', {
    method: 'POST', headers: { Cookie: f.cookie, Origin: f.base, 'X-CSRF-Token': f.csrf }, body: { model: 'gemini-neon' },
  });
  assert.equal(testAccount.status, 502);
  assert.equal((await testAccount.json()).error.code, 'MODEL_DOWNGRADE_REJECTED');
});

test('public Chat and Responses reject the removed strict request option before generation', async t => {
  const f = await setup(t);
  for (const route of ['chat/completions', 'responses']) {
    const body = route === 'responses' ? { model: 'gemini-neon', input: 'Synthetic' } : neonInput;
    const response = await f.api(`/v1/${route}`, { method: 'POST', body: { ...body, require_requested_model: true } });
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.equal(error.code, 'UNSUPPORTED_PARAMETER');
    assert.equal(error.param, 'require_requested_model');
  }
  assert.equal(f.seen.length, 0);
});

test('Neon=3/Carbon=8/Hydrogen=1/Lite=6 with temporary gemini-argon alias; retired gemini-flash is rejected; defaults and numeric/effort controls stay explicit', async t => {
  assert.deepEqual(NATIVE_MODELS, ['gemini-neon', 'gemini-carbon', HYDROGEN, 'gemini-flash-lite']);
  assert.deepEqual(MODEL_MODES, { 'gemini-neon': 3, 'gemini-carbon': 8, [HYDROGEN]: 1, 'gemini-flash-lite': 6 });
  assert.equal(normalizeChatRequest(input).thinking_level, 2);
  assert.equal(normalizeChatRequest({ messages: input.messages }).model, 'gemini-neon');
  assert.equal(normalizeChatRequest({ model: 'gemini-argon', messages: input.messages }).model, 'gemini-neon');
  assert.equal(normalizeChatRequest({ model: 'models/gemini-argon', messages: input.messages }).model, 'gemini-neon');
  assert.equal(normalizeResponsesRequest({ model: 'gemini-argon', input: 'Synthetic' }).body.model, 'gemini-neon');
  assert.equal(normalizeChatRequest({ ...input, model: 'models/' + HYDROGEN, reasoning_effort: 'low' }).thinking_level, 1);
  assert.equal(normalizeResponsesRequest({ model: HYDROGEN, input: 'Synthetic', reasoning: { effort: 'medium' } }).body.model, HYDROGEN);
  assert.throws(() => normalizeChatRequest({ ...input, model: 'gemini-flash' }), { code: 'UNSUPPORTED_MODEL', status: 400 });
  assert.throws(() => normalizeChatRequest({ ...input, model: 'models/gemini-flash' }), { code: 'UNSUPPORTED_MODEL', status: 400 });
  assert.throws(() => normalizeResponsesRequest({ model: 'gemini-flash', input: 'Synthetic' }), { code: 'UNSUPPORTED_MODEL', status: 400 });
  assert.equal(normalizeChatRequest({ ...input, native_search: true }).model, HYDROGEN);
  assert.equal(normalizeChatRequest({ ...input, native_search: true, reasoning_effort: 'none' }).thinking_level, 0);
  assert.equal(normalizeChatRequest({ ...input, native_search: true, reasoning_effort: 'low' }).thinking_level, 1);
  assert.equal(normalizeResponsesRequest({ model: HYDROGEN, input: 'Synthetic', native_search: true, reasoning: { effort: 'low' } }).body.thinking_level, 1);
  assert.equal(normalizeResponsesRequest({ model: 'gemini-argon', input: 'Synthetic', native_search: true }).body.model, 'gemini-neon');
  assert.throws(() => normalizeChatRequest({ ...input, native_search: true, thinking_level: 3 }), { code: 'NATIVE_DEEP_THINK_UNSUPPORTED', status: 422 });
  assert.throws(() => normalizeChatRequest({ ...input, native_search: true, thinking_level: 4 }), { code: 'UNSUPPORTED_NATIVE_SEARCH_MODE', status: 400 });
  assert.throws(() => normalizeResponsesRequest({ model: HYDROGEN, input: 'Synthetic', native_search: true, thinking_level: 4 }), { code: 'UNSUPPORTED_NATIVE_SEARCH_MODE', status: 400 });
  assert.throws(() => normalizeChatRequest({ ...input, model: 'gemini-flash-lite', native_search: true }), { code: 'UNSUPPORTED_NATIVE_SEARCH_MODE', status: 400 });
  assert.throws(() => normalizeResponsesRequest({ model: 'gemini-carbon', input: 'Synthetic', native_search: true }), { code: 'UNSUPPORTED_NATIVE_SEARCH_MODE', status: 400 });
  assert.throws(() => normalizeResponsesRequest({ model: 'gemini-auto', input: 'Synthetic', native_search: true }, { allowAutoModel: true }), { code: 'UNSUPPORTED_NATIVE_SEARCH_MODE', status: 400 });
  for (const thinking of [0, 1, 2, 3, 4]) {
    const initial = buildConsumerToolInitial({ userText: 'Synthetic', modeCategory: 1, thinkingLevel: thinking });
    const request = only(only(only(initial, 1000).payload, 1001).payload, 1).payload;
    assert.deepEqual([...only(request, 47).payload], [1]);
    assert.deepEqual([...only(request, 48).payload], [thinking]);
    assert.deepEqual([...only(request, 15).payload], [1]); // no native tool activation
  }
  const f = await setup(t);
  for (const model of ['gemini-flash', 'models/gemini-flash']) {
    for (const [path, body] of [
      ['/v1/chat/completions', { model, messages: input.messages }],
      ['/v1/chat/completions', { model, stream: true, messages: input.messages }],
      ['/v1/responses', { model, input: 'Synthetic' }],
      ['/v1/responses', { model, stream: true, input: 'Synthetic' }],
    ]) {
      const r = await f.api(path, { method: 'POST', body });
      assert.equal(r.status, 400);
      assert.equal((await r.json()).error.code, 'UNSUPPORTED_MODEL');
    }
  }
  assert.equal(f.seen.length, 0);
});

test('all four Hydrogen HTTP formats forward FAST and preserve requested/resolved thinking and public identity', async t => {
  const f = await setup(t);
  const models = await (await f.api('/v1/models')).json();
  assert.ok(models.data.some(m => m.id === HYDROGEN));
  assert.equal(models.data.some(m => m.id === 'gemini-flash'), false);
  assert.equal(models.data.find(m => m.id === 'gemini-neon').context_window, 512000); // advisory client budget
  assert.equal(models.data.find(m => m.id === HYDROGEN).context_window, 512000); // advisory client budget
  assert.equal(models.data.find(m => m.id === 'gemini-carbon').context_window, 512000); // advisory client budget, same as Neon
  assert.ok(models.data.filter(m => !['gemini-neon', 'gemini-carbon', HYDROGEN].includes(m.id)).every(m => !Object.hasOwn(m, 'context_window')));
  const before = (await (await f.admin('accounts')).json()).accounts[0];
  assert.equal(before.modelStates[HYDROGEN].state, 'unverified'); assert.equal(f.seen.length, 0);
  for (const api of ['chat', 'responses']) for (const stream of [false, true]) {
    const body = api === 'chat' ? { ...input, stream, reasoning_effort: 'medium' } : { model: HYDROGEN, input: 'Synthetic Hydrogen', stream, reasoning: { effort: 'medium' } };
    const response = await f.api(api === 'chat' ? '/v1/chat/completions' : '/v1/responses', { method: 'POST', body });
    assert.equal(response.status, 200);
    // SSE headers are committed with the first incremental output, before final
    // resolved-mode verification; X-Native-Mode is only a verified JSON header.
    if (stream) assert.ok([null, '1'].includes(response.headers.get('x-native-mode')));
    else assert.equal(response.headers.get('x-native-mode'), '1');
    assert.equal(response.headers.get('x-requested-thinking-level'), '2');
    assert.equal(response.headers.get('x-thinking-level'), '2');
    assert.equal(f.seen.at(-1).modeCategory, 1); assert.equal(f.seen.at(-1).thinkingLevel, 2);
    // Usage is a labelled estimate: the SSE header labels it; JSON bodies carry estimated:true.
    if (stream) assert.equal(response.headers.get('x-gemini-usage'), 'estimated');
    if (!stream) {
      const result = await response.json(); assert.equal(result.model, HYDROGEN); assert.equal(result.usage.estimated, true);
      const inputTokens = result.usage[api === 'chat' ? 'prompt_tokens' : 'input_tokens'];
      const outputTokens = result.usage[api === 'chat' ? 'completion_tokens' : 'output_tokens'];
      assert.ok(Number.isSafeInteger(inputTokens) && inputTokens > 0); assert.ok(Number.isSafeInteger(outputTokens) && outputTokens > 0);
      assert.equal(result.usage.total_tokens, inputTokens + outputTokens);
      if (api === 'responses') { assert.equal(Object.hasOwn(result.usage, 'prompt_tokens'), false); assert.equal(Object.hasOwn(result.usage, 'completion_tokens'), false); }
    }
    else { const wire = await response.text(); assert.ok(wire.includes(`"model":"${HYDROGEN}"`)); assert.ok(wire.includes(api === 'chat' ? '[DONE]' : 'response.completed')); }
  }
  const after = (await (await f.admin('accounts')).json()).accounts[0];
  assert.equal(after.modelStates[HYDROGEN].state, 'verified'); assert.equal(after.modelStates[HYDROGEN].mode, 1);
  assert.equal(after.modelStates['gemini-neon'].state, 'unverified'); assert.equal(after.modelStates['gemini-flash-lite'].state, 'unverified');
  assert.equal((await (await f.request('/ready')).json()).upstreamVerified, false); // default Neon unchanged
});

test('Hydrogen refuses other resolved modes and legacy/missing field-30 attribution before JSON/SSE release and records no false success', async t => {
  const longDowngradeText = 'SYNTHETIC_LEGACY_FLASH_OUTPUT_'.repeat(120) + '\n' + toolBlock;
  const f = await setup(t, {
    turns: [
      { text: 'SYNTHETIC_WRONG_MODEL_OUTPUT', mode: 6 },
      { text: 'SYNTHETIC_WRONG_MODEL_OUTPUT', mode: 8, attribution: 'Used 4 Hydrogen High model' },
      { text: longDowngradeText, mode: 1, attribution: 'Used 3.5 Flash model' },
      { text: longDowngradeText, mode: 1, attribution: 'Used 3.5 Flash model' },
      { text: longDowngradeText, mode: 1, attribution: 'Used 3.5 Flash model' },
      { text: longDowngradeText, mode: 1, attribution: 'Used 3.5 Flash model' },
      { text: longDowngradeText, mode: 1, attribution: null },
      { text: longDowngradeText, mode: 1, attribution: null },
      { text: longDowngradeText, mode: 1, attribution: null },
      { text: longDowngradeText, mode: 1, attribution: null },
    ],
  });
  for (const stream of [false, true]) {
    const r = await f.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream } });
    assert.equal(r.status, 502); const text = await r.text(); assert.ok(text.includes('MODEL_DOWNGRADE_REJECTED')); assert.ok(!text.includes('SYNTHETIC_WRONG_MODEL_OUTPUT'));
  }
  for (const _case of ['legacy-flash-attribution', 'missing-attribution']) {
    for (const api of ['chat', 'responses']) for (const stream of [false, true]) {
      const body = api === 'chat'
        ? { ...input, stream, tools }
        : { model: HYDROGEN, input: 'Synthetic', stream, tools: responseTools };
      const r = await f.api(api === 'chat' ? '/v1/chat/completions' : '/v1/responses', { method: 'POST', body });
      assert.equal(r.status, 502);
      assert.match(r.headers.get('content-type') ?? '', /application\/json/);
      const raw = await r.text();
      const parsed = JSON.parse(raw);
      assert.equal(parsed.error.code, 'MODEL_DOWNGRADE_REJECTED');
      assert.equal(raw.includes('SYNTHETIC_LEGACY_FLASH_OUTPUT_'), false);
      assert.equal(raw.includes('fixture_lookup'), false);
      assert.equal(raw.includes('data: '), false);
    }
  }
  assert.equal((await (await f.admin('accounts')).json()).accounts[0].modelStates[HYDROGEN].state, 'unverified');
  assert.equal(verifiedState(HYDROGEN, { model: HYDROGEN, resolvedModeCategory: 6, attribution: 'Used 4 Hydrogen High model' }), null);
  assert.equal(verifiedState(HYDROGEN, { model: HYDROGEN, resolvedModeCategory: 1 }), null);
  assert.equal(verifiedState(HYDROGEN, { model: HYDROGEN, resolvedModeCategory: 1, attribution: 'Used 3.5 Flash model' }), null);
  assert.equal(verifiedState(HYDROGEN, { model: HYDROGEN, resolvedModeCategory: 1, attribution: 'Used 4 Hydrogen High model' }).mode, 1);
  assert.equal(modelStates({ providerStates: { [HYDROGEN]: { state: 'verified', checkedAt: Date.now(), mode: 1 } } })[HYDROGEN].state, 'unverified');
  assert.equal(modelStates({ providerStates: { [HYDROGEN]: { state: 'verified', checkedAt: Date.now(), mode: 1, attributionVerified: true } } })[HYDROGEN].state, 'verified');
});

test('Carbon releases JSON/SSE output only after mode 8 plus Carbon attribution, and a Neon-attributed final frame fails with MODEL_DOWNGRADE_REJECTED', async t => {
  const CARBON = 'gemini-carbon';
  const carbonInput = { model: CARBON, messages: [{ role: 'user', content: 'Synthetic Carbon request' }] };
  const leak = 'SYNTHETIC_CARBON_DOWNGRADE_OUTPUT_'.repeat(120) + '\n' + toolBlock;
  const f = await setup(t, {
    turns: [
      { text: 'Synthetic Carbon answer', mode: 8, attribution: 'Used 4 Carbon High model' },
      { text: 'Synthetic Carbon answer', mode: 8, attribution: 'Used 4 Carbon Medium model' },
      { text: 'Synthetic Carbon answer', mode: 8, attribution: 'Used 4 Carbon model' },
      { text: leak, mode: 8, attribution: 'Used 4 Neon High model' },
      { text: leak, mode: 8, attribution: 'Used 4 Neon High model' },
      { text: leak, mode: 8, attribution: 'Used 4 Neon High model' },
      { text: leak, mode: 8, attribution: 'Used 4 Neon High model' },
    ],
  });
  for (const stream of [false, true]) {
    const r = await f.api('/v1/chat/completions', { method: 'POST', body: { ...carbonInput, stream } });
    assert.equal(r.status, 200);
    const wire = await r.text();
    assert.ok(wire.includes('Synthetic Carbon answer'));
    assert.ok(wire.includes(`"model":"${CARBON}"`));
  }
  const incremental = await f.api('/v1/responses', { method: 'POST', body: { model: CARBON, input: 'Synthetic Carbon', stream: true } });
  assert.equal(incremental.status, 200); assert.ok((await incremental.text()).includes('response.completed'));
  assert.equal(f.seen.length, 3); assert.ok(f.seen.every(turn => turn.modeCategory === 8));
  const verified = (await (await f.admin('accounts')).json()).accounts[0];
  assert.equal(verified.modelStates[CARBON].state, 'verified'); assert.equal(verified.modelStates[CARBON].mode, 8);
  assert.equal(verified.modelStates['gemini-neon'].state, 'unverified');
  assert.equal((await (await f.request('/ready')).json()).upstreamVerified, false); // /ready stays Neon-only
  // Neon attribution on a Carbon request: nothing is released, on the JSON path or the SSE path, and no failure is recorded as success.
  for (const api of ['chat', 'responses']) for (const stream of [false, true]) {
    const body = api === 'chat'
      ? { ...carbonInput, stream, tools }
      : { model: CARBON, input: 'Synthetic', stream, tools: responseTools };
    const r = await f.api(api === 'chat' ? '/v1/chat/completions' : '/v1/responses', { method: 'POST', body });
    assert.equal(r.status, 502);
    assert.match(r.headers.get('content-type') ?? '', /application\/json/);
    const raw = await r.text();
    assert.equal(JSON.parse(raw).error.code, 'MODEL_DOWNGRADE_REJECTED');
    assert.equal(raw.includes('SYNTHETIC_CARBON_DOWNGRADE_OUTPUT_'), false);
    assert.equal(raw.includes('fixture_lookup'), false);
    assert.equal(raw.includes('data: '), false);
  }
});

test('Hydrogen prompt-tool calls and caller result IDs replay through both APIs', async t => {
  const f = await setup(t, { turns: [toolBlock, 'Synthetic linked result accepted', toolBlock, 'Synthetic linked result accepted'] });
  const chat = await (await f.api('/v1/chat/completions', { method: 'POST', body: { ...input, tools, tool_choice: 'required' } })).json();
  const call = chat.choices[0].message.tool_calls[0]; assert.ok(call.id); assert.equal(chat.model, HYDROGEN);
  const result = await f.api('/v1/chat/completions', { method: 'POST', body: { ...input, tools, messages: [...input.messages, chat.choices[0].message, { role: 'tool', tool_call_id: call.id, content: 'Synthetic caller result' }] } });
  assert.equal(result.status, 200); await result.text(); assert.ok(f.seen.at(-1).messages[0].content.includes(call.id));
  const response = await (await f.api('/v1/responses', { method: 'POST', body: { model: HYDROGEN, input: 'Synthetic', tools: responseTools, tool_choice: 'required' } })).json();
  const fc = response.output.find(o => o.type === 'function_call'); assert.ok(fc.call_id);
  const follow = await f.api('/v1/responses', { method: 'POST', body: { model: HYDROGEN, input: [{ role: 'user', content: 'Synthetic' }, fc, { type: 'function_call_output', call_id: fc.call_id, output: 'Synthetic caller result' }], tools: responseTools } });
  assert.equal(follow.status, 200); await follow.text(); assert.ok(f.seen.at(-1).messages[0].content.includes(fc.call_id));
  assert.ok(f.seen.every(turn => turn.modeCategory === 1));
});

test('Hydrogen rejection is model-scoped, original diagnostics and quota provenance retain current and historical model names', async t => {
  const f = await setup(t);
  const originalOpenTurn = f.app.provider.openTurn;
  f.app.provider.openTurn = () => ({ events: (async function* () { yield { type: 'end', httpStatus: 200, grpcStatus: 9 }; })(), getSafeStatus: () => ({ httpStatus: 200, grpcStatus: 9, ended: true, grpcMessage: 'Synthetic provider precondition.' }), cancel() {} });
  const r = await f.api('/v1/chat/completions', { method: 'POST', body: input }); assert.equal(r.status, 502); await r.text();
  const account = (await (await f.admin('accounts')).json()).accounts[0];
  assert.equal(account.lastError.model, HYDROGEN); assert.equal(account.modelStates[HYDROGEN].state, 'rejected');
  assert.equal(account.modelStates['gemini-neon'].state, 'unverified'); assert.equal(account.modelStates['gemini-flash-lite'].state, 'unverified');
  const persisted = modelStates(f.store.data.accounts[0]); assert.equal(persisted[HYDROGEN].state, 'rejected');
  assert.equal(safeAccountError(f.store.data.accounts[0].lastError).model, HYDROGEN);
  assert.equal(safeQuota({ source: 'official', provider: 'google-robin', status: 'ok', observedModel: HYDROGEN }).observedModel, HYDROGEN);
  assert.equal(safeQuota({ source: 'official', provider: 'google-robin', status: 'ok', observedModel: 'gemini-flash' }).observedModel, 'gemini-flash');
  assert.equal(safeQuota({ source: 'official', provider: 'google-robin', status: 'ok', observedModel: 'gemini-carbon' }).observedModel, 'gemini-carbon');
  for (const observedModel of ['__proto__', 'constructor', 'prototype']) assert.equal(Object.hasOwn(safeQuota({ source: 'official', provider: 'google-robin', status: 'ok', observedModel }), 'observedModel'), false);
  const legacyFlashError = {
    at: Date.now(),
    status: 502,
    code: 'NATIVE_PRECONDITION_REQUIRED',
    model: 'gemini-flash',
    nativeEvidence: { upstreamHttpStatus: 200, grpcStatus: 9, wireEnded: true },
  };
  assert.equal(safeAccountError(legacyFlashError).model, 'gemini-flash');
  const upgradedStates = modelStates({ lastError: legacyFlashError });
  for (const model of NATIVE_MODELS) assert.equal(upgradedStates[model].state, 'unverified');
  const removed = await f.admin('accounts/acc-0/provider-retry', { method: 'POST', body: { model: HYDROGEN, confirmed: true } });
  assert.equal(removed.status, 404); await removed.text();
  f.app.provider.openTurn = originalOpenTurn;
  const retry = await f.api('/v1/chat/completions', { method: 'POST', body: input }); assert.equal(retry.status, 200); await retry.text();
  assert.equal((await (await f.admin('accounts')).json()).accounts[0].modelStates[HYDROGEN].state, 'verified');
});

test('Hydrogen transport reset and unexpected errors fail safely before output, without a missing error registry', async t => {
  const f = await setup(t, { turns: [Object.assign(Error('SYNTHETIC_PRIVATE_RESET'), { code: 'NATIVE_STREAM_RESET' }), Error('SYNTHETIC_PRIVATE_UNKNOWN')] });
  for (const code of ['NATIVE_STREAM_RESET', 'NATIVE_TURN_FAILED']) {
    const r = await f.api('/v1/chat/completions', { method: 'POST', body: { ...input, stream: true } });
    assert.equal(r.status, code === 'NATIVE_STREAM_RESET' ? 422 : 502); const text = await r.text(); const error = JSON.parse(text).error;
    assert.equal(error.code, code === 'NATIVE_STREAM_RESET' ? 'GENERATION_FAILED' : code);
    if (code === 'NATIVE_STREAM_RESET') { assert.equal(error.upstream_code, code); assert.equal(error.type, 'server_error'); assert.equal(error.client_action, 'stop_turn'); }
    assert.ok(!text.includes('SYNTHETIC_PRIVATE'));
  }
  assert.equal(f.seen.length, 2);
});

test('Hydrogen accepts interleaved unresolved Legacy thinking frames before and after Hydrogen resolution across Chat and Responses', async t => {
  const f = await setup(t);
  const rawFrame = (text, { mode = null, complete = false, thinking = 2, attribution = null } = {}) =>
    m(1003, m(1, Buffer.concat([
      ...(text === null ? [] : [m(1, m(2, m(1, Buffer.from(text))))]),
      v(9, Number(complete)),
      v(11, 0),
      ...(typeof attribution === 'string' ? [m(30, Buffer.from(attribution))] : []),
      v(31, 0),
      ...(mode === null ? [] : [v(41, mode)]),
      v(42, thinking),
    ])));
  f.app.provider.openTurn = (_token, options) => {
    f.seen.push(options);
    return {
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'frame', bytes: rawFrame(null, { mode: null, complete: false, attribution: 'Used Legacy model' }) };
          yield { type: 'frame', bytes: rawFrame(null, { mode: 1, complete: false, attribution: 'Used 4 Hydrogen High model' }) };
          yield { type: 'frame', bytes: rawFrame(null, { mode: 0, complete: false, attribution: 'Used Legacy model' }) };
          yield { type: 'frame', bytes: rawFrame('Synthetic interleaved ', { mode: 1, complete: false, attribution: 'Used 4 Hydrogen High model' }) };
          yield { type: 'frame', bytes: rawFrame(null, { mode: null, complete: false, attribution: 'Used Legacy model' }) };
          yield { type: 'frame', bytes: rawFrame('Synthetic interleaved Hydrogen answer', { mode: 1, complete: true, attribution: 'Used 4 Hydrogen High model' }) };
          yield { type: 'frame', bytes: rawFrame(null, { mode: null, complete: false, attribution: 'Used Legacy model' }) };
          yield { type: 'end', httpStatus: 200, grpcStatus: 0 };
        },
      },
      cancel() {},
    };
  };
  for (const api of ['chat', 'responses']) for (const stream of [false, true]) {
    const path = api === 'chat' ? '/v1/chat/completions' : '/v1/responses';
    const body = api === 'chat' ? { ...input, stream } : { model: HYDROGEN, input: 'Synthetic', stream };
    const response = await f.api(path, { method: 'POST', body });
    assert.equal(response.status, 200);
    const wire = await response.text();
    assert.ok(wire.includes('Synthetic interleaved Hydrogen answer'));
  }
  const account = (await (await f.admin('accounts')).json()).accounts[0];
  assert.equal(account.modelStates[HYDROGEN].state, 'verified');
});
