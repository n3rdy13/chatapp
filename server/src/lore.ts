// Lorebooks: notes about the world that only reach the AI when they're relevant.
// Each entry has trigger words; when one appears in the recent messages, the entry is
// added to what the AI sees for that reply. "Always on" entries are always added.

export type LoreLogic = 'and_any' | 'and_all' | 'not_any' | 'not_all';
export type LorePosition = 'before' | 'after' | 'depth';
export type LoreRole = 'system' | 'user' | 'assistant';
export const LORE_LOGICS: LoreLogic[] = ['and_any', 'and_all', 'not_any', 'not_all'];
export const LORE_POSITIONS: LorePosition[] = ['before', 'after', 'depth'];
export const LORE_ROLES: LoreRole[] = ['system', 'user', 'assistant'];

export interface LoreEntry {
  id: string;
  lorebook_id: string;
  title: string;
  // A trigger word can be a pattern written like /dragons?/i.
  keys: string[];
  content: string;
  always_on: boolean;
  enabled: boolean;
  // Higher goes first (and is kept first when there isn't room for everything).
  priority: number;
  // Optional second set of words and how they combine with the first:
  // and_any: also one of them, and_all: also all of them, not_any: none of them, not_all: not all of them.
  secondary_keys?: string[];
  logic?: LoreLogic;
  // Where it goes: before the characters, after them, or in among the messages `depth` from
  // the newest (0 = after the newest), as a message from `role`.
  position?: LorePosition;
  depth?: number;
  role?: LoreRole;
  // Percent chance it's used when it triggers (100 = always).
  probability?: number;
  case_sensitive?: boolean;
  // Off: a word also matches inside longer words ("elf" in "shelf").
  whole_words?: boolean;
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

// Why each entry was or wasn't used (for the lorebook tester).
export interface LoreCheck {
  entry: LoreEntry;
  book: string;
  used: boolean;
  why: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// "/pattern/flags" is a pattern; anything else is a word.
export function keyPattern(key: string): RegExp | 'bad' | null {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(key.trim());
  if (!m) return null;
  try {
    return new RegExp(m[1], [...new Set(m[2].replace(/[^imsu]/g, '') + 'u')].join(''));
  } catch {
    try {
      return new RegExp(m[1], [...new Set(m[2].replace(/[^ims]/g, ''))].join(''));
    } catch {
      return 'bad';
    }
  }
}

// Whole-word, any-case match by default, so "elf" doesn't fire on "shelf".
export function findKey(text: string, key: string, opts: { caseSensitive?: boolean; wholeWords?: boolean } = {}): boolean {
  const k = key.trim();
  if (!k) return false;
  const pattern = keyPattern(k);
  if (pattern === 'bad') return false;
  if (pattern) return pattern.test(text);
  const word = escape(k);
  const body = opts.wholeWords === false ? word : `(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`;
  return new RegExp(body, opts.caseSensitive ? 'u' : 'iu').test(text);
}

export const MAX_LORE_CHARS = 12_000;
// Only this much of the recent messages is searched (keeps patterns quick).
const MAX_SCAN_CHARS = 60_000;

const LOGIC_WORDS: Record<LoreLogic, string> = {
  and_any: 'also needs one of',
  and_all: 'also needs all of',
  not_any: 'is blocked by any of',
  not_all: 'is blocked when all of these appear:',
};

// recent: messages oldest-first. Says what to include, most important first, and why each
// entry was or wasn't used. `random` decides entries with a chance below 100%.
export function checkLore(
  books: Lorebook[],
  entries: LoreEntry[],
  recent: string[],
  random: () => number = Math.random,
): { chosen: ChosenLore[]; checks: LoreCheck[] } {
  const chosen: ChosenLore[] = [];
  const checks: LoreCheck[] = [];
  let total = 0;
  for (const book of books) {
    const depth = Math.max(1, book.scan_depth);
    const scanned = recent.slice(-depth).join('\n').slice(-MAX_SCAN_CHARS);
    const where = `the last ${depth === 1 ? 'message' : `${depth} messages`}`;
    const candidates: ChosenLore[] = [];
    const say = (entry: LoreEntry, used: boolean, why: string) => checks.push({ entry, book: book.name, used, why });
    for (const e of entries) {
      if (e.lorebook_id !== book.id) continue;
      if (!e.enabled) {
        say(e, false, 'It is switched off.');
        continue;
      }
      if (!e.content.trim()) {
        say(e, false, 'It has no text.');
        continue;
      }
      const opts = { caseSensitive: e.case_sensitive, wholeWords: e.whole_words };
      let reason = 'always on';
      if (!e.always_on) {
        const keys = e.keys.filter((k) => k.trim());
        if (!keys.length) {
          say(e, false, 'It has no trigger words and isn\'t always on.');
          continue;
        }
        const bad = keys.filter((k) => keyPattern(k) === 'bad');
        const hit = keys.find((k) => findKey(scanned, k, opts));
        if (!hit) {
          say(e, false, `None of its trigger words are in ${where}${bad.length ? ` (this pattern doesn't work: ${bad[0]})` : ''}.`);
          continue;
        }
        reason = hit;
        const second = (e.secondary_keys ?? []).filter((k) => k.trim());
        if (second.length) {
          const logic = e.logic ?? 'and_any';
          const found = second.filter((k) => findKey(scanned, k, opts));
          const ok =
            logic === 'and_any' ? found.length > 0 : logic === 'and_all' ? found.length === second.length : logic === 'not_any' ? found.length === 0 : found.length < second.length;
          if (!ok) {
            const list = logic === 'not_any' ? found : second;
            say(e, false, `"${hit}" matched, but it ${LOGIC_WORDS[logic]} ${list.join(', ')}.`);
            continue;
          }
          if (found.length && logic.startsWith('and')) reason = `${hit} + ${found.join(', ')}`;
        }
      }
      const chance = Math.max(0, Math.min(100, e.probability ?? 100));
      if (chance < 100 && random() * 100 >= chance) {
        say(e, false, `${reason === 'always on' ? 'It is always on' : `"${reason}" matched`}, but it missed its ${chance}% chance this time.`);
        continue;
      }
      candidates.push({ entry: e, reason });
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
      const why = c.reason === 'always on' ? 'It is always on.' : `"${c.reason}" matched.`;
      if (used + size > book.budget) {
        say(c.entry, false, `${why} But it didn't fit in this book's size budget (${book.budget} characters).`);
        continue;
      }
      if (total + size > MAX_LORE_CHARS) {
        say(c.entry, false, `${why} But there was already as much lore as one reply can take.`);
        continue;
      }
      used += size;
      total += size;
      chosen.push(c);
      say(c.entry, true, why);
    }
  }
  return { chosen, checks };
}

export function chooseLore(books: Lorebook[], entries: LoreEntry[], recent: string[], random?: () => number): ChosenLore[] {
  return checkLore(books, entries, recent, random).chosen;
}

// Puts "in among the messages" notes into a finished prompt: `depth` messages from the newest
// (0 = after the newest). The system message at the top is never passed.
export function insertAtDepth<T extends { role: 'system' | 'user' | 'assistant'; content: string }>(messages: T[], notes: { content: string; depth: number; role: LoreRole }[]): T[] {
  if (!notes.length) return messages;
  const out = [...messages];
  // Deepest first, so each depth counts from the original messages.
  for (const n of [...notes].sort((a, b) => b.depth - a.depth)) {
    const at = Math.max(1, out.length - Math.max(0, n.depth));
    const last = out[out.length - 1];
    // After the newest message: added to it when that's yours (a reply must come after a
    // message of yours), otherwise just before it.
    if (at === out.length && last && last.role === 'user' && n.role !== 'assistant') {
      out[out.length - 1] = { ...last, content: `${last.content}\n\n${n.content}` };
      continue;
    }
    out.splice(at === out.length ? Math.max(1, at - 1) : at, 0, { role: n.role, content: n.content } as T);
  }
  return out;
}

// ---- importing lorebooks made elsewhere ----
// Reads SillyTavern World Info files ({ entries: { "0": {...} } }), the lorebooks built into
// character cards (data.character_book: { entries: [...] }), NovelAI lorebooks, Agnai memory
// books and RisuAI lorebook exports.

export type ImportedEntry = {
  title: string;
  keys: string[];
  content: string;
  always_on: boolean;
  enabled: boolean;
  priority: number;
  secondary_keys: string[];
  logic: LoreLogic;
  position: LorePosition;
  depth: number;
  role: LoreRole;
  probability: number;
  case_sensitive: boolean;
  whole_words: boolean;
};

export interface ImportedLorebook {
  name: string;
  description: string;
  scan_depth?: number;
  budget?: number;
  // Which app it came from, e.g. "SillyTavern World Info".
  format?: string;
  entries: ImportedEntry[];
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
  depth: 100,
} as const;

export const ENTRY_DEFAULTS = {
  secondary_keys: [] as string[],
  logic: 'and_any' as LoreLogic,
  position: 'after' as LorePosition,
  depth: 4,
  role: 'system' as LoreRole,
  probability: 100,
  case_sensitive: false,
  whole_words: true,
};

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(str).map((s) => s.trim()).filter(Boolean) : typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : fallback);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(n)));

// SillyTavern numbers its choices.
const ST_LOGIC: LoreLogic[] = ['and_any', 'not_all', 'not_any', 'and_all'];
const ST_ROLE: LoreRole[] = ['system', 'user', 'assistant'];

function fitKeys(list: string[]) {
  const L = LORE_LIMITS;
  return [...new Set(list.map((k) => k.slice(0, L.keyLength).trim()))].filter(Boolean).slice(0, L.keys);
}

function fitEntry(e: Partial<ImportedEntry> & { content: string }): ImportedEntry {
  const L = LORE_LIMITS;
  const keys = fitKeys(e.keys ?? []);
  return {
    ...ENTRY_DEFAULTS,
    ...e,
    title: (e.title?.trim() || keys[0] || 'Untitled').slice(0, L.title),
    keys,
    secondary_keys: fitKeys(e.secondary_keys ?? []),
    content: e.content.slice(0, L.content),
    always_on: !!e.always_on,
    enabled: e.enabled ?? true,
    priority: clamp(e.priority ?? 0, -L.priority, L.priority),
    depth: clamp(e.depth ?? ENTRY_DEFAULTS.depth, 0, L.depth),
    probability: clamp(e.probability ?? 100, 0, 100),
  };
}

// One entry from SillyTavern World Info or a character card's book.
function tavernEntry(e: any): ImportedEntry {
  const ext = e.extensions && typeof e.extensions === 'object' ? e.extensions : {};
  const logicNo = num(e.selectiveLogic ?? ext.selectiveLogic, 0);
  const posNo = e.position ?? ext.position;
  // World Info: 0 before the characters, 1 after, 4 among the messages. Cards: "before_char" / "after_char".
  const position: LorePosition =
    posNo === 4 || posNo === '4' || ext.position === 4 ? 'depth' : posNo === 0 || posNo === '0' || posNo === 'before_char' ? 'before' : 'after';
  const roleNo = num(e.role ?? ext.role, 0);
  const useChance = e.useProbability ?? ext.useProbability ?? true;
  const caseSensitive = e.caseSensitive ?? e.case_sensitive ?? ext.case_sensitive;
  const whole = e.matchWholeWords ?? ext.match_whole_words;
  return fitEntry({
    title: str(e.name) || str(e.comment),
    keys: strList(e.keys ?? e.key),
    secondary_keys: e.selective === false ? [] : strList(e.secondary_keys ?? e.keysecondary),
    logic: ST_LOGIC[logicNo] ?? 'and_any',
    content: str(e.content),
    always_on: !!e.constant,
    enabled: e.enabled !== undefined ? !!e.enabled : !e.disable,
    priority: num(e.priority ?? e.insertion_order ?? e.order, 0),
    position,
    depth: num(e.depth ?? ext.depth, 4),
    role: ST_ROLE[roleNo] ?? 'system',
    probability: useChance ? num(e.probability ?? ext.probability, 100) : 100,
    case_sensitive: caseSensitive === true,
    whole_words: whole === false ? false : true,
  });
}

// NovelAI: { lorebookVersion, entries: [{ displayName, keys, text, enabled, forceActivation }] }.
function novelAiEntry(e: any): ImportedEntry {
  const order = num(e.contextConfig?.budgetPriority, 400);
  return fitEntry({
    title: str(e.displayName),
    keys: strList(e.keys),
    content: str(e.text),
    always_on: !!e.forceActivation,
    enabled: e.enabled !== false,
    // NovelAI's budget priority runs around 400; kept as is up to our limit.
    priority: order,
    // A key written /like this/ is a pattern in both apps.
  });
}

// Agnai memory books: { kind: "memory", entries: [{ name, entry, keywords, priority, weight, enabled }] }.
function agnaiEntry(e: any): ImportedEntry {
  return fitEntry({
    title: str(e.name),
    keys: strList(e.keywords),
    content: str(e.entry),
    enabled: e.enabled !== false,
    priority: num(e.priority, 0),
  });
}

// RisuAI: { type: "risu", data: [{ key: "a, b", secondkey, content, comment, alwaysActive, selective, insertorder, useRegex }] }.
function risuEntry(e: any): ImportedEntry | null {
  if (e.mode === 'folder') return null;
  const asPattern = (k: string) => (e.useRegex && !/^\/.+\/[a-z]*$/s.test(k) ? `/${k}/i` : k);
  return fitEntry({
    title: str(e.comment),
    keys: strList(e.key).map(asPattern),
    secondary_keys: e.selective ? strList(e.secondkey).map(asPattern) : [],
    logic: 'and_any',
    content: str(e.content),
    always_on: !!e.alwaysActive || e.mode === 'constant',
    enabled: e.disabled !== true,
    priority: num(e.insertorder, 100) - 100,
    probability: e.activationPercent !== undefined ? num(e.activationPercent, 100) : 100,
  });
}

export function normalizeLorebook(raw: any, fallbackName = 'Imported lorebook'): ImportedLorebook {
  const L = LORE_LIMITS;
  let book = raw?.data?.character_book ?? raw?.character_book ?? raw;
  let format = raw?.data?.character_book || raw?.character_book ? 'character card lorebook' : 'SillyTavern World Info';
  let list: any[];
  let read: (e: any) => ImportedEntry | null = tavernEntry;
  if (raw?.kind === 'memory' && Array.isArray(raw?.entries)) {
    format = 'Agnai memory book';
    list = raw.entries;
    read = agnaiEntry;
  } else if (raw?.lorebookVersion !== undefined || (Array.isArray(raw?.entries) && raw.entries.some((e: any) => typeof e?.text === 'string' && e.content === undefined))) {
    format = 'NovelAI lorebook';
    list = raw.entries ?? [];
    read = novelAiEntry;
  } else if (raw?.type === 'risu' || (Array.isArray(raw?.data) && raw.data.some((e: any) => typeof e?.secondkey === 'string' || typeof e?.insertorder === 'number'))) {
    format = 'RisuAI lorebook';
    list = Array.isArray(raw.data) ? raw.data : [];
    read = risuEntry;
    book = raw;
  } else {
    const rawEntries = book?.entries;
    list = Array.isArray(rawEntries) ? rawEntries : rawEntries && typeof rawEntries === 'object' ? Object.values(rawEntries) : [];
  }
  if (!list.length) throw new Error('no lorebook entries found in this file');
  const entries = list
    .map((e) => (e && typeof e === 'object' ? read(e) : null))
    .filter((e): e is ImportedEntry => !!e && !!e.content.trim())
    .slice(0, L.entries);
  if (!entries.length) throw new Error('the lorebook entries are all empty');
  const scan = Math.round(Number(book?.scan_depth ?? raw?.settings?.scanDepth));
  const budgetTokens = Number(book?.token_budget);
  return {
    name: (str(book?.name) || str(raw?.name) || str(raw?.data?.name) || fallbackName).slice(0, L.name),
    description: str(book?.description ?? raw?.description).slice(0, L.description),
    scan_depth: Number.isFinite(scan) && scan > 0 ? Math.min(scan, L.scanDepth) : undefined,
    // Cards count tokens; roughly 4 characters each.
    budget:
      Number.isFinite(budgetTokens) && budgetTokens > 0
        ? Math.max(L.minBudget, Math.min(Math.round(budgetTokens * 4), MAX_LORE_CHARS))
        : undefined,
    format,
    entries,
  };
}

type ExportBook = { name: string; description?: string; scan_depth: number; budget: number };
const full = (e: LoreEntry) => ({ ...ENTRY_DEFAULTS, ...e, secondary_keys: e.secondary_keys ?? [] });

// A lorebook as a SillyTavern World Info file, which most apps read.
export function toWorldInfo(book: ExportBook, entries: LoreEntry[]) {
  return {
    name: book.name,
    description: book.description ?? '',
    scan_depth: book.scan_depth,
    token_budget: Math.round(book.budget / 4),
    recursive_scanning: false,
    extensions: {},
    entries: Object.fromEntries(
      entries.map(full).map((e, uid) => [
        String(uid),
        {
          uid,
          key: e.keys,
          keysecondary: e.secondary_keys,
          comment: e.title,
          content: e.content,
          constant: e.always_on,
          selective: e.secondary_keys.length > 0,
          selectiveLogic: ST_LOGIC.indexOf(e.logic),
          order: e.priority,
          position: e.position === 'before' ? 0 : e.position === 'depth' ? 4 : 1,
          depth: e.depth,
          role: ST_ROLE.indexOf(e.role),
          disable: !e.enabled,
          probability: e.probability,
          useProbability: true,
          caseSensitive: e.case_sensitive,
          matchWholeWords: e.whole_words,
        },
      ]),
    ),
  };
}

// The lorebook inside a character card (V2/V3 "character_book" entries).
export function toCardEntry(entry: LoreEntry, id: number) {
  const e = full(entry);
  return {
    id,
    keys: e.keys,
    content: e.content,
    extensions: {
      position: e.position === 'before' ? 0 : e.position === 'depth' ? 4 : 1,
      depth: e.depth,
      role: ST_ROLE.indexOf(e.role),
      probability: e.probability,
      useProbability: true,
      selectiveLogic: ST_LOGIC.indexOf(e.logic),
      match_whole_words: e.whole_words,
    },
    enabled: e.enabled,
    insertion_order: e.priority,
    priority: e.priority,
    constant: e.always_on,
    name: e.title,
    comment: e.title,
    selective: e.secondary_keys.length > 0,
    secondary_keys: e.secondary_keys,
    case_sensitive: e.case_sensitive,
    position: e.position === 'before' ? 'before_char' : 'after_char',
  };
}

// NovelAI's lorebook file. It has no second words, positions or chances, so those are left out.
export function toNovelAI(book: ExportBook, entries: LoreEntry[]) {
  return {
    lorebookVersion: 5,
    entries: entries.map(full).map((e) => ({
      text: e.content,
      contextConfig: { prefix: '', suffix: '\n', tokenBudget: 1, reservedTokens: 0, budgetPriority: e.priority, trimDirection: 'trimBottom', insertionType: 'newline', maximumTrimType: 'sentence', insertionPosition: -1 },
      lastUpdatedAt: Date.now(),
      displayName: e.title,
      keys: e.keys,
      searchRange: book.scan_depth * 1000,
      enabled: e.enabled,
      forceActivation: e.always_on,
      keyRelative: false,
      nonStoryActivatable: false,
      category: '',
      loreBiasGroups: [],
    })),
    settings: { orderByKeyLocations: false },
    categories: [],
    order: [],
  };
}

// Agnai's memory book.
export function toAgnai(book: ExportBook, entries: LoreEntry[]) {
  return {
    kind: 'memory',
    name: book.name,
    description: book.description ?? '',
    entries: entries.map(full).map((e) => ({
      name: e.title,
      entry: e.content,
      keywords: e.keys,
      priority: e.priority,
      weight: e.always_on ? 100 : 1,
      enabled: e.enabled,
    })),
  };
}
