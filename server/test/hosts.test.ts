import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import { completeWithFallback, openRouterCompleter, type Completer, type CompleteOpts } from '../src/llm.js';

// Replies that sometimes come out as nonsense: steadier settings, good-quality hosts only,
// and hosts you mark as bad are skipped from then on.

const sse = (chunks: object[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-123' },
  });

test('what is sent to OpenRouter; asking again without the filters when no host fits', async () => {
  const real = globalThis.fetch;
  const sent: any[] = [];
  let refuse = true;
  globalThis.fetch = (async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    if (body.provider && refuse) return new Response('{"error":{"message":"No allowed providers"}}', { status: 404 });
    return sse([
      { id: 'gen-123', provider: 'GoodHost', choices: [{ delta: { content: 'Hello' } }] },
      { id: 'gen-123', provider: 'GoodHost', choices: [{ delta: { content: ' there.' } }] },
    ]);
  }) as any;
  try {
    const meta: any = {};
    const opts: CompleteOpts = {
      model: 'm/x',
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'k',
      tuning: { temperature: 0.8, minP: 0.05, skipLowQuality: true, ignore: ['BadHost'] },
      onMeta: (m) => Object.assign(meta, m),
    };
    let text = '';
    for await (const p of openRouterCompleter(opts)) text += p;
    assert.equal(text, 'Hello there.');
    assert.equal(sent.length, 2);
    assert.equal(sent[0].temperature, 0.8);
    assert.equal(sent[0].min_p, 0.05);
    assert.deepEqual(sent[0].provider.ignore, ['BadHost']);
    assert.ok(sent[0].provider.quantizations.includes('fp8') && !sent[0].provider.quantizations.includes('int4') && !sent[0].provider.quantizations.includes('fp4'));
    assert.equal(sent[1].provider, undefined, 'asked again without the host filters');
    assert.equal(sent[1].temperature, 0.8, 'but with the same settings');
    assert.deepEqual(meta, { provider: 'GoodHost', generationId: 'gen-123' });

    // Without tuning nothing extra is sent (and nothing is asked twice).
    refuse = false;
    sent.length = 0;
    for await (const _ of openRouterCompleter({ model: 'm/x', messages: [], apiKey: 'k' })) void _;
    assert.deepEqual(Object.keys(sent[0]).sort(), ['messages', 'model', 'stream']);
  } finally {
    globalThis.fetch = real;
  }
});

test('completeWithFallback: each model gets its own blocked hosts; the host is reported', async () => {
  const asked: { model: string; ignore?: string[] }[] = [];
  const completer: Completer = async function* (o) {
    asked.push({ model: o.model, ignore: o.tuning?.ignore });
    o.onMeta?.({ provider: o.model === 'a' ? 'HostA' : 'HostB', generationId: `gen-${o.model}` });
    if (o.model === 'a') throw new Error('down');
    yield 'ok';
  };
  const result: any = { usedBackup: false, failures: [] };
  let text = '';
  for await (const p of completeWithFallback(completer, { models: ['a', 'b'], messages: [], tuning: { temperature: 0.6, blocked: { a: ['X'], b: ['Y', 'Z'] } } }, result)) text += p;
  assert.equal(text, 'ok');
  assert.deepEqual(asked, [{ model: 'a', ignore: ['X'] }, { model: 'b', ignore: ['Y', 'Z'] }]);
  assert.equal(result.model, 'b');
  assert.equal(result.provider, 'HostB', "the backup model's host, not the failed one's");
  assert.equal(result.generationId, 'gen-b');
});

// ---------- through the API ----------

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const calls: CompleteOpts[] = [];
const fakeModel: Completer = async function* (o) {
  calls.push(o);
  o.onMeta?.({ provider: o.tuning?.ignore?.includes('NonsenseHost') ? 'GoodHost' : 'NonsenseHost', generationId: 'gen-1' });
  yield 'Words.';
};
const call = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', defaultModel: 'normal/y', adultModel: 'adult/x' });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

test('replies use the reply settings, remember their host, and a bad host can be blocked', async () => {
  const charId = (await call('POST', '/characters', { name: 'Mira' })).json().id;
  const chatId = (await call('POST', '/chats', { characterId: charId })).json().id;
  let r = await call('POST', `/chats/${chatId}/messages`, { content: 'Hello', stream: false });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().provider, 'NonsenseHost');
  assert.deepEqual(
    { t: calls.at(-1)!.tuning?.temperature, minP: calls.at(-1)!.tuning?.minP, q: calls.at(-1)!.tuning?.skipLowQuality },
    { t: 0.8, minP: 0.05, q: true },
    'balanced settings and good hosts by default',
  );

  // "This reply is nonsense": block the host, then try again.
  const bad = await call('POST', `/messages/${r.json().id}/bad-host`);
  assert.deepEqual(bad.json(), { model: 'normal/y', host: 'NonsenseHost', blocked: ['NonsenseHost'] });
  r = await call('POST', `/chats/${chatId}/regenerate`, { messageId: r.json().id, stream: false });
  assert.deepEqual(calls.at(-1)!.tuning?.ignore, ['NonsenseHost']);
  assert.equal(r.json().provider, 'GoodHost');

  // Settings show it, and it can be unblocked; creativity and hosts can be changed.
  let s = (await call('GET', '/settings')).json();
  assert.deepEqual(s.blocked_hosts, { 'normal/y': ['NonsenseHost'] });
  s = (await call('PUT', '/settings', { blocked_hosts: {}, options: { reply_creativity: 'steady', reply_hosts: 'any' } })).json();
  assert.deepEqual(s.blocked_hosts, {});
  await call('POST', `/chats/${chatId}/messages`, { content: 'Again', stream: false });
  assert.deepEqual(
    { t: calls.at(-1)!.tuning?.temperature, q: calls.at(-1)!.tuning?.skipLowQuality, ignore: calls.at(-1)!.tuning?.ignore },
    { t: 0.6, q: false, ignore: undefined },
  );

  // Your own messages can't be "bad hosts".
  const mine = (await call('GET', `/chats/${chatId}`)).json().messages.find((m: any) => m.role === 'user');
  assert.equal((await call('POST', `/messages/${mine.id}/bad-host`)).statusCode, 400);
});

test("adult models' blocked hosts are hidden (and kept) while Adult mode is off", async () => {
  await call('PUT', '/settings', { blocked_hosts: { 'adult/x': ['H1'], 'normal/y': ['H2'] } }, { 'x-adult-unlocked': '1' });
  assert.deepEqual((await call('GET', '/settings')).json().blocked_hosts, { 'normal/y': ['H2'] });
  await call('PUT', '/settings', { blocked_hosts: {} });
  assert.deepEqual((await call('GET', '/settings', undefined, { 'x-adult-unlocked': '1' })).json().blocked_hosts, { 'adult/x': ['H1'] });
});
