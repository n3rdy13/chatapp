import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import { parseCard } from '../src/cards.js';
import type { Completer } from '../src/llm.js';

let db: Db;
let app: ReturnType<typeof buildApp>;
let tokenA = '';
let tokenB = '';
const seen: { messages: any[] }[] = [];
let counter = 0;

// A fake model that returns numbered replies and records what it was sent.
const fakeModel: Completer = async function* ({ messages }) {
  seen.push({ messages });
  counter += 1;
  yield `reply ${counter}`;
};

const call = (method: string, url: string, token?: string, payload?: unknown) =>
  app.inject({
    method: method as any,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: payload as any,
  });

before(async () => {
  db = await openDb(); // in-memory PGlite
  app = buildApp({ db, completer: fakeModel, setupKey: 'letmein' });
  await app.ready();
});
after(async () => {
  await app.close();
  await db.close();
});

test('only two accounts, and only with the setup key', async () => {
  let r = await call('POST', '/auth/setup', undefined, { name: 'james', password: 'password123', setupKey: 'wrong' });
  assert.equal(r.statusCode, 403);
  r = await call('POST', '/auth/setup', undefined, { name: 'james', password: 'password123', setupKey: 'letmein' });
  assert.equal(r.statusCode, 201);
  r = await call('POST', '/auth/setup', undefined, { name: 'stacey', password: 'password456', setupKey: 'letmein' });
  assert.equal(r.statusCode, 201);
  r = await call('POST', '/auth/setup', undefined, { name: 'third', password: 'password789', setupKey: 'letmein' });
  assert.equal(r.statusCode, 409);

  r = await call('POST', '/auth/login', undefined, { name: 'james', password: 'nope' });
  assert.equal(r.statusCode, 401);
  tokenA = (await call('POST', '/auth/login', undefined, { name: 'james', password: 'password123' })).json().token;
  tokenB = (await call('POST', '/auth/login', undefined, { name: 'stacey', password: 'password456' })).json().token;
  assert.ok(tokenA && tokenB);
  assert.equal((await call('GET', '/me', tokenA)).json().name, 'james');
  assert.equal((await call('GET', '/me')).statusCode, 401);
});

test('verify checks the signed-in user\'s own password', async () => {
  assert.equal((await call('POST', '/auth/verify', tokenA, { password: 'password123' })).statusCode, 200);
  assert.equal((await call('POST', '/auth/verify', tokenA, { password: 'password456' })).statusCode, 401);
  assert.equal((await call('POST', '/auth/verify', undefined, { password: 'password123' })).statusCode, 401);
});

let characterId = '';
test('characters are private until shared', async () => {
  const r = await call('POST', '/characters', tokenA, {
    name: 'Captain Mira',
    description: 'A weathered sky-pirate.',
    personality: 'Dry humor, fiercely loyal.',
    first_message: 'The airship creaks. "You\'re late," Mira says.',
  });
  assert.equal(r.statusCode, 201);
  characterId = r.json().id;
  assert.equal(r.json().mine, true);
  assert.equal((await call('GET', '/characters', tokenB)).json().length, 0);
  assert.equal((await call('GET', `/characters/${characterId}`, tokenB)).statusCode, 404);
  assert.equal((await call('PUT', `/characters/${characterId}/sharing`, tokenB, { shared: true })).statusCode, 404);
  assert.equal((await call('PUT', `/characters/${characterId}/sharing`, tokenA, { shared: true })).statusCode, 200);
  const list = (await call('GET', '/characters', tokenB)).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Captain Mira');
  assert.equal(list[0].mine, false);
  assert.equal(list[0].owner_name, 'james');
});

let chatId = '';
let firstMsgId = '';
test('new chat starts with the character\'s first message', async () => {
  const r = await call('POST', '/chats', tokenA, { characterId });
  assert.equal(r.statusCode, 201);
  chatId = r.json().id;
  const view = (await call('GET', `/chats/${chatId}`, tokenA)).json();
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].role, 'assistant');
  firstMsgId = view.messages[0].id;
});

let userMsgId = '';
let reply1Id = '';
test('sending a message saves both sides and builds the prompt from the character', async () => {
  const r = await call('POST', `/chats/${chatId}/messages`, tokenA, { content: 'Sorry, traffic.', stream: false });
  assert.equal(r.statusCode, 201);
  reply1Id = r.json().id;
  assert.equal(r.json().content, 'reply 1');

  const sent = seen.at(-1)!.messages;
  assert.equal(sent[0].role, 'system');
  assert.match(sent[0].content, /Captain Mira/);
  assert.match(sent[0].content, /sky-pirate/);
  assert.match(sent[0].content, /james/); // player's name
  assert.deepEqual(sent.slice(1).map((m: any) => m.role), ['assistant', 'user']);

  const view = (await call('GET', `/chats/${chatId}`, tokenA)).json();
  assert.equal(view.messages.length, 3);
  userMsgId = view.messages[1].id;
});

let reply2Id = '';
test('regenerate creates a sibling branch instead of overwriting', async () => {
  const r = await call('POST', `/chats/${chatId}/regenerate`, tokenA, { messageId: reply1Id, stream: false });
  assert.equal(r.statusCode, 201);
  reply2Id = r.json().id;
  assert.notEqual(reply2Id, reply1Id);

  // The model saw the same conversation both times (up to and including the user message),
  // and was shown how the earlier version began so the new one comes out different.
  assert.deepEqual(seen.at(-1)!.messages.slice(1), seen.at(-2)!.messages.slice(1));
  assert.ok(seen.at(-1)!.messages[0].content.startsWith(seen.at(-2)!.messages[0].content));
  assert.match(seen.at(-1)!.messages[0].content, /Earlier versions began like this:\n- "reply 1"/);

  const view = (await call('GET', `/chats/${chatId}`, tokenA)).json();
  const last = view.messages.at(-1);
  assert.equal(last.id, reply2Id);
  assert.equal(last.branch_count, 2);
  assert.equal(last.branch_index, 1);

  const sibs = (await call('GET', `/messages/${reply2Id}/siblings`, tokenA)).json();
  assert.deepEqual(sibs.map((m: any) => m.id), [reply1Id, reply2Id]);
});

test('switching branches changes the path, and the original is intact', async () => {
  let r = await call('PUT', `/chats/${chatId}/branch`, tokenA, { messageId: reply1Id });
  assert.equal(r.statusCode, 200);
  let view = (await call('GET', `/chats/${chatId}`, tokenA)).json();
  assert.equal(view.messages.at(-1).content, 'reply 1');

  // Continue from the old branch: the next message's context must not include reply 2.
  // (Stacey can only write here once James shares the chat to play it together.)
  assert.equal((await call('POST', `/chats/${chatId}/messages`, tokenB, { content: 'x', stream: false })).statusCode, 404);
  assert.equal((await call('PUT', `/chats/${chatId}/together`, tokenA, { on: true })).statusCode, 200);
  r = await call('POST', `/chats/${chatId}/messages`, tokenB, { content: 'Stacey chimes in.', stream: false });
  assert.equal(r.statusCode, 201);
  const sent = seen.at(-1)!.messages.map((m: any) => m.content).join('|');
  assert.match(sent, /reply 1/);
  assert.doesNotMatch(sent, /reply 2/);
  assert.match(sent, /Stacey chimes in/);
});

test('editing an earlier message branches from its parent', async () => {
  const r = await call('POST', `/chats/${chatId}/messages`, tokenA, {
    content: 'Actually, I arrive early.',
    parentId: firstMsgId,
    stream: false,
  });
  assert.equal(r.statusCode, 201);
  const sibs = (await call('GET', `/messages/${userMsgId}/siblings`, tokenA)).json();
  assert.equal(sibs.length, 2); // original user message + the new one share a parent
  const sent = seen.at(-1)!.messages.map((m: any) => m.content).join('|');
  assert.doesNotMatch(sent, /traffic/);
});

test('memory facts are editable and reach the prompt', async () => {
  let r = await call('POST', `/chats/${chatId}/memories`, tokenA, { fact: 'James hates heights', pinned: true });
  assert.equal(r.statusCode, 201);
  await call('POST', `/chats/${chatId}/messages`, tokenA, { content: 'Hello again', stream: false });
  assert.match(seen.at(-1)!.messages[0].content, /James hates heights/);
  const id = r.json().id;
  await call('DELETE', `/memories/${id}`, tokenA);
  await call('POST', `/chats/${chatId}/messages`, tokenA, { content: 'And again', stream: false });
  assert.doesNotMatch(seen.at(-1)!.messages[0].content, /hates heights/);
});

test('streaming returns server-sent events and saves the reply', async () => {
  const before = (await call('GET', `/chats/${chatId}`, tokenA)).json().messages.length;
  const r = await call('POST', `/chats/${chatId}/messages`, tokenA, { content: 'stream please' });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'] as string, /text\/event-stream/);
  assert.match(r.body, /"delta":"reply \d+"/);
  assert.match(r.body, /"done":true/);
  const after = (await call('GET', `/chats/${chatId}`, tokenA)).json().messages.length;
  assert.equal(after, before + 2);
});

test('character import reads JSON cards and PNG cards', async () => {
  const card = {
    spec: 'chara_card_v2',
    data: { name: 'Bram', description: 'A baker.', personality: 'Warm.', scenario: 'A village.', first_mes: 'Fresh bread!', mes_example: '' },
  };
  assert.equal(parseCard(Buffer.from(JSON.stringify(card))).first_message, 'Fresh bread!');

  // Build a tiny PNG whose tEXt chunk "chara" carries the card, the way card tools do.
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]); // CRC not checked
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)),
    chunk('tEXt', Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(Buffer.from(JSON.stringify(card)).toString('base64'), 'latin1')])),
    chunk('IDAT', deflateSync(Buffer.alloc(1))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const parsed = parseCard(png);
  assert.equal(parsed.name, 'Bram');

  const r = await call('POST', '/characters/import', tokenA, { fileBase64: png.toString('base64') });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().description, 'A baker.');
  const bad = await call('POST', '/characters/import', tokenA, { fileBase64: Buffer.from('not a card').toString('base64') });
  assert.equal(bad.statusCode, 422);
});
