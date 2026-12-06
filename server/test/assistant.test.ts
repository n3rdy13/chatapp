import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { extractDrafts, normalizeDraft, visibleText } from '../src/assistant.js';

// ---------- pure helpers ----------

test('visibleText hides draft blocks, even while they stream in', () => {
  const full = 'Here she is!\n\n```draft\n{"type":"character","name":"Mira"}\n```\n\nWant changes?';
  assert.equal(visibleText(full, true).text, 'Here she is!\n\nWant changes?');
  // Streaming: an open block is held back and flagged.
  const partial = 'Here she is!\n\n```draft\n{"type":"chara';
  assert.deepEqual(visibleText(partial, false), { text: 'Here she is!\n\n', drafting: true });
  // The start of what might be a block is held back too, then released if it isn't one.
  assert.equal(visibleText('Look: ``', false).text, 'Look: ');
  assert.equal(visibleText('Look: ``x', false).text, 'Look: ``x');
  // Each step's text extends the previous one.
  let last = '';
  for (let i = 1; i <= full.length; i++) {
    const t = visibleText(full.slice(0, i), false).text;
    assert.ok(t.startsWith(last), `step ${i}`);
    last = t;
  }
});

test('extractDrafts reads blocks, fixes trailing commas, skips junk', () => {
  const reply = [
    '```draft\n{"type":"character","name":"Mira","setting":"A port","greeting":"*waves*",}\n```',
    '```json\n[{"type":"rulebook","name":"d20","rules":"Roll high."},{"type":"spaceship","name":"x"}]\n```',
    '```draft\n{not json\n```',
  ].join('\n');
  const { drafts, problems } = extractDrafts(reply, false);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0].data.scenario, 'A port');
  assert.equal(drafts[0].data.first_message, '*waves*');
  assert.equal(drafts[1].data.player_dice, true);
  assert.equal(problems, 2);
});

test('normalizeDraft: adult only when allowed, lorebook entries cleaned', () => {
  assert.equal(normalizeDraft({ type: 'character', name: 'X', adult: true }, false)!.data.adult, false);
  assert.equal(normalizeDraft({ type: 'character', name: 'X', adult: true }, true)!.data.adult, true);
  assert.equal(normalizeDraft({ type: 'character' }, true), null);
  const book = normalizeDraft(
    { type: 'lorebook', name: 'B', entries: [{ name: 'A', triggers: 'one, two', text: 'Hi' }, { title: 'empty', content: ' ' }] },
    false,
  )!;
  assert.deepEqual(book.data.entries, [{ title: 'A', keys: ['one', 'two'], content: 'Hi', always_on: false, priority: 0 }]);
  const sc = normalizeDraft({ type: 'scenario', data: { name: 'S', cast: [{ name: 'Mira' }, 'Toby'] } }, false)!;
  assert.deepEqual(sc.data.characters, ['Mira', 'Toby']);
});

// ---------- the API ----------

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
let lastCall: { model: string; messages: { role: string; content: string }[] } | null = null;
let nextReply: string[] = [];

const fakeModel: Completer = async function* ({ model, messages }) {
  lastCall = { model, messages: messages as any };
  for (const p of nextReply) yield p;
};

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });
const sse = (body: string) =>
  body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/x', defaultModel: 'normal/y' });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

let threadId = '';
let draftMsgId = '';

test('a conversation streams text, hides the draft, and returns it as a card', async () => {
  await call('POST', '/characters', LOCKED, { name: 'Toby', description: 'A cheerful thief.', personality: 'Cocky' });
  await call('POST', '/characters', UNLOCKED, { name: 'Vesper', description: 'Secret.', adult: true });

  threadId = (await call('POST', '/assistant/threads', LOCKED, {})).json().id;
  nextReply = ['Here is Mira! ', '``', '`draft\n{"type": "character", "name": "Mira", ', '"description": "A ranger."}\n``', '`\nWant a lorebook too?'];
  const r = await call('POST', `/assistant/threads/${threadId}/messages`, LOCKED, { content: 'Make me a ranger to travel with Toby' });
  const events = sse(r.body);
  const streamed = events.filter((e) => e.delta).map((e) => e.delta).join('');
  assert.ok(!streamed.includes('```'), streamed);
  assert.ok(!streamed.includes('"type"'), streamed);
  assert.ok(events.some((e) => e.drafting === true));
  const done = events.find((e) => e.done);
  assert.equal(done.message.content, 'Here is Mira!\n\nWant a lorebook too?');
  assert.equal(done.message.drafts.length, 1);
  assert.equal(done.message.drafts[0].data.name, 'Mira');
  draftMsgId = done.message.id;

  // What the assistant was told: the library (no adult items), and full details for "Toby".
  const sys = lastCall!.messages[0].content;
  assert.equal(lastCall!.model, 'normal/y');
  assert.match(sys, /Story Assistant/);
  assert.match(sys, /character "Toby" \(id /);
  assert.match(sys, /## Full details of items mentioned just now[\s\S]*"personality": "Cocky"/);
  assert.doesNotMatch(sys, /Vesper/);
  assert.match(sys, /normal \(non-adult\) conversation/);

  // The conversation is named after the first message.
  const list = (await call('GET', '/assistant/threads')).json();
  assert.equal(list[0].title, 'Make me a ranger to travel with Toby');
});

test('saving a draft is remembered and told to the assistant', async () => {
  const toby = (await call('GET', '/characters')).json().find((c: any) => c.name === 'Toby');
  let r = await call('PUT', `/assistant/messages/${draftMsgId}/drafts/0`, LOCKED, { saved_id: toby.id });
  assert.equal(r.json().drafts[0].saved_id, toby.id);
  assert.equal((await call('PUT', `/assistant/messages/${draftMsgId}/drafts/5`, LOCKED, { saved_id: 'x' })).statusCode, 404);

  nextReply = ['Sure.'];
  r = await call('POST', `/assistant/threads/${threadId}/messages`, LOCKED, { content: 'Make her older' });
  const history = lastCall!.messages.slice(1);
  assert.deepEqual(history.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(history[1].content, /```draft\n\{"type":"character","name":"Mira"/);
  assert.match(history[1].content, /was saved, id /);
});

test('retry replaces the last reply', async () => {
  nextReply = ['Second try.'];
  const r = await call('POST', `/assistant/threads/${threadId}/retry`, LOCKED);
  assert.equal(sse(r.body).find((e) => e.done).message.content, 'Second try.');
  const detail = (await call('GET', `/assistant/threads/${threadId}`)).json();
  assert.deepEqual(detail.messages.map((m: any) => m.content).slice(-2), ['Make her older', 'Second try.']);
});

test('a failed model reports an error and keeps your message', async () => {
  nextReply = [];
  const r = await call('POST', `/assistant/threads/${threadId}/messages`, LOCKED, { content: 'Hello?' });
  assert.ok(sse(r.body).find((e) => e.error));
  const detail = (await call('GET', `/assistant/threads/${threadId}`)).json();
  assert.equal(detail.messages.at(-1).content, 'Hello?');
});

test('adult conversations: need unlock, use the adult model, see adult items, hidden when locked', async () => {
  assert.equal((await call('POST', '/assistant/threads', LOCKED, { adult: true })).statusCode, 403);
  const t = (await call('POST', '/assistant/threads', UNLOCKED, { adult: true })).json();
  nextReply = ['```draft\n{"type":"character","name":"Lilith","adult":true}\n```'];
  const r = await call('POST', `/assistant/threads/${t.id}/messages`, UNLOCKED, { content: 'Something for Vesper' });
  const done = sse(r.body).find((e) => e.done);
  assert.equal(done.message.drafts[0].data.adult, true);
  assert.equal(lastCall!.model, 'adult/x');
  assert.match(lastCall!.messages[0].content, /Vesper/);
  assert.match(lastCall!.messages[0].content, /adult \(18\+\) conversation/);

  assert.ok(!(await call('GET', '/assistant/threads')).json().some((x: any) => x.id === t.id));
  assert.equal((await call('GET', `/assistant/threads/${t.id}`)).statusCode, 404);
  assert.equal((await call('POST', `/assistant/threads/${t.id}/messages`, LOCKED, { content: 'hi' })).statusCode, 404);
  assert.equal((await call('PUT', `/assistant/messages/${done.message.id}/drafts/0`, LOCKED, { saved_id: 'x' })).statusCode, 404);
  assert.equal((await call('DELETE', `/assistant/threads/${t.id}`, LOCKED)).statusCode, 404);
  assert.equal((await call('DELETE', `/assistant/threads/${t.id}`, UNLOCKED)).statusCode, 204);
});

test('assistant conversations are private to the person who started them', async () => {
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'stacey', password: 'password456', setupKey: 'k' } });
  const stacey = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'stacey', password: 'password456' } })).json().token;
  const as = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as any, url, headers: { authorization: `Bearer ${stacey}`, ...UNLOCKED }, payload: payload as any });

  assert.ok((await call('GET', '/assistant/threads')).json().length > 0, 'james has conversations');
  assert.equal((await as('GET', '/assistant/threads')).json().length, 0, 'stacey sees none of them');
  assert.equal((await as('GET', `/assistant/threads/${threadId}`)).statusCode, 404);
  assert.equal((await as('POST', `/assistant/threads/${threadId}/messages`, { content: 'hi' })).statusCode, 404);
  assert.equal((await as('POST', `/assistant/threads/${threadId}/retry`)).statusCode, 404);
  assert.equal((await as('PUT', `/assistant/messages/${draftMsgId}/drafts/0`, { saved_id: 'x' })).statusCode, 404);
  assert.equal((await as('DELETE', `/assistant/threads/${threadId}`)).statusCode, 404);
  assert.equal((await call('GET', `/assistant/threads/${threadId}`)).statusCode, 200, 'still there for james');

  // Stacey's own conversation is hers alone.
  const mine = (await as('POST', '/assistant/threads', {})).json().id;
  assert.equal((await as('GET', '/assistant/threads')).json().length, 1);
  assert.equal((await call('GET', `/assistant/threads/${mine}`)).statusCode, 404);
  assert.ok(!(await call('GET', '/assistant/threads')).json().some((t: any) => t.id === mine));
});
