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

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(str).map((s) => s.trim()).filter(Boolean) : typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];

export function normalizeLorebook(raw: any, fallbackName = 'Imported lorebook'): ImportedLorebook {
  // A whole character card: use its built-in book.
  const book = raw?.data?.character_book ?? raw?.character_book ?? raw;
  const rawEntries = book?.entries;
  const list: any[] = Array.isArray(rawEntries) ? rawEntries : rawEntries && typeof rawEntries === 'object' ? Object.values(rawEntries) : [];
  if (!list.length) throw new Error('no lorebook entries found in this file');
  const entries = list
    .map((e) => {
      const keys = strList(e.keys ?? e.key);
      const title = str(e.name) || str(e.comment) || keys[0] || 'Untitled';
      const enabled = e.enabled !== undefined ? !!e.enabled : !e.disable;
      const priority = Number(e.priority ?? e.insertion_order ?? e.order ?? 0) || 0;
      return { title: title.slice(0, 200), keys, content: str(e.content), always_on: !!e.constant, enabled, priority };
    })
    .filter((e) => e.content.trim());
  if (!entries.length) throw new Error('the lorebook entries are all empty');
  const scan = Number(book?.scan_depth);
  const budgetTokens = Number(book?.token_budget);
  return {
    name: (str(book?.name) || str(raw?.data?.name) || fallbackName).slice(0, 200),
    description: str(book?.description),
    scan_depth: Number.isFinite(scan) && scan > 0 ? Math.min(scan, 50) : undefined,
    // Cards count tokens; roughly 4 characters each.
    budget: Number.isFinite(budgetTokens) && budgetTokens > 0 ? Math.min(budgetTokens * 4, MAX_LORE_CHARS) : undefined,
    entries,
  };
}
