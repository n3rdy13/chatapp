import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { canSee, entryFromRow, isUnlocked, seeSql, spreadAdult } from './library.js';
import { cleanTags, isAdultTag, parseCard, type ParsedCard } from './cards.js';
import { isPng } from './png.js';
import { cardPng, cardV2, cardV3, safeFileName, type ExportBook, type ExportCharacter } from './cardExport.js';
import { toWorldInfo } from './lore.js';
import { writeZip } from './zip.js';

// The character library around the editor: tags (with a tag manager), folders, favourites,
// search across characters and chats, version history, importing many cards at once with a
// look before anything is saved, exporting cards, and finding duplicates.
//
// The same rules as the rest of the library: you change only what you made, shared things
// are read-only to the other person, and nothing adult shows while Adult mode is off.

const MAX_VERSIONS = 30;
// The most of an imported card's original kept for export (bigger ones are dropped).
const MAX_ORIGINAL = 2 * 1024 * 1024;

const parseList = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string');
  try {
    const a = JSON.parse(String(v ?? '[]'));
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

// The fields a version keeps (and a restore puts back).
const VERSION_FIELDS = [
  'name', 'description', 'personality', 'scenario', 'first_message', 'example_dialogue', 'appearance', 'system_prompt',
  'speech_style', 'background', 'rules', 'alternate_greetings', 'creator', 'creator_notes', 'voice_id', 'adult', 'folder',
] as const;

// Spots the same text written slightly differently: case, spaces and punctuation don't count.
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);
export const cardFingerprint = (c: { name: string; description: string; first_message: string }) =>
  hash(`${squash(c.name)}|${squash(c.description)}|${squash(c.first_message)}`);

// Tags spelled nearly the same: "Fantasy"/"fantasy ", "elf"/"elves", "sci-fi"/"scifi".
function tagKey(name: string) {
  const s = squash(name);
  return s.length > 3 ? s.replace(/(ves|ies|es|s)$/, (m) => (m === 'ies' ? 'y' : m === 'ves' ? 'f' : '')) : s;
}
function closeSpelling(a: string, b: string) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1) return false;
  // One letter added, removed or changed.
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(i + (a.length >= b.length ? 1 : 0)) === b.slice(i + (b.length >= a.length ? 1 : 0));
}

const tagMode = z.enum(['all', 'existing', 'none', 'custom']);

export function registerCharacterLibrary(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  deps: {
    visible: (table: 'characters' | 'lorebooks', id: string, req: FastifyRequest) => Promise<any>;
    owned: (table: 'characters', id: string, req: FastifyRequest, reply: FastifyReply) => Promise<any>;
    saveLorebook: (req: FastifyRequest, book: NonNullable<ParsedCard['lorebook']>, adult: boolean) => Promise<string>;
    pictureFile: (req: FastifyRequest, id: string) => Promise<{ row: any; data: Buffer } | null>;
    // Character rows as the app gets them everywhere (with lorebooks, whose they are...).
    present: (rows: any[], req: FastifyRequest) => Promise<any[]>;
  },
) {
  const pid = (req: FastifyRequest) => (req.params as any).id as string;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

  // ---------- tags ----------

  // A character's tags are its maker's. Creates any that don't exist yet.
  async function setTags(characterId: string, ownerId: string, names: string[]) {
    const wanted = cleanTags(names);
    await db.query('DELETE FROM character_tags WHERE character_id = $1', [characterId]);
    for (const name of wanted) {
      const tagId = await tagIdFor(ownerId, name);
      await db.query('INSERT INTO character_tags (character_id, tag_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [characterId, tagId]);
    }
  }

  async function tagIdFor(ownerId: string, name: string): Promise<string> {
    const found = await db.query<any>('SELECT id FROM tags WHERE created_by = $1 AND lower(name) = lower($2)', [ownerId, name]);
    if (found[0]) return found[0].id;
    const id = newId();
    await db.query('INSERT INTO tags (id, created_by, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, ownerId, name]);
    return (await db.query<any>('SELECT id FROM tags WHERE created_by = $1 AND lower(name) = lower($2)', [ownerId, name]))[0].id;
  }

  // Adds tags, favourite and the greetings as a list to character rows. The kept original card
  // isn't sent (it can be big); has_original says whether there is one.
  async function decorate<T extends { id: string }>(rows: T[], req: FastifyRequest) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const tags = await db.query<{ character_id: string; name: string; color: string | null }>(
      `SELECT ct.character_id, t.name, t.color FROM character_tags ct JOIN tags t ON t.id = ct.tag_id
       WHERE ct.character_id = ANY($1) ORDER BY lower(t.name)`,
      [ids],
    );
    const favs = new Set(
      (await db.query<any>('SELECT character_id FROM character_favorites WHERE user_id = $1 AND character_id = ANY($2)', [req.user!.id, ids])).map(
        (r) => r.character_id,
      ),
    );
    return rows.map((r: any) => {
      const { card_original, ...rest } = r;
      return {
        ...rest,
        alternate_greetings: parseList(r.alternate_greetings),
        tags: tags.filter((t) => t.character_id === r.id).map((t) => t.name),
        tag_colors: Object.fromEntries(tags.filter((t) => t.character_id === r.id && t.color).map((t) => [t.name, t.color])),
        favorite: favs.has(r.id),
        has_original: !!card_original,
      };
    });
  }

  // May this person see (and change) this tag right now? Only their own; a tag used only on
  // adult characters stays hidden while Adult mode is off.
  async function myTag(req: FastifyRequest, tagId: string) {
    const tag = (await db.query<any>('SELECT * FROM tags WHERE id = $1 AND created_by = $2', [tagId, req.user!.id]))[0];
    if (!tag) return null;
    if (isUnlocked(req)) return tag;
    const uses = (
      await db.query<any>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE NOT c.adult)::int AS normal
         FROM character_tags ct JOIN characters c ON c.id = ct.character_id WHERE ct.tag_id = $1`,
        [tagId],
      )
    )[0];
    return uses.total === 0 || uses.normal > 0 ? tag : null;
  }

  async function listTags(req: FastifyRequest) {
    const rows = await db.query<any>(
      `SELECT t.id, t.name, t.color,
         count(c.id) FILTER (WHERE $2::boolean OR NOT c.adult)::int AS count,
         count(c.id)::int AS total
       FROM tags t
       LEFT JOIN character_tags ct ON ct.tag_id = t.id
       LEFT JOIN characters c ON c.id = ct.character_id
       WHERE t.created_by = $1
       GROUP BY t.id ORDER BY lower(t.name)`,
      [req.user!.id, isUnlocked(req)],
    );
    return rows.filter((t) => t.total === 0 || t.count > 0).map(({ total: _t, ...t }) => t);
  }

  // Renames a tag; if another of yours already has that name, the two become one.
  async function renameTag(ownerId: string, tagId: string, name: string) {
    const clean = cleanTags([name])[0];
    if (!clean) {
      await db.query('DELETE FROM tags WHERE id = $1', [tagId]);
      return;
    }
    const other = (await db.query<any>('SELECT id FROM tags WHERE created_by = $1 AND lower(name) = lower($2) AND id <> $3', [ownerId, clean, tagId]))[0];
    if (other) {
      await mergeTags([tagId], other.id);
      await db.query('UPDATE tags SET name = $2 WHERE id = $1', [other.id, clean]);
    } else {
      await db.query('UPDATE tags SET name = $2 WHERE id = $1', [tagId, clean]);
    }
  }

  async function mergeTags(from: string[], into: string) {
    for (const f of from.filter((x) => x !== into)) {
      await db.query(
        `INSERT INTO character_tags (character_id, tag_id) SELECT character_id, $2 FROM character_tags WHERE tag_id = $1 ON CONFLICT DO NOTHING`,
        [f, into],
      );
      await db.query('DELETE FROM tags WHERE id = $1', [f]);
    }
  }

  app.get('/tags', { preHandler: auth }, async (req) => listTags(req));

  app.put('/tags/:id', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({ name: z.string().max(60).optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const tag = await myTag(req, pid(req));
    if (!tag) return notFound(reply);
    if (body.data.color !== undefined) await db.query('UPDATE tags SET color = $2 WHERE id = $1', [tag.id, body.data.color]);
    if (body.data.name !== undefined) await renameTag(req.user!.id, tag.id, body.data.name);
    return listTags(req);
  });

  app.delete('/tags/:id', { preHandler: auth }, async (req, reply) => {
    const tag = await myTag(req, pid(req));
    if (!tag) return notFound(reply);
    await db.query('DELETE FROM tags WHERE id = $1', [tag.id]);
    return listTags(req);
  });

  app.post('/tags/merge', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ ids: z.array(z.string()).min(1).max(200), into: z.string() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    for (const t of [...body.data.ids, body.data.into]) if (!(await myTag(req, t))) return notFound(reply);
    await mergeTags(body.data.ids, body.data.into);
    return listTags(req);
  });

  // Same capitalisation for every tag: all lower case, Title Case, or First letter only.
  app.post('/tags/normalize', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ style: z.enum(['lower', 'title', 'first']) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const fix = (s: string) =>
      body.data.style === 'lower'
        ? s.toLowerCase()
        : body.data.style === 'title'
          ? s.toLowerCase().replace(/(^|[\s\-/])(\p{L})/gu, (_, a, b) => a + b.toUpperCase())
          : s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    for (const t of await listTags(req)) if (fix(t.name) !== t.name) await db.query('UPDATE tags SET name = $2 WHERE id = $1', [t.id, fix(t.name)]);
    return listTags(req);
  });

  // Groups of your tags that look like the same tag spelled differently.
  app.get('/tags/similar', { preHandler: auth }, async (req) => {
    const tags = await listTags(req);
    const groups: (typeof tags)[] = [];
    const used = new Set<string>();
    for (const t of tags) {
      if (used.has(t.id)) continue;
      const group = tags.filter((o) => !used.has(o.id) && (o.id === t.id || closeSpelling(tagKey(o.name), tagKey(t.name))));
      if (group.length > 1) {
        group.forEach((g) => used.add(g.id));
        groups.push(group.sort((a, b) => b.count - a.count));
      }
    }
    return groups;
  });

  // Find & replace across your tag names. With dry, only says what would change.
  app.post('/tags/replace', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ find: z.string().min(1).max(60), replace: z.string().max(60), dry: z.boolean().default(false) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const re = new RegExp(body.data.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    const changes = (await listTags(req))
      .filter((t) => re.test(t.name))
      .map((t) => ({ id: t.id, from: t.name, to: t.name.replace(re, body.data.replace).replace(/\s+/g, ' ').trim() }));
    if (!body.data.dry) for (const c of changes) await renameTag(req.user!.id, c.id, c.to);
    return { changes, tags: body.data.dry ? undefined : await listTags(req) };
  });

  // ---------- favourites and changing many at once ----------

  app.put('/characters/:id/favorite', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const c = await deps.visible('characters', pid(req), req);
    if (!c) return notFound(reply);
    if (body.data.on) {
      await db.query('INSERT INTO character_favorites (user_id, character_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user!.id, c.id]);
    } else {
      await db.query('DELETE FROM character_favorites WHERE user_id = $1 AND character_id = $2', [req.user!.id, c.id]);
    }
    return { favorite: body.data.on };
  });

  // Folder, tags and favourite for many characters. Folders and tags change only on your own
  // characters; the rest are counted as skipped.
  app.post('/characters/bulk', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        ids: z.array(z.string()).min(1).max(1000),
        folder: z.string().max(100).optional(),
        add_tags: z.array(z.string().max(60)).max(50).optional(),
        remove_tags: z.array(z.string().max(60)).max(50).optional(),
        favorite: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const b = body.data;
    let changed = 0;
    let skipped = 0;
    for (const id of [...new Set(b.ids)]) {
      const c = await deps.visible('characters', id, req);
      if (!c) {
        skipped++;
        continue;
      }
      if (b.favorite !== undefined) {
        if (b.favorite) await db.query('INSERT INTO character_favorites (user_id, character_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.user!.id, id]);
        else await db.query('DELETE FROM character_favorites WHERE user_id = $1 AND character_id = $2', [req.user!.id, id]);
      }
      const edits = b.folder !== undefined || b.add_tags?.length || b.remove_tags?.length;
      if (edits && c.created_by !== req.user!.id) {
        skipped++;
        continue;
      }
      if (b.folder !== undefined) await db.query('UPDATE characters SET folder = $2 WHERE id = $1', [id, b.folder.trim()]);
      if (b.add_tags?.length || b.remove_tags?.length) {
        const now = (await decorate([c], req))[0].tags;
        const drop = new Set((b.remove_tags ?? []).map((t) => t.trim().toLowerCase()));
        await setTags(id, c.created_by, [...now.filter((t: string) => !drop.has(t.toLowerCase())), ...(b.add_tags ?? [])]);
      }
      changed++;
    }
    return { changed, skipped };
  });

  // ---------- search ----------

  // Characters (name, description, tags...) and chat messages that contain the words.
  app.get('/search', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ q: z.string().trim().min(1).max(200) }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'type something to search for' });
    const like = `%${q.data.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const unlocked = isUnlocked(req);
    const me = req.user!.id;
    const characters = await db.query<any>(
      `SELECT c.id, c.name, c.description, c.portrait_id, c.adult FROM characters c
       WHERE ($1::boolean OR c.adult = false) AND ${seeSql(2, 'c.')} AND (
         c.name ILIKE $3 OR c.description ILIKE $3 OR c.personality ILIKE $3 OR c.scenario ILIKE $3
         OR c.first_message ILIKE $3 OR c.creator_notes ILIKE $3 OR c.background ILIKE $3 OR c.folder ILIKE $3
         OR EXISTS (SELECT 1 FROM character_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.character_id = c.id AND t.name ILIKE $3))
       ORDER BY (c.name ILIKE $3) DESC, c.name LIMIT 40`,
      [unlocked, me, like],
    );
    const messages = await db.query<any>(
      `SELECT m.id, m.chat_id, m.role, m.content, m.created_at, ch.title AS chat_title, ch.mode AS chat_mode
       FROM messages m JOIN chats ch ON ch.id = m.chat_id
       WHERE ($1::boolean OR ch.adult = false) AND (ch.created_by = $2 OR ch.together) AND m.content ILIKE $3
       ORDER BY m.created_at DESC LIMIT 40`,
      [unlocked, me, like],
    );
    const chats = await db.query<any>(
      `SELECT id, title, mode, updated_at FROM chats WHERE ($1::boolean OR adult = false) AND (created_by = $2 OR together) AND title ILIKE $3
       ORDER BY updated_at DESC LIMIT 20`,
      [unlocked, me, like],
    );
    const lower = q.data.q.toLowerCase();
    const snippet = (text: string) => {
      const at = text.toLowerCase().indexOf(lower);
      const from = Math.max(0, at - 60);
      return `${from > 0 ? '…' : ''}${text.slice(from, at + lower.length + 90).replace(/\s+/g, ' ')}${at + lower.length + 90 < text.length ? '…' : ''}`;
    };
    return {
      characters: characters.map((c) => ({ ...c, description: c.description.slice(0, 160) })),
      chats,
      messages: messages.map((m) => ({ id: m.id, chat_id: m.chat_id, chat_title: m.chat_title, chat_mode: m.chat_mode, role: m.role, created_at: m.created_at, snippet: snippet(m.content) })),
    };
  });

  // ---------- version history ----------

  // How a character is right now, as a version would keep it.
  async function stateOf(characterId: string) {
    const row = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [characterId]))[0];
    if (!row) return null;
    const tags = (await decorate([row], { user: { id: row.created_by }, headers: {} } as any))[0].tags;
    const snap: Record<string, unknown> = { tags };
    for (const f of VERSION_FIELDS) snap[f] = f === 'alternate_greetings' ? parseList(row[f]) : row[f];
    return { text: JSON.stringify(snap), adult: !!row.adult };
  }

  // Makes a change to a character, keeping how it was before in its history (only when the
  // change really changed something).
  async function withHistory<T>(characterId: string, change: () => Promise<T>): Promise<T> {
    const before = await stateOf(characterId);
    const out = await change();
    const after = await stateOf(characterId);
    if (before && after && before.text !== after.text) {
      await db.query('INSERT INTO character_versions (id, character_id, snapshot, adult) VALUES ($1,$2,$3,$4)', [newId(), characterId, before.text, before.adult]);
      await db.query(
        `DELETE FROM character_versions WHERE character_id = $1 AND id NOT IN (
           SELECT id FROM character_versions WHERE character_id = $1 ORDER BY created_at DESC LIMIT ${MAX_VERSIONS})`,
        [characterId],
      );
    }
    return out;
  }

  app.get('/characters/:id/versions', { preHandler: auth }, async (req, reply) => {
    const c = await deps.visible('characters', pid(req), req);
    if (!c) return notFound(reply);
    const rows = await db.query<any>(
      'SELECT id, snapshot, adult, created_at FROM character_versions WHERE character_id = $1 AND ($2::boolean OR adult = false) ORDER BY created_at DESC',
      [c.id, isUnlocked(req)],
    );
    return rows.map((r) => ({ id: r.id, created_at: r.created_at, adult: r.adult, character: JSON.parse(r.snapshot) }));
  });

  app.post('/characters/:id/versions/:versionId/restore', { preHandler: auth }, async (req, reply) => {
    const c = await deps.owned('characters', pid(req), req, reply);
    if (!c) return reply;
    const v = (await db.query<any>('SELECT * FROM character_versions WHERE id = $1 AND character_id = $2', [(req.params as any).versionId, c.id]))[0];
    if (!v || (v.adult && !isUnlocked(req))) return notFound(reply);
    const s = JSON.parse(v.snapshot);
    await withHistory(c.id, async () => {
    await db.query(
      `UPDATE characters SET name=$2, description=$3, personality=$4, scenario=$5, first_message=$6, example_dialogue=$7,
         appearance=$8, system_prompt=$9, speech_style=$10, background=$11, rules=$12, alternate_greetings=$13, creator=$14,
         creator_notes=$15, voice_id=$16, adult=$17, folder=$18, updated_at=now() WHERE id=$1`,
      [
        c.id, s.name ?? c.name, s.description ?? '', s.personality ?? '', s.scenario ?? '', s.first_message ?? '', s.example_dialogue ?? '',
        s.appearance ?? '', s.system_prompt ?? '', s.speech_style ?? '', s.background ?? '', s.rules ?? '',
        JSON.stringify(parseList(s.alternate_greetings)), s.creator ?? '', s.creator_notes ?? '', s.voice_id ?? null, !!s.adult, s.folder ?? '',
      ],
    );
    if (Array.isArray(s.tags)) await setTags(c.id, c.created_by, s.tags);
    });
    await spreadAdult(db);
    return (await deps.present(await db.query<any>('SELECT * FROM characters WHERE id = $1', [c.id]), req))[0];
  });

  // ---------- importing ----------

  function readFile(base64: string, fileName: string) {
    const data = Buffer.from(base64, 'base64');
    return { data, card: parseCard(data, fileName) };
  }

  // Your own characters with the same name, for the import preview.
  async function matchFor(req: FastifyRequest, card: ParsedCard) {
    const rows = await db.query<any>(
      `SELECT id, name, description, first_message FROM characters
       WHERE created_by = $1 AND lower(name) = lower($2) AND ($3::boolean OR adult = false) ORDER BY created_at`,
      [req.user!.id, card.name, isUnlocked(req)],
    );
    if (!rows.length) return null;
    const print = cardFingerprint(card);
    const same = rows.find((r) => cardFingerprint(r) === print);
    const r = same ?? rows[0];
    return { id: r.id, name: r.name, same: !!same };
  }

  // Looks at one file for the import preview. Saves nothing.
  app.post('/characters/import-check', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ fileBase64: z.string().min(1), fileName: z.string().max(300).default('') }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    let card: ParsedCard;
    try {
      card = readFile(body.data.fileBase64, body.data.fileName).card;
    } catch (e: any) {
      return { status: 'error', error: `Couldn't read it: ${e.message}` };
    }
    if (card.adult && !isUnlocked(req)) {
      return { status: 'error', error: 'This character is marked for adults. Turn on Adult mode to bring it in.' };
    }
    const match = await matchFor(req, card);
    return {
      status: match ? (match.same ? 'duplicate' : 'match') : 'new',
      name: card.name,
      format: card.format,
      tags: card.tags,
      adult: card.adult,
      description: card.description.slice(0, 200),
      greetings: (card.first_message ? 1 : 0) + card.alternate_greetings.length,
      lorebook_entries: card.lorebook?.entries.length ?? 0,
      has_picture: !!card.picture,
      fingerprint: cardFingerprint(card),
      match,
    };
  });

  // Which of a card's tags to keep.
  async function chooseTags(req: FastifyRequest, cardTags: string[], mode: z.infer<typeof tagMode>, keep: string[]) {
    if (mode === 'none') return [];
    if (mode === 'all') return cardTags;
    if (mode === 'custom') {
      const k = new Set(keep.map((t) => t.toLowerCase()));
      return cardTags.filter((t) => k.has(t.toLowerCase()));
    }
    const mine = new Set((await db.query<any>('SELECT lower(name) AS n FROM tags WHERE created_by = $1', [req.user!.id])).map((r) => r.n));
    return cardTags.filter((t) => mine.has(t.toLowerCase()));
  }

  // Saves one imported card: a new character, or in place of one of your own (its old
  // version is kept in its history). The picture comes back for the app to make the portrait,
  // except from a PNG, which the app already has.
  app.post('/characters/import-save', { preHandler: auth }, async (req, reply) => {
    const body = z
      .object({
        fileBase64: z.string().min(1),
        fileName: z.string().max(300).default(''),
        replaceId: z.string().optional(),
        tagMode: tagMode.default('all'),
        keepTags: z.array(z.string()).max(200).default([]),
        keepLorebook: z.boolean().default(true),
        folder: z.string().max(100).default(''),
        adult: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const b = body.data;
    let data: Buffer;
    let card: ParsedCard;
    try {
      ({ data, card } = readFile(b.fileBase64, b.fileName));
    } catch (e: any) {
      return reply.code(422).send({ error: `could not read card: ${e.message}` });
    }
    const adult = b.adult ?? card.adult;
    if ((adult || card.adult) && !isUnlocked(req)) return reply.code(403).send({ error: 'This character is marked for adults. Turn on Adult mode to bring it in.' });
    const original = card.original ? JSON.stringify(card.original) : null;
    const keepOriginal = original && original.length <= MAX_ORIGINAL ? original : null;
    const values = [
      card.name.slice(0, 200), card.description, card.personality, card.scenario, card.first_message, card.example_dialogue,
      card.appearance.slice(0, 5000), card.system_prompt.slice(0, 20_000), card.speech_style, card.background, card.rules,
      JSON.stringify(card.alternate_greetings.slice(0, 50)), card.creator.slice(0, 200), card.creator_notes, adult || card.adult, keepOriginal,
    ];
    let id: string;
    let owner = req.user!.id;
    if (b.replaceId) {
      const old = await deps.owned('characters', b.replaceId, req, reply);
      if (!old) return reply;
      id = old.id;
      owner = old.created_by;
      await withHistory(id, () => db.query(
        `UPDATE characters SET name=$2, description=$3, personality=$4, scenario=$5, first_message=$6, example_dialogue=$7, appearance=$8,
           system_prompt=$9, speech_style=$10, background=$11, rules=$12, alternate_greetings=$13, creator=$14, creator_notes=$15, adult=$16,
           card_original=$17, updated_at=now() WHERE id=$1`,
        [id, ...values],
      ));
    } else {
      id = newId();
      await db.query(
        `INSERT INTO characters (id, created_by, name, description, personality, scenario, first_message, example_dialogue, appearance,
           system_prompt, speech_style, background, rules, alternate_greetings, creator, creator_notes, adult, card_original, folder)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [id, owner, ...values, b.folder.trim()],
      );
    }
    await setTags(id, owner, await chooseTags(req, card.tags, b.tagMode, b.keepTags));
    if (card.lorebook && b.keepLorebook) {
      const bookId = await deps.saveLorebook(req, card.lorebook, adult || card.adult);
      await db.query('INSERT INTO character_lorebooks (character_id, lorebook_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, bookId]);
    }
    await spreadAdult(db);
    const row = (await db.query<any>('SELECT * FROM characters WHERE id = $1', [id]))[0];
    return reply.code(b.replaceId ? 200 : 201).send({
      character: (await deps.present([row], req))[0],
      picture: card.picture && !isPng(data) ? card.picture : undefined,
      replaced: !!b.replaceId,
    });
  });

  // ---------- exporting ----------

  async function exportParts(req: FastifyRequest, c: any): Promise<{ char: ExportCharacter; books: ExportBook[]; tags: string[]; portrait: Buffer | null }> {
    const links = await db.query<any>(
      'SELECT l.* FROM character_lorebooks cl JOIN lorebooks l ON l.id = cl.lorebook_id WHERE cl.character_id = $1 ORDER BY l.name',
      [c.id],
    );
    // Only lorebooks this person can see, and nothing adult on a normal character.
    const visibleBooks = links.filter((l) => canSee(l, req) && (c.adult || !l.adult));
    const books: ExportBook[] = [];
    for (const l of visibleBooks) {
      const entries = (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = $1 ORDER BY priority DESC, title', [l.id])).map(entryFromRow);
      books.push({ name: l.name, scan_depth: l.scan_depth, budget: l.budget, entries });
    }
    const tags = (await decorate([c], req))[0].tags;
    const portrait = c.portrait_id ? ((await deps.pictureFile(req, c.portrait_id))?.data ?? null) : null;
    const char: ExportCharacter = { ...c, alternate_greetings: parseList(c.alternate_greetings) };
    return { char, books, tags, portrait };
  }

  async function exportFile(req: FastifyRequest, c: any, format: 'png' | 'json' | 'json-v3', taken: Set<string>) {
    const { char, books, tags, portrait } = await exportParts(req, c);
    if (format === 'png') return { name: safeFileName(c.name, 'png', taken), data: cardPng(char, books, tags, portrait), type: 'image/png' };
    const card = format === 'json-v3' ? cardV3(char, books, tags) : cardV2(char, books, tags);
    return { name: safeFileName(c.name, 'json', taken), data: Buffer.from(JSON.stringify(card, null, 2)), type: 'application/json' };
  }

  const exportFormat = z.enum(['png', 'json', 'json-v3']);
  const attachment = (name: string) => `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

  // One character as a single card file, or several as a ZIP (each card its own file, names
  // never clash, with their lorebooks as World Info files when asked). Null if none can be seen.
  async function buildExport(req: FastifyRequest, ids: string[], format: 'png' | 'json' | 'json-v3', withBooks: boolean) {
    const visibleChars: any[] = [];
    for (const id of [...new Set(ids)]) {
      const c = await deps.visible('characters', id, req);
      if (c) visibleChars.push(c);
    }
    if (!visibleChars.length) return null;
    if (visibleChars.length === 1 && ids.length === 1 && !withBooks) return exportFile(req, visibleChars[0], format, new Set());
    const taken = new Set<string>();
    const bookNames = new Set<string>();
    const doneBooks = new Set<string>();
    const files: { name: string; data: Buffer }[] = [];
    let total = 0;
    for (const c of visibleChars) {
      const f = await exportFile(req, c, format, taken);
      total += f.data.length;
      if (total > 250 * 1024 * 1024) throw new Error('That is more than 250 MB. Export fewer characters at a time.');
      files.push(f);
      if (!withBooks) continue;
      const links = await db.query<any>('SELECT l.* FROM character_lorebooks cl JOIN lorebooks l ON l.id = cl.lorebook_id WHERE cl.character_id = $1', [c.id]);
      for (const l of links.filter((l) => canSee(l, req) && (c.adult || !l.adult) && !doneBooks.has(l.id))) {
        doneBooks.add(l.id);
        const entries = (await db.query<any>('SELECT * FROM lore_entries WHERE lorebook_id = $1', [l.id])).map(entryFromRow);
        files.push({ name: `lorebooks/${safeFileName(l.name, 'json', bookNames)}`, data: Buffer.from(JSON.stringify(toWorldInfo(l, entries), null, 2)) });
      }
    }
    return { name: `characters-${new Date().toISOString().slice(0, 10)}.zip`, type: 'application/zip', data: writeZip(files) };
  }

  const sendExport = async (req: FastifyRequest, reply: FastifyReply, ids: string[], format: 'png' | 'json' | 'json-v3', withBooks: boolean) => {
    try {
      const f = await buildExport(req, ids, format, withBooks);
      if (!f) return notFound(reply);
      return reply.header('Content-Type', f.type).header('Content-Disposition', attachment(f.name)).header('Cache-Control', 'no-store').send(f.data);
    } catch (e: any) {
      return reply.code(413).send({ error: e.message });
    }
  };

  app.get('/characters/:id/export', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ format: exportFormat.default('png') }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'invalid format' });
    return sendExport(req, reply, [pid(req)], q.data.format, false);
  });

  const exportBody = z.object({ ids: z.array(z.string()).min(1).max(500), format: exportFormat.default('png'), lorebooks: z.boolean().default(false) });

  app.post('/characters/export', { preHandler: auth }, async (req, reply) => {
    const body = exportBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    return sendExport(req, reply, body.data.ids, body.data.format, body.data.lorebooks);
  });

  // A short-lived link to the export, so the phone can download the file itself (the iPhone
  // app hands downloads to the share sheet: Save to Files, AirDrop...). The file is made when
  // the link is opened, with the same login and Adult mode as when it was asked for.
  const links = new Map<string, { user: { id: string; name: string }; unlocked: boolean; until: number } & z.infer<typeof exportBody>>();
  app.post('/characters/export-link', { preHandler: auth }, async (req, reply) => {
    const body = exportBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    let any = false;
    for (const id of body.data.ids) if (await deps.visible('characters', id, req)) any = true;
    if (!any) return notFound(reply);
    const now = Date.now();
    for (const [t, l] of links) if (l.until < now) links.delete(t);
    const token = randomBytes(24).toString('base64url');
    links.set(token, { ...body.data, user: { id: req.user!.id, name: req.user!.name }, unlocked: isUnlocked(req), until: now + 5 * 60_000 });
    return { url: `/characters/download/${token}` };
  });

  app.get('/characters/download/:token', async (req, reply) => {
    const link = links.get((req.params as any).token);
    if (!link || link.until < Date.now()) return reply.code(404).send({ error: 'This download link has expired. Tap Export again.' });
    const as = { user: link.user, headers: link.unlocked ? { 'x-adult-unlocked': '1' } : {} } as unknown as FastifyRequest;
    return sendExport(as, reply, link.ids, link.format, link.lorebooks);
  });

  // ---------- duplicates ----------

  // Characters that are the same card (same name, description and opening, give or take
  // spacing and capitals), and lorebooks with the same notes. Matching pictures are found by
  // the app, which can compare what pictures look like.
  app.get('/characters/duplicates', { preHandler: auth }, async (req) => {
    const unlocked = isUnlocked(req);
    const chars = await db.query<any>(
      `SELECT id, name, description, first_message, portrait_id, created_by, adult FROM characters
       WHERE ($1::boolean OR adult = false) AND ${seeSql(2)} ORDER BY created_at`,
      [unlocked, req.user!.id],
    );
    const byPrint = new Map<string, any[]>();
    for (const c of chars) {
      const k = cardFingerprint(c);
      byPrint.set(k, [...(byPrint.get(k) ?? []), { id: c.id, name: c.name, portrait_id: c.portrait_id, mine: c.created_by === req.user!.id }]);
    }
    const books = await db.query<any>(`SELECT id, name, created_by FROM lorebooks WHERE ($1::boolean OR adult = false) AND ${seeSql(2)}`, [unlocked, req.user!.id]);
    const byNotes = new Map<string, any[]>();
    for (const b of books) {
      const entries = await db.query<any>('SELECT keys, content FROM lore_entries WHERE lorebook_id = $1', [b.id]);
      if (!entries.length) continue;
      const k = hash(entries.map((e) => `${squash(e.keys)}:${squash(e.content)}`).sort().join('|'));
      byNotes.set(k, [...(byNotes.get(k) ?? []), { id: b.id, name: b.name, mine: b.created_by === req.user!.id }]);
    }
    return {
      characters: [...byPrint.values()].filter((g) => g.length > 1),
      lorebooks: [...byNotes.values()].filter((g) => g.length > 1),
    };
  });

  return { decorate, setTags, withHistory, isAdultTag };
}
