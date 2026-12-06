import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { cookieToken, createUser, endSession, login, loginCookie, requireAuth, userFromToken, verifyPassword } from './auth.js';
import { parseCard } from './cards.js';
import { addMessage, editMessage, newestLeafUnder, pathTo, siblings } from './tree.js';
import { buildPrompt, fillNames } from './prompt.js';
import { DEFAULT_MODEL, completeWithFallback, type Completer, type FallbackResult } from './llm.js';
import { ADULT_ONLY_OPTIONS, KEY_NAMES, OPTION_DEFAULTS, Settings, hint, type KeyName, type ModelKind, type OptionName } from './settings.js';
import { defaultVoiceServices, parseVoice, type VoiceOption, type VoiceProvider, type VoiceService } from './voices.js';
import { fetchOpenRouterModels, type ModelInfo } from './models.js';
import { entryFromRow, isUnlocked, registerLibrary, spreadAdult } from './library.js';
import { chooseLore, type Lorebook } from './lore.js';
import { aiDice as rollAiDice, applyRollCommand } from './dice.js';
import { registerAssistant } from './assistant.js';
import { registerPictures } from './pictures.js';
import { registerVideos } from './videos.js';
import { ChatLocks, LiveHub } from './live.js';
import { defaultVideoServices, type VideoProvider, type VideoService } from './videoServices.js';
import { defaultImageServices, type ImageProvider, type ImageService } from './images.js';
import { tryKeys } from './keys.js';
import { registerBackups } from './backups.js';
import { preview, registerPush, type PushSender } from './push.js';

const characterBody = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  personality: z.string().default(''),
  scenario: z.string().default(''),
  first_message: z.string().default(''),
  example_dialogue: z.string().default(''),
  appearance: z.string().max(5000).default(''),
  // Extra instructions for the AI whenever it plays this character.
  system_prompt: z.string().max(20_000).default(''),
  voice_id: z.string().nullable().optional(),
  adult: z.boolean().default(false),
  // Lorebooks that come along whenever this character is in a chat.
  lorebook_ids: z.array(z.string()).max(20).optional(),
});

export function buildApp(opts: {
  db: Db;
  completer: Completer;
  setupKey?: string;
  // Fallbacks from the server file; anything saved in the app's Settings wins.
  adultModel?: string;
  defaultModel?: string;
  keys?: Partial<Record<KeyName, string>>;
  webDir?: string;
  listModels?: (apiKey?: string) => Promise<ModelInfo[]>;
  firstTokenMs?: number;
  voiceServices?: Record<VoiceProvider, VoiceService>;
  imageServices?: Record<ImageProvider, ImageService>;
  videoServices?: Record<VideoProvider, VideoService>;
  // How often running video jobs are checked (milliseconds).
  videoPollMs?: number;
  // Where made audio (and later pictures) is kept. Unset: nothing is kept.
  mediaDir?: string;
  // Where backups are kept. Unset: no backups.
  backupDir?: string;
  // false turns off the nightly backup (tests).
  backupSchedule?: boolean;
  // Sends phone notifications (tests pass a fake).
  pushSender?: PushSender;
}) {
  const { db, completer, setupKey, webDir, firstTokenMs } = opts;
  const settings = new Settings(db, {
    keys: opts.keys ?? {},
    defaultModel: opts.defaultModel,
    builtinModel: DEFAULT_MODEL,
    adultModel: opts.adultModel,
  });
  const listModels = opts.listModels ?? fetchOpenRouterModels;
  const voiceServices = opts.voiceServices ?? defaultVoiceServices;
  const ttsCacheDir = opts.mediaDir ? join(opts.mediaDir, 'tts') : null;
  if (ttsCacheDir) mkdirSync(ttsCacheDir, { recursive: true });
  const adultReady = async () => (await settings.models('adult')).list.length > 0;
  const NO_ADULT_MODEL = 'No adult model chosen yet. Pick one in Settings › Adult models.';
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  app.register(cors, { origin: true });
  const auth = requireAuth(db);
  const library = registerLibrary(app, db, auth);
  registerAssistant(app, db, auth, { settings, completer, firstTokenMs, adultReady, noAdultModel: NO_ADULT_MODEL });
  const pictures = registerPictures(app, db, auth, {
    settings,
    completer,
    firstTokenMs,
    imageServices: opts.imageServices ?? defaultImageServices,
    mediaDir: opts.mediaDir,
    chatFor,
    chatContext,
    chatIsHidden,
  });
  const videos = registerVideos(app, db, auth, {
    settings,
    videoServices: opts.videoServices ?? defaultVideoServices,
    mediaDir: opts.mediaDir,
    pollMs: opts.videoPollMs,
    pictures,
    chatFor,
    chatIsHidden,
    onChange: (chatId) => hub.emit(chatId, { type: 'changed' }),
    onFinished: (v) => {
      if (hub.present(v.chat_id).has(v.created_by)) return;
      void (async () => {
        const chat = (await db.query<any>('SELECT title FROM chats WHERE id = $1', [v.chat_id]))[0];
        await push.notify([v.created_by], 'videos', {
          title: v.status === 'done' ? 'Your video is ready' : "Your video couldn't be made",
          body: v.adult ? 'Open the app to see it.' : (chat?.title ?? ''),
          url: `#/chats/${v.chat_id}`,
          tag: `video-${v.id}`,
        });
      })();
    },
  });
  const push = registerPush(app, db, auth, { sender: opts.pushSender });

  // Tells the people in a chat played together that something happened, unless they're
  // looking at it right now (or are the one who did it).
  function notifyPlayers(chat: any, players: { id: string }[], exceptUser: string | null, title: string, text: string) {
    if (!chat.together) return;
    const here = hub.present(chat.id);
    const to = players.map((p) => p.id).filter((id) => id !== exceptUser && !here.has(id));
    void push.notify(to, 'together', {
      title,
      body: chat.adult ? 'Open the app to see it.' : preview(text),
      url: `#/chats/${chat.id}`,
      tag: `chat-${chat.id}`,
    });
  }
  registerBackups(app, db, auth, {
    backupDir: opts.backupDir,
    mediaDir: opts.mediaDir,
    schedule: opts.backupSchedule,
    onRestore: () => void videos.poll(),
  });

  // Adds lorebook_ids to character rows.
  async function withLorebooks<T extends { id: string }>(rows: T[]): Promise<(T & { lorebook_ids: string[] })[]> {
    if (!rows.length) return [];
    const links = await db.query<{ character_id: string; lorebook_id: string }>(
      'SELECT character_id, lorebook_id FROM character_lorebooks WHERE character_id = ANY($1)',
      [rows.map((r) => r.id)],
    );
    return rows.map((r) => ({ ...r, lorebook_ids: links.filter((l) => l.character_id === r.id).map((l) => l.lorebook_id) }));
  }

  // Saves a character's lorebook links. Returns false if one isn't visible.
  async function setCharacterLorebooks(req: FastifyRequest, characterId: string, ids: string[] | undefined) {
    if (ids === undefined) return true;
    const books = await library.allVisible('lorebooks', [...new Set(ids)], req);
    if ('bad' in books) return false;
    await db.query('DELETE FROM character_lorebooks WHERE character_id = $1', [characterId]);
    for (const b of books.rows) {
      await db.query('INSERT INTO character_lorebooks (character_id, lorebook_id) VALUES ($1,$2)', [characterId, b.id]);
    }
    return true;
  }

  // The web app (built into web/dist) is served from the same address as the API.
  // It uses #/ routes, so only "/" and its static files are needed here.
  if (webDir && existsSync(resolve(webDir, 'index.html'))) {
    app.register(fastifyStatic, { root: resolve(webDir), index: ['index.html'], wildcard: false });
  }

  // Who can see a chat: the person who started it, or both of you if you play it together.
  // Adult chats also need Adult mode on. A chat you can't see looks like it doesn't exist.
  function canSee(req: FastifyRequest, chat: { created_by: string; together?: boolean; adult: boolean }) {
    return (chat.created_by === req.user?.id || !!chat.together) && (!chat.adult || isUnlocked(req));
  }

  async function chatFor(req: FastifyRequest, reply: FastifyReply, id: string) {
    const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [id]))[0];
    if (!chat || !canSee(req, chat)) {
      reply.code(404).send({ error: 'not found' });
      return null;
    }
    // Changes made by this request are announced to the other player (see the onResponse hook).
    (req as any).liveChat = chat.id;
    return chat;
  }

  async function chatIsHidden(req: FastifyRequest, chatId: string | null) {
    if (!chatId) return true;
    const rows = await db.query<any>('SELECT created_by, together, adult FROM chats WHERE id = $1', [chatId]);
    if (!rows[0] || !canSee(req, rows[0])) return true;
    (req as any).liveChat = chatId;
    return false;
  }

  // ---- playing together: live updates ----
  const hub = new LiveHub();
  const locks = new ChatLocks();
  app.addHook('preClose', async () => hub.closeAll());
  const clientOf = (req: FastifyRequest) => String(req.headers['x-client-id'] ?? '');
  app.addHook('onResponse', async (req, reply) => {
    const chatId = (req as any).liveChat;
    if (chatId && req.method !== 'GET' && reply.statusCode < 400 && !(req as any).liveQuiet) {
      hub.emit(chatId, { type: 'changed' }, clientOf(req));
    }
  });

  app.get('/health', async () => ({ ok: true }));

  // ---- accounts: two people, created with a setup key kept on the server ----
  app.post('/auth/setup', async (req, reply) => {
    const body = z
      .object({ name: z.string().min(1), password: z.string().min(8), setupKey: z.string() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (!setupKey || body.data.setupKey !== setupKey) return reply.code(403).send({ error: 'bad setup key' });
    try {
      return reply.code(201).send(await createUser(db, body.data.name, body.data.password));
    } catch (e: any) {
      return reply.code(409).send({ error: e.message.includes('limit') ? 'user limit reached' : 'name taken' });
    }
  });

  app.post('/auth/login', async (req, reply) => {
    const body = z.object({ name: z.string(), password: z.string() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const result = await login(db, body.data.name, body.data.password);
    if (!result) return reply.code(401).send({ error: 'wrong name or password' });
    reply.header('Set-Cookie', loginCookie(result.token));
    return result;
  });

  // Signs the app back in from the login cookie (see auth.ts).
  app.post('/auth/restore', async (req, reply) => {
    const token = cookieToken(req);
    if (!token || !(await userFromToken(db, token))) return reply.code(404).send({ error: 'no saved login' });
    return { token };
  });

  app.post('/auth/logout', async (req, reply) => {
    const header = req.headers.authorization ?? '';
    for (const token of [header.startsWith('Bearer ') ? header.slice(7) : '', cookieToken(req)]) {
      if (token) await endSession(db, token);
    }
    reply.header('Set-Cookie', loginCookie(null));
    return reply.code(204).send();
  });

  app.get('/me', { preHandler: auth }, async (req) => {
    const row = (await db.query<{ appearance: string }>('SELECT appearance FROM users WHERE id = $1', [req.user!.id]))[0];
    return { ...req.user, appearance: row?.appearance ?? '', adult_model_configured: await adultReady() };
  });

  // How you look, for pictures and videos that show you.
  app.put('/me/appearance', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ appearance: z.string().max(1500) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    await db.query('UPDATE users SET appearance = $2 WHERE id = $1', [req.user!.id, body.data.appearance.trim()]);
    return { appearance: body.data.appearance.trim() };
  });

  // ---- settings: API keys and model lists, editable from the app ----
  // Keys are never sent back, only whether one is set and a short hint.
  // The adult model list is only shown while the adult profile is unlocked.
  async function settingsView(req: FastifyRequest) {
    const keys: Record<string, { set: boolean; hint?: string; source: string | null }> = {};
    for (const name of KEY_NAMES) {
      const k = await settings.key(name);
      keys[name] = { set: !!k.value, hint: k.value ? hint(k.value) : undefined, source: k.source };
    }
    const models: Record<string, { list: string[]; source: string | null }> = { normal: await settings.models('normal') };
    if (isUnlocked(req)) models.adult = await settings.models('adult');
    const options: Record<string, string> = {};
    for (const name of Object.keys(OPTION_DEFAULTS) as OptionName[]) {
      if (ADULT_ONLY_OPTIONS.includes(name) && !isUnlocked(req)) continue;
      options[name] = await settings.option(name);
    }
    return { keys, models, options };
  }

  app.get('/settings', { preHandler: auth }, async (req) => settingsView(req));

  app.put('/settings', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        keys: z.partialRecord(z.enum(KEY_NAMES as [KeyName, ...KeyName[]]), z.string().nullable()).optional(),
        models: z
          .object({
            normal: z.array(z.string().min(1)).min(1).nullable().optional(),
            adult: z.array(z.string().min(1)).nullable().optional(),
          })
          .optional(),
        options: z
          .object({
            elevenlabs_model: z.string().nullable().optional(),
            image_model: z.string().max(300).nullable().optional(),
            image_model_adult: z.string().max(300).nullable().optional(),
            picture_style: z.string().max(300).nullable().optional(),
            picture_negative: z.string().max(3000).nullable().optional(),
            picture_negative_adult: z.string().max(3000).nullable().optional(),
            picture_quality: z.enum(['', 'high']).nullable().optional(),
            picture_refs: z.enum(['', 'off']).nullable().optional(),
            image_ref_model: z.string().max(200).nullable().optional(),
            system_prompt: z.string().max(20_000).nullable().optional(),
            system_prompt_adult: z.string().max(20_000).nullable().optional(),
            system_prompt_replace: z.enum(['', '1']).nullable().optional(),
            video_model: z.string().max(300).nullable().optional(),
            video_model_adult: z.string().max(300).nullable().optional(),
          })
          .optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const adultOption = ADULT_ONLY_OPTIONS.some((n) => (body.data.options as any)?.[n] !== undefined);
    if ((body.data.models?.adult !== undefined || adultOption) && !isUnlocked(req)) {
      return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    }
    for (const [name, value] of Object.entries(body.data.keys ?? {})) await settings.setKey(name as KeyName, value ?? null);
    for (const kind of ['normal', 'adult'] as ModelKind[]) {
      const list = body.data.models?.[kind];
      if (list !== undefined) await settings.setModels(kind, list);
    }
    for (const [name, value] of Object.entries(body.data.options ?? {})) {
      if (value !== undefined) await settings.setOption(name as OptionName, value);
    }
    // A changed key may unlock a different set of voices.
    if (body.data.keys) voiceCache.clear();
    return settingsView(req);
  });

  // The models you can pick from (OpenRouter's catalogue), cached for an hour.
  let modelCache: { at: number; list: ModelInfo[] } | null = null;
  app.get('/models', { preHandler: auth }, async (_req, reply) => {
    if (!modelCache || Date.now() - modelCache.at > 3_600_000) {
      try {
        modelCache = { at: Date.now(), list: await listModels((await settings.key('openrouter')).value) };
      } catch (e: any) {
        if (!modelCache) return reply.code(502).send({ error: `could not load the model list: ${e.message}` });
      }
    }
    return modelCache!.list;
  });

  // Re-check the signed-in user's password. The web app uses this to unlock the adult
  // profile on devices without Face ID / a passkey.
  app.post('/auth/verify', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ password: z.string() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const row = (await db.query<{ pass_hash: string }>('SELECT pass_hash FROM users WHERE id = $1', [req.user!.id]))[0];
    if (!row || !verifyPassword(body.data.password, row.pass_hash)) return reply.code(401).send({ error: 'wrong password' });
    return { ok: true };
  });

  // ---- voices from online services ----
  const voiceCache = new Map<VoiceProvider, { at: number; list: VoiceOption[] }>();

  // Every online voice you can pick, grouped by service. Services without a key are listed as not set up.
  app.get('/voices', { preHandler: auth }, async () => {
    const out: Record<string, { configured: boolean; voices: VoiceOption[]; error?: string }> = {};
    for (const provider of Object.keys(voiceServices) as VoiceProvider[]) {
      const keys = await settings.keys(provider);
      if (!keys.length) {
        out[provider] = { configured: false, voices: [] };
        continue;
      }
      const cached = voiceCache.get(provider);
      if (cached && Date.now() - cached.at < 600_000) {
        out[provider] = { configured: true, voices: cached.list };
        continue;
      }
      try {
        const list = await tryKeys(keys, (k) => voiceServices[provider].list(k));
        voiceCache.set(provider, { at: Date.now(), list });
        out[provider] = { configured: true, voices: list };
      } catch (e: any) {
        out[provider] = { configured: true, voices: cached?.list ?? [], error: e.message };
      }
    }
    return out;
  });

  // Reads text aloud with an online voice and returns the audio. The app sends a few
  // sentences at a time. The same text in the same voice is only paid for once.
  app.post('/tts', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ voice: z.string().min(1), text: z.string().min(1).max(5000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const parsed = parseVoice(body.data.voice);
    if (!parsed) return reply.code(400).send({ error: 'not an online voice' });
    const keys = await settings.keys(parsed.provider);
    const service = parsed.provider === 'elevenlabs' ? 'ElevenLabs' : 'Venice';
    if (!keys.length) return reply.code(409).send({ error: `Add your ${service} key in Settings › Voices first.` });

    const elevenlabsModel = await settings.option('elevenlabs_model');
    const cacheId = createHash('sha256')
      .update(JSON.stringify([body.data.voice, parsed.provider === 'elevenlabs' ? elevenlabsModel : '', body.data.text]))
      .digest('hex');
    const file = ttsCacheDir ? join(ttsCacheDir, cacheId) : null;
    if (file && existsSync(file)) {
      try {
        const meta = JSON.parse(readFileSync(`${file}.json`, 'utf8'));
        return reply.header('Content-Type', meta.contentType).header('X-Cache', 'hit').send(readFileSync(file));
      } catch {
        // damaged cache entry: make it again
      }
    }
    try {
      const speech = await tryKeys(keys, (k) => voiceServices[parsed.provider].speak(k, parsed.rest, body.data.text, { elevenlabsModel }));
      if (file) {
        writeFileSync(file, speech.audio);
        writeFileSync(`${file}.json`, JSON.stringify({ contentType: speech.contentType }));
      }
      return reply.header('Content-Type', speech.contentType).header('X-Cache', 'miss').send(speech.audio);
    } catch (e: any) {
      return reply.code(502).send({ error: e.message });
    }
  });

  // ---- characters (shared library) ----
  app.get('/characters', { preHandler: auth }, async (req) =>
    withLorebooks(
      await db.query<any>('SELECT * FROM characters WHERE ($1::boolean OR adult = false) ORDER BY name', [isUnlocked(req)]),
    ),
  );

  app.post('/characters', { preHandler: auth }, async (req, reply) => {
    const body = characterBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = body.data;
    if (c.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    const rows = await db.query(
      `INSERT INTO characters (id, created_by, name, description, personality, scenario, first_message, example_dialogue, voice_id, adult, appearance, system_prompt)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [newId(), req.user!.id, c.name, c.description, c.personality, c.scenario, c.first_message, c.example_dialogue, c.voice_id ?? null, c.adult, c.appearance, c.system_prompt],
    );
    if (!(await setCharacterLorebooks(req, (rows[0] as any).id, c.lorebook_ids))) {
      return reply.code(400).send({ error: 'a chosen lorebook was not found' });
    }
    return reply.code(201).send((await withLorebooks(rows as any[]))[0]);
  });

  app.get('/characters/:id', { preHandler: auth }, async (req, reply) => {
    const rows = await db.query<any>('SELECT * FROM characters WHERE id = $1', [(req.params as any).id]);
    const c = rows[0];
    if (!c || (c.adult && !isUnlocked(req))) return reply.code(404).send({ error: 'not found' });
    return (await withLorebooks([c]))[0];
  });

  app.put('/characters/:id', { preHandler: auth }, async (req, reply) => {
    const body = characterBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = body.data;
    const existing = (await db.query<any>('SELECT adult FROM characters WHERE id = $1', [(req.params as any).id]))[0];
    if (!existing || ((existing.adult || c.adult) && !isUnlocked(req))) {
      return reply.code(404).send({ error: 'not found' });
    }
    const rows = await db.query(
      `UPDATE characters SET name=$2, description=$3, personality=$4, scenario=$5,
         first_message=$6, example_dialogue=$7, voice_id=$8, adult=$9, appearance=$10, system_prompt=$11, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [(req.params as any).id, c.name, c.description, c.personality, c.scenario, c.first_message, c.example_dialogue, c.voice_id ?? null, c.adult, c.appearance, c.system_prompt],
    );
    if (!(await setCharacterLorebooks(req, (req.params as any).id, c.lorebook_ids))) {
      return reply.code(400).send({ error: 'a chosen lorebook was not found' });
    }
    await spreadAdult(db);
    return (await withLorebooks(rows as any[]))[0];
  });

  app.delete('/characters/:id', { preHandler: auth }, async (req, reply) => {
    const existing = (await db.query<any>('SELECT adult FROM characters WHERE id = $1', [(req.params as any).id]))[0];
    if (!existing || (existing.adult && !isUnlocked(req))) return reply.code(404).send({ error: 'not found' });
    const inUse = await db.query('SELECT 1 FROM chats WHERE character_id = $1 LIMIT 1', [(req.params as any).id]);
    if (inUse.length) return reply.code(409).send({ error: 'character has chats' });
    await db.query('DELETE FROM characters WHERE id = $1', [(req.params as any).id]);
    return reply.code(204).send();
  });

  // Body: { fileBase64 } holding a PNG card or a JSON card. Returns the fields so the
  // app can show them for editing; nothing is saved until the user confirms with POST /characters.
  app.post('/characters/import', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    try {
      return parseCard(Buffer.from(body.data.fileBase64, 'base64'));
    } catch (e: any) {
      return reply.code(422).send({ error: `could not read card: ${e.message}` });
    }
  });

  // ---- chats ----
  app.get('/chats', { preHandler: auth }, async (req) =>
    db.query(
      `SELECT c.*, ch.name AS character_name, s.name AS scenario_name, u.name AS owner_name,
         COALESCE(ch.portrait_id, (
           SELECT c2.portrait_id FROM scenario_characters sc JOIN characters c2 ON c2.id = sc.character_id
           WHERE sc.scenario_id = c.scenario_id AND c2.portrait_id IS NOT NULL AND ($1::boolean OR c2.adult = false)
           ORDER BY sc.position LIMIT 1
         )) AS portrait_id
       FROM chats c
       LEFT JOIN characters ch ON ch.id = c.character_id
       LEFT JOIN scenarios s ON s.id = c.scenario_id
       LEFT JOIN users u ON u.id = c.created_by
       WHERE ($1::boolean OR c.adult = false) AND (c.created_by = $2 OR c.together)
       ORDER BY c.updated_at DESC`,
      [isUnlocked(req), req.user!.id],
    ),
  );

  app.post('/chats', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        characterId: z.string().optional(),
        scenarioId: z.string().optional(),
        title: z.string().optional(),
        model: z.string().optional(),
        together: z.boolean().default(false),
      })
      .refine((b) => !!b.characterId !== !!b.scenarioId)
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });

    if (body.data.scenarioId) {
      const sc = await library.visible('scenarios', body.data.scenarioId, req);
      if (!sc) return reply.code(404).send({ error: 'scenario not found' });
      if (sc.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
      const view = (await library.scenarioView(sc.id))!;
      const chatId = newId();
      await db.query(
        'INSERT INTO chats (id, created_by, character_id, scenario_id, title, model, adult, together) VALUES ($1,$2,NULL,$3,$4,$5,$6,$7)',
        [chatId, req.user!.id, sc.id, body.data.title ?? sc.name, body.data.model ?? null, sc.adult, body.data.together],
      );
      // The scenario's opening scene, or the only character's first message.
      let opening = sc.opening.trim();
      if (!opening && view.character_ids.length === 1) {
        opening = ((await db.query<any>('SELECT first_message FROM characters WHERE id = $1', [view.character_ids[0]]))[0]?.first_message ?? '').trim();
      }
      if (opening) {
        const names = view.character_ids.length === 1 ? (await db.query<any>('SELECT name FROM characters WHERE id = $1', [view.character_ids[0]]))[0]?.name : '';
        await addMessage(db, { chatId, parentId: null, role: 'assistant', content: fillNames(opening, names || 'the narrator', req.user!.name) });
      }
      return reply.code(201).send((await db.query('SELECT * FROM chats WHERE id = $1', [chatId]))[0]);
    }

    const ch = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [body.data.characterId]))[0];
    if (!ch || (ch.adult && !isUnlocked(req))) return reply.code(404).send({ error: 'character not found' });
    if (ch.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const chatId = newId();
    await db.query(
      'INSERT INTO chats (id, created_by, character_id, title, model, adult, together) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [chatId, req.user!.id, ch.id, body.data.title ?? `Chat with ${ch.name}`, body.data.model ?? null, ch.adult, body.data.together],
    );
    if (ch.first_message.trim()) {
      await addMessage(db, { chatId, parentId: null, role: 'assistant', content: fillNames(ch.first_message, ch.name, req.user!.name) });
    }
    return reply.code(201).send((await db.query('SELECT * FROM chats WHERE id = $1', [chatId]))[0]);
  });

  // The chat plus the path currently being read, with how many alternatives each message has.
  app.get('/chats/:id', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    const path = await pathTo(db, chat.active_leaf);
    const withBranches = [];
    for (const m of path) {
      const sibs = await siblings(db, m.id);
      withBranches.push({ ...m, branch_index: sibs.findIndex((s) => s.id === m.id), branch_count: sibs.length });
    }
    const ctx = await chatContext(chat);
    return {
      chat,
      messages: withBranches,
      // Who writes in this chat (both of you when it's played together), for names on messages.
      players: await playersOf(chat),
      // Who's in it (for voices) and the scenario's dice settings (for the 🎲 button).
      cast: ctx.cast.map((c: any) => ({ id: c.id, name: c.name, voice_id: c.voice_id, portrait_id: c.portrait_id })),
      pictures: await pictures.picturesOf(chat.id),
      videos: await videos.videosOf(chat.id, isUnlocked(req)),
      scenario: ctx.scenario ? { id: ctx.scenario.id, name: ctx.scenario.name } : null,
      rulebook: ctx.rulebook
        ? { id: ctx.rulebook.id, name: ctx.rulebook.name, player_dice: ctx.rulebook.player_dice, ai_dice: ctx.rulebook.ai_dice }
        : null,
    };
  });

  // Everything a chat draws on: its cast, scenario, rulebook and lorebooks.
  async function chatContext(chat: any) {
    let cast: any[] = [];
    let scenario: any = null;
    let rulebook: any = null;
    const bookIds = new Set<string>();
    if (chat.scenario_id) {
      scenario = (await db.query<any>('SELECT * FROM scenarios WHERE id = $1', [chat.scenario_id]))[0] ?? null;
      cast = await db.query<any>(
        `SELECT c.* FROM scenario_characters sc JOIN characters c ON c.id = sc.character_id
         WHERE sc.scenario_id = $1 ORDER BY sc.position`,
        [chat.scenario_id],
      );
      for (const r of await db.query<any>('SELECT lorebook_id FROM scenario_lorebooks WHERE scenario_id = $1', [chat.scenario_id])) {
        bookIds.add(r.lorebook_id);
      }
      if (scenario?.rulebook_id) {
        rulebook = (await db.query<any>('SELECT * FROM rulebooks WHERE id = $1', [scenario.rulebook_id]))[0] ?? null;
      }
    } else if (chat.character_id) {
      cast = await db.query<any>('SELECT * FROM characters WHERE id = $1', [chat.character_id]);
    }
    if (cast.length) {
      const links = await db.query<any>('SELECT lorebook_id FROM character_lorebooks WHERE character_id = ANY($1)', [cast.map((c) => c.id)]);
      links.forEach((l) => bookIds.add(l.lorebook_id));
    }
    let books: Lorebook[] = bookIds.size
      ? await db.query<any>('SELECT * FROM lorebooks WHERE id = ANY($1) ORDER BY name', [[...bookIds]])
      : [];
    // A normal chat never draws on anything adult (e.g. an adult lorebook linked to a normal character).
    if (!chat.adult) {
      cast = cast.filter((c) => !c.adult);
      books = books.filter((b: any) => !b.adult);
      if (rulebook?.adult) rulebook = null;
    }
    return { cast, scenario, rulebook, books };
  }

  app.get('/messages/:id/siblings', { preHandler: auth }, async (req, reply) => {
    const msg = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [(req.params as any).id]))[0];
    if (!msg || (await chatIsHidden(req, msg.chat_id))) return reply.code(404).send({ error: 'not found' });
    return siblings(db, (req.params as any).id);
  });

  // The two of you, so the app can say "Play together with Stacey".
  app.get('/users', { preHandler: auth }, async () => db.query('SELECT id, name FROM users ORDER BY created_at, name'));

  // Share a chat with the other person to play it together, or stop. Only the person who
  // started it can share it; either of you can stop (for the other person that means leaving).
  app.put('/chats/:id/together', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    if (body.data.on && chat.created_by !== req.user!.id) return reply.code(403).send({ error: 'Only the person who started this chat can share it.' });
    const rows = await db.query<any>('UPDATE chats SET together = $2 WHERE id = $1 RETURNING *', [chat.id, body.data.on]);
    if (!body.data.on) {
      (req as any).liveQuiet = true;
      hub.emit(chat.id, { type: 'left', by: req.user!.name }, clientOf(req));
    }
    return rows[0];
  });

  // Delete a chat with everything in it: messages, memories, pictures and videos.
  app.delete('/chats/:id', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    if (chat.created_by !== req.user!.id) {
      const owner = (await db.query<any>('SELECT name FROM users WHERE id = $1', [chat.created_by]))[0]?.name ?? 'the other person';
      return reply.code(403).send({ error: `Only ${owner} can delete this chat, because they started it. You can leave it instead.` });
    }
    await locks.run(chat.id, async () => {
      await pictures.removeChatMedia(chat.id);
      await videos.removeChatMedia(chat.id);
      await db.query('DELETE FROM chats WHERE id = $1', [chat.id]);
    });
    (req as any).liveQuiet = true;
    hub.emit(chat.id, { type: 'deleted', by: req.user!.name }, clientOf(req));
    return reply.code(204).send();
  });

  // "Stacey is typing…"
  app.post('/chats/:id/typing', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    (req as any).liveQuiet = true;
    hub.emit(chat.id, { type: 'typing', userId: req.user!.id, name: req.user!.name }, clientOf(req));
    return reply.code(204).send();
  });

  // The live stream of what the other player does in this chat (server-sent events).
  app.get('/chats/:id/live', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const write = (e: object) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    write({ type: 'hello' });
    const leave = hub.join(chat.id, { userId: req.user!.id, name: req.user!.name, clientId: clientOf(req), send: write });
    // A comment every 20 seconds keeps phones and proxies from closing a quiet connection.
    const beat = setInterval(() => reply.raw.write(': keep-alive\n\n'), 20_000);
    let untrack = () => {};
    const stop = () => {
      clearInterval(beat);
      leave();
      untrack();
    };
    untrack = hub.track(() => {
      stop();
      reply.raw.end();
    });
    req.raw.on('close', stop);
    reply.raw.on('error', stop);
  });

  // Instructions for the AI that only apply to this chat.
  app.put('/chats/:id/instructions', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ system_prompt: z.string().max(20_000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    const rows = await db.query('UPDATE chats SET system_prompt = $1 WHERE id = $2 RETURNING *', [body.data.system_prompt.trim(), chat.id]);
    return rows[0];
  });

  // Fix the words of any message, yours or a character's.
  app.put('/messages/:id', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ content: z.string().trim().min(1).max(50_000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'a message needs some words' });
    const id = (req.params as any).id;
    const msg = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [id]))[0];
    if (!msg || (await chatIsHidden(req, msg.chat_id))) return reply.code(404).send({ error: 'not found' });
    return editMessage(db, id, body.data.content);
  });

  // Switch to another branch: jump to the newest leaf below the chosen message.
  app.put('/chats/:id/branch', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ messageId: z.string() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    const msg = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [body.data.messageId]))[0];
    if (!msg || msg.chat_id !== chat.id) return reply.code(404).send({ error: 'message not in chat' });
    const leaf = await newestLeafUnder(db, body.data.messageId);
    await db.query('UPDATE chats SET active_leaf = $1 WHERE id = $2', [leaf, chat.id]);
    return { active_leaf: leaf };
  });

  // Generates the assistant reply to `leafId`, saves it, and either streams (SSE) or returns JSON.
  async function playersOf(chat: any): Promise<{ id: string; name: string }[]> {
    const users = await db.query<{ id: string; name: string }>('SELECT id, name FROM users ORDER BY created_at, name');
    // The person who started the chat first.
    const sorted = [...users.filter((u) => u.id === chat.created_by), ...users.filter((u) => u.id !== chat.created_by)];
    return chat.together ? sorted : sorted.slice(0, 1);
  }

  async function replyTo(req: any, reply: any, chat: any, leafId: string, stream: boolean) {
    const ctx = await chatContext(chat);
    const players = await playersOf(chat);
    const memories = (
      await db.query<{ fact: string }>('SELECT fact FROM memories WHERE chat_id = $1 ORDER BY pinned DESC, created_at', [chat.id])
    ).map((r) => r.fact);
    const path = await pathTo(db, leafId);

    // Lore notes whose trigger words appear in the recent messages.
    const entries = ctx.books.length
      ? (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = ANY($1)', [ctx.books.map((b) => b.id)])).map(entryFromRow)
      : [];
    const lore = chooseLore(ctx.books, entries, path.map((m) => m.content));
    const dice = ctx.rulebook?.ai_dice ? rollAiDice() : null;

    const messages = buildPrompt({
      cast: ctx.cast,
      scenario: ctx.scenario,
      lore: lore.map((l) => ({ title: l.entry.title, content: l.entry.content })),
      rulebook: ctx.rulebook,
      aiDice: dice,
      memories,
      path,
      playerName: req.user.name,
      players: players.map((p) => p.name),
      authorNames: Object.fromEntries(players.map((p) => [p.id, p.name])),
      instructions: {
        own: [await settings.option('system_prompt'), chat.adult ? await settings.option('system_prompt_adult') : '']
          .map((t) => t.trim())
          .filter(Boolean)
          .join('\n\n'),
        replaceBuiltIn: (await settings.option('system_prompt_replace')) === '1',
        chat: chat.system_prompt ?? '',
      },
    });
    // Adult chats always use the adult list; normal chats put their own model (if any) first.
    let models: string[];
    if (chat.adult) {
      models = (await settings.models('adult')).list;
    } else {
      const normal = (await settings.models('normal')).list;
      models = chat.model ? [chat.model, ...normal.filter((m) => m !== chat.model)] : normal;
    }
    const result: FallbackResult = { usedBackup: false, failures: [] };
    const pieces = completeWithFallback(
      completer,
      { models, messages, apiKey: (await settings.key('openrouter')).value, firstTokenMs },
      result,
    );
    const save = () =>
      addMessage(db, {
        chatId: chat.id,
        parentId: leafId,
        role: 'assistant',
        content: text,
        model: result.model,
        usedBackup: result.usedBackup,
        rolls: dice ? { ai: dice } : undefined,
        loreUsed: lore.length ? lore.map((l) => ({ title: l.entry.title, reason: l.reason })) : undefined,
      });

    let text = '';
    // The other player sees the reply being written, a few times a second.
    const sender = clientOf(req);
    hub.emit(chat.id, { type: 'changed' }, sender);
    let lastShown = 0;
    const showLive = (force = false) => {
      if (!force && Date.now() - lastShown < 250) return;
      lastShown = Date.now();
      hub.emit(chat.id, { type: 'streaming', parentId: leafId, text }, sender);
    };
    const finished = () => hub.emit(chat.id, { type: 'changed' }, sender);
    // In a chat played together, whoever isn't looking hears that the story moved on.
    const announce = () => notifyPlayers(chat, players, null, chat.title, text);
    if (stream) {
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      try {
        for await (const piece of pieces) {
          text += piece;
          reply.raw.write(`data: ${JSON.stringify({ delta: piece })}\n\n`);
          showLive();
        }
        const saved = await save();
        announce();
        reply.raw.write(`data: ${JSON.stringify({ done: true, message: saved })}\n\n`);
      } catch (e: any) {
        reply.raw.write(`data: ${JSON.stringify({ error: e.message })}\n\n`);
      }
      finished();
      reply.raw.end();
      return reply;
    }
    try {
      for await (const piece of pieces) {
        text += piece;
        showLive();
      }
    } catch (e: any) {
      finished();
      return reply.code(502).send({ error: e.message });
    }
    const saved = await save();
    announce();
    finished();
    return reply.code(201).send(saved);
  }

  // Send a message. parentId lets you continue from an earlier message (that starts a new branch).
  app.post('/chats/:id/messages', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        content: z.string().min(1),
        parentId: z.string().nullable().optional(),
        stream: z.boolean().default(true),
        // false: just add your message (e.g. to let the other player add theirs first).
        reply: z.boolean().default(true),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const found = await chatFor(req, reply, (req.params as any).id);
    if (!found) return;
    if (found.adult && body.data.reply && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    return locks.run(found.id, async () => {
    // Read the chat again: someone else's turn may have moved it on while this one waited.
    const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [found.id]))[0];
    const parentId = body.data.parentId === undefined ? chat.active_leaf : body.data.parentId;
    if (parentId) {
      const p = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [parentId]))[0];
      if (!p || p.chat_id !== chat.id) return reply.code(404).send({ error: 'parent not in chat' });
    }
    // "/roll 1d20+3 …": the server rolls and writes the result into your message.
    const rolled = applyRollCommand(body.data.content);
    if (rolled && 'error' in rolled) return reply.code(400).send({ error: rolled.error });
    const userMsg = await addMessage(db, {
      chatId: chat.id,
      parentId,
      role: 'user',
      authorId: req.user!.id,
      content: rolled ? rolled.content : body.data.content,
      rolls: rolled ? { player: rolled.roll } : undefined,
    });
    if (chat.together) notifyPlayers(chat, await playersOf(chat), req.user!.id, `${req.user!.name} · ${chat.title}`, userMsg.content);
    if (!body.data.reply) return reply.code(201).send(userMsg);
    return replyTo(req, reply, chat, userMsg.id, body.data.stream);
    });
  });

  // Get the AI's reply now, to the messages waiting at the end of the chat.
  app.post('/chats/:id/reply', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ stream: z.boolean().default(true) }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const found = await chatFor(req, reply, (req.params as any).id);
    if (!found) return;
    if (found.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    return locks.run(found.id, async () => {
      const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [found.id]))[0];
      const leaf = chat.active_leaf && (await db.query<any>('SELECT role FROM messages WHERE id = $1', [chat.active_leaf]))[0];
      if (!leaf || leaf.role !== 'user') return reply.code(409).send({ error: 'The AI has already replied.' });
      return replyTo(req, reply, chat, chat.active_leaf, body.data.stream);
    });
  });

  // Try again: a new assistant reply as a sibling of `messageId`.
  app.post('/chats/:id/regenerate', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ messageId: z.string(), stream: z.boolean().default(true) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    if (chat.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const target = (await db.query<any>('SELECT * FROM messages WHERE id = $1 AND chat_id = $2', [body.data.messageId, chat.id]))[0];
    if (!target || target.role !== 'assistant' || !target.parent_id) {
      return reply.code(400).send({ error: 'can only regenerate an assistant reply that follows a message' });
    }
    return locks.run(chat.id, () => replyTo(req, reply, chat, target.parent_id, body.data.stream));
  });

  // ---- memory (editable facts per chat) ----
  app.get('/chats/:id/memories', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    return db.query('SELECT * FROM memories WHERE chat_id = $1 ORDER BY pinned DESC, created_at', [chat.id]);
  });
  app.post('/chats/:id/memories', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fact: z.string().min(1), pinned: z.boolean().default(false) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    const rows = await db.query('INSERT INTO memories (id, chat_id, fact, pinned) VALUES ($1,$2,$3,$4) RETURNING *', [newId(), chat.id, body.data.fact, body.data.pinned]);
    return reply.code(201).send(rows[0]);
  });
  app.put('/memories/:id', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fact: z.string().min(1), pinned: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const mem = (await db.query<any>('SELECT chat_id FROM memories WHERE id = $1', [(req.params as any).id]))[0];
    if (!mem || (await chatIsHidden(req, mem.chat_id))) return reply.code(404).send({ error: 'not found' });
    const rows = await db.query('UPDATE memories SET fact=$2, pinned=$3 WHERE id=$1 RETURNING *', [(req.params as any).id, body.data.fact, body.data.pinned]);
    return rows[0];
  });
  app.delete('/memories/:id', { preHandler: auth }, async (req, reply) => {
    const mem = (await db.query<any>('SELECT chat_id FROM memories WHERE id = $1', [(req.params as any).id]))[0];
    if (!mem || (await chatIsHidden(req, mem.chat_id))) return reply.code(404).send({ error: 'not found' });
    await db.query('DELETE FROM memories WHERE id = $1', [(req.params as any).id]);
    return reply.code(204).send();
  });

  return app;
}
