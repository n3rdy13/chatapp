import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import type { ImageService } from '../src/images.js';
import {
  autoPickVideo,
  openRouterPrice,
  pickDuration,
  pickRatio,
  pickResolution,
  type VideoInput,
  type VideoModel,
  type VideoService,
} from '../src/videoServices.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(200, 7)]);

test('choosing what a model supports', () => {
  assert.equal(pickRatio('portrait', ['16:9', '9:16', '1:1']), '9:16');
  assert.equal(pickRatio('landscape', ['16:9', '9:16', 'adaptive']), '16:9');
  assert.equal(pickRatio('square', []), undefined);
  assert.equal(pickResolution(['4k', '1080p', '720p', '480p']), '720p');
  assert.equal(pickResolution(['480P', '768P', '1080P']), '768P');
  assert.equal(pickResolution(['360p', '480p']), '480p');
  assert.equal(pickDuration(5, [4, 6, 8]), 4);
  assert.equal(pickDuration(5, [2, 5, 10]), 5);
  assert.equal(pickDuration(7, []), 7);

  assert.equal(openRouterPrice({ duration_seconds_480p: '0.05', duration_seconds_720p: '0.1' }, '720p', true, 5), 0.5);
  assert.equal(
    openRouterPrice({ duration_seconds_with_audio: '0.08', duration_seconds_without_audio: '0.05', duration_seconds_with_audio_720p: '0.05', duration_seconds_without_audio_720p: '0.03' }, '720p', false, 4),
    0.12,
  );
  assert.equal(openRouterPrice({ cents_per_image_input: '1', cents_per_video_output_second_720p: '3' }, '720p', true, 5), 0.15);
  assert.equal(openRouterPrice({ video_tokens: '0.000007' }, '720p', true, 5), null);

  const base = { durations: [5], aspectRatios: [], resolutions: [], audio: false };
  const venice: VideoModel[] = [
    { ...base, id: 'kling-v3-standard-text-to-video', name: 'K', kind: 'text' },
    { ...base, id: 'wan-2-7-enhanced-text-to-video', name: 'W', kind: 'text', uncensored: true },
    { ...base, id: 'wan-2-7-enhanced-image-to-video', name: 'Wi', kind: 'image', uncensored: true },
  ];
  const openrouter: VideoModel[] = [{ ...base, id: 'google/veo-3.1-lite', name: 'Veo', kind: 'both' }];
  assert.deepEqual(autoPickVideo(true, false, { venice, openrouter }), { provider: 'venice', model: 'wan-2-7-enhanced-text-to-video' });
  assert.deepEqual(autoPickVideo(true, true, { venice, openrouter }), { provider: 'venice', model: 'wan-2-7-enhanced-image-to-video' });
  assert.deepEqual(autoPickVideo(false, true, { venice, openrouter }), { provider: 'openrouter', model: 'google/veo-3.1-lite' });
  assert.deepEqual(autoPickVideo(false, false, { venice }), { provider: 'venice', model: 'kling-v3-standard-text-to-video' });
  assert.equal(autoPickVideo(true, false, { openrouter }), null);
});

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
let media = '';
let lastWriter: { model: string; system: string; material: string } | null = null;
const started: { provider: string; model: string; input: VideoInput }[] = [];
// Each job id answers "working" this many times, then finishes (or fails).
const jobs = new Map<string, { left: number; fail?: string }>();

const fakeModel: Completer = async function* ({ model, messages }) {
  const system = messages[0].content;
  if (system.includes('video generator')) {
    lastWriter = { model, system, material: messages[1].content };
    yield system.includes('existing picture') ? 'Her hair drifts in the wind; slow push in.' : 'Prompt: A ranger walks through mist, camera tracking.';
  } else if (system.includes('image generator')) yield 'A misty gate.';
  else yield 'She nods toward the gate.';
};

const veniceModels: VideoModel[] = [
  { id: 'kling-text-to-video', name: 'Kling', kind: 'text', durations: [5, 10], aspectRatios: ['16:9', '9:16'], resolutions: [], audio: true, audioOptional: true },
  { id: 'kling-image-to-video', name: 'Kling (animate)', kind: 'image', durations: [5, 10], aspectRatios: [], resolutions: [], audio: true },
  { id: 'wan-2-7-enhanced-text-to-video', name: 'Wan', kind: 'text', durations: [5, 10, 15], aspectRatios: [], resolutions: ['720p'], audio: false, uncensored: true },
];
const fakeVideos = (provider: string, models: VideoModel[]): VideoService => ({
  list: async () => models,
  quote: async (_k, model, input) => ({ usd: provider === 'venice' ? 0.07 * input.duration * 100 / 100 : null, estimated: provider !== 'venice' }),
  start: async (_k, model, input) => {
    if (input.prompt.includes('REFUSE')) throw new Error('Venice says no');
    started.push({ provider, model: model.id, input });
    const id = `job${started.length}`;
    jobs.set(id, { left: 1, fail: input.prompt.includes('BREAK') ? 'Venice couldn\'t make the video: content policy.' : undefined });
    return id;
  },
  check: async (_k, _m, jobId) => {
    const j = jobs.get(jobId)!;
    if (j.left-- > 0) return { state: 'working', progress: 0.5 };
    if (j.fail) return { state: 'failed', error: j.fail };
    return { state: 'done', data: MP4, mime: 'video/mp4', cost: 0.35 };
  },
});

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

async function waitFor(id: string, headers: Record<string, string> = LOCKED) {
  for (let i = 0; i < 100; i++) {
    const v = (await call('GET', `/videos/${id}`, headers)).json();
    if (v.status !== 'working') return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('video never finished');
}

const noImages: ImageService = { list: async () => [], make: async () => ({ data: PNG, mime: 'image/png' }) };

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-videos-'));
  db = await openDb();
  app = buildApp({
    db,
    completer: fakeModel,
    setupKey: 'k',
    adultModel: 'adult/x',
    defaultModel: 'normal/y',
    mediaDir: media,
    videoPollMs: 5,
    imageServices: { openrouter: noImages, venice: { ...noImages, list: async () => [{ id: 'sd', name: 'SD' }] } },
    videoServices: { openrouter: fakeVideos('openrouter', []), venice: fakeVideos('venice', veniceModels) },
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

let chatId = '';
let replyId = '';

test('no keys: a clear message', async () => {
  const char = (await call('POST', '/characters', LOCKED, { name: 'Mira', appearance: 'Silver hair.', first_message: 'Hello.' })).json().id;
  chatId = (await call('POST', '/chats', LOCKED, { characterId: char })).json().id;
  const r = await call('POST', `/chats/${chatId}/video-quote`, LOCKED, {});
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /OpenRouter or Venice key/);
});

test('the video description is written from the story', async () => {
  await call('PUT', '/settings', LOCKED, { keys: { venice: 'venice-test-123456789' } });
  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: '*I point at the gate*', stream: false });
  replyId = (await call('GET', `/chats/${chatId}`)).json().messages.at(-1).id;
  const r = await call('POST', `/chats/${chatId}/video-prompt`, LOCKED, { messageId: replyId });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().prompt, 'A ranger walks through mist, camera tracking.');
  assert.match(lastWriter!.system, /one continuous shot/);
  assert.match(lastWriter!.system, /non-explicit/);
  assert.match(lastWriter!.material, /Appearance: Silver hair\./);
});

test('the price is shown first, for a length the model can make', async () => {
  const r = await call('POST', `/chats/${chatId}/video-quote`, LOCKED, { duration: 6, shape: 'landscape' });
  assert.equal(r.statusCode, 200, r.body);
  const q = r.json();
  assert.equal(q.model, 'venice:kling-text-to-video', 'the uncensored model is not used for normal chats');
  assert.deepEqual(q.durations, [5, 10]);
  assert.equal(q.duration, 5);
  assert.equal(Math.round(q.usd * 100), 35);
  assert.equal(q.estimated, false);
  assert.equal(q.audioOptional, true);
});

test('making a video: starts, shows as working, finishes in the background, plays with login', async () => {
  const r = await call('POST', `/chats/${chatId}/videos`, LOCKED, { messageId: replyId, prompt: 'A misty walk', duration: 10, shape: 'portrait', audio: false });
  assert.equal(r.statusCode, 202, r.body);
  const v = r.json();
  assert.equal(v.status, 'working');
  assert.equal(v.message_id, replyId);
  assert.deepEqual(
    [started.at(-1)!.model, started.at(-1)!.input.duration, started.at(-1)!.input.shape, started.at(-1)!.input.audio, started.at(-1)!.input.image],
    ['kling-text-to-video', 10, 'portrait', false, null],
  );
  assert.equal((await call('GET', `/chats/${chatId}`)).json().videos.length, 1);

  const done = await waitFor(v.id);
  assert.equal(done.status, 'done');
  assert.equal(done.cost, 0.35);
  assert.equal(done.job_id, undefined, 'internal details are not sent');
  assert.equal(readdirSync(join(media, 'videos')).length, 1);

  const file = await call('GET', `/videos/${v.id}/file`);
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers['content-type'], 'video/mp4');
  assert.equal(file.rawPayload.length, MP4.length);
  const part = await call('GET', `/videos/${v.id}/file`, { range: 'bytes=0-9' });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-range'], `bytes 0-9/${MP4.length}`);
  assert.equal(part.rawPayload.length, 10);
  assert.equal((await app.inject({ method: 'GET', url: `/videos/${v.id}/file` })).statusCode, 401);
});

test('failures: refused at the start, or failed later', async () => {
  const bad = await call('POST', `/chats/${chatId}/videos`, LOCKED, { prompt: 'REFUSE this' });
  assert.equal(bad.statusCode, 502);
  assert.equal(bad.json().error, 'Venice says no');

  const r = await call('POST', `/chats/${chatId}/videos`, LOCKED, { prompt: 'BREAK later' });
  const v = await waitFor(r.json().id);
  assert.equal(v.status, 'failed');
  assert.match(v.error, /content policy/);
  assert.equal((await call('GET', `/videos/${v.id}/file`)).statusCode, 404);
  assert.equal((await call('DELETE', `/videos/${v.id}`)).statusCode, 204);
  assert.equal((await call('GET', `/videos/${v.id}`)).statusCode, 404);
});

test('animating a picture uses the picture-to-video twin and sends the picture', async () => {
  const pic = (await call('POST', `/chats/${chatId}/pictures`, LOCKED, { messageId: replyId, prompt: 'A woman with silver hair at a gate' })).json();
  assert.ok(pic.id);
  const p = await call('POST', `/chats/${chatId}/video-prompt`, LOCKED, { pictureId: pic.id });
  assert.equal(p.json().prompt, 'Her hair drifts in the wind; slow push in.');
  assert.match(lastWriter!.material, /The picture shows\nA woman with silver hair at a gate/);

  await call('PUT', '/settings', LOCKED, { options: { video_model: 'venice:kling-text-to-video' } });
  const q = (await call('POST', `/chats/${chatId}/video-quote`, LOCKED, { pictureId: pic.id })).json();
  assert.equal(q.model, 'venice:kling-image-to-video');

  const r = await call('POST', `/chats/${chatId}/videos`, LOCKED, { pictureId: pic.id, prompt: 'Hair drifts' });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().picture_id, pic.id);
  assert.equal(r.json().message_id, replyId, 'shown under the picture\'s message');
  assert.equal(started.at(-1)!.model, 'kling-image-to-video');
  assert.equal(started.at(-1)!.input.image!.mime, 'image/png');
  assert.equal(started.at(-1)!.input.image!.data.length, PNG.length);
  await waitFor(r.json().id);
  await call('PUT', '/settings', LOCKED, { options: { video_model: null } });
});

test('adult videos: uncensored model, hidden while Adult mode is off', async () => {
  const v = (await call('POST', '/characters', UNLOCKED, { name: 'Vesper', adult: true })).json().id;
  const chat = (await call('POST', '/chats', UNLOCKED, { characterId: v })).json().id;
  const q = (await call('POST', `/chats/${chat}/video-quote`, UNLOCKED, {})).json();
  assert.equal(q.model, 'venice:wan-2-7-enhanced-text-to-video');
  assert.equal((await call('POST', `/chats/${chat}/video-prompt`, UNLOCKED, {})).statusCode, 200);
  assert.equal(lastWriter!.model, 'adult/x');
  assert.match(lastWriter!.system, /adult \(18\+\) story/);

  const r = await call('POST', `/chats/${chat}/videos`, UNLOCKED, { prompt: 'x' });
  const id = r.json().id;
  await waitFor(id, UNLOCKED);
  assert.equal((await call('GET', `/videos/${id}`, LOCKED)).statusCode, 404);
  assert.equal((await call('GET', `/videos/${id}/file`, LOCKED)).statusCode, 404);
  assert.equal((await call('DELETE', `/videos/${id}`, LOCKED)).statusCode, 404);
  assert.equal((await call('GET', `/videos/${id}/file`, UNLOCKED)).statusCode, 200);
  assert.equal((await call('PUT', '/settings', LOCKED, { options: { video_model_adult: 'venice:x' } })).statusCode, 403);
  const models = (await call('GET', '/video-models', LOCKED)).json();
  assert.equal(models.auto.adult, undefined);
  assert.equal(models.auto.normal, 'venice:kling-text-to-video');
});
