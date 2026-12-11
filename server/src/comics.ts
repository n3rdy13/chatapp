import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { isUnlocked } from './library.js';
import type { ImageShape } from './images.js';
import { PictureError, type registerPictures } from './pictures.js';

// Comics: a page of panels made from a stretch of a chat.
//
// 1. The text model writes a script: a title, and for each panel the scene to draw, a caption
//    and up to two spoken lines. You can change any of it before anything is drawn.
// 2. Each panel is drawn as one picture (costs the same as making that many pictures), with
//    the portraits of the people in it so faces stay the same. This runs on the server, one
//    panel at a time, so you can keep chatting or lock the phone.
// 3. The app letters the caption and the lines on top. Picture models are bad at writing
//    words, so the words are never drawn into the picture, and you can change them any time.

export const MIN_PANELS = 2;
export const MAX_PANELS = 6;
export const DEFAULT_COMIC_STYLE = 'Comic book art: bold clean ink outlines, flat colours with cel shading, dramatic lighting';

export interface ComicLine {
  who: string;
  text: string;
}
export interface ComicPanel {
  scene: string;
  caption: string;
  lines: ComicLine[];
  picture_id: string | null;
  status: 'waiting' | 'drawing' | 'done' | 'failed';
  error?: string;
}

const clip = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

const lineSchema = z.object({ who: z.string().max(80).default(''), text: z.string().max(300) });
const scriptPanelSchema = z.object({
  scene: z.string().min(1).max(1500),
  caption: z.string().max(300).default(''),
  lines: z.array(lineSchema).max(3).default([]),
});
const shapeSchema = z.enum(['portrait', 'square', 'landscape']).default('square');

// The model's script, made tidy: plain JSON pulled out of whatever it wrote around it.
export function parseScript(text: string, panels: number): { title: string; panels: { scene: string; caption: string; lines: ComicLine[] }[] } | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: any;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const list = Array.isArray(raw?.panels) ? raw.panels : [];
  const out = list
    .map((p: any) => ({
      scene: clip(p?.scene, 1200),
      caption: clip(p?.caption, 200),
      lines: (Array.isArray(p?.lines) ? p.lines : [])
        .map((l: any) => ({ who: clip(l?.who, 60), text: clip(l?.text, 200).replace(/^["“]|["”]$/g, '') }))
        .filter((l: ComicLine) => l.text)
        .slice(0, 2),
    }))
    .filter((p: any) => p.scene)
    .slice(0, panels);
  if (!out.length) return null;
  return { title: clip(raw?.title, 80) || 'Untitled', panels: out };
}

type Pictures = ReturnType<typeof registerPictures>;

export function registerComics(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  deps: {
    pictures: Pictures;
    chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any>;
    chatIsHidden: (req: FastifyRequest, chatId: string | null) => Promise<boolean>;
    onChange?: (chatId: string) => void;
    onFinished?: (comic: { id: string; chat_id: string; created_by: string; status: string; adult: boolean }) => void;
  },
) {
  const kit = deps.pictures.comicKit;
  // Comics being drawn right now (one run at a time per comic).
  const running = new Set<string>();

  const panelsOf = (row: any): ComicPanel[] => {
    try {
      return JSON.parse(row.panels ?? '[]');
    } catch {
      return [];
    }
  };
  const view = (row: any) => ({
    id: row.id,
    chat_id: row.chat_id,
    message_id: row.message_id,
    created_by: row.created_by,
    title: row.title,
    style: row.style,
    shape: row.shape,
    status: row.status,
    adult: row.adult,
    created_at: row.created_at,
    panels: panelsOf(row),
  });
  const savePanels = (id: string, panels: ComicPanel[], status?: string) =>
    status
      ? db.query('UPDATE comics SET panels = $2, status = $3 WHERE id = $1', [id, JSON.stringify(panels), status])
      : db.query('UPDATE comics SET panels = $2 WHERE id = $1', [id, JSON.stringify(panels)]);

  // Panels left half-drawn when the server stopped: mark them so they can be drawn again.
  void (async () => {
    try {
      for (const row of await db.query<any>("SELECT * FROM comics WHERE status = 'working'")) {
        const panels = panelsOf(row).map((p) =>
          p.status === 'waiting' || p.status === 'drawing' ? { ...p, status: 'failed' as const, error: 'The server restarted before this panel was drawn.' } : p,
        );
        await savePanels(row.id, panels, 'done');
      }
    } catch {
      // The table may not exist yet on a database that's still being set up.
    }
  })();

  // ---------- writing the script ----------
  async function writeScript(req: FastifyRequest, chat: any, messageId: string | null, count: number) {
    const m = await kit.storyMaterial(req, chat, messageId, 14);
    const contentLine = chat.adult
      ? 'This is an adult (18+) story: keep to what the story itself shows. Everyone shown must be clearly adult.'
      : 'Keep it non-explicit: no nudity or sexual content.';
    const system = [
      'You turn part of an interactive story into the script for one comic page. Output only JSON, nothing before or after it:',
      '{"title": "...", "panels": [{"scene": "...", "caption": "...", "lines": [{"who": "...", "text": "..."}]}]}',
      `- Exactly ${count} panels, in story order. Pick the most important beats of the story so far; the last panel is the moment at the very end of the last message.`,
      '- scene: one frozen instant a single picture can show. Who is in it (by name), where they are, what each is doing, their visible expressions, and the camera (close-up, medium shot, wide shot, over the shoulder, low angle). Change the camera from panel to panel, like a real comic. 30 to 70 words. No dialogue and no sounds in it.',
      '- caption: a short narration box of up to 20 words, or "" when the picture says enough.',
      '- lines: up to 2 spoken lines, each up to 15 words, taken or tightened from what the characters actually say in the story. who is the speaker\'s name. [] when nobody speaks.',
      '- title: up to 6 words.',
      contentLine,
    ].join('\n');
    const material = [...m.parts, m.storyPart].join('\n\n');
    let text: string;
    try {
      text = await kit.ask(chat.adult, system, material);
    } catch (e: any) {
      throw new PictureError(`Couldn't write the comic script: ${e.message}`, 502);
    }
    const script = parseScript(text, count);
    if (!script) throw new PictureError("Couldn't write the comic script. Try again.", 502);
    return script;
  }

  // ---------- drawing ----------
  // Draws the given panels (default: every panel that isn't done), one at a time.
  async function draw(req: FastifyRequest, comicId: string, only?: number[]) {
    running.add(comicId);
    let chatId: string | null = null;
    try {
      let row = (await db.query<any>('SELECT * FROM comics WHERE id = $1', [comicId]))[0];
      if (!row) return;
      chatId = row.chat_id;
      const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [row.chat_id]))[0];
      if (!chat) return;
      const m = await kit.storyMaterial(req, chat, row.message_id, 14);
      let panels = panelsOf(row);
      const targets = only ?? panels.map((p, i) => (p.status === 'done' ? -1 : i)).filter((i) => i >= 0);
      for (const i of targets) panels[i] = { ...panels[i], status: 'waiting', error: undefined };
      await savePanels(comicId, panels, 'working');
      deps.onChange?.(row.chat_id);

      const page = panels.map((p, i) => `${i + 1}. ${clip(p.scene, 300)}`).join('\n');
      for (const i of targets) {
        // Re-read: the words may have been changed, or the comic deleted, while drawing.
        row = (await db.query<any>('SELECT * FROM comics WHERE id = $1', [comicId]))[0];
        if (!row) return;
        panels = panelsOf(row);
        const p = panels[i];
        if (!p) continue;
        panels[i] = { ...p, status: 'drawing' };
        await savePanels(comicId, panels);
        deps.onChange?.(row.chat_id);
        try {
          const words = [p.caption ? `Caption: ${p.caption}` : '', ...p.lines.map((l) => `${l.who || 'Someone'} says: ${l.text}`)]
            .filter(Boolean)
            .join('\n');
          const material = [
            ...m.parts,
            `## The whole comic page (for context)\n${page}`,
            `## This panel (panel ${i + 1} of ${panels.length})\n${p.scene}`,
            words ? `## Words lettered on this panel later (do NOT draw any text or speech bubbles)\n${words}` : '',
            'Show this panel as one picture, with the camera the panel asks for. Leave some calm space near the bottom of the frame where speech bubbles will go.',
          ]
            .filter(Boolean)
            .join('\n\n');
          const prompt = await kit.panelPrompt(chat.adult, material, row.style || DEFAULT_COMIC_STYLE);
          const pic = await kit.draw(req, chat, prompt, row.shape as ImageShape, comicId);
          const fresh = (await db.query<any>('SELECT * FROM comics WHERE id = $1', [comicId]))[0];
          if (!fresh) {
            await kit.removePicture(pic.id);
            return;
          }
          panels = panelsOf(fresh);
          const old = panels[i]?.picture_id;
          panels[i] = { ...panels[i], picture_id: pic.id, status: 'done', error: undefined };
          await savePanels(comicId, panels);
          if (old && old !== pic.id) await kit.removePicture(old);
        } catch (e: any) {
          const fresh = (await db.query<any>('SELECT * FROM comics WHERE id = $1', [comicId]))[0];
          if (!fresh) return;
          panels = panelsOf(fresh);
          panels[i] = { ...panels[i], status: 'failed', error: clip(e?.message ?? 'Something went wrong.', 300) };
          await savePanels(comicId, panels);
        }
        deps.onChange?.(row.chat_id);
      }
      const done = panels.every((p) => p.status === 'done');
      await db.query("UPDATE comics SET status = 'done' WHERE id = $1", [comicId]);
      deps.onChange?.(row.chat_id);
      deps.onFinished?.({ id: comicId, chat_id: row.chat_id, created_by: row.created_by, status: done ? 'done' : 'failed', adult: row.adult });
    } catch (e) {
      console.error('comic drawing failed', e);
      await db.query("UPDATE comics SET status = 'done' WHERE id = $1", [comicId]).catch(() => {});
      if (chatId) deps.onChange?.(chatId);
    } finally {
      running.delete(comicId);
    }
  }

  // A comic this person may see: in a chat they can see, and adult ones only when unlocked.
  async function comicFor(req: FastifyRequest, reply: FastifyReply) {
    const row = (await db.query<any>('SELECT * FROM comics WHERE id = $1', [(req.params as any).id]))[0];
    if (!row || (row.adult && !isUnlocked(req)) || (await deps.chatIsHidden(req, row.chat_id))) {
      reply.code(404).send({ error: 'not found' });
      return null;
    }
    return row;
  }

  const send = (reply: FastifyReply, e: unknown) => {
    if (e instanceof PictureError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };

  // ---------- routes ----------

  // Write a script to look over before anything is drawn (drawing costs money).
  app.post('/chats/:id/comic-script', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ messageId: z.string().optional(), panels: z.number().int().min(MIN_PANELS).max(MAX_PANELS).default(4) })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    try {
      return await writeScript(req, chat, body.data.messageId ?? null, body.data.panels);
    } catch (e) {
      return send(reply, e);
    }
  });

  // Start drawing a comic from a script. Answers at once; the panels are drawn in the background.
  app.post('/chats/:id/comics', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        messageId: z.string().optional(),
        title: z.string().max(120).default(''),
        style: z.string().max(300).default(''),
        shape: shapeSchema,
        panels: z.array(scriptPanelSchema).min(1).max(MAX_PANELS),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, (req.params as any).id);
    if (!chat) return reply;
    const messageId = body.data.messageId ?? chat.active_leaf;
    if (messageId) {
      const m = (await db.query<any>('SELECT chat_id FROM messages WHERE id = $1', [messageId]))[0];
      if (!m || m.chat_id !== chat.id) return reply.code(404).send({ error: 'message not found' });
    }
    const panels: ComicPanel[] = body.data.panels.map((p) => ({
      scene: p.scene.trim(),
      caption: p.caption.trim(),
      lines: p.lines.map((l) => ({ who: l.who.trim(), text: l.text.trim() })).filter((l) => l.text),
      picture_id: null,
      status: 'waiting',
    }));
    const id = newId();
    const rows = await db.query<any>(
      `INSERT INTO comics (id, created_by, chat_id, message_id, title, style, shape, panels, status, adult)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'working',$9) RETURNING *`,
      [id, req.user!.id, chat.id, messageId ?? null, body.data.title.trim() || 'Untitled', body.data.style.trim() || DEFAULT_COMIC_STYLE, body.data.shape, JSON.stringify(panels), chat.adult],
    );
    void draw(req, id);
    return reply.code(201).send(view(rows[0]));
  });

  app.get('/comics/:id', { preHandler: auth }, async (req, reply) => {
    const row = await comicFor(req, reply);
    if (!row) return reply;
    return view(row);
  });

  // Change the title or a panel's words. Free: the words are lettered by the app.
  app.put('/comics/:id', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        title: z.string().max(120).optional(),
        panel: z.object({ index: z.number().int().min(0), caption: z.string().max(300), lines: z.array(lineSchema).max(3) }).optional(),
      })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const row = await comicFor(req, reply);
    if (!row) return reply;
    if (body.data.title !== undefined) {
      await db.query('UPDATE comics SET title = $2 WHERE id = $1', [row.id, body.data.title.trim() || 'Untitled']);
    }
    if (body.data.panel) {
      const panels = panelsOf(row);
      const { index, caption, lines } = body.data.panel;
      if (!panels[index]) return reply.code(404).send({ error: 'no such panel' });
      panels[index] = {
        ...panels[index],
        caption: caption.trim(),
        lines: lines.map((l) => ({ who: l.who.trim(), text: l.text.trim() })).filter((l) => l.text),
      };
      await savePanels(row.id, panels);
    }
    deps.onChange?.(row.chat_id);
    return view((await db.query<any>('SELECT * FROM comics WHERE id = $1', [row.id]))[0]);
  });

  // Draw one panel again (optionally from a changed scene). Costs one picture.
  app.post('/comics/:id/panels/:index/redraw', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ scene: z.string().min(1).max(1500).optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const row = await comicFor(req, reply);
    if (!row) return reply;
    if (running.has(row.id)) return reply.code(409).send({ error: 'This comic is still being drawn. Try again when it has finished.' });
    const index = Number((req.params as any).index);
    const panels = panelsOf(row);
    if (!Number.isInteger(index) || !panels[index]) return reply.code(404).send({ error: 'no such panel' });
    if (body.data.scene) panels[index] = { ...panels[index], scene: body.data.scene.trim() };
    panels[index] = { ...panels[index], status: 'waiting', error: undefined };
    await savePanels(row.id, panels, 'working');
    void draw(req, row.id, [index]);
    return reply.code(202).send(view({ ...row, panels: JSON.stringify(panels), status: 'working' }));
  });

  app.delete('/comics/:id', { preHandler: auth }, async (req, reply) => {
    const row = await comicFor(req, reply);
    if (!row) return reply;
    await db.query('DELETE FROM comics WHERE id = $1', [row.id]);
    for (const p of await db.query<any>('SELECT id FROM pictures WHERE comic_id = $1', [row.id])) await kit.removePicture(p.id);
    deps.onChange?.(row.chat_id);
    return reply.code(204).send();
  });

  return {
    // For GET /chats/:id. Adult chats are already hidden when locked; this is belt and braces.
    async comicsOf(chatId: string, unlocked: boolean) {
      const rows = await db.query<any>('SELECT * FROM comics WHERE chat_id = $1 ORDER BY created_at', [chatId]);
      return rows.filter((r) => unlocked || !r.adult).map(view);
    },
  };
}
