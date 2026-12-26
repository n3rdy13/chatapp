import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';
import { pathTo, type Message } from './tree.js';
import type { ChatMsg } from './prompt.js';
import { chunkByTokens, estimateTokens, messageTokens, planHistory, refreshTarget, type HistoryPlan } from './context.js';

// Long chats: a rolling summary of the older part of each branch, and memory facts the app
// pulls out of the chat by itself. Both are made in the background after a reply, so replies
// don't wait for them. Every model call goes through `complete`, which uses the chat's own
// models (the adult list for adult chats).

export interface HistoryDeps {
  chatFor: (req: FastifyRequest, reply: FastifyReply, id: string) => Promise<any>;
  complete: (chat: any, messages: ChatMsg[], maxTokens?: number) => Promise<string>;
  adultReady: () => Promise<boolean>;
  // The messages as a transcript with who wrote each one, for the summary and memory calls.
  transcript: (chat: any, messages: Message[]) => Promise<string>;
  // false: nothing runs in the background (tests switch it on when they need it).
  background: boolean;
}

// The most story sent to one summary call, in tokens.
const SUMMARY_CHUNK = 10_000;
// At most this many summary calls in one go (an old chat catches up over the next replies).
const MAX_SUMMARY_CALLS = 12;
// Memory facts are looked for once this many new messages have come in on a branch.
export const MEMORY_EVERY = 10;
// The newest exchange is left for the next look: it's the part most likely to be swiped away.
const MEMORY_SKIP_NEWEST = 2;
const MEMORY_CHUNK = 8_000;
// No more automatic facts than this on one branch.
export const MAX_AUTO_MEMORIES = 50;

const SUMMARY_SYSTEM =
  'You keep a running summary of a long interactive story, so the AI writing it remembers what happened once older messages are no longer shown to it. ' +
  'Write plain prose in short paragraphs, past tense, third person. Keep, in order: the important events and choices, promises, secrets, injuries, possessions, ' +
  'relationships and how they changed, where everyone is now, and threads still open. Name the people, places and things that were introduced. ' +
  'Leave out small talk and word-for-word dialogue; out-of-character notes only matter if they changed the story. ' +
  'At most 600 words. Reply with the summary only: no heading, no comments.';

const MEMORY_SYSTEM =
  "You pick out lasting facts from an interactive story for the AI's memory. A good fact is short (under 20 words), specific, and stays true for a while: " +
  'names, relationships, promises, possessions, injuries, secrets learned, places, important choices. Skip passing moods, actions that are already over, ' +
  'and anything already remembered. Reply with up to 5 facts, one per line starting with "- ". If there is nothing new worth keeping, reply with NONE.';

// Lines like "- fact", "• fact" or "1. fact".
export function parseFacts(text: string, already: string[]): string[] {
  if (/^\s*none\b/i.test(text.trim())) return [];
  const known = new Set(already.map((f) => f.trim().toLowerCase().replace(/[.!]+$/, '')));
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.+)$/);
    if (!m) continue;
    const fact = m[1].trim().replace(/^["']|["']$/g, '').trim();
    const key = fact.toLowerCase().replace(/[.!]+$/, '');
    if (fact.length < 3 || fact.length > 300 || known.has(key)) continue;
    known.add(key);
    out.push(fact);
    if (out.length >= 5) break;
  }
  return out;
}

export function registerHistory(app: FastifyInstance, db: Db, auth: preHandlerHookHandler, deps: HistoryDeps) {
  const pid = (req: FastifyRequest) => (req.params as any).id as string;

  // Summaries whose last message is on this path, with that message's place in it.
  async function summariesOn(chatId: string, path: Message[]) {
    if (!path.length) return [];
    const at = new Map(path.map((m, i) => [m.id, i]));
    const rows = await db.query<any>('SELECT id, content, upto_message_id FROM chat_summaries WHERE chat_id = $1 AND upto_message_id = ANY($2)', [
      chatId,
      path.map((m) => m.id),
    ]);
    return rows.map((r) => ({ id: r.id as string, content: r.content as string, upto: at.get(r.upto_message_id)! })).sort((a, b) => a.upto - b.upto);
  }

  const costsOf = (path: Message[]) => path.map((m) => (m.role === 'system' ? 0 : messageTokens(m.content)));

  // What to send for one reply. `budget` is the room for history from context.ts.
  async function plan(chat: any, path: Message[], budget: number, useSummaries = true): Promise<HistoryPlan> {
    return planHistory(costsOf(path), budget, useSummaries ? await summariesOn(chat.id, path) : []);
  }

  // Memory facts for a reply: yours, plus the automatic ones that came from this branch.
  async function memoriesFor(chatId: string, path: Message[]): Promise<string[]> {
    return (
      await db.query<{ fact: string }>(
        'SELECT fact FROM memories WHERE chat_id = $1 AND (NOT auto OR source_message_id = ANY($2)) ORDER BY pinned DESC, created_at',
        [chatId, path.map((m) => m.id)],
      )
    ).map((r) => r.fact);
  }

  // Brings the branch's summary forward so it covers path[0..target].
  async function summarize(chat: any, path: Message[], from: { upto: number; content: string } | null, target: number) {
    let summary = from?.content ?? '';
    const todo = path.slice((from?.upto ?? -1) + 1, target + 1).filter((m) => m.role !== 'system');
    const chunks = chunkByTokens(todo, (m) => messageTokens(m.content), SUMMARY_CHUNK).slice(0, MAX_SUMMARY_CALLS);
    for (const chunk of chunks) {
      const text = await deps.complete(
        chat,
        [
          { role: 'system', content: SUMMARY_SYSTEM },
          {
            role: 'user',
            content: `Summary so far:\n${summary.trim() || '(nothing yet: this is the start of the story)'}\n\nWhat happened next:\n\n${await deps.transcript(chat, chunk)}\n\nWrite the updated summary, covering everything so far.`,
          },
        ],
        1_200,
      );
      const next = text.trim().slice(0, 8_000);
      if (!next) return;
      summary = next;
      await db.query('INSERT INTO chat_summaries (id, chat_id, upto_message_id, content) VALUES ($1,$2,$3,$4)', [newId(), chat.id, chunk.at(-1)!.id, summary]);
    }
  }

  // Looks for new memory facts in what came in since the last look on this branch.
  async function extract(chat: any, path: Message[]) {
    const end = path.length - 1 - MEMORY_SKIP_NEWEST;
    if (end < 0) return;
    const runs = await db.query<{ upto_message_id: string }>('SELECT upto_message_id FROM chat_memory_runs WHERE chat_id = $1 AND upto_message_id = ANY($2)', [
      chat.id,
      path.map((m) => m.id),
    ]);
    const at = new Map(path.map((m, i) => [m.id, i]));
    const last = Math.max(-1, ...runs.map((r) => at.get(r.upto_message_id) ?? -1));
    const fresh = path.slice(last + 1, end + 1).filter((m) => m.role !== 'system');
    if (fresh.length < MEMORY_EVERY) return;
    const ids = path.map((m) => m.id);
    const existing = await db.query<{ fact: string; auto: boolean }>(
      'SELECT fact, auto FROM memories WHERE chat_id = $1 AND (NOT auto OR source_message_id = ANY($2)) ORDER BY pinned DESC, created_at',
      [chat.id, ids],
    );
    const upto = path[end];
    // Marked first, so a failed or slow call isn't repeated after every reply.
    await db.query('INSERT INTO chat_memory_runs (chat_id, upto_message_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [chat.id, upto.id]);
    const room = MAX_AUTO_MEMORIES - existing.filter((m) => m.auto).length;
    if (room <= 0) return;
    // The newest part, if a lot has come in (an old chat's first look).
    let used = 0;
    let from = fresh.length;
    while (from > 0 && used + messageTokens(fresh[from - 1].content) <= MEMORY_CHUNK) used += messageTokens(fresh[--from].content);
    const part = fresh.slice(Math.min(from, fresh.length - 1));
    const known = existing.map((m) => m.fact);
    const text = await deps.complete(
      chat,
      [
        { role: 'system', content: MEMORY_SYSTEM },
        {
          role: 'user',
          content: `Already remembered:\n${known.length ? known.map((f) => `- ${f}`).join('\n') : '(nothing yet)'}\n\nNew part of the story:\n\n${await deps.transcript(chat, part)}`,
        },
      ],
      400,
    );
    for (const fact of parseFacts(text, known).slice(0, room)) {
      await db.query('INSERT INTO memories (id, chat_id, fact, pinned, auto, source_message_id) VALUES ($1,$2,$3,false,true,$4)', [newId(), chat.id, fact, upto.id]);
    }
  }

  // After a reply: brings the summary forward when the raw history is filling up, and looks
  // for memory facts. One run per chat at a time; errors are dropped (the next reply tries again).
  const busy = new Map<string, Promise<void>>();
  function afterReply(chatId: string, leafId: string, budget: number): Promise<void> {
    if (!deps.background || busy.has(chatId)) return busy.get(chatId) ?? Promise.resolve();
    const job = (async () => {
      const chat = (await db.query<any>('SELECT * FROM chats WHERE id = $1', [chatId]))[0];
      if (!chat) return;
      if (chat.adult && !(await deps.adultReady())) return;
      const path = await pathTo(db, leafId);
      const sums = await summariesOn(chat.id, path);
      const current = sums.at(-1) ?? null;
      const target = refreshTarget(costsOf(path), budget, current?.upto ?? -1);
      if (target !== null) await summarize(chat, path, current, target).catch(() => {});
      if (chat.auto_memory) await extract(chat, path).catch(() => {});
    })()
      .catch(() => {})
      .finally(() => busy.delete(chatId));
    busy.set(chatId, job);
    return job;
  }

  // ---- routes ----

  // The summary used for the branch being read now (null while the whole chat still fits).
  app.get('/chats/:id/summary', { preHandler: auth }, async (req, reply) => {
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    const path = await pathTo(db, chat.active_leaf);
    const s = (await summariesOn(chat.id, path)).at(-1);
    return { summary: s ? { id: s.id, content: s.content, covers: path.slice(0, s.upto + 1).filter((m) => m.role !== 'system').length } : null };
  });

  // Fix the summary's words (it's brought forward from your version next time).
  app.put('/chats/:id/summary', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ content: z.string().trim().min(1).max(8_000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    const s = (await summariesOn(chat.id, await pathTo(db, chat.active_leaf))).at(-1);
    if (!s) return reply.code(404).send({ error: 'This chat has no summary yet.' });
    await db.query('UPDATE chat_summaries SET content = $2 WHERE id = $1', [s.id, body.data.content]);
    return { summary: { id: s.id, content: body.data.content } };
  });

  // Automatic memory facts on or off for a chat.
  app.put('/chats/:id/auto-memory', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    const chat = await deps.chatFor(req, reply, pid(req));
    if (!chat) return reply;
    return (await db.query<any>('UPDATE chats SET auto_memory = $2 WHERE id = $1 RETURNING *', [chat.id, body.data.on]))[0];
  });

  return { plan, memoriesFor, afterReply, summariesOn, estimateTokens };
}
