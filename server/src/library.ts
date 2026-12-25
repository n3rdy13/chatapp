import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { readCardJson } from './cards.js';
import { LORE_LIMITS, LORE_LOGICS, LORE_POSITIONS, LORE_ROLES, MAX_LORE_CHARS, normalizeLorebook, type ImportedLorebook, type LoreEntry } from './lore.js';

// The library beyond characters: lorebooks, rulebooks and scenarios.
// Like characters, anything marked adult is invisible while the adult profile is locked.
//
// Everything in the library is private to the person who made it, unless they share it.
// The other person can then see it and use it (start chats with it, link it), but not change
// or delete it; they can make their own copy. Sharing a scenario also shares its characters,
// lorebooks and rulebook, and sharing a character shares its lorebooks, because a chat needs them.

export const isUnlocked = (req: FastifyRequest) => req.headers['x-adult-unlocked'] === '1';

export type LibraryTable = 'lorebooks' | 'rulebooks' | 'scenarios' | 'characters' | 'generators';
export const LIBRARY_TABLES: LibraryTable[] = ['characters', 'scenarios', 'lorebooks', 'rulebooks', 'generators'];

// May this person see this row right now?
export const canSee = (row: any, req: FastifyRequest) =>
  !!row && (!row.adult || isUnlocked(req)) && (row.created_by === req.user?.id || !!row.shared);

// SQL for "mine or shared with me" (the user id is parameter $n).
export const seeSql = (n: number, alias = '') => `(${alias}created_by = $${n} OR ${alias}shared)`;

// Adds whose it is: mine (you made it) and owner_name.
export async function withOwner<T extends { created_by: string }>(db: Db, rows: T[], req: FastifyRequest) {
  const names = new Map((await db.query<any>('SELECT id, name FROM users')).map((u: any) => [u.id, u.name]));
  return rows.map((r) => ({ ...r, mine: r.created_by === req.user?.id, owner_name: names.get(r.created_by) ?? null }));
}

const NOT_YOURS = "This was shared with you, so only the person who made it can change it. Make a copy to change it.";

// When something shared uses other things, they're shared too (only ones the same person made).
export async function shareLinked(db: Db, table: LibraryTable, rowId: string) {
  const row = (await db.query<any>(`SELECT * FROM ${table} WHERE id = $1`, [rowId]))[0];
  if (!row?.shared) return;
  const owner = row.created_by;
  if (table === 'scenarios') {
    await db.query(
      'UPDATE characters SET shared = true WHERE created_by = $2 AND id IN (SELECT character_id FROM scenario_characters WHERE scenario_id = $1)',
      [rowId, owner],
    );
    await db.query(
      'UPDATE lorebooks SET shared = true WHERE created_by = $2 AND id IN (SELECT lorebook_id FROM scenario_lorebooks WHERE scenario_id = $1)',
      [rowId, owner],
    );
    if (row.rulebook_id) await db.query('UPDATE rulebooks SET shared = true WHERE created_by = $2 AND id = $1', [row.rulebook_id, owner]);
    for (const c of await db.query<any>('SELECT character_id FROM scenario_characters WHERE scenario_id = $1', [rowId])) {
      await shareLinked(db, 'characters', c.character_id);
    }
  }
  if (table === 'characters') {
    await db.query(
      'UPDATE lorebooks SET shared = true WHERE created_by = $2 AND id IN (SELECT lorebook_id FROM character_lorebooks WHERE character_id = $1)',
      [rowId, owner],
    );
  }
}

const L = LORE_LIMITS;
const entryBody = z.object({
  title: z.string().max(L.title).default(''),
  keys: z.array(z.string().max(L.keyLength)).max(L.keys).default([]),
  content: z.string().max(L.content).default(''),
  always_on: z.boolean().default(false),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(-L.priority).max(L.priority).default(0),
  secondary_keys: z.array(z.string().max(L.keyLength)).max(L.keys).default([]),
  logic: z.enum(LORE_LOGICS as [string, ...string[]]).default('and_any'),
  position: z.enum(LORE_POSITIONS as [string, ...string[]]).default('after'),
  depth: z.number().int().min(0).max(L.depth).default(4),
  role: z.enum(LORE_ROLES as [string, ...string[]]).default('system'),
  probability: z.number().int().min(0).max(100).default(100),
  case_sensitive: z.boolean().default(false),
  whole_words: z.boolean().default(true),
});
type EntryBody = z.infer<typeof entryBody>;

// The columns an entry is saved with, in order (placeholders start at 3, after id and book).
const ENTRY_COLUMNS = 'title, keys, content, always_on, enabled, priority, secondary_keys, logic, position, depth, role, probability, case_sensitive, whole_words';
const entryValues = (e: EntryBody) => [
  e.title,
  JSON.stringify(cleanKeys(e.keys)),
  e.content,
  e.always_on,
  e.enabled,
  e.priority,
  JSON.stringify(cleanKeys(e.secondary_keys)),
  e.logic,
  e.position,
  e.depth,
  e.role,
  e.probability,
  e.case_sensitive,
  e.whole_words,
];
const ENTRY_PLACES = Array.from({ length: 14 }, (_, i) => '$' + (i + 3)).join(',');

const lorebookBody = z.object({
  name: z.string().min(1).max(L.name),
  description: z.string().max(L.description).default(''),
  scan_depth: z.number().int().min(1).max(L.scanDepth).default(4),
  budget: z.number().int().min(L.minBudget).max(MAX_LORE_CHARS).default(4000),
  adult: z.boolean().default(false),
});

// Says what's wrong with a lorebook or entry, e.g. "entry 12, trigger words: too many (most 50)".
function loreBodyError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'invalid body';
  const names: Record<string, string> = {
    name: 'name',
    description: 'description',
    scan_depth: 'messages to scan',
    budget: 'size budget',
    title: 'title',
    keys: 'trigger words',
    content: 'text',
    priority: 'priority',
    entries: 'entries',
    secondary_keys: 'second words',
    depth: 'depth',
    probability: 'chance',
  };
  const path = issue.path;
  const parts: string[] = [];
  if (path[0] === 'entries' && typeof path[1] === 'number') parts.push(`entry ${path[1] + 1}`);
  const field = [...path].reverse().find((p) => typeof p === 'string' && p !== 'entries') as string | undefined;
  if (field) parts.push(names[field] ?? field);
  else if (path[0] === 'entries' && path.length === 1) parts.push('entries');
  const anyIssue = issue as any;
  const kind = anyIssue.origin ?? anyIssue.type; // zod 4 calls it origin
  const limit = anyIssue.maximum ?? anyIssue.minimum;
  const why =
    issue.code === 'too_big'
      ? `too ${kind === 'number' ? 'high' : kind === 'array' ? 'many' : 'long'} (most ${limit})`
      : issue.code === 'too_small'
        ? kind === 'string' && limit === 1
          ? 'missing'
          : `too ${kind === 'number' ? 'low' : 'small'} (least ${limit})`
        : issue.message;
  return parts.length ? `${parts.join(', ')}: ${why}` : why;
}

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

const jsonList = (text: string) => {
  try {
    const k = JSON.parse(text ?? '[]');
    return Array.isArray(k) ? k : [];
  } catch {
    return [];
  }
};

export const entryFromRow = (r: any): LoreEntry => ({ ...r, keys: jsonList(r.keys), secondary_keys: jsonList(r.secondary_keys) });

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
  // A group chat or story with an adult character in its cast is adult too.
  await db.query(
    `UPDATE chats SET adult = true WHERE adult = false AND mode IN ('group', 'story')
       AND id IN (SELECT cc.chat_id FROM chat_characters cc JOIN characters c ON c.id = cc.character_id WHERE c.adult)`,
  );
}

export function registerLibrary(app: FastifyInstance, db: Db, auth: preHandlerHookHandler) {
  const id = (req: FastifyRequest) => (req.params as any).id as string;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

  // A row that exists and may be seen right now, or null.
  async function visible(table: LibraryTable, rowId: string, req: FastifyRequest) {
    const row = (await db.query<any>(`SELECT * FROM ${table} WHERE id = $1`, [rowId]))[0];
    return canSee(row, req) ? row : null;
  }

  // A row this person made (so may change), or null after sending the reason.
  async function owned(table: LibraryTable, rowId: string, req: FastifyRequest, reply: FastifyReply) {
    const row = await visible(table, rowId, req);
    if (!row) {
      notFound(reply);
      return null;
    }
    if (row.created_by !== req.user!.id) {
      reply.code(403).send({ error: NOT_YOURS });
      return null;
    }
    return row;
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
      `SELECT l.*, (SELECT count(*)::int FROM lore_entries e WHERE e.lorebook_id = l.id) AS entry_count,
         EXISTS (SELECT 1 FROM lorebook_global g WHERE g.lorebook_id = l.id AND g.user_id = $2) AS global
       FROM lorebooks l WHERE ($1::boolean OR l.adult = false) AND ${seeSql(2, 'l.')} ORDER BY l.name`,
      [isUnlocked(req), req.user!.id],
    ).then((rows) => withOwner(db, rows as any[], req)),
  );

  async function insertEntries(bookId: string, entries: Partial<EntryBody>[]) {
    for (const raw of entries) {
      const e = entryBody.parse({ ...raw, keys: raw.keys ?? [] });
      await db.query(`INSERT INTO lore_entries (id, lorebook_id, ${ENTRY_COLUMNS}) VALUES ($1,$2,${ENTRY_PLACES})`, [newId(), bookId, ...entryValues(e)]);
    }
  }

  // Body may include entries, so an imported book is saved in one go.
  app.post('/lorebooks', { preHandler: auth }, async (req, reply) => {
    const body = lorebookBody.extend({ entries: z.array(entryBody).max(L.entries).default([]) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: loreBodyError(body.error) });
    const b = body.data;
    if (b.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    const bookId = newId();
    await db.query(
      'INSERT INTO lorebooks (id, created_by, name, description, scan_depth, budget, adult) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [bookId, req.user!.id, b.name, b.description, b.scan_depth, b.budget, b.adult],
    );
    await insertEntries(bookId, b.entries);
    return reply.code(201).send(await lorebookWithEntries(bookId, req));
  });

  async function lorebookWithEntries(bookId: string, req: FastifyRequest) {
    const book = (await db.query<any>('SELECT * FROM lorebooks WHERE id = $1', [bookId]))[0];
    const entries = await db.query<any>(
      'SELECT * FROM lore_entries WHERE lorebook_id = $1 ORDER BY always_on DESC, priority DESC, title',
      [bookId],
    );
    const global = (await db.query('SELECT 1 FROM lorebook_global WHERE lorebook_id = $1 AND user_id = $2', [bookId, req.user!.id])).length > 0;
    return { ...(await withOwner(db, [book], req))[0], global, entries: entries.map(entryFromRow) };
  }

  app.get('/lorebooks/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('lorebooks', id(req), req))) return notFound(reply);
    return lorebookWithEntries(id(req), req);
  });

  app.put('/lorebooks/:id', { preHandler: auth }, async (req, reply) => {
    const body = lorebookBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: loreBodyError(body.error) });
    const b = body.data;
    if (b.adult && !isUnlocked(req)) return notFound(reply);
    if (!(await owned('lorebooks', id(req), req, reply))) return reply;
    await db.query(
      `UPDATE lorebooks SET name=$2, description=$3, scan_depth=$4, budget=$5, adult=$6, updated_at=now() WHERE id=$1`,
      [id(req), b.name, b.description, b.scan_depth, b.budget, b.adult],
    );
    await spreadAdult(db);
    return lorebookWithEntries(id(req), req);
  });

  app.delete('/lorebooks/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await owned('lorebooks', id(req), req, reply))) return reply;
    await db.query('DELETE FROM lorebooks WHERE id = $1', [id(req)]);
    return reply.code(204).send();
  });

  app.post('/lorebooks/:id/entries', { preHandler: auth }, async (req, reply) => {
    const body = entryBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: loreBodyError(body.error) });
    if (!(await owned('lorebooks', id(req), req, reply))) return reply;
    const e = body.data;
    const rows = await db.query(`INSERT INTO lore_entries (id, lorebook_id, ${ENTRY_COLUMNS}) VALUES ($1,$2,${ENTRY_PLACES}) RETURNING *`, [
      newId(),
      id(req),
      ...entryValues(e),
    ]);
    await db.query('UPDATE lorebooks SET updated_at = now() WHERE id = $1', [id(req)]);
    return reply.code(201).send(entryFromRow(rows[0]));
  });

  // An entry in a lorebook this person made (so may change), or null after sending the reason.
  async function entryOwned(entryId: string, req: FastifyRequest, reply: FastifyReply) {
    const e = (await db.query<any>('SELECT lorebook_id FROM lore_entries WHERE id = $1', [entryId]))[0];
    if (!e) {
      notFound(reply);
      return null;
    }
    return (await owned('lorebooks', e.lorebook_id, req, reply)) ? e : null;
  }

  app.put('/lore-entries/:id', { preHandler: auth }, async (req, reply) => {
    const body = entryBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: loreBodyError(body.error) });
    if (!(await entryOwned(id(req), req, reply))) return reply;
    const e = body.data;
    const sets = ENTRY_COLUMNS.split(', ').map((c, i) => c + '=$' + (i + 2)).join(', ');
    const rows = await db.query(`UPDATE lore_entries SET ${sets} WHERE id=$1 RETURNING *`, [id(req), ...entryValues(e)]);
    return entryFromRow(rows[0]);
  });

  app.delete('/lore-entries/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await entryOwned(id(req), req, reply))) return reply;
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
      const fallback = body.data.fileName?.replace(/\.(json|png|lorebook)$/i, '') || 'Imported lorebook';
      return normalizeLorebook(raw, fallback);
    } catch (e: any) {
      return reply.code(422).send({ error: `could not read lorebook: ${e.message}` });
    }
  });

  // ================= rulebooks =================
  app.get('/rulebooks', { preHandler: auth }, async (req) =>
    db
      .query(`SELECT * FROM rulebooks WHERE ($1::boolean OR adult = false) AND ${seeSql(2)} ORDER BY name`, [isUnlocked(req), req.user!.id])
      .then((rows) => withOwner(db, rows as any[], req)),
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
    return reply.code(201).send((await withOwner(db, rows as any[], req))[0]);
  });

  app.get('/rulebooks/:id', { preHandler: auth }, async (req, reply) => {
    const row = await visible('rulebooks', id(req), req);
    return row ? (await withOwner(db, [row], req))[0] : notFound(reply);
  });

  app.put('/rulebooks/:id', { preHandler: auth }, async (req, reply) => {
    const body = rulebookBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const r = body.data;
    if (r.adult && !isUnlocked(req)) return notFound(reply);
    if (!(await owned('rulebooks', id(req), req, reply))) return reply;
    const rows = await db.query(
      `UPDATE rulebooks SET name=$2, rules=$3, player_dice=$4, ai_dice=$5, adult=$6, updated_at=now() WHERE id=$1 RETURNING *`,
      [id(req), r.name, r.rules, r.player_dice, r.ai_dice, r.adult],
    );
    await spreadAdult(db);
    return (await withOwner(db, rows as any[], req))[0];
  });

  app.delete('/rulebooks/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await owned('rulebooks', id(req), req, reply))) return reply;
    await db.query('DELETE FROM rulebooks WHERE id = $1', [id(req)]);
    return reply.code(204).send();
  });

  // ================= scenarios =================
  async function scenarioView(scenarioId: string, req?: FastifyRequest) {
    const found = (await db.query<any>('SELECT * FROM scenarios WHERE id = $1', [scenarioId]))[0];
    if (!found) return null;
    const s = req ? (await withOwner(db, [found], req))[0] : found;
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
      `SELECT id FROM scenarios WHERE ($1::boolean OR adult = false) AND ${seeSql(2)} ORDER BY name`,
      [isUnlocked(req), req.user!.id],
    );
    const out = [];
    for (const r of rows) out.push(await scenarioView(r.id, req));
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
    return reply.code(201).send(await scenarioView(scenarioId, req));
  });

  app.get('/scenarios/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await visible('scenarios', id(req), req))) return notFound(reply);
    return scenarioView(id(req), req);
  });

  app.put('/scenarios/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await owned('scenarios', id(req), req, reply))) return reply;
    const s = await prepareScenario(req, reply);
    if (!s) return;
    await db.query(
      `UPDATE scenarios SET name=$2, premise=$3, opening=$4, rulebook_id=$5, adult=$6, updated_at=now() WHERE id=$1`,
      [id(req), s.name, s.premise, s.opening, s.rulebook_id, s.adult],
    );
    await saveLinks(id(req), s.character_ids, s.lorebook_ids);
    // Chats from this scenario follow its adult setting.
    await db.query('UPDATE chats SET adult = $2 WHERE scenario_id = $1', [id(req), s.adult]);
    await shareLinked(db, 'scenarios', id(req));
    return scenarioView(id(req), req);
  });

  app.delete('/scenarios/:id', { preHandler: auth }, async (req, reply) => {
    if (!(await owned('scenarios', id(req), req, reply))) return reply;
    const inUse = await db.query('SELECT 1 FROM chats WHERE scenario_id = $1 LIMIT 1', [id(req)]);
    if (inUse.length) return reply.code(409).send({ error: 'scenario has chats' });
    await db.query('DELETE FROM scenarios WHERE id = $1', [id(req)]);
    return reply.code(204).send();
  });

  // ================= sharing and copies =================
  const tableOf = (req: FastifyRequest) => {
    const t = (req.params as any).kind;
    return LIBRARY_TABLES.includes(t) ? (t as LibraryTable) : null;
  };

  // Share something you made with the other person, or stop sharing it.
  app.put('/:kind/:id/sharing', { preHandler: auth }, async (req, reply) => {
    const table = tableOf(req);
    const body = z.object({ shared: z.boolean() }).safeParse(req.body);
    if (!table || !body.success) return reply.code(400).send({ error: 'invalid body' });
    if (!(await owned(table, id(req), req, reply))) return reply;
    await db.query(`UPDATE ${table} SET shared = $2 WHERE id = $1`, [id(req), body.data.shared]);
    await shareLinked(db, table, id(req));
    return { shared: body.data.shared };
  });

  // Your own copy of something shared with you (or of your own), private to you.
  // Characters are copied in app.ts (their portrait comes along).
  app.post('/:kind/:id/copy', { preHandler: auth }, async (req, reply) => {
    const table = tableOf(req);
    if (!table || table === 'characters') return reply.code(400).send({ error: 'invalid body' });
    const row = await visible(table, id(req), req);
    if (!row) return notFound(reply);
    const newRowId = newId();
    const me = req.user!.id;
    const name = `${row.name} (copy)`.slice(0, 200);
    if (table === 'lorebooks') {
      await db.query(
        'INSERT INTO lorebooks (id, created_by, name, description, scan_depth, budget, adult) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [newRowId, me, name, row.description, row.scan_depth, row.budget, row.adult],
      );
      const entries = (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = $1', [row.id])).map(entryFromRow);
      await insertEntries(newRowId, entries as any);
      return reply.code(201).send(await lorebookWithEntries(newRowId, req));
    }
    if (table === 'generators') {
      const rows = await db.query(
        'INSERT INTO generators (id, created_by, name, description, items, adult) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
        [newRowId, me, name, row.description, row.items, row.adult],
      );
      return reply.code(201).send((await withOwner(db, rows.map((r: any) => ({ ...r, items: jsonList(r.items) })), req))[0]);
    }
    if (table === 'rulebooks') {
      const rows = await db.query(
        `INSERT INTO rulebooks (id, created_by, name, rules, player_dice, ai_dice, adult) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [newRowId, me, name, row.rules, row.player_dice, row.ai_dice, row.adult],
      );
      return reply.code(201).send((await withOwner(db, rows as any[], req))[0]);
    }
    const view = (await scenarioView(row.id))!;
    await db.query(
      `INSERT INTO scenarios (id, created_by, name, premise, opening, rulebook_id, adult) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [newRowId, me, name, row.premise, row.opening, row.rulebook_id, row.adult],
    );
    await saveLinks(newRowId, view.character_ids, view.lorebook_ids);
    return reply.code(201).send(await scenarioView(newRowId, req));
  });

  // Saves a lorebook read from a file or card (already fitted to the limits) for this person.
  async function saveImported(req: FastifyRequest, book: ImportedLorebook, adult: boolean): Promise<string> {
    const bookId = newId();
    await db.query(
      'INSERT INTO lorebooks (id, created_by, name, description, scan_depth, budget, adult) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [bookId, req.user!.id, book.name.slice(0, L.name) || 'Imported lorebook', book.description, book.scan_depth ?? 4, book.budget ?? 4000, adult],
    );
    await insertEntries(bookId, book.entries);
    return bookId;
  }

  return { scenarioView, visible, owned, allVisible, saveImported };
}
