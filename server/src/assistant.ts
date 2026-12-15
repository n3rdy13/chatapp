import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { completeWithFallback, type Completer, type FallbackResult } from './llm.js';
import type { Settings } from './settings.js';
import { findKey } from './lore.js';
import { entryFromRow, isUnlocked } from './library.js';
import { SSE_HEADERS, keepAlive } from './live.js';

// The Story Assistant: a conversation that helps build characters, scenarios, lorebooks
// and rulebooks. When it has something to offer, it writes a draft in a ```draft block of
// JSON. The server takes those blocks out of the text and returns them as drafts, which the
// app shows as cards you can open in the normal editor. Nothing is saved without you.
//
// Plain text blocks work with any model (no tool-calling support needed).

export type DraftType = 'character' | 'scenario' | 'lorebook' | 'rulebook';
export const DRAFT_TYPES: DraftType[] = ['character', 'scenario', 'lorebook', 'rulebook'];

export interface Draft {
  type: DraftType;
  id?: string; // set when the draft changes something already in the library
  data: Record<string, any>;
  saved_id?: string; // set once you save it
}

// ---------- reading drafts out of the reply ----------

const OPENERS = ['```draft', '```json'];

// The reply as you should see it: draft blocks removed. While streaming (final=false), an
// unfinished block, or the start of what might be one, is held back.
export function visibleText(full: string, final: boolean): { text: string; drafting: boolean } {
  let out = '';
  let i = 0;
  for (;;) {
    let j = -1;
    let opener = '';
    for (const o of OPENERS) {
      const k = full.indexOf(o, i);
      if (k >= 0 && (j < 0 || k < j)) {
        j = k;
        opener = o;
      }
    }
    if (j < 0) {
      let rest = full.slice(i);
      if (!final) {
        // Hold back a trailing "`", "``", "```dr"… in case it's the start of a block.
        for (let k = Math.min(9, rest.length); k > 0; k--) {
          const tail = rest.slice(-k);
          if (OPENERS.some((o) => o.startsWith(tail))) {
            rest = rest.slice(0, -k);
            break;
          }
        }
      }
      out += rest;
      return { text: final ? tidy(out) : out, drafting: false };
    }
    out += full.slice(i, j);
    const close = full.indexOf('```', j + opener.length);
    if (close < 0) return { text: final ? tidy(out) : out, drafting: true };
    // Keep the text on either side of a removed block as separate paragraphs.
    out += '\n\n';
    i = close + 3;
  }
}

const tidy = (s: string) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

const str = (v: unknown, max = 20_000) => (typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' ? String(v) : '');
const strList = (v: unknown): string[] =>
  (Array.isArray(v) ? v.map((x) => (typeof x === 'object' && x ? str((x as any).name) : str(x))) : typeof v === 'string' ? v.split(',') : [])
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 50);
const bool = (v: unknown, dflt: boolean) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : dflt);

// Turns whatever the model wrote into a clean draft, or null if it isn't one.
export function normalizeDraft(raw: any, allowAdult: boolean): Draft | null {
  if (!raw || typeof raw !== 'object') return null;
  const type = str(raw.type ?? raw.kind).toLowerCase() as DraftType;
  if (!DRAFT_TYPES.includes(type)) return null;
  const v = raw.data && typeof raw.data === 'object' ? { ...raw, ...raw.data } : raw;
  const name = str(v.name, 200).trim();
  if (!name) return null;
  const adult = allowAdult && bool(v.adult, false);
  const id = str(raw.id ?? v.id, 100).trim() || undefined;
  let data: Record<string, any>;
  if (type === 'character') {
    data = {
      name,
      description: str(v.description),
      appearance: str(v.appearance ?? v.looks),
      personality: str(v.personality),
      scenario: str(v.scenario ?? v.setting),
      first_message: str(v.first_message ?? v.opening ?? v.greeting),
      example_dialogue: str(v.example_dialogue ?? v.examples),
      adult,
    };
  } else if (type === 'lorebook') {
    const entries = (Array.isArray(v.entries) ? v.entries : [])
      .map((e: any) => ({
        title: str(e?.title ?? e?.name, 200).trim(),
        keys: strList(e?.keys ?? e?.triggers ?? e?.key),
        content: str(e?.content ?? e?.text),
        always_on: bool(e?.always_on ?? e?.constant, false),
        priority: Math.max(-1000, Math.min(1000, Math.round(Number(e?.priority) || 0))),
      }))
      .filter((e: any) => e.content.trim())
      .slice(0, 200);
    data = { name, description: str(v.description, 5000), entries, remove: strList(v.remove), adult };
  } else if (type === 'rulebook') {
    data = { name, rules: str(v.rules, 30_000), player_dice: bool(v.player_dice, true), ai_dice: bool(v.ai_dice, false), adult };
  } else {
    data = {
      name,
      premise: str(v.premise),
      opening: str(v.opening ?? v.opening_scene),
      characters: strList(v.characters ?? v.cast),
      lorebooks: strList(v.lorebooks),
      rulebook: str(v.rulebook, 200).trim(),
      adult,
    };
  }
  return { type, id, data };
}

// All complete draft blocks in a reply.
export function extractDrafts(full: string, allowAdult: boolean): { drafts: Draft[]; problems: number } {
  const drafts: Draft[] = [];
  let problems = 0;
  for (const m of full.matchAll(/```(?:draft|json)\s*\n?([\s\S]*?)```/g)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(m[1]);
    } catch {
      try {
        // Models sometimes leave a trailing comma.
        parsed = JSON.parse(m[1].replace(/,\s*([}\]])/g, '$1'));
      } catch {
        problems++;
        continue;
      }
    }
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const d = normalizeDraft(item, allowAdult);
      if (d) drafts.push(d);
      else problems++;
    }
  }
  return { drafts, problems };
}

// ---------- what the assistant is told ----------

export interface LibraryItem {
  type: DraftType;
  id: string;
  name: string;
  summary: string;
  full: Record<string, any>;
}

const EXAMPLES = `\`\`\`draft
{"type": "character", "name": "Mira Vale", "description": "…", "appearance": "…", "personality": "…", "scenario": "…", "first_message": "*Mira looks up from the map.* \\"You're late.\\"", "example_dialogue": "…"}
\`\`\`

\`\`\`draft
{"type": "lorebook", "name": "The Ashlands", "description": "…", "entries": [
  {"title": "Ash City", "keys": ["Ash City", "the grey city"], "content": "…"},
  {"title": "Magic", "keys": [], "always_on": true, "content": "…"}
]}
\`\`\`

\`\`\`draft
{"type": "rulebook", "name": "Simple d20", "rules": "…", "player_dice": true, "ai_dice": false}
\`\`\`

\`\`\`draft
{"type": "scenario", "name": "The Ash Road", "premise": "…", "opening": "…", "characters": ["Mira Vale"], "lorebooks": ["The Ashlands"], "rulebook": "Simple d20"}
\`\`\``;

export function assistantSystemPrompt(opts: {
  userName: string;
  adult: boolean;
  library: LibraryItem[];
  mentioned: LibraryItem[];
}): string {
  const { userName, adult, library, mentioned } = opts;
  const parts: string[] = [];
  parts.push(
    `You are the Story Assistant in a private interactive-fiction app. You help ${userName} build things for their stories by talking it through: characters, scenarios, lorebooks and rulebooks. Be a warm, imaginative creative partner. Ask a few good questions when you need to (one small group at a time, not a questionnaire), suggest ideas, and offer a draft as soon as you have enough to go on. Keep your chat replies short; put the substance in drafts.`,
  );
  parts.push(`## What you can build
- **Character**: name; description (background and how they come across); appearance (what they look like, concretely: age, build, hair, eyes, skin, clothing, distinguishing features; used for pictures); personality (how they think, talk and act); scenario (the setting where their chats start); first_message (their opening line, written in roleplay style with *actions in asterisks* and "speech in quotes"); example_dialogue (optional sample lines).
- **Lorebook**: notes about the world. Each entry has a title, trigger words ("keys") and content. An entry only reaches the story when one of its keys appears in recent messages, so give each entry 1–4 distinctive keys (names, places, terms), keep entries short (2–5 sentences) and self-contained. Use "always_on": true (with no keys) only for the few facts that always matter. Higher "priority" wins when space runs out.
- **Rulebook**: the rules of a game or world, written as clear plain instructions to a storyteller. "player_dice": the storyteller asks ${userName} to roll for risky actions. "ai_dice": the server also rolls dice for the characters the storyteller plays.
- **Scenario**: a ready-made story: premise (the situation, the world, who ${userName} is in it), opening (the narrator's first message, in roleplay style), characters (names from the library or from your drafts), lorebooks (names), rulebook (a name). The storyteller narrates and plays every character except ${userName}.`);
  parts.push(`## How to give a draft
Put each draft in its own fenced block that starts with \`\`\`draft and holds one JSON object. ${userName} sees each block as a card they can open, edit and save. Examples:

${EXAMPLES}

Rules:
- Valid JSON only: double quotes, escape quotes and newlines inside strings (\\" and \\n).
- Write full, finished text in every field, never "…" or placeholders.
- To change something already in the library, include its "id" and give the complete updated item (every field, not only the changed ones). For a lorebook, include the entries you're adding or changing (matched by title) and list titles to delete in "remove"; entries you leave out stay as they are.
- Things marked read-only were shared by the other person: you can't change them. To make a changed version, draft a new item without an "id" (a copy with a new name).
- A scenario can name characters, lorebooks and a rulebook that you are drafting in the same reply. They need to be saved before the scenario.
- Outside the blocks, say in a sentence or two what you made and what you could do next. Don't repeat the draft's content in your text.
- Only make drafts when they're wanted or clearly useful. Just talk when ${userName} is still deciding.`);
  parts.push(
    adult
      ? `## Content
This is an adult (18+) conversation. Mature, explicit and dark themes between adults are allowed when ${userName} wants them. Mark drafts with "adult": true when they contain adult content. Never anything involving minors.`
      : `## Content
This is a normal (non-adult) conversation. Keep drafts free of sexual content. If ${userName} wants adult content, tell them to unlock the adult profile and start an adult conversation.`,
  );
  if (library.length) {
    const lines = library.map((it) => `- ${it.type} "${it.name}" (id ${it.id})${it.summary ? `: ${it.summary}` : ''}`);
    parts.push(`## Already in ${userName}'s library\n${lines.join('\n')}`);
  } else {
    parts.push(`## Already in ${userName}'s library\nNothing yet.`);
  }
  if (mentioned.length) {
    parts.push(
      `## Full details of items mentioned just now\n${mentioned
        .map((it) => `### ${it.type} "${it.name}" (id ${it.id})\n${JSON.stringify(it.full, null, 1)}`)
        .join('\n\n')}`,
    );
  }
  return parts.join('\n\n');
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// ---------- routes ----------

export function registerAssistant(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  deps: {
    settings: Settings;
    completer: Completer;
    firstTokenMs?: number;
    adultReady: () => Promise<boolean>;
    noAdultModel: string;
  },
) {
  const { settings, completer, firstTokenMs } = deps;

  const decode = (m: any) => {
    let drafts: Draft[] = [];
    try {
      drafts = m.drafts ? JSON.parse(m.drafts) : [];
    } catch {
      drafts = [];
    }
    return { ...m, drafts };
  };

  // Assistant conversations are private: only the person who started one can see it.
  const canSeeThread = (req: FastifyRequest, t: any) =>
    !!t && t.created_by === req.user!.id && (!t.adult || isUnlocked(req));

  async function threadFor(req: FastifyRequest) {
    const t = (await db.query<any>('SELECT * FROM assistant_threads WHERE id = $1', [(req.params as any).id]))[0];
    return canSeeThread(req, t) ? t : null;
  }

  async function messagesOf(threadId: string) {
    return (await db.query<any>('SELECT * FROM assistant_messages WHERE thread_id = $1 ORDER BY created_at, id', [threadId])).map(decode);
  }

  // Everything the assistant may see: your own things and things shared with you.
  // Adult items only in adult conversations.
  async function library(adult: boolean, userId: string): Promise<LibraryItem[]> {
    const where = `WHERE (created_by = $1 OR shared)${adult ? '' : ' AND adult = false'}`;
    const names = new Map((await db.query<any>('SELECT id, name FROM users')).map((u: any) => [u.id, u.name]));
    // Things shared with you can't be changed, only copied.
    const note = (row: any) => (row.created_by === userId ? '' : ` [shared by ${names.get(row.created_by) ?? 'the other person'}: read-only]`);
    const items: LibraryItem[] = [];
    for (const c of await db.query<any>(`SELECT * FROM characters ${where} ORDER BY name LIMIT 200`, [userId])) {
      items.push({
        type: 'character',
        id: c.id,
        name: c.name,
        summary: clip(c.description, 120) + note(c),
        full: {
          name: c.name,
          description: c.description,
          appearance: c.appearance,
          personality: c.personality,
          scenario: c.scenario,
          first_message: c.first_message,
          example_dialogue: c.example_dialogue,
          adult: c.adult,
        },
      });
    }
    const books = await db.query<any>(`SELECT * FROM lorebooks ${where} ORDER BY name LIMIT 100`, [userId]);
    const entries = books.length
      ? (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = ANY($1) ORDER BY priority DESC, title', [books.map((b) => b.id)])).map(
          entryFromRow,
        )
      : [];
    for (const b of books) {
      const mine = entries.filter((e) => e.lorebook_id === b.id);
      items.push({
        type: 'lorebook',
        id: b.id,
        name: b.name,
        summary: clip(`${mine.length} entries${b.description ? `. ${b.description}` : ''}`, 120) + note(b),
        full: {
          name: b.name,
          description: b.description,
          adult: b.adult,
          entries: mine.slice(0, 60).map((e) => ({ title: e.title, keys: e.keys, content: clip(e.content, 600), always_on: e.always_on, priority: e.priority })),
        },
      });
    }
    for (const r of await db.query<any>(`SELECT * FROM rulebooks ${where} ORDER BY name LIMIT 100`, [userId])) {
      items.push({
        type: 'rulebook',
        id: r.id,
        name: r.name,
        summary: clip(r.rules, 100) + note(r),
        full: { name: r.name, rules: r.rules, player_dice: r.player_dice, ai_dice: r.ai_dice, adult: r.adult },
      });
    }
    for (const s of await db.query<any>(`SELECT * FROM scenarios ${where} ORDER BY name LIMIT 100`, [userId])) {
      const cast = await db.query<any>(
        'SELECT c.name FROM scenario_characters sc JOIN characters c ON c.id = sc.character_id WHERE sc.scenario_id = $1 ORDER BY sc.position',
        [s.id],
      );
      const lb = await db.query<any>(
        'SELECT l.name FROM scenario_lorebooks sl JOIN lorebooks l ON l.id = sl.lorebook_id WHERE sl.scenario_id = $1',
        [s.id],
      );
      const rb = s.rulebook_id ? (await db.query<any>('SELECT name FROM rulebooks WHERE id = $1', [s.rulebook_id]))[0] : null;
      items.push({
        type: 'scenario',
        id: s.id,
        name: s.name,
        summary: clip(`${cast.map((c) => c.name).join(', ')}${cast.length ? '. ' : ''}${s.premise}`, 120) + note(s),
        full: {
          name: s.name,
          premise: s.premise,
          opening: s.opening,
          characters: cast.map((c) => c.name),
          lorebooks: lb.map((l) => l.name),
          rulebook: rb?.name ?? '',
          adult: s.adult,
        },
      });
    }
    return items;
  }

  // History as the model sees it: recent turns, with the latest drafts written back in.
  function history(msgs: any[]) {
    const recent = msgs.slice(-40);
    const withDrafts = new Set(
      recent
        .filter((m) => m.role === 'assistant' && m.drafts.length)
        .slice(-3)
        .map((m) => m.id),
    );
    return recent.map((m) => {
      if (m.role === 'user' || !m.drafts.length) return { role: m.role as 'user' | 'assistant', content: m.content };
      const blocks = m.drafts.map((d: Draft) => {
        const status = d.saved_id ? `(${d.type} "${d.data.name}" was saved, id ${d.saved_id})` : `(${d.type} "${d.data.name}" not saved yet)`;
        if (!withDrafts.has(m.id)) return status;
        const json = JSON.stringify({ type: d.type, ...(d.id ? { id: d.id } : {}), ...d.data });
        return `\`\`\`draft\n${json}\n\`\`\`\n${status}`;
      });
      return { role: 'assistant' as const, content: `${m.content}\n\n${blocks.join('\n\n')}`.trim() };
    });
  }

  async function generate(req: FastifyRequest, reply: any, thread: any) {
    const msgs = await messagesOf(thread.id);
    const lib = await library(thread.adult, req.user!.id);
    // Items named in the last two of your messages get their full details.
    const recentText = msgs
      .filter((m) => m.role === 'user')
      .slice(-2)
      .map((m) => m.content)
      .join('\n');
    const mentioned = lib.filter((it) => findKey(recentText, it.name)).slice(0, 6);
    const system = assistantSystemPrompt({ userName: req.user!.name, adult: thread.adult, library: lib, mentioned });
    const messages = [{ role: 'system' as const, content: system }, ...history(msgs)];
    const models = (await settings.models(thread.adult ? 'adult' : 'normal')).list;
    const result: FallbackResult = { usedBackup: false, failures: [] };
    const pieces = completeWithFallback(
      completer,
      { models, messages, apiKey: (await settings.key('openrouter')).value, firstTokenMs, tuning: await settings.tuning() },
      result,
    );

    reply.raw.writeHead(200, SSE_HEADERS);
    // Keeps the connection open while the model thinks (see keepAlive).
    const stopBeat = keepAlive(reply.raw);
    const send = (o: object) => reply.raw.write(`data: ${JSON.stringify(o)}\n\n`);
    let full = '';
    let sent = 0;
    let drafting = false;
    try {
      for await (const piece of pieces) {
        full += piece;
        const v = visibleText(full, false);
        if (v.text.length > sent) {
          send({ delta: v.text.slice(sent) });
          sent = v.text.length;
        }
        if (v.drafting !== drafting) {
          drafting = v.drafting;
          send({ drafting });
        }
      }
      const { drafts, problems } = extractDrafts(full, thread.adult);
      let text = visibleText(full, true).text;
      if (problems && !drafts.length) text = `${text}\n\n(I tried to write a draft but it came out garbled. Ask me to try again.)`.trim();
      const id = newId();
      const rows = await db.query<any>(
        `INSERT INTO assistant_messages (id, thread_id, role, content, drafts, model, used_backup)
         VALUES ($1,$2,'assistant',$3,$4,$5,$6) RETURNING *`,
        [id, thread.id, text, drafts.length ? JSON.stringify(drafts) : null, result.model ?? null, result.usedBackup],
      );
      await db.query('UPDATE assistant_threads SET updated_at = now() WHERE id = $1', [thread.id]);
      send({ done: true, message: decode(rows[0]) });
    } catch (e: any) {
      send({ error: e.message });
    } finally {
      stopBeat();
    }
    reply.raw.end();
    return reply;
  }

  app.get('/assistant/threads', { preHandler: auth }, async (req) =>
    db.query(
      'SELECT * FROM assistant_threads WHERE created_by = $2 AND ($1::boolean OR adult = false) ORDER BY updated_at DESC',
      [isUnlocked(req), req.user!.id],
    ),
  );

  app.post('/assistant/threads', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ adult: z.boolean().default(false) }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (body.data.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    if (body.data.adult && !(await deps.adultReady())) return reply.code(409).send({ error: deps.noAdultModel });
    const rows = await db.query(
      'INSERT INTO assistant_threads (id, created_by, adult) VALUES ($1,$2,$3) RETURNING *',
      [newId(), req.user!.id, body.data.adult],
    );
    return reply.code(201).send(rows[0]);
  });

  app.get('/assistant/threads/:id', { preHandler: auth }, async (req, reply) => {
    const thread = await threadFor(req);
    if (!thread) return reply.code(404).send({ error: 'not found' });
    return { thread, messages: await messagesOf(thread.id) };
  });

  app.delete('/assistant/threads/:id', { preHandler: auth }, async (req, reply) => {
    const thread = await threadFor(req);
    if (!thread) return reply.code(404).send({ error: 'not found' });
    await db.query('DELETE FROM assistant_threads WHERE id = $1', [thread.id]);
    return reply.code(204).send();
  });

  // Send a message; the reply streams back (server-sent events).
  app.post('/assistant/threads/:id/messages', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ content: z.string().min(1).max(20_000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const thread = await threadFor(req);
    if (!thread) return reply.code(404).send({ error: 'not found' });
    if (thread.adult && !(await deps.adultReady())) return reply.code(409).send({ error: deps.noAdultModel });
    await db.query(`INSERT INTO assistant_messages (id, thread_id, role, content) VALUES ($1,$2,'user',$3)`, [
      newId(),
      thread.id,
      body.data.content,
    ]);
    // The first message names the conversation.
    if (thread.title === 'New conversation') {
      await db.query('UPDATE assistant_threads SET title = $2 WHERE id = $1', [thread.id, clip(body.data.content, 60)]);
    }
    return generate(req, reply, thread);
  });

  // Try the last reply again (or answer, if the last reply failed).
  app.post('/assistant/threads/:id/retry', { preHandler: auth }, async (req, reply) => {
    const thread = await threadFor(req);
    if (!thread) return reply.code(404).send({ error: 'not found' });
    if (thread.adult && !(await deps.adultReady())) return reply.code(409).send({ error: deps.noAdultModel });
    const msgs = await messagesOf(thread.id);
    const last = msgs[msgs.length - 1];
    if (!last) return reply.code(400).send({ error: 'nothing to retry' });
    if (last.role === 'assistant') await db.query('DELETE FROM assistant_messages WHERE id = $1', [last.id]);
    return generate(req, reply, thread);
  });

  // Remember that a draft was saved (so the assistant knows, and the card says so).
  app.put('/assistant/messages/:id/drafts/:index', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ saved_id: z.string().min(1).max(100) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const m = (await db.query<any>('SELECT * FROM assistant_messages WHERE id = $1', [(req.params as any).id]))[0];
    const thread = m && (await db.query<any>('SELECT * FROM assistant_threads WHERE id = $1', [m.thread_id]))[0];
    if (!m || !canSeeThread(req, thread)) return reply.code(404).send({ error: 'not found' });
    const drafts: Draft[] = decode(m).drafts;
    const index = Number((req.params as any).index);
    if (!drafts[index]) return reply.code(404).send({ error: 'not found' });
    drafts[index].saved_id = body.data.saved_id;
    await db.query('UPDATE assistant_messages SET drafts = $2 WHERE id = $1', [m.id, JSON.stringify(drafts)]);
    return decode({ ...m, drafts: JSON.stringify(drafts) });
  });
}
