import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const modelsUsed: string[] = [];

const fakeModel: Completer = async function* ({ model }) {
  modelsUsed.push(model);
  yield 'ok';
};

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };

const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/model-x' });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

let normalId = '';
let adultId = '';
let adultChatId = '';
let adultMsgId = '';
let adultMemId = '';

test('cannot create adult characters while locked', async () => {
  let r = await call('POST', '/characters', LOCKED, { name: 'Secret', adult: true });
  assert.equal(r.statusCode, 403);
  r = await call('POST', '/characters', LOCKED, { name: 'Pip', first_message: 'Hi!' });
  assert.equal(r.statusCode, 201);
  normalId = r.json().id;
  r = await call('POST', '/characters', UNLOCKED, { name: 'Vesper', first_message: 'Hello.', adult: true });
  assert.equal(r.statusCode, 201);
  adultId = r.json().id;
});

test('adult characters are invisible and untouchable while locked', async () => {
  const locked = (await call('GET', '/characters', LOCKED)).json();
  assert.deepEqual(locked.map((c: any) => c.name), ['Pip']);
  const unlocked = (await call('GET', '/characters', UNLOCKED)).json();
  assert.deepEqual(unlocked.map((c: any) => c.name).sort(), ['Pip', 'Vesper']);

  assert.equal((await call('GET', `/characters/${adultId}`, LOCKED)).statusCode, 404);
  assert.equal((await call('PUT', `/characters/${adultId}`, LOCKED, { name: 'x' })).statusCode, 404);
  assert.equal((await call('DELETE', `/characters/${adultId}`, LOCKED)).statusCode, 404);
  assert.equal((await call('GET', `/characters/${adultId}`, UNLOCKED)).statusCode, 200);
  // Can't sneak a normal character into adult while locked either.
  assert.equal((await call('PUT', `/characters/${normalId}`, LOCKED, { name: 'Pip', adult: true })).statusCode, 404);
});

test('adult chats use the adult model and hide completely while locked', async () => {
  assert.equal((await call('POST', '/chats', LOCKED, { characterId: adultId })).statusCode, 404);

  const created = await call('POST', '/chats', UNLOCKED, { characterId: adultId });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().adult, true);
  adultChatId = created.json().id;

  const normalChat = await call('POST', '/chats', LOCKED, { characterId: normalId });
  assert.equal(normalChat.json().adult, false);

  const r = await call('POST', `/chats/${adultChatId}/messages`, UNLOCKED, { content: 'hello', stream: false });
  assert.equal(r.statusCode, 201);
  assert.equal(modelsUsed.at(-1), 'adult/model-x');

  await call('POST', `/chats/${normalChat.json().id}/messages`, LOCKED, { content: 'hello', stream: false });
  assert.notEqual(modelsUsed.at(-1), 'adult/model-x');

  const view = (await call('GET', `/chats/${adultChatId}`, UNLOCKED)).json();
  adultMsgId = view.messages[0].id;
  adultMemId = (await call('POST', `/chats/${adultChatId}/memories`, UNLOCKED, { fact: 'a fact' })).json().id;

  const lockedList = (await call('GET', '/chats', LOCKED)).json();
  assert.equal(lockedList.length, 1);
  assert.equal(lockedList[0].adult, false);
  assert.equal((await call('GET', '/chats', UNLOCKED)).json().length, 2);
});

test('every adult chat route returns 404 while locked', async () => {
  const routes: [string, string, unknown?][] = [
    ['GET', `/chats/${adultChatId}`],
    ['PUT', `/chats/${adultChatId}/branch`, { messageId: adultMsgId }],
    ['POST', `/chats/${adultChatId}/messages`, { content: 'hi', stream: false }],
    ['POST', `/chats/${adultChatId}/regenerate`, { messageId: adultMsgId, stream: false }],
    ['GET', `/chats/${adultChatId}/memories`],
    ['GET', `/chats/${adultChatId}/reply`],
    ['POST', `/chats/${adultChatId}/memories`, { fact: 'x' }],
    ['PUT', `/memories/${adultMemId}`, { fact: 'x', pinned: false }],
    ['DELETE', `/memories/${adultMemId}`],
    ['GET', `/messages/${adultMsgId}/siblings`],
  ];
  for (const [method, url, body] of routes) {
    const r = await call(method, url, LOCKED, body);
    assert.equal(r.statusCode, 404, `${method} ${url} should be hidden while locked, got ${r.statusCode}`);
  }
});

test('adult chats refuse to run when no adult model is configured', async () => {
  const bare = buildApp({ db, completer: fakeModel, setupKey: 'k' }); // no adultModel
  await bare.ready();
  const headers = { authorization: `Bearer ${token}`, ...UNLOCKED };
  const create = await bare.inject({ method: 'POST', url: '/chats', headers, payload: { characterId: adultId } });
  assert.equal(create.statusCode, 409);
  const send = await bare.inject({ method: 'POST', url: `/chats/${adultChatId}/messages`, headers, payload: { content: 'x', stream: false } });
  assert.equal(send.statusCode, 409);
  await bare.close();
});
