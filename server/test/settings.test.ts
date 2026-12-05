import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import { completeWithFallback, type Completer, type FallbackResult } from '../src/llm.js';

// A fake model service: some models fail in different ways, the rest answer.
const calls: { model: string; apiKey?: string }[] = [];
const fake: Completer = async function* ({ model, apiKey, signal }) {
  calls.push({ model, apiKey });
  if (model === 'broken/error') throw new Error('provider down');
  if (model === 'broken/empty') return;
  if (model === 'broken/blank') {
    yield '   ';
    return;
  }
  if (model === 'broken/silent') {
    await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  }
  if (model === 'broken/midway') {
    yield 'Once upon';
    throw new Error('cut off');
  }
  yield ` reply from ${model}`;
};

const collect = async (models: string[]) => {
  const result: FallbackResult = { usedBackup: false, failures: [] };
  let text = '';
  for await (const p of completeWithFallback(fake, { models, messages: [], firstTokenMs: 50 }, result)) text += p;
  return { text, result };
};

test('the main model answers when it works', async () => {
  const { text, result } = await collect(['good/a', 'good/b']);
  assert.equal(text, 'reply from good/a');
  assert.equal(result.model, 'good/a');
  assert.equal(result.usedBackup, false);
});

test('errors, empty replies and silence move on to the next model', async () => {
  const { text, result } = await collect(['broken/error', 'broken/empty', 'broken/blank', 'broken/silent', 'good/b']);
  assert.equal(text, 'reply from good/b');
  assert.equal(result.model, 'good/b');
  assert.equal(result.usedBackup, true);
  assert.equal(result.failures.length, 4);
  assert.match(result.failures[3], /no reply within/);
});

test('when every model fails, the error lists them all', async () => {
  await assert.rejects(collect(['broken/error', 'broken/empty']), /All 2 models failed.*provider down.*empty reply/);
});

test('a reply that breaks after it started is not stitched to another model', async () => {
  await assert.rejects(collect(['broken/midway', 'good/b']), /cut off/);
});

// ---- through the API ----
let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  db = await openDb();
  app = buildApp({
    db,
    completer: fake,
    setupKey: 'k',
    defaultModel: 'broken/error',
    keys: { openrouter: 'sk-or-from-server-file-1234' },
    firstTokenMs: 50,
    listModels: async () => [
      { id: 'good/a', name: 'Good A', context: 1000, prompt_price: 0.1, completion_price: 0.2, output: ['text'] },
    ],
  });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

test('settings show where values come from, and never the whole key', async () => {
  const s = (await call('GET', '/settings')).json();
  assert.deepEqual(s.keys.openrouter, { set: true, hint: 'sk-or-…1234', source: 'server' });
  assert.deepEqual(s.models.normal, { list: ['broken/error'], source: 'server' });
  assert.equal(s.models.adult, undefined, 'adult list hidden while locked');
  assert.ok(!JSON.stringify(s).includes('from-server-file'));

  const unlocked = (await call('GET', '/settings', undefined, UNLOCKED)).json();
  assert.deepEqual(unlocked.models.adult, { list: [], source: null });
});

test('a key saved in the app replaces the server file one, and removing it goes back', async () => {
  let s = (await call('PUT', '/settings', { keys: { openrouter: '  sk-or-typed-in-app-9999  ' } })).json();
  assert.deepEqual(s.keys.openrouter, { set: true, hint: 'sk-or-…9999', source: 'app' });

  const chat = await makeChat();
  calls.length = 0;
  await call('POST', `/chats/${chat}/messages`, { content: 'hi', stream: false });
  assert.equal(calls[0].apiKey, 'sk-or-typed-in-app-9999', 'the app key is the one used');

  s = (await call('PUT', '/settings', { keys: { openrouter: null } })).json();
  assert.equal(s.keys.openrouter.source, 'server');
});

let characterId = '';
async function makeChat() {
  if (!characterId) {
    characterId = (await call('POST', '/characters', { name: 'Mira' })).json().id;
  }
  return (await call('POST', '/chats', { characterId })).json().id as string;
}

test('replies fall back through the saved model list and remember who answered', async () => {
  await call('PUT', '/settings', { models: { normal: ['broken/error', 'good/b', 'good/b'] } });
  const s = (await call('GET', '/settings')).json();
  assert.deepEqual(s.models.normal.list, ['broken/error', 'good/b'], 'duplicates removed');

  const chat = await makeChat();
  const r = await call('POST', `/chats/${chat}/messages`, { content: 'hi', stream: false });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().content, 'reply from good/b');
  assert.equal(r.json().model, 'good/b');
  assert.equal(r.json().used_backup, true);

  const detail = (await call('GET', `/chats/${chat}`)).json();
  const last = detail.messages.at(-1);
  assert.equal(last.model, 'good/b');
  assert.equal(last.used_backup, true);
});

test('streaming replies use the fallback too', async () => {
  const chat = await makeChat();
  const r = await call('POST', `/chats/${chat}/messages`, { content: 'hi' });
  assert.match(r.body, /"delta":"reply from good\/b"/);
  assert.match(r.body, /"used_backup":true/);
});

test('the normal list needs at least one model', async () => {
  assert.equal((await call('PUT', '/settings', { models: { normal: [] } })).statusCode, 400);
});

test('adult models can only be changed while unlocked, and switch adult chats on', async () => {
  assert.equal((await call('PUT', '/settings', { models: { adult: ['good/a'] } })).statusCode, 403);
  assert.equal((await call('GET', '/me')).json().adult_model_configured, false);
  const s = (await call('PUT', '/settings', { models: { adult: ['broken/empty', 'good/a'] } }, UNLOCKED)).json();
  assert.deepEqual(s.models.adult, { list: ['broken/empty', 'good/a'], source: 'app' });
  assert.equal((await call('GET', '/me')).json().adult_model_configured, true);

  const adultChar = (await call('POST', '/characters', { name: 'Velvet', adult: true }, UNLOCKED)).json().id;
  const chat = (await call('POST', '/chats', { characterId: adultChar }, UNLOCKED)).json().id;
  const r = await call('POST', `/chats/${chat}/messages`, { content: 'hi', stream: false }, UNLOCKED);
  assert.equal(r.json().content, 'reply from good/a');
  assert.equal(r.json().used_backup, true);
});

test('the model catalogue is available to pick from', async () => {
  const list = (await call('GET', '/models')).json();
  assert.equal(list[0].id, 'good/a');
  assert.equal((await app.inject({ method: 'GET', url: '/models' })).statusCode, 401);
});
