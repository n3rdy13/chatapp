import { normalizeLorebook, type ImportedLorebook } from './lore.js';
import { isPng, readPngTextChunks } from './png.js';
import { isZip, readZip } from './zip.js';
import { parseYaml } from './yaml.js';

// Reads character cards made by other apps:
//   - Tavern cards V1 (flat JSON), V2 and V3 ({ spec, data }), as JSON or inside a PNG
//     ("chara" / "ccv3" text chunks, including compressed and international chunks)
//   - Pygmalion / TavernAI JSON (char_name, char_persona, ...)
//   - text-generation-webui YAML (name, context, greeting, ...)
//   - Agnai characters ({ kind: "character", persona: { attributes } })
//   - Backyard AI archives (.byaf) and RisuAI archives (.charx), with their pictures
// Each comes out as the same fields, plus the original card so nothing is lost on export.

export { readPngTextChunks };

export interface CharacterFields {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  first_message: string;
  example_dialogue: string;
  system_prompt: string;
  appearance: string;
  alternate_greetings: string[];
  tags: string[];
  creator: string;
  creator_notes: string;
  // This app's own fields (other apps leave them empty).
  speech_style: string;
  background: string;
  rules: string;
}

export interface ParsedCard extends CharacterFields {
  lorebook?: ImportedLorebook;
  // The card's picture (base64), when the file carries one.
  picture?: string;
  adult: boolean;
  // Which kind of file it was, e.g. "Tavern card V2 (PNG)".
  format: string;
  // The card as it came, kept so an export can give back fields this app doesn't use.
  original?: { format: string; card: unknown };
}

const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(str).map((s) => s.trim()).filter(Boolean) : typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
export const isAdultTag = (t: string) => /^(nsfw|nsfl|adult|18\+|explicit|smut|lewd)$/i.test(t.trim());
export const cleanTags = (tags: string[]) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags.map((t) => t.trim().replace(/\s+/g, ' ').slice(0, 60)).filter(Boolean)) {
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, 50);
};

// The common card fields from a Tavern card (any version) or a Pygmalion/TavernAI file.
export function normalizeCard(raw: any): CharacterFields {
  const d = raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const name = (str(d?.name) || str(d?.char_name)).trim();
  if (!name) throw new Error('card has no name');
  // A card this app exported: its own fields, and the description without them added in.
  const own = d.extensions?.stories && typeof d.extensions.stories === 'object' ? d.extensions.stories : null;
  return {
    name,
    description: own && typeof own.description === 'string' ? own.description : str(d.description) || str(d.char_persona),
    personality: str(d.personality),
    scenario: str(d.scenario) || str(d.world_scenario),
    first_message: str(d.first_mes ?? d.first_message ?? d.char_greeting),
    example_dialogue: str(d.mes_example ?? d.example_dialogue),
    // The card author's instructions for the AI (SillyTavern's "{{original}}" means the
    // app's own instructions, which are always kept here, so it is dropped).
    system_prompt: str(d.system_prompt).replace(/\{\{original\}\}/gi, '').trim(),
    appearance: str(own?.appearance ?? d.appearance),
    alternate_greetings: strList(d.alternate_greetings),
    tags: cleanTags(strList(d.tags)),
    creator: str(d.creator),
    creator_notes: str(d.creator_notes ?? d.creatorcomment),
    speech_style: str(own?.speech_style),
    background: str(own?.background),
    rules: str(own?.rules),
  };
}

function looksLikeJson(file: Buffer) {
  const head = file.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  return head.startsWith('{') || head.startsWith('[');
}

// Reads the raw card JSON from a PNG or JSON file (Tavern cards; also used for lorebooks).
export function readCardJson(file: Buffer): any {
  if (isPng(file)) {
    const chunks = readPngTextChunks(file);
    const b64 = chunks.get('ccv3') ?? chunks.get('chara');
    if (!b64) throw new Error('PNG has no character card data');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  }
  return JSON.parse(file.toString('utf8').replace(/^\uFEFF/, ''));
}

function bookOf(book: unknown, name: string): ImportedLorebook | undefined {
  if (!book) return undefined;
  try {
    return normalizeLorebook(book, `${name}'s lorebook`);
  } catch {
    return undefined; // an empty or broken book: import the character anyway
  }
}

function tavern(raw: any, format: string, picture?: Buffer): ParsedCard {
  const fields = normalizeCard(raw);
  const d = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
  const version = raw?.spec === 'chara_card_v3' ? 'V3' : raw?.spec === 'chara_card_v2' ? 'V2' : raw?.char_name ? 'Pygmalion' : 'V1';
  const out: ParsedCard = {
    ...fields,
    adult: fields.tags.some(isAdultTag),
    format: version === 'Pygmalion' ? `Pygmalion / TavernAI card${format}` : `Tavern card ${version}${format}`,
    original: { format: version === 'Pygmalion' ? 'pygmalion' : 'tavern', card: raw },
  };
  const book = bookOf(d?.character_book ?? raw?.character_book, fields.name);
  if (book) out.lorebook = book;
  if (picture) out.picture = picture.toString('base64');
  return out;
}

// Agnai: the persona is either free text or "attribute: values" lists.
function agnai(raw: any): ParsedCard {
  const name = str(raw.name).trim();
  if (!name) throw new Error('card has no name');
  const attrs = raw.persona?.attributes ?? {};
  const persona =
    raw.persona?.kind === 'text'
      ? strList(attrs.text).join('\n')
      : Object.entries(attrs)
          .map(([k, v]) => `${k}: ${strList(v).join(', ')}`)
          .join('\n');
  const tags = cleanTags(strList(raw.tags));
  const out: ParsedCard = {
    name,
    description: persona,
    personality: '',
    scenario: str(raw.scenario),
    first_message: str(raw.greeting),
    example_dialogue: str(raw.sampleChat),
    system_prompt: [str(raw.systemPrompt), str(raw.postHistoryInstructions)].map((s) => s.trim()).filter(Boolean).join('\n\n'),
    appearance: typeof raw.appearance === 'string' ? raw.appearance : '',
    alternate_greetings: strList(raw.alternateGreetings),
    tags,
    creator: str(raw.creator),
    creator_notes: str(raw.description),
    speech_style: '',
    background: '',
    rules: '',
    adult: tags.some(isAdultTag),
    format: 'Agnai character',
    original: { format: 'agnai', card: raw },
  };
  const book = bookOf(raw.characterBook, name);
  if (book) out.lorebook = book;
  return out;
}

// text-generation-webui characters (YAML or JSON with name/context/greeting).
function ooba(raw: any, format: string): ParsedCard {
  const name = (str(raw.name) || str(raw.char_name)).trim();
  if (!name) throw new Error('card has no name');
  let context = str(raw.context) || str(raw.char_persona);
  let example = str(raw.example_dialogue);
  // Older files put example chats after <START> in the context.
  const start = context.indexOf('<START>');
  if (start >= 0 && !example) {
    example = context.slice(start).trim();
    context = context.slice(0, start).trim();
  }
  return {
    name,
    description: context.trim(),
    personality: '',
    scenario: str(raw.world_scenario),
    first_message: str(raw.greeting) || str(raw.char_greeting),
    example_dialogue: example,
    system_prompt: '',
    appearance: '',
    alternate_greetings: [],
    tags: [],
    creator: '',
    creator_notes: '',
    speech_style: '',
    background: '',
    rules: '',
    adult: false,
    format,
    original: { format: 'ooba', card: raw },
  };
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;
// Backyard's placeholders, and the older <BOT>/<USER>, become {{char}} and {{user}}.
const byafNames = (s: string) =>
  s.replace(/#?\{character\}/gi, '{{char}}').replace(/#?\{user\}/gi, '{{user}}').replace(/<BOT>/g, '{{char}}').replace(/<USER>/g, '{{user}}');

function backyard(files: Map<string, Buffer>): ParsedCard {
  const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8'));
  const charPath = strList(manifest.characters)[0];
  if (!charPath || !files.has(charPath)) throw new Error('the archive has no character');
  const ch = JSON.parse(files.get(charPath)!.toString('utf8'));
  const name = (str(ch.displayName) || str(ch.name)).trim();
  if (!name) throw new Error('card has no name');
  const scenPath = strList(manifest.scenarios)[0];
  const sc = scenPath && files.has(scenPath) ? JSON.parse(files.get(scenPath)!.toString('utf8')) : {};
  const greetings: string[] = (Array.isArray(sc.firstMessages) ? sc.firstMessages : []).map((m: any) => byafNames(str(m?.text))).filter(Boolean);
  const examples: string[] = (Array.isArray(sc.exampleMessages) ? sc.exampleMessages : []).map((m: any) => byafNames(str(m?.text))).filter(Boolean);
  const lore = (Array.isArray(ch.loreItems) ? ch.loreItems : [])
    .map((l: any, i: number) => ({ keys: str(l?.key), content: str(l?.value), name: str(l?.key).split(',')[0] || `Note ${i + 1}` }))
    .filter((l: any) => l.content.trim());
  const dir = charPath.includes('/') ? charPath.slice(0, charPath.lastIndexOf('/') + 1) : '';
  const imgPath = (Array.isArray(ch.images) ? ch.images : []).map((i: any) => str(i?.path)).find((p: string) => p && (files.has(dir + p) || files.has(p)));
  const picture = imgPath ? (files.get(dir + imgPath) ?? files.get(imgPath)) : [...files.entries()].find(([p]) => IMAGE_EXT.test(p))?.[1];
  const out: ParsedCard = {
    name,
    description: byafNames(str(ch.persona)),
    personality: '',
    scenario: byafNames(str(sc.narrative)),
    first_message: greetings[0] ?? '',
    example_dialogue: examples.join('\n<START>\n'),
    system_prompt: byafNames(str(sc.formattingInstructions)),
    appearance: '',
    alternate_greetings: greetings.slice(1),
    tags: [],
    creator: str(manifest.author?.name),
    creator_notes: '',
    speech_style: '',
    background: '',
    rules: '',
    adult: !!ch.isNSFW,
    format: 'Backyard AI archive',
    original: { format: 'byaf', card: { manifest, character: ch, scenario: sc } },
  };
  if (lore.length) out.lorebook = bookOf({ entries: lore }, name);
  if (picture) out.picture = picture.toString('base64');
  return out;
}

function risuCharx(files: Map<string, Buffer>): ParsedCard {
  const raw = JSON.parse(files.get('card.json')!.toString('utf8'));
  const assets: any[] = Array.isArray(raw?.data?.assets) ? raw.data.assets : [];
  const icon = assets.find((a) => a?.type === 'icon' && a?.name === 'main') ?? assets.find((a) => a?.type === 'icon');
  const path = str(icon?.uri).replace(/^embed(d)?ed:\/\//, '');
  const picture = (path && files.get(path)) || [...files.entries()].find(([p]) => IMAGE_EXT.test(p))?.[1];
  return tavern(raw, ' (RisuAI .charx)', picture);
}

// Reads any supported card file. `fileName` helps tell YAML from the rest.
export function parseCard(file: Buffer, fileName = ''): ParsedCard {
  if (isPng(file)) {
    const chunks = readPngTextChunks(file);
    const b64 = chunks.get('ccv3') ?? chunks.get('chara');
    if (!b64) throw new Error('PNG has no character card data');
    const raw = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    return tavern(raw, ' (PNG)', file);
  }
  if (isZip(file)) {
    const files = readZip(file);
    if (files.has('manifest.json')) return backyard(files);
    if (files.has('card.json')) return risuCharx(files);
    throw new Error('this archive has no character card in it');
  }
  if (!looksLikeJson(file)) {
    let raw: any;
    try {
      raw = parseYaml(file.toString('utf8'));
    } catch (e: any) {
      throw new Error(/\.ya?ml$/i.test(fileName) ? `the YAML couldn't be read: ${e.message}` : 'not a character card file');
    }
    if (!raw || typeof raw !== 'object') throw new Error('not a character card file');
    return ooba(raw, 'text-generation-webui character (YAML)');
  }
  const raw = JSON.parse(file.toString('utf8').replace(/^\uFEFF/, ''));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a character card file');
  if (raw.kind === 'character' || (raw.persona && typeof raw.persona === 'object' && 'attributes' in raw.persona)) return agnai(raw);
  if (!raw.spec && !raw.data && 'context' in raw && !('description' in raw) && !('char_persona' in raw)) {
    return ooba(raw, 'text-generation-webui character (JSON)');
  }
  return tavern(raw, ' (JSON)');
}
