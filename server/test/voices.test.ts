import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import { echoCompleter } from '../src/llm.js';
import { parseVoice, type VoiceService } from '../src/voices.js';

// Fake voice services that record what they were asked.
const spoken: { service: string; key: string; voice: string; text: string; model?: string }[] = [];
const fakeEleven: VoiceService = {
  list: async (key) => {
    if (key === 'bad') throw new Error('ElevenLabs error 401: the API key was refused.');
    return [{ id: 'elevenlabs:abc', name: 'Rachel', group: 'ElevenLabs' }];
  },
  speak: async (key, voice, text, opts) => {
    spoken.push({ service: 'elevenlabs', key, voice, text, model: opts.elevenlabsModel });
    return { audio: Buffer.from(`MP3:${voice}:${text}`), contentType: 'audio/mpeg' };
  },
};
const fakeVenice: VoiceService = {
  list: async () => [{ id: 'venice:tts-kokoro:af_sky', name: 'af_sky', group: 'Venice · Kokoro' }],
  speak: async (key, voice, text) => {
    spoken.push({ service: 'venice', key, voice, text });
    return { audio: Buffer.from(`WAV:${voice}`), contentType: 'audio/wav' };
  },
};

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const call = (method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}` }, payload: payload as any });

before(async () => {
  db = await openDb();
  app = buildApp({
    db,
    completer: echoCompleter,
    setupKey: 'k',
    keys: { venice: 'venice-key-from-file-0001' },
    voiceServices: { elevenlabs: fakeEleven, venice: fakeVenice },
    mediaDir: mkdtempSync(join(tmpdir(), 'media-')),
  });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

test('voice ids say which service they belong to', () => {
  assert.deepEqual(parseVoice('elevenlabs:abc'), { provider: 'elevenlabs', rest: 'abc' });
  assert.deepEqual(parseVoice('venice:tts-kokoro:af_sky'), { provider: 'venice', rest: 'tts-kokoro:af_sky' });
  assert.equal(parseVoice('com.apple.voice.premium.en-US.Zoe'), null);
});

test('only services with a key list their voices', async () => {
  const v = (await call('GET', '/voices')).json();
  assert.deepEqual(v.elevenlabs, { configured: false, voices: [] });
  assert.equal(v.venice.configured, true);
  assert.equal(v.venice.voices[0].id, 'venice:tts-kokoro:af_sky');
});

test('adding a key in Settings shows that service\'s voices, and a bad key reports why', async () => {
  let s = (await call('PUT', '/settings', { keys: { elevenlabs: 'bad' } })).json();
  assert.equal(s.keys.elevenlabs.set, true);
  let v = (await call('GET', '/voices')).json();
  assert.match(v.elevenlabs.error, /refused/);

  s = (await call('PUT', '/settings', { keys: { elevenlabs: 'el-good-key-12345678' } })).json();
  assert.equal(s.keys.elevenlabs.hint, 'el-goo…5678');
  v = (await call('GET', '/voices')).json();
  assert.equal(v.elevenlabs.voices[0].name, 'Rachel');
  assert.ok(!JSON.stringify(v).includes('el-good-key'), 'keys never sent to the app');
});

test('speech comes back as audio, made with the right key, voice and model', async () => {
  const r = await call('POST', '/tts', { voice: 'elevenlabs:abc', text: 'Hello there.' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'audio/mpeg');
  assert.equal(r.body, 'MP3:abc:Hello there.');
  assert.deepEqual(spoken.at(-1), {
    service: 'elevenlabs',
    key: 'el-good-key-12345678',
    voice: 'abc',
    text: 'Hello there.',
    model: 'eleven_multilingual_v2',
  });

  const w = await call('POST', '/tts', { voice: 'venice:tts-kokoro:af_sky', text: 'Hi.' });
  assert.equal(w.headers['content-type'], 'audio/wav');
  assert.equal(spoken.at(-1)!.key, 'venice-key-from-file-0001');
  assert.equal(spoken.at(-1)!.voice, 'tts-kokoro:af_sky');
});

test('the same words in the same voice are only paid for once', async () => {
  const before = spoken.length;
  const a = await call('POST', '/tts', { voice: 'elevenlabs:abc', text: 'Say it twice.' });
  const b = await call('POST', '/tts', { voice: 'elevenlabs:abc', text: 'Say it twice.' });
  assert.equal(a.headers['x-cache'], 'miss');
  assert.equal(b.headers['x-cache'], 'hit');
  assert.equal(b.body, a.body);
  assert.equal(spoken.length, before + 1);
});

test('the app can get a signed address for the audio, to play it by itself', async () => {
  const before = spoken.length;
  const a = await call('POST', '/tts', { voice: 'elevenlabs:abc', text: 'Play me by address.', link: true });
  assert.equal(a.statusCode, 200, a.body);
  const url = a.json().url as string;
  assert.match(url, /^\/media\/tts\/[0-9a-f]{64}\?until=\d+&sig=/);
  const audio = await app.inject({ method: 'GET', url });
  assert.equal(audio.statusCode, 200);
  assert.match(audio.headers['content-type'] as string, /^audio\//);
  assert.equal(audio.headers['accept-ranges'], 'bytes');
  const plain = await call('POST', '/tts', { voice: 'elevenlabs:abc', text: 'Play me by address.' });
  assert.deepEqual(audio.rawPayload, plain.rawPayload);
  assert.equal(plain.headers['x-cache'], 'hit');
  assert.equal(spoken.length, before + 1, 'made once');
  const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=0-1' } });
  assert.equal(part.statusCode, 206);
  assert.equal((await app.inject({ method: 'GET', url: url.replace(/sig=.*/, 'sig=nope') })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/media/tts/../../etc?until=1&sig=x' })).statusCode, 404);
});

test('changing the ElevenLabs model makes new audio', async () => {
  const s = (await call('PUT', '/settings', { options: { elevenlabs_model: 'eleven_flash_v2_5' } })).json();
  assert.equal(s.options.elevenlabs_model, 'eleven_flash_v2_5');
  await call('POST', '/tts', { voice: 'elevenlabs:abc', text: 'Say it twice.' });
  assert.equal(spoken.at(-1)!.model, 'eleven_flash_v2_5');
});

test('device voices, missing keys and logged-out requests are refused', async () => {
  assert.equal((await call('POST', '/tts', { voice: 'com.apple.Zoe', text: 'x' })).statusCode, 400);
  await call('PUT', '/settings', { keys: { elevenlabs: null } });
  const r = await call('POST', '/tts', { voice: 'elevenlabs:abc', text: 'x' });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /ElevenLabs key/);
  assert.equal((await app.inject({ method: 'POST', url: '/tts', payload: { voice: 'venice:a:b', text: 'x' } })).statusCode, 401);
});
