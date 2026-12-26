import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import type { ModelInfo } from '../src/models.js';
import { FALLBACK_CONTEXT, contextOf, estimateTokens, historyBudget, planHistory, refreshTarget } from '../src/context.js';
import { parseFacts } from '../src/history.js';
import { buildStoryPrompt, storyOf } from '../src/story.js';

// Long chats: only what fits the model is sent, a rolling summary per branch covers the older
// part, and memory facts are pulled out automatically (marked so they can be edited or deleted).

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const CONTEXT = 8_000;
let db: Db;
let app: ReturnType<typeof buildApp>;
let james = '';
type Call = { kind: 'reply' | 'summary' | 'memory'; model: string; messages: { role: string; content: string }[] };
const calls: Call[] = [];
let summaries = 0;
let n = 0;
const kindOf = (system: string): Call['kind'] =>
  system.startsWith('You keep a running summary') ? 'summary' : system.startsWith('You pick out lasting facts') ? 'memory' : 'reply';
const fakeModel: Completer = async function* (opts) {
  const kind = kindOf(opts.messages[0].content);
  calls.push({ kind, model: opts.model, messages: opts.messages as any });
  if (kind === 'summary') yield `Summary ${++summaries}: Mira and the player crossed the marsh.`;
  else if (kind === 'memory') yield '- Mira keeps a silver key\n- The inn is called the Gull\n- Mira keeps a silver key';
  else yield `Reply ${++n}. ` + 'The wind moved through the reeds. '.repeat(30);
};
const models: ModelInfo[] = [
  { id: 'test/small', name: 'Small', context: CONTEXT, prompt_price: 0, completion_price: 0, output: ['text'] },
  { id: 'adult/x', name: 'Adult', context: CONTEXT, prompt_price: 0, completion_price: 0, output: ['text'] },
];
const as = (method: string, url: string, payload?: unknown, headers: Record<string, string> = LOCKED) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${james}`, ...headers }, payload: payload as any });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await sleep(30);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const total = (c: Call) => c.messages.reduce((s, m) => s + estimateTokens(m.content), 0);
const long = (i: number) => `Message ${i}. ` + 'I walk on through the grey marsh, looking for the inn. '.repeat(18);

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/x', defaultModel: 'test/small', listModels: async () => models, maintenance: true });
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  james = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

test('budget: the smallest context of the chat models, less the reply, a margin and the rest of the prompt', () => {
  const known = new Map([
    ['a', 200_000],
    ['b', 16_000],
  ]);
  assert.equal(contextOf(['a', 'b'], known), 16_000);
  assert.equal(contextOf(['a', 'unknown'], known), FALLBACK_CONTEXT);
  assert.equal(contextOf([], known), FALLBACK_CONTEXT);
  // The setting caps it even when the model takes far more.
  assert.equal(historyBudget(200_000, 2_000, 32_000), 32_000);
  assert.equal(historyBudget(8_000, 1_000, 32_000), 8_000 - 1_200 - 900 - 1_000);
  assert.equal(historyBudget(2_000, 5_000), 0);
});

test('planHistory: everything when it fits; else the newest, after the newest usable summary', () => {
  const costs = Array(20).fill(100);
  assert.deepEqual(planHistory(costs, 5_000, []), { start: 0, summary: null, gap: false, budget: 5_000 });
  // No summary yet: the newest that fit, the rest left out (a gap until a summary is made).
  const none = planHistory(costs, 1_000, []);
  assert.equal(none.start, 10);
  assert.equal(none.gap, true);
  // A summary up to message 11: messages 12-19 fit after it, so nothing is lost.
  const s = { id: 's', content: 'x'.repeat(70), upto: 11 };
  const withSummary = planHistory(costs, 1_000, [{ ...s, upto: 3 }, s]);
  assert.equal(withSummary.summary?.id, 's');
  assert.equal(withSummary.start, 12);
  assert.equal(withSummary.gap, false);
  // A summary that would leave almost nothing raw isn't used (e.g. after going back a branch).
  assert.equal(planHistory(costs, 1_000, [{ ...s, upto: 17 }]).summary, null);
  // The newest two messages always go, however long.
  assert.equal(planHistory([100, 100, 5_000, 5_000], 1_000, []).start, 2);
});

test('refreshTarget: only once the raw part is filling up, and then well forward', () => {
  const costs = Array(40).fill(100);
  assert.equal(refreshTarget(costs.slice(0, 10), 2_800, -1), null);
  const t = refreshTarget(costs, 2_800, -1)!;
  // The newest messages fill about half the room left after the summary.
  assert.ok(t >= 30 && t <= 35, String(t));
  assert.equal(refreshTarget(costs, 2_800, t), null);
});

test('parseFacts: bullets only, no repeats, five at most, NONE is nothing', () => {
  assert.deepEqual(parseFacts('- A key\n- a key.\n* The Gull\n1. Mira is 30\nchatter', ['the gull']), ['A key', 'Mira is 30']);
  assert.deepEqual(parseFacts('NONE', []), []);
  assert.equal(parseFacts(Array.from({ length: 9 }, (_, i) => `- fact ${i}`).join('\n'), []).length, 5);
});

test('stories: startAt leaves older passages out and puts the summary in their place', () => {
  const path = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, chat_id: 'c', parent_id: null, role: (i % 2 ? 'assistant' : 'user') as any, author_id: null, content: `part ${i}`, created_at: '' }));
  const out = buildStoryPrompt({ title: 'T', options: storyOf({}), cast: [], memories: [], path, authors: ['James'], startAt: 4, summary: 'They met at the inn.' });
  assert.match(out[0].content, /## The story so far[\s\S]*They met at the inn\./);
  assert.doesNotMatch(out.map((m) => m.content).join('\n'), /part [0-3]\b/);
  assert.match(out.at(-1)!.content, /part 5/);
});

let chatId = '';
let charId = '';

test('a long chat: each reply fits the model, a summary takes over, and memory facts are added', async () => {
  charId = (await as('POST', '/characters', { name: 'Mira', first_message: 'Hello, traveller.' })).json().id;
  chatId = (await as('POST', '/chats', { characterId: charId })).json().id;
  for (let i = 1; i <= 24; i++) {
    const r = await as('POST', `/chats/${chatId}/messages`, { content: long(i), stream: false });
    assert.equal(r.statusCode, 201);
  }
  const replies = calls.filter((c) => c.kind === 'reply');
  // Never more than the model takes, leaving room for the reply.
  for (const c of replies) assert.ok(total(c) <= CONTEXT - 1_200, `sent ${total(c)} tokens`);
  // The start of the chat is no longer sent as messages.
  assert.doesNotMatch(replies.at(-1)!.messages.slice(1).map((m) => m.content).join('\n'), /Message 1\./);
  await until(async () => !!(await as('GET', `/chats/${chatId}/summary`)).json().summary, 'a summary');
  await until(async () => (await as('GET', `/chats/${chatId}/memories`)).json().some((m: any) => m.auto), 'memory facts');
  const background = calls.filter((c) => c.kind !== 'reply');
  assert.ok(background.every((c) => c.model === 'test/small'));
  // The summary call is told who said what.
  assert.match(calls.find((c) => c.kind === 'summary')!.messages[1].content, /james: Message 1\.[\s\S]*Mira: /);

  // The next reply carries the summary in place of the older messages, and the facts.
  await as('POST', `/chats/${chatId}/messages`, { content: long(25), stream: false });
  const last = calls.filter((c) => c.kind === 'reply').at(-1)!;
  assert.match(last.messages[0].content, /## The story so far[\s\S]*Summary \d+: Mira and the player crossed the marsh\./);
  assert.match(last.messages[0].content, /## Things to remember\n- Mira keeps a silver key\n- The inn is called the Gull/);
  assert.ok(total(last) <= CONTEXT - 1_200);

  const mems = (await as('GET', `/chats/${chatId}/memories`)).json();
  assert.deepEqual(mems.map((m: any) => [m.fact, m.auto, m.on_branch]), [
    ['Mira keeps a silver key', true, true],
    ['The inn is called the Gull', true, true],
  ]);
});

test('branches: another version of the chat gets neither the summary nor the facts from this one', async () => {
  const view = (await as('GET', `/chats/${chatId}`)).json();
  const early = view.messages[2];
  const r = await as('POST', `/chats/${chatId}/messages`, { content: 'A different turn.', parentId: early.id, stream: false });
  assert.equal(r.statusCode, 201);
  const sent = calls.filter((c) => c.kind === 'reply').at(-1)!;
  assert.doesNotMatch(sent.messages[0].content, /story so far|silver key/);
  assert.equal((await as('GET', `/chats/${chatId}/summary`)).json().summary, null);
  const mems = (await as('GET', `/chats/${chatId}/memories`)).json();
  assert.ok(mems.every((m: any) => m.on_branch === false));
});

test('your edits: an edited automatic fact becomes yours; the summary can be fixed; facts can be switched off', async () => {
  const mems = (await as('GET', `/chats/${chatId}/memories`)).json();
  const edited = (await as('PUT', `/memories/${mems[0].id}`, { fact: 'Mira keeps a silver key on a chain', pinned: false })).json();
  assert.equal(edited.auto, false);
  assert.equal(edited.source_message_id, null);
  // Pinning alone keeps it automatic.
  const pinned = (await as('PUT', `/memories/${mems[1].id}`, { fact: mems[1].fact, pinned: true })).json();
  assert.equal(pinned.auto, true);

  assert.equal((await as('PUT', `/chats/${chatId}/summary`, { content: 'x' })).statusCode, 404); // this branch has none
  const off = await as('PUT', `/chats/${chatId}/auto-memory`, { on: false });
  assert.equal(off.json().auto_memory, false);
  assert.equal((await as('PUT', `/chats/${chatId}/auto-memory`, { on: 'no' })).statusCode, 400);
});

test('fixing the summary, and editing a message it covers makes it again later', async () => {
  const chat2 = (await as('POST', '/chats', { characterId: charId })).json().id;
  for (let i = 1; i <= 24; i++) await as('POST', `/chats/${chat2}/messages`, { content: long(i), stream: false });
  await until(async () => !!(await as('GET', `/chats/${chat2}/summary`)).json().summary, 'a summary');
  const r = await as('PUT', `/chats/${chat2}/summary`, { content: 'My own version of events.' });
  assert.equal(r.statusCode, 200);
  assert.equal((await as('GET', `/chats/${chat2}/summary`)).json().summary.content, 'My own version of events.');
  await as('POST', `/chats/${chat2}/messages`, { content: long(30), stream: false });
  assert.match(calls.filter((c) => c.kind === 'reply').at(-1)!.messages[0].content, /My own version of events\./);
  const first = (await as('GET', `/chats/${chat2}`)).json().messages[1];
  assert.equal((await as('PUT', `/messages/${first.id}`, { content: 'Changed.' })).statusCode, 200);
  assert.equal((await as('GET', `/chats/${chat2}/summary`)).json().summary, null);
});

test('settings: chat history length', async () => {
  assert.equal((await as('PUT', '/settings', { options: { history_length: 'short' } })).statusCode, 200);
  assert.equal((await as('GET', '/settings')).json().options.history_length, 'short');
  assert.equal((await as('PUT', '/settings', { options: { history_length: 'huge' } })).statusCode, 400);
  await as('PUT', '/settings', { options: { history_length: null } });
});

test('adult chats: summaries and facts use the adult model, and the new routes stay hidden while locked', async () => {
  const adultChar = (await as('POST', '/characters', { name: 'Vesper', first_message: 'Hello.', adult: true }, UNLOCKED)).json().id;
  const adultChat = (await as('POST', '/chats', { characterId: adultChar }, UNLOCKED)).json().id;
  const before = calls.length;
  for (let i = 1; i <= 24; i++) await as('POST', `/chats/${adultChat}/messages`, { content: long(i), stream: false }, UNLOCKED);
  await until(async () => !!(await as('GET', `/chats/${adultChat}/summary`, undefined, UNLOCKED)).json().summary, 'a summary');
  await until(async () => (await as('GET', `/chats/${adultChat}/memories`, undefined, UNLOCKED)).json().some((m: any) => m.auto), 'memory facts');
  const mine = calls.slice(before);
  assert.ok(mine.length > 24);
  assert.ok(mine.every((c) => c.model === 'adult/x'), [...new Set(mine.map((c) => c.model))].join(', '));

  assert.equal((await as('GET', `/chats/${adultChat}/summary`)).statusCode, 404);
  assert.equal((await as('PUT', `/chats/${adultChat}/summary`, { content: 'x' })).statusCode, 404);
  assert.equal((await as('PUT', `/chats/${adultChat}/auto-memory`, { on: false })).statusCode, 404);
  assert.equal((await as('GET', `/chats/${adultChat}/memories`)).statusCode, 404);
  // Nothing of the adult chat shows anywhere else while locked.
  const auto = (await as('GET', `/chats/${chatId}/memories`)).json();
  assert.ok(auto.every((m: any) => m.chat_id === chatId));
});
