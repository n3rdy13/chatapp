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
import { requestScope } from './scope.js';
import { parseCard } from './cards.js';
import { isPng } from './png.js';
import { registerCharacterLibrary } from './characterLibrary.js';
import { addMessage, editMessage, newestLeafUnder, pathTo, siblings, type Message } from './tree.js';
import { buildPrompt, fillNames, isSkip, type ChatMsg } from './prompt.js';
import { DEFAULT_MODEL, completeWithFallback, lookUpProvider, type Completer, type FallbackResult } from './llm.js';
import { ADULT_ONLY_OPTIONS, KEY_NAMES, OPTION_DEFAULTS, Settings, hint, type KeyName, type ModelKind, type OptionName } from './settings.js';
import { defaultVoiceServices, parseVoice, type VoiceOption, type VoiceProvider, type VoiceService } from './voices.js';
import { fetchOpenRouterModels, type ModelInfo } from './models.js';
import { canSee as canSeeItem, entryFromRow, isUnlocked, registerLibrary, seeSql, shareLinked, spreadAdult, withOwner } from './library.js';
import { chooseLore, type Lorebook } from './lore.js';
import { aiDice as rollAiDice, applyRollCommand } from './dice.js';
import { registerAssistant } from './assistant.js';
import { registerPictures } from './pictures.js';
import { registerComics } from './comics.js';
import { registerVideos } from './videos.js';
import { ChatLocks, LiveHub, SSE_HEADERS, keepAlive } from './live.js';
import { checkSigned, sendFile, signedPath } from './media.js';
import { defaultVideoServices, type VideoProvider, type VideoService } from './videoServices.js';
import { defaultImageServices, type ImageProvider, type ImageService } from './images.js';
import { tryKeys } from './keys.js';
import { registerBackups } from './backups.js';
import { preview, registerPush, type PushSender } from './push.js';
import { CHUB_SORTS, CardError, importFromUrl, searchChub } from './cardSearch.js';
import { NEXT_CHAPTER, buildStoryPrompt, isButton, outlinePrompt, storyOf, storyOptionsSchema, storyPatchSchema } from './story.js';
import { extractDeviceTags } from './device.js';
import { applySteer, joinContinuation, openingOf, steerSchema, type Steer } from './steer.js';
import { registerChatTools } from './chatTools.js';
import { aiNameOf, personasFor, registerPersonas } from './personas.js';
import { registerWorld } from './world.js';
import { AI_MACROS, runMacros } from './macros.js';
import { insertAtDepth } from './lore.js';
import { findKey } from './lore.js';
import { HISTORY_CAPS, contextOf, estimateTokens, historyBudget } from './context.js';
import { registerHistory } from './history.js';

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
  // The structured editor's extra parts. Speech style, background and behavior rules go to
  // the AI; creator notes are for you (from the card's author) and don't.
  speech_style: z.string().max(10_000).default(''),
  background: z.string().max(20_000).default(''),
  rules: z.string().max(10_000).default(''),
  alternate_greetings: z.array(z.string().max(20_000)).max(50).default([]),
  creator: z.string().max(200).default(''),
  creator_notes: z.string().max(20_000).default(''),
  folder: z.string().max(100).default(''),
  // Leaving tags out keeps the ones it has.
  tags: z.array(z.string().max(60)).max(50).optional(),
  // An imported card as it came ({ format, card } as JSON text), kept for export. New characters only.
  card_original: z.string().max(2 * 1024 * 1024).nullable().optional(),
  card_source: z.string().max(2000).nullable().optional(),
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
  // Work done in the background after replies: long chats' summaries and automatic memory
  // facts. On in the real server (index.ts); tests switch it on where they need it.
  maintenance?: boolean;
}) {
  const { db, completer, setupKey, webDir, firstTokenMs } = opts;
  const settings = new Settings(db, {
    keys: opts.keys ?? {},
    defaultModel: opts.defaultModel,
    builtinModel: DEFAULT_MODEL,
    adultModel: opts.adultModel,
  });
  const listModels = opts.listModels ?? fetchOpenRouterModels;
  let modelCache: { at: number; list: ModelInfo[] } | null = null;
  let modelsLoading: Promise<ModelInfo[]> | null = null;
  let modelsFailedAt = 0;
  const loadModels = () =>
    (modelsLoading ??= (async () => (await settings.key('openrouter')).value)()
      .then((key) => listModels(key))
      .then((list) => {
        modelCache = { at: Date.now(), list };
        return list;
      })
      .catch((e) => {
        modelsFailedAt = Date.now();
        throw e;
      })
      .finally(() => (modelsLoading = null)));
  // Each model's context length (tokens), for fitting long chats. Never holds a reply up for
  // more than a few seconds: an unknown model counts as FALLBACK_CONTEXT.
  async function modelContexts(): Promise<Map<string, number>> {
    const stale = !modelCache || Date.now() - modelCache.at > 3_600_000;
    // Without a key replies are only echoed, so the list isn't fetched (tests pass their own).
    const canLoad = !!opts.listModels || !!(await settings.key('openrouter')).value;
    if (stale && canLoad && Date.now() - modelsFailedAt > 600_000) {
      const loading = loadModels().catch(() => null);
      await Promise.race([loading, new Promise((r) => setTimeout(r, 4_000).unref?.())]);
    }
    return new Map((modelCache?.list ?? []).map((m) => [m.id, m.context]));
  }
  const voiceServices = opts.voiceServices ?? defaultVoiceServices;
  const ttsCacheDir = opts.mediaDir ? join(opts.mediaDir, 'tts') : null;
  if (ttsCacheDir) mkdirSync(ttsCacheDir, { recursive: true });
  const adultReady = async () => (await settings.models('adult')).list.length > 0;
  const NO_ADULT_MODEL = 'No adult model chosen yet. Pick one in Settings › Adult models.';
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  app.register(cors, { origin: true });
  // Each request gets its own scope; the login check fills in who it's for (scope.ts).
  app.addHook('onRequest', (_req, _reply, done) => requestScope.run({ userId: null }, done));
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
  const charLib = registerCharacterLibrary(app, db, auth, {
    visible: (table, id, req) => library.visible(table, id, req),
    owned: (table, id, req, reply) => library.owned(table, id, req, reply),
    saveLorebook: (req, book, adult) => library.saveImported(req, book, adult),
    pictureFile: (req, id) => pictures.pictureFile(req, id),
    present: (rows, req) => withLorebooks(rows, req),
  });
  const comics = registerComics(app, db, auth, {
    pictures,
    chatFor,
    chatIsHidden,
    onChange: (chatId) => hub.emit(chatId, { type: 'changed' }),
    onFinished: (c) => {
      if (hub.present(c.chat_id).has(c.created_by)) return;
      void (async () => {
        const chat = (await db.query<any>('SELECT title FROM chats WHERE id = $1', [c.chat_id]))[0];
        await push.notify([c.created_by], 'videos', {
          title: c.status === 'done' ? 'Your comic is ready' : 'Your comic is ready, but some panels need drawing again',
          body: c.adult ? 'Open the app to see it.' : (chat?.title ?? ''),
          url: `#/chats/${c.chat_id}`,
          tag: `comic-${c.id}`,
        });
      })();
    },
  });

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

  // Adds lorebook_ids (the ones this person can see) and whose it is to character rows.
  async function withLorebooks<T extends { id: string; created_by: string }>(rows: T[], req: FastifyRequest) {
    if (!rows.length) return [];
    const links = await db.query<{ character_id: string; lorebook_id: string; created_by: string; shared: boolean; adult: boolean }>(
      `SELECT cl.character_id, cl.lorebook_id, l.created_by, l.shared, l.adult
       FROM character_lorebooks cl JOIN lorebooks l ON l.id = cl.lorebook_id WHERE cl.character_id = ANY($1)`,
      [rows.map((r) => r.id)],
    );
    return (await charLib.decorate(await withOwner(db, rows, req), req)).map((r) => ({
      ...r,
      lorebook_ids: links.filter((l) => l.character_id === r.id && canSeeItem(l, req)).map((l) => l.lorebook_id),
    }));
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

  registerPersonas(app, db, auth, { chatFor });
  // One whole answer from the chat's models (the adult list for adult chats).
  async function completeAll(chat: any, messages: ChatMsg[], maxTokens?: number) {
    const result: FallbackResult = { usedBackup: false, failures: [] };
    let text = '';
    for await (const piece of completeWithFallback(
      completer,
      { models: await modelsFor(chat), messages, apiKey: (await settings.key('openrouter')).value, firstTokenMs, tuning: await settings.tuning(), maxTokens },
      result,
    )) {
      text += piece;
    }
    return text;
  }
  const chatTools = registerChatTools(app, db, auth, {
    chatFor,
    promptFor: (chat, leafId, user) => promptFor(chat, leafId, user),
    complete: completeAll,
    adultReady,
    noAdultModel: NO_ADULT_MODEL,
    removePicture: (id) => pictures.comicKit.removePicture(id),
  });
  const history = registerHistory(app, db, auth, {
    chatFor,
    complete: completeAll,
    adultReady,
    transcript: transcriptOf,
    background: !!opts.maintenance,
  });
  const world = registerWorld(app, db, auth, {
    chatFor,
    visible: library.visible,
    owned: library.owned,
    chatBooks: async (chat) => {
      const ctx = await chatContext(chat);
      const players = await playersOf(chat);
      const personas = await personasFor(db, chat, players.map((p) => p.id));
      return booksFor(chat, ctx.books, [...personas.values()].map((p) => p.id), players.map((p) => p.id));
    },
  });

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
    const row = (
      await db.query<{ appearance: string; photo_id: string | null; photo_model: string | null }>(
        'SELECT u.appearance, u.photo_id, p.model AS photo_model FROM users u LEFT JOIN pictures p ON p.id = u.photo_id WHERE u.id = $1',
        [req.user!.id],
      )
    )[0];
    return {
      ...req.user,
      appearance: row?.appearance ?? '',
      // A picture of you for pictures that show you; photo_made: made by the app (not uploaded).
      photo_id: row?.photo_id ?? null,
      photo_made: !!row?.photo_model,
      adult_model_configured: await adultReady(),
    };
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
    // The keys are shared and only the owner can change them; others just see whether one is set.
    const owner = !!req.user?.owner;
    for (const name of KEY_NAMES) {
      const k = await settings.key(name);
      keys[name] = { set: !!k.value, hint: k.value && owner ? hint(k.value) : undefined, source: k.source };
    }
    const models: Record<string, { list: string[]; source: string | null }> = { normal: await settings.models('normal') };
    if (isUnlocked(req)) models.adult = await settings.models('adult');
    const options: Record<string, string> = {};
    for (const name of Object.keys(OPTION_DEFAULTS) as OptionName[]) {
      if (ADULT_ONLY_OPTIONS.includes(name) && !isUnlocked(req)) continue;
      options[name] = await settings.option(name);
    }
    const ownerName = owner ? req.user!.name : (await db.query<any>('SELECT name FROM users ORDER BY created_at, id LIMIT 1'))[0]?.name;
    return { keys, keys_editable: owner, keys_owner: ownerName ?? null, models, options, blocked_hosts: await visibleBlockedHosts(req) };
  }

  // Blocked hosts, leaving out adult-only models while Adult mode is off.
  async function visibleBlockedHosts(req: FastifyRequest) {
    const all = await settings.blockedHosts();
    if (isUnlocked(req)) return all;
    const hidden = await adultOnlyModels();
    return Object.fromEntries(Object.entries(all).filter(([m]) => !hidden.has(m)));
  }
  async function adultOnlyModels() {
    const normal = new Set((await settings.models('normal')).list);
    return new Set((await settings.models('adult')).list.filter((m) => !normal.has(m)));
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
            reply_creativity: z.enum(['', 'steady', 'lively']).nullable().optional(),
            reply_hosts: z.enum(['', 'any']).nullable().optional(),
            history_length: z.enum(['', 'short', 'long', 'max']).nullable().optional(),
          })
          .optional(),
        // The whole list of blocked hosts, e.g. after unblocking one.
        blocked_hosts: z.record(z.string(), z.array(z.string().max(200)).max(100)).nullable().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const adultOption = ADULT_ONLY_OPTIONS.some((n) => (body.data.options as any)?.[n] !== undefined);
    if ((body.data.models?.adult !== undefined || adultOption) && !isUnlocked(req)) {
      return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    }
    if (body.data.keys && Object.keys(body.data.keys).length && !req.user!.owner) {
      return reply.code(403).send({ error: 'Only the account that set up the app can change the API keys.' });
    }
    for (const [name, value] of Object.entries(body.data.keys ?? {})) await settings.setKey(name as KeyName, value ?? null);
    for (const kind of ['normal', 'adult'] as ModelKind[]) {
      const list = body.data.models?.[kind];
      if (list !== undefined) await settings.setModels(kind, list);
    }
    for (const [name, value] of Object.entries(body.data.options ?? {})) {
      if (value !== undefined) await settings.setOption(name as OptionName, value);
    }
    if (body.data.blocked_hosts !== undefined) {
      // While Adult mode is off, the adult models' entries (not shown) are kept as they are.
      const hidden = isUnlocked(req) ? new Set<string>() : await adultOnlyModels();
      const kept = Object.fromEntries(Object.entries(await settings.blockedHosts()).filter(([m]) => hidden.has(m)));
      await settings.setBlockedHosts({ ...kept, ...(body.data.blocked_hosts ?? {}) });
    }
    // A changed key may unlock a different set of voices.
    if (body.data.keys) voiceCache.clear();
    return settingsView(req);
  });

  // The models you can pick from (OpenRouter's catalogue), cached for an hour.
  app.get('/models', { preHandler: auth }, async (_req, reply) => {
    if (!modelCache || Date.now() - modelCache.at > 3_600_000) {
      try {
        await loadModels();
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
  // Cached read-aloud audio, by the signed address POST /tts gives out with `link: true`.
  app.get('/media/tts/:id', async (req, reply) => {
    const id = String((req.params as any).id);
    if (!/^[0-9a-f]{64}$/.test(id) || !ttsCacheDir) return reply.code(404).send({ error: 'not found' });
    if (!checkSigned('tts', id, req.query)) return reply.code(403).send({ error: 'This audio link has expired.' });
    const file = join(ttsCacheDir, id);
    let contentType = 'audio/mpeg';
    try {
      contentType = JSON.parse(readFileSync(`${file}.json`, 'utf8')).contentType ?? contentType;
    } catch {
      // no details saved: the services send mp3
    }
    return sendFile(req, reply, file, contentType);
  });

  // Reads text aloud with an online voice. With `link: true` (the app) the answer is a short-lived
  // address for the audio player to load by itself; without it, the audio itself.
  app.post('/tts', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ voice: z.string().min(1), text: z.string().min(1).max(5000), link: z.boolean().optional() })
      .safeParse(req.body);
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
    const asLink = body.data.link && !!file;
    if (file && existsSync(file)) {
      try {
        const meta = JSON.parse(readFileSync(`${file}.json`, 'utf8'));
        if (asLink) return reply.header('X-Cache', 'hit').send({ url: signedPath('tts', cacheId) });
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
      if (asLink) return reply.header('X-Cache', 'miss').send({ url: signedPath('tts', cacheId) });
      return reply.header('Content-Type', speech.contentType).header('X-Cache', 'miss').send(speech.audio);
    } catch (e: any) {
      return reply.code(502).send({ error: e.message });
    }
  });

  // ---- characters (yours, plus any shared with you) ----
  app.get('/characters', { preHandler: auth }, async (req) =>
    withLorebooks(
      await db.query<any>(`SELECT * FROM characters WHERE ($1::boolean OR adult = false) AND ${seeSql(2)} ORDER BY name`, [
        isUnlocked(req),
        req.user!.id,
      ]),
      req,
    ),
  );

  app.post('/characters', { preHandler: auth }, async (req, reply) => {
    const body = characterBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = body.data;
    if (c.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    const rows = await db.query(
      `INSERT INTO characters (id, created_by, name, description, personality, scenario, first_message, example_dialogue, voice_id, adult, appearance, system_prompt,
         speech_style, background, rules, alternate_greetings, creator, creator_notes, folder, card_original, card_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING *`,
      [
        newId(), req.user!.id, c.name, c.description, c.personality, c.scenario, c.first_message, c.example_dialogue, c.voice_id ?? null, c.adult, c.appearance, c.system_prompt,
        c.speech_style, c.background, c.rules, JSON.stringify(c.alternate_greetings), c.creator, c.creator_notes, c.folder.trim(), c.card_original ?? null, c.card_source ?? null,
      ],
    );
    if (!(await setCharacterLorebooks(req, (rows[0] as any).id, c.lorebook_ids))) {
      return reply.code(400).send({ error: 'a chosen lorebook was not found' });
    }
    if (c.tags) await charLib.setTags((rows[0] as any).id, req.user!.id, c.tags);
    return reply.code(201).send((await withLorebooks(rows as any[], req))[0]);
  });

  app.get('/characters/:id', { preHandler: auth }, async (req, reply) => {
    const c = await library.visible('characters', (req.params as any).id, req);
    if (!c) return reply.code(404).send({ error: 'not found' });
    return (await withLorebooks([c], req))[0];
  });

  app.put('/characters/:id', { preHandler: auth }, async (req, reply) => {
    const body = characterBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = body.data;
    if (c.adult && !isUnlocked(req)) return reply.code(404).send({ error: 'not found' });
    const before = await library.owned('characters', (req.params as any).id, req, reply);
    if (!before) return reply;
    // How it was is kept in its version history.
    let lorebooksOk = true;
    const rows = await charLib.withHistory(before.id, async () => {
    const rows = await db.query(
      `UPDATE characters SET name=$2, description=$3, personality=$4, scenario=$5,
         first_message=$6, example_dialogue=$7, voice_id=$8, adult=$9, appearance=$10, system_prompt=$11,
         speech_style=$12, background=$13, rules=$14, alternate_greetings=$15, creator=$16, creator_notes=$17, folder=$18, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [
        (req.params as any).id, c.name, c.description, c.personality, c.scenario, c.first_message, c.example_dialogue, c.voice_id ?? null, c.adult, c.appearance, c.system_prompt,
        c.speech_style, c.background, c.rules, JSON.stringify(c.alternate_greetings), c.creator, c.creator_notes, c.folder.trim(),
      ],
    );
    lorebooksOk = await setCharacterLorebooks(req, (req.params as any).id, c.lorebook_ids);
    if (c.tags) await charLib.setTags(before.id, before.created_by, c.tags);
    return rows;
    });
    if (!lorebooksOk) return reply.code(400).send({ error: 'a chosen lorebook was not found' });
    await spreadAdult(db);
    await shareLinked(db, 'characters', (req.params as any).id);
    return (await withLorebooks(rows as any[], req))[0];
  });

  app.delete('/characters/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await library.owned('characters', (req.params as any).id, req, reply))) return reply;
    const inUse = await db.query('SELECT 1 FROM chats WHERE character_id = $1 LIMIT 1', [(req.params as any).id]);
    if (inUse.length) return reply.code(409).send({ error: 'character has chats' });
    await db.query('DELETE FROM characters WHERE id = $1', [(req.params as any).id]);
    return reply.code(204).send();
  });

  // Your own copy of a character (one shared with you, usually), private to you. Its
  // portrait comes along; lorebooks stay linked if you can see them.
  app.post('/characters/:id/copy', { preHandler: auth }, async (req, reply) => {
    const c = await library.visible('characters', (req.params as any).id, req);
    if (!c) return reply.code(404).send({ error: 'not found' });
    const copyId = newId();
    await db.query(
      `INSERT INTO characters (id, created_by, name, description, personality, scenario, first_message, example_dialogue, voice_id, adult, appearance, system_prompt,
         speech_style, background, rules, alternate_greetings, creator, creator_notes, folder, card_original, card_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        copyId, req.user!.id, `${c.name} (copy)`.slice(0, 200), c.description, c.personality, c.scenario, c.first_message, c.example_dialogue, c.voice_id, c.adult, c.appearance, c.system_prompt,
        c.speech_style, c.background, c.rules, c.alternate_greetings, c.creator, c.creator_notes, c.created_by === req.user!.id ? c.folder : '', c.card_original, c.card_source,
      ],
    );
    const decorated = (await withLorebooks([c], req))[0];
    await charLib.setTags(copyId, req.user!.id, decorated.tags);
    const books = decorated.lorebook_ids;
    for (const b of books) await db.query('INSERT INTO character_lorebooks (character_id, lorebook_id) VALUES ($1,$2)', [copyId, b]);
    await pictures.copyCharacterPictures(req, c.id, copyId);
    const row = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [copyId]))[0];
    return reply.code(201).send((await withLorebooks([row], req))[0]);
  });

  // Body: { fileBase64 } holding a PNG card or a JSON card. Returns the fields so the
  // app can show them for editing; nothing is saved until the user confirms with POST /characters.
  app.post('/characters/import', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1), fileName: z.string().max(300).optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    try {
      const data = Buffer.from(body.data.fileBase64, 'base64');
      const { original, picture, ...card } = parseCard(data, body.data.fileName);
      const kept = original ? JSON.stringify(original) : null;
      return {
        ...card,
        // The app already has a PNG card's picture; an archive's comes back.
        ...(picture && !isPng(data) ? { picture } : {}),
        card_original: kept && kept.length <= 2 * 1024 * 1024 ? kept : null,
      };
    } catch (e: any) {
      return reply.code(422).send({ error: `could not read card: ${e.message}` });
    }
  });

  // Find character cards online (Chub). Adult cards only show while Adult mode is on.
  app.get('/cards/search', { preHandler: auth }, async (req, reply) => {
    const q = z
      .object({
        q: z.string().max(200).default(''),
        page: z.coerce.number().int().min(1).max(200).default(1),
        sort: z.enum(CHUB_SORTS).default('download_count'),
      })
      .safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'invalid search' });
    try {
      return await searchChub(globalThis.fetch, { query: q.data.q, page: q.data.page, sort: q.data.sort, adult: isUnlocked(req) });
    } catch (e) {
      if (e instanceof CardError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
  });

  // Bring in the card at a link (a search result, or one you paste). Like a card file, it
  // opens in the editor first; nothing is saved here.
  app.post('/cards/import-url', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ url: z.string().min(1).max(2000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    try {
      const card = await importFromUrl(globalThis.fetch, body.data.url);
      if (card.adult && !isUnlocked(req)) {
        return reply.code(403).send({ error: 'This character is marked for adults. Turn on Adult mode to bring it in.' });
      }
      return card;
    } catch (e) {
      console.warn(`Card import failed for ${body.data.url}: ${(e as Error).message}`);
      if (e instanceof CardError) return reply.code(e.status).send({ error: e.message });
      return reply.code(502).send({ error: `Couldn't bring in that character: ${(e as Error).message}` });
    }
  });

  // ---- chats ----
  app.get('/chats', { preHandler: auth }, async (req) =>
    db.query(
      `SELECT c.*, ch.name AS character_name, s.name AS scenario_name, u.name AS owner_name,
         COALESCE(ch.portrait_id, (
           SELECT c3.portrait_id FROM chat_characters cc JOIN characters c3 ON c3.id = cc.character_id
           WHERE cc.chat_id = c.id AND c3.portrait_id IS NOT NULL AND ($1::boolean OR c3.adult = false)
           ORDER BY cc.position LIMIT 1
         ), (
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
    ).then((rows: any[]) => rows.map((r) => ({ ...r, replying: replying.has(r.id) || writing.has(r.id) }))),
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
      if (view.character_ids.length && !('rows' in (await library.allVisible('characters', view.character_ids, req)))) {
        return reply.code(404).send({ error: 'scenario not found' });
      }
      const chatId = newId();
      await db.query(
        'INSERT INTO chats (id, created_by, character_id, scenario_id, title, model, adult, together) VALUES ($1,$2,NULL,$3,$4,$5,$6,$7)',
        [chatId, req.user!.id, sc.id, body.data.title ?? sc.name, body.data.model ?? null, sc.adult, body.data.together],
      );
      // The scenario's opening scene, or the only character's first message (and its other greetings).
      const opening = sc.opening.trim();
      const only = view.character_ids.length === 1 ? (await db.query<any>('SELECT * FROM characters WHERE id = $1', [view.character_ids[0]]))[0] : null;
      if (opening) {
        await addMessage(db, { chatId, parentId: null, role: 'assistant', content: fillNames(opening, only?.name || 'the narrator', req.user!.name) });
      } else if (only) {
        await addGreetings(chatId, only, req.user!.name);
      }
      return reply.code(201).send((await db.query('SELECT * FROM chats WHERE id = $1', [chatId]))[0]);
    }

    const ch = await library.visible('characters', body.data.characterId!, req);
    if (!ch) return reply.code(404).send({ error: 'character not found' });
    if (ch.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const chatId = newId();
    await db.query(
      'INSERT INTO chats (id, created_by, character_id, title, model, adult, together) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [chatId, req.user!.id, ch.id, body.data.title ?? `Chat with ${ch.name}`, body.data.model ?? null, ch.adult, body.data.together],
    );
    await addGreetings(chatId, ch, req.user!.name);
    return reply.code(201).send((await db.query('SELECT * FROM chats WHERE id = $1', [chatId]))[0]);
  });

  // A character's opening message, with its other greetings as alternatives you can swipe
  // through (siblings of the first message). The chat starts on the first one.
  async function addGreetings(chatId: string, ch: any, userName: string, speakerId?: string) {
    let others: string[] = [];
    try {
      const list = JSON.parse(ch.alternate_greetings ?? '[]');
      if (Array.isArray(list)) others = list.filter((g) => typeof g === 'string' && g.trim());
    } catch {
      // no other greetings
    }
    const all = [ch.first_message ?? '', ...others].map((g: string) => g.trim()).filter(Boolean);
    if (!all.length) return;
    const first = await addMessage(db, { chatId, parentId: null, role: 'assistant', content: fillNames(all[0], ch.name, userName), speakerId });
    for (const g of all.slice(1)) await addMessage(db, { chatId, parentId: null, role: 'assistant', content: fillNames(g, ch.name, userName), speakerId });
    if (all.length > 1) await db.query('UPDATE chats SET active_leaf = $1 WHERE id = $2', [first.id, chatId]);
  }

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
      // A group chat's members and their settings.
      ...(chat.mode === 'group'
        ? {
            members: ctx.cast.map((c: any) => ({
              id: c.id,
              name: c.name,
              portrait_id: c.portrait_id,
              voice_id: c.voice_id,
              joined_at: c.joined_at,
              sees_all: c.sees_all,
              model: c.member_model,
              instructions: c.member_instructions,
              muted: c.muted,
            })),
          }
        : {}),
      // The names players go by in this chat (their personas), for names on messages.
      persona_names: Object.fromEntries([...(await personasFor(db, chat, (await playersOf(chat)).map((p) => p.id))).entries()].map(([u, p]) => [u, p.name])),
      pictures: await pictures.picturesOf(chat.id),
      videos: await videos.videosOf(chat.id, isUnlocked(req)),
      comics: await comics.comicsOf(chat.id, isUnlocked(req)),
      scenario: ctx.scenario ? { id: ctx.scenario.id, name: ctx.scenario.name } : null,
      rulebook: ctx.rulebook
        ? { id: ctx.rulebook.id, name: ctx.rulebook.name, player_dice: ctx.rulebook.player_dice, ai_dice: ctx.rulebook.ai_dice }
        : null,
      ...(chat.mode === 'story' ? { story: storyOf(chat), writing: writing.get(chat.id) ?? null, write_error: takeWriteError(chat.id) } : {}),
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
    // A group chat's members, in order, with their settings for this chat.
    if (chat.mode === 'group') {
      cast = await db.query<any>(
        `SELECT c.*, cc.joined_at, cc.sees_all, cc.model AS member_model, cc.instructions AS member_instructions, cc.muted, cc.position
         FROM chat_characters cc JOIN characters c ON c.id = cc.character_id WHERE cc.chat_id = $1 ORDER BY cc.position`,
        [chat.id],
      );
    }
    // A story's own cast, added to its scenario's (if any).
    if (chat.mode === 'story') {
      const own = await db.query<any>(
        'SELECT c.* FROM chat_characters cc JOIN characters c ON c.id = cc.character_id WHERE cc.chat_id = $1 ORDER BY cc.position',
        [chat.id],
      );
      cast = [...cast, ...own.filter((c) => !cast.some((x) => x.id === c.id))];
      // A story's scenario sets the scene; its rulebook and dice are for playing, not writing.
      rulebook = null;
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

  // Is a reply being written right now, and how far has it got? The app asks this when its
  // connection dropped mid-reply, to catch up instead of losing the reply.
  app.get('/chats/:id/reply', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    const job = replying.get(chat.id);
    return job ? { replying: true, parentId: job.parentId, text: job.text } : { replying: false, parentId: null, text: '' };
  });

  // The live stream of what the other player does in this chat (server-sent events).
  app.get('/chats/:id/live', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    reply.hijack();
    reply.raw.writeHead(200, SSE_HEADERS);
    const write = (e: object) => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
    write({ type: 'hello' });
    const leave = hub.join(chat.id, { userId: req.user!.id, name: req.user!.name, clientId: clientOf(req), send: write });
    // Coming back in the middle of a reply: show what's written so far straight away.
    const now = replying.get(chat.id);
    if (now?.text) write({ type: 'streaming', parentId: now.parentId, text: now.text });
    // A comment every 15 seconds keeps phones and proxies from closing a quiet connection,
    // and lets the app notice a connection that died without saying so.
    const stopBeat = keepAlive(reply.raw);
    let untrack = () => {};
    const stop = () => {
      stopBeat();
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

  // The old per-chat remote switch. The remote is now always on and nonstop in every chat and
  // story (James's choice), so the prompt ignores these columns; the route stays so an older
  // page doesn't get errors.
  app.put('/chats/:id/device', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ on: z.boolean().optional(), use: z.enum(['sometimes', 'often', 'always', 'nonstop']).optional() }).safeParse(req.body);
    if (!body.success || (body.data.on === undefined && body.data.use === undefined)) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    const rows = await db.query<any>(
      'UPDATE chats SET device_enabled = COALESCE($2, device_enabled), device_use = COALESCE($3, device_use) WHERE id = $1 RETURNING *',
      [chat.id, body.data.on ?? null, body.data.use ?? null],
    );
    hub.emit(chat.id, { type: 'changed' }, clientOf(req));
    return rows[0];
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
    // Summaries that include this message are out of date: they're made again after the next reply.
    await db.query(
      `WITH RECURSIVE sub AS (SELECT id FROM messages WHERE id = $1 UNION ALL SELECT m.id FROM messages m JOIN sub s ON m.parent_id = s.id)
       DELETE FROM chat_summaries WHERE upto_message_id IN (SELECT id FROM sub)`,
      [id],
    );
    return editMessage(db, id, body.data.content);
  });

  // "This reply is nonsense": the host that wrote it isn't used for that model again.
  // The app then writes the reply again (Try again), now on another host.
  app.post('/messages/:id/bad-host', { preHandler: auth }, async (req, reply) => {
    const id = (req.params as any).id;
    const msg = (await db.query<any>('SELECT * FROM messages WHERE id = $1', [id]))[0];
    if (!msg || (await chatIsHidden(req, msg.chat_id))) return reply.code(404).send({ error: 'not found' });
    if (msg.role !== 'assistant' || !msg.model) return reply.code(400).send({ error: "This message wasn't written by a model." });
    let host: string | null = msg.provider ?? null;
    const key = (await settings.key('openrouter')).value;
    if (!host && msg.generation_id && key) {
      host = await lookUpProvider(key, msg.generation_id);
      if (host) await db.query('UPDATE messages SET provider = $2 WHERE id = $1', [id, host]);
    }
    if (!host) return { model: msg.model, host: null, blocked: [] };
    const all = await settings.blockHost(msg.model, host);
    return { model: msg.model, host, blocked: all[msg.model] ?? [] };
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

  // Replies being written right now, per chat. If the phone loses the connection mid-reply
  // (the app went to the background, the network changed), the reply carries on here and the
  // app catches up from GET /chats/:id/reply instead of showing an error.
  const replying = new Map<string, { parentId: string; text: string }>();
  // Writes the AI's next message after `leafId` (a chat reply, or the next part of a story) and
  // saves it. onPiece gets the words as they arrive. Throws if every model fails.
  async function generate(...args: Parameters<typeof writeReply>) {
    const [chat, leafId] = args;
    const job = { parentId: leafId, text: '' };
    replying.set(chat.id, job);
    try {
      return await writeReply(...args);
    } finally {
      if (replying.get(chat.id) === job) replying.delete(chat.id);
    }
  }

  async function writeReply(
    chat: any,
    leafId: string,
    user: { id: string; name: string },
    sender: string | undefined,
    onPiece?: (piece: string) => void,
    // Saved pattern names on the phone asking for this reply (for the remote device).
    devicePatterns: string[] = [],
    // Steering for this reply only; earlier versions' openings to avoid; or a reply to continue.
    extra: { steer?: Steer; avoid?: string[]; continueOf?: { content: string }; speakerId?: string } = {},
  ) {
    const { messages, lore, dice, players, path, story, speaker, turnRolls, aiRoll, historyPlan } = await promptFor(chat, leafId, user, devicePatterns, extra.speakerId);
    return finishReply(chat, leafId, sender, onPiece, extra, { messages, lore, dice, players, path, story, speaker, turnRolls, aiRoll, historyPlan });
  }

  // Everything the AI is sent for the next message after `leafId`, as it would be for a reply.
  // A chat's lorebooks plus its personas', the ones added to just this chat and the ones each
  // player uses in all their chats (nothing adult in a normal chat).
  async function booksFor(chat: any, books: Lorebook[], personaIds: string[], playerIds: string[]) {
    const out = [...books];
    const more = await db.query<any>(
      `SELECT l.* FROM persona_lorebooks pl JOIN lorebooks l ON l.id = pl.lorebook_id WHERE pl.persona_id = ANY($1)
       UNION SELECT l.* FROM chat_lorebooks cl JOIN lorebooks l ON l.id = cl.lorebook_id WHERE cl.chat_id = $2
       UNION SELECT l.* FROM lorebook_global g JOIN lorebooks l ON l.id = g.lorebook_id WHERE g.user_id = ANY($3) AND (l.created_by = g.user_id OR l.shared)`,
      [personaIds, chat.id, playerIds],
    );
    for (const b of more) if ((chat.adult || !b.adult) && !out.some((x: any) => x.id === b.id)) out.push(b);
    return out;
  }

  async function promptFor(chat: any, leafId: string, user: { id: string; name: string }, devicePatterns: string[] = [], speakerId?: string) {
    const ctx = await chatContext(chat);
    const realPlayers = await playersOf(chat);
    // Players go by their persona's name in the story.
    const personas = await personasFor(db, chat, realPlayers.map((p) => p.id));
    const players = realPlayers.map((p) => ({ id: p.id, name: personas.get(p.id) ? aiNameOf(personas.get(p.id)!) : p.name }));
    const playerName = players.find((p) => p.id === user.id)?.name ?? user.name;
    let path = await pathTo(db, leafId);
    // Your memory facts, plus the automatic ones from this branch.
    const memories = await history.memoriesFor(chat.id, path);
    const story = chat.mode === 'story';
    // Personas', this chat's own and everyone's global lorebooks come along too.
    ctx.books = await booksFor(chat, ctx.books, [...personas.values()].map((p) => p.id), realPlayers.map((p) => p.id));

    // A group chat: who speaks next, and what they know (a late joiner only what came after).
    let group: { speaker: any; others: any[]; speakerOf: Record<string, string> } | null = null;
    // A late joiner gets no summary: it would tell them about what came before they joined.
    let lateJoiner = false;
    if (chat.mode === 'group') {
      const speaker = await pickSpeaker(chat, ctx.cast, path, speakerId);
      if (!speaker) throw new Error('This group has no characters in it yet.');
      if (!speaker.sees_all && speaker.joined_at) {
        lateJoiner = true;
        const since = new Date(speaker.joined_at).getTime();
        path = path.filter((m, i) => i === 0 || new Date(m.created_at).getTime() >= since);
      }
      const names = new Map<string, string>(ctx.cast.map((c: any) => [c.id, c.name]));
      const unknown = [...new Set(path.map((m) => m.speaker_id).filter((x): x is string => !!x && !names.has(x)))];
      if (unknown.length) for (const r of await db.query<any>('SELECT id, name FROM characters WHERE id = ANY($1)', [unknown])) names.set(r.id, r.name);
      group = {
        speaker: { ...speaker, instructions: speaker.member_instructions },
        others: ctx.cast.filter((c: any) => c.id !== speaker.id),
        speakerOf: Object.fromEntries(path.filter((m) => m.speaker_id).map((m) => [m.id, names.get(m.speaker_id!) ?? 'Someone'])),
      };
    }

    // Lore notes whose trigger words appear in the recent messages.
    const entries = ctx.books.length
      ? (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = ANY($1)', [ctx.books.map((b) => b.id)])).map(entryFromRow)
      : [];
    const lore = chooseLore(ctx.books, entries, path.map((m) => m.content));
    const loreText = (l: (typeof lore)[number]) => ({ title: l.entry.title, content: l.entry.content, position: l.entry.position ?? 'after' });
    const placedLore = lore.filter((l) => l.entry.position !== 'depth').map(loreText);
    const dice = !story && ctx.rulebook?.ai_dice ? rollAiDice() : null;
    const own = [await settings.option('system_prompt'), chat.adult ? await settings.option('system_prompt_adult') : '']
      .map((t) => t.trim())
      .filter(Boolean)
      .join('\n\n');
    const authorNames = Object.fromEntries(players.map((p) => [p.id, p.name]));

    const replaceBuiltIn = (await settings.option('system_prompt_replace')) === '1';
    const build = (sent: Message[], summary: string | null, startAt: number) =>
      story
      ? buildStoryPrompt({
          title: chat.title,
          options: storyOf(chat),
          cast: ctx.cast,
          scenario: ctx.scenario,
          lore: placedLore,
          memories,
          path: sent,
          startAt,
          summary,
          authors: players.map((p) => p.name),
          authorNames,
          // Your Settings instructions are added, never replace the story writer's own.
          instructions: { own, chat: chat.system_prompt ?? '' },
          // The remote is always on and nonstop (James's choice).
          device: { patterns: devicePatterns, use: 'nonstop' },
        })
      : buildPrompt({
          cast: ctx.cast,
          scenario: ctx.scenario,
          lore: placedLore,
          rulebook: ctx.rulebook,
          aiDice: dice,
          memories,
          path: sent,
          summary,
          playerName,
          players: players.map((p) => p.name),
          authorNames,
          instructions: {
            own,
            replaceBuiltIn,
            chat: chat.system_prompt ?? '',
          },
          device: { patterns: devicePatterns, use: 'nonstop' },
          personas: players.map((p) => personas.get(p.id)).filter((p): p is NonNullable<typeof p> => !!p).map((p) => ({ ...p, name: aiNameOf(p) })),
          group,
        });
    // Long chats: as much of the newest history as fits the model (and Settings › Replies ›
    // Chat history), with a summary of the older part in its place (history.ts).
    const depthLore = lore.filter((l) => l.entry.position === 'depth').reduce((n, l) => n + estimateTokens(l.entry.title + l.entry.content) + 10, 0);
    const fixed = estimateTokens(build([], null, 0).map((m) => m.content).join('\n')) + depthLore + 400;
    const models = await modelsFor(chat, group?.speaker?.member_model);
    const cap = HISTORY_CAPS[await settings.option('history_length')] ?? HISTORY_CAPS[''];
    const budget = historyBudget(contextOf(models, await modelContexts()), fixed, cap);
    const plan = await history.plan(chat, path, budget, !lateJoiner);
    const summary = plan.summary?.content ?? null;
    const messages = story
      ? build(path, summary, path.slice(0, plan.start).filter((m) => m.role !== 'system').length)
      : build(path.slice(plan.start), summary, 0);
    // Macros ({{random}}, {{getvar}}, {{gen::…}}…) in the cards, lore and instructions. Trying them
    // here never changes variables: only your own messages do, when you send them.
    const charName = group?.speaker?.name ?? (ctx.cast.length === 1 ? ctx.cast[0].name : 'the narrator');
    const chatGens = await db.query<any>(
      'SELECT g.*, cg.each_turn, cg.ai_can_roll FROM chat_generators cg JOIN generators g ON g.id = cg.generator_id WHERE cg.chat_id = $1 AND ($2::boolean OR g.adult = false) ORDER BY lower(g.name)',
      [chat.id, !!chat.adult],
    );
    const macros = await world.macroContext(chat, user, { char: charName, userName: playerName, path });
    const fill = (t: string) => runMacros(t, macros);
    messages[0].content = fill(messages[0].content);
    // Generators the AI may roll itself.
    const aiGens = chatGens.filter((g) => g.ai_can_roll);
    if (aiGens.length) {
      messages[0].content += `\n\n## Random generators\nWhen chance should decide something, you can roll one of these by writing its tag in your reply, e.g. {{gen::${aiGens[0].name}}}. The app replaces the tag with the result before anyone sees it, so write the sentence around it.\n${aiGens
        .map((g) => `- {{gen::${g.name}}}${g.description?.trim() ? `: ${g.description.trim()}` : ''}`)
        .join('\n')}`;
    }
    // Generators rolled for every reply.
    const before = macros.rolled?.length ?? 0;
    const turnRolls: { name: string; result: string }[] = [];
    for (const g of chatGens.filter((g) => g.each_turn)) {
      const result = fill(`{{gen::${g.name}}}`);
      if (!result.startsWith('{{gen::')) turnRolls.push({ name: g.name, result });
    }
    macros.rolled?.splice(before);
    const notes = lore
      .filter((l) => l.entry.position === 'depth')
      .map((l) => ({ content: fill(`${l.entry.title ? `[${l.entry.title}] ` : ''}${l.entry.content.trim()}`), depth: l.entry.depth ?? 4, role: l.entry.role ?? 'system' }));
    if (turnRolls.length) {
      notes.push({
        content: `((Chance has decided, for this reply: ${turnRolls.map((r) => `${r.name}: ${r.result}`).join('; ')}. Work it into the story naturally.))`,
        depth: 0,
        role: 'user',
      });
    }
    const placed = insertAtDepth(messages, notes);
    return {
      messages: placed,
      lore,
      dice,
      players,
      path,
      story,
      ctx,
      speaker: group?.speaker ?? null,
      turnRolls,
      historyPlan: plan,
      aiRoll: aiGens.length ? { ...macros, only: AI_MACROS, generators: new Map([...(macros.generators ?? new Map())].filter(([k]) => aiGens.some((g) => g.name.trim().toLowerCase() === k))) } : null,
    };
  }

  // A stretch of the chat as plain text with who wrote each message, for the summary and
  // memory calls (history.ts). Players go by their persona's name; story buttons are left out.
  async function transcriptOf(chat: any, msgs: Message[]): Promise<string> {
    const ctx = await chatContext(chat);
    const realPlayers = await playersOf(chat);
    const personas = await personasFor(db, chat, realPlayers.map((p) => p.id));
    const players = new Map<string, string>(realPlayers.map((p) => [p.id, personas.get(p.id) ? aiNameOf(personas.get(p.id)!) : p.name]));
    const player = players.values().next().value ?? 'Player';
    const chars = new Map<string, string>(ctx.cast.map((c: any) => [c.id, c.name]));
    const unknown = [...new Set(msgs.map((m) => m.speaker_id).filter((x): x is string => !!x && !chars.has(x)))];
    if (unknown.length) for (const r of await db.query<any>('SELECT id, name FROM characters WHERE id = ANY($1)', [unknown])) chars.set(r.id, r.name);
    const story = chat.mode === 'story';
    const ai = story ? 'Story' : ctx.cast.length === 1 ? ctx.cast[0].name : 'Narrator';
    const lines: string[] = [];
    for (const m of msgs) {
      if (m.role === 'system') continue;
      if (m.role === 'user') {
        if (story && isButton(m.content)) continue;
        const who = players.get(m.author_id ?? '') ?? player;
        if (isSkip(m.content)) lines.push(`${who}: (skips this turn)`);
        else lines.push(`${story ? `${who}'s direction` : who}: ${fillNames(m.content, ai, who)}`);
      } else {
        const who = (m.speaker_id && chars.get(m.speaker_id)) || ai;
        lines.push(`${who}: ${fillNames(m.content, who, player)}`);
      }
    }
    return lines.join('\n\n');
  }

  // Who speaks next in a group chat. A speaker you chose; else (unless the chat only takes
  // turns in order) a member named in the newest message; else, with 'smart', the model picks;
  // else the next member after the last one who spoke. Muted members are skipped.
  async function pickSpeaker(chat: any, members: any[], path: Message[], chosen?: string) {
    if (!members.length) return null;
    if (chosen) {
      const m = members.find((x) => x.id === chosen);
      if (m) return m;
    }
    const awake = members.filter((m) => !m.muted).length ? members.filter((m) => !m.muted) : members;
    const lastSpeaker = [...path].reverse().find((m) => m.role === 'assistant' && m.speaker_id)?.speaker_id ?? null;
    const at = members.findIndex((m) => m.id === lastSpeaker);
    const next = [...members.slice(at + 1), ...members.slice(0, at + 1)].find((m) => awake.includes(m) && (awake.length === 1 || m.id !== lastSpeaker)) ?? awake[0];
    if (chat.turn_mode === 'rotate') return next;
    const newest = path[path.length - 1];
    if (newest) {
      // The member named first in the newest message (not whoever wrote it).
      const named = awake
        .filter((m) => m.id !== newest.speaker_id && findKey(newest.content, m.name.split(/\s+/)[0]))
        .map((m) => ({ m, at: newest.content.toLowerCase().indexOf(m.name.split(/\s+/)[0].toLowerCase()) }))
        .sort((a, b) => a.at - b.at)[0];
      if (named) return named.m;
    }
    if (chat.turn_mode === 'smart' && awake.length > 1) {
      try {
        const recent = path.slice(-6).map((m) => `${m.role === 'user' ? 'Player' : (members.find((x) => x.id === m.speaker_id)?.name ?? 'Narrator')}: ${m.content.slice(0, 600)}`).join('\n\n');
        const choices = awake;
        const answer = await chatTools.ask(chat, [
          { role: 'system', content: `You choose who speaks next in a group roleplay. Answer with exactly one name from this list and nothing else: ${choices.map((m) => m.name).join(', ')}.` },
          { role: 'user', content: recent || '(the scene is just starting)' },
        ]);
        const picked = choices.find((m) => answer.toLowerCase().includes(m.name.toLowerCase()));
        if (picked) return picked;
      } catch {
        // fall back to taking turns
      }
    }
    return next;
  }

  async function finishReply(
    chat: any,
    leafId: string,
    sender: string | undefined,
    onPiece: ((piece: string) => void) | undefined,
    extra: Parameters<typeof writeReply>[6] & {},
    p: Pick<Awaited<ReturnType<typeof promptFor>>, 'messages' | 'lore' | 'dice' | 'players' | 'path' | 'story' | 'speaker'> &
      Partial<Pick<Awaited<ReturnType<typeof promptFor>>, 'turnRolls' | 'aiRoll' | 'historyPlan'>>,
  ) {
    const { messages, lore, dice, players, path, story, speaker, turnRolls = [], aiRoll = null, historyPlan } = p;
    const steered = applySteer(messages, extra.steer, {
      avoid: extra.avoid,
      courseNote: chat.course_note ?? '',
      continueFrom: extra.continueOf?.content,
    });
    const result: FallbackResult = { usedBackup: false, failures: [] };
    const pieces = completeWithFallback(
      completer,
      {
        models: await modelsFor(chat, speaker?.member_model),
        messages: steered.messages,
        apiKey: (await settings.key('openrouter')).value,
        firstTokenMs,
        tuning: await settings.tuning(),
        maxTokens: steered.maxTokens,
      },
      result,
    );

    // A prefilled start is part of the reply; a continued reply keeps its words so far.
    const prefill = extra.continueOf ? '' : (extra.steer?.prefill ?? '');
    const before = extra.continueOf?.content ?? '';
    let text = '';
    let started = false;
    // Everyone else looking at it sees the words being written, a few times a second.
    hub.emit(chat.id, { type: 'changed' }, sender);
    let lastShown = 0;
    const showLive = () => {
      if (Date.now() - lastShown < 250) return;
      lastShown = Date.now();
      hub.emit(chat.id, { type: 'streaming', parentId: leafId, text }, sender);
    };
    const finished = () => hub.emit(chat.id, { type: 'changed' }, sender);
    try {
      if (prefill.trim()) {
        text = prefill;
        onPiece?.(prefill);
      }
      for await (const raw of pieces) {
        // The first words after a continued reply or a prefill get a space before them when they need one
        // (the model's leading space is trimmed).
        const joinTo = extra.continueOf ? before : prefill;
        const piece = !started && joinTo ? joinContinuation(joinTo, raw).slice(joinTo.length) : raw;
        started = true;
        text += piece;
        const job = replying.get(chat.id);
        if (job) job.text = before + text;
        onPiece?.(piece);
        showLive();
      }
    } catch (e) {
      finished();
      throw e;
    }
    // Device tags come out of the text (they're carried out by the app as the reply streams in).
    // Done for every chat, so a stray tag is never shown or read aloud.
    const tagged = extractDeviceTags(text);
    // Generators the AI rolled ({{gen::Weather}}) are rolled here and written in.
    let finalText = tagged.text || text;
    const aiRolls: { name: string; result: string }[] = [];
    if (aiRoll && finalText.includes('{{')) {
      const rolledBefore = aiRoll.rolled?.length ?? 0;
      finalText = runMacros(finalText, aiRoll);
      aiRolls.push(...(aiRoll.rolled ?? []).slice(rolledBefore));
    }
    const gens = [...turnRolls, ...aiRolls];
    const rolls = dice || gens.length ? { ...(dice ? { ai: dice } : {}), ...(gens.length ? { gens } : {}) } : undefined;
    const saved = await addMessage(db, {
      chatId: chat.id,
      parentId: leafId,
      role: 'assistant',
      content: before + finalText,
      device: tagged.actions,
      model: result.model,
      provider: result.provider,
      generationId: result.generationId,
      usedBackup: result.usedBackup,
      rolls,
      loreUsed: lore.length ? lore.map((l) => ({ title: l.entry.title, reason: l.reason })) : undefined,
      speakerId: speaker?.id ?? null,
    });
    // In a chat played together, whoever isn't looking hears that the story moved on.
    notifyPlayers(chat, players, null, chat.title, saved.content);
    finished();
    // Course correction every few replies, if it's switched on (in the background).
    if (!story && chat.course_every > 0) {
      const replies = path.filter((m) => m.role === 'assistant').length + 1;
      if (replies % chat.course_every === 0) void chatTools.checkCourse(chat).catch(() => {});
    }
    // Long chats: the summary and memory facts are brought up to date in the background.
    if (historyPlan) void history.afterReply(chat.id, saved.id, historyPlan.budget);
    return saved;
  }

  // Adult chats always use the adult list; normal chats put their own model (if any) first.
  // A group member's own model goes first (in an adult chat, only if it's one of the adult models).
  async function modelsFor(chat: any, memberModel?: string | null): Promise<string[]> {
    if (chat.adult) {
      const adult = (await settings.models('adult')).list;
      return memberModel && adult.includes(memberModel) ? [memberModel, ...adult.filter((m) => m !== memberModel)] : adult;
    }
    const normal = (await settings.models('normal')).list;
    const first = [memberModel, chat.model].filter((m): m is string => !!m);
    return [...new Set([...first, ...normal])];
  }

  // Pattern names the phone sends with a request (only the iPhone app has the device).
  function devicePatternsOf(body: any): string[] {
    const list = Array.isArray(body?.devicePatterns) ? body.devicePatterns : [];
    return list
      .filter((p: unknown): p is string => typeof p === 'string')
      .map((p: string) => p.replace(/[\[\]\n]/g, '').trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 20);
  }

  // Generates the reply to `leafId` and either streams it (SSE) or returns JSON.
  async function replyTo(req: any, reply: any, chat: any, leafId: string, stream: boolean, extra: Parameters<typeof writeReply>[6] = {}) {
    const user = { id: req.user.id, name: req.user.name };
    const sender = clientOf(req);
    const patterns = devicePatternsOf(req.body);
    if (stream) {
      reply.raw.writeHead(200, SSE_HEADERS);
      // Nothing is sent while the model thinks (up to 90 seconds per model, then the backups),
      // and the iPhone gives up on a connection that's quiet for about a minute.
      const stopBeat = keepAlive(reply.raw);
      try {
        const saved = await generate(chat, leafId, user, sender, (piece) => reply.raw.write(`data: ${JSON.stringify({ delta: piece })}\n\n`), patterns, extra);
        reply.raw.write(`data: ${JSON.stringify({ done: true, message: saved })}\n\n`);
      } catch (e: any) {
        reply.raw.write(`data: ${JSON.stringify({ error: e.message })}\n\n`);
      } finally {
        stopBeat();
      }
      reply.raw.end();
      return reply;
    }
    try {
      return reply.code(201).send(await generate(chat, leafId, user, sender, undefined, patterns, extra));
    } catch (e: any) {
      return reply.code(502).send({ error: e.message });
    }
  }

  // ---- stories ----
  // "Write chapters by itself": runs here on the server, so it carries on with the phone locked.
  const writing = new Map<string, { done: number; total: number; stop: boolean; by: string }>();
  const writeErrors = new Map<string, string>();
  const takeWriteError = (chatId: string) => {
    const e = writeErrors.get(chatId);
    writeErrors.delete(chatId);
    return e ?? null;
  };

  async function writeChapters(chatId: string, user: { id: string; name: string }, total: number) {
    const job = { done: 0, total, stop: false, by: user.name };
    writing.set(chatId, job);
    let last = '';
    try {
      while (job.done < job.total && !job.stop) {
        const ok = await locks.run(chatId, async () => {
          const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [chatId]))[0];
          if (!chat) return false;
          // A direction still waiting for its passage is answered first; otherwise the next chapter.
          const leaf = chat.active_leaf && (await db.query<any>('SELECT id, role FROM messages WHERE id = $1', [chat.active_leaf]))[0];
          const ask =
            leaf?.role === 'user'
              ? leaf
              : await addMessage(db, { chatId, parentId: chat.active_leaf ?? null, role: 'user', authorId: user.id, content: NEXT_CHAPTER });
          last = (await generate(chat, ask.id, user, undefined)).content;
          return true;
        });
        if (!ok) break;
        job.done++;
        hub.emit(chatId, { type: 'changed' });
      }
    } catch (e: any) {
      writeErrors.set(chatId, `Stopped after ${job.done} of ${job.total}: ${e.message}`);
    } finally {
      writing.delete(chatId);
      hub.emit(chatId, { type: 'changed' });
    }
    // Tell whoever isn't looking that it's done.
    const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [chatId]))[0];
    if (!chat || !job.done) return;
    const here = hub.present(chatId);
    const to = (await playersOf(chat)).map((p) => p.id).filter((id) => !here.has(id));
    void push.notify(to, 'stories', {
      title: chat.title,
      body: chat.adult || !last ? `${job.done} new ${job.done === 1 ? 'chapter is' : 'chapters are'} ready.` : `${job.done === 1 ? 'A new chapter is' : `${job.done} new chapters are`} ready: ${preview(last.replace(/^#+\s*/, ''), 100)}`,
      url: `#/chats/${chatId}`,
      tag: `story-${chatId}`,
    });
  }

  app.post('/stories', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        title: z.string().trim().min(1).max(200),
        characterIds: z.array(z.string()).max(20).default([]),
        scenarioId: z.string().optional(),
        adult: z.boolean().default(false),
        model: z.string().optional(),
        story: storyOptionsSchema.default(storyOptionsSchema.parse({})),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const unlocked = isUnlocked(req);
    if (body.data.adult && !unlocked) return reply.code(403).send({ error: 'Turn on Adult mode first.' });
    let adult = body.data.adult;
    let scenarioId: string | null = null;
    if (body.data.scenarioId) {
      const sc = await library.visible('scenarios', body.data.scenarioId, req);
      if (!sc) return reply.code(404).send({ error: 'scenario not found' });
      scenarioId = sc.id;
      adult ||= !!sc.adult;
    }
    const ids = [...new Set(body.data.characterIds)];
    const chars = ids.length ? await db.query<any>('SELECT * FROM characters WHERE id = ANY($1)', [ids]) : [];
    if (chars.length !== ids.length || chars.some((c) => !canSeeItem(c, req))) return reply.code(404).send({ error: 'character not found' });
    adult ||= chars.some((c) => c.adult);
    if (adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const chatId = newId();
    await db.transaction(async (q) => {
      await q(
        `INSERT INTO chats (id, created_by, character_id, scenario_id, title, model, adult, mode, story)
         VALUES ($1,$2,NULL,$3,$4,$5,$6,'story',$7)`,
        [chatId, req.user!.id, scenarioId, body.data.title, body.data.model ?? null, adult, JSON.stringify(body.data.story)],
      );
      for (const [i, id] of ids.entries()) {
        await q('INSERT INTO chat_characters (chat_id, character_id, position) VALUES ($1,$2,$3)', [chatId, id, i]);
      }
    });
    return reply.code(201).send((await db.query('SELECT * FROM chats WHERE id = $1', [chatId]))[0]);
  });

  async function storyFor(req: FastifyRequest, reply: FastifyReply) {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return null;
    if (chat.mode !== 'story') {
      reply.code(400).send({ error: 'This is a chat, not a story.' });
      return null;
    }
    return chat;
  }

  // Change a story's title, cast and settings (premise, outline, point of view...).
  app.put('/chats/:id/story', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        title: z.string().trim().min(1).max(200).optional(),
        characterIds: z.array(z.string()).max(20).optional(),
        story: storyPatchSchema.optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await storyFor(req, reply);
    if (!chat) return reply;
    const story = { ...storyOf(chat), ...(body.data.story ?? {}) };
    let adult = chat.adult;
    if (body.data.characterIds) {
      const ids = [...new Set(body.data.characterIds)];
      const chars = ids.length ? await db.query<any>('SELECT * FROM characters WHERE id = ANY($1)', [ids]) : [];
      // Characters already in the story stay, even ones you couldn't add now (the other person's, in a shared story).
      const already = new Set((await db.query<any>('SELECT character_id FROM chat_characters WHERE chat_id = $1', [chat.id])).map((r) => r.character_id));
      const ok = (c: any) => (already.has(c.id) ? !c.adult || isUnlocked(req) : canSeeItem(c, req));
      if (chars.length !== ids.length || !chars.every(ok)) return reply.code(404).send({ error: 'character not found' });
      // Adult characters make the story adult (and once adult, it stays adult).
      if (chars.some((c) => c.adult) && !adult) {
        if (!(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
        adult = true;
      }
      await db.transaction(async (q) => {
        await q('DELETE FROM chat_characters WHERE chat_id = $1', [chat.id]);
        for (const [i, id] of ids.entries()) {
          await q('INSERT INTO chat_characters (chat_id, character_id, position) VALUES ($1,$2,$3)', [chat.id, id, i]);
        }
      });
    }
    const rows = await db.query<any>('UPDATE chats SET title = $2, story = $3, adult = $4, updated_at = now() WHERE id = $1 RETURNING *', [
      chat.id,
      body.data.title ?? chat.title,
      JSON.stringify(story),
      adult,
    ]);
    return { chat: rows[0], story };
  });

  // "Plan the story": writes an outline from the premise and cast (and the story so far), saves it.
  app.post('/chats/:id/outline', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ chapters: z.number().int().min(1).max(50).optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await storyFor(req, reply);
    if (!chat) return reply;
    if (chat.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const ctx = await chatContext(chat);
    const options = { ...storyOf(chat), ...(body.data.chapters ? { chapters: body.data.chapters } : {}) };
    const path = await pathTo(db, chat.active_leaf);
    const own = [await settings.option('system_prompt'), chat.adult ? await settings.option('system_prompt_adult') : '', chat.system_prompt ?? '']
      .map((t) => t.trim())
      .filter(Boolean)
      .join('\n\n');
    const messages = outlinePrompt({
      title: chat.title,
      options,
      cast: ctx.cast,
      scenario: ctx.scenario,
      storySoFar: path.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n\n'),
      own,
    });
    let text = '';
    try {
      for await (const piece of completeWithFallback(
        completer,
        { models: await modelsFor(chat), messages, apiKey: (await settings.key('openrouter')).value, firstTokenMs, tuning: await settings.tuning() },
        { usedBackup: false, failures: [] },
      )) {
        text += piece;
      }
    } catch (e: any) {
      return reply.code(502).send({ error: `Couldn't plan the story: ${e.message}` });
    }
    const outline = text.replace(/^```\w*|```$/g, '').trim().slice(0, 30000);
    if (!outline) return reply.code(502).send({ error: "Couldn't plan the story. Try again." });
    const story = { ...options, outline };
    const rows = await db.query<any>('UPDATE chats SET story = $2, updated_at = now() WHERE id = $1 RETURNING *', [chat.id, JSON.stringify(story)]);
    return { chat: rows[0], story };
  });

  app.post('/chats/:id/write', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ chapters: z.number().int().min(1).max(20) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await storyFor(req, reply);
    if (!chat) return reply;
    if (chat.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    if (writing.has(chat.id)) return reply.code(409).send({ error: 'This story is already being written.' });
    writeErrors.delete(chat.id);
    void writeChapters(chat.id, { id: req.user!.id, name: req.user!.name }, body.data.chapters);
    return reply.code(202).send({ writing: writing.get(chat.id) });
  });

  app.post('/chats/:id/write/stop', { preHandler: auth }, async (req, reply) => {
    const chat = await storyFor(req, reply);
    if (!chat) return reply;
    const job = writing.get(chat.id);
    // Stops after the chapter being written now.
    if (job) job.stop = true;
    return { writing: job ?? null };
  });

  // Send a message. parentId lets you continue from an earlier message (that starts a new branch).
  app.post('/chats/:id/messages', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        content: z.string().min(1),
        parentId: z.string().nullable().optional(),
        stream: z.boolean().default(true),
        // false: just add your message (e.g. to let the other player add theirs first).
        reply: z.boolean().default(true),
        steer: steerSchema.optional(),
        // A group chat: who answers (otherwise the chat picks).
        speakerId: z.string().optional(),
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
    const rolled = chat.mode === 'story' ? null : applyRollCommand(body.data.content);
    if (rolled && 'error' in rolled) return reply.code(400).send({ error: rolled.error });
    // Macros in your message ({{roll:d20}}, {{setvar::…}}, {{gen::…}}) are filled in as it's sent.
    let content = rolled ? rolled.content : body.data.content;
    if (content.includes('{{')) {
      const cast = (await chatContext(chat)).cast;
      const path = await pathTo(db, parentId);
      const macros = await world.macroContext(chat, req.user!, { char: cast.length === 1 ? cast[0].name : 'the narrator', path });
      content = runMacros(content, macros).trim() || content;
      await macros.save();
    }
    const userMsg = await addMessage(db, {
      chatId: chat.id,
      parentId,
      role: 'user',
      authorId: req.user!.id,
      content,
      rolls: rolled ? { player: rolled.roll } : undefined,
    });
    if (chat.together && !isButton(userMsg.content)) {
      const text = isSkip(userMsg.content) ? `${req.user!.name} skipped their turn.` : userMsg.content;
      notifyPlayers(chat, await playersOf(chat), req.user!.id, `${req.user!.name} · ${chat.title}`, text);
    }
    if (!body.data.reply) return reply.code(201).send(userMsg);
    return replyTo(req, reply, chat, userMsg.id, body.data.stream, { steer: body.data.steer, speakerId: body.data.speakerId });
    });
  });

  // Get the AI's reply now, to the messages waiting at the end of the chat.
  app.post('/chats/:id/reply', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ stream: z.boolean().default(true), steer: steerSchema.optional(), speakerId: z.string().optional() })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const found = await chatFor(req, reply, (req.params as any).id);
    if (!found) return;
    if (found.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    return locks.run(found.id, async () => {
      const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [found.id]))[0];
      const leaf = chat.active_leaf && (await db.query<any>('SELECT role FROM messages WHERE id = $1', [chat.active_leaf]))[0];
      // In a group, another member can answer after a reply (that's how members talk to each other).
      if (chat.mode === 'group') {
        if (!chat.active_leaf) return reply.code(409).send({ error: 'Say something first.' });
      } else if (!leaf || leaf.role !== 'user') {
        return reply.code(409).send({ error: 'The AI has already replied.' });
      }
      return replyTo(req, reply, chat, chat.active_leaf, body.data.stream, { steer: body.data.steer, speakerId: body.data.speakerId });
    });
  });

  // Try again: a new assistant reply as a sibling of `messageId`. Steering is optional; unless
  // vary is false, the AI is shown how earlier versions began so the new one comes out different.
  app.post('/chats/:id/regenerate', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ messageId: z.string(), stream: z.boolean().default(true), steer: steerSchema.optional(), vary: z.boolean().default(true) })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    if (chat.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const target = (await db.query<any>('SELECT * FROM messages WHERE id = $1 AND chat_id = $2', [body.data.messageId, chat.id]))[0];
    if (!target || target.role !== 'assistant' || !target.parent_id) {
      return reply.code(400).send({ error: 'can only regenerate an assistant reply that follows a message' });
    }
    const avoid = body.data.vary
      ? (await siblings(db, target.id)).filter((m) => m.role === 'assistant').slice(-5).map((m) => openingOf(m.content))
      : [];
    // In a group, the same member writes the new version.
    return locks.run(chat.id, () => replyTo(req, reply, chat, target.parent_id, body.data.stream, { steer: body.data.steer, avoid, speakerId: target.speaker_id ?? undefined }));
  });

  // Continue: the AI carries on a reply from where it stopped. The longer reply is saved as a
  // new version beside the old one (swipe back to undo).
  app.post('/chats/:id/continue', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ messageId: z.string(), stream: z.boolean().default(true), steer: steerSchema.optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    if (chat.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const target = (await db.query<any>('SELECT * FROM messages WHERE id = $1 AND chat_id = $2', [body.data.messageId, chat.id]))[0];
    if (!target || target.role !== 'assistant') return reply.code(400).send({ error: 'Only a reply from the AI can be continued.' });
    const { prefill: _p, ...steer } = body.data.steer ?? {};
    return locks.run(chat.id, () =>
      replyTo(req, reply, chat, target.parent_id, body.data.stream, { steer, continueOf: { content: target.content }, speakerId: target.speaker_id ?? undefined }),
    );
  });

  // ---- group chats ----
  const memberBody = z.object({
    character_id: z.string(),
    sees_all: z.boolean().default(false),
    model: z.string().max(200).nullable().default(null),
    instructions: z.string().max(5000).default(''),
    muted: z.boolean().default(false),
  });

  // Checks the characters exist, can be seen, and says whether any is adult.
  async function groupCast(req: FastifyRequest, ids: string[]) {
    const rows = await library.allVisible('characters', [...new Set(ids)], req);
    if ('bad' in rows) return null;
    return { rows: rows.rows, adult: rows.rows.some((c: any) => c.adult) };
  }

  // A group chat: several characters, each answering as themselves. The first one's opening
  // message starts it.
  app.post('/groups', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        title: z.string().trim().max(200).optional(),
        characterIds: z.array(z.string()).min(2).max(12),
        together: z.boolean().default(false),
        turnMode: z.enum(['rotate', 'addressed', 'smart']).default('addressed'),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'A group needs at least two characters (at most 12).' });
    const cast = await groupCast(req, body.data.characterIds);
    if (!cast) return reply.code(404).send({ error: 'character not found' });
    if (cast.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const chatId = newId();
    const names = cast.rows.map((c: any) => c.name);
    const title = body.data.title || (names.length > 3 ? `${names.slice(0, 3).join(', ')} and others` : names.join(', '));
    await db.query(
      `INSERT INTO chats (id, created_by, title, adult, together, mode, turn_mode) VALUES ($1,$2,$3,$4,$5,'group',$6)`,
      [chatId, req.user!.id, title.slice(0, 200), cast.adult, body.data.together, body.data.turnMode],
    );
    let i = 0;
    for (const c of cast.rows) await db.query('INSERT INTO chat_characters (chat_id, character_id, position) VALUES ($1,$2,$3)', [chatId, c.id, i++]);
    const first = cast.rows.find((c: any) => c.first_message.trim());
    if (first) await addGreetings(chatId, first, req.user!.name, first.id);
    return reply.code(201).send((await db.query('SELECT * FROM chats WHERE id = $1', [chatId]))[0]);
  });

  // The members and their settings, in order. Someone new joins now (and knows only what
  // comes next, unless sees_all); someone left out leaves (their replies stay).
  app.put('/chats/:id/members', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ members: z.array(memberBody).min(1).max(12) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'A group needs at least one character (at most 12).' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    if (chat.mode !== 'group') return reply.code(400).send({ error: 'Only group chats have members.' });
    const cast = await groupCast(req, body.data.members.map((m) => m.character_id));
    if (!cast) return reply.code(404).send({ error: 'character not found' });
    // An adult member makes the chat adult, which needs Adult mode on.
    if (cast.adult && !chat.adult && !isUnlocked(req)) return reply.code(404).send({ error: 'character not found' });
    await db.transaction(async (q) => {
      const before = new Set((await q<any>('SELECT character_id FROM chat_characters WHERE chat_id = $1', [chat.id])).map((r) => r.character_id));
      const keep = body.data.members.map((m) => m.character_id);
      await q('DELETE FROM chat_characters WHERE chat_id = $1 AND NOT (character_id = ANY($2))', [chat.id, keep]);
      let i = 0;
      for (const m of body.data.members) {
        if (before.has(m.character_id)) {
          await q('UPDATE chat_characters SET position=$3, sees_all=$4, model=$5, instructions=$6, muted=$7 WHERE chat_id=$1 AND character_id=$2', [
            chat.id, m.character_id, i++, m.sees_all, m.model?.trim() || null, m.instructions, m.muted,
          ]);
        } else {
          await q('INSERT INTO chat_characters (chat_id, character_id, position, sees_all, model, instructions, muted) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
            chat.id, m.character_id, i++, m.sees_all, m.model?.trim() || null, m.instructions, m.muted,
          ]);
        }
      }
      if (cast.adult && !chat.adult) await q('UPDATE chats SET adult = true WHERE id = $1', [chat.id]);
    });
    return (await chatContext({ ...chat, adult: chat.adult || cast.adult })).cast.map((c: any) => ({
      id: c.id, name: c.name, portrait_id: c.portrait_id, voice_id: c.voice_id, joined_at: c.joined_at, sees_all: c.sees_all,
      model: c.member_model, instructions: c.member_instructions, muted: c.muted,
    }));
  });

  app.put('/chats/:id/turns', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ mode: z.enum(['rotate', 'addressed', 'smart']) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    return (await db.query<any>('UPDATE chats SET turn_mode = $2 WHERE id = $1 RETURNING *', [chat.id, body.data.mode]))[0];
  });

  // ---- memory (editable facts per chat) ----
  app.get('/chats/:id/memories', { preHandler: auth }, async (req, reply) => {
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    // Automatic facts from another version of the chat are listed, marked as not used here.
    const onBranch = new Set((await pathTo(db, chat.active_leaf)).map((m) => m.id));
    const rows = await db.query<any>('SELECT * FROM memories WHERE chat_id = $1 ORDER BY pinned DESC, created_at', [chat.id]);
    return rows.map((m) => ({ ...m, on_branch: !m.auto || onBranch.has(m.source_message_id) }));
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
    // An automatic fact you edit becomes yours (used on every branch).
    const rows = await db.query(
      `UPDATE memories SET fact=$2, pinned=$3,
         auto = CASE WHEN fact = $2 THEN auto ELSE false END,
         source_message_id = CASE WHEN fact = $2 THEN source_message_id ELSE NULL END
       WHERE id=$1 RETURNING *`,
      [(req.params as any).id, body.data.fact, body.data.pinned],
    );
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
