import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { canSee, isUnlocked } from './library.js';

// Personas: who you are in a story. Each person has their own; one can be their default, and a
// chat can use another, or a temporary one made just for it (which can be kept for good).
// Like everything adult, an adult persona is invisible while Adult mode is off, and never used
// in a normal chat.

const personaBody = z.object({
  name: z.string().trim().min(1).max(100),
  ai_name: z.string().trim().max(100).default(''),
  pronouns: z.string().trim().max(60).default(''),
  appearance: z.string().max(5000).default(''),
  personality: z.string().max(10_000).default(''),
  example_dialogue: z.string().max(10_000).default(''),
  adult: z.boolean().default(false),
  is_default: z.boolean().default(false),
  lorebook_ids: z.array(z.string()).max(20).default([]),
  // A temporary persona for this chat only.
  chat_id: z.string().nullable().optional(),
});

export interface PersonaRow {
  id: string;
  user_id: string;
  name: string;
  ai_name: string;
  pronouns: string;
  appearance: string;
  personality: string;
  example_dialogue: string;
  adult: boolean;
  is_default: boolean;
  chat_id: string | null;
}

// The persona each player uses in a chat: the one chosen for it, else their default. Adult
// personas only in adult chats.
export async function personasFor(db: Db, chat: { id: string; adult: boolean }, userIds: string[]): Promise<Map<string, PersonaRow>> {
  const out = new Map<string, PersonaRow>();
  if (!userIds.length) return out;
  const chosen = await db.query<PersonaRow & { for_user: string }>(
    `SELECT p.*, cp.user_id AS for_user FROM chat_personas cp JOIN personas p ON p.id = cp.persona_id WHERE cp.chat_id = $1 AND cp.user_id = ANY($2)`,
    [chat.id, userIds],
  );
  for (const p of chosen) if (!p.adult || chat.adult) out.set(p.for_user, p);
  const defaults = await db.query<PersonaRow>('SELECT * FROM personas WHERE is_default AND chat_id IS NULL AND user_id = ANY($1)', [userIds]);
  for (const p of defaults) if (!out.has(p.user_id) && (!p.adult || chat.adult)) out.set(p.user_id, p);
  return out;
}

// The name the AI uses for a persona.
export const aiNameOf = (p: Pick<PersonaRow, 'name' | 'ai_name'>) => p.ai_name.trim() || p.name;

export function registerPersonas(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  deps: { chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any> },
) {
  const pid = (req: FastifyRequest) => (req.params as any).id as string;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

  async function withBooks(rows: PersonaRow[], req: FastifyRequest) {
    if (!rows.length) return [];
    const links = await db.query<any>(
      `SELECT pl.persona_id, l.id, l.created_by, l.shared, l.adult FROM persona_lorebooks pl JOIN lorebooks l ON l.id = pl.lorebook_id WHERE pl.persona_id = ANY($1)`,
      [rows.map((r) => r.id)],
    );
    return rows.map((r) => ({ ...r, lorebook_ids: links.filter((l) => l.persona_id === r.id && canSee(l, req)).map((l) => l.id) }));
  }

  // One of your own personas that may be seen right now.
  async function mine(req: FastifyRequest, id: string): Promise<PersonaRow | null> {
    const p = (await db.query<PersonaRow>('SELECT * FROM personas WHERE id = $1 AND user_id = $2', [id, req.user!.id]))[0];
    return p && (!p.adult || isUnlocked(req)) ? p : null;
  }

  async function saveBooks(req: FastifyRequest, personaId: string, ids: string[]) {
    await db.query('DELETE FROM persona_lorebooks WHERE persona_id = $1', [personaId]);
    for (const id of [...new Set(ids)]) {
      const book = (await db.query<any>('SELECT * FROM lorebooks WHERE id = $1', [id]))[0];
      if (!canSee(book, req)) return false;
      await db.query('INSERT INTO persona_lorebooks (persona_id, lorebook_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [personaId, id]);
    }
    return true;
  }

  // Your personas kept for good (temporary ones show in their chat).
  app.get('/personas', { preHandler: auth }, async (req) =>
    withBooks(
      await db.query<PersonaRow>(
        'SELECT * FROM personas WHERE user_id = $1 AND chat_id IS NULL AND ($2::boolean OR adult = false) ORDER BY is_default DESC, lower(name)',
        [req.user!.id, isUnlocked(req)],
      ),
      req,
    ),
  );

  app.post('/personas', { preHandler: auth }, async (req, reply) => {
    const body = personaBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'A persona needs a name.' });
    const b = body.data;
    if (b.adult && !isUnlocked(req)) return reply.code(403).send({ error: 'turn on Adult mode in Settings first' });
    let chatId: string | null = null;
    if (b.chat_id) {
      const chat = await deps.chatFor(req, reply, b.chat_id);
      if (!chat) return reply;
      chatId = chat.id;
    }
    const id = newId();
    await db.transaction(async (q) => {
      if (b.is_default && !chatId) await q('UPDATE personas SET is_default = false WHERE user_id = $1', [req.user!.id]);
      await q(
        `INSERT INTO personas (id, user_id, name, ai_name, pronouns, appearance, personality, example_dialogue, adult, is_default, chat_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [id, req.user!.id, b.name, b.ai_name, b.pronouns, b.appearance, b.personality, b.example_dialogue, b.adult, b.is_default && !chatId, chatId],
      );
      // A temporary persona is the one you use in its chat.
      if (chatId) {
        await q(
          'INSERT INTO chat_personas (chat_id, user_id, persona_id) VALUES ($1,$2,$3) ON CONFLICT (chat_id, user_id) DO UPDATE SET persona_id = $3',
          [chatId, req.user!.id, id],
        );
      }
    });
    if (!(await saveBooks(req, id, b.lorebook_ids))) return reply.code(400).send({ error: 'a chosen lorebook was not found' });
    return reply.code(201).send((await withBooks(await db.query<PersonaRow>('SELECT * FROM personas WHERE id = $1', [id]), req))[0]);
  });

  app.put('/personas/:id', { preHandler: auth }, async (req, reply) => {
    const body = personaBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'A persona needs a name.' });
    const b = body.data;
    const p = await mine(req, pid(req));
    if (!p || (b.adult && !isUnlocked(req))) return notFound(reply);
    if (b.is_default && !p.chat_id) await db.query('UPDATE personas SET is_default = false WHERE user_id = $1 AND id <> $2', [req.user!.id, p.id]);
    await db.query(
      `UPDATE personas SET name=$2, ai_name=$3, pronouns=$4, appearance=$5, personality=$6, example_dialogue=$7, adult=$8, is_default=$9 WHERE id=$1`,
      [p.id, b.name, b.ai_name, b.pronouns, b.appearance, b.personality, b.example_dialogue, b.adult, b.is_default && !p.chat_id],
    );
    if (!(await saveBooks(req, p.id, b.lorebook_ids))) return reply.code(400).send({ error: 'a chosen lorebook was not found' });
    return (await withBooks(await db.query<PersonaRow>('SELECT * FROM personas WHERE id = $1', [p.id]), req))[0];
  });

  app.delete('/personas/:id', { preHandler: auth }, async (req, reply) => {
    const p = await mine(req, pid(req));
    if (!p) return notFound(reply);
    await db.query('DELETE FROM personas WHERE id = $1', [p.id]);
    return reply.code(204).send();
  });

  // Keeps a temporary persona for good: it joins your list.
  app.post('/personas/:id/keep', { preHandler: auth }, async (req, reply) => {
    const p = await mine(req, pid(req));
    if (!p) return notFound(reply);
    await db.query('UPDATE personas SET chat_id = NULL WHERE id = $1', [p.id]);
    return (await withBooks(await db.query<PersonaRow>('SELECT * FROM personas WHERE id = $1', [p.id]), req))[0];
  });

  // Who you are in this chat: one of your personas, or null for your default.
  app.put('/chats/:id/persona', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ persona_id: z.string().nullable() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    if (body.data.persona_id === null) {
      await db.query('DELETE FROM chat_personas WHERE chat_id = $1 AND user_id = $2', [chat.id, req.user!.id]);
    } else {
      const p = await mine(req, body.data.persona_id);
      if (!p || (p.chat_id && p.chat_id !== chat.id)) return notFound(reply);
      if (p.adult && !chat.adult) return reply.code(400).send({ error: 'An adult persona can only be used in an adult chat.' });
      await db.query(
        'INSERT INTO chat_personas (chat_id, user_id, persona_id) VALUES ($1,$2,$3) ON CONFLICT (chat_id, user_id) DO UPDATE SET persona_id = $3',
        [chat.id, req.user!.id, p.id],
      );
    }
    return chatPersona(req, chat);
  });

  // The persona you use in this chat (and the temporary ones made for it).
  async function chatPersona(req: FastifyRequest, chat: any) {
    const using = (await personasFor(db, chat, [req.user!.id])).get(req.user!.id) ?? null;
    const temporary = await db.query<PersonaRow>('SELECT * FROM personas WHERE chat_id = $1 AND user_id = $2 ORDER BY created_at', [chat.id, req.user!.id]);
    return { persona: using && (!using.adult || isUnlocked(req)) ? using : null, temporary: await withBooks(temporary, req) };
  }

  app.get('/chats/:id/persona', { preHandler: auth }, async (req, reply) => {
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    return chatPersona(req, chat);
  });
}
