import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { buildApp } from '../src/app.js';
import { openDb, type Db } from '../src/db.js';
import { chubPath, importFromUrl, safeUrl, searchChub } from '../src/cardSearch.js';
import { buildPrompt, SKIP } from '../src/prompt.js';
import type { Completer, CompleteOpts } from '../src/llm.js';

// Finding character cards online, and "Skip my turn".

const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
};
const cardPng = (card: object) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)),
    chunk('tEXt', Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(Buffer.from(JSON.stringify(card)).toString('base64'), 'latin1')])),
    chunk('IDAT', deflateSync(Buffer.alloc(1))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
const PIC = cardPng({ name: 'just a picture' }).subarray(0, 33 + 12); // a PNG header is enough to count as a picture

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html' } });

const chubNode = (over: object = {}) => ({
  node: {
    name: 'Bram',
    topics: ['Fantasy', 'Male'],
    max_res_url: 'https://avatars.charhub.io/avatars/anon/bram/chara_card_v2.png',
    definition: {
      name: 'Bram',
      personality: 'A baker.',
      tavern_personality: 'Warm.',
      scenario: 'A village.',
      first_message: 'Fresh bread!',
      example_dialogs: '',
      system_prompt: '{{original}} Be kind.',
      embedded_lorebook: { name: 'Village', entries: [{ keys: ['mill'], content: 'The old mill.' }] },
    },
    ...over,
  },
});

// A pretend internet: each test sets what the sites answer.
let routes: Record<string, (init: RequestInit) => Response> = {};
const asked: { url: string; init: RequestInit }[] = [];
const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  asked.push({ url, init });
  const key = Object.keys(routes).find((k) => url.startsWith(k));
  if (!key) throw new Error(`no route for ${url}`);
  return routes[key](init);
}) as typeof fetch;

test('Chub search: results, adult cards only in Adult mode', async () => {
  routes = {
    'https://api.chub.ai/search': () =>
      json({
        data: {
          nodes: [
            { fullPath: 'anon/bram', name: 'Bram', tagline: 'A baker', topics: ['Fantasy'], starCount: 5, nTokens: 900, avatar_url: 'https://avatars.charhub.io/a.webp' },
            { fullPath: 'anon/vex', name: 'Vex', tagline: 'Hot', topics: ['NSFW', 'Female'], avatar_url: 'https://avatars.charhub.io/b.webp' },
            { name: 'broken' },
          ],
        },
      }),
  };
  let r = await searchChub(fakeFetch, { query: 'baker', page: 2, sort: 'download_count', adult: false });
  assert.deepEqual(r.hits.map((h) => h.name), ['Bram']);
  assert.equal(r.hits[0].url, 'https://chub.ai/characters/anon/bram');
  assert.equal(r.hits[0].creator, 'anon');
  const q = new URL(asked.at(-1)!.url).searchParams;
  assert.deepEqual([q.get('search'), q.get('page'), q.get('nsfw'), q.get('nsfl')], ['baker', '2', 'false', 'false']);

  r = await searchChub(fakeFetch, { query: '', page: 1, sort: 'star_count', adult: true });
  assert.deepEqual(r.hits.map((h) => [h.name, h.adult]), [['Bram', false], ['Vex', true]]);
  assert.deepEqual(r.hits[1].tags, ['Female'], 'the adult tag itself is not shown');
  assert.equal(new URL(asked.at(-1)!.url).searchParams.get('nsfw'), 'true');

  // Chub turns some countries away with a page instead of results.
  routes = { 'https://api.chub.ai/search': () => html('<p>Blocked. You may be in a location we do not serve.</p>', 403) };
  await assert.rejects(searchChub(fakeFetch, { query: '', page: 1, sort: 'download_count', adult: false }), /isn't available where your server is/);
});

test('bringing in a card from a link', async () => {
  assert.equal(chubPath(new URL('https://chub.ai/characters/anon/bram')), 'anon/bram');
  assert.equal(chubPath(new URL('https://www.characterhub.org/characters/anon/bram/main')), 'anon/bram');
  assert.equal(chubPath(new URL('https://venus.chub.ai/anon/bram')), 'anon/bram');
  assert.equal(chubPath(new URL('https://chub.ai/lorebooks/anon/x')), null);

  // Chub: the card's fields, its lorebook and its picture.
  routes = {
    'https://api.chub.ai/api/characters/anon/bram': () => json(chubNode()),
    'https://avatars.charhub.io/': () => new Response(PIC, { headers: { 'content-type': 'image/png' } }),
  };
  let c = await importFromUrl(fakeFetch, 'https://chub.ai/characters/anon/bram');
  assert.equal(c.name, 'Bram');
  assert.equal(c.description, 'A baker.');
  assert.equal(c.personality, 'Warm.');
  assert.equal(c.first_message, 'Fresh bread!');
  assert.equal(c.system_prompt, 'Be kind.');
  assert.equal(c.lorebook?.entries.length, 1);
  assert.equal(c.adult, false);
  assert.ok(c.picture && Buffer.from(c.picture, 'base64').subarray(1, 4).toString() === 'PNG');

  routes['https://api.chub.ai/api/characters/anon/vex'] = () => json(chubNode({ name: 'Vex', topics: ['NSFW'] }));
  assert.equal((await importFromUrl(fakeFetch, 'https://chub.ai/characters/anon/vex')).adult, true);
  // Only the tags count as adult, as in the search (not a racy picture flag).
  routes['https://api.chub.ai/api/characters/anon/pic'] = () => json(chubNode({ nsfw_image: true }));
  assert.equal((await importFromUrl(fakeFetch, 'https://chub.ai/characters/anon/pic')).adult, false);

  // When Chub's API fails, the card file Chub keeps for each character is used instead.
  const kept = cardPng({ spec: 'chara_card_v2', data: { name: 'Mo', description: 'A sailor.' } });
  routes = {
    'https://api.chub.ai/api/characters/anon/mo': () => json({ errors: 'oops' }, 500),
    'https://avatars.charhub.io/avatars/anon/mo/chara_card_v2.png': () => new Response(kept, { headers: { 'content-type': 'image/png' } }),
  };
  c = await importFromUrl(fakeFetch, 'https://chub.ai/characters/anon/mo');
  assert.deepEqual([c.name, c.source, !!c.picture], ['Mo', 'https://chub.ai/characters/anon/mo', true]);
  // Both failing: the API's reason is given.
  routes['https://avatars.charhub.io/avatars/anon/mo/chara_card_v2.png'] = () => new Response('nope', { status: 404 });
  await assert.rejects(importFromUrl(fakeFetch, 'https://chub.ai/characters/anon/mo'), /Chub said no \(error 500\)/);

  // RisuRealm and direct links to card files.
  const png = cardPng({ spec: 'chara_card_v2', data: { name: 'Risa', description: 'A mage.', tags: ['magic'] } });
  routes = {
    'https://realm.risuai.net/api/v1/download/png-v3/': () => new Response(png, { headers: { 'content-type': 'image/png' } }),
    'https://example.com/cards/ann.json': () => json({ name: 'Ann', description: 'A pilot.', tags: ['NSFW'] }),
    'https://example.com/page': () => html('<html>a page about a character</html>'),
  };
  c = await importFromUrl(fakeFetch, 'https://realm.risuai.net/character/7adb0ed8-d818-55c8-20b3-506980fb40f0');
  assert.equal(c.name, 'Risa');
  assert.ok(c.picture, 'a PNG card is its own picture');
  c = await importFromUrl(fakeFetch, 'https://example.com/cards/ann.json');
  assert.deepEqual([c.name, c.adult, c.picture], ['Ann', true, undefined]);
  await assert.rejects(importFromUrl(fakeFetch, 'https://example.com/page'), /a web page, not a card file/);

  // JannyAI: its download service; when it blocks the server, what to do instead.
  const id = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';
  routes = {
    'https://api.jannyai.com/api/v1/download': () => json({ status: 'ok', downloadUrl: 'https://image.jannyai.com/x.png' }),
    'https://image.jannyai.com/': () => new Response(png),
  };
  c = await importFromUrl(fakeFetch, `https://janitorai.com/characters/${id}_character-risa`);
  assert.equal(c.name, 'Risa');
  assert.deepEqual(JSON.parse(String(asked.find((a) => a.url.includes('api.jannyai.com'))!.init.body)), { characterId: id });
  routes = { 'https://api.jannyai.com/api/v1/download': () => html('<title>Just a moment...</title>', 403) };
  await assert.rejects(importFromUrl(fakeFetch, `https://jannyai.com/characters/${id}`), /blocked the request.*Import card file/s);

  // CrushOn has no cards to download.
  await assert.rejects(importFromUrl(fakeFetch, 'https://crushon.ai/character/abc/details'), /CrushOn doesn't let/);
});

test("links can't reach the server's own network", async () => {
  for (const bad of ['http://localhost:8080/x.png', 'http://127.0.0.1/x', 'http://10.0.0.5/x', 'http://192.168.1.2/a.json', 'http://169.254.169.254/latest', 'http://[::1]/x', 'file:///etc/passwd', 'ftp://example.com/x', 'http://router/x', 'https://user:pw@example.com/x']) {
    assert.equal(safeUrl(bad), null, bad);
  }
  assert.ok(safeUrl('https://example.com/card.png'));
  // A redirect into the server's network is refused too.
  routes = { 'https://example.com/go': () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1:3000/admin' } }) };
  await assert.rejects(importFromUrl(fakeFetch, 'https://example.com/go'), /somewhere the app may not go/);
  await assert.rejects(importFromUrl(fakeFetch, 'not a link'), /doesn't look like a web link/);
});

test('"Skip my turn" asks the AI to carry on by itself', () => {
  const path: any[] = [
    { id: '1', role: 'assistant', content: 'Hello there.' },
    { id: '2', role: 'user', content: SKIP, author_id: 'u1' },
  ];
  const cast = [{ name: 'Mira', description: '', personality: '', scenario: '', example_dialogue: '' }];
  let msgs = buildPrompt({ cast, memories: [], path, playerName: 'James' });
  assert.match(msgs.at(-1)!.content, /^\(\(James skips this turn.*without speaking or acting for James.*\)\)$/s);
  msgs = buildPrompt({ cast, memories: [], path, playerName: 'James', players: ['James', 'Stacey'], authorNames: { u1: 'Stacey' } });
  assert.match(msgs.at(-1)!.content, /^\(\(Stacey skips this turn.*James or Stacey/s);
});

// ---------- through the API ----------

let db: Db;
let app: ReturnType<typeof buildApp>;
let token = '';
const realFetch = globalThis.fetch;
const sent: CompleteOpts[] = [];
const completer: Completer = async function* (o) {
  sent.push(o);
  yield 'Mira walks on.';
};
const call = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

before(async () => {
  globalThis.fetch = fakeFetch;
  db = await openDb();
  app = buildApp({ db, completer, setupKey: 'k', defaultModel: 'normal/y', adultModel: 'adult/x' });
  await app.ready();
  await app.inject({ method: 'POST', url: '/auth/setup', payload: { name: 'james', password: 'password123', setupKey: 'k' } });
  token = (await app.inject({ method: 'POST', url: '/auth/login', payload: { name: 'james', password: 'password123' } })).json().token;
});
after(async () => {
  globalThis.fetch = realFetch;
  await app.close();
  await db.close();
});

test('API: search and bring in cards; adult cards need Adult mode', async () => {
  routes = {
    'https://api.chub.ai/search': () => json({ data: { nodes: [{ fullPath: 'anon/vex', name: 'Vex', topics: ['NSFW'] }, { fullPath: 'anon/bram', name: 'Bram' }] } }),
    'https://api.chub.ai/api/characters/anon/bram': () => json(chubNode()),
    'https://api.chub.ai/api/characters/anon/vex': () => json(chubNode({ name: 'Vex', topics: ['NSFW'] })),
    'https://avatars.charhub.io/': () => new Response('', { status: 404 }),
  };
  let r = await call('GET', '/cards/search?q=bread&sort=star_count');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().hits.map((h: any) => h.name), ['Bram']);
  r = await call('GET', '/cards/search', undefined, { 'x-adult-unlocked': '1' });
  assert.deepEqual(r.json().hits.map((h: any) => h.name), ['Vex', 'Bram']);
  assert.equal((await call('GET', '/cards/search?sort=nope')).statusCode, 400);

  r = await call('POST', '/cards/import-url', { url: 'https://chub.ai/characters/anon/bram' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().name, 'Bram');
  assert.equal(r.json().picture, undefined, 'no picture when it fails to download');
  r = await call('POST', '/cards/import-url', { url: 'https://chub.ai/characters/anon/vex' });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /Adult mode/);
  r = await call('POST', '/cards/import-url', { url: 'https://chub.ai/characters/anon/vex' }, { 'x-adult-unlocked': '1' });
  assert.equal(r.json().adult, true);
  assert.equal((await call('POST', '/cards/import-url', { url: 'http://localhost/x' })).statusCode, 400);
});

test('API: skipping your turn', async () => {
  const charId = (await call('POST', '/characters', { name: 'Mira' })).json().id;
  const chatId = (await call('POST', '/chats', { characterId: charId })).json().id;
  const r = await call('POST', `/chats/${chatId}/messages`, { content: SKIP, stream: false });
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().content, 'Mira walks on.');
  assert.match(sent.at(-1)!.messages.at(-1)!.content, /james skips this turn/);
});
