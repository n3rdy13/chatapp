import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import type { ImageService } from '../src/images.js';
import type { VideoModel, VideoService } from '../src/videoServices.js';
import { tryKeys, withStatus } from '../src/keys.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(200, 7)]);
const MAIN = 'venice-main-123456789';
const BACKUP = 'venice-backup-123456789';

test('tryKeys moves to the next key only when a key is refused', async () => {
  const keys = [
    { name: 'venice', value: 'a' },
    { name: 'venice_backup', value: 'b' },
  ];
  const used: string[] = [];
  const out = await tryKeys(keys, async (k, name) => {
    used.push(k);
    if (k === 'a') throw withStatus(new Error('out of credit'), 402);
    return name;
  });
  assert.equal(out, 'venice_backup');
  assert.deepEqual(used, ['a', 'b']);
  // Other problems (a refused prompt, a broken service) are not a key problem: no second try.
  used.length = 0;
  await assert.rejects(
    tryKeys(keys, async (k) => {
      used.push(k);
      throw withStatus(new Error('content policy'), 400);
    }),
    /content policy/,
  );
  assert.deepEqual(used, ['a']);
  // Both keys refused: the last error is reported.
  await assert.rejects(tryKeys(keys, async (k) => Promise.reject(withStatus(new Error(`no ${k}`), 401))), /no b/);
});

// ---------- in the app ----------

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
let media = '';
let broke = new Set<string>(); // keys the fake Venice treats as out of credit
const checkedWith: string[] = [];

const refuse = (k: string) => {
  if (broke.has(k)) throw withStatus(new Error("Venice says there isn't enough credit on the account."), 402);
};
const pictures: ImageService = {
  list: async (k) => (refuse(k), [{ id: 'sd', name: 'SD' }]),
  make: async (k) => (refuse(k), { data: PNG, mime: 'image/png' }),
};
const model: VideoModel = { id: 'kling-text-to-video', name: 'Kling', kind: 'text', durations: [5], aspectRatios: [], resolutions: [], audio: false };
const videos: VideoService = {
  list: async (k) => (refuse(k), [model]),
  quote: async (k) => (refuse(k), { usd: 0.35, estimated: false }),
  start: async (k) => (refuse(k), `job-${k}`),
  check: async (k, _m, jobId) => {
    checkedWith.push(k);
    if (jobId !== `job-${k}`) throw withStatus(new Error('unknown job'), 404);
    return { state: 'done', data: MP4, mime: 'video/mp4' };
  },
};
const fakeModel: Completer = async function* () {
  yield 'She nods.';
};
const call = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-keys-'));
  db = await openDb();
  app = buildApp({
    db,
    completer: fakeModel,
    setupKey: 'k',
    defaultModel: 'normal/y',
    mediaDir: media,
    videoPollMs: 5,
    imageServices: { openrouter: { list: async () => [], make: pictures.make }, venice: pictures },
    videoServices: { openrouter: { ...videos, list: async () => [] }, venice: videos },
  });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
  rmSync(media, { recursive: true, force: true });
});

test('the Venice backup key is saved, shown as a hint, and used when the main key runs out', async () => {
  let s = (await call('PUT', '/settings', { keys: { venice: MAIN, venice_backup: BACKUP } })).json();
  assert.equal(s.keys.venice_backup.set, true);
  assert.equal(s.keys.venice_backup.hint, 'venice…6789');
  assert.ok(!JSON.stringify(s).includes(BACKUP), 'the key is never sent back in full');

  const char = (await call('POST', '/characters', { name: 'Mira', first_message: 'Hello.' })).json().id;
  const chatId = (await call('POST', '/chats', { characterId: char })).json().id;

  // The main key works: it's the one used.
  let v = (await call('POST', `/chats/${chatId}/videos`, { prompt: 'A misty gate' })).json();
  await waitDone(v.id);
  assert.equal(checkedWith.at(-1), MAIN);

  // The main key is out of credit: pictures and videos carry on with the backup.
  broke = new Set([MAIN]);
  const pic = await call('POST', `/chats/${chatId}/pictures`, { prompt: 'A misty gate' });
  assert.equal(pic.statusCode, 201, pic.body);
  assert.equal((await call('POST', `/chats/${chatId}/video-quote`, {})).json().usd, 0.35);
  v = (await call('POST', `/chats/${chatId}/videos`, { prompt: 'A misty gate' })).json();
  assert.equal((await waitDone(v.id)).status, 'done');
  assert.equal(checkedWith.at(-1), BACKUP, 'the job is checked with the key that started it');

  // Both out of credit: a clear message.
  broke = new Set([MAIN, BACKUP]);
  const r = await call('POST', `/chats/${chatId}/pictures`, { prompt: 'A misty gate' });
  assert.equal(r.statusCode, 502);
  assert.match(r.json().error, /enough credit/);

  // Removing the backup key.
  broke = new Set();
  s = (await call('PUT', '/settings', { keys: { venice_backup: null } })).json();
  assert.equal(s.keys.venice_backup.set, false);
});

async function waitDone(id: string) {
  for (let i = 0; i < 100; i++) {
    const v = (await call('GET', `/videos/${id}`)).json();
    if (v.status !== 'working') return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('video never finished');
}
