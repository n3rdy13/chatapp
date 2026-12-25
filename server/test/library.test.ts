import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { applyRollCommand, parseDice, roll } from '../src/dice.js';
import { chooseLore, findKey, normalizeLorebook, type LoreEntry } from '../src/lore.js';

// ---------- pure helpers ----------

test('dice parse and roll', () => {
  assert.equal(parseDice('hello'), null);
  assert.equal(parseDice('20'), null);
  assert.equal(parseDice('1d1'), null);
  assert.equal(parseDice('101d6'), null);
  const seq = [14, 3, 5];
  const r = roll('1d20 + 3', () => seq.shift()!)!;
  assert.equal(r.expr, '1d20+3');
  assert.equal(r.total, 17);
  const two = roll('2d6-1', () => 4)!;
  assert.equal(two.total, 7);
  assert.equal(roll('d100', () => 42)!.expr, '1d100');
});

test('/roll command', () => {
  const r = applyRollCommand('/roll 1d20+3 I pick the lock', () => 14) as any;
  assert.equal(r.content, 'I pick the lock\n\n🎲 Rolled 1d20+3: [14] + 3 = **17**');
  assert.equal((applyRollCommand('/r d20', () => 9) as any).content, '🎲 Rolled 1d20: **9**');
  assert.ok('error' in (applyRollCommand('/roll banana') as any));
  assert.equal(applyRollCommand('just talking'), null);
});

test('lore matches whole words only', () => {
  assert.ok(findKey('An elf appears', 'elf'));
  assert.ok(findKey('ELF!', 'elf'));
  assert.ok(!findKey('on the shelf', 'elf'));
  assert.ok(findKey('the Black Gate looms', 'black gate'));
});

test('chooseLore: scan depth, always-on, priority, budget', () => {
  const book = { id: 'b', name: 'B', scan_depth: 2, budget: 25 };
  const e = (over: Partial<LoreEntry>): LoreEntry => ({
    id: Math.random().toString(),
    lorebook_id: 'b',
    title: 't',
    keys: [],
    content: 'x'.repeat(10),
    always_on: false,
    enabled: true,
    priority: 0,
    ...over,
  });
  const entries = [
    e({ title: 'old', keys: ['dragon'] }),
    e({ title: 'always', always_on: true }),
    e({ title: 'low', keys: ['castle'], priority: 1 }),
    e({ title: 'high', keys: ['castle'], priority: 5 }),
    e({ title: 'off', keys: ['castle'], enabled: false }),
  ];
  const chosen = chooseLore([book], entries, ['a dragon!', 'we walk', 'to the castle']);
  // "dragon" is 3 messages back, beyond scan depth 2. Budget 25 fits two 10-char notes.
  assert.deepEqual(chosen.map((c) => c.entry.title), ['always', 'high']);
  assert.equal(chosen[1].reason, 'castle');
});

test('normalizeLorebook reads SillyTavern files and card books', () => {
  const st = normalizeLorebook({
    entries: {
      0: { key: ['Ash', 'ashes'], comment: 'Ash city', content: 'A grey city.', constant: false, disable: false, order: 10 },
      1: { key: [], content: 'Magic is rare.', constant: true },
      2: { key: ['x'], content: '' },
    },
  }, 'World');
  assert.equal(st.name, 'World');
  assert.equal(st.entries.length, 2);
  const { title, keys, content, always_on, enabled, priority } = st.entries[0];
  assert.deepEqual({ title, keys, content, always_on, enabled, priority }, { title: 'Ash city', keys: ['Ash', 'ashes'], content: 'A grey city.', always_on: false, enabled: true, priority: 10 });
  assert.equal(st.format, 'SillyTavern World Info');
  assert.equal(st.entries[1].always_on, true);

  const card = normalizeLorebook({ data: { name: 'Mira', character_book: { token_budget: 500, entries: [{ keys: ['tower'], content: 'Tall.', name: 'Tower' }] } } });
  assert.equal(card.name, 'Mira');
  assert.equal(card.budget, 2000);
  assert.throws(() => normalizeLorebook({ foo: 1 }));
});

// ---------- the API ----------

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
let lastPrompt: { role: string; content: string }[] = [];

const fakeModel: Completer = async function* ({ messages }) {
  lastPrompt = messages as any;
  yield 'The story goes on.';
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
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

const sse = (body: string) =>
  body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));

let bookId = '';
let ruleId = '';
let miraId = '';
let tobyId = '';
let scenarioId = '';

test('lorebooks: create with entries, add, edit, delete entries', async () => {
  let r = await call('POST', '/lorebooks', LOCKED, {
    name: 'Ashlands',
    scan_depth: 3,
    entries: [
      { title: 'Ash city', keys: ['ash city', ' ash city ', ''], content: 'A grey city under a dead volcano.' },
      { title: 'Magic', always_on: true, content: 'Magic costs blood.' },
    ],
  });
  assert.equal(r.statusCode, 201);
  bookId = r.json().id;
  assert.equal(r.json().entries.length, 2);
  assert.deepEqual(r.json().entries.find((e: any) => e.title === 'Ash city').keys, ['ash city']);

  r = await call('POST', `/lorebooks/${bookId}/entries`, LOCKED, { title: 'Wyrm', keys: ['wyrm'], content: 'Old dragon.' });
  assert.equal(r.statusCode, 201);
  const wyrm = r.json().id;
  r = await call('PUT', `/lore-entries/${wyrm}`, LOCKED, { title: 'Wyrm', keys: ['wyrm', 'dragon'], content: 'An old dragon.' });
  assert.deepEqual(r.json().keys, ['wyrm', 'dragon']);
  const list = (await call('GET', '/lorebooks')).json();
  assert.equal(list[0].entry_count, 3);
  assert.equal((await call('DELETE', `/lore-entries/${wyrm}`)).statusCode, 204);
  assert.equal((await call('GET', `/lorebooks/${bookId}`)).json().entries.length, 2);
});

test('lorebook import reads a file for review without saving', async () => {
  const file = Buffer.from(JSON.stringify({ entries: { 0: { key: ['moon'], content: 'Two moons.' } } })).toString('base64');
  const r = await call('POST', '/lorebooks/import', LOCKED, { fileBase64: file, fileName: 'Sky.json' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().name, 'Sky');
  assert.equal((await call('GET', '/lorebooks')).json().length, 1);
  const bad = await call('POST', '/lorebooks/import', LOCKED, { fileBase64: Buffer.from('nope').toString('base64') });
  assert.equal(bad.statusCode, 422);
});

test('an imported World Info file with out-of-range values can be saved', async () => {
  const world = {
    description: 'd'.repeat(6000),
    token_budget: 10,
    scan_depth: 2.6,
    entries: {
      0: { key: ['castle', `/${'x'.repeat(150)}/i`], content: 'A castle.', order: 5000 },
      1: { key: Array.from({ length: 60 }, (_, i) => `k${i}`), content: 'c'.repeat(25_000), order: 99.5 },
      2: { key: ['pit'], content: 'A pit.', order: -2000 },
    },
  };
  const file = Buffer.from(JSON.stringify(world)).toString('base64');
  const draft = (await call('POST', '/lorebooks/import', LOCKED, { fileBase64: file, fileName: 'Big.json' })).json();
  const saved = await call('POST', '/lorebooks', LOCKED, draft);
  assert.equal(saved.statusCode, 201, saved.body);
  const entries = saved.json().entries;
  assert.equal(entries.length, 3);
  assert.equal(entries.find((e: any) => e.title === 'castle').priority, 1000);
  assert.equal(entries.find((e: any) => e.title === 'pit').priority, -1000);

  // A bad save says what's wrong.
  const tooMany = await call('POST', '/lorebooks', LOCKED, { name: 'X', entries: [{ keys: [], content: 'a', priority: 5000 }] });
  assert.equal(tooMany.statusCode, 400);
  assert.equal(tooMany.json().error, 'entry 1, priority: too high (most 1000)');
});

test('rulebooks and characters with lorebooks', async () => {
  let r = await call('POST', '/rulebooks', LOCKED, { name: 'Simple d20', rules: 'Beat 10 to succeed.', ai_dice: true });
  assert.equal(r.statusCode, 201);
  ruleId = r.json().id;
  assert.equal(r.json().player_dice, true);

  r = await call('POST', '/characters', LOCKED, { name: 'Mira', description: 'A ranger.', first_message: 'Hey.', lorebook_ids: [bookId] });
  assert.equal(r.statusCode, 201);
  miraId = r.json().id;
  assert.deepEqual(r.json().lorebook_ids, [bookId]);
  r = await call('POST', '/characters', LOCKED, { name: 'Toby', description: 'A thief.' });
  tobyId = r.json().id;
  assert.equal((await call('POST', '/characters', LOCKED, { name: 'X', lorebook_ids: ['nope'] })).statusCode, 400);
});

test('scenarios: create, list, and a chat from it', async () => {
  let r = await call('POST', '/scenarios', LOCKED, {
    name: 'The Ash Road',
    premise: 'Two travellers cross the Ashlands.',
    opening: 'Grey snow falls on the road.',
    rulebook_id: ruleId,
    character_ids: [miraId, tobyId],
    lorebook_ids: [bookId],
  });
  assert.equal(r.statusCode, 201);
  scenarioId = r.json().id;
  assert.deepEqual(r.json().characters.map((c: any) => c.name), ['Mira', 'Toby']);
  assert.equal(r.json().rulebook.name, 'Simple d20');

  r = await call('POST', '/chats', LOCKED, { scenarioId });
  assert.equal(r.statusCode, 201);
  const chatId = r.json().id;
  assert.equal(r.json().title, 'The Ash Road');
  assert.equal(r.json().character_id, null);

  const chats = (await call('GET', '/chats')).json();
  assert.equal(chats[0].scenario_name, 'The Ash Road');

  const detail = (await call('GET', `/chats/${chatId}`)).json();
  assert.equal(detail.messages[0].content, 'Grey snow falls on the road.');
  assert.deepEqual(detail.cast.map((c: any) => c.name), ['Mira', 'Toby']);
  assert.equal(detail.rulebook.ai_dice, true);

  // A reply: the prompt has the scenario, both characters, triggered lore and the dice.
  r = await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: 'We head for the Ash City gates.' });
  const done = sse(r.body).find((e) => e.done);
  assert.ok(done, r.body);
  const sys = lastPrompt[0].content;
  assert.match(sys, /narrator/);
  assert.match(sys, /## Scenario: The Ash Road/);
  assert.match(sys, /### Mira/);
  assert.match(sys, /### Toby/);
  assert.match(sys, /grey city under a dead volcano/);
  assert.match(sys, /Magic costs blood/);
  assert.match(sys, /## Rules \(Simple d20\)/);
  assert.match(sys, /Roll 1d20/);
  assert.match(sys, /## Your dice for this reply/);
  assert.equal(done.message.rolls.ai.d20.length, 3);
  assert.deepEqual(done.message.lore_used.map((l: any) => l.title).sort(), ['Ash city', 'Magic']);
  assert.equal(done.message.lore_used.find((l: any) => l.title === 'Ash city').reason, 'ash city');

  // The scenario can't be deleted while it has chats.
  assert.equal((await call('DELETE', `/scenarios/${scenarioId}`)).statusCode, 409);
});

test('/roll in a message is rolled by the server', async () => {
  const chatId = (await call('POST', '/chats', LOCKED, { characterId: miraId })).json().id;
  let r = await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: '/roll 1d20+2 I climb the wall' });
  const events = sse(r.body);
  assert.ok(events.find((e) => e.done));
  const detail = (await call('GET', `/chats/${chatId}`)).json();
  const mine = detail.messages.find((m: any) => m.role === 'user');
  assert.match(mine.content, /^I climb the wall\n\n🎲 Rolled 1d20\+2: \[\d+\] \+ 2 = \*\*\d+\*\*$/);
  assert.equal(mine.rolls.player.expr, '1d20+2');
  // A solo chat keeps the one-character wording and gets the character's lorebook.
  assert.match(lastPrompt[0].content, /You are playing Mira/);
  assert.match(lastPrompt[0].content, /Magic costs blood/);

  r = await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: '/roll lots' });
  assert.equal(r.statusCode, 400);
});

test('adult things in a scenario make it adult and hidden while locked', async () => {
  let r = await call('POST', '/lorebooks', LOCKED, { name: 'Secret lore', adult: true, entries: [] });
  assert.equal(r.statusCode, 403);
  r = await call('POST', '/lorebooks', UNLOCKED, { name: 'Secret lore', adult: true, entries: [{ title: 'S', always_on: true, content: 'Hidden fact.' }] });
  const secretBook = r.json().id;
  assert.equal((await call('GET', `/lorebooks/${secretBook}`)).statusCode, 404);

  // Can't use a hidden book while locked.
  r = await call('POST', '/scenarios', LOCKED, { name: 'Night', lorebook_ids: [secretBook] });
  assert.equal(r.statusCode, 400);
  r = await call('POST', '/scenarios', UNLOCKED, { name: 'Night', lorebook_ids: [secretBook] });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().adult, true);
  const night = r.json().id;
  assert.ok(!(await call('GET', '/scenarios')).json().some((s: any) => s.name === 'Night'));
  assert.equal((await call('GET', `/scenarios/${night}`)).statusCode, 404);
  assert.equal((await call('POST', '/chats', LOCKED, { scenarioId: night })).statusCode, 404);

  // Turning a rulebook adult makes the scenario using it (and its chats) adult.
  await call('PUT', `/rulebooks/${ruleId}`, UNLOCKED, { name: 'Simple d20', rules: 'Beat 10.', ai_dice: true, adult: true });
  assert.ok(!(await call('GET', '/scenarios')).json().some((s: any) => s.name === 'The Ash Road'));
  assert.ok(!(await call('GET', '/chats')).json().some((c: any) => c.scenario_name === 'The Ash Road'));

  // An adult book linked to a normal character stays out of that character's normal chats.
  await call('PUT', `/characters/${tobyId}`, UNLOCKED, { name: 'Toby', description: 'A thief.', lorebook_ids: [secretBook] });
  const chatId = (await call('POST', '/chats', LOCKED, { characterId: tobyId })).json().id;
  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: 'hi' });
  assert.doesNotMatch(lastPrompt[0].content, /Hidden fact/);
});
