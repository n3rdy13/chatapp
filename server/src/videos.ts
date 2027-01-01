import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import type { KeyName, Settings } from './settings.js';
import { tryKeys, type NamedKey } from './keys.js';
import { canSee, isUnlocked } from './library.js';
import { sniffImage } from './images.js';
import { checkSigned, sendFile, signedPath } from './media.js';
import {
  VIDEO_PROVIDERS,
  autoPickVideo,
  parseVideoModel,
  pickDuration,
  pickRefVideo,
  type VideoModel,
  type VideoProvider,
  type VideoService,
} from './videoServices.js';

// Short videos in chats: from a message (the app writes the description) or by bringing
// one of the chat's pictures to life. They take a few minutes, so the server starts the job,
// checks on it in the background, and saves the file when it's ready.

const EXT: Record<string, string> = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
const shapeSchema = z.enum(['portrait', 'square', 'landscape']).default('portrait');
// A job that isn't finished after this long is given up on.
const GIVE_UP_MS = 45 * 60_000;

const VIEW = 'id, chat_id, message_id, picture_id, prompt, model, status, progress, error, duration, cost, adult, created_at';

class VideoError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export interface PictureHelpers {
  writeVideoPrompt: (
    req: FastifyRequest,
    chat: any,
    messageId: string | null,
    framing?: 'auto' | 'side' | 'behind' | 'pov' | 'wide' | 'close',
    target?: string,
  ) => Promise<string>;
  writeVideoIdea: (adult: boolean, idea: string, framing?: 'auto' | 'side' | 'behind' | 'pov' | 'wide' | 'close', target?: string, cast?: any[]) => Promise<string>;
  writeMotionPrompt: (req: FastifyRequest, chat: any, picture: { prompt: string; message_id: string | null }, target?: string) => Promise<string>;
  pictureFile: (req: FastifyRequest, id: string) => Promise<{ row: any; data: Buffer } | null>;
  videoRefs: (
    req: FastifyRequest,
    chat: any,
    prompt: string,
    max: number,
    selection?: { cast?: any[]; uploads?: { data: Buffer; mime: string; label: string }[]; allCast?: boolean },
  ) => Promise<{ images: { data: Buffer; mime: string }[]; prompt: string; people: string[] } | null>;
}

// Extra reference pictures for the Create tab's videos (there is no chat to take them from).
interface VideoRefSelection {
  cast?: any[];
  uploads?: { data: Buffer; mime: string; label: string }[];
  allCast?: boolean;
}

export function registerVideos(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  deps: {
    settings: Settings;
    videoServices: Record<VideoProvider, VideoService>;
    mediaDir?: string;
    pollMs?: number;
    pictures: PictureHelpers;
    chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any>;
    chatIsHidden: (req: FastifyRequest, chatId: string | null) => Promise<boolean>;
    // Tells the chat's screens that a video finished.
    onChange?: (chatId: string) => void;
    // A video finished (or failed): tells the person who asked for it.
    onFinished?: (video: { id: string; chat_id: string | null; created_by: string; status: string; adult: boolean }) => void;
  },
) {
  const { settings, videoServices, pictures } = deps;
  const dir = deps.mediaDir ? join(deps.mediaDir, 'videos') : null;
  if (dir) mkdirSync(dir, { recursive: true });
  const fileOf = (v: { id: string; mime: string | null }) => join(dir!, `${v.id}.${EXT[v.mime ?? ''] ?? 'mp4'}`);

  // ---------- which video model ----------
  const listCache = new Map<VideoProvider, { at: number; key: string; list: VideoModel[] }>();
  async function listFor(provider: VideoProvider): Promise<{ configured: boolean; models: VideoModel[]; error?: string }> {
    const keys = await settings.keys(provider);
    if (!keys.length) return { configured: false, models: [] };
    const key = keys.map((k) => k.value).join('|');
    const cached = listCache.get(provider);
    if (cached && cached.key === key && Date.now() - cached.at < 3_600_000) return { configured: true, models: cached.list };
    try {
      const list = await tryKeys(keys, (k) => videoServices[provider].list(k));
      listCache.set(provider, { at: Date.now(), key, list });
      return { configured: true, models: list };
    } catch (e: any) {
      return { configured: true, models: [], error: e.message };
    }
  }

  async function lists() {
    const out: Partial<Record<VideoProvider, VideoModel[]>> = {};
    for (const p of VIDEO_PROVIDERS) out[p] = (await listFor(p)).models;
    return out;
  }

  // The chosen model if it can do the job (for Venice, a text-to-video choice brings along its
  // picture-to-video twin), otherwise an automatic pick.
  async function modelFor(adult: boolean, needImage: boolean): Promise<{ provider: VideoProvider; model: VideoModel; keys: NamedKey[] }> {
    const all = await lists();
    const fits = (m: VideoModel) => !m.refs && (needImage ? m.kind !== 'text' : m.kind !== 'image');
    const find = (p: VideoProvider, id: string) => all[p]?.find((m) => m.id === id);
    let pick: { provider: VideoProvider; model: VideoModel } | null = null;
    const chosen = parseVideoModel(await settings.option(adult ? 'video_model_adult' : 'video_model'));
    if (chosen) {
      const m = find(chosen.provider, chosen.model);
      if (m && fits(m)) pick = { provider: chosen.provider, model: m };
      else if (m && chosen.provider === 'venice') {
        const twin = needImage ? m.id.replace('text-to-video', 'image-to-video') : m.id.replace('image-to-video', 'text-to-video');
        const t = find('venice', twin);
        if (t) pick = { provider: 'venice', model: t };
      }
    }
    if (!pick) {
      const auto = autoPickVideo(adult, needImage, all);
      const m = auto && find(auto.provider, auto.model);
      if (auto && m) pick = { provider: auto.provider, model: m };
    }
    if (!pick) {
      throw new VideoError(
        adult
          ? 'Adult videos need a Venice key. Add it in Settings › Venice.'
          : needImage
            ? 'No video model that can animate pictures is available. Add an OpenRouter or Venice key in Settings.'
            : 'Videos need an OpenRouter or Venice key. Add one in Settings.',
      );
    }
    const keys = await settings.keys(pick.provider);
    if (!keys.length) throw new VideoError(`The chosen video model uses ${pick.provider === 'venice' ? 'Venice' : 'OpenRouter'}, but there's no key for it.`);
    return { ...pick, keys };
  }

  // For a video made from a description (not from a picture): when the people in it have
  // reference pictures (portraits), a Venice reference-to-video model and the pictures, so
  // their faces stay the same. Null when there's no such model or no pictures: the video is
  // then made the usual way.
  // The name of the video model that will be used (the one chosen in Settings, or the
  // automatic pick), for the prompt writer. Undefined when there isn't one.
  async function videoModelName(adult: boolean, needImage: boolean): Promise<string | undefined> {
    try {
      const m = await modelFor(adult, needImage);
      const id = `${m.provider}:${m.model.id}`;
      return m.model.name && m.model.name !== m.model.id ? `${m.model.name} (${id})` : id;
    } catch {
      return undefined;
    }
  }

  async function referenceFor(req: FastifyRequest, chat: any, prompt: string, selection?: VideoRefSelection) {
    const venice = (await listFor('venice')).models;
    const chosen = parseVideoModel(await settings.option(chat.adult ? 'video_model_adult' : 'video_model'));
    const model = pickRefVideo(!!chat.adult, { venice }, chosen?.provider === 'venice' ? chosen.model : undefined);
    if (!model) return null;
    const keys = await settings.keys('venice');
    if (!keys.length) return null;
    const refs = await pictures.videoRefs(req, chat, prompt, model.refs ?? 3, selection);
    return refs ? { model, keys, refs } : null;
  }

  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof VideoError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };

  // The chosen characters for a Create-tab video; same visibility and 18+ rules as pictures.
  async function castById(req: FastifyRequest, ids: string[] | undefined, adult: boolean): Promise<any[]> {
    if (!ids?.length) return [];
    const rows = await db.query<any>('SELECT * FROM characters WHERE id = ANY($1)', [ids]);
    const byId = new Map(rows.map((c: any) => [c.id, c]));
    return ids
      .map((id) => byId.get(id))
      .filter((c: any) => c && canSee(c, req) && (!c.adult || (adult && isUnlocked(req))));
  }

  // Reference pictures uploaded from the Create tab (base64), checked like picture uploads.
  const MAX_REF_UPLOAD = 10 * 1024 * 1024;
  function readRefUpload(fileBase64: string): { data: Buffer; mime: string } {
    const data = Buffer.from(fileBase64, 'base64');
    const mime = sniffImage(data);
    if (!mime) throw new VideoError("That file isn't a PNG, JPEG, WebP or GIF picture.", 422);
    if (data.length > MAX_REF_UPLOAD) throw new VideoError('That picture is too big (10 MB at most).', 413);
    return { data, mime };
  }

  // The Create tab has no chat. Its videos go through the same steps with this in its place.
  const studioChat = (adult: boolean) => ({ id: null, adult, active_leaf: null });

  async function pictureFor(req: FastifyRequest, chat: any, pictureId: string | undefined) {
    if (!pictureId) return null;
    const pic = await pictures.pictureFile(req, pictureId);
    // The Create tab only animates pictures made there (never an uploaded photo or portrait).
    if (!chat.id && (!pic?.row.studio || pic.row.created_by !== req.user!.id)) throw new VideoError('picture not found', 404);
    if (!pic || (pic.row.chat_id && pic.row.chat_id !== chat.id)) throw new VideoError('picture not found', 404);
    return pic;
  }

  async function messageIn(chat: any, messageId: string | undefined | null) {
    if (!messageId) return null;
    const m = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [messageId]))[0];
    if (!m || m.chat_id !== chat.id) throw new VideoError('message not found', 404);
    return messageId;
  }

  // ---------- routes ----------

  app.get('/video-models', { preHandler: auth }, async (req) => {
    const providers: Record<string, unknown> = {};
    for (const p of VIDEO_PROVIDERS) providers[p] = await listFor(p);
    const all = await lists();
    const fmt = (c: { provider: string; model: string } | null) => (c ? `${c.provider}:${c.model}` : null);
    return {
      providers,
      auto: {
        normal: fmt(autoPickVideo(false, false, all)),
        ...(isUnlocked(req) ? { adult: fmt(autoPickVideo(true, false, all)) } : {}),
      },
    };
  });

  // The description for a new video: of a message's moment, or the movement for a picture.
  app.post('/chats/:id/video-prompt', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ messageId: z.string().optional(), pictureId: z.string().optional(), framing: z.enum(['auto', 'side', 'behind', 'pov', 'wide', 'close']).default('auto') })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    try {
      const pic = await pictureFor(req, chat, body.data.pictureId);
      // The video model chosen in Settings right now, so the writer knows what it's writing for.
      const target = await videoModelName(chat.adult, !!pic);
      if (pic) return { prompt: await pictures.writeMotionPrompt(req, chat, pic.row, target) };
      const messageId = await messageIn(chat, body.data.messageId);
      return { prompt: await pictures.writeVideoPrompt(req, chat, messageId, body.data.framing, target) };
    } catch (e: any) {
      if (e instanceof VideoError) return send(reply, e);
      return reply.code(e?.status ?? 502).send({ error: e?.message ?? 'Could not write the description.' });
    }
  });

  const quoteSchema = z.object({
    pictureId: z.string().optional(),
    // The description, if written yet: when its people have portraits, a model that keeps faces is used.
    prompt: z.string().max(4000).optional(),
    duration: z.number().int().min(1).max(60).default(5),
    shape: shapeSchema,
    audio: z.boolean().default(true),
  });
  const startSchema = z.object({
    messageId: z.string().optional(),
    pictureId: z.string().optional(),
    prompt: z.string().trim().min(1).max(4000),
    duration: z.number().int().min(1).max(60).default(5),
    shape: shapeSchema,
    audio: z.boolean().default(true),
  });
  // Create tab: characters whose portraits keep faces the same, and your own reference pictures.
  const refSelectionShape = {
    characterIds: z.array(z.string()).max(6).optional(),
    refs: z.array(z.object({ fileBase64: z.string().min(1), label: z.string().max(200).default('') })).max(4).optional(),
  };

  // Which model will be used, what lengths it can make, and the price, before you commit.
  async function quoteVideo(req: FastifyRequest, chat: any, data: z.infer<typeof quoteSchema>, selection?: VideoRefSelection) {
    const usesRefs = !data.pictureId && !!data.prompt?.trim() && (!!chat.id || !!selection?.cast?.length || !!selection?.uploads?.length);
    const ref = usesRefs ? await referenceFor(req, chat, data.prompt!, selection) : null;
    const m = ref ? { provider: 'venice' as const, model: ref.model, keys: ref.keys } : await modelFor(chat.adult, !!data.pictureId);
    const duration = pickDuration(data.duration, m.model.durations);
    const audio = data.audio && m.model.audio;
    let price: { usd: number | null; estimated: boolean } = { usd: null, estimated: true };
    let priceError: string | undefined;
    try {
      price = await tryKeys(m.keys, (k) => videoServices[m.provider].quote(k, m.model, { duration, shape: data.shape, audio, image: null }));
    } catch (e: any) {
      priceError = e.message;
    }
    return {
      model: `${m.provider}:${m.model.id}`,
      name: m.model.name,
      durations: m.model.durations,
      duration,
      audio: m.model.audio,
      audioOptional: !!m.model.audioOptional,
      usd: price.usd,
      estimated: price.estimated,
      priceError,
      // Whose faces are kept the same from their pictures.
      faces: ref?.refs.people ?? [],
    };
  }

  app.post('/chats/:id/video-quote', { preHandler: auth }, async (req, reply) => {
    const body = quoteSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    try {
      return await quoteVideo(req, chat, body.data);
    } catch (e) {
      return send(reply, e);
    }
  });

  // Start making a video. It shows up straight away as "making…".
  async function startVideo(req: FastifyRequest, chat: any, data: z.infer<typeof startSchema>, selection?: VideoRefSelection) {
    if (!dir) throw new VideoError('Videos need a media folder on the server.', 503);
    const pic = await pictureFor(req, chat, data.pictureId);
    const messageId = (await messageIn(chat, data.messageId ?? pic?.row.message_id ?? chat.active_leaf)) ?? null;
    // First with the people's reference pictures, if they have any and there's a model that
    // takes them; if that's not possible or doesn't work, the usual way.
    let m: { provider: VideoProvider; model: VideoModel } | null = null;
    let duration = data.duration;
    let started: { jobId: string; keyName: string } | null = null;
    let faces: string[] = [];
    let facesNote: string | undefined;
    const ref = pic || (!chat.id && !selection?.cast?.length && !selection?.uploads?.length) ? null : await referenceFor(req, chat, data.prompt, selection);
    if (ref) {
      duration = pickDuration(data.duration, ref.model.durations);
      try {
        started = await tryKeys(ref.keys, async (k, keyName) => ({
          keyName,
          jobId: await videoServices.venice.start(k, ref.model, {
            prompt: ref.refs.prompt,
            duration,
            shape: data.shape,
            audio: data.audio && ref.model.audio,
            image: null,
            refs: ref.refs.images,
          }),
        }));
        m = { provider: 'venice', model: ref.model };
        faces = ref.refs.people;
      } catch (e: any) {
        console.warn(`Video with reference pictures failed (${ref.model.id}): ${e.message}`);
        facesNote = `Couldn't use the reference pictures (${String(e.message).replace(/\.$/, '')}), so this video is made without them.`;
      }
    }
    if (!started || !m) {
      const plain = await modelFor(chat.adult, !!pic);
      m = plain;
      duration = pickDuration(data.duration, plain.model.durations);
      try {
        started = await tryKeys(plain.keys, async (k, keyName) => ({
          keyName,
          jobId: await videoServices[plain.provider].start(k, plain.model, {
            prompt: data.prompt,
            duration,
            shape: data.shape,
            audio: data.audio && plain.model.audio,
            image: pic ? { data: pic.data, mime: pic.row.mime } : null,
          }),
        }));
      } catch (e: any) {
        throw new VideoError(e.message, 502);
      }
    }
    // The job is checked with the same key that started it.
    const rows = await db.query(
      `INSERT INTO videos (id, created_by, chat_id, message_id, picture_id, prompt, provider, model, job_id, status, duration, adult, key_name, studio)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'working',$10,$11,$12,$13) RETURNING ${VIEW}`,
      [newId(), req.user!.id, chat.id, messageId, pic?.row.id ?? null, data.prompt, m.provider, m.model.id, started.jobId, duration, chat.adult, started.keyName, !chat.id],
    );
    kick();
    return { ...rows[0], faces, ...(facesNote ? { faces_note: facesNote } : {}) };
  }

  app.post('/chats/:id/videos', { preHandler: auth }, async (req, reply) => {
    const body = startSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'A video needs a description.' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    try {
      return reply.code(202).send(await startVideo(req, chat, body.data));
    } catch (e) {
      return send(reply, e);
    }
  });

  // ---- the Create tab: videos outside any chat, from a description or a picture made there ----
  const studioOnly = { adult: z.boolean().default(false) };
  // Animating a picture follows the picture: an adult one is made with the adult model.
  async function studioFor(req: FastifyRequest, adult: boolean, pictureId?: string) {
    const pic = pictureId ? await pictureFor(req, studioChat(adult), pictureId) : null;
    const isAdult = pic ? !!pic.row.adult : adult;
    if (isAdult && !isUnlocked(req)) throw new VideoError('Turn on Adult mode first.', 403);
    return { chat: studioChat(isAdult), pic };
  }

  app.post('/studio/video-prompt', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        idea: z.string().trim().max(4000).default(''),
        pictureId: z.string().optional(),
        framing: z.enum(['auto', 'side', 'behind', 'pov', 'wide', 'close']).default('auto'),
        characterIds: z.array(z.string()).max(6).optional(),
        ...studioOnly,
      })
      .safeParse(req.body ?? {});
    if (!body.success || (!body.data.idea && !body.data.pictureId)) return reply.code(400).send({ error: 'Say what the video should show first.' });
    try {
      const { chat, pic } = await studioFor(req, body.data.adult, body.data.pictureId);
      const target = await videoModelName(chat.adult, !!pic);
      if (pic) return { prompt: await pictures.writeMotionPrompt(req, chat, pic.row, target) };
      const cast = await castById(req, body.data.characterIds, chat.adult);
      return { prompt: await pictures.writeVideoIdea(chat.adult, body.data.idea, body.data.framing, target, cast) };
    } catch (e: any) {
      if (e instanceof VideoError) return send(reply, e);
      return reply.code(e?.status ?? 502).send({ error: e?.message ?? 'Could not write the description.' });
    }
  });

  app.post('/studio/video-quote', { preHandler: auth }, async (req, reply) => {
    const body = quoteSchema.extend(studioOnly).extend(refSelectionShape).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    try {
      const { chat } = await studioFor(req, body.data.adult, body.data.pictureId);
      const cast = await castById(req, body.data.characterIds, chat.adult);
      const uploads = (body.data.refs ?? []).map((r) => ({ ...readRefUpload(r.fileBase64), label: r.label }));
      return await quoteVideo(req, chat, body.data, { cast, uploads, allCast: cast.length > 0 });
    } catch (e) {
      return send(reply, e);
    }
  });

  app.post('/studio/videos', { preHandler: auth }, async (req, reply) => {
    const body = startSchema.extend(studioOnly).extend(refSelectionShape).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'A video needs a description.' });
    try {
      const { chat } = await studioFor(req, body.data.adult, body.data.pictureId);
      const cast = await castById(req, body.data.characterIds, chat.adult);
      const uploads = (body.data.refs ?? []).map((r) => ({ ...readRefUpload(r.fileBase64), label: r.label }));
      return reply.code(202).send(
        await startVideo(req, chat, { ...body.data, messageId: undefined }, { cast, uploads, allCast: cast.length > 0 }),
      );
    } catch (e) {
      return send(reply, e);
    }
  });

  app.get('/studio/videos', { preHandler: auth }, (req) =>
    db.query(`SELECT ${VIEW} FROM videos WHERE studio AND created_by = $1 AND ($2::boolean OR adult = false) ORDER BY created_at DESC, id`, [
      req.user!.id,
      isUnlocked(req),
    ]),
  );

  async function visibleVideo(req: FastifyRequest, id: string) {
    const v = (await db.query<any>('SELECT * FROM videos WHERE id = $1', [id]))[0];
    if (!v || (v.adult && !isUnlocked(req))) return null;
    // One made on the Create tab is its maker's alone; a chat's belongs to whoever can see the chat.
    if (v.studio ? v.created_by !== req.user!.id : await deps.chatIsHidden(req, v.chat_id)) return null;
    return v;
  }

  app.get('/videos/:id', { preHandler: auth }, async (req, reply) => {
    const v = await visibleVideo(req, (req.params as any).id);
    if (!v) return reply.code(404).send({ error: 'not found' });
    const { job_id: _job, provider: _p, mime: _m, created_by: _c, finished_at: _f, studio: _s, ...view } = v;
    return view;
  });

  // The video itself, fetched with your login like pictures. Supports seeking (Range).
  app.get('/videos/:id/file', { preHandler: auth }, async (req, reply) => {
    const v = await visibleVideo(req, (req.params as any).id);
    if (!v || v.status !== 'done' || !dir || !existsSync(fileOf(v))) return reply.code(404).send({ error: 'not found' });
    const data = readFileSync(fileOf(v));
    reply.header('Content-Type', v.mime).header('Cache-Control', 'private, max-age=31536000, immutable').header('Accept-Ranges', 'bytes');
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, data.length - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      if (start >= data.length || start > end) return reply.code(416).header('Content-Range', `bytes */${data.length}`).send();
      return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${data.length}`).send(data.subarray(start, end + 1));
    }
    return reply.send(data);
  });

  // A short-lived address the video player can load and seek by itself (see media.ts).
  app.get('/videos/:id/link', { preHandler: auth }, async (req, reply) => {
    const v = await visibleVideo(req, (req.params as any).id);
    if (!v || v.status !== 'done' || !dir || !existsSync(fileOf(v))) return reply.code(404).send({ error: 'not found' });
    return { url: signedPath('video', v.id) };
  });

  app.get('/media/video/:id', async (req, reply) => {
    const id = (req.params as any).id;
    if (!checkSigned('video', id, req.query)) return reply.code(403).send({ error: 'This video link has expired.' });
    const v = (await db.query<any>('SELECT id, mime, status FROM videos WHERE id = $1', [id]))[0];
    if (!v || v.status !== 'done' || !dir) return reply.code(404).send({ error: 'not found' });
    return sendFile(req, reply, fileOf(v), v.mime ?? 'video/mp4');
  });

  app.delete('/videos/:id', { preHandler: auth }, async (req, reply) => {
    const v = await visibleVideo(req, (req.params as any).id);
    if (!v) return reply.code(404).send({ error: 'not found' });
    await db.query('DELETE FROM videos WHERE id = $1', [v.id]);
    if (dir) rmSync(fileOf(v), { force: true });
    return reply.code(204).send();
  });

  // ---------- checking on jobs in the background ----------
  let running = false;
  async function poll() {
    if (running) return;
    running = true;
    try {
      const jobs = await db.query<any>("SELECT * FROM videos WHERE status = 'working' ORDER BY created_at");
      if (!jobs.length && timer) {
        clearInterval(timer);
        timer = null;
      }
      for (const v of jobs) {
        if (Date.now() - new Date(v.created_at).getTime() > GIVE_UP_MS) {
          await finish(v.id, { status: 'failed', error: 'The video took too long and was given up on.' });
          continue;
        }
        const key = (await settings.key((v.key_name || v.provider) as KeyName)).value;
        if (!key) {
          await finish(v.id, { status: 'failed', error: 'The API key for this video was removed.' });
          continue;
        }
        let result;
        try {
          result = await videoServices[v.provider as VideoProvider].check(key, v.model, v.job_id);
        } catch {
          continue; // network trouble: try again next time
        }
        if (result.state === 'working') {
          if (result.progress !== undefined) await db.query('UPDATE videos SET progress = $2 WHERE id = $1', [v.id, result.progress]);
        } else if (result.state === 'failed') {
          await finish(v.id, { status: 'failed', error: result.error });
        } else if (dir) {
          const mime = result.mime.startsWith('video/') ? result.mime : 'video/mp4';
          writeFileSync(fileOf({ id: v.id, mime }), result.data);
          await finish(v.id, { status: 'done', mime, cost: result.cost ?? null });
        }
      }
    } catch (e) {
      app.log.error(e, 'checking videos failed');
    } finally {
      running = false;
    }
  }

  async function finish(id: string, f: { status: string; error?: string; mime?: string; cost?: number | null }) {
    await db.query(
      `UPDATE videos SET status = $2, error = $3, mime = COALESCE($4, mime), cost = COALESCE($5, cost), progress = CASE WHEN $2 = 'done' THEN 1 ELSE progress END, finished_at = now() WHERE id = $1`,
      [id, f.status, f.error ?? null, f.mime ?? null, f.cost ?? null],
    );
    const row = (await db.query<any>('SELECT id, chat_id, created_by, status, adult FROM videos WHERE id = $1', [id]))[0];
    if (row?.chat_id) deps.onChange?.(row.chat_id);
    if (row) deps.onFinished?.(row);
  }

  const every = deps.pollMs ?? 8000;
  let timer: NodeJS.Timeout | null = null;
  const kick = () => {
    if (!timer) timer = setInterval(() => void poll(), every);
  };
  app.addHook('onReady', async () => {
    // Jobs that were running when the server restarted carry on.
    const left = await db.query("SELECT 1 FROM videos WHERE status = 'working' LIMIT 1");
    if (left.length) kick();
  });
  app.addHook('onClose', async () => {
    if (timer) clearInterval(timer);
    timer = null;
  });

  return {
    async removeChatMedia(chatId: string) {
      for (const v of await db.query<any>('SELECT id, mime FROM videos WHERE chat_id = $1', [chatId])) {
        if (dir) rmSync(fileOf(v), { force: true });
      }
    },
    videosOf: (chatId: string, adultOk: boolean) =>
      db.query(`SELECT ${VIEW} FROM videos WHERE chat_id = $1 AND ($2::boolean OR adult = false) ORDER BY created_at`, [chatId, adultOk]),
    poll,
  };
}
