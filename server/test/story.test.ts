import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { buildStoryPrompt, nextChapterNumber, storyOf, CONTINUE, NEXT_CHAPTER, ENDING, MAX_STORY_CHARS } from '../src/story.js';

const msg = (role: 'user' | 'assistant', content: string, i: number) => ({ id: `m${i}`, parent_id: null, role, content, chat_id: 'c', created_at: '' }) as any;

test('chapter numbers', () => {
  assert.equal(nextChapterNumber([]), 1);
  assert.equal(nextChapterNumber(['Some opening without a heading.']), 2);
  assert.equal(nextChapterNumber(['## Chapter 1: Dawn\nText', 'more', '## Chapter 2: Noon\nText']), 3);
  assert.equal(nextChapterNumber(['Chapter 4\nText']), 5);
});

test('the story prompt: novelist instructions, buttons turned into requests, directions marked', () => {
  const options = storyOf({ story: JSON.stringify({ premise: 'A lighthouse keeper finds a door.', pov: 'first', tense: 'present', focus: 'Mira', outline: 'Chapter 1: The door' }) });
  const out = buildStoryPrompt({
    title: 'The Door',
    options,
    cast: [{ name: 'Mira', description: 'A keeper.', personality: 'Dry wit.', scenario: '', example_dialogue: '' }],
    memories: ['The door hums at night.'],
    path: [msg('user', CONTINUE, 1), msg('assistant', 'I climb the stairs.', 2), msg('user', 'she opens it', 3), msg('assistant', 'Cold air.', 4), msg('user', NEXT_CHAPTER, 5), msg('assistant', '## Chapter 2: Below\nSteps.', 6), msg('user', NEXT_CHAPTER, 7)],
    authors: ['james'],
  });
  const system = out[0].content;
  assert.match(system, /skilled novelist writing a story called "The Door" together with james/);
  assert.match(system, /first person \("I"\), narrated by Mira, present tense/);
  assert.match(system, /## Premise\nA lighthouse keeper/);
  assert.match(system, /## Outline/);
  assert.match(system, /The door hums at night/);
  assert.match(system, /never part of the story/);
  assert.equal(out[1].content, 'Begin the story.');
  assert.match(out[3].content, /^Direction: she opens it\n\nWrite the next part/);
  assert.match(out[5].content, /^Write Chapter 2, following the outline\. Start with the heading "## Chapter 2:/, 'text before any heading counts as chapter 1');
  assert.match(out[7].content, /^Write Chapter 3/);
  assert.equal(out.length, 8);

  const ending = buildStoryPrompt({ title: 'T', options: storyOf({}), cast: [], memories: [], path: [msg('assistant', 'x', 1), msg('user', ENDING, 2)], authors: ['a', 'b'] });
  assert.match(ending[0].content, /together with a and b, the authors/);
  assert.match(ending[0].content, /close third person, past tense/);
  assert.match(ending[2].content, /Write the ending/);
});

test('a very long story sends only the most recent part', () => {
  const big = 'x'.repeat(MAX_STORY_CHARS / 2 + 10);
  const out = buildStoryPrompt({
    title: 'T',
    options: storyOf({}),
    cast: [],
    memories: [],
    path: [msg('assistant', `## Chapter 1: A\n${big}`, 1), msg('assistant', big, 2), msg('assistant', 'last', 3), msg('user', NEXT_CHAPTER, 4)],
    authors: ['a'],
  });
  assert.match(out[0].content, /beginning of the story is too long/);
  assert.equal(out.length, 4); // system, two passages, the request
  assert.match(out.at(-1)!.content, /Chapter 2/, 'chapter numbers still count the parts left out');
});

// ---------- through the API ----------

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const calls: { model: string; messages: { role: string; content: string }[] }[] = [];
let failNext = false;
let slow = 0;
const pushes: any[] = [];

const fakeModel: Completer = async function* ({ model, messages }) {
  calls.push({ model, messages: messages as any });
  if (slow) await new Promise((r) => setTimeout(r, slow));
  if (failNext) {
    failNext = false;
    throw new Error('model down');
  }
  const sys = messages[0].content;
  const last = messages.at(-1)!.content;
  if (sys.startsWith('You plan novels')) {
    yield 'Chapter 1: The Door — Mira finds it.\nChapter 2: Below — She goes down.';
    return;
  }
  const n = /Write Chapter (\d+)/.exec(last)?.[1];
  yield n ? `## Chapter ${n}: Part ${n}\nThe tide turns.` : 'Mira climbs the stairs.';
};

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  db = await openDb();
  app = buildApp({
    db,
    completer: fakeModel,
    setupKey: 'k',
    adultModel: 'adult/x',
    defaultModel: 'normal/y',
    pushSender: async (_t, payload) => {
      pushes.push(JSON.parse(payload));
    },
  });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  await call('PUT', '/push/subscription', LOCKED, { subscription: { endpoint: 'https://push.example/james', keys: { p256dh: 'p', auth: 'a' } } });
});
after(async () => {
  await app.close();
  await db.close();
});

let storyId = '';
let mira = '';

test('making a story with a cast; it shows up in Chats as a story', async () => {
  mira = (await call('POST', '/characters', LOCKED, { name: 'Mira', description: 'A lighthouse keeper.', appearance: 'Grey coat.' })).json().id;
  const bram = (await call('POST', '/characters', LOCKED, { name: 'Bram', description: 'A sailor.' })).json().id;
  const r = await call('POST', '/stories', LOCKED, {
    title: 'The Door',
    characterIds: [mira, bram],
    story: { premise: 'A keeper finds a door under the lighthouse.', pov: 'third', chapters: 2, focus: 'Mira' },
  });
  assert.equal(r.statusCode, 201, r.body);
  storyId = r.json().id;
  assert.equal(r.json().mode, 'story');
  const detail = (await call('GET', `/chats/${storyId}`)).json();
  assert.deepEqual(detail.cast.map((c: any) => c.name), ['Mira', 'Bram']);
  assert.equal(detail.messages.length, 0, 'a story starts empty');
  assert.equal(detail.story.premise, 'A keeper finds a door under the lighthouse.');
  assert.equal(detail.story.length, 'medium');
  assert.equal(detail.writing, null);
  const list = (await call('GET', '/chats')).json();
  assert.equal(list.find((c: any) => c.id === storyId).mode, 'story');

  // Bad input.
  assert.equal((await call('POST', '/stories', LOCKED, { title: '' })).statusCode, 400);
  assert.equal((await call('POST', '/stories', LOCKED, { title: 'x', characterIds: ['nope'] })).statusCode, 404);
  assert.equal((await call('POST', '/stories', LOCKED, { title: 'x', adult: true })).statusCode, 403);
});

test('co-writing: Continue, a direction, the next chapter; the writer gets the story prompt', async () => {
  let r = await call('POST', `/chats/${storyId}/messages`, LOCKED, { content: CONTINUE, stream: false });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().content, 'Mira climbs the stairs.');
  let sent = calls.at(-1)!;
  assert.match(sent.messages[0].content, /skilled novelist writing a story called "The Door"/);
  assert.match(sent.messages[0].content, /### Mira\nA lighthouse keeper\./);
  // The remote is always on, so its reminder follows the direction.
  assert.equal(sent.messages.at(-1)!.content.split('\n\n((Remote reminder')[0], 'Begin the story.');

  r = await call('POST', `/chats/${storyId}/messages`, LOCKED, { content: '/roll 1d20 she hears a knock', stream: false });
  sent = calls.at(-1)!;
  assert.match(sent.messages.at(-1)!.content, /^Direction: \/roll 1d20 she hears a knock/, 'no dice in stories');

  r = await call('POST', `/chats/${storyId}/messages`, LOCKED, { content: NEXT_CHAPTER, stream: false });
  assert.equal(r.json().content, '## Chapter 2: Part 2\nThe tide turns.');

  // Try again works on story passages too.
  r = await call('POST', `/chats/${storyId}/regenerate`, LOCKED, { messageId: r.json().id, stream: false });
  assert.equal(r.statusCode, 201);
  const detail = (await call('GET', `/chats/${storyId}`)).json();
  assert.equal(detail.messages.at(-1).branch_count, 2);
});

test('story settings and the outline', async () => {
  let r = await call('PUT', `/chats/${storyId}/story`, LOCKED, { title: 'The Door Below', story: { tense: 'present', style: 'Gothic, slow-burn' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().chat.title, 'The Door Below');
  assert.equal(r.json().story.tense, 'present');
  assert.equal(r.json().story.premise, 'A keeper finds a door under the lighthouse.', 'other settings kept');

  r = await call('PUT', `/chats/${storyId}/story`, LOCKED, { characterIds: [mira] });
  assert.deepEqual((await call('GET', `/chats/${storyId}`)).json().cast.map((c: any) => c.name), ['Mira']);

  r = await call('POST', `/chats/${storyId}/outline`, LOCKED, {});
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json().story.outline, /^Chapter 1: The Door/);
  const sent = calls.at(-1)!;
  assert.match(sent.messages[0].content, /exactly 2 chapters/);
  assert.match(sent.messages[0].content, /already written/);
  assert.match(sent.messages[1].content, /Gothic, slow-burn/);
  assert.match(sent.messages[1].content, /Mira climbs the stairs/);

  // The next passage follows the outline.
  await call('POST', `/chats/${storyId}/messages`, LOCKED, { content: CONTINUE, stream: false });
  assert.match(calls.at(-1)!.messages[0].content, /## Outline\nThe plan for the story \(2 chapters\)/);

  // Only stories have story settings.
  const chat = (await call('POST', '/chats', LOCKED, { characterId: mira })).json().id;
  assert.equal((await call('PUT', `/chats/${chat}/story`, LOCKED, { title: 'x' })).statusCode, 400);
});

async function waitForWriter() {
  for (let i = 0; i < 200; i++) {
    const d = (await call('GET', `/chats/${storyId}`)).json();
    if (!d.writing) return d;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('still writing');
}

test('writing chapters by itself, on the server; a notification when done', async () => {
  const before = (await call('GET', `/chats/${storyId}`)).json().messages.length;
  pushes.length = 0;
  slow = 20;
  let r = await call('POST', `/chats/${storyId}/write`, LOCKED, { chapters: 2 });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal((await call('POST', `/chats/${storyId}/write`, LOCKED, { chapters: 1 })).statusCode, 409, 'one at a time');
  const d = await waitForWriter();
  slow = 0;
  assert.equal(d.messages.length, before + 4);
  assert.deepEqual(
    d.messages.slice(-4).map((m: any) => m.content.split('\n')[0]),
    [NEXT_CHAPTER, '## Chapter 3: Part 3', NEXT_CHAPTER, '## Chapter 4: Part 4'],
  );
  assert.equal(d.write_error, null);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].title, 'The Door Below');
  assert.match(pushes[0].body, /^2 new chapters are ready: Chapter 4: Part 4/);

  // A failure stops it and says why (once).
  failNext = true;
  await call('POST', `/chats/${storyId}/write`, LOCKED, { chapters: 3 });
  const failed = await waitForWriter();
  assert.match(failed.write_error, /^Stopped after 0 of 3: .*model down/);
  assert.equal((await call('GET', `/chats/${storyId}`)).json().write_error, null);

  // The unanswered chapter request is answered first instead of adding another.
  const n = failed.messages.length;
  assert.equal(failed.messages.at(-1).content, NEXT_CHAPTER);
  await call('POST', `/chats/${storyId}/write`, LOCKED, { chapters: 1 });
  const d2 = await waitForWriter();
  assert.equal(d2.messages.length, n + 1);

  // Stop: finishes the chapter being written, then stops.
  slow = 50;
  await call('POST', `/chats/${storyId}/write`, LOCKED, { chapters: 5 });
  r = await call('POST', `/chats/${storyId}/write/stop`, LOCKED);
  assert.equal(r.json().writing.stop, true);
  const d3 = await waitForWriter();
  slow = 0;
  assert.equal(d3.messages.length, n + 3);
});

test('adult stories: need Adult mode, and adult characters make a story adult', async () => {
  const vesper = (await call('POST', '/characters', UNLOCKED, { name: 'Vesper', adult: true })).json().id;
  assert.equal((await call('POST', '/stories', LOCKED, { title: 'Night', characterIds: [vesper] })).statusCode, 404);
  const r = await call('POST', '/stories', UNLOCKED, { title: 'Night', characterIds: [vesper] });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().adult, true);
  assert.equal((await call('GET', `/chats/${r.json().id}`, LOCKED)).statusCode, 404);
  await call('POST', `/chats/${r.json().id}/messages`, UNLOCKED, { content: CONTINUE, stream: false });
  assert.equal(calls.at(-1)!.model, 'adult/x');

  // Adding an adult character to a normal story makes it adult.
  const plain = (await call('POST', '/stories', UNLOCKED, { title: 'Day' })).json().id;
  const up = await call('PUT', `/chats/${plain}/story`, UNLOCKED, { characterIds: [vesper] });
  assert.equal(up.json().chat.adult, true);
});
