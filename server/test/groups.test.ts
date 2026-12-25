import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { fillPronouns, pronounSet } from '../src/prompt.js';

// Group chats (several characters, each answering as themselves) and personas (who you are).

const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };
let db: Db;
let app: ReturnType<typeof buildApp>;
let james = '';
let stacey = '';
const seen: { messages: { role: string; content: string }[]; model: string }[] = [];
// The fake model answers as whoever it's told to play; asked who speaks next, it names `pick`.
let pick = '';
const fakeModel: Completer = async function* (opts) {
  const msgs = opts.messages as any[];
  seen.push({ messages: msgs, model: opts.model });
  const sys = String(msgs[0]?.content ?? '');
  if (sys.startsWith('You choose who speaks next')) {
    yield pick || 'nobody';
    return;
  }
  const who = /You are playing ([^.]+)\./.exec(sys)?.[1] ?? 'someone';
  yield `(${who} speaks)`;
};
const as = (token: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = LOCKED) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

let ann = '';
let bo = '';
let cy = '';
let groupId = '';

before(async () => {
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/x', defaultModel: 'main/model' });
  for (const [name, pw] of [['james', 'password123'], ['stacey', 'password456']]) {
    await app.inject({ method: 'POST', url: '/auth/setup', payload: { name, password: pw, setupKey: 'k' } });
  }
  james = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
  stacey = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'stacey', password: 'password456' } })).json().token;
  ann = (await as(james, 'POST', '/characters', { name: 'Ann', description: 'A knight.', first_message: 'Halt!' })).json().id;
  bo = (await as(james, 'POST', '/characters', { name: 'Bo', description: 'A bard.' })).json().id;
  cy = (await as(james, 'POST', '/characters', { name: 'Cy', description: 'A cat.' })).json().id;
});
after(async () => {
  await app.close();
  await db.close();
});

const view = async (id = groupId, headers = LOCKED) => (await as(james, 'GET', `/chats/${id}`, undefined, headers)).json();
const speakers = async () => (await view()).messages.filter((m: any) => m.role === 'assistant').map((m: any) => m.content);

test('pronoun macros', () => {
  assert.deepEqual(pronounSet('she/her'), { sub: 'she', obj: 'her', poss: 'her', poss_p: 'hers', ref: 'herself' });
  assert.equal(fillPronouns('{{sub}} waves; {{user.poss}} hat', 'he/him'), 'he waves; his hat');
  assert.equal(fillPronouns('{{obj}}', 'xe/xem/xyr'), 'xem');
  assert.equal(fillPronouns('{{sub}}', ''), 'they');
});

test('a group chat starts with the first opening message, from that member', async () => {
  const r = await as(james, 'POST', '/groups', { characterIds: [ann, bo], turnMode: 'rotate' });
  assert.equal(r.statusCode, 201);
  groupId = r.json().id;
  assert.equal(r.json().mode, 'group');
  assert.equal(r.json().title, 'Ann, Bo');
  const v = await view();
  assert.equal(v.messages[0].content, 'Halt!');
  assert.equal(v.messages[0].speaker_id, ann);
  assert.deepEqual(v.members.map((m: any) => m.name), ['Ann', 'Bo']);
  assert.equal((await as(james, 'POST', '/groups', { characterIds: [ann] })).statusCode, 400);
});

test('taking turns in order, starting after whoever spoke last', async () => {
  await as(james, 'POST', `/chats/${groupId}/messages`, { content: 'Hello everyone', stream: false });
  assert.deepEqual(await speakers(), ['Halt!', '(Bo speaks)']);
  // The prompt is Bo's: Ann's line comes in with her name, Bo writes only as Bo.
  const msgs = seen.at(-1)!.messages;
  assert.match(msgs[0].content, /You are playing Bo\. Write only Bo's next message/);
  assert.match(msgs[0].content, /## Others in the scene\n\n### Ann/);
  assert.equal(msgs[1].content, 'Ann: Halt!');
  assert.match(msgs[2].content, /^james: Hello everyone/);
  // Members can answer each other: ask for the next reply with no message of yours.
  const r = await as(james, 'POST', `/chats/${groupId}/reply`, { stream: false });
  assert.equal(r.statusCode, 201);
  assert.deepEqual(await speakers(), ['Halt!', '(Bo speaks)', '(Ann speaks)']);
  // Ann's own earlier reply is hers (assistant), Bo's comes in by name.
  const annMsgs = seen.at(-1)!.messages;
  assert.deepEqual(annMsgs[1], { role: 'assistant', content: 'Halt!' });
  assert.ok(annMsgs.some((m) => m.content.startsWith('Bo: (Bo speaks)')));
});

test('naming someone gives them the next turn; you can also pick who answers', async () => {
  await as(james, 'PUT', `/chats/${groupId}/turns`, { mode: 'addressed' });
  await as(james, 'POST', `/chats/${groupId}/messages`, { content: 'Ann, what do you think?', stream: false });
  assert.equal((await speakers()).at(-1), '(Ann speaks)');
  await as(james, 'POST', `/chats/${groupId}/messages`, { content: 'Anyone?', stream: false, speakerId: bo });
  assert.equal((await speakers()).at(-1), '(Bo speaks)');
  // Try again keeps the same member.
  const last = (await view()).messages.at(-1);
  const again = await as(james, 'POST', `/chats/${groupId}/regenerate`, { messageId: last.id, stream: false });
  assert.equal(again.json().speaker_id, bo);
});

test("'smart' lets the model pick when nobody is named, and falls back to turns", async () => {
  await as(james, 'PUT', `/chats/${groupId}/turns`, { mode: 'smart' });
  pick = 'Bo';
  await as(james, 'POST', `/chats/${groupId}/messages`, { content: 'Hmm.', stream: false });
  assert.equal((await speakers()).at(-1), '(Bo speaks)');
  pick = 'gibberish';
  await as(james, 'POST', `/chats/${groupId}/messages`, { content: 'Well?', stream: false });
  assert.equal((await speakers()).at(-1), '(Ann speaks)');
  await as(james, 'PUT', `/chats/${groupId}/turns`, { mode: 'rotate' });
});

test('a late joiner only knows what came after, unless they see the whole chat; members have their own model and notes', async () => {
  const members = (await view()).members;
  const r = await as(james, 'PUT', `/chats/${groupId}/members`, {
    members: [
      ...members.map((m: any) => ({ character_id: m.id, muted: m.id === ann })),
      { character_id: cy, model: 'cat/model', instructions: 'Only meows.' },
    ],
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().map((m: any) => m.name), ['Ann', 'Bo', 'Cy']);
  await as(james, 'POST', `/chats/${groupId}/messages`, { content: 'A cat walks in.', stream: false, speakerId: cy });
  const cyPrompt = seen.at(-1)!;
  assert.equal(cyPrompt.model, 'cat/model');
  assert.match(cyPrompt.messages[0].content, /## For Cy in this chat\nOnly meows\./);
  // Only the opening and what came after Cy joined.
  const history = cyPrompt.messages.slice(1).map((m) => m.content);
  assert.equal(history[0], 'Ann: Halt!');
  assert.ok(!history.some((h) => h.includes('Hello everyone')));
  assert.ok(history.some((h) => h.startsWith('james: A cat walks in.')));

  // Ann is muted: turns skip her.
  await as(james, 'POST', `/chats/${groupId}/reply`, { stream: false });
  await as(james, 'POST', `/chats/${groupId}/reply`, { stream: false });
  assert.ok(!(await speakers()).slice(-2).includes('(Ann speaks)'));

  // Seeing everything: the whole chat.
  await as(james, 'PUT', `/chats/${groupId}/members`, { members: [{ character_id: bo }, { character_id: cy, sees_all: true }] });
  await as(james, 'POST', `/chats/${groupId}/reply`, { stream: false, speakerId: cy });
  assert.ok(seen.at(-1)!.messages.some((m) => m.content.includes('Hello everyone')));
});

test('group chats are private, and adult members make (and keep) them adult', async () => {
  assert.equal((await as(stacey, 'GET', `/chats/${groupId}`)).statusCode, 404);
  const vel = (await as(james, 'POST', '/characters', { name: 'Vel', adult: true }, UNLOCKED)).json().id;
  // Locked: can't make an adult group, or add an adult member.
  assert.equal((await as(james, 'POST', '/groups', { characterIds: [ann, vel] })).statusCode, 404);
  assert.equal((await as(james, 'PUT', `/chats/${groupId}/members`, { members: [{ character_id: bo }, { character_id: vel }] })).statusCode, 404);
  const adultGroup = (await as(james, 'POST', '/groups', { characterIds: [ann, vel] }, UNLOCKED)).json();
  assert.equal(adultGroup.adult, true);
  for (const [method, url, payload] of [
    ['GET', `/chats/${adultGroup.id}`],
    ['PUT', `/chats/${adultGroup.id}/members`, { members: [{ character_id: ann }] }],
    ['PUT', `/chats/${adultGroup.id}/turns`, { mode: 'rotate' }],
    ['POST', `/chats/${adultGroup.id}/reply`, { stream: false }],
  ] as const) {
    assert.equal((await as(james, method, url, payload)).statusCode, 404, `${method} ${url}`);
  }
  await as(james, 'POST', `/chats/${adultGroup.id}/reply`, { stream: false, speakerId: vel }, UNLOCKED);
  assert.equal(seen.at(-1)!.model, 'adult/x');
  // A member turned adult later makes the group adult.
  const plain = (await as(james, 'POST', '/groups', { characterIds: [ann, bo] })).json();
  const boRow = (await as(james, 'GET', `/characters/${bo}`)).json();
  await as(james, 'PUT', `/characters/${bo}`, { ...boRow, adult: true }, UNLOCKED);
  assert.equal((await as(james, 'GET', `/chats/${plain.id}`)).statusCode, 404);
});

// ---------- personas ----------

let persona = '';

test('personas: your default persona is who you are in the story', async () => {
  const solo = (await as(james, 'POST', '/chats', { characterId: ann })).json().id;
  const p = await as(james, 'POST', '/personas', {
    name: 'Jim',
    ai_name: 'Sir James',
    pronouns: 'he/him',
    appearance: 'Tall, red cloak.',
    personality: 'Brave and silly.',
    is_default: true,
  });
  assert.equal(p.statusCode, 201);
  persona = p.json().id;
  await as(james, 'POST', `/chats/${solo}/messages`, { content: 'I bow to {{char}}.', stream: false });
  const sys = seen.at(-1)!.messages[0].content;
  assert.match(sys, /with Sir James/);
  assert.match(sys, /## Who Sir James is\n### Sir James\nPronouns: he\/him\nAppearance: Tall, red cloak\./);
  // Names shown in the app use the persona's display name.
  assert.equal((await as(james, 'GET', `/chats/${solo}`)).json().persona_names[Object.keys((await as(james, 'GET', `/chats/${solo}`)).json().persona_names)[0]], 'Jim');
  // Stacey can't see or use his personas.
  assert.deepEqual((await as(stacey, 'GET', '/personas')).json(), []);
  assert.equal((await as(stacey, 'PUT', `/personas/${persona}`, { name: 'x' })).statusCode, 404);
});

test('a temporary persona for one chat, which can be kept', async () => {
  const solo = (await as(james, 'POST', '/chats', { characterId: cy })).json().id;
  const t = await as(james, 'POST', '/personas', { name: 'Mouse', pronouns: 'she/her', chat_id: solo });
  assert.equal(t.statusCode, 201);
  assert.equal((await as(james, 'GET', `/chats/${solo}/persona`)).json().persona.name, 'Mouse');
  assert.ok(!(await as(james, 'GET', '/personas')).json().some((p: any) => p.name === 'Mouse'));
  await as(james, 'POST', `/chats/${solo}/messages`, { content: 'Squeak, {{sub}} says.', stream: false });
  assert.match(seen.at(-1)!.messages.at(-1)!.content, /Squeak, she says\./);
  // Elsewhere, the default persona still applies.
  const other = (await as(james, 'POST', '/chats', { characterId: cy })).json().id;
  assert.equal((await as(james, 'GET', `/chats/${other}/persona`)).json().persona.name, 'Jim');
  // A temporary persona can't be used in another chat until it's kept.
  assert.equal((await as(james, 'PUT', `/chats/${other}/persona`, { persona_id: t.json().id })).statusCode, 404);
  await as(james, 'POST', `/personas/${t.json().id}/keep`);
  assert.ok((await as(james, 'GET', '/personas')).json().some((p: any) => p.name === 'Mouse'));
  assert.equal((await as(james, 'PUT', `/chats/${other}/persona`, { persona_id: t.json().id })).statusCode, 200);
  // Back to the default.
  assert.equal((await as(james, 'PUT', `/chats/${other}/persona`, { persona_id: null })).json().persona.name, 'Jim');
});

test("a persona's lorebooks come along", async () => {
  const book = (await as(james, 'POST', '/lorebooks', { name: 'My past', entries: [{ title: 'Scar', keys: ['scar'], content: 'Jim got the scar from a dragon.' }] })).json().id;
  const p = (await as(james, 'GET', '/personas')).json().find((x: any) => x.id === persona);
  await as(james, 'PUT', `/personas/${persona}`, { ...p, lorebook_ids: [book] });
  const solo = (await as(james, 'POST', '/chats', { characterId: ann })).json().id;
  await as(james, 'POST', `/chats/${solo}/messages`, { content: 'Look at my scar.', stream: false });
  assert.match(seen.at(-1)!.messages[0].content, /Jim got the scar from a dragon\./);
});

test('adult personas: hidden while locked, never used in a normal chat', async () => {
  assert.equal((await as(james, 'POST', '/personas', { name: 'Night', adult: true })).statusCode, 403);
  const night = (await as(james, 'POST', '/personas', { name: 'Night', adult: true, appearance: 'Secret look.' }, UNLOCKED)).json().id;
  assert.ok(!(await as(james, 'GET', '/personas')).json().some((p: any) => p.id === night));
  assert.equal((await as(james, 'PUT', `/personas/${night}`, { name: 'x' })).statusCode, 404);
  assert.equal((await as(james, 'DELETE', `/personas/${night}`)).statusCode, 404);
  const solo = (await as(james, 'POST', '/chats', { characterId: ann })).json().id;
  assert.equal((await as(james, 'PUT', `/chats/${solo}/persona`, { persona_id: night }, UNLOCKED)).statusCode, 400);
  // Made the default, it's still not used in a normal chat.
  await as(james, 'PUT', `/personas/${night}`, { name: 'Night', adult: true, appearance: 'Secret look.', is_default: true }, UNLOCKED);
  await as(james, 'POST', `/chats/${solo}/messages`, { content: 'hi', stream: false });
  assert.doesNotMatch(seen.at(-1)!.messages[0].content, /Secret look/);
});

test('a group starts with the first character opening lines, other openings as versions', async () => {
  const dee = (await as(james, 'POST', '/characters', { name: 'Dee', description: 'A guard.', first_message: 'Who goes there?', alternate_greetings: ['Back again?'] })).json().id;
  const made = await as(james, 'POST', '/groups', { characterIds: [dee, cy] });
  assert.equal(made.statusCode, 201, made.body);
  const v = await view(made.json().id);
  assert.equal(v.messages.length, 1);
  assert.equal(v.messages[0].content, 'Who goes there?');
  assert.equal(v.messages[0].speaker_id, dee);
  assert.equal(v.messages[0].branch_count, 2);
});
