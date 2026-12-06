import { normalizeLorebook, type ImportedLorebook } from './lore.js';

// Import for the common community character-card formats:
//   - plain JSON (V1 flat fields, or V2/V3 { spec, data: {...} })
//   - PNG with the card JSON, base64-encoded, in a tEXt chunk named "chara" (V2) or "ccv3" (V3)

export interface CharacterFields {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  first_message: string;
  example_dialogue: string;
  system_prompt: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function readPngTextChunks(png: Buffer): Map<string, string> {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('not a PNG file');
  }
  const out = new Map<string, string>();
  let pos = 8;
  while (pos + 12 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > png.length) break;
    if (type === 'tEXt') {
      const data = png.subarray(dataStart, dataEnd);
      const nul = data.indexOf(0);
      if (nul > 0) {
        out.set(data.toString('latin1', 0, nul), data.toString('latin1', nul + 1));
      }
    }
    if (type === 'IEND') break;
    pos = dataEnd + 4; // skip CRC
  }
  return out;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function normalizeCard(raw: any): CharacterFields {
  const d = raw && typeof raw === 'object' && raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const name = str(d?.name).trim();
  if (!name) throw new Error('card has no name');
  return {
    name,
    description: str(d.description),
    personality: str(d.personality),
    scenario: str(d.scenario),
    first_message: str(d.first_mes ?? d.first_message),
    example_dialogue: str(d.mes_example ?? d.example_dialogue),
    // The card author's instructions for the AI (SillyTavern's "{{original}}" means the
    // app's own instructions, which are always kept here, so it is dropped).
    system_prompt: str(d.system_prompt).replace(/\{\{original\}\}/gi, '').trim(),
  };
}

// Reads the raw card JSON from a PNG or JSON file.
export function readCardJson(file: Buffer): any {
  if (file.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const chunks = readPngTextChunks(file);
    const b64 = chunks.get('ccv3') ?? chunks.get('chara');
    if (!b64) throw new Error('PNG has no character card data');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  }
  return JSON.parse(file.toString('utf8'));
}

// The character, plus its built-in lorebook if the card has one.
export function parseCard(file: Buffer): CharacterFields & { lorebook?: ImportedLorebook } {
  const raw = readCardJson(file);
  const fields = normalizeCard(raw);
  const book = raw?.data?.character_book ?? raw?.character_book;
  if (book) {
    try {
      return { ...fields, lorebook: normalizeLorebook(book, `${fields.name}'s lorebook`) };
    } catch {
      // an empty or broken book: import the character anyway
    }
  }
  return fields;
}
