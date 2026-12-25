import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { applySteer, joinContinuation, openingOf } from '../src/steer.js';

// Chat controls: steering a reply, prefill, continue, impersonate, deleting messages, the
// course-correction look back, quick replies, and chats in and out as files.

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
let db: Db;
let app: ReturnType<typeof buildApp>;
let james = '';
let stacey = '';
const seen: { messages: { role: string; content: string }[]; maxTokens?: number; model: string }[] = [];
let answer = 'A reply.';
const fakeModel: Completer = async function* (opts) {
  seen.push({ messages: opts.messages as any, maxTokens: opts.maxTokens, model: opts.model });
  yield answer;
};
const as = (token: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = LOCKED) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

let charId = '';
let chatId = '';

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/x' });
  for (const [name, pw] of [['james', 'password123'], ['stacey', 'password456']]) {
    await app.inject({ method: 'POST', url: '/auth/setup', payload: { name, password: pw, setupKey: 'k' } });
  }
  james = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  stacey = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'stacey', password: 'password456' } })).json().token;
  charId = (await as(james, 'POST', '/characters', { name: 'Mira', first_message: 'Hello there.' })).json().id;
  chatId = (await as(james, 'POST', '/chats', { characterId: charId })).json().id;
});
after(async () => {
  await app.close();
  await db.close();
});

test('applySteer adds the directions, the openings to avoid, the course note and a prefill', () => {
  const base = [
    { role: 'system' as const, content: 'You are Mira.' },
    { role: 'user' as const, content: 'Hi' },
  ];
  const { messages, maxTokens } = applySteer(
    base,
    { length: 'short', pace: 'slower', tone: 'playful', fresh: true, instruction: 'Mention the rain.', prefill: '*She smiles*' },
    { avoid: ['She waved.'], courseNote: '- Stop saying "smirk".' },
  );
  assert.equal(maxTokens, 450);
  assert.match(messages[0].content, /Keep the story on course[\s\S]*smirk/);
  assert.match(messages[0].content, /Earlier versions began like this:\n- "She waved\."/);
  assert.match(messages[1].content, /^Hi\n\n\(\(For this reply only: Keep this reply short.*Slow the pace.*playful tone.*Avoid repeating.*Mention the rain\.\)\)$/s);
  assert.deepEqual(messages[2], { role: 'assistant', content: '*She smiles*' });
  // The original list isn't changed.
  assert.equal(base[1].content, 'Hi');
  assert.equal(openingOf('One. Two. ' + 'x'.repeat(300)).endsWith('…'), true);
  assert.equal(joinContinuation('She walked', 'away.'), 'She walked away.');
  assert.equal(joinContinuation('She walked', ', slowly'), 'She walked, slowly');
});

test('a steered message: directions reach the model for that reply only, with a length cap', async () => {
  const r = await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'Hi Mira', stream: false, steer: { length: 'long', tone: 'spooky' } });
  assert.equal(r.statusCode, 201);
  const last = seen.at(-1)!;
  assert.match(last.messages.at(-1)!.content, /^Hi Mira\n\n[\s\S]*\(\(For this reply only: Make this reply long.*spooky tone/s);
  assert.equal(last.maxTokens, undefined);
  // Not saved with your message.
  const view = (await as(james, 'GET', `/chats/${chatId}`)).json();
  assert.equal(view.messages.at(-2).content, 'Hi Mira');
  assert.equal((await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'x', stream: false, steer: { nope: 1 } })).statusCode, 400);
});

test('prefill: the reply starts with your words, and they are saved as part of it', async () => {
  answer = ' and then she laughed.';
  const r = await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'Tell me a joke', stream: false, steer: { prefill: '*Mira grins*' } });
  assert.equal(r.json().content, '*Mira grins* and then she laughed.');
  assert.deepEqual(seen.at(-1)!.messages.at(-1), { role: 'assistant', content: '*Mira grins*' });
  answer = 'A reply.';
});

test('try again with steering; continue makes a longer version beside the old one', async () => {
  let view = (await as(james, 'GET', `/chats/${chatId}`)).json();
  const reply = view.messages.at(-1);
  const r = await as(james, 'POST', `/chats/${chatId}/regenerate`, { messageId: reply.id, stream: false, steer: { pace: 'faster' } });
  assert.equal(r.statusCode, 201);
  assert.match(seen.at(-1)!.messages.at(-1)!.content, /Speed up the pace/);
  assert.match(seen.at(-1)!.messages[0].content, /Earlier versions began like this/);
  // vary: false leaves the earlier versions out.
  await as(james, 'POST', `/chats/${chatId}/regenerate`, { messageId: reply.id, stream: false, vary: false });
  assert.doesNotMatch(seen.at(-1)!.messages[0].content, /Earlier versions/);

  answer = 'More words.';
  view = (await as(james, 'GET', `/chats/${chatId}`)).json();
  const current = view.messages.at(-1);
  const c = await as(james, 'POST', `/chats/${chatId}/continue`, { messageId: current.id, stream: false });
  assert.equal(c.statusCode, 201);
  assert.equal(c.json().content, `${current.content} More words.`);
  const sent = seen.at(-1)!.messages;
  assert.deepEqual(sent.at(-2), { role: 'assistant', content: current.content });
  assert.match(sent.at(-1)!.content, /Continue your last reply from exactly where it stopped/);
  view = (await as(james, 'GET', `/chats/${chatId}`)).json();
  assert.equal(view.messages.at(-1).content, `${current.content} More words.`);
  assert.equal(view.messages.at(-1).branch_count, current.branch_count + 1);
  // Only the AI's replies can be continued.
  assert.equal((await as(james, 'POST', `/chats/${chatId}/continue`, { messageId: view.messages.at(-2).id, stream: false })).statusCode, 400);
  answer = 'A reply.';
});

test('impersonate writes your next line for you and saves nothing', async () => {
  answer = 'james: *I wave back.* "Hi!"';
  const before = (await as(james, 'GET', `/chats/${chatId}`)).json().messages.length;
  const r = await as(james, 'POST', `/chats/${chatId}/impersonate`, { hint: 'be cheerful' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().text, '*I wave back.* "Hi!"');
  assert.match(seen.at(-1)!.messages.at(-1)!.content, /write james's next message.*be cheerful/s);
  assert.ok(!seen.at(-1)!.messages.some((m) => String(m.content).includes('Remote reminder')));
  assert.equal((await as(james, 'GET', `/chats/${chatId}`)).json().messages.length, before);
  assert.equal((await as(stacey, 'POST', `/chats/${chatId}/impersonate`, {})).statusCode, 404);
  answer = 'A reply.';
});

test('deleting a message removes what came after it and moves to a neighbouring version', async () => {
  const view = (await as(james, 'GET', `/chats/${chatId}`)).json();
  const lastReply = view.messages.at(-1);
  const sibsBefore = lastReply.branch_count;
  const r = await as(james, 'DELETE', `/messages/${lastReply.id}`);
  assert.equal(r.statusCode, 200);
  const after = (await as(james, 'GET', `/chats/${chatId}`)).json();
  assert.equal(after.messages.at(-1).branch_count, sibsBefore - 1);
  assert.notEqual(after.messages.at(-1).id, lastReply.id);

  // Deleting your earlier message takes everything after it too.
  const myMsg = after.messages.find((m: any) => m.content === 'Hi Mira');
  await as(james, 'DELETE', `/messages/${myMsg.id}`);
  const trimmed = (await as(james, 'GET', `/chats/${chatId}`)).json();
  assert.deepEqual(trimmed.messages.map((m: any) => m.content), ['Hello there.']);
  assert.equal((await as(stacey, 'DELETE', `/messages/${trimmed.messages[0].id}`)).statusCode, 404);
});

test('course check: needs a few replies, keeps a note the AI then follows, and can run by itself', async () => {
  assert.equal((await as(james, 'POST', `/chats/${chatId}/course-check`)).statusCode, 409);
  for (const t of ['one', 'two', 'three']) await as(james, 'POST', `/chats/${chatId}/messages`, { content: t, stream: false });
  answer = '- Stop opening with "Hello".';
  const r = await as(james, 'POST', `/chats/${chatId}/course-check`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().note, '- Stop opening with "Hello".');
  answer = 'A reply.';
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'four', stream: false });
  assert.match(seen.at(-1)!.messages[0].content, /Keep the story on course[\s\S]*Stop opening/);

  // Every 2 replies, by itself.
  const set = await as(james, 'PUT', `/chats/${chatId}/course`, { every: 2, note: '' });
  assert.equal(set.json().course_every, 2);
  assert.equal(set.json().course_note, '');
  answer = '- Vary the pace.';
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'five', stream: false });
  await new Promise((r) => setTimeout(r, 50));
  const chat = (await as(james, 'GET', `/chats/${chatId}`)).json().chat;
  assert.equal(chat.course_note, '- Vary the pace.');
  await as(james, 'PUT', `/chats/${chatId}/course`, { every: 0, note: '' });
  answer = 'A reply.';
});

test("quick replies are each person's own and keep their order", async () => {
  const list = [
    { label: 'Look', text: '*I look around.*' },
    { label: 'Go on', text: '((Keep going.))' },
  ];
  const r = await as(james, 'PUT', '/quick-replies', list);
  assert.deepEqual(r.json().map((q: any) => q.label), ['Look', 'Go on']);
  assert.deepEqual((await as(stacey, 'GET', '/quick-replies')).json(), []);
  assert.equal((await as(james, 'PUT', '/quick-replies', [{ label: '', text: 'x' }])).statusCode, 400);
});

test('chats go out as Markdown, text or JSONL, and come back in', async () => {
  const md = await as(james, 'GET', `/chats/${chatId}/export?format=md`);
  assert.match(md.body, /^# Chat with Mira\n\n\*\*Mira:\*\* Hello there\.\n\n\*\*james:\*\* one/);
  const txt = await as(james, 'GET', `/chats/${chatId}/export?format=txt`);
  assert.match(txt.body, /Mira: Hello there\.\n\njames: one/);
  const jsonl = await as(james, 'GET', `/chats/${chatId}/export?format=jsonl`);
  const lines = jsonl.body.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].character_name, 'Mira');
  assert.deepEqual([lines[1].is_user, lines[1].mes], [false, 'Hello there.']);

  // A link for the phone, without the login header.
  const { url } = (await as(james, 'POST', `/chats/${chatId}/export-link`, { format: 'txt' })).json();
  assert.equal((await app.inject({ method: 'GET', url })).body, txt.body);

  for (const [file, body] of [['a.jsonl', jsonl.body], ['a.md', md.body], ['a.txt', txt.body]] as const) {
    const r = await as(james, 'POST', '/chats/import', { fileBase64: Buffer.from(body).toString('base64'), fileName: file, characterId: charId });
    assert.equal(r.statusCode, 201, file);
    const view = (await as(james, 'GET', `/chats/${r.json().id}`)).json();
    assert.equal(view.messages[0].content, 'Hello there.', file);
    assert.equal(view.messages[0].role, 'assistant', file);
    assert.equal(view.messages[1].role, 'user', file);
    assert.equal(view.messages.length, lines.length - 1, file);
  }
  // SillyTavern swipes come in as versions, with the chosen one chosen.
  const st = [
    JSON.stringify({ user_name: 'J', character_name: 'Mira' }),
    JSON.stringify({ name: 'Mira', is_user: false, mes: 'B', swipes: ['A', 'B', 'C'], swipe_id: 1 }),
    JSON.stringify({ name: 'J', is_user: true, mes: 'hi' }),
  ].join('\n');
  const r = await as(james, 'POST', '/chats/import', { fileBase64: Buffer.from(st).toString('base64'), characterId: charId });
  const view = (await as(james, 'GET', `/chats/${r.json().id}`)).json();
  assert.equal(view.messages[0].content, 'B');
  assert.equal(view.messages[0].branch_count, 3);
  assert.equal((await as(james, 'POST', '/chats/import', { fileBase64: Buffer.from('nothing here').toString('base64'), characterId: charId })).statusCode, 422);
  // Not with someone else's private character.
  assert.equal((await as(stacey, 'POST', '/chats/import', { fileBase64: Buffer.from(st).toString('base64'), characterId: charId })).statusCode, 404);
});

test('the chat list says which chats have a reply being written', async () => {
  const list = (await as(james, 'GET', '/chats')).json();
  assert.ok(list.every((c: any) => c.replying === false));
});

test('every new chat route is hidden for an adult chat while locked', async () => {
  const adultChar = (await as(james, 'POST', '/characters', { name: 'Velvet', first_message: 'Hush.', adult: true }, UNLOCKED)).json().id;
  const adultChat = (await as(james, 'POST', '/chats', { characterId: adultChar }, UNLOCKED)).json().id;
  await as(james, 'POST', `/chats/${adultChat}/messages`, { content: 'hi', stream: false }, UNLOCKED);
  assert.equal(seen.at(-1)!.model, 'adult/x');
  const msgs = (await as(james, 'GET', `/chats/${adultChat}`, undefined, UNLOCKED)).json().messages;
  const routes: [string, string, unknown?][] = [
    ['POST', `/chats/${adultChat}/continue`, { messageId: msgs.at(-1).id, stream: false }],
    ['POST', `/chats/${adultChat}/impersonate`, {}],
    ['POST', `/chats/${adultChat}/course-check`],
    ['PUT', `/chats/${adultChat}/course`, { every: 3 }],
    ['GET', `/chats/${adultChat}/export?format=md`],
    ['POST', `/chats/${adultChat}/export-link`, { format: 'md' }],
    ['DELETE', `/messages/${msgs.at(-1).id}`],
    ['POST', '/chats/import', { fileBase64: Buffer.from('Velvet: hi').toString('base64'), characterId: adultChar }],
  ];
  for (const [method, url, payload] of routes) {
    const r = await as(james, method, url, payload, LOCKED);
    assert.equal(r.statusCode, 404, `${method} ${url} should be hidden while locked, got ${r.statusCode}`);
  }
  // Impersonating in an adult chat uses the adult model.
  await as(james, 'POST', `/chats/${adultChat}/impersonate`, {}, UNLOCKED);
  assert.equal(seen.at(-1)!.model, 'adult/x');
});
