// Backups: one file holding everything (every table, plus the pictures and videos).
//
// The server makes one every night and keeps the newest few. The first account can also
// make one on demand, download it, or restore it from Settings. Restoring first makes a
// backup of how things are right now, so a restore can always be undone.
//
// A backup is a .tgz file containing:
//   database.json   every row of every table (sign-ins are left out)
//   media/          pictures and videos (left out when the disk is nearly full)
//   README.txt      what this file is

import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Db, Query } from './db.js';
import { verifyPassword } from './auth.js';
import { SCHEMA } from './schema.js';

const run = promisify(execFile);

// Every table, parents before children. Sign-ins and phones that get notifications aren't backed up,
// so a restore doesn't sign anyone out or stop their notifications.
const DEVICE_TABLES = ['sessions', 'push_subscriptions'];
export const BACKUP_TABLES = [...SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]).filter((t) => !DEVICE_TABLES.includes(t));

export const KEEP = 5;
export type BackupKind = 'nightly' | 'manual' | 'before-restore';
export interface BackupInfo {
  name: string;
  kind: BackupKind;
  media: boolean;
  size: number;
  created_at: string;
}

// story-20261206-030012-nightly.tgz   (with "-nomedia" when the pictures and videos were left out)
const NAME = /^story-(\d{8})-(\d{6})-(nightly|manual|before-restore)(-nomedia)?\.tgz$/;
const MB = 1024 * 1024;

function stamp(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function listBackups(dir: string): BackupInfo[] {
  if (!existsSync(dir)) return [];
  const out: BackupInfo[] = [];
  for (const name of readdirSync(dir)) {
    const m = NAME.exec(name);
    if (!m) continue;
    const st = statSync(join(dir, name));
    out.push({ name, kind: m[3] as BackupKind, media: !m[4], size: st.size, created_at: st.mtime.toISOString() });
  }
  return out.sort((a, b) => b.name.slice(6, 21).localeCompare(a.name.slice(6, 21)) || b.created_at.localeCompare(a.created_at));
}

// Total size of a folder, skipping the voice cache (it's made again when needed).
function folderSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += e.name === 'tts' ? 0 : folderSize(p);
    else if (e.isFile()) total += statSync(p).size;
  }
  return total;
}

export function freeSpace(dir: string): number {
  try {
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return Infinity;
  }
}

export async function dumpDatabase(query: Query) {
  const tables: Record<string, unknown[]> = {};
  for (const t of BACKUP_TABLES) tables[t] = await query(`SELECT * FROM ${t}`);
  return { app: 'story', version: 1, created_at: new Date().toISOString(), tables };
}

export async function createBackup(
  db: Db,
  opts: { backupDir: string; mediaDir?: string; kind: BackupKind; keep?: number; now?: Date },
): Promise<BackupInfo> {
  const { backupDir, mediaDir } = opts;
  mkdirSync(backupDir, { recursive: true });
  // The data is read in one go, so the copy is consistent even while people are chatting.
  const data = await db.transaction((q) => dumpDatabase(q));
  const json = JSON.stringify(data);

  // Pictures and videos are left out if they wouldn't fit, rather than filling the disk.
  const mediaBytes = mediaDir ? folderSize(mediaDir) : 0;
  const media = !!mediaDir && existsSync(mediaDir) && freeSpace(backupDir) > mediaBytes * 1.1 + json.length + 200 * MB;

  // Two backups in the same second get the next second's name.
  let when = opts.now ?? new Date();
  const nameAt = (d: Date) => `story-${stamp(d)}-${opts.kind}${media ? '' : '-nomedia'}.tgz`;
  while (listBackups(backupDir).some((b) => b.name.slice(0, 21) === nameAt(when).slice(0, 21))) when = new Date(when.getTime() + 1000);
  const name = nameAt(when);
  const staging = join(backupDir, `.making-${randomBytes(4).toString('hex')}`);
  const partial = join(backupDir, `.${name}.partial`);
  mkdirSync(staging);
  try {
    writeFileSync(join(staging, 'database.json'), json);
    writeFileSync(
      join(staging, 'README.txt'),
      [
        'A backup of the Story app, made ' + data.created_at + '.',
        'It holds every chat, character and setting' + (media ? ', plus the pictures and videos.' : ' (pictures and videos were left out).'),
        'It also holds your API keys, so keep it private.',
        '',
        'To restore it: Settings > Backups in the app, or on the server:',
        '  sudo bash /opt/story/deploy/restore.sh <this file>',
        '',
      ].join('\n'),
    );
    const args = ['-czf', partial];
    if (media) args.push(`--exclude=${basename(mediaDir!)}/tts`);
    args.push('-C', staging, 'database.json', 'README.txt');
    if (media) args.push('-C', dirname(mediaDir!), basename(mediaDir!));
    await run('tar', args, { maxBuffer: 10 * MB });
    renameSync(partial, join(backupDir, name));
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(partial, { force: true });
  }
  // Keep only the newest few.
  const all = listBackups(backupDir);
  for (const old of all.slice(opts.keep ?? KEEP)) rmSync(join(backupDir, old.name), { force: true });
  return listBackups(backupDir).find((b) => b.name === name)!;
}

// Puts everything back as it was in the backup. Pictures and videos are swapped in too
// (when the backup has them); the ones from before are kept in "media.old" until the next restore.
export async function restoreBackup(db: Db, file: string, opts: { backupDir: string; mediaDir?: string }) {
  const work = join(opts.backupDir, `.restoring-${randomBytes(4).toString('hex')}`);
  mkdirSync(work, { recursive: true });
  try {
    await run('tar', ['-xzf', file, '-C', work], { maxBuffer: 10 * MB });
    let data: any;
    try {
      data = JSON.parse(readFileSync(join(work, 'database.json'), 'utf8'));
    } catch {
      throw new Error("That file isn't a Story backup.");
    }
    if (data?.app !== 'story' || typeof data.tables !== 'object') throw new Error("That file isn't a Story backup.");

    await db.transaction(async (q) => {
      // Rows go back in any order without tripping over links between tables.
      await q('SET LOCAL session_replication_role = replica');
      for (const t of [...BACKUP_TABLES].reverse()) await q(`DELETE FROM ${t}`);
      for (const t of BACKUP_TABLES) {
        const rows: any[] = Array.isArray(data.tables[t]) ? data.tables[t] : [];
        if (!rows.length) continue;
        // Only columns this version of the app has; newer columns keep their defaults.
        const have = new Set(
          (await q<{ column_name: string }>('SELECT column_name FROM information_schema.columns WHERE table_name = $1', [t])).map(
            (c) => c.column_name,
          ),
        );
        const cols = Object.keys(rows[0]).filter((c) => have.has(c));
        for (let i = 0; i < rows.length; i += 100) {
          const batch = rows.slice(i, i + 100);
          const params: unknown[] = [];
          const values = batch.map((r) => `(${cols.map((c) => (params.push(r[c] ?? null), `$${params.length}`)).join(',')})`);
          await q(`INSERT INTO ${t} (${cols.join(',')}) VALUES ${values.join(',')}`, params);
        }
      }
      // Sign-ins for accounts that aren't in the backup no longer work.
      await q('DELETE FROM sessions WHERE user_id NOT IN (SELECT id FROM users)');
      await q('DELETE FROM push_subscriptions WHERE user_id NOT IN (SELECT id FROM users)');
    });

    const restored = join(work, opts.mediaDir ? basename(opts.mediaDir) : 'media');
    const hadMedia = existsSync(restored);
    if (opts.mediaDir && hadMedia) {
      const old = `${opts.mediaDir}.old`;
      rmSync(old, { recursive: true, force: true });
      if (existsSync(opts.mediaDir)) renameSync(opts.mediaDir, old);
      renameSync(restored, opts.mediaDir);
      mkdirSync(join(opts.mediaDir, 'tts'), { recursive: true });
      // The voice cache doesn't need to come back from the old folder; it's made again as needed.
    }
    return { media: hadMedia };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------- in the app ----------

export function registerBackups(
  app: FastifyInstance,
  db: Db,
  auth: preHandlerHookHandler,
  opts: { backupDir?: string; mediaDir?: string; schedule?: boolean; onRestore?: () => void },
) {
  const dir = opts.backupDir;
  let running: Promise<BackupInfo> | null = null;
  let lastError: string | null = null;
  const links = new Map<string, { name: string; until: number }>();

  // Backups hold everyone's chats, so only the first account (the server's owner) manages them.
  const owner = async () => (await db.query<{ id: string; name: string }>('SELECT id, name FROM users ORDER BY created_at, id LIMIT 1'))[0];
  const isOwner = async (req: any) => (await owner())?.id === req.user?.id;

  function start(kind: BackupKind) {
    if (!dir) throw new Error('Backups need a data folder on the server.');
    if (running) return running;
    running = createBackup(db, { backupDir: dir, mediaDir: opts.mediaDir, kind })
      .then((b) => {
        lastError = null;
        return b;
      })
      .catch((e) => {
        lastError = `The last backup failed: ${e.message}`;
        console.error('backup failed', e);
        throw e;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  // Nightly: a little after 3am (server time), or as soon as possible if the server was off then.
  let timer: NodeJS.Timeout | null = null;
  if (dir && opts.schedule !== false) {
    const check = () => {
      const last = listBackups(dir).find((b) => b.kind !== 'before-restore');
      const age = last ? Date.now() - new Date(last.created_at).getTime() : Infinity;
      const hour = new Date().getHours();
      if ((age > 20 * 3_600_000 && hour >= 3 && hour < 6) || age > 36 * 3_600_000) start('nightly').catch(() => {});
    };
    setTimeout(check, 2 * 60_000).unref();
    timer = setInterval(check, 20 * 60_000);
    timer.unref();
    app.addHook('onClose', async () => {
      if (timer) clearInterval(timer);
      await running?.catch(() => {});
    });
  }

  const find = (name: string) => (dir ? listBackups(dir).find((b) => b.name === name) : undefined);

  app.get('/backups', { preHandler: auth }, async (req) => {
    const o = await owner();
    if (o?.id !== req.user!.id) return { owner: false, ownerName: o?.name ?? '' };
    if (!dir) return { owner: true, available: false, backups: [] };
    return {
      owner: true,
      available: true,
      backups: listBackups(dir),
      running: !!running,
      error: lastError,
      keep: KEEP,
      free: Number.isFinite(freeSpace(dir)) ? freeSpace(dir) : null,
    };
  });

  // Starts a backup; the app checks back until it's finished.
  app.post('/backups', { preHandler: auth }, async (req, reply) => {
    if (!(await isOwner(req))) return reply.code(403).send({ error: 'Only the first account can make backups.' });
    if (!dir) return reply.code(503).send({ error: 'Backups need a data folder on the server.' });
    start('manual').catch(() => {});
    return reply.code(202).send({ running: true });
  });

  // A short-lived link, so the phone's browser can download the file directly.
  app.post('/backups/:name/link', { preHandler: auth }, async (req, reply) => {
    if (!(await isOwner(req))) return reply.code(403).send({ error: 'Only the first account can download backups.' });
    const b = find((req.params as any).name);
    if (!b) return reply.code(404).send({ error: 'not found' });
    const token = randomBytes(24).toString('base64url');
    links.set(token, { name: b.name, until: Date.now() + 5 * 60_000 });
    return { url: `/backups/download/${token}` };
  });

  app.get('/backups/download/:token', async (req, reply) => {
    const now = Date.now();
    for (const [t, l] of links) if (l.until < now) links.delete(t);
    const link = links.get((req.params as any).token);
    const b = link && find(link.name);
    if (!b) return reply.code(404).send({ error: 'This download link has expired. Tap Download again.' });
    return reply
      .header('Content-Type', 'application/gzip')
      .header('Content-Length', b.size)
      .header('Content-Disposition', `attachment; filename="${b.name}"`)
      .header('Cache-Control', 'no-store')
      .send(createReadStream(join(dir!, b.name)));
  });

  app.delete('/backups/:name', { preHandler: auth }, async (req, reply) => {
    if (!(await isOwner(req))) return reply.code(403).send({ error: 'Only the first account can delete backups.' });
    const b = find((req.params as any).name);
    if (!b) return reply.code(404).send({ error: 'not found' });
    rmSync(join(dir!, b.name), { force: true });
    return reply.code(204).send();
  });

  // Puts everything back as it was. Asks for the password, since it replaces everyone's chats.
  app.post('/backups/:name/restore', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ password: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Enter your password to restore.' });
    if (!(await isOwner(req))) return reply.code(403).send({ error: 'Only the first account can restore backups.' });
    const b = find((req.params as any).name);
    if (!b) return reply.code(404).send({ error: 'not found' });
    const me = (await db.query<{ pass_hash: string }>('SELECT pass_hash FROM users WHERE id = $1', [req.user!.id]))[0];
    if (!me || !verifyPassword(body.data.password, me.pass_hash)) return reply.code(403).send({ error: "That password isn't right." });
    await running?.catch(() => {});
    try {
      // First, a copy of how things are now, so this can be undone. It's kept even if it's
      // older than the others, until the next restore.
      const safety = await createBackup(db, { backupDir: dir!, mediaDir: opts.mediaDir, kind: 'before-restore', keep: KEEP + 1 });
      await restoreBackup(db, join(dir!, b.name), { backupDir: dir!, mediaDir: opts.mediaDir });
      opts.onRestore?.();
      return { ok: true, safety: safety.name, media: b.media };
    } catch (e: any) {
      return reply.code(500).send({ error: `The restore didn't work: ${e.message}` });
    }
  });
}
