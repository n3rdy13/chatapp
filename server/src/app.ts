import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { createUser, login, requireAuth, verifyPassword } from './auth.js';
import { parseCard } from './cards.js';
import { addMessage, newestLeafUnder, pathTo, siblings } from './tree.js';
import { buildPrompt } from './prompt.js';
import { DEFAULT_MODEL, completeWithFallback, type Completer, type FallbackResult } from './llm.js';
import { KEY_NAMES, OPTION_DEFAULTS, Settings, hint, type KeyName, type ModelKind, type OptionName } from './settings.js';
import { defaultVoiceServices, parseVoice, type VoiceOption, type VoiceProvider, type VoiceService } from './voices.js';
import { fetchOpenRouterModels, type ModelInfo } from './models.js';

const characterBody = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  personality: z.string().default(''),
  scenario: z.string().default(''),
  first_message: z.string().default(''),
  example_dialogue: z.string().default(''),
  voice_id: z.string().nullable().optional(),
  adult: z.boolean().default(false),
});

// The app sends this header only while the adult profile is unlocked (Face ID or passcode).
const isUnlocked = (req: FastifyRequest) => req.headers['x-adult-unlocked'] === '1';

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
  // Where made audio (and later pictures) is kept. Unset: nothing is kept.
  mediaDir?: string;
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

  // The web app (built into web/dist) is served from the same address as the API.
  // It uses #/ routes, so only "/" and its static files are needed here.
  if (webDir && existsSync(resolve(webDir, 'index.html'))) {
    app.register(fastifyStatic, { root: resolve(webDir), index: ['index.html'], wildcard: false });
  }

  // Look up a chat; adult chats look like they don't exist while locked.
  async function chatFor(req: FastifyRequest, reply: FastifyReply, id: string) {
    const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [id]))[0];
    if (!chat || (chat.adult && !isUnlocked(req))) {
      reply.code(404).send({ error: 'not found' });
      return null;
    }
    return chat;
  }

  async function chatIsHidden(req: FastifyRequest, chatId: string) {
    const rows = await db.query<{ adult: boolean }>('SELECT adult FROM chats WHERE id = $1', [chatId]);
    return !rows[0] || (rows[0].adult && !isUnlocked(req));
  }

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
    return result;
  });

  app.get('/me', { preHandler: auth }, async (req) => ({ ...req.user, adult_model_configured: await adultReady() }));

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
    for (const name of Object.keys(OPTION_DEFAULTS) as OptionName[]) options[name] = await settings.option(name);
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
        options: z.object({ elevenlabs_model: z.string().nullable().optional() }).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (body.data.models?.adult !== undefined && !isUnlocked(req)) {
      return reply.code(403).send({ error: 'unlock adult profile first' });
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
      const key = (await settings.key(provider)).value;
      if (!key) {
        out[provider] = { configured: false, voices: [] };
        continue;
      }
      const cached = voiceCache.get(provider);
      if (cached && Date.now() - cached.at < 600_000) {
        out[provider] = { configured: true, voices: cached.list };
        continue;
      }
      try {
        const list = await voiceServices[provider].list(key);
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
    const key = (await settings.key(parsed.provider)).value;
    const service = parsed.provider === 'elevenlabs' ? 'ElevenLabs' : 'Venice';
    if (!key) return reply.code(409).send({ error: `Add your ${service} key in Settings › Voices first.` });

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
      const speech = await voiceServices[parsed.provider].speak(key, parsed.rest, body.data.text, { elevenlabsModel });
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
    db.query('SELECT * FROM characters WHERE ($1::boolean OR adult = false) ORDER BY name', [isUnlocked(req)]),
  );

  app.post('/characters', { preHandler: auth }, async (req, reply) => {
    const body = characterBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = body.data;
    if (c.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'unlock adult profile first' });
    const rows = await db.query(
      `INSERT INTO characters (id, created_by, name, description, personality, scenario, first_message, example_dialogue, voice_id, adult)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [newId(), req.user!.id, c.name, c.description, c.personality, c.scenario, c.first_message, c.example_dialogue, c.voice_id ?? null, c.adult],
    );
    return reply.code(201).send(rows[0]);
  });

  app.get('/characters/:id', { preHandler: auth }, async (req, reply) => {
    const rows = await db.query<any>('SELECT * FROM characters WHERE id = $1', [(req.params as any).id]);
    const c = rows[0];
    if (!c || (c.adult && !isUnlocked(req))) return reply.code(404).send({ error: 'not found' });
    return c;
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
         first_message=$6, example_dialogue=$7, voice_id=$8, adult=$9, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [(req.params as any).id, c.name, c.description, c.personality, c.scenario, c.first_message, c.example_dialogue, c.voice_id ?? null, c.adult],
    );
    return rows[0];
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
      `SELECT c.*, ch.name AS character_name FROM chats c
       JOIN characters ch ON ch.id = c.character_id
       WHERE ($1::boolean OR c.adult = false)
       ORDER BY c.updated_at DESC`,
      [isUnlocked(req)],
    ),
  );

  app.post('/chats', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ characterId: z.string(), title: z.string().optional(), model: z.string().optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const ch = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [body.data.characterId]))[0];
    if (!ch || (ch.adult && !isUnlocked(req))) return reply.code(404).send({ error: 'character not found' });
    if (ch.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const chatId = newId();
    await db.query(
      'INSERT INTO chats (id, created_by, character_id, title, model, adult) VALUES ($1,$2,$3,$4,$5,$6)',
      [chatId, req.user!.id, ch.id, body.data.title ?? `Chat with ${ch.name}`, body.data.model ?? null, ch.adult],
    );
    if (ch.first_message.trim()) {
      await addMessage(db, { chatId, parentId: null, role: 'assistant', content: ch.first_message });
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
    return { chat, messages: withBranches };
  });

  app.get('/messages/:id/siblings', { preHandler: auth }, async (req, reply) => {
    const msg = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [(req.params as any).id]))[0];
    if (!msg || (await chatIsHidden(req, msg.chat_id))) return reply.code(404).send({ error: 'not found' });
    return siblings(db, (req.params as any).id);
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
  async function replyTo(req: any, reply: any, chat: any, leafId: string, stream: boolean) {
    const character = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [chat.character_id]))[0];
    const memories = (
      await db.query<{ fact: string }>('SELECT fact FROM memories WHERE chat_id = $1 ORDER BY pinned DESC, created_at', [chat.id])
    ).map((r) => r.fact);
    const path = await pathTo(db, leafId);
    const messages = buildPrompt({ character, memories, path, playerName: req.user.name });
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
      });

    let text = '';
    if (stream) {
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      try {
        for await (const piece of pieces) {
          text += piece;
          reply.raw.write(`data: ${JSON.stringify({ delta: piece })}\n\n`);
        }
        const saved = await save();
        reply.raw.write(`data: ${JSON.stringify({ done: true, message: saved })}\n\n`);
      } catch (e: any) {
        reply.raw.write(`data: ${JSON.stringify({ error: e.message })}\n\n`);
      }
      reply.raw.end();
      return reply;
    }
    try {
      for await (const piece of pieces) text += piece;
    } catch (e: any) {
      return reply.code(502).send({ error: e.message });
    }
    return reply.code(201).send(await save());
  }

  // Send a message. parentId lets you continue from an earlier message (that starts a new branch).
  app.post('/chats/:id/messages', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ content: z.string().min(1), parentId: z.string().nullable().optional(), stream: z.boolean().default(true) })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await chatFor(req, reply, (req.params as any).id);
    if (!chat) return;
    if (chat.adult && !(await adultReady())) return reply.code(409).send({ error: NO_ADULT_MODEL });
    const parentId = body.data.parentId === undefined ? chat.active_leaf : body.data.parentId;
    if (parentId) {
      const p = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [parentId]))[0];
      if (!p || p.chat_id !== chat.id) return reply.code(404).send({ error: 'parent not in chat' });
    }
    const userMsg = await addMessage(db, { chatId: chat.id, parentId, role: 'user', authorId: req.user!.id, content: body.data.content });
    return replyTo(req, reply, chat, userMsg.id, body.data.stream);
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
    return replyTo(req, reply, chat, target.parent_id, body.data.stream);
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
