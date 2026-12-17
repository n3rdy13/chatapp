import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { buildPrompt } from '../src/prompt.js';
import type { ImageService } from '../src/images.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let db: Db;
let app: ReturnType<typeof buildApp>;
let base = '';
let james = '';
let stacey = '';
let media = '';
const seen: { role: string; content: string }[][] = [];
// The fake model can be held mid-reply, to test two people sending at once.
let hold: Promise<void> | null = null;
const fakeModel: Completer = async function* ({ messages }) {
  seen.push(messages as any);
  yield 'The innkeeper ';
  if (hold) await hold;
  yield `answers (${seen.length}).`;
};
const pics: ImageService = { list: async () => [{ id: 'm', name: 'M' }], make: async () => ({ data: PNG, mime: 'image/png' }) };

const as = (token: string, method: string, url: string, payload?: unknown, client = '') =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, 'x-client-id': client }, payload: payload as any });

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-together-'));
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', mediaDir: media, imageServices: { openrouter: pics, venice: pics } });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  for (const [name, pw] of [['james', 'password123'], ['stacey', 'password456']]) {
    await app.inject({ method: 'POST', url: '/auth/setup', payload: { name, password: pw, setupKey: 'k' } });
  }
  james = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  stacey = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'stacey', password: 'password456' } })).json().token;
  await as(james, 'PUT', '/settings', { keys: { openrouter: 'sk-or-test-123456789' } });
});
after(async () => {
  await app.close();
  await db.close();
  rmSync(media, { recursive: true, force: true });
});

// Listens to a chat's live stream like the app does, collecting events.
function listen(token: string, chatId: string, client: string) {
  const events: any[] = [];
  const ctrl = new AbortController();
  const ready = (async () => {
    const res = await fetch(`${base}/chats/${chatId}/live`, {
      headers: { authorization: `Bearer ${token}`, 'x-client-id': client },
      signal: ctrl.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let resolveHello!: () => void;
    const hello = new Promise<void>((r) => (resolveHello = r));
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!line.startsWith('data: ')) continue;
            const e = JSON.parse(line.slice(6));
            if (e.type === 'hello') resolveHello();
            else events.push(e);
          }
        }
      } catch {
        // aborted
      }
    })();
    await hello;
  })();
  return { events, ready, stop: () => ctrl.abort() };
}

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

let charId = '';
let soloChat = '';
let sharedChat = '';

test('chats are private to the person who started them', async () => {
  charId = (await as(james, 'POST', '/characters', { name: 'Bram', first_message: 'Welcome, {{user}}.' })).json().id;
  soloChat = (await as(james, 'POST', '/chats', { characterId: charId })).json().id;
  assert.equal((await as(james, 'GET', '/chats')).json().length, 1);
  assert.equal((await as(stacey, 'GET', '/chats')).json().length, 0);
  for (const [m, u, body] of [
    ['GET', `/chats/${soloChat}`],
    ['POST', `/chats/${soloChat}/messages`, { content: 'hi', stream: false }],
    ['GET', `/chats/${soloChat}/memories`],
    ['PUT', `/chats/${soloChat}/together`, { on: true }],
    ['DELETE', `/chats/${soloChat}`],
    ['GET', `/chats/${soloChat}/live`],
  ] as const) {
    assert.equal((await as(stacey, m, u, body)).statusCode, 404, `${m} ${u}`);
  }
  // Her own picture of his chat can't be fetched either.
  const pic = (await as(james, 'POST', `/chats/${soloChat}/pictures`, { prompt: 'an inn' })).json();
  assert.equal((await as(james, 'GET', `/pictures/${pic.id}/file`)).statusCode, 200);
  assert.equal((await as(stacey, 'GET', `/pictures/${pic.id}/file`)).statusCode, 404);
  // His character is private to him too, until he shares it.
  assert.equal((await as(stacey, 'GET', '/characters')).json().length, 0);
  assert.equal((await as(stacey, 'POST', '/chats', { characterId: charId })).statusCode, 404);
  assert.equal((await as(james, 'PUT', `/characters/${charId}/sharing`, { shared: true })).statusCode, 200);
  assert.equal((await as(stacey, 'GET', '/characters')).json().length, 1);
});

test('a together chat: both see it, both write, the AI knows who said what', async () => {
  const users = (await as(stacey, 'GET', '/users')).json();
  assert.deepEqual(users.map((u: any) => u.name), ['james', 'stacey']);

  sharedChat = (await as(james, 'POST', '/chats', { characterId: charId, together: true })).json().id;
  const list = (await as(stacey, 'GET', '/chats')).json();
  assert.deepEqual(list.map((c: any) => [c.id, c.together, c.owner_name]), [[sharedChat, true, 'james']]);

  await as(james, 'POST', `/chats/${sharedChat}/messages`, { content: '*I sit at the bar*', reply: false });
  const r = await as(stacey, 'POST', `/chats/${sharedChat}/messages`, { content: '"Two ales, please."', stream: false });
  assert.equal(r.statusCode, 201);
  const sent = seen.at(-1)!;
  assert.match(sent[0].content, /ongoing story with james and stacey/);
  assert.match(sent[0].content, /never speak or act for james or stacey/);
  assert.match(sent[0].content, /## Playing together/);
  assert.match(sent[0].content, /## How the players write/);
  assert.deepEqual(
    // (The remote is always on, so its reminder follows the newest message.)
    sent.slice(1).map((m) => m.content.split('\n\n((Remote reminder')[0]),
    ['Welcome, james.', 'james: *I sit at the bar*', 'stacey: "Two ales, please."'],
  );

  const detail = (await as(stacey, 'GET', `/chats/${sharedChat}`)).json();
  assert.deepEqual(detail.players.map((p: any) => p.name), ['james', 'stacey']);
  assert.deepEqual(
    detail.messages.map((m: any) => [m.role, detail.players.find((p: any) => p.id === m.author_id)?.name ?? null]),
    [['assistant', null], ['user', 'james'], ['user', 'stacey'], ['assistant', null]],
  );
});

test('holding the reply, then asking for it', async () => {
  const held = await as(james, 'POST', `/chats/${sharedChat}/messages`, { content: '*I wave at stacey*', reply: false });
  assert.equal(held.statusCode, 201);
  assert.equal(held.json().role, 'user');
  const r = await as(stacey, 'POST', `/chats/${sharedChat}/reply`, { stream: false });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().role, 'assistant');
  assert.equal((await as(stacey, 'POST', `/chats/${sharedChat}/reply`, { stream: false })).statusCode, 409, 'nothing waiting');
});

test('live: the other screen hears about messages, the reply as it is written, typing and who is here', async () => {
  const her = listen(stacey, sharedChat, 'stacey-phone');
  await her.ready;
  const him = listen(james, sharedChat, 'james-phone');
  await him.ready;
  await until(() => her.events.some((e) => e.type === 'presence' && e.users.length === 2), 'both present');

  await as(james, 'POST', `/chats/${sharedChat}/typing`, undefined, 'james-phone');
  await until(() => her.events.some((e) => e.type === 'typing' && e.name === 'james'), 'typing');
  assert.ok(!him.events.some((e) => e.type === 'typing'), 'not echoed back to the typer');

  let release!: () => void;
  hold = new Promise((r) => (release = r));
  const sending = as(james, 'POST', `/chats/${sharedChat}/messages`, { content: 'Hello!', stream: false }, 'james-phone');
  await until(() => her.events.some((e) => e.type === 'streaming' && e.text === 'The innkeeper '), 'reply being written');

  // Stacey sends while the AI is still answering James: hers waits its turn, no split story.
  const second = as(stacey, 'POST', `/chats/${sharedChat}/messages`, { content: 'Me too!', stream: false }, 'stacey-phone');
  await new Promise((r) => setTimeout(r, 50));
  release();
  hold = null;
  await sending;
  await second;
  const msgs = (await as(james, 'GET', `/chats/${sharedChat}`)).json().messages;
  assert.deepEqual(msgs.slice(-4).map((m: any) => m.content.replace(/\(\d+\)/, '(n)')), [
    'Hello!',
    'The innkeeper answers (n).',
    'Me too!',
    'The innkeeper answers (n).',
  ]);
  assert.ok(msgs.every((m: any) => m.branch_count === 1), 'one story line');
  await until(() => her.events.filter((e) => e.type === 'changed').length >= 2, 'changed');
  assert.ok(!her.events.some((e) => e.type === 'streaming' && e.text.includes('Me too')), 'her own reply is not echoed to her');

  // An edit by one shows up for the other.
  const before = him.events.length;
  await as(stacey, 'PUT', `/messages/${msgs.at(-1).id}`, { content: 'Fixed.' }, 'stacey-phone');
  await until(() => him.events.slice(before).some((e) => e.type === 'changed'), 'edit announced');

  her.stop();
  await until(() => him.events.some((e) => e.type === 'presence' && e.users.length === 1), 'stacey left');
  him.stop();
});

test('only the starter shares or deletes; the other person can leave', async () => {
  const theirs = (await as(stacey, 'POST', '/chats', { characterId: charId })).json().id;
  assert.equal((await as(james, 'PUT', `/chats/${theirs}/together`, { on: true })).statusCode, 404);
  assert.equal((await as(stacey, 'PUT', `/chats/${theirs}/together`, { on: true })).json().together, true);

  const del = await as(james, 'DELETE', `/chats/${theirs}`);
  assert.equal(del.statusCode, 403);
  assert.match(del.json().error, /Only stacey can delete/);
  // James leaves: it's private to Stacey again.
  assert.equal((await as(james, 'PUT', `/chats/${theirs}/together`, { on: false })).statusCode, 200);
  assert.equal((await as(james, 'GET', `/chats/${theirs}`)).statusCode, 404);
  assert.equal((await as(stacey, 'GET', `/chats/${theirs}`)).statusCode, 200);
  assert.equal((await as(stacey, 'PUT', `/chats/${theirs}/together`, { on: true })).statusCode, 200, 'she can share it again');
});

test('deleting a chat removes it with its messages, memories and pictures, and tells the other screen', async () => {
  await as(james, 'POST', `/chats/${sharedChat}/memories`, { fact: 'The inn is called the Grey Gull' });
  const pic = (await as(james, 'POST', `/chats/${sharedChat}/pictures`, { prompt: 'the bar' })).json();
  const filesBefore = readdirSync(join(media, 'pictures')).length;
  const her = listen(stacey, sharedChat, 'stacey-phone');
  await her.ready;

  assert.equal((await as(james, 'DELETE', `/chats/${sharedChat}`, undefined, 'james-phone')).statusCode, 204);
  await until(() => her.events.some((e) => e.type === 'deleted' && e.by === 'james'), 'deleted event');
  her.stop();
  assert.equal((await as(james, 'GET', `/chats/${sharedChat}`)).statusCode, 404);
  assert.equal((await as(stacey, 'GET', '/chats')).json().some((c: any) => c.id === sharedChat), false);
  assert.equal(Number((await db.query<any>('SELECT count(*)::int AS n FROM messages WHERE chat_id = $1', [sharedChat]))[0].n), 0);
  assert.equal(Number((await db.query<any>('SELECT count(*)::int AS n FROM memories WHERE chat_id = $1', [sharedChat]))[0].n), 0);
  assert.equal((await as(james, 'GET', `/pictures/${pic.id}/file`)).statusCode, 404);
  assert.equal(readdirSync(join(media, 'pictures')).length, filesBefore - 1);
  // A character with no chats left can be deleted again.
  assert.equal((await as(james, 'DELETE', `/chats/${soloChat}`)).statusCode, 204);
  for (const c of (await as(stacey, 'GET', '/chats')).json()) assert.equal((await as(stacey, 'DELETE', `/chats/${c.id}`)).statusCode, 204);
  assert.equal((await as(james, 'DELETE', `/characters/${charId}`)).statusCode, 204);
});

test('scenario prompts name both players too', () => {
  const msgs = buildPrompt({
    cast: [{ name: 'Guard', description: '', personality: '', scenario: '', example_dialogue: '' }],
    scenario: { name: 'Heist', premise: 'Rob the vault.' },
    rulebook: { name: 'Dice', rules: '', player_dice: true },
    memories: [],
    path: [],
    playerName: 'stacey',
    players: ['james', 'stacey'],
  });
  assert.match(msgs[0].content, /narrator of an ongoing interactive story with james and stacey/);
  assert.match(msgs[0].content, /when a player tries something risky/);
});
