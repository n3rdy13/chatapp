import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import type { ImageService } from '../src/images.js';

// Everything in the library is private to whoever made it until they share it. Shared things
// can be used but not changed (make a copy instead). Settings are each person's own; the
// API keys are shared and only the first account changes them.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let db: Db;
let app: ReturnType<typeof buildApp>;
let media = '';
let james = '';
let stacey = '';
const seen: { role: string; content: string }[][] = [];
const fakeModel: Completer = async function* ({ messages }) {
  seen.push(messages as any);
  yield 'Hello there.';
};
const pics: ImageService = { list: async () => [{ id: 'm', name: 'M' }], make: async () => ({ data: PNG, mime: 'image/png' }) };

const as = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-privacy-'));
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', mediaDir: media, imageServices: { openrouter: pics, venice: pics } });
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

let lore = '';
let rules = '';
let gus = '';
let heist = '';

test('your lorebooks, rulebooks, characters and scenarios are yours alone', async () => {
  lore = (await as(james, 'POST', '/lorebooks', { name: 'The city', entries: [{ title: 'Docks', keys: ['docks'], content: 'Foggy.' }] })).json().id;
  rules = (await as(james, 'POST', '/rulebooks', { name: 'Dice', rules: 'Roll high.' })).json().id;
  gus = (await as(james, 'POST', '/characters', { name: 'Gus', description: 'A safecracker.', lorebook_ids: [lore] })).json().id;
  heist = (await as(james, 'POST', '/scenarios', { name: 'Heist', premise: 'Rob the vault.', character_ids: [gus], rulebook_id: rules })).json().id;
  // A character of hers, so she has something.
  await as(stacey, 'POST', '/characters', { name: 'Ivy' });

  for (const kind of ['characters', 'scenarios', 'lorebooks', 'rulebooks']) {
    const hers = (await as(stacey, 'GET', `/${kind}`)).json();
    assert.ok(hers.every((x: any) => x.mine), `${kind}: she only sees her own`);
  }
  assert.deepEqual((await as(james, 'GET', '/characters')).json().map((c: any) => c.name), ['Gus']);
  for (const [m, u, body] of [
    ['GET', `/characters/${gus}`],
    ['GET', `/scenarios/${heist}`],
    ['GET', `/lorebooks/${lore}`],
    ['GET', `/rulebooks/${rules}`],
    ['PUT', `/rulebooks/${rules}`, { name: 'Mine now', rules: '' }],
    ['DELETE', `/lorebooks/${lore}`],
    ['POST', '/chats', { characterId: gus }],
    ['POST', '/chats', { scenarioId: heist }],
    ['POST', '/stories', { title: 'Hers', characterIds: [gus] }],
    ['GET', `/characters/${gus}/refs`],
    ['POST', `/characters/${gus}/copy`],
    ['POST', `/scenarios/${heist}/copy`],
    ['PUT', `/characters/${gus}/sharing`, { shared: true }],
  ] as const) {
    assert.equal((await as(stacey, m, u, body)).statusCode, 404, `${m} ${u}`);
  }
  // She can't link his things to hers either.
  assert.equal((await as(stacey, 'POST', '/scenarios', { name: 'Mine', character_ids: [gus] })).statusCode, 400);
});

test("a character's portrait is private too, except in a chat you're both in", async () => {
  const portrait = (await as(james, 'POST', `/characters/${gus}/portrait/upload`, { fileBase64: PNG.toString('base64') })).json().portrait_id;
  assert.ok(portrait);
  assert.equal((await as(james, 'GET', `/pictures/${portrait}/file`)).statusCode, 200);
  assert.equal((await as(stacey, 'GET', `/pictures/${portrait}/file`)).statusCode, 404);
  // He plays with Gus together with her: she sees Gus's portrait in that chat.
  const chat = (await as(james, 'POST', '/chats', { characterId: gus, together: true })).json().id;
  assert.equal((await as(stacey, 'GET', `/chats/${chat}`)).statusCode, 200);
  assert.equal((await as(stacey, 'GET', `/pictures/${portrait}/file`)).statusCode, 200);
  // But she can't change or remove it.
  assert.equal((await as(stacey, 'DELETE', `/pictures/${portrait}`)).statusCode, 404);
  assert.equal((await as(stacey, 'DELETE', `/characters/${gus}/portrait`)).statusCode, 404);
  assert.equal((await as(james, 'DELETE', `/chats/${chat}`)).statusCode, 204);
});

test('sharing a scenario shares what it needs; shared things can be used, not changed', async () => {
  const r = await as(james, 'PUT', `/scenarios/${heist}/sharing`, { shared: true });
  assert.equal(r.statusCode, 200);
  // Its character, its rulebook, and the character's lorebook came along.
  const names = async (kind: string) => (await as(stacey, 'GET', `/${kind}`)).json().filter((x: any) => !x.mine).map((x: any) => x.name);
  assert.deepEqual(await names('scenarios'), ['Heist']);
  assert.deepEqual(await names('characters'), ['Gus']);
  assert.deepEqual(await names('rulebooks'), ['Dice']);
  assert.deepEqual(await names('lorebooks'), ['The city']);
  const seenByHer = (await as(stacey, 'GET', `/characters/${gus}`)).json();
  assert.equal(seenByHer.mine, false);
  assert.equal(seenByHer.owner_name, 'james');
  assert.deepEqual(seenByHer.lorebook_ids, [lore]);

  // She can play it.
  assert.equal((await as(stacey, 'POST', '/chats', { scenarioId: heist })).statusCode, 201);
  assert.equal((await as(stacey, 'POST', '/chats', { characterId: gus })).statusCode, 201);
  // But not change it, delete it, or stop it being shared.
  for (const [m, u, body] of [
    ['PUT', `/characters/${gus}`, { name: 'Gus 2' }],
    ['DELETE', `/characters/${gus}`],
    ['PUT', `/scenarios/${heist}`, { name: 'Mine', character_ids: [] }],
    ['DELETE', `/scenarios/${heist}`],
    ['PUT', `/lorebooks/${lore}`, { name: 'x' }],
    ['POST', `/lorebooks/${lore}/entries`, { title: 'x', keys: ['x'], content: 'x' }],
    ['DELETE', `/rulebooks/${rules}`],
    ['PUT', `/scenarios/${heist}/sharing`, { shared: false }],
    ['POST', `/characters/${gus}/portrait/upload`, { fileBase64: PNG.toString('base64') }],
    ['POST', `/characters/${gus}/refs`, { fileBase64: PNG.toString('base64') }],
  ] as const) {
    const res = await as(stacey, m, u, body);
    assert.equal(res.statusCode, 403, `${m} ${u}`);
    assert.match(res.json().error, /shared with you/);
  }
  // She can use his shared things in her own scenario.
  assert.equal((await as(stacey, 'POST', '/scenarios', { name: 'Ivy meets Gus', character_ids: [gus], lorebook_ids: [lore] })).statusCode, 201);
});

test('a copy is your own to change', async () => {
  const copy = await as(stacey, 'POST', `/characters/${gus}/copy`);
  assert.equal(copy.statusCode, 201);
  const c = copy.json();
  assert.equal(c.name, 'Gus (copy)');
  assert.equal(c.mine, true);
  assert.equal(c.description, 'A safecracker.');
  assert.ok(c.portrait_id && c.portrait_id !== (await as(james, 'GET', `/characters/${gus}`)).json().portrait_id, 'the portrait came along as its own picture');
  assert.equal((await as(stacey, 'GET', `/pictures/${c.portrait_id}/file`)).statusCode, 200);
  assert.equal((await as(stacey, 'PUT', `/characters/${c.id}`, { name: 'Gus the Younger' })).statusCode, 200);
  assert.equal((await as(james, 'GET', `/characters/${c.id}`)).statusCode, 404, 'her copy is private to her');

  const book = (await as(stacey, 'POST', `/lorebooks/${lore}/copy`)).json();
  assert.equal(book.mine, true);
  assert.deepEqual(book.entries.map((e: any) => e.title), ['Docks']);
  const scen = (await as(stacey, 'POST', `/scenarios/${heist}/copy`)).json();
  assert.equal(scen.name, 'Heist (copy)');
  assert.deepEqual(scen.character_ids, [gus]);
  assert.equal((await as(stacey, 'PUT', `/scenarios/${scen.id}`, { name: 'Her heist', character_ids: [gus] })).statusCode, 200);
});

test('stopping sharing hides it again; her chats with it keep working', async () => {
  const chats = (await as(stacey, 'GET', '/chats')).json();
  assert.equal((await as(james, 'PUT', `/characters/${gus}/sharing`, { shared: false })).statusCode, 200);
  assert.equal((await as(stacey, 'GET', '/characters')).json().some((c: any) => c.id === gus), false);
  const gusChat = chats.find((c: any) => c.character_id === gus);
  assert.equal((await as(stacey, 'POST', `/chats/${gusChat.id}/messages`, { content: 'Hi', stream: false })).statusCode, 201);
  assert.match(seen.at(-1)![0].content, /safecracker/);
});

test('the assistant only knows your things and things shared with you', async () => {
  const t = (await as(stacey, 'POST', '/assistant/threads', { adult: false })).json();
  await as(stacey, 'POST', `/assistant/threads/${t.id}/messages`, { content: 'What do I have?', stream: false });
  const system = seen.at(-1)![0].content;
  assert.match(system, /Ivy/);
  assert.match(system, /Heist.*shared by james: read-only/);
  assert.match(system, /character "Gus the Younger"/);
  assert.doesNotMatch(system, /character "Gus"/, 'his unshared character is left out');
});

test('settings are each your own; the keys are shared and only the first account changes them', async () => {
  assert.equal((await as(stacey, 'PUT', '/settings', { options: { picture_style: 'watercolour' } })).statusCode, 200);
  assert.equal((await as(stacey, 'GET', '/settings')).json().options.picture_style, 'watercolour');
  assert.notEqual((await as(james, 'GET', '/settings')).json().options.picture_style, 'watercolour');

  const hers = (await as(stacey, 'GET', '/settings')).json();
  assert.equal(hers.keys.openrouter.set, true, 'she uses his key');
  assert.equal(hers.keys.openrouter.hint, undefined, "but doesn't see any of it");
  assert.equal(hers.keys_editable, false);
  assert.equal(hers.keys_owner, 'james');
  const r = await as(stacey, 'PUT', '/settings', { keys: { openrouter: 'sk-or-hers-123456789' } });
  assert.equal(r.statusCode, 403);
  const his = (await as(james, 'GET', '/settings')).json();
  assert.equal(his.keys_editable, true);
  assert.ok(his.keys.openrouter.hint);
});
