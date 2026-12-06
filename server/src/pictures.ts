import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { completeWithFallback, type Completer, type FallbackResult } from './llm.js';
import type { Settings } from './settings.js';
import { tryKeys, type NamedKey } from './keys.js';
import { isUnlocked } from './library.js';
import { pathTo } from './tree.js';
import {
  IMAGE_PROVIDERS,
  autoPick,
  parseImageModel,
  sniffImage,
  type ImageModel,
  type ImageProvider,
  type ImageService,
  type ImageShape,
} from './images.js';

// Pictures in chats, and character portraits.
// The app writes the picture's description (the "prompt") from the recent story with your
// text model, you can edit it, then a picture model draws it. Files are kept on the server.

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const shapeSchema = z.enum(['portrait', 'square', 'landscape']).default('portrait');

const clip = (s: string, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export class PictureError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export function registerPictures(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  deps: {
    settings: Settings;
    completer: Completer;
    firstTokenMs?: number;
    imageServices: Record<ImageProvider, ImageService>;
    mediaDir?: string;
    chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any>;
    chatContext: (chat: any) => Promise<{ cast: any[]; scenario: any }>;
    chatIsHidden: (req: FastifyRequest, chatId: string | null) => Promise<boolean>;
  },
) {
  const { settings, completer, firstTokenMs, imageServices } = deps;
  const dir = deps.mediaDir ? join(deps.mediaDir, 'pictures') : null;
  if (dir) mkdirSync(dir, { recursive: true });
  const fileOf = (p: { id: string; mime: string }) => join(dir!, `${p.id}.${EXT[p.mime] ?? 'img'}`);

  // ---------- which picture model ----------
  const listCache = new Map<ImageProvider, { at: number; key: string; list: ImageModel[] }>();
  async function listFor(provider: ImageProvider): Promise<{ configured: boolean; models: ImageModel[]; error?: string }> {
    const keys = await settings.keys(provider);
    if (!keys.length) return { configured: false, models: [] };
    const key = keys.map((k) => k.value).join('|');
    const cached = listCache.get(provider);
    if (cached && cached.key === key && Date.now() - cached.at < 3_600_000) return { configured: true, models: cached.list };
    try {
      const list = await tryKeys(keys, (k) => imageServices[provider].list(k));
      listCache.set(provider, { at: Date.now(), key, list });
      return { configured: true, models: list };
    } catch (e: any) {
      return { configured: true, models: [], error: e.message };
    }
  }

  async function autoChoice(adult: boolean) {
    const lists: Partial<Record<ImageProvider, ImageModel[]>> = {};
    for (const p of IMAGE_PROVIDERS) lists[p] = (await listFor(p)).models;
    return autoPick(adult, lists);
  }

  async function modelFor(adult: boolean): Promise<{ provider: ImageProvider; model: string; keys: NamedKey[] }> {
    const chosen = parseImageModel(await settings.option(adult ? 'image_model_adult' : 'image_model'));
    const pick = chosen ?? (await autoChoice(adult));
    if (!pick) {
      throw new PictureError(
        adult
          ? 'Adult pictures need a Venice key. Add it in Settings › Venice.'
          : 'Pictures need an OpenRouter or Venice key. Add one in Settings.',
      );
    }
    const keys = await settings.keys(pick.provider);
    if (!keys.length) {
      throw new PictureError(
        `The chosen picture model uses ${pick.provider === 'venice' ? 'Venice' : 'OpenRouter'}, but there's no key for it. Add one in Settings.`,
      );
    }
    return { ...pick, keys };
  }

  // ---------- writing the prompt ----------
  // kind: a still picture, a short video, or the movement to add to an existing picture.
  type PromptKind = 'picture' | 'video' | 'motion';
  async function writePrompt(adult: boolean, task: string, material: string, kind: PromptKind = 'picture'): Promise<string> {
    const style = (await settings.option('picture_style')).trim();
    const opening = {
      picture:
        'You write prompts for an AI image generator. Output only the prompt: one paragraph of 40–110 words of plain, concrete visual description in the present tense.',
      video:
        'You write prompts for an AI video generator. Output only the prompt: one paragraph of 50–120 words describing one continuous shot of a few seconds, in the present tense.',
      motion:
        'You write prompts for an AI video generator that brings an existing picture to life. Output only the prompt: 25–70 words in the present tense.',
    }[kind];
    const how = {
      picture:
        'Describe each person shown using their appearance notes exactly (age, build, hair, eyes, skin, clothing, distinguishing features), plus pose and expression. Then the setting, lighting, mood and camera framing.',
      video:
        'Describe each person shown using their appearance notes exactly (age, build, hair, eyes, skin, clothing), then what they do and how they move, how the camera moves (e.g. slow push in, pan, handheld), the setting, lighting and mood. Keep the action simple enough for a few seconds.',
      motion:
        'The picture already shows who and where. Describe only what moves and how: body movement, expressions, hair and clothes, things in the scene (wind, fire, water, light), and the camera movement. Keep it subtle and natural, a few seconds long.',
    }[kind];
    const system = [
      opening,
      task,
      how,
      `No names (the generator doesn't know them), no words or captions on screen, no story summary, no lists.${kind === 'picture' ? ' No dialogue.' : ''}`,
      kind === 'motion'
        ? ''
        : style
          ? `Visual style: ${style}. Say it in the prompt.`
          : 'Choose a visual style that suits the story and say it in the prompt.',
      adult
        ? 'This is for an adult (18+) story: nudity and explicit content between adults are allowed when the scene calls for it. Everyone shown must be clearly adult.'
        : 'Keep it non-explicit: no nudity or sexual content.',
    ]
      .filter(Boolean)
      .join('\n');
    const models = (await settings.models(adult ? 'adult' : 'normal')).list;
    const result: FallbackResult = { usedBackup: false, failures: [] };
    let text = '';
    try {
      for await (const piece of completeWithFallback(
        completer,
        {
          models,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: material },
          ],
          apiKey: (await settings.key('openrouter')).value,
          firstTokenMs,
        },
        result,
      )) {
        text += piece;
      }
    } catch (e: any) {
      throw new PictureError(`Couldn't write the ${kind === 'picture' ? 'picture' : 'video'} description: ${e.message}`, 502);
    }
    const prompt = text
      .replace(/^```\w*|```$/g, '')
      .replace(/^\s*(prompt|image prompt|video prompt)\s*:\s*/i, '')
      .replace(/^["“]|["”]$/g, '')
      .trim();
    if (!prompt) throw new PictureError(`Couldn't write the ${kind === 'picture' ? 'picture' : 'video'} description. Try again.`, 502);
    return prompt.slice(0, 2000);
  }

  const appearanceOf = (c: any) =>
    c.appearance?.trim() ? `Appearance: ${clip(c.appearance, 800)}` : c.description?.trim() ? `Appearance (from their description): ${clip(c.description, 500)}` : 'Appearance: not described';

  async function promptForChat(req: FastifyRequest, chat: any, messageId: string | null, kind: PromptKind = 'picture') {
    const ctx = await deps.chatContext(chat);
    const leaf = messageId ?? chat.active_leaf;
    const path = await pathTo(db, leaf);
    if (messageId && !path.length) throw new PictureError('message not found', 404);
    const recent = path.filter((m) => m.role !== 'system').slice(-6);
    const users = new Map((await db.query<any>('SELECT id, name FROM users')).map((u: any) => [u.id, u.name]));
    const speaker = (m: any) =>
      m.role === 'user'
        ? (users.get(m.author_id) ?? req.user!.name)
        : ctx.cast.length === 1 && !ctx.scenario
          ? ctx.cast[0].name
          : 'Narrator';
    const parts: string[] = [];
    if (ctx.cast.length) parts.push(`## Characters\n${ctx.cast.map((c: any) => `### ${c.name}\n${appearanceOf(c)}`).join('\n\n')}`);
    const setting = ctx.scenario?.premise || (ctx.cast.length === 1 ? ctx.cast[0].scenario : '');
    if (setting?.trim()) parts.push(`## Setting\n${clip(setting, 800)}`);
    parts.push(`## The story so far (most recent last)\n${recent.map((m) => `${speaker(m)}: ${clip(m.content, 1200)}`).join('\n\n')}`);
    parts.push(
      kind === 'picture'
        ? `${req.user!.name} is the player; only show them if the moment needs it. Describe the single moment at the very end of the last message as one picture.`
        : `${req.user!.name} is the player; only show them if the moment needs it. Describe the moment at the very end of the last message as one short video shot.`,
    );
    return writePrompt(
      chat.adult,
      kind === 'picture' ? 'You turn a moment from an interactive story into a picture.' : 'You turn a moment from an interactive story into a short video clip.',
      parts.join('\n\n'),
      kind,
    );
  }

  async function promptForPortrait(c: any) {
    return writePrompt(
      c.adult,
      'You write a portrait of one character: head and shoulders or waist up, looking toward the viewer, with a simple background that hints at their world.',
      `## Character\n${appearanceOf(c)}\n\n## About them\n${clip(c.description, 800)}\n${c.personality ? `Personality: ${clip(c.personality, 300)}` : ''}`,
    );
  }

  // ---------- making and saving ----------
  async function make(opts: {
    req: FastifyRequest;
    adult: boolean;
    prompt: string;
    shape: ImageShape;
    chatId?: string | null;
    messageId?: string | null;
    characterId?: string | null;
  }) {
    if (!dir) throw new PictureError('Pictures need a media folder on the server.', 503);
    const m = await modelFor(opts.adult);
    let img;
    try {
      img = await tryKeys(m.keys, (k) => imageServices[m.provider].make(k, m.model, opts.prompt, opts.shape, { adult: opts.adult }));
    } catch (e: any) {
      throw new PictureError(e.message, 502);
    }
    return save(opts.req, { ...opts, mime: img.mime, data: img.data, model: `${m.provider}:${m.model}` });
  }

  async function save(
    req: FastifyRequest,
    p: { adult: boolean; prompt: string; mime: string; data: Buffer; model: string | null; chatId?: string | null; messageId?: string | null; characterId?: string | null },
  ) {
    const id = newId();
    const mime = sniffImage(p.data) ?? p.mime;
    writeFileSync(join(dir!, `${id}.${EXT[mime] ?? 'img'}`), p.data);
    const rows = await db.query<any>(
      `INSERT INTO pictures (id, created_by, chat_id, message_id, character_id, prompt, model, mime, adult)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, chat_id, message_id, character_id, prompt, model, mime, adult, created_at`,
      [id, req.user!.id, p.chatId ?? null, p.messageId ?? null, p.characterId ?? null, p.prompt, p.model, mime, p.adult],
    );
    return rows[0];
  }

  async function removePicture(id: string) {
    const p = (await db.query<any>('SELECT id, mime FROM pictures WHERE id = $1', [id]))[0];
    if (!p) return;
    await db.query('DELETE FROM pictures WHERE id = $1', [id]);
    await db.query('UPDATE characters SET portrait_id = NULL WHERE portrait_id = $1', [id]);
    if (dir) rmSync(fileOf(p), { force: true });
  }

  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof PictureError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };

  // ---------- routes ----------

  // Picture models you can choose from, and what "automatic" would use right now.
  app.get('/image-models', { preHandler: auth }, async (req) => {
    const providers: Record<string, unknown> = {};
    for (const p of IMAGE_PROVIDERS) providers[p] = await listFor(p);
    const fmt = (c: { provider: string; model: string } | null) => (c ? `${c.provider}:${c.model}` : null);
    return {
      providers,
      auto: { normal: fmt(await autoChoice(false)), ...(isUnlocked(req) ? { adult: fmt(await autoChoice(true)) } : {}) },
    };
  });

  app.post('/chats/:id/picture-prompt', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ messageId: z.string().optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    try {
      return { prompt: await promptForChat(req, chat, body.data.messageId ?? null) };
    } catch (e) {
      return send(reply, e);
    }
  });

  // Make a picture for a message. Without a prompt, one is written first (used by auto-pictures).
  app.post('/chats/:id/pictures', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ messageId: z.string().optional(), prompt: z.string().max(4000).optional(), shape: shapeSchema })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    const messageId = body.data.messageId ?? chat.active_leaf;
    if (messageId) {
      const m = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [messageId]))[0];
      if (!m || m.chat_id !== chat.id) return reply.code(404).send({ error: 'message not found' });
    }
    try {
      const prompt = body.data.prompt?.trim() || (await promptForChat(req, chat, messageId));
      const pic = await make({ req, adult: chat.adult, prompt, shape: body.data.shape, chatId: chat.id, messageId });
      return reply.code(201).send(pic);
    } catch (e) {
      return send(reply, e);
    }
  });

  app.put('/chats/:id/auto-picture', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    const rows = await db.query('UPDATE chats SET auto_picture = $2 WHERE id = $1 RETURNING *', [chat.id, body.data.on]);
    return rows[0];
  });

  async function visiblePicture(req: FastifyRequest, id: string) {
    const p = (await db.query<any>('SELECT * FROM pictures WHERE id = $1', [id]))[0];
    if (!p || (p.adult && !isUnlocked(req))) return null;
    // A chat's pictures belong to whoever can see the chat (portraits are shared).
    if (p.chat_id && (await deps.chatIsHidden(req, p.chat_id))) return null;
    return p;
  }

  // The picture itself. The app fetches it with your login, so links can't be shared.
  app.get('/pictures/:id/file', { preHandler: auth }, async (req, reply) => {
    const p = await visiblePicture(req, (req.params as any).id);
    if (!p || !dir || !existsSync(fileOf(p))) return reply.code(404).send({ error: 'not found' });
    return reply
      .header('Content-Type', p.mime)
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(readFileSync(fileOf(p)));
  });

  app.delete('/pictures/:id', { preHandler: auth }, async (req, reply) => {
    const p = await visiblePicture(req, (req.params as any).id);
    if (!p) return reply.code(404).send({ error: 'not found' });
    await removePicture(p.id);
    return reply.code(204).send();
  });

  // ---- portraits ----
  async function characterFor(req: FastifyRequest, reply: FastifyReply) {
    const c = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [(req.params as any).id]))[0];
    if (!c || (c.adult && !isUnlocked(req))) {
      reply.code(404).send({ error: 'not found' });
      return null;
    }
    return c;
  }

  async function setPortrait(c: any, pictureId: string) {
    const old = c.portrait_id;
    await db.query('UPDATE characters SET portrait_id = $2, updated_at = now() WHERE id = $1', [c.id, pictureId]);
    if (old) await removePicture(old);
    return { portrait_id: pictureId };
  }

  app.post('/characters/:id/portrait-prompt', { preHandler: auth }, async (req, reply) => {
    const c = await characterFor(req, reply);
    if (!c) return reply;
    try {
      return { prompt: await promptForPortrait(c) };
    } catch (e) {
      return send(reply, e);
    }
  });

  app.post('/characters/:id/portrait', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ prompt: z.string().max(4000).optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = await characterFor(req, reply);
    if (!c) return reply;
    try {
      const prompt = body.data.prompt?.trim() || (await promptForPortrait(c));
      const pic = await make({ req, adult: c.adult, prompt, shape: 'portrait', characterId: c.id });
      return reply.code(201).send(await setPortrait(c, pic.id));
    } catch (e) {
      return send(reply, e);
    }
  });

  app.post('/characters/:id/portrait/upload', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = await characterFor(req, reply);
    if (!c) return reply;
    if (!dir) return reply.code(503).send({ error: 'Pictures need a media folder on the server.' });
    const data = Buffer.from(body.data.fileBase64, 'base64');
    const mime = sniffImage(data);
    if (!mime) return reply.code(422).send({ error: 'That file isn\'t a PNG, JPEG, WebP or GIF picture.' });
    if (data.length > 10 * 1024 * 1024) return reply.code(413).send({ error: 'That picture is too big (10 MB at most).' });
    const pic = await save(req, { adult: c.adult, prompt: '', mime, data, model: null, characterId: c.id });
    return reply.code(201).send(await setPortrait(c, pic.id));
  });

  app.delete('/characters/:id/portrait', { preHandler: auth }, async (req, reply) => {
    const c = await characterFor(req, reply);
    if (!c) return reply;
    if (c.portrait_id) await removePicture(c.portrait_id);
    return reply.code(204).send();
  });

  return {
    // When a chat is deleted.
    async removeChatMedia(chatId: string) {
      for (const p of await db.query<any>('SELECT id FROM pictures WHERE chat_id = $1', [chatId])) await removePicture(p.id);
    },
    // For videos (videos.ts): the same writer, and the saved picture files.
    writeVideoPrompt: (req: FastifyRequest, chat: any, messageId: string | null) => promptForChat(req, chat, messageId, 'video'),
    async writeMotionPrompt(req: FastifyRequest, chat: any, picture: { prompt: string; message_id: string | null }) {
      const ctx = await deps.chatContext(chat);
      const recent = picture.message_id ? (await pathTo(db, picture.message_id)).slice(-2) : [];
      const material = [
        picture.prompt ? `## The picture shows\n${clip(picture.prompt, 1500)}` : '## The picture\nNo description saved.',
        recent.length ? `## What is happening in the story\n${recent.map((m) => clip(m.content, 800)).join('\n\n')}` : '',
        ctx.cast.length ? `## Who may be in it\n${ctx.cast.map((c: any) => `${c.name}: ${appearanceOf(c)}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      return writePrompt(chat.adult, 'You bring a picture from an interactive story to life.', material, 'motion');
    },
    async pictureFile(req: FastifyRequest, id: string): Promise<{ row: any; data: Buffer } | null> {
      const p = await visiblePicture(req, id);
      if (!p || !dir || !existsSync(fileOf(p))) return null;
      return { row: p, data: readFileSync(fileOf(p)) };
    },
    // Chat pictures for GET /chats/:id.
    picturesOf: (chatId: string) =>
      db.query('SELECT id, message_id, prompt, model, created_at FROM pictures WHERE chat_id = $1 ORDER BY created_at', [chatId]),
  };
}
