// Notifications on your phone (web push), for when the app isn't open:
//  - in a chat you play together, when the other person writes or the AI's reply is ready
//  - when a video you asked for is ready
//  - when the chapters you asked a story to write by itself are done
// Nothing is sent about a chat you're looking at right now. Adult chats never show their
// text on the lock screen.
//
// Each phone (or browser) that turns notifications on is saved as a subscription. The server
// signs its messages with its own key pair (made once and kept in the settings table).

import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import webpush from 'web-push';
import { z } from 'zod';
import type { Db } from './db.js';
import { newId } from './db.js';

export type PushKind = 'together' | 'videos' | 'stories';
const COLUMN: Record<PushKind, string> = { together: 'notify_together', videos: 'notify_videos', stories: 'notify_stories' };

export interface PushMessage {
  title: string;
  body: string;
  // Opened when the notification is tapped, e.g. "#/chats/abc".
  url: string;
  // Notifications with the same tag replace each other (one per chat).
  tag: string;
}

export interface PushTarget {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export type PushSender = (
  target: PushTarget,
  payload: string,
  vapid: { subject: string; publicKey: string; privateKey: string },
) => Promise<void>;

const defaultSender: PushSender = async (target, payload, vapid) => {
  await webpush.sendNotification(target, payload, { vapidDetails: vapid, TTL: 6 * 3600, urgency: 'high' });
};

export const preview = (text: string, max = 140) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const subscriptionBody = z.object({
  subscription: z.object({
    endpoint: z.string().url().max(2000),
    keys: z.object({ p256dh: z.string().min(1).max(500), auth: z.string().min(1).max(500) }),
  }),
  together: z.boolean().default(true),
  videos: z.boolean().default(true),
  stories: z.boolean().default(true),
});

export function registerPush(app: FastifyInstance, db: Db, auth: preHandlerHookHandler, opts: { sender?: PushSender }) {
  const send = opts.sender ?? defaultSender;

  async function vapid() {
    const row = (await db.query<{ value: string }>("SELECT value FROM settings WHERE key = 'push:vapid'"))[0];
    if (row) return JSON.parse(row.value) as { publicKey: string; privateKey: string; subject: string };
    const keys = webpush.generateVAPIDKeys();
    const value = { ...keys, subject: 'https://localhost' };
    await db.query("INSERT INTO settings (key, value) VALUES ('push:vapid', $1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(value)]);
    return JSON.parse((await db.query<{ value: string }>("SELECT value FROM settings WHERE key = 'push:vapid'"))[0].value);
  }

  // The push services want to know which site is sending: the app's own address.
  async function rememberSite(host: string | undefined) {
    if (!host || /^(localhost|127\.|\[::1\])/.test(host)) return;
    const v = await vapid();
    const subject = `https://${host.replace(/:\d+$/, '')}`;
    if (v.subject !== subject) {
      await db.query("UPDATE settings SET value = $1, updated_at = now() WHERE key = 'push:vapid'", [JSON.stringify({ ...v, subject })]);
    }
  }

  async function deliver(rows: any[], message: PushMessage) {
    if (!rows.length) return;
    const v = await vapid();
    const payload = JSON.stringify(message);
    await Promise.all(
      rows.map(async (s) => {
        try {
          await send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, v);
        } catch (e: any) {
          // The phone turned notifications off or the app was removed: forget it.
          if (e?.statusCode === 404 || e?.statusCode === 410) {
            await db.query('DELETE FROM push_subscriptions WHERE id = $1', [s.id]);
          } else {
            console.error('push failed', e?.statusCode ?? '', e?.body ?? e?.message ?? e);
          }
        }
      }),
    );
  }

  // Sends to everyone listed who wants this kind of notification. Never throws.
  async function notify(userIds: string[], kind: PushKind, message: PushMessage) {
    if (!userIds.length) return;
    try {
      const rows = await db.query<any>(`SELECT * FROM push_subscriptions WHERE user_id = ANY($1) AND ${COLUMN[kind]}`, [userIds]);
      await deliver(rows, message);
    } catch (e) {
      console.error('notify failed', e);
    }
  }

  app.get('/push/key', { preHandler: auth }, async () => ({ publicKey: (await vapid()).publicKey }));

  // This phone's notification settings (by its subscription address).
  app.post('/push/status', { preHandler: auth }, async (req) => {
    const endpoint = z.object({ endpoint: z.string() }).safeParse(req.body).data?.endpoint ?? '';
    const row = (await db.query<any>('SELECT * FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, req.user!.id]))[0];
    return row ? { on: true, together: row.notify_together, videos: row.notify_videos, stories: row.notify_stories } : { on: false };
  });

  // Turn notifications on for this phone, or change which ones it gets.
  app.put('/push/subscription', { preHandler: auth }, async (req, reply) => {
    const body = subscriptionBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid subscription' });
    const { subscription: s, together, videos, stories } = body.data;
    await rememberSite(req.headers.host);
    await db.query(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, notify_together, notify_videos, notify_stories)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
         notify_together = EXCLUDED.notify_together, notify_videos = EXCLUDED.notify_videos, notify_stories = EXCLUDED.notify_stories`,
      [newId(), req.user!.id, s.endpoint, s.keys.p256dh, s.keys.auth, together, videos, stories],
    );
    return { on: true, together, videos, stories };
  });

  app.delete('/push/subscription', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ endpoint: z.string() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid body' });
    await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [body.data.endpoint, req.user!.id]);
    return reply.code(204).send();
  });

  app.post('/push/test', { preHandler: auth }, async (req, reply) => {
    const endpoint = z.object({ endpoint: z.string() }).safeParse(req.body).data?.endpoint ?? '';
    const rows = await db.query<any>('SELECT * FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, req.user!.id]);
    if (!rows.length) return reply.code(404).send({ error: 'Notifications are not on for this device.' });
    await deliver(rows, { title: 'Story', body: 'Notifications are working.', url: '#/settings', tag: 'test' });
    return { ok: true };
  });

  return { notify };
}
