import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import { parseCard } from '../src/cards.js';
import { buildPrompt, fillNames } from '../src/prompt.js';
import type { Completer } from '../src/llm.js';

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const seen: { role: string; content: string }[][] = [];
const fakeModel: Completer = async function* ({ messages }) {
  seen.push(messages as any);
  yield 'Hi there.';
};
const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/x' });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
});
after(async () => {
  await app.close();
  await db.close();
});

test('login cookie: set at login, brings the login back, cleared at sign out', async () => {
  const r = await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } });
  token = r.json().token;
  const cookie = String(r.headers['set-cookie']);
  assert.match(cookie, /^story_login=[0-9a-f]+; Path=\/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=\d+/);
  const pair = cookie.split(';')[0];

  const back = await app.inject({ method: 'POST', url: '/auth/restore', headers: { cookie: pair }, payload: {} });
  assert.equal(back.json().token, token);
  assert.equal((await app.inject({ method: 'POST', url: '/auth/restore', payload: {} })).statusCode, 404);

  // A second login, signed out: both its token and its cookie stop working.
  const other = await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } });
  const otherPair = String(other.headers['set-cookie']).split(';')[0];
  const out = await app.inject({
    method: 'POST',
    url: '/auth/logout',
    headers: { authorization: `Bearer ${other.json().token}`, cookie: otherPair },
    payload: {},
  });
  assert.equal(out.statusCode, 204);
  assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
  assert.equal((await app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${other.json().token}` } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/auth/restore', headers: { cookie: otherPair }, payload: {} })).statusCode, 404);
  assert.equal((await call('GET', '/me')).statusCode, 200, 'the first login still works');
});

let chatId = '';
let charId = '';

test('any message can be edited in place, without making a branch', async () => {
  charId = (
    await call('POST', '/characters', LOCKED, {
      name: 'Mira',
      first_message: 'Hello, {{user}}. I am {{char}}.',
      system_prompt: 'Speak in short sentences.',
    })
  ).json().id;
  chatId = (await call('POST', '/chats', LOCKED, { characterId: charId })).json().id;
  let detail = (await call('GET', `/chats/${chatId}`)).json();
  assert.equal(detail.messages[0].content, 'Hello, james. I am Mira.', 'card placeholders filled in');

  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: 'Hi', stream: false });
  detail = (await call('GET', `/chats/${chatId}`)).json();
  const [, mine, theirs] = detail.messages;

  let r = await call('PUT', `/messages/${theirs.id}`, LOCKED, { content: 'Hello yourself.' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().content, 'Hello yourself.');
  r = await call('PUT', `/messages/${mine.id}`, LOCKED, { content: '*waves* Hi' });
  assert.equal(r.statusCode, 200);
  assert.equal((await call('PUT', `/messages/${mine.id}`, LOCKED, { content: '   ' })).statusCode, 400);

  detail = (await call('GET', `/chats/${chatId}`)).json();
  assert.deepEqual(
    detail.messages.map((m: any) => [m.content, m.branch_count]),
    [
      ['Hello, james. I am Mira.', 1],
      ['*waves* Hi', 1],
      ['Hello yourself.', 1],
    ],
  );
  // The next reply sees the edited words.
  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: 'Next', stream: false });
  const sent = seen.at(-1)!.map((m) => m.content);
  assert.ok(sent.includes('Hello yourself.') && sent.includes('*waves* Hi'));
});

test('instructions: yours, the character\'s and the chat\'s all reach the prompt', async () => {
  await call('PUT', '/settings', LOCKED, { options: { system_prompt: 'Write in the present tense. {{user}} is the hero.' } });
  const r = await call('PUT', `/chats/${chatId}/instructions`, LOCKED, { system_prompt: 'It is raining all day.' });
  assert.equal(r.json().system_prompt, 'It is raining all day.');
  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: 'Go on', stream: false });
  const sys = seen.at(-1)![0].content;
  assert.match(sys, /^You are playing Mira/);
  assert.match(sys, /## Instructions\nWrite in the present tense\. james is the hero\./);
  assert.match(sys, /## How to play Mira\nSpeak in short sentences\./);
  assert.match(sys, /## Instructions for this chat\nIt is raining all day\./);

  // Replace the app's own opening instruction with yours.
  await call('PUT', '/settings', LOCKED, { options: { system_prompt: 'You are {{char}}, a storyteller.', system_prompt_replace: '1' } });
  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: 'More', stream: false });
  const replaced = seen.at(-1)![0].content;
  assert.match(replaced, /^You are Mira, a storyteller\./);
  assert.doesNotMatch(replaced, /You are playing/);
  await call('PUT', '/settings', LOCKED, { options: { system_prompt: null, system_prompt_replace: null } });
});

test('the adult instructions are only for adult chats, and hidden while Adult mode is off', async () => {
  assert.equal((await call('PUT', '/settings', LOCKED, { options: { system_prompt_adult: 'x' } })).statusCode, 403);
  assert.equal((await call('GET', '/settings', LOCKED)).json().options.system_prompt_adult, undefined);
  await call('PUT', '/settings', UNLOCKED, { options: { system_prompt_adult: 'Be explicit.' } });
  assert.equal((await call('GET', '/settings', UNLOCKED)).json().options.system_prompt_adult, 'Be explicit.');

  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: 'Normal', stream: false });
  assert.doesNotMatch(seen.at(-1)![0].content, /Be explicit/);

  const v = (await call('POST', '/characters', UNLOCKED, { name: 'Vesper', adult: true })).json().id;
  const adultChat = (await call('POST', '/chats', UNLOCKED, { characterId: v })).json().id;
  await call('POST', `/chats/${adultChat}/messages`, UNLOCKED, { content: 'Hi', stream: false });
  assert.match(seen.at(-1)![0].content, /## Instructions\nBe explicit\./);
  // Adult messages can't be edited while Adult mode is off.
  const msg = (await call('GET', `/chats/${adultChat}`, UNLOCKED)).json().messages[0];
  assert.equal((await call('PUT', `/messages/${msg.id}`, LOCKED, { content: 'x' })).statusCode, 404);
  assert.equal((await call('PUT', `/chats/${adultChat}/instructions`, LOCKED, { system_prompt: 'x' })).statusCode, 404);
});

test('cards bring their system prompt; scenarios list each character\'s instructions', () => {
  const card = { spec: 'chara_card_v2', data: { name: 'Bram', system_prompt: '{{original}}\nAlways mention bread.' } };
  assert.equal(parseCard(Buffer.from(JSON.stringify(card))).system_prompt, 'Always mention bread.');
  assert.equal(fillNames('<USER> meets {{Char}}', 'Bram', 'james'), 'james meets Bram');

  const blank = { description: '', personality: '', scenario: '', example_dialogue: '' };
  const msgs = buildPrompt({
    cast: [
      { ...blank, name: 'A', system_prompt: 'Whisper.' },
      { ...blank, name: 'B' },
    ],
    scenario: { name: 'Fair', premise: 'A fair.' },
    memories: [],
    path: [],
    playerName: 'james',
  });
  assert.match(msgs[0].content, /## How to play them\n### A\nWhisper\./);
  assert.doesNotMatch(msgs[0].content, /### B\n(?!\(no details)/);
});
