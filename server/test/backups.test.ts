import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { BACKUP_TABLES, createBackup, listBackups } from '../src/backups.js';

let db: Db;
let app: ReturnType<typeof buildApp>;
let root = '';
let media = '';
let backups = '';
let james = '';
let stacey = '';

const fakeModel: Completer = async function* () {
  yield 'She nods.';
};
const as = (token: string, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'story-backups-'));
  media = join(root, 'media');
  backups = join(root, 'backups');
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', mediaDir: media, backupDir: backups, backupSchedule: false });
  await app.ready();
  for (const [name, pw] of [['james', 'password123'], ['stacey', 'password456']]) {
    await app.inject({ method: 'POST', url: '/auth/setup', payload: { name, password: pw, setupKey: 'k' } });
  }
  james = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  stacey = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'stacey', password: 'password456' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
  rmSync(root, { recursive: true, force: true });
});

async function finished() {
  for (let i = 0; i < 200; i++) {
    const r = (await as(james, 'GET', '/backups')).json();
    if (!r.running) return r;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('backup never finished');
}

test('every table is backed up except sign-ins', () => {
  assert.ok(BACKUP_TABLES.includes('chats') && BACKUP_TABLES.includes('videos') && BACKUP_TABLES.includes('settings'));
  assert.ok(!BACKUP_TABLES.includes('sessions'));
  assert.equal(BACKUP_TABLES[0], 'users');
});

test('backups: only the first account manages them; make, download, restore', async () => {
  // Some things to back up.
  const char = (await as(james, 'POST', '/characters', { name: 'Mira', first_message: 'Hello.' })).json().id;
  const chat = (await as(james, 'POST', '/chats', { characterId: char })).json().id;
  await as(james, 'POST', `/chats/${chat}/messages`, { content: 'Hi Mira' });
  await as(james, 'PUT', '/settings', { keys: { venice: 'venice-test-123456789' } });
  mkdirSync(join(media, 'pictures'), { recursive: true });
  writeFileSync(join(media, 'pictures', 'p1.png'), 'picture');
  writeFileSync(join(media, 'tts', 'cached'), 'audio');

  // Stacey can't see or make backups (they hold everyone's chats).
  assert.deepEqual((await as(stacey, 'GET', '/backups')).json(), { owner: false, ownerName: 'james' });
  assert.equal((await as(stacey, 'POST', '/backups')).statusCode, 403);

  assert.equal((await as(james, 'POST', '/backups')).statusCode, 202);
  const list = (await finished()).backups;
  assert.equal(list.length, 1);
  const b = list[0];
  assert.match(b.name, /^story-\d{8}-\d{6}-manual\.tgz$/);
  assert.equal(b.media, true);
  const files = execFileSync('tar', ['-tzf', join(backups, b.name)], { encoding: 'utf8' });
  assert.match(files, /database\.json/);
  assert.match(files, /media\/pictures\/p1\.png/);
  assert.doesNotMatch(files, /tts\/cached/, 'the voice cache is left out');

  // Download through a short-lived link (no sign-in header needed, the link is the key).
  assert.equal((await as(stacey, 'POST', `/backups/${b.name}/link`)).statusCode, 403);
  const { url } = (await as(james, 'POST', `/backups/${b.name}/link`)).json();
  const dl = await app.inject({ method: 'GET', url });
  assert.equal(dl.statusCode, 200);
  assert.equal(dl.rawPayload.length, b.size);
  assert.match(String(dl.headers['content-disposition']), /attachment/);
  assert.equal((await app.inject({ method: 'GET', url: '/backups/download/nope' })).statusCode, 404);
  assert.equal((await as(james, 'POST', '/backups/..%2Fetc%2Fpasswd/link')).statusCode, 404);

  // Things change after the backup...
  await as(james, 'PUT', `/characters/${char}`, { name: 'Mira the Bold', first_message: 'Hello.' });
  await as(james, 'DELETE', `/chats/${chat}`);
  rmSync(join(media, 'pictures', 'p1.png'));
  writeFileSync(join(media, 'pictures', 'new.png'), 'newer picture');

  // ...and the restore puts them back. It asks for the password.
  assert.equal((await as(james, 'POST', `/backups/${b.name}/restore`, { password: 'wrong' })).statusCode, 403);
  assert.equal((await as(stacey, 'POST', `/backups/${b.name}/restore`, { password: 'password456' })).statusCode, 403);
  const r = await as(james, 'POST', `/backups/${b.name}/restore`, { password: 'password123' });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json().safety, /before-restore/);

  assert.equal((await as(james, 'GET', '/characters')).json()[0].name, 'Mira');
  const chats = (await as(james, 'GET', '/chats')).json();
  assert.equal(chats.length, 1);
  const detail = (await as(james, 'GET', `/chats/${chats[0].id}`)).json();
  assert.ok(detail.messages.some((m: any) => m.content === 'Hi Mira'));
  assert.equal((await as(james, 'GET', '/settings')).json().keys.venice.set, true);
  assert.equal(readFileSync(join(media, 'pictures', 'p1.png'), 'utf8'), 'picture');
  assert.ok(!existsSync(join(media, 'pictures', 'new.png')));
  assert.ok(existsSync(join(media + '.old', 'pictures', 'new.png')), 'the pictures from before are kept aside');
  assert.ok(existsSync(join(media, 'tts')));
  assert.equal((await as(stacey, 'GET', '/me')).statusCode, 200, 'nobody is signed out');

  // The copy made before restoring can undo it.
  const all = (await as(james, 'GET', '/backups')).json().backups;
  assert.deepEqual(all.map((x: any) => x.kind).sort(), ['before-restore', 'manual']);

  // Deleting a backup.
  assert.equal((await as(james, 'DELETE', `/backups/${b.name}`)).statusCode, 204);
  assert.equal((await as(james, 'GET', '/backups')).json().backups.length, 1);
});

test('only the newest few backups are kept', async () => {
  const dir = join(root, 'keep');
  for (let i = 0; i < 7; i++) {
    await createBackup(db, { backupDir: dir, kind: 'nightly', now: new Date(2026, 0, 1 + i, 3, 0, 0) });
  }
  const left = listBackups(dir);
  assert.equal(left.length, 5);
  assert.equal(left[0].name, 'story-20260107-030000-nightly-nomedia.tgz');
  assert.equal(left[4].name, 'story-20260103-030000-nightly-nomedia.tgz');
});
