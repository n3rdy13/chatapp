import type { PlacedAction } from './device.js';
import type { Db } from './db.js';
import { newId } from './db.js';

export interface Message {
  id: string;
  chat_id: string;
  parent_id: string | null;
  role: 'user' | 'assistant' | 'system';
  author_id: string | null;
  content: string;
  created_at: string;
  model?: string | null;
  used_backup?: boolean;
  rolls?: any; // dice rolled for this message: { player?: Roll, ai?: { d20, d100 } }
  lore_used?: { title: string; reason: string }[] | null;
  device?: PlacedAction[] | null; // the AI's device tags, taken out of `content`
  speaker_id?: string | null; // in a group chat: the character who wrote this reply
}

// rolls and lore_used are stored as JSON text.
const json = (v: unknown) => {
  if (typeof v !== 'string') return v ?? null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
};
const decode = (m: any): Message => ({ ...m, rolls: json(m.rolls), lore_used: json(m.lore_used), device: json(m.device) });

export async function addMessage(
  db: Db,
  m: {
    chatId: string;
    parentId: string | null;
    role: Message['role'];
    authorId?: string | null;
    content: string;
    model?: string | null;
    provider?: string | null;
    generationId?: string | null;
    usedBackup?: boolean;
    rolls?: unknown;
    loreUsed?: unknown;
    device?: PlacedAction[];
    speakerId?: string | null;
  },
): Promise<Message> {
  const id = newId();
  const rows = await db.query<Message>(
    `INSERT INTO messages (id, chat_id, parent_id, role, author_id, content, model, used_backup, rolls, lore_used, provider, generation_id, device, speaker_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [
      id,
      m.chatId,
      m.parentId,
      m.role,
      m.authorId ?? null,
      m.content,
      m.model ?? null,
      m.usedBackup ?? false,
      m.rolls === undefined ? null : JSON.stringify(m.rolls),
      m.loreUsed === undefined ? null : JSON.stringify(m.loreUsed),
      m.provider ?? null,
      m.generationId ?? null,
      m.device?.length ? JSON.stringify(m.device) : null,
      m.speakerId ?? null,
    ],
  );
  await db.query('UPDATE chats SET active_leaf = $1, updated_at = now() WHERE id = $2', [id, m.chatId]);
  return decode(rows[0]);
}

// The conversation the player is currently reading: root -> ... -> leaf.
export async function pathTo(db: Db, leafId: string | null): Promise<Message[]> {
  if (!leafId) return [];
  const rows = await db.query<Message>(
    `WITH RECURSIVE path AS (
       SELECT *, 0 AS depth FROM messages WHERE id = $1
       UNION ALL
       SELECT m.*, p.depth + 1 FROM messages m JOIN path p ON m.id = p.parent_id
     )
     SELECT id, chat_id, parent_id, role, author_id, content, created_at, model, used_backup, rolls, lore_used, device, speaker_id
     FROM path ORDER BY depth DESC`,
    [leafId],
  );
  return rows.map(decode);
}

// Alternatives to a message: everything sharing its parent, oldest first.
// Change a message's words in place (the branch stays as it is).
export async function editMessage(db: Db, messageId: string, content: string): Promise<Message | null> {
  const rows = await db.query<Message>('UPDATE messages SET content = $1 WHERE id = $2 RETURNING *', [content, messageId]);
  return rows[0] ? decode(rows[0]) : null;
}

export async function siblings(db: Db, messageId: string): Promise<Message[]> {
  const me = (await db.query<Message>('SELECT * FROM messages WHERE id = $1', [messageId]))[0];
  if (!me) return [];
  const rows = await db.query<Message>(
    `SELECT * FROM messages
     WHERE chat_id = $1 AND parent_id IS NOT DISTINCT FROM $2
     ORDER BY created_at, id`,
    [me.chat_id, me.parent_id],
  );
  return rows.map(decode);
}

// Walk down from a message to the newest leaf so switching branches lands on the end of that branch.
export async function newestLeafUnder(db: Db, messageId: string): Promise<string> {
  let current = messageId;
  for (;;) {
    const kids = await db.query<{ id: string }>(
      'SELECT id FROM messages WHERE parent_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
      [current],
    );
    if (!kids[0]) return current;
    current = kids[0].id;
  }
}
