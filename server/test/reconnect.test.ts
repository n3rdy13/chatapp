// The phone loses its connection mid-reply (app sent to the background, network changed,
// or iOS closed a connection that sat quiet while the model was thinking). The reply must
// carry on, and the app must be able to catch up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';

process.env.KEEPALIVE_MS = '50';

let db: Db;
let app: ReturnType<typeof buildApp>;
let base = '';
let token = '';
let chatId = '';
// Holds the fake model before its first word, and again mid-reply.
let beforeFirst: Promise<void> | null = null;
let midReply: Promise<void> | null = null;
const fakeModel: Completer = async function* () {
  if (beforeFirst) await beforeFirst;
  yield 'The innkeeper ';
  if (midReply) await midReply;
  yield 'pours you a drink.';
};

const call = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

const until = async (check: () => Promise<boolean> | boolean, what: string) => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

// Reads a stream as text; `until` returns everything read so far once `want` shows up.
function reading(res: Response) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = '';
  return {
    async until(want: RegExp): Promise<string> {
      while (!want.test(text)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
      }
      return text;
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  await call('PUT', '/settings', { keys: { openrouter: 'sk-or-test-123456789' } });
  const charId = (await call('POST', '/characters', { name: 'Bram', first_message: 'Welcome.' })).json().id;
  chatId = (await call('POST', '/chats', { characterId: charId })).json().id;
});
after(async () => {
  await app.close();
  await db.close();
});

test('a reply stream sends keep-alives while the model is still thinking', async () => {
  const g = gate();
  beforeFirst = g.p;
  const res = await fetch(`${base}/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'Hello?', stream: true }),
  });
  assert.equal(res.headers.get('cache-control'), 'no-cache, no-transform');
  const body = reading(res);
  const early = await body.until(/: keep-alive/);
  assert.match(early, /: keep-alive/);
  assert.doesNotMatch(early, /"delta"/);
  beforeFirst = null;
  g.open();
  const rest = await body.until(/"done":true/);
  assert.match(rest, /"done":true/);
});

test('nothing is being written when no reply is under way', async () => {
  const r = await call('GET', `/chats/${chatId}/reply`);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { replying: false, parentId: null, text: '' });
});

test('a reply carries on after the phone drops the connection, and the app can catch up', async () => {
  const g = gate();
  midReply = g.p;
  const ctrl = new AbortController();
  const res = await fetch(`${base}/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'Pour me one.', stream: true }),
    signal: ctrl.signal,
  });
  await reading(res).until(/The innkeeper/);
  ctrl.abort(); // the phone went to sleep

  // Catching up shows how far the reply has got.
  const mid = (await call('GET', `/chats/${chatId}/reply`)).json();
  assert.equal(mid.replying, true);
  assert.equal(mid.text, 'The innkeeper ');
  assert.ok(mid.parentId);

  // Someone reconnecting to the live stream mid-reply sees it straight away too.
  const live = await fetch(`${base}/chats/${chatId}/live`, { headers: { authorization: `Bearer ${token}` } });
  const liveBody = reading(live);
  const first = await liveBody.until(/"type":"streaming"/);
  assert.match(first, /"text":"The innkeeper "/);
  await liveBody.cancel();

  midReply = null;
  g.open();
  await until(async () => !(await call('GET', `/chats/${chatId}/reply`)).json().replying, 'the reply to finish');
  const messages = (await call('GET', `/chats/${chatId}`)).json().messages;
  const last = messages[messages.length - 1];
  assert.equal(last.role, 'assistant');
  assert.equal(last.content, 'The innkeeper pours you a drink.');
  assert.equal(last.parent_id, mid.parentId);
});

test('only someone who can see the chat can ask about its reply', async () => {
  const r = await app.inject({ method: 'GET', url: `/chats/${chatId}/reply` });
  assert.equal(r.statusCode, 401);
  assert.equal((await call('GET', '/chats/nope/reply')).statusCode, 404);
});
