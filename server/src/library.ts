import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { readCardJson } from './cards.js';
import { normalizeLorebook, type LoreEntry } from './lore.js';

// The shared library beyond characters: lorebooks, rulebooks and scenarios.
// Like characters, anything marked adult is invisible while the adult profile is locked.

export const isUnlocked = (req: FastifyRequest) => req.headers['x-adult-unlocked'] === '1';

const entryBody = z.object({
  title: z.string().max(200).default(''),
  keys: z.array(z.string().max(100)).max(50).default([]),
  content: z.string().max(20_000).default(''),
  always_on: z.boolean().default(false),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(-1000).max(1000).default(0),
});

const lorebookBody = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(5000).default(''),
  scan_depth: z.number().int().min(1).max(50).default(4),
  budget: z.number().int().min(200).max(12_000).default(4000),
  adult: z.boolean().default(false),
});

const rulebookBody = z.object({
  name: z.string().min(1).max(200),
  rules: z.string().max(30_000).default(''),
  player_dice: z.boolean().default(true),
  ai_dice: z.boolean().default(false),
  adult: z.boolean().default(false),
});

const scenarioBody = z.object({
  name: z.string().min(1).max(200),
  premise: z.string().max(20_000).default(''),
  opening: z.string().max(20_000).default(''),
  rulebook_id: z.string().nullable().default(null),
  adult: z.boolean().default(false),
  character_ids: z.array(z.string()).max(20).default([]),
  lorebook_ids: z.array(z.string()).max(20).default([]),
});

export const entryFromRow = (r: any): LoreEntry => ({
  ...r,
  keys: (() => {
    try {
      const k = JSON.parse(r.keys);
      return Array.isArray(k) ? k : [];
    } catch {
      return [];
    }
  })(),
});

const cleanKeys = (keys: string[]) => [...new Set(keys.map((k) => k.trim()).filter(Boolean))];

// If something a scenario uses becomes adult, the scenario (and its chats) become adult too,
// so nothing adult can show while locked.
export async function spreadAdult(db: Db) {
  await db.query(
    `UPDATE scenarios SET adult = true WHERE adult = false AND (
       id IN (SELECT sc.scenario_id FROM scenario_characters sc JOIN characters c ON c.id = sc.character_id WHERE c.adult)
       OR id IN (SELECT sl.scenario_id FROM scenario_lorebooks sl JOIN lorebooks l ON l.id = sl.lorebook_id WHERE l.adult)
       OR rulebook_id IN (SELECT id FROM rulebooks WHERE adult))`,
  );
  await db.query('UPDATE chats SET adult = true WHERE adult = false AND scenario_id IN (SELECT id FROM scenarios WHERE adult)');
}

export function registerLibrary(app: FastifyInstance, db: Db, auth: preHandlerHookHandler) {
  const id = (req: FastifyRequest) => (req.params as any).id as string;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

  // A row that exists and may be seen right now, or null.
  async function visible(table: 'lorebooks' | 'rulebooks' | 'scenarios' | 'characters', rowId: string, req: FastifyRequest) {
    const row = (await db.query<any>(`SELECT * FROM ${table} WHERE id = $1`, [rowId]))[0];
    return row && (!row.adult || isUnlocked(req)) ? row : null;
  }

  // Checks that every id exists and is visible. Returns the rows, or the first bad id.
  async function allVisible(table: 'lorebooks' | 'characters', ids: string[], req: FastifyRequest) {
    const rows: any[] = [];
    for (const rid of ids) {
      const row = await visible(table, rid, req);
      if (!row) return { bad: rid };
      rows.push(row);
    }
    return { rows };
  }

  // ================= lorebooks =================
  app.get('/lorebooks', { preHandler: auth }, async (req) =>
    db.query(
      `SELECT l.*, (SELECT count(*)::int FROM lore_entries e WHERE e.lorebook_id = l.id) AS entry_count
       FROM lorebooks l WHERE ($1::boolean OR l.adult = false) ORDER BY l.name`,
      [isUnlocked(req)],
    ),
  );

  async function insertEntries(bookId: string, entries: z.infer<typeof entryBody>[]) {
    for (const e of entries) {
      await db.query(
        `INSERT INTO lore_entries (id, lorebook_id, title, keys, content, always_on, enabled, priority)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [newId(), bookId, e.title, JSON.stringify(cleanKeys(e.keys)), e.content, e.always_on, e.enabled, e.priority],
      );
    }
  }

  // Body may include entries, so an imported book is saved in one go.
  app.post('/lorebooks', { preHandler: auth }, async (req, reply) => {
    const body = lorebookBody.extend({ entries: z.array(entryBody).max(2000).default([]) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const b = body.data;
    if (b.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    const bookId = newId();
    await db.query(
      'INSERT INTO lorebooks (id, created_by, name, description, scan_depth, budget, adult) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [bookId, req.user!.id, b.name, b.description, b.scan_depth, b.budget, b.adult],
    );
    await insertEntries(bookId, b.entries);
    return reply.code(201).send(await lorebookWithEntries(bookId));
  });

  async function lorebookWithEntries(bookId: string) {
    const book = (await db.query<any>('SELECT * FROM lorebooks WHERE id = $1', [bookId]))[0];
    const entries = await db.query<any>(
      'SELECT * FROM lore_entries WHERE lorebook_id = $1 ORDER BY always_on DESC, priority DESC, title',
      [bookId],
    );
    return { ...book, entries: entries.map(entryFromRow) };
  }

  app.get('/lorebooks/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('lorebooks', id(req), req))) return notFound(reply);
    return lorebookWithEntries(id(req));
  });

  app.put('/lorebooks/:id', { preHandler: auth }, async (req, reply) => {
    const body = lorebookBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const b = body.data;
    if (!(await visible('lorebooks', id(req), req)) || (b.adult && !isUnlocked(req))) return notFound(reply);
    await db.query(
      `UPDATE lorebooks SET name=$2, description=$3, scan_depth=$4, budget=$5, adult=$6, updated_at=now() WHERE id=$1`,
      [id(req), b.name, b.description, b.scan_depth, b.budget, b.adult],
    );
    await spreadAdult(db);
    return lorebookWithEntries(id(req));
  });

  app.delete('/lorebooks/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('lorebooks', id(req), req))) return notFound(reply);
    await db.query('DELETE FROM lorebooks WHERE id = $1', [id(req)]);
    return reply.code(204).send();
  });

  app.post('/lorebooks/:id/entries', { preHandler: auth }, async (req, reply) => {
    const body = entryBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (!(await visible('lorebooks', id(req), req))) return notFound(reply);
    const e = body.data;
    const rows = await db.query(
      `INSERT INTO lore_entries (id, lorebook_id, title, keys, content, always_on, enabled, priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [newId(), id(req), e.title, JSON.stringify(cleanKeys(e.keys)), e.content, e.always_on, e.enabled, e.priority],
    );
    await db.query('UPDATE lorebooks SET updated_at = now() WHERE id = $1', [id(req)]);
    return reply.code(201).send(entryFromRow(rows[0]));
  });

  async function entryVisible(entryId: string, req: FastifyRequest) {
    const e = (await db.query<any>('SELECT lorebook_id FROM lore_entries WHERE id = $1', [entryId]))[0];
    return e && (await visible('lorebooks', e.lorebook_id, req)) ? e : null;
  }

  app.put('/lore-entries/:id', { preHandler: auth }, async (req, reply) => {
    const body = entryBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    if (!(await entryVisible(id(req), req))) return notFound(reply);
    const e = body.data;
    const rows = await db.query(
      `UPDATE lore_entries SET title=$2, keys=$3, content=$4, always_on=$5, enabled=$6, priority=$7 WHERE id=$1 RETURNING *`,
      [id(req), e.title, JSON.stringify(cleanKeys(e.keys)), e.content, e.always_on, e.enabled, e.priority],
    );
    return entryFromRow(rows[0]);
  });

  app.delete('/lore-entries/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await entryVisible(id(req), req))) return notFound(reply);
    await db.query('DELETE FROM lore_entries WHERE id = $1', [id(req)]);
    return reply.code(204).send();
  });

  // Reads a SillyTavern lorebook (World Info) file, or a character card with a built-in
  // lorebook. Returns it for review; nothing is saved until POST /lorebooks.
  app.post('/lorebooks/import', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1), fileName: z.string().optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    try {
      const raw = readCardJson(Buffer.from(body.data.fileBase64, 'base64'));
      const fallback = body.data.fileName?.replace(/\.(json|png)$/i, '') || 'Imported lorebook';
      return normalizeLorebook(raw, fallback);
    } catch (e: any) {
      return reply.code(422).send({ error: `could not read lorebook: ${e.message}` });
    }
  });

  // ================= rulebooks =================
  app.get('/rulebooks', { preHandler: auth }, async (req) =>
    db.query('SELECT * FROM rulebooks WHERE ($1::boolean OR adult = false) ORDER BY name', [isUnlocked(req)]),
  );

  app.post('/rulebooks', { preHandler: auth }, async (req, reply) => {
    const body = rulebookBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const r = body.data;
    if (r.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    const rows = await db.query(
      `INSERT INTO rulebooks (id, created_by, name, rules, player_dice, ai_dice, adult)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [newId(), req.user!.id, r.name, r.rules, r.player_dice, r.ai_dice, r.adult],
    );
    return reply.code(201).send(rows[0]);
  });

  app.get('/rulebooks/:id', { preHandler: auth }, async (req, reply) => {
    const row = await visible('rulebooks', id(req), req);
    return row ?? notFound(reply);
  });

  app.put('/rulebooks/:id', { preHandler: auth }, async (req, reply) => {
    const body = rulebookBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const r = body.data;
    if (!(await visible('rulebooks', id(req), req)) || (r.adult && !isUnlocked(req))) return notFound(reply);
    const rows = await db.query(
      `UPDATE rulebooks SET name=$2, rules=$3, player_dice=$4, ai_dice=$5, adult=$6, updated_at=now() WHERE id=$1 RETURNING *`,
      [id(req), r.name, r.rules, r.player_dice, r.ai_dice, r.adult],
    );
    await spreadAdult(db);
    return rows[0];
  });

  app.delete('/rulebooks/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('rulebooks', id(req), req))) return notFound(reply);
    await db.query('DELETE FROM rulebooks WHERE id = $1', [id(req)]);
    return reply.code(204).send();
  });

  // ================= scenarios =================
  async function scenarioView(scenarioId: string) {
    const s = (await db.query<any>('SELECT * FROM scenarios WHERE id = $1', [scenarioId]))[0];
    if (!s) return null;
    const cast = await db.query<any>(
      `SELECT c.id, c.name, c.adult FROM scenario_characters sc JOIN characters c ON c.id = sc.character_id
       WHERE sc.scenario_id = $1 ORDER BY sc.position`,
      [scenarioId],
    );
    const books = await db.query<any>(
      `SELECT l.id, l.name FROM scenario_lorebooks sl JOIN lorebooks l ON l.id = sl.lorebook_id
       WHERE sl.scenario_id = $1 ORDER BY l.name`,
      [scenarioId],
    );
    const rulebook = s.rulebook_id
      ? (await db.query<any>('SELECT id, name FROM rulebooks WHERE id = $1', [s.rulebook_id]))[0] ?? null
      : null;
    return {
      ...s,
      character_ids: cast.map((c) => c.id),
      characters: cast.map((c) => ({ id: c.id, name: c.name })),
      lorebook_ids: books.map((b) => b.id),
      lorebooks: books,
      rulebook,
    };
  }

  app.get('/scenarios', { preHandler: auth }, async (req) => {
    const rows = await db.query<any>(
      'SELECT id FROM scenarios WHERE ($1::boolean OR adult = false) ORDER BY name',
      [isUnlocked(req)],
    );
    const out = [];
    for (const r of rows) out.push(await scenarioView(r.id));
    return out;
  });

  // Checks the cast, lorebooks and rulebook. Anything adult makes the whole scenario adult.
  async function prepareScenario(req: FastifyRequest, reply: FastifyReply) {
    const body = scenarioBody.safeParse(req.body);
    if (!body.success) {
      reply.code(400).send({ error: 'invalid body' });
      return null;
    }
    const s = body.data;
    const chars = await allVisible('characters', [...new Set(s.character_ids)], req);
    const books = await allVisible('lorebooks', [...new Set(s.lorebook_ids)], req);
    const rulebook = s.rulebook_id ? await visible('rulebooks', s.rulebook_id, req) : null;
    if ('bad' in chars || 'bad' in books || (s.rulebook_id && !rulebook)) {
      reply.code(400).send({ error: 'a chosen character, lorebook or rulebook was not found' });
      return null;
    }
    const adult = s.adult || chars.rows.some((c) => c.adult) || books.rows.some((b) => b.adult) || !!rulebook?.adult;
    if (adult && !isUnlocked(req)) {
      reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
      return null;
    }
    return { ...s, adult, character_ids: chars.rows.map((c) => c.id), lorebook_ids: books.rows.map((b) => b.id) };
  }

  async function saveLinks(scenarioId: string, characterIds: string[], lorebookIds: string[]) {
    await db.query('DELETE FROM scenario_characters WHERE scenario_id = $1', [scenarioId]);
    await db.query('DELETE FROM scenario_lorebooks WHERE scenario_id = $1', [scenarioId]);
    for (const [i, cid] of characterIds.entries()) {
      await db.query('INSERT INTO scenario_characters (scenario_id, character_id, position) VALUES ($1,$2,$3)', [scenarioId, cid, i]);
    }
    for (const lid of lorebookIds) {
      await db.query('INSERT INTO scenario_lorebooks (scenario_id, lorebook_id) VALUES ($1,$2)', [scenarioId, lid]);
    }
  }

  app.post('/scenarios', { preHandler: auth }, async (req, reply) => {
    const s = await prepareScenario(req, reply);
    if (!s) return;
    const scenarioId = newId();
    await db.query(
      `INSERT INTO scenarios (id, created_by, name, premise, opening, rulebook_id, adult) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [scenarioId, req.user!.id, s.name, s.premise, s.opening, s.rulebook_id, s.adult],
    );
    await saveLinks(scenarioId, s.character_ids, s.lorebook_ids);
    return reply.code(201).send(await scenarioView(scenarioId));
  });

  app.get('/scenarios/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('scenarios', id(req), req))) return notFound(reply);
    return scenarioView(id(req));
  });

  app.put('/scenarios/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('scenarios', id(req), req))) return notFound(reply);
    const s = await prepareScenario(req, reply);
    if (!s) return;
    await db.query(
      `UPDATE scenarios SET name=$2, premise=$3, opening=$4, rulebook_id=$5, adult=$6, updated_at=now() WHERE id=$1`,
      [id(req), s.name, s.premise, s.opening, s.rulebook_id, s.adult],
    );
    await saveLinks(id(req), s.character_ids, s.lorebook_ids);
    // Chats from this scenario follow its adult setting.
    await db.query('UPDATE chats SET adult = $2 WHERE scenario_id = $1', [id(req), s.adult]);
    return scenarioView(id(req));
  });

  app.delete('/scenarios/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('scenarios', id(req), req))) return notFound(reply);
    const inUse = await db.query('SELECT 1 FROM chats WHERE scenario_id = $1 LIMIT 1', [id(req)]);
    if (inUse.length) return reply.code(409).send({ error: 'scenario has chats' });
    await db.query('DELETE FROM scenarios WHERE id = $1', [id(req)]);
    return reply.code(204).send();
  });

  return { scenarioView, visible, allVisible };
}
