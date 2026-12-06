import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import type { ImageService } from '../src/images.js';
import type { VideoModel, VideoService } from '../src/videoServices.js';
import { preview, type PushSender } from '../src/push.js';

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(200, 7)]);

let db: Db;
let app: ReturnType<typeof buildApp>;
let base = '';
let media = '';
let james = '';
let stacey = '';
const sent: { to: string; msg: any; subject: string }[] = [];
const gone = new Set<string>(); // endpoints the push service says no longer exist

const sender: PushSender = async (target, payload, vapid) => {
  if (gone.has(target.endpoint)) throw Object.assign(new Error('Gone'), { statusCode: 410 });
  sent.push({ to: target.endpoint, msg: JSON.parse(payload), subject: vapid.subject });
};
const fakeModel: Completer = async function* () {
  yield 'Bram pours two mugs of ale.';
};
const model: VideoModel = { id: 'kling-text-to-video', name: 'Kling', kind: 'text', durations: [5], aspectRatios: [], resolutions: [], audio: false };
const videos: VideoService = {
  list: async () => [model],
  quote: async () => ({ usd: 0.35, estimated: false }),
  start: async () => 'job1',
  check: async () => ({ state: 'done', data: MP4, mime: 'video/mp4' }),
};
const noImages: ImageService = { list: async () => [], make: async () => ({ data: Buffer.alloc(0), mime: 'image/png' }) };

const as = (token: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });
const sub = (who: string) => ({ endpoint: `https://push.example/${who}`, keys: { p256dh: 'p256-key', auth: 'auth-key' } });
const to = (who: string) => sent.filter((s) => s.to === `https://push.example/${who}`);
const settle = () => new Promise((r) => setTimeout(r, 50));

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-push-'));
  db = await openDb();
  app = buildApp({
    db,
    completer: fakeModel,
    setupKey: 'k',
    defaultModel: 'normal/y',
    mediaDir: media,
    videoPollMs: 5,
    pushSender: sender,
    imageServices: { openrouter: noImages, venice: noImages },
    videoServices: { openrouter: { ...videos, list: async () => [] }, venice: videos },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  for (const [name, pw] of [['james', 'password123'], ['stacey', 'password456']]) {
    await app.inject({ method: 'POST', url: '/auth/setup', payload: { name, password: pw, setupKey: 'k' } });
  }
  james = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  stacey = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'stacey', password: 'password456' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
  rmSync(media, { recursive: true, force: true });
});

// Has the chat open, like the app does while you look at it.
async function lookAt(token: string, chatId: string) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/chats/${chatId}/live`, { headers: { authorization: `Bearer ${token}`, 'x-client-id': 'phone' }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  await res.body!.getReader().read(); // the first event: who's here
  return () => ctrl.abort();
}

test('preview shortens long text to one line', () => {
  assert.equal(preview('  Hello\n\nthere  '), 'Hello there');
  assert.equal(preview('x'.repeat(200)).length, 140);
});

test('turning notifications on, checking, and changing them', async () => {
  assert.match((await as(james, 'GET', '/push/key')).json().publicKey, /^[A-Za-z0-9_-]{80,}$/);
  assert.deepEqual((await as(james, 'POST', '/push/status', { endpoint: sub('james').endpoint })).json(), { on: false });
  const r = await as(james, 'PUT', '/push/subscription', { subscription: sub('james') }, { host: 'stories.example.com' });
  assert.deepEqual(r.json(), { on: true, together: true, videos: true, stories: true });
  await as(stacey, 'PUT', '/push/subscription', { subscription: sub('stacey') });
  assert.deepEqual((await as(james, 'POST', '/push/status', { endpoint: sub('james').endpoint })).json(), { on: true, together: true, videos: true, stories: true });
  // Someone else's phone isn't yours to see.
  assert.deepEqual((await as(stacey, 'POST', '/push/status', { endpoint: sub('james').endpoint })).json(), { on: false });

  assert.equal((await as(james, 'POST', '/push/test', { endpoint: sub('james').endpoint })).statusCode, 200);
  assert.equal(to('james').at(-1)!.msg.body, 'Notifications are working.');
  assert.equal(to('james').at(-1)!.subject, 'https://stories.example.com', 'signed as the app\'s own address');
  assert.equal((await as(stacey, 'POST', '/push/test', { endpoint: sub('james').endpoint })).statusCode, 404);
});

test('together chats: the other person hears about messages and replies, unless they are looking', async () => {
  const char = (await as(james, 'POST', '/characters', { name: 'Bram', first_message: 'Welcome.' })).json().id;
  const solo = (await as(james, 'POST', '/chats', { characterId: char })).json().id;
  const chat = (await as(james, 'POST', '/chats', { characterId: char, together: true })).json().id;
  sent.length = 0;

  // A private chat never notifies anyone.
  await as(james, 'POST', `/chats/${solo}/messages`, { content: 'Hello', stream: false });
  await settle();
  assert.equal(sent.length, 0);

  // James has the chat open; Stacey doesn't.
  const stop = await lookAt(james, chat);
  await as(james, 'POST', `/chats/${chat}/messages`, { content: 'A room for two, please.', stream: false });
  await settle();
  const forStacey = to('stacey').map((s) => s.msg);
  assert.deepEqual(forStacey[0], { title: 'james · Chat with Bram', body: 'A room for two, please.', url: `#/chats/${chat}`, tag: `chat-${chat}` });
  assert.equal(forStacey[1].body, 'Bram pours two mugs of ale.', 'and the reply when it is ready');
  assert.equal(forStacey[1].tag, forStacey[0].tag, 'the reply replaces the first notification');
  assert.equal(to('james').length, 0, 'James is looking at the chat: nothing for him');

  // Now Stacey is looking too: nobody is told.
  sent.length = 0;
  const stop2 = await lookAt(stacey, chat);
  await as(james, 'POST', `/chats/${chat}/messages`, { content: 'Thanks!', stream: false });
  await settle();
  assert.equal(sent.length, 0);
  stop2();

  // James leaves the app while waiting: he hears about the reply.
  stop();
  await settle();
  sent.length = 0;
  await as(stacey, 'POST', `/chats/${chat}/messages`, { content: '*I take the key*', stream: false });
  await settle();
  assert.deepEqual(to('james').map((s) => s.msg.title), ['stacey · Chat with Bram', 'Chat with Bram']);
  assert.ok(to('stacey').length === 1, 'Stacey hears about the reply to her own message, since she is not looking');

  // Turning off together notifications for a phone.
  sent.length = 0;
  await as(stacey, 'PUT', '/push/subscription', { subscription: sub('stacey'), together: false, videos: true });
  await as(james, 'POST', `/chats/${chat}/messages`, { content: 'Goodnight', stream: false, reply: false });
  await settle();
  assert.equal(to('stacey').length, 0);

  // A phone that was removed is forgotten.
  await as(stacey, 'PUT', '/push/subscription', { subscription: sub('stacey') });
  gone.add(sub('stacey').endpoint);
  await as(james, 'POST', `/chats/${chat}/messages`, { content: 'Hello?', stream: false, reply: false });
  await settle();
  assert.deepEqual((await as(stacey, 'POST', '/push/status', { endpoint: sub('stacey').endpoint })).json(), { on: false });
});

test('a finished video notifies the person who asked for it', async () => {
  await as(james, 'PUT', '/settings', { keys: { venice: 'venice-test-123456789' } });
  const char = (await as(james, 'POST', '/characters', { name: 'Mira', first_message: 'Hi.' })).json().id;
  const chat = (await as(james, 'POST', '/chats', { characterId: char })).json().id;
  sent.length = 0;
  const v = (await as(james, 'POST', `/chats/${chat}/videos`, { prompt: 'A misty gate' })).json();
  for (let i = 0; i < 100 && !to('james').length; i++) await settle();
  assert.deepEqual(to('james')[0].msg, { title: 'Your video is ready', body: 'Chat with Mira', url: `#/chats/${chat}`, tag: `video-${v.id}` });

  // Turning notifications off for this phone.
  assert.equal((await as(james, 'DELETE', '/push/subscription', { endpoint: sub('james').endpoint })).statusCode, 204);
  assert.deepEqual((await as(james, 'POST', '/push/status', { endpoint: sub('james').endpoint })).json(), { on: false });
});
