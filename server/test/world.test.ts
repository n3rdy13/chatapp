import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { checkLore, insertAtDepth, normalizeLorebook, type LoreEntry } from '../src/lore.js';

// World building: lorebook rules, other apps' lorebooks, lorebooks in all chats or one chat,
// the tester, generators, macros and variables.

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
let db: Db;
let app: ReturnType<typeof buildApp>;
let james = '';
let stacey = '';
const seen: { role: string; content: string }[][] = [];
let answer = 'A reply.';
const fakeModel: Completer = async function* (opts) {
  seen.push(opts.messages as any);
  yield answer;
};
const as = (token: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = LOCKED) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });
const lastPrompt = () => seen.at(-1)!;
const system = () => lastPrompt()[0].content;
const all = () => lastPrompt().map((m) => m.content).join('\n');

let charId = '';
let chatId = '';

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/x', defaultModel: 'main/model' });
  for (const [name, pw] of [['james', 'password123'], ['stacey', 'password456']]) {
    await app.inject({ method: 'POST', url: '/auth/setup', payload: { name, password: pw, setupKey: 'k' } });
  }
  james = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  stacey = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'stacey', password: 'password456' } })).json().token;
  charId = (await as(james, 'POST', '/characters', { name: 'Mira', description: 'A lighthouse keeper.', first_message: 'Come in.' })).json().id;
  chatId = (await as(james, 'POST', '/chats', { characterId: charId })).json().id;
});
after(async () => {
  await app.close();
  await db.close();
});

const entry = (over: Partial<LoreEntry>): LoreEntry => ({ id: over.title ?? 'x', lorebook_id: 'b', title: 't', keys: [], content: 'text', always_on: false, enabled: true, priority: 0, ...over });
const book = { id: 'b', name: 'Book', scan_depth: 4, budget: 4000 };

test('lore rules: second words, patterns, matching, chance', () => {
  const entries = [
    entry({ title: 'and_any', keys: ['dragon'], secondary_keys: ['fire', 'smoke'], logic: 'and_any' }),
    entry({ title: 'and_all', keys: ['dragon'], secondary_keys: ['fire', 'ice'], logic: 'and_all' }),
    entry({ title: 'not_any', keys: ['dragon'], secondary_keys: ['baby'], logic: 'not_any' }),
    entry({ title: 'not_all', keys: ['dragon'], secondary_keys: ['fire', 'ice'], logic: 'not_all' }),
    entry({ title: 'pattern', keys: ['/drag(on|ons)\\b/i'] }),
    entry({ title: 'bad pattern', keys: ['/([/'] }),
    entry({ title: 'case', keys: ['Dragon'], case_sensitive: true }),
    entry({ title: 'inside words', keys: ['rag'], whole_words: false }),
    entry({ title: 'whole word', keys: ['rag'] }),
    entry({ title: 'never', keys: ['dragon'], probability: 0 }),
    entry({ title: 'empty keys' }),
  ];
  const { chosen, checks } = checkLore([book], entries, ['A dragon breathes fire.'], () => 0.5);
  const used = chosen.map((c) => c.entry.title).sort();
  assert.deepEqual(used, ['and_any', 'inside words', 'not_all', 'not_any', 'pattern'].sort());
  const why = (t: string) => checks.find((c) => c.entry.title === t)!.why;
  assert.match(why('and_all'), /also needs all of fire, ice/);
  assert.match(why('case'), /None of its trigger words/);
  assert.match(why('bad pattern'), /pattern doesn't work/);
  assert.match(why('never'), /missed its 0% chance/);
  assert.match(why('empty keys'), /no trigger words/);
  assert.equal(chosen.find((c) => c.entry.title === 'and_any')!.reason, 'dragon + fire');
  // not_any blocks when a blocking word shows up.
  assert.equal(checkLore([book], entries, ['a baby dragon']).chosen.some((c) => c.entry.title === 'not_any'), false);
});

test('notes in among the messages', () => {
  const msgs = [
    { role: 'system' as const, content: 'S' },
    { role: 'user' as const, content: 'u1' },
    { role: 'assistant' as const, content: 'a1' },
    { role: 'user' as const, content: 'u2' },
  ];
  const out = insertAtDepth(msgs, [
    { content: 'deep', depth: 2, role: 'system' },
    { content: 'now', depth: 0, role: 'system' },
    { content: 'too deep', depth: 50, role: 'user' },
  ]);
  assert.deepEqual(out.map((m) => m.content), ['S', 'too deep', 'u1', 'deep', 'a1', 'u2\n\nnow']);
  // The AI's own words never end the prompt.
  const end = insertAtDepth(msgs, [{ content: 'as AI', depth: 0, role: 'assistant' }]);
  assert.equal(end.at(-1)!.content, 'u2');
});

test('lorebooks from other apps', () => {
  const st = normalizeLorebook({
    entries: { 0: { key: ['ash'], keysecondary: ['grey'], selective: true, selectiveLogic: 3, content: 'Ash.', position: 4, depth: 2, role: 1, probability: 40, useProbability: true, caseSensitive: true, matchWholeWords: false } },
  });
  assert.deepEqual(
    { ...st.entries[0] },
    { title: 'ash', keys: ['ash'], secondary_keys: ['grey'], logic: 'and_all', content: 'Ash.', always_on: false, enabled: true, priority: 0, position: 'depth', depth: 2, role: 'user', probability: 40, case_sensitive: true, whole_words: false },
  );
  const nai = normalizeLorebook({ lorebookVersion: 5, entries: [{ displayName: 'Ash', keys: ['ash'], text: 'A city.', enabled: true, forceActivation: true }] }, 'NAI');
  assert.equal(nai.format, 'NovelAI lorebook');
  assert.equal(nai.entries[0].always_on, true);
  assert.equal(nai.entries[0].content, 'A city.');
  const agnai = normalizeLorebook({ kind: 'memory', name: 'Agn', entries: [{ name: 'Ash', entry: 'A city.', keywords: ['ash', 'grey'], priority: 5, weight: 1, enabled: true }] });
  assert.equal(agnai.format, 'Agnai memory book');
  assert.equal(agnai.name, 'Agn');
  assert.deepEqual(agnai.entries[0].keys, ['ash', 'grey']);
  const risu = normalizeLorebook({
    type: 'risu',
    ver: 1,
    data: [
      { key: 'ash, cinder', secondkey: 'grey', selective: true, content: 'A city.', comment: 'Ash', mode: 'normal', insertorder: 110, useRegex: false },
      { key: 'dr.gon', content: 'Dragons.', comment: 'Dragons', mode: 'normal', useRegex: true },
      { key: '', content: 'Folder', comment: 'F', mode: 'folder' },
      { key: '', content: 'Always.', comment: 'Rules', alwaysActive: true, mode: 'constant' },
    ],
  });
  assert.equal(risu.format, 'RisuAI lorebook');
  assert.equal(risu.entries.length, 3);
  assert.deepEqual(risu.entries[0].keys, ['ash', 'cinder']);
  assert.deepEqual(risu.entries[0].secondary_keys, ['grey']);
  assert.equal(risu.entries[0].priority, 10);
  assert.deepEqual(risu.entries[1].keys, ['/dr.gon/i']);
  assert.equal(risu.entries[2].always_on, true);
});

let bookId = '';

test('entries keep the new settings, and the book exports for other apps', async () => {
  const r = await as(james, 'POST', '/lorebooks', {
    name: 'Coast',
    entries: [
      { title: 'Storm', keys: ['storm'], content: 'Storms {{random::howl::roar}} here.', secondary_keys: ['sea'], logic: 'and_any', position: 'depth', depth: 1, role: 'system', probability: 100 },
      { title: 'Town', keys: ['town'], content: 'The town is Gull Rock.', position: 'before' },
    ],
  });
  assert.equal(r.statusCode, 201);
  bookId = r.json().id;
  const storm = r.json().entries.find((e: any) => e.title === 'Storm');
  assert.deepEqual([storm.secondary_keys, storm.position, storm.depth, storm.logic], [['sea'], 'depth', 1, 'and_any']);
  const bad = await as(james, 'POST', `/lorebooks/${bookId}/entries`, { title: 'x', keys: ['x'], content: 'y', probability: 150 });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /chance/);
  // Changing an entry keeps the new settings.
  const put = await as(james, 'PUT', `/lore-entries/${storm.id}`, { ...storm, probability: 90, whole_words: false });
  assert.equal(put.json().probability, 90);
  assert.equal(put.json().whole_words, false);
  await as(james, 'PUT', `/lore-entries/${storm.id}`, { ...storm, probability: 100 });

  for (const [format, check] of [
    ['st', (d: any) => d.entries['0'] && typeof d.entries['0'].position === 'number'],
    ['novelai', (d: any) => d.lorebookVersion === 5 && d.entries.length === 2],
    ['agnai', (d: any) => d.kind === 'memory' && d.entries.length === 2],
  ] as const) {
    const link = await as(james, 'POST', `/lorebooks/${bookId}/export-link`, { format });
    assert.equal(link.statusCode, 200);
    const file = await app.inject({ method: 'GET', url: link.json().url });
    assert.equal(file.statusCode, 200);
    assert.match(String(file.headers['content-disposition']), /attachment/);
    assert.ok(check(file.json()), format);
    // What comes out reads back in.
    assert.equal(normalizeLorebook(file.json()).entries.length, 2);
  }
  assert.equal((await as(stacey, 'POST', `/lorebooks/${bookId}/export-link`, {})).statusCode, 404);
});

test('lorebooks in one chat, and in all your chats; where notes go; macros in them', async () => {
  // Not linked anywhere yet: not used.
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'A storm over the sea and the town!', stream: false });
  assert.doesNotMatch(all(), /Gull Rock/);
  // Added to this chat.
  const put = await as(james, 'PUT', `/chats/${chatId}/lorebooks`, { ids: [bookId] });
  assert.deepEqual(put.json().ids, [bookId]);
  assert.equal((await as(stacey, 'PUT', `/chats/${chatId}/lorebooks`, { ids: [bookId] })).statusCode, 404);
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'Another storm at sea, near the town.', stream: false });
  const sys = system();
  // "before" goes ahead of the character, the storm note goes in among the messages.
  assert.ok(sys.indexOf('Gull Rock') > 0 && sys.indexOf('Gull Rock') < sys.indexOf('About Mira'));
  assert.doesNotMatch(sys, /Storms/);
  const msgs = lastPrompt();
  const stormAt = msgs.findIndex((m) => m.content.includes('[Storm] Storms'));
  assert.equal(stormAt, msgs.length - 2);
  assert.equal(msgs[stormAt].role, 'system');
  assert.match(msgs[stormAt].content, /Storms (howl|roar) here\./);

  // In all chats instead.
  await as(james, 'PUT', `/chats/${chatId}/lorebooks`, { ids: [] });
  const g = await as(james, 'PUT', `/lorebooks/${bookId}/global`, { on: true });
  assert.equal(g.json().global, true);
  assert.equal((await as(james, 'GET', '/lorebooks')).json().find((b: any) => b.id === bookId).global, true);
  const other = (await as(james, 'POST', '/chats', { characterId: charId })).json().id;
  await as(james, 'POST', `/chats/${other}/messages`, { content: 'We walk into town.', stream: false });
  assert.match(system(), /Gull Rock/);
  // Only for the person who turned it on.
  assert.equal((await as(stacey, 'PUT', `/lorebooks/${bookId}/global`, { on: true })).statusCode, 404);
  await as(james, 'PUT', `/lorebooks/${bookId}/global`, { on: false });
  await as(james, 'POST', `/chats/${other}/messages`, { content: 'Back to town.', stream: false });
  assert.doesNotMatch(system(), /Gull Rock/);
});

test('the lorebook tester says what triggers and why the rest does not', async () => {
  const r = await as(james, 'POST', '/lorebooks/test', { lorebook_ids: [bookId], text: 'A storm hits the town.' });
  assert.equal(r.statusCode, 200);
  const by = Object.fromEntries(r.json().checks.map((c: any) => [c.title, c]));
  assert.equal(by.Town.used, true);
  assert.equal(by.Storm.used, false);
  assert.match(by.Storm.why, /also needs one of sea/);
  // A chat's books, with its own messages.
  await as(james, 'PUT', `/chats/${chatId}/lorebooks`, { ids: [bookId] });
  const c = await as(james, 'POST', '/lorebooks/test', { chat_id: chatId });
  assert.ok(c.json().checks.some((x: any) => x.title === 'Storm' && x.used));
  assert.equal((await as(stacey, 'POST', '/lorebooks/test', { chat_id: chatId })).statusCode, 404);
  assert.equal((await as(stacey, 'POST', '/lorebooks/test', { lorebook_ids: [bookId], text: 'x' })).statusCode, 404);
});

let genId = '';

test('generators: made, rolled, used every turn and by the AI', async () => {
  const r = await as(james, 'POST', '/generators', { name: 'Weather', description: 'The sky', items: [{ text: 'rain', weight: 1 }, { text: 'fog', weight: 0 }, { text: '  ', weight: 5 }] });
  assert.equal(r.statusCode, 201);
  genId = r.json().id;
  assert.deepEqual(r.json().items.map((i: any) => i.text), ['rain', 'fog']);
  const rolls = await as(james, 'POST', `/generators/${genId}/roll`, { times: 3 });
  assert.deepEqual(rolls.json().results, ['rain', 'rain', 'rain']);
  // Private until shared.
  assert.equal((await as(stacey, 'GET', `/generators/${genId}`)).statusCode, 404);
  assert.equal((await as(stacey, 'GET', '/generators')).json().length, 0);
  assert.equal((await as(stacey, 'PUT', `/generators/${genId}`, { name: 'x' })).statusCode, 404);

  // Inline in your message.
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'Outside it is {{gen::weather}}.', stream: false });
  const view = (await as(james, 'GET', `/chats/${chatId}`)).json();
  assert.equal(view.messages.at(-2).content, 'Outside it is rain.');

  // Every turn, and the AI may roll it.
  const set = await as(james, 'PUT', `/chats/${chatId}/generators`, { items: [{ generator_id: genId, each_turn: true, ai_can_roll: true }] });
  assert.deepEqual(set.json(), [{ generator_id: genId, name: 'Weather', each_turn: true, ai_can_roll: true }]);
  answer = 'The sky turns to {{gen::Weather}}. {{setvar::x::1}}';
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'Look up.', stream: false });
  assert.match(system(), /\{\{gen::Weather\}\}: The sky/);
  assert.match(lastPrompt().at(-1)!.content, /Chance has decided, for this reply: Weather: rain/);
  const after = (await as(james, 'GET', `/chats/${chatId}`)).json().messages.at(-1);
  // Only generators and dice are filled in from the AI's words.
  assert.equal(after.content, 'The sky turns to rain. {{setvar::x::1}}');
  assert.deepEqual(after.rolls.gens, [{ name: 'Weather', result: 'rain' }, { name: 'Weather', result: 'rain' }]);
  answer = 'A reply.';
  assert.equal((await as(stacey, 'GET', `/chats/${chatId}/generators`)).statusCode, 404);
});

test('macros: variables kept from your messages, not from the prompt; the tester changes nothing', async () => {
  await as(james, 'PUT', `/characters/${charId}`, {
    ...((await as(james, 'GET', `/characters/${charId}`)).json() as object),
    description: 'A keeper. Mood: {{getvar::mood}}.{{setvar::fromprompt::yes}}',
  });
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: '{{setvar::mood::cheerful}}{{incglobalvar::visits}}I wave.', stream: false });
  assert.match(system(), /Mood: cheerful\./);
  const vars = (await as(james, 'GET', `/chats/${chatId}/variables`)).json();
  assert.deepEqual(vars.chat, { mood: 'cheerful' });
  assert.deepEqual(vars.mine, { visits: '1' });
  const view = (await as(james, 'GET', `/chats/${chatId}`)).json();
  assert.equal(view.messages.at(-2).content, 'I wave.');

  const t = await as(james, 'POST', '/macros/test', { text: '{{setvar::mood::sad}}{{getvar::mood}} {{char}} {{roll:1d2+10}}', chat_id: chatId });
  assert.match(t.json().text, /^sad Mira 1[12]$/);
  assert.equal((await as(james, 'GET', `/chats/${chatId}/variables`)).json().chat.mood, 'cheerful');

  // Change and remove variables by hand.
  assert.deepEqual((await as(james, 'PUT', `/chats/${chatId}/variables`, { name: 'mood', value: 'tired' })).json(), { mood: 'tired' });
  assert.deepEqual((await as(james, 'PUT', `/chats/${chatId}/variables`, { name: 'mood', value: null })).json(), {});
  assert.deepEqual((await as(james, 'PUT', '/variables', { name: 'visits', value: '5' })).json(), { visits: '5' });
  assert.equal((await as(stacey, 'GET', `/chats/${chatId}/variables`)).statusCode, 404);
  assert.deepEqual((await as(stacey, 'GET', '/variables')).json(), {});
});

test('adult lorebooks and generators stay hidden while locked and out of normal chats', async () => {
  const adultBook = (await as(james, 'POST', '/lorebooks', { name: 'Night', adult: true, entries: [{ title: 'N', keys: ['night'], content: 'Adult note.', position: 'before' }] }, UNLOCKED)).json().id;
  const adultGen = (await as(james, 'POST', '/generators', { name: 'Secret', adult: true, items: [{ text: 'zzsecret', weight: 1 }] }, UNLOCKED)).json().id;
  assert.equal((await as(james, 'POST', '/generators', { name: 'S2', adult: true }, LOCKED)).statusCode, 403);
  // Locked: gone everywhere.
  assert.equal((await as(james, 'GET', `/generators/${adultGen}`)).statusCode, 404);
  assert.ok(!(await as(james, 'GET', '/generators')).json().some((g: any) => g.id === adultGen));
  assert.equal((await as(james, 'POST', `/generators/${adultGen}/roll`, {})).statusCode, 404);
  assert.equal((await as(james, 'PUT', `/lorebooks/${adultBook}/global`, { on: true })).statusCode, 404);
  assert.equal((await as(james, 'POST', `/lorebooks/${adultBook}/export-link`, {})).statusCode, 404);
  assert.equal((await as(james, 'POST', '/lorebooks/test', { lorebook_ids: [adultBook], text: 'night' })).statusCode, 404);
  assert.equal((await as(james, 'PUT', `/chats/${chatId}/lorebooks`, { ids: [adultBook] })).statusCode, 404);
  // Unlocked, still not in a normal chat.
  assert.equal((await as(james, 'PUT', `/chats/${chatId}/lorebooks`, { ids: [adultBook] }, UNLOCKED)).statusCode, 400);
  assert.equal((await as(james, 'PUT', `/chats/${chatId}/generators`, { items: [{ generator_id: adultGen, each_turn: true }] }, UNLOCKED)).statusCode, 400);
  // Used in all chats: never in a normal one, and {{gen::Secret}} doesn't work there.
  await as(james, 'PUT', `/lorebooks/${adultBook}/global`, { on: true }, UNLOCKED);
  await as(james, 'POST', `/chats/${chatId}/messages`, { content: 'The night {{gen::Secret}} falls.', stream: false });
  assert.doesNotMatch(all(), /Adult note|zzsecret/);
  const t = await as(james, 'POST', '/macros/test', { text: '{{gen::Secret}}' });
  assert.equal(t.json().text, '{{gen::Secret}}');
  assert.equal((await as(james, 'POST', '/macros/test', { text: '{{gen::Secret}}' }, UNLOCKED)).json().text, 'zzsecret');
  // An export link is checked again when it's used: once the book is adult, a link made while
  // locked stops working.
  const link = (await as(james, 'POST', `/lorebooks/${bookId}/export-link`, {})).json().url;
  await as(james, 'PUT', `/lorebooks/${bookId}`, { name: 'Coast', adult: true }, UNLOCKED);
  assert.equal((await app.inject({ method: 'GET', url: link })).statusCode, 404);
  await as(james, 'PUT', `/lorebooks/${bookId}`, { name: 'Coast', adult: false }, UNLOCKED);
  // A shared generator can be copied, and the copy is yours.
  await as(james, 'PUT', `/generators/${genId}/sharing`, { shared: true });
  const copy = await as(stacey, 'POST', `/generators/${genId}/copy`);
  assert.equal(copy.statusCode, 201);
  assert.equal(copy.json().mine, true);
  assert.deepEqual(copy.json().items.map((i: any) => i.text), ['rain', 'fog']);
});
