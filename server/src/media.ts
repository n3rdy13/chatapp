// Videos and read-aloud audio are played straight from the server by address, with seeking
// (Range), instead of being downloaded whole into the page and played from memory.
//
// Why: the iPhone's web view plays media from in-memory "blob:" addresses badly. The video
// box stayed empty, and after a video or a read-aloud reply the whole app could stop loading
// anything until it was closed and opened again.
//
// A <video> or <audio> element can't send the login header, so the app first asks (with its
// login) for a short-lived signed address. The signature covers what the file is and when the
// address stops working; the checks on who may see it happen when the address is made.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { FastifyReply, FastifyRequest } from 'fastify';

// A new secret each time the server starts: old addresses simply stop working, and the app
// asks for new ones.
const SECRET = randomBytes(32);

// How long a signed address works. The app asks again when one runs out.
export const LINK_MS = 2 * 60 * 60_000;

const sign = (kind: string, id: string, until: number) =>
  createHmac('sha256', SECRET).update(`${kind}\n${id}\n${until}`).digest('base64url');

// "/media/video/abc?until=…&sig=…"
export function signedPath(kind: 'video' | 'tts', id: string, now = Date.now()): string {
  const until = now + LINK_MS;
  return `/media/${kind}/${encodeURIComponent(id)}?until=${until}&sig=${sign(kind, id, until)}`;
}

export function checkSigned(kind: string, id: string, query: unknown, now = Date.now()): boolean {
  const q = (query ?? {}) as Record<string, unknown>;
  const until = Number(q.until);
  const sig = typeof q.sig === 'string' ? q.sig : '';
  if (!Number.isFinite(until) || until < now || until > now + LINK_MS + 60_000 || !sig) return false;
  const want = Buffer.from(sign(kind, id, until));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

// Sends a file, honouring a Range request (the iPhone always asks for ranges when playing).
export function sendFile(req: FastifyRequest, reply: FastifyReply, path: string, mime: string) {
  if (!existsSync(path)) return reply.code(404).send({ error: 'not found' });
  const size = statSync(path).size;
  reply.header('Content-Type', mime).header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, max-age=3600');
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) return reply.code(416).header('Content-Range', `bytes */${size}`).send();
    return reply
      .code(206)
      .header('Content-Range', `bytes ${start}-${end}/${size}`)
      .header('Content-Length', end - start + 1)
      .send(createReadStream(path, { start, end }));
  }
  return reply.header('Content-Length', size).send(createReadStream(path));
}
