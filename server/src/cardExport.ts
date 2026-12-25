import { isPng, placeholderPng, writePngText } from './png.js';
import type { LoreEntry } from './lore.js';

// Writes a character back out as a standard card that other apps read:
//   - JSON: a Tavern V2 card, with the old V1 fields copied to the top level for older apps
//   - PNG: the portrait with both a "chara" (V2) and a "ccv3" (V3) chunk
// Fields this app doesn't use, kept from the card it was imported from, go back out too.
// This app's own extra fields travel in data.extensions.stories, and are also written into
// the description so other apps still see them.

export interface ExportCharacter {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  first_message: string;
  example_dialogue: string;
  system_prompt: string;
  appearance: string;
  speech_style: string;
  background: string;
  rules: string;
  alternate_greetings: string[];
  creator: string;
  creator_notes: string;
  card_original: string | null;
  created_at?: string | Date;
  updated_at?: string | Date;
}

export interface ExportBook {
  name: string;
  scan_depth: number;
  budget: number;
  entries: LoreEntry[];
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const seconds = (d: string | Date | undefined) => (d ? Math.floor(new Date(d).getTime() / 1000) : Math.floor(Date.now() / 1000));

// The description other apps see: the description, plus this app's extra fields as sections.
export function combinedDescription(c: ExportCharacter): string {
  const parts = [c.description.trim()];
  if (c.appearance.trim()) parts.push(`Appearance: ${c.appearance.trim()}`);
  if (c.background.trim()) parts.push(`Background: ${c.background.trim()}`);
  if (c.speech_style.trim()) parts.push(`Speech style: ${c.speech_style.trim()}`);
  if (c.rules.trim()) parts.push(`Behavior rules: ${c.rules.trim()}`);
  return parts.filter(Boolean).join('\n\n');
}

function characterBook(c: ExportCharacter, books: ExportBook[]) {
  const entries = books.flatMap((b) => b.entries);
  if (!entries.length) return undefined;
  let n = 0;
  return {
    name: books.length === 1 ? books[0].name : `${c.name}'s lorebook`,
    scan_depth: Math.max(...books.map((b) => b.scan_depth)),
    token_budget: Math.round(books.reduce((s, b) => s + b.budget, 0) / 4),
    recursive_scanning: false,
    extensions: {},
    entries: entries.map((e) => ({
      id: n++,
      keys: e.keys,
      content: e.content,
      extensions: {},
      enabled: e.enabled,
      insertion_order: e.priority,
      priority: e.priority,
      constant: e.always_on,
      name: e.title,
      comment: e.title,
      selective: false,
      secondary_keys: [],
      case_sensitive: false,
      position: 'before_char',
    })),
  };
}

// The card's data block (V2 and V3 share almost all of it).
function dataBlock(c: ExportCharacter, books: ExportBook[], tags: string[]) {
  let original: any = null;
  try {
    const kept = c.card_original ? JSON.parse(c.card_original) : null;
    if (kept?.format === 'tavern' && kept.card && typeof kept.card === 'object') original = kept.card;
  } catch {
    // a damaged copy: export without it
  }
  const base: any = original?.data && typeof original.data === 'object' ? clone(original.data) : {};
  const ext = base.extensions && typeof base.extensions === 'object' ? base.extensions : {};
  const book = characterBook(c, books);
  const data: any = {
    ...base,
    name: c.name,
    description: combinedDescription(c),
    personality: c.personality,
    scenario: c.scenario,
    first_mes: c.first_message,
    mes_example: c.example_dialogue,
    creator_notes: c.creator_notes,
    system_prompt: c.system_prompt,
    post_history_instructions: typeof base.post_history_instructions === 'string' ? base.post_history_instructions : '',
    alternate_greetings: c.alternate_greetings,
    tags,
    creator: c.creator,
    character_version: typeof base.character_version === 'string' ? base.character_version : '',
    extensions: {
      ...ext,
      stories: {
        description: c.description,
        appearance: c.appearance,
        background: c.background,
        speech_style: c.speech_style,
        rules: c.rules,
      },
    },
  };
  if (book) data.character_book = book;
  else delete data.character_book;
  return { data, original };
}

export function cardV2(c: ExportCharacter, books: ExportBook[], tags: string[]) {
  const { data, original } = dataBlock(c, books, tags);
  // V3-only fields stay out of the V2 card.
  for (const k of ['assets', 'nickname', 'creator_notes_multilingual', 'source', 'group_only_greetings', 'creation_date', 'modification_date']) delete data[k];
  const top = original && typeof original === 'object' ? clone(original) : {};
  delete top.data;
  return {
    ...top,
    // The old V1 fields, for apps that only read those.
    name: data.name,
    description: data.description,
    personality: data.personality,
    scenario: data.scenario,
    first_mes: data.first_mes,
    mes_example: data.mes_example,
    creatorcomment: data.creator_notes,
    tags: data.tags,
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data,
  };
}

export function cardV3(c: ExportCharacter, books: ExportBook[], tags: string[]) {
  const { data } = dataBlock(c, books, tags);
  data.group_only_greetings = Array.isArray(data.group_only_greetings) ? data.group_only_greetings : [];
  data.assets = Array.isArray(data.assets) && data.assets.length ? data.assets : [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }];
  data.creation_date = typeof data.creation_date === 'number' ? data.creation_date : seconds(c.created_at);
  data.modification_date = seconds(c.updated_at);
  return { spec: 'chara_card_v3', spec_version: '3.0', data };
}

// A PNG card: the portrait when it's a PNG, otherwise a plain picture.
export function cardPng(c: ExportCharacter, books: ExportBook[], tags: string[], portrait: Buffer | null): Buffer {
  const picture = portrait && isPng(portrait) ? portrait : placeholderPng(c.name);
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
  return writePngText(picture, { chara: b64(cardV2(c, books, tags)), ccv3: b64(cardV3(c, books, tags)) });
}

// A file name that works everywhere, e.g. "Mira Vale.png".
export function safeFileName(name: string, ext: string, taken: Set<string>): string {
  const base = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'character';
  let candidate = `${base}.${ext}`;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base} (${n}).${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}
