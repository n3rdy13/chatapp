import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import type { ImageService } from '../src/images.js';
import type { VideoInput, VideoModel, VideoService } from '../src/videoServices.js';

// The Create tab: pictures and videos without a chat.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(50, 7)]);

let db: Db;
let app: ReturnType<typeof buildApp>;
let media = '';
const tokens: Record<string, string> = {};
let writer: { model: string; system: string; material: string } | null = null;
const made: { model: string; prompt: string; shape: string; adult: boolean }[] = [];
let refCalls = 0;
const started: { model: string; input: VideoInput }[] = [];

const completer: Completer = async function* ({ model, messages }) {
  writer = { model, system: messages[0].content, material: messages[1].content };
  yield 'Prompt: A detailed description.';
};
const images: ImageService = {
  list: async () => [
    { id: 'plain', name: 'Plain', isDefault: true },
    { id: 'lustify-v8', name: 'L', uncensored: true },
  ],
  make: async (_k, model, prompt, shape, { adult }) => {
    made.push({ model, prompt, shape, adult });
    return { data: PNG, mime: 'image/png' };
  },
  listRef: async () => [{ id: 'seedream-v5-5-edit', name: 'F', maxImages: 4, uncensored: true }],
  makeWithRefs: async () => {
    refCalls++;
    return { data: PNG, mime: 'image/png' };
  },
} as ImageService;
const base = { durations: [5, 10], aspectRatios: [], resolutions: [], audio: false };
const videoModels: VideoModel[] = [
  { ...base, id: 'kling-text-to-video', name: 'K', kind: 'text' },
  { ...base, id: 'kling-image-to-video', name: 'Ki', kind: 'image' },
  { ...base, id: 'wan-2-7-enhanced-text-to-video', name: 'W', kind: 'text', uncensored: true },
  { ...base, id: 'wan-2-7-enhanced-image-to-video', name: 'Wi', kind: 'image', uncensored: true },
  { ...base, id: 'seedance-2-0-reference-to-video-basic', name: 'S', kind: 'text', refs: 6 },
];
const videos: VideoService = {
  list: async () => videoModels,
  quote: async () => ({ usd: 0.35, estimated: false }),
  start: async (_k, model, input) => {
    started.push({ model: model.id, input });
    return 'job';
  },
  check: async () => ({ state: 'done', data: MP4, mime: 'video/mp4', cost: 0.35 }),
};

const OPEN = { 'x-adult-unlocked': '1' };
const call = (who: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${tokens[who]}`, ...headers }, payload: payload as any });
async function finished(who: string, id: string, headers = {}) {
  for (let i = 0; i < 200; i++) {
    const v = (await call(who, 'GET', `/videos/${id}`, undefined, headers)).json();
    if (v.status !== 'working') return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('never finished');
}

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-studio-'));
  db = await openDb();
  app = buildApp({
    db, completer, setupKey: 'k', adultModel: 'adult/x', defaultModel: 'normal/y', mediaDir: media, videoPollMs: 5,
    imageServices: { openrouter: { ...images, list: async () => [] }, venice: images },
    videoServices: { openrouter: { ...videos, list: async () => [] }, venice: videos },
  });
  await app.ready();
  for (const name of ['james', 'stacey']) {
    await app.inject({ method: 'POST', url: '/auth/setup', payload: { name, password: 'password123', setupKey: 'k' } });
    tokens[name] = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name, password: 'password123' } })).json().token;
  }
  await call('james', 'PUT', '/settings', { keys: { venice: 'venice-test-123456789' } });
});
after(async () => {
  await app.close();
  await db.close();
  rmSync(media, { recursive: true, force: true });
});

let pic = '';

test('a picture from your own words: used exactly, with the usual model, and kept', async () => {
  const r = await call('james', 'POST', '/studio/pictures', { prompt: 'A red barn', shape: 'landscape' });
  assert.equal(r.statusCode, 201, r.body);
  pic = r.json().id;
  assert.deepEqual(made.at(-1), { model: 'plain', prompt: 'A red barn', shape: 'landscape', adult: false });
  assert.deepEqual((await call('james', 'GET', '/studio/pictures')).json().map((p: any) => p.id), [pic]);
  assert.equal((await call('james', 'GET', `/pictures/${pic}/file`)).statusCode, 200);
  assert.equal((await call('james', 'POST', '/studio/pictures', { prompt: '  ' })).statusCode, 400);
});

test('the writer fills in an idea, with the chosen look and camera', async () => {
  const r = await call('james', 'POST', '/studio/picture-prompt', { idea: 'a red barn', framing: 'wide', look: { light: 'moonlit', style: 'oil' } });
  assert.equal(r.json().prompt, 'A detailed description.');
  assert.equal(writer!.model, 'normal/y');
  assert.match(writer!.material, /a red barn/);
  assert.match(writer!.system, /blue moonlight/);
  assert.match(writer!.system, /oil painting/);
  assert.match(writer!.system, /wide shot/);
  assert.match(writer!.system, /non-explicit/);
});

test('sliders are saved, and only the person who made it can see or change it', async () => {
  const edits = { b: 10, c: 0, s: 0, w: 0, crop: 'square', y: 50 };
  assert.equal((await call('james', 'PUT', `/pictures/${pic}/edits`, { edits })).statusCode, 200);
  assert.equal(JSON.parse((await call('james', 'GET', '/studio/pictures')).json()[0].edits).b, 10);
  assert.deepEqual((await call('stacey', 'GET', '/studio/pictures')).json(), []);
  assert.equal((await call('stacey', 'GET', `/pictures/${pic}/file`)).statusCode, 404);
  assert.equal((await call('stacey', 'PUT', `/pictures/${pic}/edits`, { edits })).statusCode, 404);
  assert.equal((await call('stacey', 'DELETE', `/pictures/${pic}`)).statusCode, 404);
  assert.equal((await call('stacey', 'POST', '/studio/videos', { pictureId: pic, prompt: 'x' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/studio/pictures' })).statusCode, 401);
});

test('a video from an idea: price, start, finish, private', async () => {
  const q = await call('james', 'POST', '/studio/video-quote', { prompt: 'a fox', duration: 5 });
  assert.equal(q.json().model, 'venice:kling-text-to-video');
  assert.equal(q.json().usd, 0.35);
  assert.equal((await call('james', 'POST', '/studio/video-prompt', { idea: 'a fox', framing: 'side' })).statusCode, 200);
  assert.match(writer!.system, /ONE continuous shot/);
  assert.equal((await call('james', 'POST', '/studio/video-prompt', {})).statusCode, 400);

  const r = await call('james', 'POST', '/studio/videos', { prompt: 'a fox', duration: 10 });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().chat_id, null);
  const v = await finished('james', r.json().id);
  assert.equal(v.status, 'done');
  assert.equal((await call('james', 'GET', '/studio/videos')).json().length, 1);
  assert.equal((await call('james', 'GET', `/videos/${v.id}/link`)).statusCode, 200);
  assert.deepEqual((await call('stacey', 'GET', '/studio/videos')).json(), []);
  for (const path of ['', '/file', '/link']) assert.equal((await call('stacey', 'GET', `/videos/${v.id}${path}`)).statusCode, 404);
  assert.equal((await call('stacey', 'DELETE', `/videos/${v.id}`)).statusCode, 404);
});

test('animating works for pictures made here, never for uploaded photos or portraits', async () => {
  assert.equal((await call('james', 'POST', '/studio/video-prompt', { pictureId: pic })).statusCode, 200);
  assert.match(writer!.material, /A red barn/);
  const r = await call('james', 'POST', '/studio/videos', { pictureId: pic, prompt: 'Grass sways' });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(started.at(-1)!.model, 'kling-image-to-video');
  await finished('james', r.json().id);

  const photo = (await call('james', 'POST', '/me/photo/upload', { fileBase64: PNG.toString('base64') })).json().photo_id;
  const c = (await call('james', 'POST', '/characters', { name: 'Mira' })).json().id;
  const portrait = (await call('james', 'POST', `/characters/${c}/portrait/upload`, { fileBase64: PNG.toString('base64') })).json().portrait_id;
  const before = started.length;
  for (const pictureId of [photo, portrait]) {
    assert.equal((await call('james', 'POST', '/studio/videos', { pictureId, prompt: 'x', adult: true }, OPEN)).statusCode, 404);
    assert.equal((await call('james', 'POST', '/studio/video-prompt', { pictureId })).statusCode, 404);
  }
  assert.equal(started.length, before);
  const plain = await call('james', 'POST', '/studio/videos', { prompt: 'Mira and james wave' });
  assert.equal(started.at(-1)!.input.refs, undefined);
  await finished('james', plain.json().id);
  // Your photo of yourself isn't listed on the Create tab.
  assert.ok(!(await call('james', 'GET', '/studio/pictures')).json().some((p: any) => p.id === photo));
});

test('Create tab pictures: chosen character portraits and your own reference pictures keep faces the same', async () => {
  const c = (await call('james', 'POST', '/characters', { name: 'Nova', appearance: 'a tall woman with green eyes' })).json().id;
  await call('james', 'POST', `/characters/${c}/portrait/upload`, { fileBase64: PNG.toString('base64') });

  const before = refCalls;
  // Choosing the character sends their portrait to the reference model, even though the
  // description doesn't name them (the Create tab's cast picker is explicit).
  const withCast = await call('james', 'POST', '/studio/pictures', { prompt: 'At a rainy bus stop', characterIds: [c] });
  assert.equal(withCast.statusCode, 201, withCast.body);
  assert.equal(refCalls, before + 1);
  assert.equal(withCast.json().model, 'venice:seedream-v5-5-edit');
  assert.deepEqual(withCast.json().faces, ['Nova']);
  assert.equal(withCast.json().refs_used, 1);

  // The writer is told who is in the picture, so their name and looks reach the prompt.
  await call('james', 'POST', '/studio/picture-prompt', { idea: 'At a rainy bus stop', characterIds: [c] });
  assert.match(writer!.material, /## Characters/);
  assert.match(writer!.material, /Nova/);
  assert.match(writer!.material, /green eyes/);

  // Your own reference picture works too.
  const withRefs = await call('james', 'POST', '/studio/pictures', {
    prompt: 'The same coat, on a chair',
    refs: [{ fileBase64: PNG.toString('base64'), label: 'the coat' }],
  });
  assert.equal(withRefs.statusCode, 201, withRefs.body);
  assert.equal(refCalls, before + 2);
  assert.equal(withRefs.json().model, 'venice:seedream-v5-5-edit');
  assert.equal(withRefs.json().refs_used, 1);

  // No cast and no refs: the usual model, no reference pictures.
  const madeBefore = made.length;
  const plain = await call('james', 'POST', '/studio/pictures', { prompt: 'A quiet lake' });
  assert.equal(plain.statusCode, 201, plain.body);
  assert.equal(refCalls, before + 2);
  assert.equal(made.length, madeBefore + 1);

  // An adult character is only sent when this picture is 18+ too.
  const adult = (await call('james', 'POST', '/characters', { name: 'Vesper', appearance: 'a pale woman with red eyes', adult: true }, OPEN)).json().id;
  await call('james', 'POST', `/characters/${adult}/portrait/upload`, { fileBase64: PNG.toString('base64') }, OPEN);
  const beforeAdult = refCalls;
  const plainAdult = await call('james', 'POST', '/studio/pictures', { prompt: 'At night', characterIds: [adult] });
  assert.equal(plainAdult.statusCode, 201, plainAdult.body);
  assert.equal(refCalls, beforeAdult);
  assert.equal(made.at(-1)!.model, 'plain');
  const adultPic = await call('james', 'POST', '/studio/pictures', { prompt: 'At night', characterIds: [adult], adult: true }, OPEN);
  assert.equal(adultPic.statusCode, 201, adultPic.body);
  assert.equal(refCalls, beforeAdult + 1);
  assert.equal(adultPic.json().model, 'venice:seedream-v5-5-edit');
  assert.deepEqual(adultPic.json().faces, ['Vesper']);
});

test('Create tab videos: chosen character portraits and your own reference pictures keep faces the same', async () => {
  const c = (await call('james', 'POST', '/characters', { name: 'Vega', appearance: 'a short woman with silver hair' })).json().id;
  await call('james', 'POST', `/characters/${c}/portrait/upload`, { fileBase64: PNG.toString('base64') });

  const q = await call('james', 'POST', '/studio/video-quote', { prompt: 'Vega waits at a rainy bus stop', duration: 5, characterIds: [c] });
  assert.equal(q.statusCode, 200, q.body);
  assert.equal(q.json().model, 'venice:seedance-2-0-reference-to-video-basic');
  assert.deepEqual(q.json().faces, ['Vega']);

  await call('james', 'POST', '/studio/video-prompt', { idea: 'Vega waits at a rainy bus stop', characterIds: [c] });
  assert.match(writer!.material, /## Characters/);
  assert.match(writer!.material, /Vega/);
  assert.match(writer!.material, /silver hair/);

  const r = await call('james', 'POST', '/studio/videos', { prompt: 'Vega waits at a rainy bus stop', duration: 5, characterIds: [c] });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(started.at(-1)!.model, 'seedance-2-0-reference-to-video-basic');
  assert.equal(started.at(-1)!.input.refs?.length, 1);
  assert.match(started.at(-1)!.input.prompt, /Reference pictures:/);
  assert.deepEqual(r.json().faces, ['Vega']);
  await finished('james', r.json().id);

  // Your own reference picture works for a Create-tab video too.
  const own = await call('james', 'POST', '/studio/video-quote', {
    prompt: 'A coat on a chair',
    duration: 5,
    refs: [{ fileBase64: PNG.toString('base64'), label: 'the coat' }],
  });
  assert.equal(own.statusCode, 200, own.body);
  assert.equal(own.json().model, 'venice:seedance-2-0-reference-to-video-basic');
  const ownVideo = await call('james', 'POST', '/studio/videos', {
    prompt: 'A coat on a chair',
    duration: 5,
    refs: [{ fileBase64: PNG.toString('base64'), label: 'the coat' }],
  });
  assert.equal(ownVideo.statusCode, 202, ownVideo.body);
  assert.equal(started.at(-1)!.model, 'seedance-2-0-reference-to-video-basic');
  assert.equal(started.at(-1)!.input.refs?.length, 1);
  assert.match(started.at(-1)!.input.prompt, /the coat/);
  await finished('james', ownVideo.json().id);
});

test('18+ needs Adult mode, and is hidden without it', async () => {
  for (const [url, body] of [
    ['/studio/pictures', { prompt: 'x', adult: true }],
    ['/studio/picture-prompt', { idea: 'x', adult: true }],
    ['/studio/videos', { prompt: 'x', adult: true }],
    ['/studio/video-prompt', { idea: 'x', adult: true }],
    ['/studio/video-quote', { adult: true }],
  ] as const) assert.equal((await call('james', 'POST', url, body)).statusCode, 403, url);

  const p = (await call('james', 'POST', '/studio/pictures', { prompt: 'x', adult: true }, OPEN)).json().id;
  assert.equal(made.at(-1)!.model, 'lustify-v8');
  // The picture decides: animating an adult one uses the adult model and stays adult.
  const v = await call('james', 'POST', '/studio/videos', { pictureId: p, prompt: 'x' }, OPEN);
  assert.equal(v.json().adult, true);
  assert.equal(started.at(-1)!.model, 'wan-2-7-enhanced-image-to-video');
  await finished('james', v.json().id, OPEN);

  const ids = async (kind: string, h = {}) => (await call('james', 'GET', `/studio/${kind}`, undefined, h)).json().map((x: any) => x.id);
  assert.ok((await ids('pictures', OPEN)).includes(p) && !(await ids('pictures')).includes(p));
  assert.ok((await ids('videos', OPEN)).includes(v.json().id) && !(await ids('videos')).includes(v.json().id));
  assert.equal((await call('james', 'GET', `/pictures/${p}/file`)).statusCode, 404);
  assert.equal((await call('james', 'GET', `/videos/${v.json().id}/link`)).statusCode, 404);
  assert.equal((await call('james', 'POST', '/studio/videos', { pictureId: p, prompt: 'x' })).statusCode, 404);
});

test('deleting removes the file', async () => {
  const n = readdirSync(join(media, 'pictures')).length;
  assert.equal((await call('james', 'DELETE', `/pictures/${pic}`)).statusCode, 204);
  assert.equal(readdirSync(join(media, 'pictures')).length, n - 1);
});
