// Long chats: how much of a chat's history fits in each reply, and which older part is
// covered by a summary instead. Pure functions; app.ts and history.ts do the database work.

// Tokens are about 3.5 characters of English. A rough count is enough: the budget keeps a
// safety margin, and the model's real count is never more than a little above this.
export const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);
// Each message also carries a name in front, device tags and the wrapping the API adds.
export const messageTokens = (text: string) => estimateTokens(text) + 8;

// When OpenRouter doesn't list a model's context length (or the list can't be loaded).
export const FALLBACK_CONTEXT = 32_000;

// "Chat history sent" in Settings › Replies: the most history (plus its summary) sent with
// each reply, in tokens. Less is faster and cheaper; the summary and memory keep the thread.
export const HISTORY_CAPS: Record<string, number> = {
  short: 12_000,
  '': 32_000, // Standard
  long: 64_000,
  max: Number.POSITIVE_INFINITY, // as much as the model takes
};

// Room kept for a summary of the older messages.
export const SUMMARY_TOKENS = 1_800;
// The newest messages are always sent, however long they are.
export const MIN_RECENT = 2;
// A summary is never used if it would leave fewer raw messages than this after it.
export const MIN_RAW_AFTER_SUMMARY = 4;
// The summary is brought forward once the raw messages fill this much of their room, and then
// covers enough that they fill only `REFRESH_TO`, so it's redone every so often, not every reply.
export const REFRESH_AT = 0.85;
export const REFRESH_TO = 0.5;

// The smallest context among the models a chat may use (any of them can end up answering).
export function contextOf(models: string[], known: Map<string, number>): number {
  if (!models.length) return FALLBACK_CONTEXT;
  return Math.min(...models.map((m) => (known.get(m) ?? 0) > 0 ? known.get(m)! : FALLBACK_CONTEXT));
}

// Tokens available for history (summary included): the model's context less the reply, a
// safety margin and everything else in the prompt, and never more than the setting allows.
export function historyBudget(context: number, fixedTokens: number, cap = HISTORY_CAPS['']): number {
  const reply = Math.min(8_000, Math.max(1_000, Math.round(context * 0.15)));
  const margin = Math.round(context * 0.05) + 500;
  return Math.max(0, Math.min(cap, context - reply - margin - fixedTokens));
}

export interface HistoryPlan {
  // Send path.slice(start); everything before it is left out.
  start: number;
  // The summary sent in place of what's left out (null: none, or everything fits).
  summary: { id: string; content: string; upto: number } | null;
  // Some older messages are neither sent nor in the summary (it needs bringing forward).
  gap: boolean;
  budget: number;
}

// Which part of the path to send. `costs` are the messages' token counts (0 for skipped ones);
// `summaries` are the ones whose last message is on this path, with that message's index.
export function planHistory(
  costs: number[],
  budget: number,
  summaries: { id: string; content: string; upto: number }[],
): HistoryPlan {
  const n = costs.length;
  const total = costs.reduce((a, b) => a + b, 0);
  if (total <= budget) return { start: 0, summary: null, gap: false, budget };
  // The newest summary that still leaves a few raw messages after it.
  const usable = summaries.filter((s) => s.upto >= 0 && s.upto <= n - 1 - MIN_RAW_AFTER_SUMMARY).sort((a, b) => b.upto - a.upto);
  const summary = usable[0] ?? null;
  const room = budget - (summary ? estimateTokens(summary.content) : 0);
  const from = summary ? summary.upto + 1 : 0;
  // Fill from the newest back.
  let start = n;
  let used = 0;
  while (start > from && used + costs[start - 1] <= room) used += costs[--start];
  start = Math.min(start, Math.max(0, n - MIN_RECENT));
  return { start, summary, gap: start > from, budget };
}

// After a reply: whether the summary should be brought forward, and up to which message index.
// Returns null when the raw messages still have room.
export function refreshTarget(costs: number[], budget: number, currentUpto: number): number | null {
  const n = costs.length;
  const total = costs.reduce((a, b) => a + b, 0);
  if (total <= budget * REFRESH_AT) return null;
  const room = Math.max(0, budget - SUMMARY_TOKENS);
  const raw = costs.slice(currentUpto + 1).reduce((a, b) => a + b, 0);
  if (raw <= room * REFRESH_AT) return null;
  // Keep the newest messages raw until they fill REFRESH_TO of the room; summarize the rest.
  let keepFrom = n;
  let used = 0;
  while (keepFrom > 0 && used + costs[keepFrom - 1] <= room * REFRESH_TO) used += costs[--keepFrom];
  const target = Math.min(keepFrom - 1, n - 1 - MIN_RAW_AFTER_SUMMARY);
  return target > currentUpto ? target : null;
}

// Splits messages into pieces of at most `maxTokens` each (one long message stays whole).
export function chunkByTokens<T>(items: T[], cost: (t: T) => number, maxTokens: number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let used = 0;
  for (const it of items) {
    const c = cost(it);
    if (cur.length && used + c > maxTokens) {
      out.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(it);
    used += c;
  }
  if (cur.length) out.push(cur);
  return out;
}
