import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import type { Completer } from '../src/llm.js';
import { parseCard } from '../src/cards.js';
import { parseYaml } from '../src/yaml.js';
import { placeholderPng, readPngTextChunks, writePngText } from '../src/png.js';
import { readZip, writeZip } from '../src/zip.js';
import { crc32 } from '../src/zip.js';

// The character library: card formats in and out, tags, folders, favourites, search,
// version history, bulk import with a preview, and the adult lock on all of it.

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');
const LOCKED = {};
const UNLOCKED = { 'x-adult-unlocked': '1' };

let db: Db;
let app: ReturnType<typeof buildApp>;
let media = '';
let james = '';
let stacey = '';
const prompts: string[] = [];
const fakeModel: Completer = async function* ({ messages }) {
  prompts.push(String((messages as any)[0].content));
  yield 'ok';
};

const as = (token: string, method: string, url: string, payload?: unknown, headers: Record<string, string> = LOCKED) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  media = mkdtempSync(join(tmpdir(), 'story-cardlib-'));
  db = await openDb();
  app = buildApp({ db, completer: fakeModel, setupKey: 'k', adultModel: 'adult/x', mediaDir: media });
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

// ---------- formats ----------

const V2 = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'Mira',
    description: 'A lighthouse keeper.',
    personality: 'Calm',
    scenario: 'A storm.',
    first_mes: 'Come in out of the rain.',
    mes_example: '{{char}}: Tea?',
    alternate_greetings: ['You again!', 'The lamp is out.'],
    tags: ['Fantasy', 'fantasy', 'Sea'],
    creator: 'someone',
    creator_notes: 'Be kind.',
    character_book: { entries: [{ keys: ['lamp'], content: 'The lamp never goes out.', name: 'Lamp' }] },
    extensions: { some_app: { keep: true } },
    future_field: 42,
  },
};

function iTXt(key: string, text: string) {
  const data = Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0, 1, 0, 0, 0]), deflateSync(Buffer.from(text))]);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write('iTXt', 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

test('Tavern V2 JSON: greetings, tags, lorebook and the original kept', () => {
  const c = parseCard(Buffer.from(JSON.stringify(V2)));
  assert.equal(c.name, 'Mira');
  assert.deepEqual(c.alternate_greetings, ['You again!', 'The lamp is out.']);
  assert.deepEqual(c.tags, ['Fantasy', 'Sea']);
  assert.equal(c.creator_notes, 'Be kind.');
  assert.equal(c.lorebook?.entries.length, 1);
  assert.match(c.format, /V2 \(JSON\)/);
  assert.equal((c.original?.card as any).data.future_field, 42);
});

test('V3 PNG in a compressed international chunk', () => {
  const v3 = { spec: 'chara_card_v3', data: { ...V2.data, name: 'Mira Three' } };
  const plain = placeholderPng('x', 4, 4);
  const iend = plain.length - 12;
  const png = Buffer.concat([plain.subarray(0, iend), iTXt('ccv3', b64(v3)), plain.subarray(iend)]);
  const c = parseCard(png);
  assert.equal(c.name, 'Mira Three');
  assert.match(c.format, /V3 \(PNG\)/);
  assert.ok(c.picture);
});

test('Pygmalion, text-generation-webui YAML and Agnai files', () => {
  const pyg = parseCard(Buffer.from(JSON.stringify({ char_name: 'Bob', char_persona: 'A baker.', char_greeting: 'Bread?', world_scenario: 'A shop.' })));
  assert.equal(pyg.name, 'Bob');
  assert.equal(pyg.description, 'A baker.');
  assert.equal(pyg.first_message, 'Bread?');
  assert.match(pyg.format, /Pygmalion/);

  const yaml = 'name: "Chiharu"\ngreeting: |-\n  *She waves.*\n  Hi!\ncontext: |-\n  Chiharu likes computers.\n  <START>\n  {{user}}: Hey\n  {{char}}: Hello!\n';
  const oob = parseCard(Buffer.from(yaml), 'chiharu.yaml');
  assert.equal(oob.name, 'Chiharu');
  assert.equal(oob.first_message, '*She waves.*\nHi!');
  assert.equal(oob.description, 'Chiharu likes computers.');
  assert.match(oob.example_dialogue, /^<START>/);

  assert.deepEqual(parseYaml("a: 'it''s'\nb: plain text # note\nc: >-\n  one\n  two\n\n  three\n"), { a: "it's", b: 'plain text', c: 'one two\nthree' });

  const ag = parseCard(
    Buffer.from(
      JSON.stringify({
        kind: 'character',
        name: 'Ash',
        persona: { kind: 'wpp', attributes: { mind: ['brave', 'loud'], body: ['tall'] } },
        greeting: 'Hey.',
        description: 'Made for fun.',
        tags: ['adventure'],
      }),
    ),
  );
  assert.equal(ag.name, 'Ash');
  assert.equal(ag.description, 'mind: brave, loud\nbody: tall');
  assert.equal(ag.creator_notes, 'Made for fun.');
  assert.equal(ag.format, 'Agnai character');
});

test('Backyard AI and RisuAI archives, with their pictures', () => {
  const pic = placeholderPng('pic', 2, 2);
  const byaf = writeZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, characters: ['characters/c1/character.json'], scenarios: ['scenarios/s1.json'], author: { name: 'Ann' } })) },
    {
      name: 'characters/c1/character.json',
      data: Buffer.from(JSON.stringify({ name: 'kit', displayName: 'Kit', persona: '{character} is a fox who teases {user}.', isNSFW: false, loreItems: [{ key: 'den', value: 'A cosy den.' }], images: [{ path: 'images/kit.png' }] })),
    },
    { name: 'characters/c1/images/kit.png', data: pic },
    { name: 'scenarios/s1.json', data: Buffer.from(JSON.stringify({ narrative: 'A forest.', firstMessages: [{ text: 'Hi {user}!' }, { text: 'Oh, you.' }], exampleMessages: [{ text: '#{user}: hi\n#{character}: hey' }] })) },
  ]);
  assert.equal(readZip(byaf).size, 4);
  const kit = parseCard(byaf);
  assert.equal(kit.name, 'Kit');
  assert.equal(kit.description, '{{char}} is a fox who teases {{user}}.');
  assert.equal(kit.first_message, 'Hi {{user}}!');
  assert.deepEqual(kit.alternate_greetings, ['Oh, you.']);
  assert.equal(kit.example_dialogue, '{{user}}: hi\n{{char}}: hey');
  assert.equal(kit.lorebook?.entries[0].content, 'A cosy den.');
  assert.equal(kit.picture, pic.toString('base64'));
  assert.equal(kit.format, 'Backyard AI archive');

  const charx = writeZip([
    { name: 'card.json', data: Buffer.from(JSON.stringify({ spec: 'chara_card_v3', data: { name: 'Rin', description: 'x', assets: [{ type: 'icon', name: 'main', uri: 'embeded://assets/icon/main.png' }] } })) },
    { name: 'assets/icon/main.png', data: pic },
  ]);
  const rin = parseCard(charx);
  assert.equal(rin.name, 'Rin');
  assert.equal(rin.picture, pic.toString('base64'));
});

test('a card that is not a card says so', () => {
  assert.throws(() => parseCard(Buffer.from('just some words')), /not a character card/);
  assert.throws(() => parseCard(writeZip([{ name: 'x.txt', data: Buffer.from('x') }])), /no character card/);
});

// ---------- import, preview and export ----------

let mira = '';

test('import preview: new, duplicate and same-name cards; nothing saved', async () => {
  let r = await as(james, 'POST', '/characters/import-check', { fileBase64: b64(V2), fileName: 'mira.json' });
  assert.equal(r.json().status, 'new');
  assert.equal(r.json().greetings, 3);
  assert.equal(r.json().lorebook_entries, 1);
  assert.equal((await as(james, 'GET', '/characters')).json().length, 0);

  r = await as(james, 'POST', '/characters/import-save', { fileBase64: b64(V2), fileName: 'mira.json', tagMode: 'all', folder: 'Sea folk' });
  assert.equal(r.statusCode, 201);
  mira = r.json().character.id;
  assert.deepEqual(r.json().character.tags, ['Fantasy', 'Sea']);
  assert.equal(r.json().character.folder, 'Sea folk');
  assert.equal(r.json().character.has_original, true);
  assert.equal(r.json().character.lorebook_ids.length, 1);

  assert.equal((await as(james, 'POST', '/characters/import-check', { fileBase64: b64(V2) })).json().status, 'duplicate');
  const changed = { ...V2, data: { ...V2.data, description: 'Someone else entirely.' } };
  const m = (await as(james, 'POST', '/characters/import-check', { fileBase64: b64(changed) })).json();
  assert.equal(m.status, 'match');
  assert.equal(m.match.id, mira);
  // Stacey's library is her own: for her it's new.
  assert.equal((await as(stacey, 'POST', '/characters/import-check', { fileBase64: b64(V2) })).json().status, 'new');
  assert.equal((await as(james, 'POST', '/characters/import-check', { fileBase64: Buffer.from('nope').toString('base64') })).json().status, 'error');
});

test('importing only some tags', async () => {
  const card = { ...V2, data: { ...V2.data, name: 'Tagger', tags: ['Sea', 'Brand new', 'Other'] } };
  let r = await as(james, 'POST', '/characters/import-save', { fileBase64: b64(card), tagMode: 'existing' });
  assert.deepEqual(r.json().character.tags, ['Sea']);
  r = await as(james, 'POST', '/characters/import-save', { fileBase64: b64(card), tagMode: 'custom', keepTags: ['other'] });
  assert.deepEqual(r.json().character.tags, ['Other']);
  r = await as(james, 'POST', '/characters/import-save', { fileBase64: b64(card), tagMode: 'none' });
  assert.deepEqual(r.json().character.tags, []);
});

test('export keeps what this app does not use, and reads back the same', async () => {
  const json = await as(james, 'GET', `/characters/${mira}/export?format=json`);
  assert.equal(json.statusCode, 200);
  assert.match(String(json.headers['content-disposition']), /Mira\.json/);
  const card = json.json();
  assert.equal(card.spec, 'chara_card_v2');
  assert.equal(card.data.future_field, 42);
  assert.deepEqual(card.data.extensions.some_app, { keep: true });
  assert.equal(card.first_mes, 'Come in out of the rain.'); // the V1 copy for older apps
  assert.equal(card.data.character_book.entries[0].content, 'The lamp never goes out.');

  const png = await as(james, 'GET', `/characters/${mira}/export?format=png`);
  assert.equal(png.headers['content-type'], 'image/png');
  const chunks = readPngTextChunks(png.rawPayload);
  assert.ok(chunks.has('chara') && chunks.has('ccv3'));
  const back = parseCard(png.rawPayload);
  assert.equal(back.name, 'Mira');
  assert.deepEqual(back.alternate_greetings, ['You again!', 'The lamp is out.']);
  assert.equal(JSON.parse(Buffer.from(chunks.get('ccv3')!, 'base64').toString()).spec, 'chara_card_v3');
});

test("this app's own fields go out in the description too, and come back separate", async () => {
  const id = (
    await as(james, 'POST', '/characters', { name: 'Odo', description: 'A guard.', speech_style: 'Gruff.', background: 'Born on a ship.', rules: 'Never smiles.', tags: ['Sci-fi'] })
  ).json().id;
  const card = (await as(james, 'GET', `/characters/${id}/export?format=json`)).json();
  assert.match(card.data.description, /A guard\.[\s\S]*Speech style: Gruff\./);
  const back = parseCard(Buffer.from(JSON.stringify(card)));
  assert.equal(back.description, 'A guard.');
  assert.equal(back.speech_style, 'Gruff.');
  assert.equal(back.rules, 'Never smiles.');
  // A copy writes over nothing; it's an exact reimport of the fields.
  assert.equal(back.background, 'Born on a ship.');
});

test('many cards at once come out as one ZIP with distinct names', async () => {
  const twin = (await as(james, 'POST', '/characters', { name: 'Mira' })).json().id;
  const r = await as(james, 'POST', '/characters/export', { ids: [mira, twin], format: 'png', lorebooks: true });
  assert.equal(r.headers['content-type'], 'application/zip');
  const names = [...readZip(r.rawPayload).keys()].sort();
  assert.deepEqual(names, ['Mira (2).png', 'Mira.png', 'lorebooks/Mira\'s lorebook.json']);
  await as(james, 'DELETE', `/characters/${twin}`);
});

test('an export link downloads without the login header, once made, for a few minutes', async () => {
  const { url } = (await as(james, 'POST', '/characters/export-link', { ids: [mira], format: 'json' })).json();
  const r = await app.inject({ method: 'GET', url });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().data.name, 'Mira');
  assert.equal((await app.inject({ method: 'GET', url: '/characters/download/nope' })).statusCode, 404);
  // Not someone else's private character.
  assert.equal((await as(stacey, 'POST', '/characters/export-link', { ids: [mira] })).statusCode, 404);
});

test('the structured fields reach the prompt, and other greetings are branches of the first', async () => {
  const chat = (await as(james, 'POST', '/chats', { characterId: mira })).json();
  const view = (await as(james, 'GET', `/chats/${chat.id}`)).json();
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].content, 'Come in out of the rain.');
  assert.equal(view.messages[0].branch_count, 3);
  assert.equal(view.messages[0].branch_index, 0);

  const odo = (await as(james, 'GET', '/characters')).json().find((c: any) => c.name === 'Odo');
  const c2 = (await as(james, 'POST', '/chats', { characterId: odo.id })).json();
  await as(james, 'POST', `/chats/${c2.id}/messages`, { content: 'hello', stream: false });
  assert.match(prompts.at(-1)!, /## How Odo talks\nGruff\./);
  assert.match(prompts.at(-1)!, /## Rules for playing Odo\nNever smiles\./);
});

// ---------- tags, folders, favourites ----------

test('tags: rename, merge, near-duplicates, capitals, find & replace, delete', async () => {
  await as(james, 'POST', '/characters/bulk', { ids: [mira], add_tags: ['fantasy ', 'Fantasies', 'Elf', 'elves'] });
  let tags = (await as(james, 'GET', '/tags')).json();
  const names = tags.map((t: any) => t.name);
  assert.ok(names.includes('Fantasy') && names.includes('Fantasies') && names.includes('Elf'));

  const similar = (await as(james, 'GET', '/tags/similar')).json().map((g: any[]) => g.map((t) => t.name).sort());
  assert.ok(similar.some((g: string[]) => g.join() === 'Fantasies,Fantasy'));
  assert.ok(similar.some((g: string[]) => g.join() === 'Elf,elves'));

  // Renaming onto an existing name merges the two.
  const fantasies = tags.find((t: any) => t.name === 'Fantasies');
  tags = (await as(james, 'PUT', `/tags/${fantasies.id}`, { name: 'fantasy', color: '#aa3366' })).json();
  assert.equal(tags.filter((t: any) => t.name.toLowerCase() === 'fantasy').length, 1);

  tags = (await as(james, 'POST', '/tags/normalize', { style: 'lower' })).json();
  assert.ok(tags.every((t: any) => t.name === t.name.toLowerCase()));

  const dry = (await as(james, 'POST', '/tags/replace', { find: 'sci-', replace: 'science ', dry: true })).json();
  assert.deepEqual(dry.changes.map((c: any) => c.to), ['science fi']);
  assert.ok((await as(james, 'GET', '/tags')).json().some((t: any) => t.name === 'sci-fi'));
  await as(james, 'POST', '/tags/replace', { find: 'sci-', replace: 'science ' });
  assert.ok((await as(james, 'GET', '/tags')).json().some((t: any) => t.name === 'science fi'));

  const elves = (await as(james, 'GET', '/tags')).json().find((t: any) => t.name === 'elves');
  await as(james, 'DELETE', `/tags/${elves.id}`);
  const after = (await as(james, 'GET', '/characters')).json().find((c: any) => c.id === mira);
  assert.ok(!after.tags.includes('elves'));

  // Tags are each person's own.
  assert.deepEqual((await as(stacey, 'GET', '/tags')).json(), []);
  assert.equal((await as(stacey, 'PUT', `/tags/${fantasies.id}`, { name: 'mine now' })).statusCode, 404);
});

test("favourites are each person's own; folders and tags only change on your own characters", async () => {
  await as(james, 'PUT', `/characters/${mira}/sharing`, { shared: true });
  assert.equal((await as(stacey, 'PUT', `/characters/${mira}/favorite`, { on: true })).statusCode, 200);
  assert.equal((await as(stacey, 'GET', '/characters')).json().find((c: any) => c.id === mira).favorite, true);
  assert.equal((await as(james, 'GET', '/characters')).json().find((c: any) => c.id === mira).favorite, false);
  const r = (await as(stacey, 'POST', '/characters/bulk', { ids: [mira], folder: 'Hers' })).json();
  assert.deepEqual(r, { changed: 0, skipped: 1 });
  assert.equal((await as(james, 'GET', `/characters/${mira}`)).json().folder, 'Sea folk');
  await as(james, 'PUT', `/characters/${mira}/sharing`, { shared: false });
});

// ---------- search ----------

test('search finds characters and chat messages you can see', async () => {
  const r = (await as(james, 'GET', `/search?q=${encodeURIComponent('rain')}`)).json();
  assert.ok(r.messages.some((m: any) => m.snippet.includes('rain')));
  const byTag = (await as(james, 'GET', '/search?q=science')).json();
  assert.ok(byTag.characters.some((c: any) => c.name === 'Odo'));
  // Not hers.
  const hers = (await as(stacey, 'GET', '/search?q=rain')).json();
  assert.equal(hers.messages.length, 0);
  assert.equal(hers.characters.length, 0);
});

// ---------- version history ----------

test('every save keeps the version before it, and an old version can come back', async () => {
  const body = (await as(james, 'GET', `/characters/${mira}`)).json();
  await as(james, 'PUT', `/characters/${mira}`, { ...body, description: 'Now a pirate.' });
  await as(james, 'PUT', `/characters/${mira}`, { ...body, description: 'Now a pirate.' }); // no change: no new version
  const versions = (await as(james, 'GET', `/characters/${mira}/versions`)).json();
  assert.equal(versions.length, 1);
  assert.equal(versions[0].character.description, 'A lighthouse keeper.');
  const restored = (await as(james, 'POST', `/characters/${mira}/versions/${versions[0].id}/restore`)).json();
  assert.equal(restored.description, 'A lighthouse keeper.');
  // The pirate version is kept too.
  assert.ok((await as(james, 'GET', `/characters/${mira}/versions`)).json().some((v: any) => v.character.description === 'Now a pirate.'));
  assert.equal((await as(stacey, 'GET', `/characters/${mira}/versions`)).statusCode, 404);
});

test('duplicates: the same card twice, and lorebooks with the same notes', async () => {
  await as(james, 'POST', '/characters/import-save', { fileBase64: b64(V2), tagMode: 'none' });
  const d = (await as(james, 'GET', '/characters/duplicates')).json();
  assert.ok(d.characters.some((g: any[]) => g.length === 2 && g.every((c) => c.name === 'Mira')));
  assert.ok(d.lorebooks.some((g: any[]) => g.length >= 2));
});

// ---------- the adult lock ----------

test('adult cards, tags, versions and search results stay hidden while locked', async () => {
  const adultCard = { ...V2, data: { ...V2.data, name: 'Velvet', tags: ['NSFW', 'Secretive'], first_mes: 'Hush.' } };
  // Can't preview or bring in an adult card while locked.
  assert.equal((await as(james, 'POST', '/characters/import-check', { fileBase64: b64(adultCard) })).json().status, 'error');
  assert.equal((await as(james, 'POST', '/characters/import-save', { fileBase64: b64(adultCard) })).statusCode, 403);
  const saved = await as(james, 'POST', '/characters/import-save', { fileBase64: b64(adultCard) }, UNLOCKED);
  assert.equal(saved.statusCode, 201);
  const vel = saved.json().character.id;
  assert.equal(saved.json().character.adult, true);
  const body = (await as(james, 'GET', `/characters/${vel}`, undefined, UNLOCKED)).json();
  await as(james, 'PUT', `/characters/${vel}`, { ...body, description: 'changed' }, UNLOCKED);
  const chat = (await as(james, 'POST', '/chats', { characterId: vel }, UNLOCKED)).json();
  const version = (await as(james, 'GET', `/characters/${vel}/versions`, undefined, UNLOCKED)).json()[0];
  const secretive = (await as(james, 'GET', '/tags', undefined, UNLOCKED)).json().find((t: any) => t.name === 'Secretive');
  assert.ok(chat.id && version && secretive);

  const routes: [string, string, unknown?][] = [
    ['GET', `/characters/${vel}/export?format=png`],
    ['GET', `/characters/${vel}/export?format=json`],
    ['GET', `/characters/${vel}/versions`],
    ['POST', `/characters/${vel}/versions/${version.id}/restore`],
    ['PUT', `/characters/${vel}/favorite`, { on: true }],
    ['PUT', `/tags/${secretive.id}`, { name: 'x' }],
    ['DELETE', `/tags/${secretive.id}`],
    ['POST', '/tags/merge', { ids: [secretive.id], into: secretive.id }],
    ['POST', '/characters/export', { ids: [vel] }],
    ['POST', '/characters/export-link', { ids: [vel] }],
  ];
  for (const [method, url, payload] of routes) {
    const r = await as(james, method, url, payload, LOCKED);
    assert.equal(r.statusCode, 404, `${method} ${url} should be hidden while locked, got ${r.statusCode}`);
  }
  // Not in lists or results either.
  assert.ok(!(await as(james, 'GET', '/tags')).json().some((t: any) => t.name === 'Secretive' || t.name === 'NSFW'));
  const found = (await as(james, 'GET', '/search?q=Hush')).json();
  assert.equal(found.messages.length, 0);
  assert.equal((await as(james, 'GET', '/search?q=Velvet')).json().characters.length, 0);
  assert.ok(!(await as(james, 'GET', '/characters/duplicates')).json().characters.flat().some((c: any) => c.id === vel));
  const bulk = (await as(james, 'POST', '/characters/bulk', { ids: [vel], folder: 'x', favorite: true })).json();
  assert.deepEqual(bulk, { changed: 0, skipped: 1 });
  // A normal character's version history never shows a version from when it was adult.
  await as(james, 'PUT', `/characters/${vel}`, { ...body, description: 'tame', adult: false }, UNLOCKED);
  const tame = (await as(james, 'GET', `/characters/${vel}/versions`)).json();
  assert.ok(tame.every((v: any) => !v.adult));
  // Unlocked, it's all there.
  assert.equal((await as(james, 'GET', `/characters/${vel}/versions`, undefined, UNLOCKED)).json().length, 2);
});

test('writePngText replaces old card data instead of adding a second copy', () => {
  const once = writePngText(placeholderPng('a', 2, 2), { chara: 'AAA' });
  const twice = writePngText(once, { chara: 'BBB' });
  assert.equal(readPngTextChunks(twice).get('chara'), 'BBB');
  assert.equal((twice.toString('latin1').match(/chara/g) ?? []).length, 1);
});
