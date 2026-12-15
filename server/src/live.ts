// Live updates for chats you play together: when one of you sends a message, the AI's
// reply appears on the other phone as it's written, plus "is typing…" and who's here.
//
// Each open chat screen keeps one stream open (GET /chats/:id/live). Events are small hints;
// on "changed" the app simply reloads the chat.

import type { ServerResponse } from 'node:http';

// Headers for every server-sent-events stream. no-transform and X-Accel-Buffering keep
// proxies from holding pieces back to compress or buffer them.
export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

// Sends a comment line every `ms` so a quiet stream isn't closed by the phone or a proxy
// (iOS gives up on a connection that's silent for about a minute). Returns a stop function.
export function keepAlive(res: ServerResponse, ms = Number(process.env.KEEPALIVE_MS ?? 15_000)): () => void {
  const timer = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': keep-alive\n\n');
  }, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

export interface LiveEvent {
  type: 'changed' | 'streaming' | 'typing' | 'presence' | 'deleted' | 'left';
  [key: string]: unknown;
}

interface Subscriber {
  userId: string;
  name: string;
  clientId: string;
  send: (e: LiveEvent) => void;
}

export class LiveHub {
  private rooms = new Map<string, Set<Subscriber>>();
  private closers = new Set<() => void>();

  // Open streams are ended when the server stops, so restarts don't wait for them.
  track(close: () => void): () => void {
    this.closers.add(close);
    return () => this.closers.delete(close);
  }

  closeAll() {
    for (const c of [...this.closers]) c();
    this.closers.clear();
  }

  join(chatId: string, sub: Subscriber): () => void {
    let room = this.rooms.get(chatId);
    if (!room) this.rooms.set(chatId, (room = new Set()));
    room.add(sub);
    this.presence(chatId);
    return () => {
      room!.delete(sub);
      if (!room!.size) this.rooms.delete(chatId);
      else this.presence(chatId);
    };
  }

  // Sends to everyone in the chat except the screen that caused it (it already knows).
  emit(chatId: string, event: LiveEvent, exceptClient?: string) {
    for (const sub of this.rooms.get(chatId) ?? []) {
      if (exceptClient && sub.clientId === exceptClient) continue;
      try {
        sub.send(event);
      } catch {
        // a closed connection; it leaves on its own
      }
    }
  }

  // Who has this chat open right now.
  present(chatId: string): Set<string> {
    return new Set([...(this.rooms.get(chatId) ?? [])].map((s) => s.userId));
  }

  private presence(chatId: string) {
    const users = new Map<string, string>();
    for (const s of this.rooms.get(chatId) ?? []) users.set(s.userId, s.name);
    this.emit(chatId, { type: 'presence', users: [...users].map(([id, name]) => ({ id, name })) });
  }
}

// One reply at a time per chat, so two people sending at once don't split the story in two:
// the second message waits and then follows the first reply.
export class ChatLocks {
  private tails = new Map<string, Promise<void>>();

  async run<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.tails.get(chatId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = before.then(() => mine);
    this.tails.set(chatId, tail);
    await before;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(chatId) === tail) this.tails.delete(chatId);
    }
  }
}
