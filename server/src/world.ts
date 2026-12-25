import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { entryFromRow, isUnlocked, seeSql, withOwner, canSee, type LibraryTable } from './library.js';
import { checkLore, toAgnai, toNovelAI, toWorldInfo, type Lorebook } from './lore.js';
import { pickWeighted, runMacros, type GeneratorItem, type MacroContext } from './macros.js';
import type { Message } from './tree.js';
import { pathTo } from './tree.js';

// World building beyond the lorebooks themselves: lorebooks used in all your chats or in one
// chat, exporting them for other apps, the lorebook tester, generators (weighted random
// lists), macro variables and the macro tester.

export interface WorldDeps {
  chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any>;
  visible: (table: LibraryTable, id: string, req: FastifyRequest) => Promise<any>;
  owned: (table: LibraryTable, id: string, req: FastifyRequest, reply: FastifyReply) => Promise<any>;
  // Every lorebook a chat draws on right now (its cast's, scenario's, personas', the chat's own and everyone's global ones).
  chatBooks: (chat: any) => Promise<Lorebook[]>;
}

const GEN_LIMITS = { name: 100, description: 2000, items: 500, text: 2000, weight: 1000 } as const;

const generatorBody = z.object({
  name: z.string().trim().min(1).max(GEN_LIMITS.name),
  description: z.string().max(GEN_LIMITS.description).default(''),
  items: z
    .array(z.object({ text: z.string().max(GEN_LIMITS.text), weight: z.number().min(0).max(GEN_LIMITS.weight).default(1) }))
    .max(GEN_LIMITS.items)
    .default([]),
  adult: z.boolean().default(false),
});

const VAR_NAME = z.string().trim().min(1).max(100);
const VAR_VALUE = z.string().max(10_000);
const MAX_VARS = 500;

const parseItems = (text: string): GeneratorItem[] => {
  try {
    const list = JSON.parse(text ?? '[]');
    return Array.isArray(list) ? list.filter((i) => i && typeof i.text === 'string').map((i) => ({ text: i.text, weight: Number(i.weight) || 0 })) : [];
  } catch {
    return [];
  }
};
const generatorView = (r: any) => ({ ...r, items: parseItems(r.items) });

export function registerWorld(app: FastifyInstance, db: Db, auth: preHandlerHookHandler, deps: WorldDeps) {
  const pid = (req: FastifyRequest) => (req.params as any).id as string;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

  // ---------- lorebooks in all your chats, and in one chat ----------

  app.put('/lorebooks/:id/global', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (!(await deps.visible('lorebooks', pid(req), req))) return notFound(reply);
    if (body.data.on) await db.query('INSERT INTO lorebook_global (user_id, lorebook_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user!.id, pid(req)]);
    else await db.query('DELETE FROM lorebook_global WHERE user_id = $1 AND lorebook_id = $2', [req.user!.id, pid(req)]);
    return { global: body.data.on };
  });

  async function chatLorebooks(chat: any, req: FastifyRequest) {
    const rows = await db.query<any>(
      `SELECT l.*, (SELECT count(*)::int FROM lore_entries e WHERE e.lorebook_id = l.id) AS entry_count
       FROM chat_lorebooks cl JOIN lorebooks l ON l.id = cl.lorebook_id WHERE cl.chat_id = $1 ORDER BY l.name`,
      [chat.id],
    );
    return rows.filter((b) => canSee(b, req));
  }

  app.get('/chats/:id/lorebooks', { preHandler: auth }, async (req, reply) => {
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    const books = await chatLorebooks(chat, req);
    return { ids: books.map((b) => b.id), books };
  });

  app.put('/chats/:id/lorebooks', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ ids: z.array(z.string()).max(20) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    const rows: any[] = [];
    for (const id of [...new Set(body.data.ids)]) {
      const row = await deps.visible('lorebooks', id, req);
      if (!row) return notFound(reply);
      if (row.adult && !chat.adult) return reply.code(400).send({ error: 'An adult lorebook can only be used in an adult chat.' });
      rows.push(row);
    }
    // Ones you can't see right now (adult, while locked) stay as they were.
    const hidden = (await db.query<any>('SELECT l.* FROM chat_lorebooks cl JOIN lorebooks l ON l.id = cl.lorebook_id WHERE cl.chat_id = $1', [chat.id])).filter(
      (b) => !canSee(b, req),
    );
    await db.transaction(async (q) => {
      await q('DELETE FROM chat_lorebooks WHERE chat_id = $1 AND NOT (lorebook_id = ANY($2))', [chat.id, [...rows, ...hidden].map((b) => b.id)]);
      for (const b of rows) await q('INSERT INTO chat_lorebooks (chat_id, lorebook_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [chat.id, b.id]);
    });
    const books = await chatLorebooks(chat, req);
    return { ids: books.map((b) => b.id), books };
  });

  // ---------- exporting a lorebook for another app ----------

  type BookFormat = 'st' | 'novelai' | 'agnai';
  const links = new Map<string, { id: string; format: BookFormat; user: { id: string; name: string }; unlocked: boolean; until: number }>();

  async function bookFile(bookId: string, format: BookFormat) {
    const book = (await db.query<any>('SELECT * FROM lorebooks WHERE id = $1', [bookId]))[0];
    const entries = (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = $1 ORDER BY always_on DESC, priority DESC, title', [bookId])).map(entryFromRow);
    const data = format === 'novelai' ? toNovelAI(book, entries) : format === 'agnai' ? toAgnai(book, entries) : toWorldInfo(book, entries);
    const base = (book.name as string).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, 80) || 'lorebook';
    const name = format === 'novelai' ? `${base}.lorebook` : format === 'agnai' ? `${base} (Agnai).json` : `${base}.json`;
    return { name, body: JSON.stringify(data, null, 2) };
  }

  // A link that works for a few minutes without signing in, so the iPhone app can hand the
  // file to the share sheet.
  app.post('/lorebooks/:id/export-link', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ format: z.enum(['st', 'novelai', 'agnai']).default('st') }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (!(await deps.visible('lorebooks', pid(req), req))) return notFound(reply);
    const now = Date.now();
    for (const [k, v] of links) if (v.until < now) links.delete(k);
    const token = randomBytes(24).toString('base64url');
    links.set(token, { id: pid(req), format: body.data.format, user: { id: req.user!.id, name: req.user!.name }, unlocked: isUnlocked(req), until: now + 5 * 60_000 });
    return { url: `/lorebooks/download/${token}` };
  });

  app.get('/lorebooks/download/:token', async (req, reply) => {
    const link = links.get((req.params as any).token);
    if (!link || link.until < Date.now()) return notFound(reply);
    // Checked again as the person who asked for the link (with Adult mode as it was then).
    const stand = { user: link.user, headers: link.unlocked ? { 'x-adult-unlocked': '1' } : {} } as unknown as FastifyRequest;
    if (!(await deps.visible('lorebooks', link.id, stand))) return notFound(reply);
    const file = await bookFile(link.id, link.format);
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
      .send(file.body);
  });

  // ---------- the lorebook tester ----------

  // Which entries some text would bring in, and why the others wouldn't. Test lorebooks by id
  // or everything a chat uses; with no text, a chat's newest messages are used.
  app.post('/lorebooks/test', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ text: z.string().max(60_000).default(''), lorebook_ids: z.array(z.string()).max(50).default([]), chat_id: z.string().optional() })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    let books: Lorebook[] = [];
    let recent: string[] = body.data.text.trim() ? [body.data.text] : [];
    if (body.data.chat_id) {
      const chat = await deps.chatFor(req, reply, body.data.chat_id);
      if (!chat) return reply;
      // Only books you can see (not adult ones while locked, nor the other person's private ones).
      books = (await deps.chatBooks(chat)).filter((b) => canSee(b, req));
      if (!recent.length) recent = (await pathTo(db, chat.active_leaf)).map((m: Message) => m.content);
    } else {
      for (const id of [...new Set(body.data.lorebook_ids)]) {
        const row = await deps.visible('lorebooks', id, req);
        if (!row) return notFound(reply);
        books.push(row);
      }
    }
    if (!books.length) return { checks: [], used: 0 };
    // Text you typed counts as the newest message, so every book scans it.
    const entries = (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = ANY($1)', [books.map((b) => b.id)])).map(entryFromRow);
    const { checks } = checkLore(books, entries, recent);
    return {
      used: checks.filter((c) => c.used).length,
      checks: checks.map((c) => ({ entry_id: c.entry.id, title: c.entry.title, book: c.book, used: c.used, why: c.why, position: c.entry.position ?? 'after' })),
    };
  });

  // ---------- generators ----------

  app.get('/generators', { preHandler: auth }, async (req) => {
    const rows = await db.query<any>(`SELECT * FROM generators WHERE ($1::boolean OR adult = false) AND ${seeSql(2)} ORDER BY lower(name)`, [isUnlocked(req), req.user!.id]);
    return withOwner(db, rows.map(generatorView), req);
  });

  app.get('/generators/:id', { preHandler: auth }, async (req, reply) => {
    const row = await deps.visible('generators', pid(req), req);
    if (!row) return notFound(reply);
    return (await withOwner(db, [generatorView(row)], req))[0];
  });

  const cleanItems = (items: z.infer<typeof generatorBody>['items']) => JSON.stringify(items.map((i) => ({ text: i.text, weight: i.weight })).filter((i) => i.text.trim()));

  app.post('/generators', { preHandler: auth }, async (req, reply) => {
    const body = generatorBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'A generator needs a name (and at most 500 choices).' });
    const g = body.data;
    if (g.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    const rows = await db.query<any>(
      'INSERT INTO generators (id, created_by, name, description, items, adult) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [newId(), req.user!.id, g.name, g.description, cleanItems(g.items), g.adult],
    );
    return reply.code(201).send((await withOwner(db, rows.map(generatorView), req))[0]);
  });

  app.put('/generators/:id', { preHandler: auth }, async (req, reply) => {
    const body = generatorBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'A generator needs a name (and at most 500 choices).' });
    const g = body.data;
    if (g.adult && !isUnlocked(req)) return notFound(reply);
    if (!(await deps.owned('generators', pid(req), req, reply))) return reply;
    const rows = await db.query<any>(
      'UPDATE generators SET name=$2, description=$3, items=$4, adult=$5, updated_at=now() WHERE id=$1 RETURNING *',
      [pid(req), g.name, g.description, cleanItems(g.items), g.adult],
    );
    // An adult generator leaves normal chats.
    if (g.adult) await db.query('DELETE FROM chat_generators WHERE generator_id = $1 AND chat_id IN (SELECT id FROM chats WHERE adult = false)', [pid(req)]);
    return (await withOwner(db, rows.map(generatorView), req))[0];
  });

  app.delete('/generators/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await deps.owned('generators', pid(req), req, reply))) return reply;
    await db.query('DELETE FROM generators WHERE id = $1', [pid(req)]);
    return reply.code(204).send();
  });

  // A few rolls, to see what comes up.
  app.post('/generators/:id/roll', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ times: z.number().int().min(1).max(20).default(5) }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const row = await deps.visible('generators', pid(req), req);
    if (!row) return notFound(reply);
    const ctx = await macroContext(null, req.user!, { unlocked: isUnlocked(req) });
    const results = Array.from({ length: body.data.times }, () => {
      const item = pickWeighted(parseItems(row.items));
      return item ? runMacros(item.text, ctx) : '';
    });
    return { results };
  });

  // Generators in a chat: rolled every turn, and/or the AI may roll them.
  async function chatGenerators(chat: any, req: FastifyRequest) {
    const rows = await db.query<any>(
      'SELECT g.*, cg.each_turn, cg.ai_can_roll FROM chat_generators cg JOIN generators g ON g.id = cg.generator_id WHERE cg.chat_id = $1 ORDER BY lower(g.name)',
      [chat.id],
    );
    return rows.filter((g) => canSee(g, req)).map((g) => ({ generator_id: g.id, name: g.name, each_turn: g.each_turn, ai_can_roll: g.ai_can_roll }));
  }

  app.get('/chats/:id/generators', { preHandler: auth }, async (req, reply) => {
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    return chatGenerators(chat, req);
  });

  app.put('/chats/:id/generators', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ items: z.array(z.object({ generator_id: z.string(), each_turn: z.boolean().default(false), ai_can_roll: z.boolean().default(false) })).max(30) })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    for (const i of body.data.items) {
      const row = await deps.visible('generators', i.generator_id, req);
      if (!row) return notFound(reply);
      if (row.adult && !chat.adult) return reply.code(400).send({ error: 'An adult generator can only be used in an adult chat.' });
    }
    const hidden = (await db.query<any>('SELECT g.* FROM chat_generators cg JOIN generators g ON g.id = cg.generator_id WHERE cg.chat_id = $1', [chat.id])).filter(
      (g) => !canSee(g, req),
    );
    await db.transaction(async (q) => {
      await q('DELETE FROM chat_generators WHERE chat_id = $1 AND NOT (generator_id = ANY($2))', [chat.id, hidden.map((g) => g.id)]);
      for (const i of body.data.items) {
        if (!i.each_turn && !i.ai_can_roll) continue;
        await q(
          `INSERT INTO chat_generators (chat_id, generator_id, each_turn, ai_can_roll) VALUES ($1,$2,$3,$4)
           ON CONFLICT (chat_id, generator_id) DO UPDATE SET each_turn = $3, ai_can_roll = $4`,
          [chat.id, i.generator_id, i.each_turn, i.ai_can_roll],
        );
      }
    });
    return chatGenerators(chat, req);
  });

  // ---------- variables ----------

  const varsOf = async (sql: string, id: string) => Object.fromEntries((await db.query<any>(sql, [id])).map((r) => [r.name, r.value]));

  app.get('/chats/:id/variables', { preHandler: auth }, async (req, reply) => {
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    return {
      chat: await varsOf('SELECT name, value FROM chat_variables WHERE chat_id = $1 ORDER BY name', chat.id),
      mine: await varsOf('SELECT name, value FROM user_variables WHERE user_id = $1 ORDER BY name', req.user!.id),
    };
  });

  const varBody = z.object({ name: VAR_NAME, value: VAR_VALUE.nullable() });

  app.put('/chats/:id/variables', { preHandler: auth }, async (req, reply) => {
    const body = varBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    if (body.data.value === null) await db.query('DELETE FROM chat_variables WHERE chat_id = $1 AND name = $2', [chat.id, body.data.name]);
    else
      await db.query('INSERT INTO chat_variables (chat_id, name, value) VALUES ($1,$2,$3) ON CONFLICT (chat_id, name) DO UPDATE SET value = $3', [
        chat.id,
        body.data.name,
        body.data.value,
      ]);
    return varsOf('SELECT name, value FROM chat_variables WHERE chat_id = $1 ORDER BY name', chat.id);
  });

  app.get('/variables', { preHandler: auth }, async (req) => varsOf('SELECT name, value FROM user_variables WHERE user_id = $1 ORDER BY name', req.user!.id));

  app.put('/variables', { preHandler: auth }, async (req, reply) => {
    const body = varBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (body.data.value === null) await db.query('DELETE FROM user_variables WHERE user_id = $1 AND name = $2', [req.user!.id, body.data.name]);
    else
      await db.query('INSERT INTO user_variables (user_id, name, value) VALUES ($1,$2,$3) ON CONFLICT (user_id, name) DO UPDATE SET value = $3', [
        req.user!.id,
        body.data.name,
        body.data.value,
      ]);
    return varsOf('SELECT name, value FROM user_variables WHERE user_id = $1 ORDER BY name', req.user!.id);
  });

  // ---------- macros ----------

  // What macros need for a chat (or none): its variables, yours, and the generators you can use
  // there. save() keeps any variables that changed.
  async function macroContext(
    chat: any | null,
    user: { id: string; name: string },
    opts: { char?: string; userName?: string; path?: Message[]; unlocked?: boolean; onlyGenerators?: string[] } = {},
  ): Promise<MacroContext & { save: () => Promise<void> }> {
    const chatVars = chat ? await db.query<any>('SELECT name, value FROM chat_variables WHERE chat_id = $1', [chat.id]) : [];
    const userVars = await db.query<any>('SELECT name, value FROM user_variables WHERE user_id = $1', [user.id]);
    const adultOk = chat ? !!chat.adult : !!opts.unlocked;
    const gens = await db.query<any>('SELECT * FROM generators WHERE (created_by = $1 OR shared) AND ($2::boolean OR adult = false)', [user.id, adultOk]);
    const generators = new Map<string, GeneratorItem[]>();
    for (const g of gens) {
      if (opts.onlyGenerators && !opts.onlyGenerators.includes(g.id)) continue;
      const key = String(g.name).trim().toLowerCase();
      // Your own wins over one shared with you of the same name.
      if (!generators.has(key) || g.created_by === user.id) generators.set(key, parseItems(g.items));
    }
    const path = opts.path ?? [];
    const lastOf = (role?: string) => [...path].reverse().find((m) => !role || m.role === role)?.content ?? '';
    const before = {
      chat: new Map<string, string>(chatVars.map((r) => [r.name, r.value])),
      mine: new Map<string, string>(userVars.map((r) => [r.name, r.value])),
    };
    const ctx: MacroContext = {
      char: opts.char ?? 'the narrator',
      user: opts.userName ?? user.name,
      vars: new Map(before.chat),
      globals: new Map(before.mine),
      generators,
      rolled: [],
      seed: chat?.id ?? user.id,
      timeZone: process.env.TZ || undefined,
      lastMessage: lastOf(),
      lastUserMessage: lastOf('user'),
      lastCharMessage: lastOf('assistant'),
    };
    const save = async () => {
      const write = async (now: Map<string, string>, was: Map<string, string>, table: 'chat_variables' | 'user_variables', col: 'chat_id' | 'user_id', owner: string) => {
        let count = was.size;
        for (const [name, value] of now) {
          if (was.get(name) === value || !name.trim() || name.length > 100) continue;
          if (!was.has(name) && ++count > MAX_VARS) break;
          await db.query(`INSERT INTO ${table} (${col}, name, value) VALUES ($1,$2,$3) ON CONFLICT (${col}, name) DO UPDATE SET value = $3`, [owner, name, value.slice(0, 10_000)]);
        }
      };
      if (chat) await write(ctx.vars, before.chat, 'chat_variables', 'chat_id', chat.id);
      await write(ctx.globals, before.mine, 'user_variables', 'user_id', user.id);
    };
    return { ...ctx, save };
  }

  // Try macros: what the text turns into (variables aren't changed by trying).
  app.post('/macros/test', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ text: z.string().max(20_000), chat_id: z.string().optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    let chat: any = null;
    let char: string | undefined;
    if (body.data.chat_id) {
      chat = await deps.chatFor(req, reply, body.data.chat_id);
      if (!chat) return reply;
      const c = chat.character_id ? (await db.query<any>('SELECT name FROM characters WHERE id = $1', [chat.character_id]))[0] : null;
      char = c?.name;
    }
    const ctx = await macroContext(chat, req.user!, { char, unlocked: isUnlocked(req), path: chat ? await pathTo(db, chat.active_leaf) : [] });
    const text = runMacros(body.data.text, ctx);
    return { text, chat: Object.fromEntries(ctx.vars), mine: Object.fromEntries(ctx.globals), rolled: ctx.rolled };
  });

  return { macroContext };
}
