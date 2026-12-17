import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { extractDeviceTags, parseDeviceTag, withDeviceTags } from '../src/device.js';

test('device tags: levels, times, stop and patterns', () => {
  assert.deepEqual(parseDeviceTag('4'), { kind: 'level', level: 4 });
  assert.deepEqual(parseDeviceTag('5 20s'), { kind: 'level', level: 5, seconds: 20 });
  assert.deepEqual(parseDeviceTag('level 3 for 2m'), { kind: 'level', level: 3, seconds: 120 });
  assert.deepEqual(parseDeviceTag('stop'), { kind: 'stop' });
  assert.deepEqual(parseDeviceTag('OFF'), { kind: 'stop' });
  assert.deepEqual(parseDeviceTag('0'), { kind: 'stop' });
  assert.deepEqual(parseDeviceTag('pattern Waves'), { kind: 'pattern', name: 'Waves' });
  assert.deepEqual(parseDeviceTag('pattern "Slow Burn" 45s'), { kind: 'pattern', name: 'Slow Burn', seconds: 45 });
  assert.equal(parseDeviceTag('dance'), null);
});

test('device tags never go above 7 or hold longer than 10 minutes', () => {
  assert.deepEqual(parseDeviceTag('12'), { kind: 'level', level: 7 });
  assert.deepEqual(parseDeviceTag('3 90m'), { kind: 'level', level: 3, seconds: 600 });
});

test('tags come out of the text and go back in at the same places', () => {
  const raw = 'She smiles. [[device 2]] "Ready?"\n\n[[Device: 6 10s]]\n\nShe leans in. [[device stop]]';
  const { text, actions } = extractDeviceTags(raw);
  assert.equal(text, 'She smiles. "Ready?"\n\nShe leans in.');
  assert.deepEqual(
    actions.map(({ at, ...a }) => a),
    [{ kind: 'level', level: 2 }, { kind: 'level', level: 6, seconds: 10 }, { kind: 'stop' }],
  );
  assert.equal(text.slice(0, actions[0].at), 'She smiles. ');
  const back = withDeviceTags(text, actions);
  assert.match(back, /^She smiles\. \[\[device 2\]\] /);
  assert.match(back, /\[\[device 6 10s\]\]/);
  assert.match(back, /\[\[device stop\]\]$/);
  // No tags: untouched.
  assert.deepEqual(extractDeviceTags('Just  words.\n'), { text: 'Just  words.\n', actions: [] });
});

// ---- through the server ----
let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const prompts: string[] = [];
let nextReply = 'ok';

const fakeModel: Completer = async function* ({ messages }) {
  prompts.push(messages.map((m) => `${m.role}: ${m.content}`).join('\n---\n'));
  // Stream it in small pieces so a tag is split across pieces, like a real model.
  for (let i = 0; i < nextReply.length; i += 5) yield nextReply.slice(i, i + 5);
};

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
const call = (method: string, url: string, headers: Record<string, string> = LOCKED, payload?: unknown) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/model-x' });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  await app.close();
  await db.close();
});

test('the remote is off by default, and the AI only hears about it when switched on', async () => {
  const ch = (await call('POST', '/characters', UNLOCKED, { name: 'Vesper', adult: true })).json();
  const chat = (await call('POST', '/chats', UNLOCKED, { characterId: ch.id })).json();
  assert.equal(chat.device_enabled, false);

  await call('POST', `/chats/${chat.id}/messages`, UNLOCKED, { content: 'hi', stream: false, devicePatterns: ['Waves'] });
  assert.doesNotMatch(prompts.at(-1)!, /remote device/i);

  const on = await call('PUT', `/chats/${chat.id}/device`, UNLOCKED, { on: true });
  assert.equal(on.statusCode, 200);
  assert.equal(on.json().device_enabled, true);

  nextReply = 'She grins. [[device 3]] "Hold still." [[device 5 20s]]';
  const r = await call('POST', `/chats/${chat.id}/messages`, UNLOCKED, {
    content: 'go on',
    stream: false,
    devicePatterns: ['Waves', 'Tease [[x]]', 42],
  });
  assert.equal(r.statusCode, 201);
  const last = prompts.at(-1)!;
  assert.match(last, /## The remote device/);
  assert.match(last, /\[\[device pattern NAME\]\].*Waves, Tease x/);

  // Saved without the tags; the actions are kept beside the text.
  const saved = r.json();
  assert.equal(saved.content, 'She grins. "Hold still."');
  assert.deepEqual(saved.device.map((a: any) => a.level), [3, 5]);

  // Next turn: the AI sees its own earlier tags.
  nextReply = 'ok';
  await call('POST', `/chats/${chat.id}/messages`, UNLOCKED, { content: 'more', stream: false });
  assert.match(prompts.at(-1)!, /She grins\. \[\[device 3\]\] "Hold still\." \[\[device 5 20s\]\]/);

  // Switched off: no instructions, and old tags aren't shown to it either.
  await call('PUT', `/chats/${chat.id}/device`, UNLOCKED, { on: false });
  await call('POST', `/chats/${chat.id}/messages`, UNLOCKED, { content: 'again', stream: false });
  assert.doesNotMatch(prompts.at(-1)!, /remote device|\[\[device/i);
});

test('stray tags are taken out even with the remote off, and streamed replies are saved clean', async () => {
  const ch = (await call('POST', '/characters', LOCKED, { name: 'Pip' })).json();
  const chat = (await call('POST', '/chats', LOCKED, { characterId: ch.id })).json();
  nextReply = 'Hello there. [[device 4]]';
  const r = await call('POST', `/chats/${chat.id}/messages`, LOCKED, { content: 'hi' });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /"done":true/);
  const done = r.body.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).find((e) => e.done);
  assert.equal(done.message.content, 'Hello there.');
  const view = (await call('GET', `/chats/${chat.id}`, LOCKED)).json();
  assert.equal(view.messages.at(-1).content, 'Hello there.');
});

test('the remote switch on an adult chat is hidden while locked', async () => {
  const ch = (await call('POST', '/characters', UNLOCKED, { name: 'Nyx', adult: true })).json();
  const chat = (await call('POST', '/chats', UNLOCKED, { characterId: ch.id })).json();
  assert.equal((await call('PUT', `/chats/${chat.id}/device`, LOCKED, { on: true })).statusCode, 404);
  assert.equal((await call('PUT', `/chats/${chat.id}/device`, UNLOCKED, { on: 'yes' })).statusCode, 400);
});

test('the device reminder follows the newest message and says what the device is doing', async () => {
  const { buildPrompt } = await import('../src/prompt.js');
  const { deviceState } = await import('../src/device.js');
  assert.equal(deviceState([]), 'off');
  assert.equal(deviceState([[{ kind: 'level', level: 3, at: 0 }], null]), 'level 3');
  assert.equal(deviceState([[{ kind: 'level', level: 3, at: 0 }, { kind: 'stop', at: 5 }]]), 'off');
  const msg = (id: string, role: 'user' | 'assistant', content: string, device?: any) =>
    ({ id, chat_id: 'c', parent_id: null, role, content, device, created_at: '' }) as any;
  const base = { cast: [], scenario: null, lore: [], rulebook: null, aiDice: null, memories: [], playerName: 'Sam', players: ['Sam'] } as any;
  const path = [msg('1', 'user', 'Hi'), msg('2', 'assistant', 'Hello.', [{ kind: 'level', level: 4, at: 0 }]), msg('3', 'user', 'More')];
  const out = buildPrompt({ ...base, path, device: { patterns: [], use: 'always' } });
  const last = out[out.length - 1];
  assert.equal(last.role, 'user');
  assert.match(last.content, /^More\n\n\(\(Remote reminder: .*currently level 4\. Put at least one device tag in every reply/);
  assert.match(out[0].content, /at least one device tag in every reply/);
  // Off: no reminder.
  assert.doesNotMatch(buildPrompt({ ...base, path }).at(-1)!.content, /Remote reminder/);
});

test('stories get the device instructions and reminder too', async () => {
  const { buildStoryPrompt } = await import('../src/story.js');
  const msg = (id: string, role: 'user' | 'assistant', content: string, device?: any) =>
    ({ id, chat_id: 'c', parent_id: null, role, content, device, created_at: '' }) as any;
  const opts = {
    title: 'T',
    options: { premise: '', outline: '', pov: 'third', tense: 'past', length: 'medium', chapters: 10, style: '', focus: '' },
    cast: [],
    memories: [],
    authors: ['Sam'],
    path: [msg('1', 'user', '[continue]'), msg('2', 'assistant', 'It began.', [{ kind: 'level', level: 2, at: 4 }]), msg('3', 'user', 'Go on')],
  } as any;
  const on = buildStoryPrompt({ ...opts, device: { patterns: ['Waves'], use: 'often' } });
  assert.match(on[0].content, /\[\[device pattern NAME\]\].*Waves/);
  assert.match(on[0].content, /one exception to "write only story text"/);
  assert.match(on[2].content, /It \[\[device 2\]\] began\.|It began\. \[\[device 2\]\]|\[\[device 2\]\]/);
  assert.match(on.at(-1)!.content, /Remote reminder: .*currently level 2/);
  const off = buildStoryPrompt(opts);
  assert.doesNotMatch(off[0].content, /remote device/i);
  assert.doesNotMatch(off.at(-1)!.content, /Remote reminder/);
});

test('nonstop mode: the AI is told never to switch it off, in chats and stories', async () => {
  const { buildPrompt } = await import('../src/prompt.js');
  const { buildStoryPrompt } = await import('../src/story.js');
  const { deviceState, deviceInstructions } = await import('../src/device.js');
  const text = deviceInstructions('Sam', ['Waves'], 'nonstop');
  assert.match(text, /never use \[\[device stop\]\]/);
  assert.doesNotMatch(text, /- \[\[device stop\]\] switches it off/);
  assert.doesNotMatch(text, /Add a time/);
  assert.match(text, /\[\[device pattern NAME\]\].*Waves/);
  // A timed tag doesn't mean it switched off, and an old stop reads as level 1.
  assert.equal(deviceState([[{ kind: 'level', level: 5, seconds: 20, at: 0 }]], true), 'level 5');
  assert.equal(deviceState([[{ kind: 'stop', at: 0 }]], true), 'level 1');

  const msg = (id: string, role: 'user' | 'assistant', content: string, device?: any) =>
    ({ id, chat_id: 'c', parent_id: null, role, content, device, created_at: '' }) as any;
  const base = { cast: [], scenario: null, lore: [], rulebook: null, aiDice: null, memories: [], playerName: 'Sam', players: ['Sam'] } as any;
  const chat = buildPrompt({ ...base, path: [msg('1', 'user', 'Hi')], device: { patterns: [], use: 'nonstop' } });
  assert.match(chat.at(-1)!.content, /Remote reminder: .*not started yet\. The device stays on the whole time/);
  const story = buildStoryPrompt({
    title: 'T',
    options: { premise: '', outline: '', pov: 'third', tense: 'past', length: 'medium', chapters: 10, style: '', focus: '' },
    cast: [],
    memories: [],
    authors: ['Sam'],
    path: [msg('1', 'user', 'Go')],
    device: { patterns: [], use: 'nonstop' },
  } as any);
  assert.match(story[0].content, /never use \[\[device stop\]\]/);
  assert.match(story.at(-1)!.content, /The device stays on the whole time/);
});

test('a chat can be set to nonstop', async () => {
  const ch = (await call('POST', '/characters', LOCKED, { name: 'Rook' })).json();
  const chat = (await call('POST', '/chats', LOCKED, { characterId: ch.id })).json();
  const r = await call('PUT', `/chats/${chat.id}/device`, LOCKED, { on: true, use: 'nonstop' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().device_use, 'nonstop');
  assert.equal((await call('PUT', `/chats/${chat.id}/device`, LOCKED, { use: 'forever' })).statusCode, 400);
});
