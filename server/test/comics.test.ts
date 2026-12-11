import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import type { ImageService } from '../src/images.js';
import { parseScript } from '../src/comics.js';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
let media = '';
let lastScript: { model: string; system: string; material: string } | null = null;
const drawn: { prompt: string; shape: string; adult: boolean }[] = [];
const writerSystems: string[] = [];

const SCRIPT = JSON.stringify({
  title: 'The Misty Gate',
  panels: [
    { scene: 'Wide shot: Mira stands at a misty gate.', caption: 'Dawn, at the edge of the wood.', lines: [] },
    { scene: 'Close-up: Mira points at the gate, frowning.', caption: '', lines: [{ who: 'Mira', text: '"It\'s locked."' }] },
    { scene: 'Over the shoulder: the gate creaks open.', caption: '', lines: [{ who: 'Mira', text: 'Or not.' }, { who: 'james', text: 'After you.' }] },
    { scene: 'An extra panel nobody asked for.', caption: '', lines: [] },
  ],
});

const fakeModel: Completer = async function* ({ model, messages }) {
  const system = String(messages[0].content);
  const material = String(messages[1]?.content ?? '');
  if (system.includes('comic page')) {
    lastScript = { model, system, material };
    yield 'Here you go:\n```json\n' + SCRIPT + '\n```';
  } else if (system.includes('image generator')) {
    writerSystems.push(system);
    const panel = material.match(/## This panel[^\n]*\n([^\n]*)/)?.[1] ?? '';
    yield panel.includes('FAIL') ? 'FAIL this one' : `A panel: ${panel}`;
  } else {
    yield 'She nods toward the gate.';
  }
};
const fakeService = (models: any[]): ImageService => ({
  list: async () => models,
  make: async (_key, _model, prompt, shape, { adult }) => {
    drawn.push({ prompt, shape, adult });
    if (prompt.includes('FAIL')) throw new Error('The picture service said no');
    return { data: PNG, mime: 'image/png' };
  },
});

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

// Panels are drawn in the background: wait until the comic says it's finished.
async function finished(id: string, headers: Record<string, string> = LOCKED) {
  for (let i = 0; i < 200; i++) {
    const c = (await call('GET', `/comics/${id}`, headers)).json();
    if (c.status === 'done') return c;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('comic never finished');
}

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-comics-'));
  db = await openDb();
  app = buildApp({
    db,
    completer: fakeModel,
    setupKey: 'k',
    adultModel: 'adult/x',
    defaultModel: 'normal/y',
    mediaDir: media,
    imageServices: {
      openrouter: fakeService([{ id: 'google/gemini-2.5-flash-image', name: 'Gemini' }]),
      venice: fakeService([
        { id: 'venice-sd35', name: 'SD', isDefault: true },
        { id: 'lustify-sdxl', name: 'Lustify', uncensored: true },
      ]),
    },
  });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  await call('PUT', '/settings', LOCKED, { keys: { openrouter: 'sk-or-test-123456789', venice: 'venice-test-123456789' }, picture_refs: 'off' });
});
after(async () => {
  await app.close();
  await db.close();
  rmSync(media, { recursive: true, force: true });
});

test('parseScript pulls the JSON out and tidies it', () => {
  const s = parseScript('Sure!\n' + SCRIPT + '\nEnjoy.', 3)!;
  assert.equal(s.title, 'The Misty Gate');
  assert.equal(s.panels.length, 3);
  assert.equal(s.panels[1].lines[0].text, "It's locked.");
  assert.equal(parseScript('no json here', 3), null);
  assert.equal(parseScript('{"panels": []}', 3), null);
});

let chatId = '';
let comicId = '';

test('the script is written from the story, and nothing is drawn yet', async () => {
  const charId = (await call('POST', '/characters', LOCKED, { name: 'Mira', appearance: 'Tall, silver hair.', first_message: 'Hello.' })).json().id;
  chatId = (await call('POST', '/chats', LOCKED, { characterId: charId })).json().id;
  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: '*I point at the gate*' });

  const r = await call('POST', `/chats/${chatId}/comic-script`, LOCKED, { panels: 3 });
  assert.equal(r.statusCode, 200);
  const script = r.json();
  assert.equal(script.title, 'The Misty Gate');
  assert.equal(script.panels.length, 3);
  assert.equal(lastScript!.model, 'normal/y');
  assert.match(lastScript!.system, /Exactly 3 panels/);
  assert.match(lastScript!.system, /non-explicit/);
  assert.match(lastScript!.material, /### Mira\nAppearance: Tall, silver hair\./);
  assert.match(lastScript!.material, /james: \*I point at the gate\*/);
  assert.equal(drawn.length, 0);

  const bad = await call('POST', `/chats/${chatId}/comic-script`, LOCKED, { panels: 9 });
  assert.equal(bad.statusCode, 400);
});

test('drawing: one picture per panel, in the background, kept apart from chat pictures', async () => {
  const script = (await call('POST', `/chats/${chatId}/comic-script`, LOCKED, { panels: 3 })).json();
  const r = await call('POST', `/chats/${chatId}/comics`, LOCKED, { ...script, style: 'Manga, black and white', shape: 'landscape' });
  assert.equal(r.statusCode, 201);
  comicId = r.json().id;
  assert.equal(r.json().status, 'working');

  const c = await finished(comicId);
  assert.deepEqual(c.panels.map((p: any) => p.status), ['done', 'done', 'done']);
  assert.ok(c.panels.every((p: any) => p.picture_id));
  assert.equal(drawn.length, 3);
  assert.equal(drawn[0].shape, 'landscape');
  assert.match(drawn[1].prompt, /Close-up: Mira points/);
  // The panel writer is told the style and never to draw the words.
  assert.match(writerSystems.at(-1)!, /Manga, black and white/);

  const detail = (await call('GET', `/chats/${chatId}`)).json();
  assert.equal(detail.pictures.length, 0);
  assert.equal(detail.comics.length, 1);
  assert.equal(detail.comics[0].title, 'The Misty Gate');
  const file = await call('GET', `/pictures/${c.panels[0].picture_id}/file`);
  assert.equal(file.statusCode, 200);
});

test('changing the words costs nothing; drawing one panel again replaces its picture', async () => {
  const before = (await call('GET', `/comics/${comicId}`)).json();
  const r = await call('PUT', `/comics/${comicId}`, LOCKED, {
    title: 'Through the Gate',
    panel: { index: 0, caption: 'Morning.', lines: [{ who: 'Mira', text: 'Ready?' }] },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().title, 'Through the Gate');
  assert.equal(r.json().panels[0].caption, 'Morning.');
  assert.equal(r.json().panels[0].picture_id, before.panels[0].picture_id);
  const count = drawn.length;

  const again = await call('POST', `/comics/${comicId}/panels/1/redraw`, LOCKED, { scene: 'Close-up: Mira laughs.' });
  assert.equal(again.statusCode, 202);
  const c = await finished(comicId);
  assert.equal(drawn.length, count + 1);
  assert.match(drawn.at(-1)!.prompt, /Mira laughs/);
  assert.notEqual(c.panels[1].picture_id, before.panels[1].picture_id);
  assert.equal(c.panels[0].picture_id, before.panels[0].picture_id);
  assert.equal((await call('GET', `/pictures/${before.panels[1].picture_id}/file`)).statusCode, 404);

  assert.equal((await call('POST', `/comics/${comicId}/panels/7/redraw`)).statusCode, 404);
});

test('a panel that fails says why; the others are still drawn', async () => {
  const r = await call('POST', `/chats/${chatId}/comics`, LOCKED, {
    title: 'Oops',
    panels: [
      { scene: 'Mira waves.', caption: '', lines: [] },
      { scene: 'FAIL here.', caption: '', lines: [] },
    ],
  });
  const c = await finished(r.json().id);
  assert.deepEqual(c.panels.map((p: any) => p.status), ['done', 'failed']);
  assert.match(c.panels[1].error, /said no/);
});

test('adult comics stay hidden while locked', async () => {
  const vex = (await call('POST', '/characters', UNLOCKED, { name: 'Vex', appearance: 'Red eyes.', adult: true })).json().id;
  const adultChat = (await call('POST', '/chats', UNLOCKED, { characterId: vex })).json().id;
  await call('POST', `/chats/${adultChat}/messages`, UNLOCKED, { content: 'Hello.' });

  assert.equal((await call('POST', `/chats/${adultChat}/comic-script`, LOCKED, { panels: 2 })).statusCode, 404);
  const script = await call('POST', `/chats/${adultChat}/comic-script`, UNLOCKED, { panels: 2 });
  assert.equal(script.statusCode, 200);
  assert.equal(lastScript!.model, 'adult/x');
  const made = await call('POST', `/chats/${adultChat}/comics`, UNLOCKED, script.json());
  assert.equal(made.statusCode, 201);
  const c = await finished(made.json().id, UNLOCKED);
  assert.ok(drawn.at(-1)!.adult);

  assert.equal((await call('GET', `/comics/${c.id}`, LOCKED)).statusCode, 404);
  assert.equal((await call('PUT', `/comics/${c.id}`, LOCKED, { title: 'x' })).statusCode, 404);
  assert.equal((await call('DELETE', `/comics/${c.id}`, LOCKED)).statusCode, 404);
  assert.equal((await call('POST', `/comics/${c.id}/panels/0/redraw`, LOCKED)).statusCode, 404);
  assert.equal((await call('GET', `/pictures/${c.panels[0].picture_id}/file`, LOCKED)).statusCode, 404);
  assert.equal((await call('GET', `/comics/${c.id}`, UNLOCKED)).statusCode, 200);
});

test('deleting a comic, and deleting a chat, removes the panel pictures', async () => {
  const files = () => readdirSync(join(media, 'pictures')).length;
  const c = (await call('GET', `/comics/${comicId}`)).json();
  const before = files();
  assert.equal((await call('DELETE', `/comics/${comicId}`)).statusCode, 204);
  assert.equal(files(), before - c.panels.length);
  assert.equal((await call('GET', `/comics/${comicId}`)).statusCode, 404);

  const left = (await call('GET', `/chats/${chatId}`)).json().comics;
  assert.equal(left.length, 1);
  const leftFiles = files();
  assert.equal((await call('DELETE', `/chats/${chatId}`)).statusCode, 204);
  assert.equal(files(), leftFiles - left[0].panels.filter((p: any) => p.picture_id).length);
  assert.equal((await call('GET', `/comics/${left[0].id}`)).statusCode, 404);
});
