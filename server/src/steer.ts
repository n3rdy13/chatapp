import { z } from 'zod';
import type { ChatMsg } from './prompt.js';

// Steering one reply: how long, how fast, what tone, avoid repeating, your own words for this
// reply only, and a start the reply must begin with ("prefill"). Nothing here is saved with
// the chat; it changes only the reply being written.

export const LENGTHS = { short: 'Keep this reply short: one or two brief paragraphs.', medium: 'Keep this reply to a medium length: about three paragraphs.', long: 'Make this reply long and detailed: five paragraphs or more.' } as const;
const MAX_TOKENS = { short: 450, medium: 1000, long: undefined } as const;
const PACES = { slower: 'Slow the pace: stay in this moment, with more detail and feeling, and don\'t skip ahead.', faster: 'Speed up the pace: move the scene along and get to the next important moment.' } as const;

export const steerSchema = z
  .object({
    length: z.enum(['short', 'medium', 'long']).optional(),
    pace: z.enum(['slower', 'faster']).optional(),
    tone: z.string().trim().max(60).optional(),
    // Avoid repeating words, phrases and openings from earlier replies.
    fresh: z.boolean().optional(),
    instruction: z.string().trim().max(2000).optional(),
    prefill: z.string().max(2000).optional(),
  })
  .strict();
export type Steer = z.infer<typeof steerSchema>;

export interface SteerExtras {
  // How earlier versions of this reply began, so a new one comes out different.
  avoid?: string[];
  // The chat's current course-correction note.
  courseNote?: string;
  // Continuing a reply: its words so far.
  continueFrom?: string;
}

// The directions for this reply, as one out-of-character note.
export function directions(steer: Steer): string[] {
  const out: string[] = [];
  if (steer.length) out.push(LENGTHS[steer.length]);
  if (steer.pace) out.push(PACES[steer.pace]);
  if (steer.tone) out.push(`Give this reply a ${steer.tone} tone.`);
  if (steer.fresh) out.push('Avoid repeating words, phrases, openings or sentence shapes you have already used in this story.');
  if (steer.instruction) out.push(steer.instruction);
  return out;
}

// The prompt with this reply's steering added. Returns the messages and the token cap.
export function applySteer(messages: ChatMsg[], steer: Steer = {}, extras: SteerExtras = {}): { messages: ChatMsg[]; maxTokens?: number } {
  const out = messages.map((m) => ({ ...m }));
  const system = out[0]?.role === 'system' ? out[0] : null;
  if (system && extras.courseNote?.trim()) {
    system.content += `\n\n## Keep the story on course\nNotes from a look back over the recent replies. Follow them quietly; never mention them.\n${extras.courseNote.trim()}`;
  }
  const avoid = (extras.avoid ?? []).map((a) => a.trim()).filter(Boolean);
  if (system && avoid.length) {
    system.content += `\n\n## Write a new version\nThis reply has been written before. Earlier versions began like this:\n${avoid
      .map((a) => `- "${a}"`)
      .join('\n')}\nWrite a genuinely different version: start differently, and take the moment in a different direction.`;
  }
  const notes = directions(steer);
  if (extras.continueFrom !== undefined) {
    // The reply so far, then a request to carry on from exactly where it stopped.
    out.push({ role: 'assistant', content: extras.continueFrom });
    notes.unshift('Continue your last reply from exactly where it stopped, mid-sentence if need be. Write only the continuation: never repeat what is already written.');
  }
  if (notes.length) {
    const note = `((For this reply only: ${notes.join(' ')}))`;
    const last = out[out.length - 1];
    if (last && last.role === 'user') last.content += `\n\n${note}`;
    else out.push({ role: 'user', content: note });
  }
  // A start the reply must begin with: sent as the start of the AI's answer.
  if (steer.prefill?.trim() && extras.continueFrom === undefined) out.push({ role: 'assistant', content: steer.prefill });
  return { messages: out, maxTokens: steer.length ? MAX_TOKENS[steer.length] : undefined };
}

// How a reply begins, for "write a new version" (the first sentence or so).
export function openingOf(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > 60 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

// Joins a continuation onto a reply, with a space between words when needed.
export function joinContinuation(base: string, more: string): string {
  if (!more) return base;
  if (/\s$/.test(base) || /^[\s,.;:!?…)\]"'”’]/.test(more)) return base + more;
  return `${base} ${more}`;
}
