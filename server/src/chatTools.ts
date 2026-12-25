import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { addMessage, newestLeafUnder, pathTo, siblings, type Message } from './tree.js';
import type { ChatMsg } from './prompt.js';
import { extractDeviceTags } from './device.js';
import { canSee as canSeeItem, isUnlocked } from './library.js';

// Chat controls beyond sending and trying again: deleting a message (with what came after
// it), writing your next line for you ("impersonate"), a look back over the recent replies to
// keep the story on course, quick replies, and moving chats in and out as files.

export interface ChatToolsDeps {
  chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any>;
  // What the AI would be sent for the next message after leafId.
  promptFor: (chat: any, leafId: string, user: { id: string; name: string }) => Promise<{ messages: ChatMsg[] }>;
  // One whole answer from the chat's models (the adult list for adult chats).
  complete: (chat: any, messages: ChatMsg[], maxTokens?: number) => Promise<string>;
  adultReady: () => Promise<boolean>;
  noAdultModel: string;
  removePicture: (id: string) => Promise<void>;
}

const COURSE_LOOK_BACK = 8;
const MAX_IMPORT_MESSAGES = 5000;

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function registerChatTools(app: FastifyInstance, db: Db, auth: preHandlerHookHandler, deps: ChatToolsDeps) {
  const pid = (req: FastifyRequest) => (req.params as any).id as string;

  // ---------- deleting a message ----------

  // Deletes a message and everything after it on every branch below it. The chat moves to a
  // neighbouring version if there is one, otherwise to the message before.
  app.delete('/messages/:id', { preHandler: auth }, async (req, reply) => {
    const msg = (await db.query<any>('SELECT * FROM messages WHERE id = $1', [pid(req)]))[0];
    if (!msg) return reply.code(404).send({ error: 'not found' });
    const chat = await deps.chatFor(req, reply, msg.chat_id);
    if (!chat) return reply;
    const gone = (
      await db.query<{ id: string }>(
        `WITH RECURSIVE sub AS (SELECT id FROM messages WHERE id = $1 UNION ALL SELECT m.id FROM messages m JOIN sub s ON m.parent_id = s.id)
         SELECT id FROM sub`,
        [msg.id],
      )
    ).map((r) => r.id);
    const sibs = (await siblings(db, msg.id)).filter((m) => m.id !== msg.id);
    let leaf: string | null = chat.active_leaf;
    if (leaf && gone.includes(leaf)) {
      const index = (await siblings(db, msg.id)).findIndex((m) => m.id === msg.id);
      const neighbour = sibs[Math.max(0, index - 1)] ?? sibs[0];
      leaf = neighbour ? await newestLeafUnder(db, neighbour.id) : msg.parent_id;
    }
    for (const p of await db.query<any>('SELECT id FROM pictures WHERE message_id = ANY($1)', [gone])) await deps.removePicture(p.id);
    await db.query('UPDATE chats SET active_leaf = $2, updated_at = now() WHERE id = $1', [chat.id, leaf]);
    await db.query('DELETE FROM messages WHERE id = $1', [msg.id]);
    return { deleted: gone.length, active_leaf: leaf };
  });

  // ---------- impersonate ----------

  // Writes your next message for you, in your voice, for you to change and send. Not saved.
  app.post('/chats/:id/impersonate', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ hint: z.string().trim().max(1000).default('') }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    (req as any).liveQuiet = true;
    if (chat.adult && !(await deps.adultReady())) return reply.code(409).send({ error: deps.noAdultModel });
    if (!chat.active_leaf) return reply.code(409).send({ error: 'There is nothing in this chat to reply to yet.' });
    const name = req.user!.name;
    const { messages } = await deps.promptFor(chat, chat.active_leaf, { id: req.user!.id, name });
    const ask =
      `((Out of character: write ${name}'s next message in this story for them, the way ${name} has been writing: ` +
      `actions in *asterisks* and speech in "quotes". Write only ${name}'s message: nothing for anyone else, no notes, no name in front.` +
      `${body.data.hint ? ` It should: ${body.data.hint}` : ''}))`;
    // The device reminder is about the AI's replies, not yours, so it's left out here.
    const out = messages
      .map((m) => ({ ...m, content: typeof m.content === 'string' ? m.content.replace(/\n*\(\(Remote reminder:[\s\S]*?\)\)/g, '') : m.content }))
      .filter((m) => typeof m.content !== 'string' || m.content.trim());
    const last = out[out.length - 1];
    if (last?.role === 'user') last.content += `\n\n${ask}`;
    else out.push({ role: 'user', content: ask });
    try {
      const text = extractDeviceTags(await deps.complete(chat, out, 600)).text;
      return { text: text.replace(new RegExp(`^\\s*\\**${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\**\\s*:\\s*`, 'i'), '').trim() };
    } catch (e: any) {
      return reply.code(502).send({ error: e.message });
    }
  });

  // ---------- course correction ----------

  // Looks back over the recent replies for repetition and dropped threads, and keeps a short
  // note the AI follows from then on (alongside the chat's own instructions).
  async function checkCourse(chat: any): Promise<string> {
    const path = await pathTo(db, chat.active_leaf);
    const replies = path.filter((m) => m.role === 'assistant').slice(-COURSE_LOOK_BACK);
    if (replies.length < 3) throw new Error('The chat needs at least three replies first.');
    const story = path.slice(-COURSE_LOOK_BACK * 2).map((m) => `${m.role === 'assistant' ? 'AI' : 'Player'}: ${m.content.slice(0, 2500)}`).join('\n\n');
    const messages: ChatMsg[] = [
      {
        role: 'system',
        content:
          'You are an editor helping keep an ongoing interactive story fresh. Read the recent turns and write at most five short bullet points for the AI that writes the story: ' +
          'words, phrases, openings or sentence patterns it keeps repeating (quote a few words), details or story threads it set up and then dropped, and one idea for where to take the story next. ' +
          'Be specific to this story. Under 120 words. Bullets only, starting with "- ". No other text.',
      },
      { role: 'user', content: story },
    ];
    const note = (await deps.complete(chat, messages, 400)).trim().slice(0, 2000);
    await db.query('UPDATE chats SET course_note = $2 WHERE id = $1', [chat.id, note]);
    return note;
  }

  app.post('/chats/:id/course-check', { preHandler: auth }, async (req, reply) => {
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    if (chat.adult && !(await deps.adultReady())) return reply.code(409).send({ error: deps.noAdultModel });
    try {
      return { note: await checkCourse(chat) };
    } catch (e: any) {
      return reply.code(/three replies/.test(e.message) ? 409 : 502).send({ error: e.message });
    }
  });

  // How often the look back runs by itself (0: never), and the note itself (empty clears it).
  app.put('/chats/:id/course', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ every: z.number().int().min(0).max(50).optional(), note: z.string().max(2000).optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    const rows = await db.query<any>(
      'UPDATE chats SET course_every = COALESCE($2, course_every), course_note = COALESCE($3, course_note) WHERE id = $1 RETURNING *',
      [chat.id, body.data.every ?? null, body.data.note?.trim() ?? null],
    );
    return rows[0];
  });

  // ---------- quick replies ----------

  const quickBody = z.array(z.object({ label: z.string().trim().min(1).max(40), text: z.string().min(1).max(4000) })).max(30);

  app.get('/quick-replies', { preHandler: auth }, async (req) =>
    db.query('SELECT id, label, text FROM quick_replies WHERE user_id = $1 ORDER BY position', [req.user!.id]),
  );

  // Replaces your whole list (the order is kept).
  app.put('/quick-replies', { preHandler: auth }, async (req, reply) => {
    const body = quickBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Each quick reply needs a label (at most 40 letters) and some text.' });
    await db.transaction(async (q) => {
      await q('DELETE FROM quick_replies WHERE user_id = $1', [req.user!.id]);
      let n = 0;
      for (const r of body.data) await q('INSERT INTO quick_replies (id, user_id, label, text, position) VALUES ($1,$2,$3,$4,$5)', [newId(), req.user!.id, r.label, r.text, n++]);
    });
    return db.query('SELECT id, label, text FROM quick_replies WHERE user_id = $1 ORDER BY position', [req.user!.id]);
  });

  // ---------- export ----------

  // Who wrote what: the character (or narrator) for the AI, the writer's name for yours.
  async function namesFor(chat: any) {
    const users = new Map((await db.query<any>('SELECT id, name FROM users')).map((u) => [u.id, u.name]));
    let ai = 'Narrator';
    if (chat.character_id) ai = (await db.query<any>('SELECT name FROM characters WHERE id = $1', [chat.character_id]))[0]?.name ?? ai;
    // A group chat: each reply under the name of the member who wrote it.
    const speakers = new Map<string, string>(
      (await db.query<any>('SELECT DISTINCT c.id, c.name FROM messages m JOIN characters c ON c.id = m.speaker_id WHERE m.chat_id = $1', [chat.id])).map((r) => [r.id, r.name]),
    );
    return {
      ai,
      aiFor: (m: Message) => (m.speaker_id && speakers.get(m.speaker_id)) || ai,
      user: (m: Message) => users.get(m.author_id ?? chat.created_by) ?? 'You',
      owner: users.get(chat.created_by) ?? 'You',
    };
  }

  async function exportChat(chat: any, format: 'md' | 'txt' | 'jsonl') {
    const path = (await pathTo(db, chat.active_leaf)).filter((m) => m.role !== 'system');
    const names = await namesFor(chat);
    const who = (m: Message) => (m.role === 'assistant' ? names.aiFor(m) : names.user(m));
    const safe = chat.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim().slice(0, 80) || 'chat';
    if (format === 'jsonl') {
      // SillyTavern's chat format: a header line, then one line per message (with its other versions).
      const lines: unknown[] = [{ user_name: names.owner, character_name: names.ai, create_date: chat.created_at, chat_metadata: {} }];
      for (const m of path) {
        const line: Record<string, unknown> = { name: who(m), is_user: m.role === 'user', is_system: false, send_date: m.created_at, mes: m.content };
        if (m.role === 'assistant') {
          const sibs = (await siblings(db, m.id)).filter((s) => s.role === 'assistant');
          if (sibs.length > 1) {
            line.swipes = sibs.map((s) => s.content);
            line.swipe_id = sibs.findIndex((s) => s.id === m.id);
          }
        }
        lines.push(line);
      }
      return { name: `${safe}.jsonl`, type: 'application/jsonl', data: Buffer.from(lines.map((l) => JSON.stringify(l)).join('\n') + '\n') };
    }
    if (format === 'md') {
      const body = path.map((m) => `**${who(m)}:** ${m.content.trim()}`).join('\n\n');
      return { name: `${safe}.md`, type: 'text/markdown; charset=utf-8', data: Buffer.from(`# ${chat.title}\n\n${body}\n`) };
    }
    const body = path.map((m) => `${who(m)}: ${m.content.trim()}`).join('\n\n');
    return { name: `${safe}.txt`, type: 'text/plain; charset=utf-8', data: Buffer.from(`${chat.title}\n\n${body}\n`) };
  }

  const attachment = (name: string) => `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  const format = z.enum(['md', 'txt', 'jsonl']);

  app.get('/chats/:id/export', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ format: format.default('md') }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'invalid format' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    const f = await exportChat(chat, q.data.format);
    return reply.header('Content-Type', f.type).header('Content-Disposition', attachment(f.name)).send(f.data);
  });

  // A short-lived link so the phone downloads the file itself (see the card export).
  const links = new Map<string, { chatId: string; format: 'md' | 'txt' | 'jsonl'; until: number }>();
  app.post('/chats/:id/export-link', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ format: format.default('md') }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    (req as any).liveQuiet = true;
    const now = Date.now();
    for (const [t, l] of links) if (l.until < now) links.delete(t);
    const token = randomBytes(24).toString('base64url');
    links.set(token, { chatId: chat.id, format: body.data.format, until: now + 5 * 60_000 });
    return { url: `/chats/download/${token}` };
  });

  app.get('/chats/download/:token', async (req, reply) => {
    const link = links.get((req.params as any).token);
    const chat = link && link.until >= Date.now() ? (await db.query<any>('SELECT * FROM chats WHERE id = $1', [link.chatId]))[0] : null;
    if (!link || !chat) return reply.code(404).send({ error: 'This download link has expired. Tap Export again.' });
    const f = await exportChat(chat, link.format);
    return reply.header('Content-Type', f.type).header('Content-Disposition', attachment(f.name)).header('Cache-Control', 'no-store').send(f.data);
  });

  // ---------- import ----------

  interface Line {
    user: boolean;
    text: string;
    swipes?: string[];
    swipeId?: number;
  }

  // Reads a chat file: SillyTavern JSONL, or this app's Markdown or text export ("Name: words").
  function readChat(text: string, characterName: string): Line[] {
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    if (trimmed.startsWith('{')) {
      const out: Line[] = [];
      for (const raw of trimmed.split(/\r?\n/)) {
        if (!raw.trim()) continue;
        let j: any;
        try {
          j = JSON.parse(raw);
        } catch {
          throw new Error('a line of the file is not JSON');
        }
        if (typeof j.mes !== 'string') continue; // the header line
        if (j.is_system) continue;
        const swipes = Array.isArray(j.swipes) ? j.swipes.filter((s: unknown) => typeof s === 'string' && s.trim()) : undefined;
        out.push({ user: !!j.is_user, text: j.mes, swipes: swipes && swipes.length > 1 ? swipes : undefined, swipeId: Number.isInteger(j.swipe_id) ? j.swipe_id : undefined });
      }
      return out;
    }
    const md = /^\*\*([^*\n]{1,60}):\*\*[ \t]?/m.test(trimmed);
    const marker = md ? /^\*\*([^*\n]{1,60}):\*\*[ \t]?/gm : /^([^:\n*#]{1,40}):[ \t]/gm;
    const hits = [...trimmed.matchAll(marker)];
    if (!hits.length) throw new Error('no messages found (expected lines starting "Name: …")');
    const out: Line[] = [];
    hits.forEach((h, i) => {
      const start = h.index! + h[0].length;
      const end = i + 1 < hits.length ? hits[i + 1].index! : trimmed.length;
      const body = trimmed.slice(start, end).trim();
      if (body) out.push({ user: h[1].trim().toLowerCase() !== characterName.trim().toLowerCase(), text: body });
    });
    return out;
  }

  // Brings in a chat file as a new chat with one of your characters.
  app.post('/chats/import', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ fileBase64: z.string().min(1), fileName: z.string().max(300).default(''), characterId: z.string(), title: z.string().max(200).optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const ch = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [body.data.characterId]))[0];
    if (!ch || !canSeeItem(ch, req)) return reply.code(404).send({ error: 'character not found' });
    if (ch.adult && !isUnlocked(req)) return reply.code(404).send({ error: 'character not found' });
    let lines: Line[];
    try {
      lines = readChat(Buffer.from(body.data.fileBase64, 'base64').toString('utf8'), ch.name);
    } catch (e: any) {
      return reply.code(422).send({ error: `Couldn't read that chat: ${e.message}` });
    }
    if (!lines.length) return reply.code(422).send({ error: "Couldn't read that chat: it has no messages." });
    if (lines.length > MAX_IMPORT_MESSAGES) return reply.code(413).send({ error: `That chat has more than ${MAX_IMPORT_MESSAGES} messages.` });
    const chatId = newId();
    const title = body.data.title?.trim() || body.data.fileName.replace(/\.(jsonl|md|txt)$/i, '').trim() || `Chat with ${ch.name}`;
    await db.query('INSERT INTO chats (id, created_by, character_id, title, adult) VALUES ($1,$2,$3,$4,$5)', [chatId, req.user!.id, ch.id, title.slice(0, 200), ch.adult]);
    let parent: string | null = null;
    for (const l of lines) {
      const role = l.user ? 'user' : 'assistant';
      const authorId = l.user ? req.user!.id : null;
      if (!l.user && l.swipes) {
        // Every version of a reply comes in; the one that was chosen stays chosen.
        const made: string[] = [];
        for (const v of l.swipes) made.push((await addMessage(db, { chatId, parentId: parent, role, authorId, content: v })).id);
        parent = made[Math.min(Math.max(0, l.swipeId ?? 0), made.length - 1)];
      } else {
        parent = (await addMessage(db, { chatId, parentId: parent, role, authorId, content: l.text })).id;
      }
    }
    await db.query('UPDATE chats SET active_leaf = $2 WHERE id = $1', [chatId, parent]);
    return reply.code(201).send({ ...(await db.query<any>('SELECT * FROM chats WHERE id = $1', [chatId]))[0], imported: lines.length });
  });

  // A short answer from the chat's models (e.g. which group member speaks next).
  const ask = (chat: any, messages: ChatMsg[]) => deps.complete(chat, messages, 20);

  return { checkCourse, ask };
}
