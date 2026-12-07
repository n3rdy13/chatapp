import { requestScope } from './scope.js';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db.js';
import { newId } from './db.js';

export const MAX_USERS = 2; // this app is for two people

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 32);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [saltHex, keyHex] = stored.split(':');
  if (!saltHex || !keyHex) return false;
  const key = scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(keyHex, 'hex');
  return key.length === expected.length && timingSafeEqual(key, expected);
}

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

export async function createUser(db: Db, name: string, password: string) {
  const count = Number((await db.query('SELECT count(*)::int AS n FROM users'))[0].n);
  if (count >= MAX_USERS) throw new Error('user limit reached');
  const id = newId();
  await db.query('INSERT INTO users (id, name, pass_hash) VALUES ($1,$2,$3)', [
    id,
    name,
    hashPassword(password),
  ]);
  return { id, name };
}

export async function login(db: Db, name: string, password: string) {
  const rows = await db.query<{ id: string; pass_hash: string }>(
    'SELECT id, pass_hash FROM users WHERE name = $1',
    [name],
  );
  const user = rows[0];
  if (!user || !verifyPassword(password, user.pass_hash)) return null;
  const token = randomBytes(32).toString('hex');
  await db.query('INSERT INTO sessions (token_hash, user_id) VALUES ($1,$2)', [
    hashToken(token),
    user.id,
  ]);
  return { token, userId: user.id };
}

export async function userFromToken(db: Db, token: string) {
  // owner: the first account, made when the server was set up. Only the owner can change the
  // API keys and make or restore backups (a backup holds everyone's chats).
  const rows = await db.query<{ id: string; name: string; owner: boolean }>(
    `SELECT u.id, u.name, (u.id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1)) AS owner
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: { id: string; name: string; owner?: boolean };
  }
}

export async function endSession(db: Db, token: string) {
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

// A copy of the login kept in a cookie the page's scripts can't read. Phones sometimes
// clear a web app's saved data; the cookie lets the app sign itself back in.
export const LOGIN_COOKIE = 'story_login';

export function loginCookie(token: string | null): string {
  const base = `${LOGIN_COOKIE}=${token ?? ''}; Path=/auth; HttpOnly; Secure; SameSite=Strict`;
  return token ? `${base}; Max-Age=${400 * 24 * 3600}` : `${base}; Max-Age=0`;
}

export function cookieToken(req: FastifyRequest): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === LOGIN_COOKIE) return v.join('=');
  }
  return '';
}

export function requireAuth(db: Db) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const user = token ? await userFromToken(db, token) : null;
    if (!user) {
      reply.code(401).send({ error: 'unauthorized' });
      return;
    }
    req.user = user;
    const scope = requestScope.getStore();
    if (scope) scope.userId = user.id;
  };
}
