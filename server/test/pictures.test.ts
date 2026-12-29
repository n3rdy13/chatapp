import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { autoPick, autoPickRef, sniffImage, type ImageService } from '../src/images.js';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('sniffImage and autoPick', () => {
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(Buffer.from('hello world, not a picture')), null);
  const venice = [
    { id: 'venice-sd35', name: 'SD', isDefault: true },
    { id: 'lustify-sdxl', name: 'L1', uncensored: true },
    { id: 'lustify-v8', name: 'L8', uncensored: true },
  ];
  const or = [{ id: 'x/other', name: 'O' }, { id: 'google/gemini-2.5-flash-image', name: 'G' }];
  assert.deepEqual(autoPick(true, { venice, openrouter: or }), { provider: 'venice', model: 'lustify-v8' });
  // Seedream follows detailed descriptions, so it comes first for adult pictures when available.
  const withSeedream = [...venice, { id: 'seedream-v4', name: 'S4', uncensored: true }, { id: 'seedream-v5-5', name: 'S55', uncensored: true }];
  assert.deepEqual(autoPick(true, { venice: withSeedream }), { provider: 'venice', model: 'seedream-v5-5' });
  assert.deepEqual(autoPick(false, { venice, openrouter: or }), { provider: 'openrouter', model: 'google/gemini-2.5-flash-image' });
  assert.deepEqual(autoPick(false, { venice }), { provider: 'venice', model: 'venice-sd35' });
  assert.equal(autoPick(true, { openrouter: or }), null);
});

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
let media = '';
let lastWriter: { model: string; messages: { role: string; content: string }[] } | null = null;
const made: { provider: string; model: string; prompt: string; shape: string; adult: boolean }[] = [];
const extras: { negative?: string; quality?: string }[] = [];
const refMade: { model: string; prompt: string; refs: number; adult: boolean }[] = [];

const fakeModel: Completer = async function* ({ model, messages }) {
  lastWriter = { model, messages: messages as any };
  if (messages[0].content.includes('image generator')) yield 'Prompt: A tall woman with silver hair stands at a misty gate.';
  else yield 'She nods toward the gate.';
};
const fakeService = (provider: string, models: any[]): ImageService => ({
  list: async () => models,
  make: async (_key, model, prompt, shape, { adult, negative, quality }) => {
    made.push({ provider, model, prompt, shape, adult });
    extras.push({ negative, quality });
    if (prompt.includes('FAIL')) throw new Error('Venice says no');
    return { data: PNG, mime: 'image/png' };
  },
});

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-pics-'));
  db = await openDb();
  app = buildApp({
    db,
    completer: fakeModel,
    setupKey: 'k',
    adultModel: 'adult/x',
    defaultModel: 'normal/y',
    mediaDir: media,
    imageServices: {
      openrouter: fakeService('openrouter', [{ id: 'google/gemini-2.5-flash-image', name: 'Gemini' }]),
      venice: {
        ...fakeService('venice', [
          { id: 'venice-sd35', name: 'SD', isDefault: true },
          { id: 'lustify-sdxl', name: 'Lustify', uncensored: true },
        ]),
        listRef: async () => [
          { id: 'flux-3-1-image-edit', name: 'Flux', maxImages: 10 },
          { id: 'seedream-v5-5-edit', name: 'Seedream', uncensored: true, maxImages: 2 },
        ],
        makeWithRefs: async (_key, model, prompt, _shape, refs, { adult }) => {
          refMade.push({ model, prompt, refs: refs.length, adult });
          if (prompt.includes('NOREFS')) throw Object.assign(new Error('Venice couldn\'t make the picture: unsupported.'), { status: 400 });
          return { data: PNG, mime: 'image/png' };
        },
      },
    },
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

let charId = '';
let chatId = '';
let replyId = '';
let picId = '';

test('no keys: a clear message', async () => {
  charId = (
    await call('POST', '/characters', LOCKED, {
      name: 'Mira',
      description: 'A ranger.',
      appearance: 'Tall, silver hair, grey cloak.',
      first_message: 'Hello.',
    })
  ).json().id;
  chatId = (await call('POST', '/chats', LOCKED, { characterId: charId })).json().id;
  const r = await call('POST', `/chats/${chatId}/pictures`, LOCKED, { prompt: 'x' });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /OpenRouter or Venice key/);
});

test('the picture prompt is written from the story and appearance', async () => {
  await call('PUT', '/settings', LOCKED, { keys: { openrouter: 'sk-or-test-123456789', venice: 'venice-test-123456789' } });
  await call('POST', `/chats/${chatId}/messages`, LOCKED, { content: '*I point at the gate*' });
  const detail = (await call('GET', `/chats/${chatId}`)).json();
  replyId = detail.messages.at(-1).id;

  const r = await call('POST', `/chats/${chatId}/picture-prompt`, LOCKED, { messageId: replyId });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().prompt, 'A tall woman with silver hair stands at a misty gate.');
  const sys = lastWriter!.messages[0].content;
  const material = lastWriter!.messages[1].content;
  assert.equal(lastWriter!.model, 'normal/y');
  assert.match(sys, /non-explicit/);
  assert.match(material, /### Mira\nAppearance: Tall, silver hair, grey cloak\./);
  assert.match(material, /james: \*I point at the gate\*/);
  assert.match(material, /Mira: She nods toward the gate\./);
  // Written like a shot list: one frozen instant, who is where, camera, light, cropping.
  assert.match(sys, /ONE frozen instant/);
  assert.match(sys, /FOREGROUND, CENTER, BACKGROUND/);
  assert.match(sys, /lens/);
  assert.match(sys, /Cropping/);
  assert.match(material, /## The player\n### james\nAppearance: not described/);

  // How you look, and where the camera is.
  assert.equal((await call('PUT', '/me/appearance', LOCKED, { appearance: 'Tall man, short beard, green jacket.' })).statusCode, 200);
  assert.equal((await call('GET', '/me')).json().appearance, 'Tall man, short beard, green jacket.');
  await call('POST', `/chats/${chatId}/picture-prompt`, LOCKED, { messageId: replyId, framing: 'pov' });
  assert.match(lastWriter!.messages[1].content, /### james\nAppearance: Tall man, short beard, green jacket\./);
  assert.match(lastWriter!.messages[1].content, /The camera is the eyes of james/);
  assert.match(lastWriter!.messages[0].content, /point of view of the player/);
  assert.equal((await call('POST', `/chats/${chatId}/picture-prompt`, LOCKED, { framing: 'upside-down' })).statusCode, 400);
});

test('making a picture: automatic model, saved file, listed on the chat, fetched with login', async () => {
  const r = await call('POST', `/chats/${chatId}/pictures`, LOCKED, { messageId: replyId, prompt: 'A misty gate', shape: 'landscape' });
  assert.equal(r.statusCode, 201, r.body);
  picId = r.json().id;
  assert.deepEqual(made.at(-1), { provider: 'openrouter', model: 'google/gemini-2.5-flash-image', prompt: 'A misty gate', shape: 'landscape', adult: false });
  assert.equal(readdirSync(join(media, 'pictures')).length, 1);

  const detail = (await call('GET', `/chats/${chatId}`)).json();
  assert.deepEqual(detail.pictures.map((p: any) => [p.id, p.message_id]), [[picId, replyId]]);

  const file = await call('GET', `/pictures/${picId}/file`);
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers['content-type'], 'image/png');
  assert.equal(file.rawPayload.length, PNG.length);
  const anon = await app.inject({ method: 'GET', url: `/pictures/${picId}/file` });
  assert.equal(anon.statusCode, 401);
});

test('a chosen model is used; without a prompt one is written first; failures explained', async () => {
  await call('PUT', '/settings', LOCKED, { options: { image_model: 'venice:venice-sd35', picture_style: 'watercolor' } });
  const r = await call('POST', `/chats/${chatId}/pictures`, LOCKED, {});
  assert.equal(r.statusCode, 201);
  assert.equal(made.at(-1)!.provider, 'venice');
  assert.equal(made.at(-1)!.prompt, 'A tall woman with silver hair stands at a misty gate.');
  assert.equal(made.at(-1)!.shape, 'portrait');
  assert.match(lastWriter!.messages[0].content, /visual style: watercolor/);
  assert.match(extras.at(-1)!.negative!, /^extra limbs, .*fused fingers/, 'the built-in list of faults to avoid');
  assert.equal(extras.at(-1)!.quality, 'standard');
  await call('PUT', '/settings', LOCKED, { options: { picture_negative: 'hats', picture_quality: 'high' } });
  const extraPic = (await call('POST', `/chats/${chatId}/pictures`, LOCKED, { prompt: 'A misty gate' })).json().id;
  await call('DELETE', `/pictures/${extraPic}`);
  assert.match(extras.at(-1)!.negative!, /watermark, .*hats$/, 'your own additions come after');
  assert.equal(extras.at(-1)!.quality, 'high');
  await call('PUT', '/settings', LOCKED, { options: { picture_negative: null, picture_quality: null } });

  const bad = await call('POST', `/chats/${chatId}/pictures`, LOCKED, { prompt: 'FAIL please' });
  assert.equal(bad.statusCode, 502);
  assert.equal(bad.json().error, 'Venice says no');

  const models = (await call('GET', '/image-models')).json();
  assert.equal(models.providers.venice.models.length, 2);
  assert.equal(models.auto.normal, 'openrouter:google/gemini-2.5-flash-image');
  assert.equal(models.auto.adult, undefined);
  await call('PUT', '/settings', LOCKED, { options: { image_model: null } });
});

test('auto-picture switch and deleting a picture', async () => {
  const r = await call('PUT', `/chats/${chatId}/auto-picture`, LOCKED, { on: true });
  assert.equal(r.json().auto_picture, true);
  assert.equal((await call('DELETE', `/pictures/${picId}`)).statusCode, 204);
  assert.equal((await call('GET', `/pictures/${picId}/file`)).statusCode, 404);
  assert.equal((await call('GET', `/chats/${chatId}`)).json().pictures.length, 1);
});

test('portraits: made, replaced, uploaded, removed', async () => {
  let r = await call('POST', `/characters/${charId}/portrait`, LOCKED, {});
  assert.equal(r.statusCode, 201);
  const first = r.json().portrait_id;
  assert.match(lastWriter!.messages[0].content, /portrait of one character/);
  assert.equal(made.at(-1)!.shape, 'portrait');
  assert.equal((await call('GET', `/characters/${charId}`)).json().portrait_id, first);

  r = await call('POST', `/characters/${charId}/portrait/upload`, LOCKED, { fileBase64: PNG.toString('base64') });
  const second = r.json().portrait_id;
  assert.notEqual(second, first);
  assert.equal((await call('GET', `/pictures/${first}/file`)).statusCode, 404, 'old portrait removed');
  assert.equal((await call('GET', `/pictures/${second}/file`)).statusCode, 200);

  r = await call('POST', `/characters/${charId}/portrait/upload`, LOCKED, { fileBase64: Buffer.from('not an image at all').toString('base64') });
  assert.equal(r.statusCode, 422);

  assert.equal((await call('DELETE', `/characters/${charId}/portrait`)).statusCode, 204);
  assert.equal((await call('GET', `/characters/${charId}`)).json().portrait_id, null);
});

test('adult: Venice uncensored model, adult writer, hidden while locked', async () => {
  const vesper = (await call('POST', '/characters', UNLOCKED, { name: 'Vesper', appearance: 'Red eyes.', adult: true })).json().id;
  const chat = (await call('POST', '/chats', UNLOCKED, { characterId: vesper })).json().id;
  const r = await call('POST', `/chats/${chat}/pictures`, UNLOCKED, {});
  assert.equal(r.statusCode, 201, r.body);
  assert.deepEqual([made.at(-1)!.provider, made.at(-1)!.model, made.at(-1)!.adult], ['venice', 'lustify-sdxl', true]);
  assert.equal(lastWriter!.model, 'adult/x');
  assert.match(lastWriter!.messages[0].content, /adult \(18\+\) story/);
  assert.match(lastWriter!.messages[0].content, /name the body parts and the contact between them plainly/);
  const pic = r.json().id;
  // Adult-only additions to the avoid list: only while unlocked, only for adult pictures.
  assert.equal((await call('PUT', '/settings', LOCKED, { options: { picture_negative_adult: 'x' } })).statusCode, 403);
  await call('PUT', '/settings', UNLOCKED, { options: { picture_negative_adult: 'adult-only fault' } });
  await call('POST', `/chats/${chat}/pictures`, UNLOCKED, { prompt: 'A dark hall' });
  assert.match(extras.at(-1)!.negative!, /adult-only fault$/);
  const normalPic = (await call('POST', `/chats/${chatId}/pictures`, LOCKED, { prompt: 'A misty gate' })).json().id;
  await call('DELETE', `/pictures/${normalPic}`);
  assert.doesNotMatch(extras.at(-1)!.negative!, /adult-only fault/);
  assert.equal((await call('GET', `/pictures/${pic}/file`, LOCKED)).statusCode, 404);
  assert.equal((await call('DELETE', `/pictures/${pic}`, LOCKED)).statusCode, 404);
  assert.equal((await call('GET', `/pictures/${pic}/file`, UNLOCKED)).statusCode, 200);
  assert.equal((await call('POST', `/characters/${vesper}/portrait`, LOCKED, {})).statusCode, 404);

  // The adult picture model setting is only shown and changed while unlocked.
  assert.equal((await call('PUT', '/settings', LOCKED, { options: { image_model_adult: 'venice:x' } })).statusCode, 403);
  assert.equal((await call('GET', '/settings', LOCKED)).json().options.image_model_adult, undefined);
  assert.equal((await call('GET', '/settings', UNLOCKED)).json().options.image_model_adult, '');
  assert.equal((await call('GET', '/image-models', UNLOCKED)).json().auto.adult, 'venice:lustify-sdxl');
});

test('reference pictures: portraits keep faces the same', async () => {
  // Two characters with portraits, one without, in a scenario.
  const mk = async (name: string, portrait: boolean) => {
    const id = (await call('POST', '/characters', LOCKED, { name, appearance: `${name} looks.` })).json().id;
    if (portrait) await call('POST', `/characters/${id}/portrait/upload`, LOCKED, { fileBase64: PNG.toString('base64') });
    return id;
  };
  const ids = [await mk('Ann Lee', true), await mk('Bo', true), await mk('Cy', false), await mk('Dee', true)];
  const scen = (await call('POST', '/scenarios', LOCKED, { name: 'Inn', premise: 'An inn.', character_ids: ids })).json().id;
  const chat = (await call('POST', '/chats', LOCKED, { scenarioId: scen })).json().id;

  // Named people with portraits, in the order they appear; limited to what the model takes (2).
  let r = await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'Cy waves. Dee — tall — sits LEFT. Ann stands RIGHT. Bo sleeps.' });
  assert.equal(r.statusCode, 201, r.body);
  assert.deepEqual(r.json().faces, ['Dee', 'Ann Lee']);
  assert.equal(r.json().model, 'venice:seedream-v5-5-edit');
  assert.equal(r.json().prompt, 'Cy waves. Dee — tall — sits LEFT. Ann stands RIGHT. Bo sleeps.', 'the description is saved without the reference note');
  assert.equal(refMade.at(-1)!.refs, 2);
  assert.match(refMade.at(-1)!.prompt, /^Reference pictures:\n- picture 1: Dee\n- picture 2: Ann Lee\n/);
  assert.match(refMade.at(-1)!.prompt, /Cy waves\./);

  // Nobody with a portrait named: the usual way, no note.
  const before = refMade.length;
  r = await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'Cy alone. Annabel is elsewhere.' });
  assert.equal(r.json().faces, undefined);
  assert.equal(refMade.length, before);

  // A failure falls back to the usual picture, with a note.
  r = await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'Bo NOREFS' });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().model, 'openrouter:google/gemini-2.5-flash-image');
  assert.match(r.json().faces_note, /Couldn't use the reference pictures \(.*unsupported\)/);

  // A chosen model; then switched off.
  await call('PUT', '/settings', LOCKED, { options: { image_ref_model: 'flux-3-1-image-edit' } });
  r = await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'Bo and Dee and Ann.' });
  assert.deepEqual([r.json().model, r.json().faces], ['venice:flux-3-1-image-edit', ['Bo', 'Dee', 'Ann Lee']]);
  await call('PUT', '/settings', LOCKED, { options: { image_ref_model: null, picture_refs: 'off' } });
  r = await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'Bo and Dee.' });
  assert.equal(r.json().faces, undefined);
  await call('PUT', '/settings', LOCKED, { options: { picture_refs: null } });

  const models = (await call('GET', '/image-models', UNLOCKED)).json();
  assert.equal(models.refs.models.length, 2);
  assert.deepEqual(models.refs.auto, { normal: 'seedream-v5-5-edit', adult: 'seedream-v5-5-edit' });

  // A one-character chat: the character counts even when not named.
  const solo = (await call('POST', '/chats', LOCKED, { characterId: ids[1] })).json().id;
  r = await call('POST', `/chats/${solo}/pictures`, LOCKED, { prompt: 'A man sleeps by the fire.' });
  assert.deepEqual(r.json().faces, ['Bo']);
});

test('your own reference pictures: for one picture, on a character, and of you', async () => {
  await call('PUT', '/settings', LOCKED, { options: { image_ref_model: 'flux-3-1-image-edit' } });
  const png = PNG.toString('base64');
  const gus = (await call('POST', '/characters', LOCKED, { name: 'Gus', appearance: 'Big.' })).json().id;
  await call('POST', `/characters/${gus}/portrait/upload`, LOCKED, { fileBase64: png });

  // A character's extra pictures: added, relabelled, listed, removed.
  let r = await call('POST', `/characters/${gus}/refs`, LOCKED, { fileBase64: png, label: 'red coat' });
  assert.equal(r.statusCode, 201, r.body);
  const coat = r.json().id;
  const spare = (await call('POST', `/characters/${gus}/refs`, LOCKED, { fileBase64: png })).json().id;
  const third = (await call('POST', `/characters/${gus}/refs`, LOCKED, { fileBase64: png, label: 'x' })).json().id;
  assert.equal((await call('PUT', `/characters/${gus}/refs/${third}`, LOCKED, { label: 'gone soon' })).json().label, 'gone soon');
  assert.equal((await call('DELETE', `/characters/${gus}/refs/${third}`)).statusCode, 204);
  assert.deepEqual((await call('GET', `/characters/${gus}/refs`)).json(), [
    { id: coat, label: 'red coat' },
    { id: spare, label: '' },
  ]);
  assert.equal((await call('POST', `/characters/${gus}/refs`, LOCKED, { fileBase64: Buffer.from('not a picture').toString('base64') })).statusCode, 422);

  // A photo of you.
  r = await call('POST', '/me/photo/upload', LOCKED, { fileBase64: png });
  assert.equal(r.statusCode, 201, r.body);
  let me = (await call('GET', '/me')).json();
  assert.ok(me.photo_id);
  assert.equal(me.photo_made, false);

  // Everything together, most important first: yours, each person's look, then the extras.
  const chat = (await call('POST', '/chats', LOCKED, { characterId: gus })).json().id;
  r = await call('POST', `/chats/${chat}/pictures`, LOCKED, {
    prompt: 'Gus and James by the fire.',
    refs: [{ fileBase64: png, label: 'the old house' }],
  });
  assert.equal(r.statusCode, 201, r.body);
  assert.deepEqual(r.json().faces, ['Gus', 'james']);
  assert.equal(refMade.at(-1)!.refs, 5);
  assert.match(
    refMade.at(-1)!.prompt,
    /^Reference pictures:\n- picture 1: the old house\n- picture 2: Gus\n- picture 3: james\n- picture 4: Gus, red coat\n- picture 5: Gus, another picture of them\n/,
  );
  assert.match(refMade.at(-1)!.prompt, /clothes, a place or an object/);
  assert.equal(r.json().prompt, 'Gus and James by the fire.');

  // "Keep faces the same" off: pictures you add for one picture are still used; nothing else is.
  await call('PUT', '/settings', LOCKED, { options: { picture_refs: 'off' } });
  r = await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'Gus waits.', refs: [{ fileBase64: png, label: 'a lamp' }] });
  assert.equal(refMade.at(-1)!.refs, 4);
  const count = refMade.length;
  r = await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'Gus waits.' });
  assert.equal(refMade.length, count);
  await call('PUT', '/settings', LOCKED, { options: { picture_refs: null } });
  assert.equal((await call('POST', `/chats/${chat}/pictures`, LOCKED, { prompt: 'x', refs: [{ fileBase64: 'aGVsbG8=' }] })).statusCode, 422);

  // Adult pictures also use uploaded pictures: yours, uploaded portraits, and uploaded photos.
  const vex = (await call('POST', '/characters', UNLOCKED, { name: 'Vex', adult: true })).json().id;
  await call('POST', `/characters/${vex}/portrait/upload`, UNLOCKED, { fileBase64: png });
  const adultChat = (await call('POST', '/chats', UNLOCKED, { characterId: vex })).json().id;
  const before = refMade.length;
  r = await call('POST', `/chats/${adultChat}/pictures`, UNLOCKED, { prompt: 'Vex and James.', refs: [{ fileBase64: png, label: 'a dress' }] });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(refMade.length, before + 1);
  assert.equal(refMade.at(-1)!.refs, 3);
  assert.deepEqual(r.json().faces, ['Vex', 'james']);
  assert.equal(r.json().faces_note, undefined);
  r = await call('POST', `/chats/${adultChat}/pictures`, UNLOCKED, { prompt: 'Vex and James.' });
  assert.deepEqual(r.json().faces, ['Vex', 'james']);
  assert.equal(r.json().faces_note, undefined);

  // A picture of you made from your description can be used, also for adult pictures.
  await call('PUT', '/me/appearance', LOCKED, { appearance: '' });
  assert.equal((await call('POST', '/me/photo')).statusCode, 409, 'describe yourself first');
  await call('PUT', '/me/appearance', LOCKED, { appearance: 'Tall, dark hair.' });
  r = await call('POST', '/me/photo');
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().photo_made, true);
  me = (await call('GET', '/me')).json();
  assert.equal(me.photo_made, true);
  r = await call('POST', `/chats/${adultChat}/pictures`, UNLOCKED, { prompt: 'Vex and James.' });
  assert.deepEqual(r.json().faces, ['Vex', 'james']);
  assert.equal(refMade.at(-1)!.adult, true);

  // Removing your picture.
  assert.equal((await call('DELETE', '/me/photo')).statusCode, 204);
  assert.equal((await call('GET', '/me')).json().photo_id, null);
  await call('PUT', '/settings', LOCKED, { options: { image_ref_model: null } });
});

test('autoPickRef: adult uses only uncensored models', () => {
  const list = [
    { id: 'flux-3-1-image-edit', name: 'F', maxImages: 10 },
    { id: 'seedream-v4-edit', name: 'S4', uncensored: true, maxImages: 14 },
    { id: 'seedream-v5-5-edit', name: 'S55', uncensored: true, maxImages: 10 },
  ];
  assert.equal(autoPickRef(true, list), 'seedream-v5-5-edit');
  assert.equal(autoPickRef(true, list.slice(0, 1)), null);
  assert.equal(autoPickRef(false, list.slice(0, 1)), 'flux-3-1-image-edit');
});

test('light, mood and style choices reach the description writer', async () => {
  const r = await call('POST', `/chats/${chatId}/picture-prompt`, LOCKED, { look: { light: 'moonlit', mood: 'tense', style: 'oil' } });
  assert.equal(r.statusCode, 200, r.body);
  const sys = lastWriter!.messages[0].content;
  assert.match(sys, /cool blue moonlight/);
  assert.match(sys, /watchful eyes/);
  assert.match(sys, /End with the visual style: oil painting/);
  assert.equal((await call('POST', `/chats/${chatId}/picture-prompt`, LOCKED, { look: { light: 'strobe' } })).statusCode, 400);
});

test('picture adjustments are saved, listed, reset, and hidden for adult pictures while locked', async () => {
  const edits = { b: 10, c: -5, s: 0, w: 40, crop: 'square', y: 30 };
  const pic = (await call('POST', `/chats/${chatId}/pictures`, LOCKED, { prompt: 'A gate' })).json().id;
  assert.equal((await call('PUT', `/pictures/${pic}/edits`, LOCKED, { edits })).statusCode, 200);
  const listed = async () => (await call('GET', `/chats/${chatId}`)).json().pictures.find((p: any) => p.id === pic);
  assert.deepEqual(JSON.parse((await listed()).edits), edits);
  assert.equal((await call('PUT', `/pictures/${pic}/edits`, LOCKED, { edits: { ...edits, b: 500 } })).statusCode, 400);
  await call('PUT', `/pictures/${pic}/edits`, LOCKED, { edits: null });
  assert.equal((await listed()).edits, null);

  const vesper = (await call('POST', '/characters', UNLOCKED, { name: 'Nyx', adult: true })).json().id;
  const chat = (await call('POST', '/chats', UNLOCKED, { characterId: vesper })).json().id;
  const hidden = (await call('POST', `/chats/${chat}/pictures`, UNLOCKED, { prompt: 'x' })).json().id;
  assert.equal((await call('PUT', `/pictures/${hidden}/edits`, LOCKED, { edits })).statusCode, 404);
  assert.equal((await call('PUT', `/pictures/${hidden}/edits`, UNLOCKED, { edits })).statusCode, 200);
});
