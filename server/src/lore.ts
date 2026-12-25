// Lorebooks: notes about the world that only reach the AI when they're relevant.
// Each entry has trigger words; when one appears in the recent messages, the entry is
// added to what the AI sees for that reply. "Always on" entries are always added.

export interface LoreEntry {
  id: string;
  lorebook_id: string;
  title: string;
  keys: string[];
  content: string;
  always_on: boolean;
  enabled: boolean;
  priority: number;
}

export interface Lorebook {
  id: string;
  name: string;
  scan_depth: number; // how many recent messages to look through
  budget: number; // most characters of this book's notes per reply
}

export interface ChosenLore {
  entry: LoreEntry;
  reason: 'always on' | string; // the trigger word that matched
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Whole-word, any-case match, so "elf" doesn't fire on "shelf".
export function findKey(text: string, key: string): boolean {
  const k = key.trim();
  if (!k) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(k)}(?![\\p{L}\\p{N}])`, 'iu').test(text);
}

export const MAX_LORE_CHARS = 12_000;

// recent: messages oldest-first. Returns the notes to include, most important first.
export function chooseLore(books: Lorebook[], entries: LoreEntry[], recent: string[]): ChosenLore[] {
  const out: ChosenLore[] = [];
  let total = 0;
  for (const book of books) {
    const scanned = recent.slice(-Math.max(1, book.scan_depth)).join('\n');
    const candidates: ChosenLore[] = [];
    for (const e of entries) {
      if (e.lorebook_id !== book.id || !e.enabled || !e.content.trim()) continue;
      if (e.always_on) {
        candidates.push({ entry: e, reason: 'always on' });
        continue;
      }
      const hit = e.keys.find((k) => findKey(scanned, k));
      if (hit) candidates.push({ entry: e, reason: hit });
    }
    // Always-on first, then higher priority, then title.
    candidates.sort(
      (a, b) =>
        Number(b.entry.always_on) - Number(a.entry.always_on) ||
        b.entry.priority - a.entry.priority ||
        a.entry.title.localeCompare(b.entry.title),
    );
    let used = 0;
    for (const c of candidates) {
      const size = c.entry.content.length;
      if (used + size > book.budget || total + size > MAX_LORE_CHARS) continue;
      used += size;
      total += size;
      out.push(c);
    }
  }
  return out;
}

// ---- importing lorebooks made elsewhere ----
// Reads SillyTavern World Info files ({ entries: { "0": {...} } }) and the lorebooks built
// into character cards (data.character_book: { entries: [...] }).

export interface ImportedLorebook {
  name: string;
  description: string;
  scan_depth?: number;
  budget?: number;
  entries: { title: string; keys: string[]; content: string; always_on: boolean; enabled: boolean; priority: number }[];
}

// What a saved lorebook may hold (library.ts checks these on save). Imports are fitted
// to them, so a book that imports can always be saved.
export const LORE_LIMITS = {
  name: 200,
  description: 5000,
  title: 200,
  content: 20_000,
  keys: 50,
  keyLength: 100,
  priority: 1000,
  entries: 2000,
  scanDepth: 50,
  minBudget: 200,
} as const;

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(str).map((s) => s.trim()).filter(Boolean) : typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];

export function normalizeLorebook(raw: any, fallbackName = 'Imported lorebook'): ImportedLorebook {
  // A whole character card: use its built-in book.
  const book = raw?.data?.character_book ?? raw?.character_book ?? raw;
  const rawEntries = book?.entries;
  const list: any[] = Array.isArray(rawEntries) ? rawEntries : rawEntries && typeof rawEntries === 'object' ? Object.values(rawEntries) : [];
  if (!list.length) throw new Error('no lorebook entries found in this file');
  const L = LORE_LIMITS;
  const entries = list
    .map((e) => {
      const keys = [...new Set(strList(e.keys ?? e.key).map((k) => k.slice(0, L.keyLength).trim()))].filter(Boolean).slice(0, L.keys);
      const title = str(e.name) || str(e.comment) || keys[0] || 'Untitled';
      const enabled = e.enabled !== undefined ? !!e.enabled : !e.disable;
      const order = Math.round(Number(e.priority ?? e.insertion_order ?? e.order ?? 0) || 0);
      const priority = Math.max(-L.priority, Math.min(L.priority, order));
      return { title: title.slice(0, L.title), keys, content: str(e.content).slice(0, L.content), always_on: !!e.constant, enabled, priority };
    })
    .filter((e) => e.content.trim())
    .slice(0, L.entries);
  if (!entries.length) throw new Error('the lorebook entries are all empty');
  const scan = Math.round(Number(book?.scan_depth));
  const budgetTokens = Number(book?.token_budget);
  return {
    name: (str(book?.name) || str(raw?.data?.name) || fallbackName).slice(0, L.name),
    description: str(book?.description).slice(0, L.description),
    scan_depth: Number.isFinite(scan) && scan > 0 ? Math.min(scan, L.scanDepth) : undefined,
    // Cards count tokens; roughly 4 characters each.
    budget:
      Number.isFinite(budgetTokens) && budgetTokens > 0
        ? Math.max(L.minBudget, Math.min(Math.round(budgetTokens * 4), MAX_LORE_CHARS))
        : undefined,
    entries,
  };
}

// A lorebook as a SillyTavern World Info file, which most apps read.
export function toWorldInfo(book: { name: string; description?: string; scan_depth: number; budget: number }, entries: LoreEntry[]) {
  return {
    name: book.name,
    description: book.description ?? '',
    scan_depth: book.scan_depth,
    token_budget: Math.round(book.budget / 4),
    recursive_scanning: false,
    extensions: {},
    entries: Object.fromEntries(
      entries.map((e, uid) => [
        String(uid),
        {
          uid,
          key: e.keys,
          keysecondary: [],
          comment: e.title,
          content: e.content,
          constant: e.always_on,
          selective: false,
          order: e.priority,
          position: 0,
          disable: !e.enabled,
          probability: 100,
          useProbability: true,
          depth: 4,
        },
      ]),
    ),
  };
}
