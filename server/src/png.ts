import { deflateSync, inflateSync } from 'node:zlib';
import { crc32 } from './zip.js';

// PNG text chunks: where character cards keep their data ("chara" for V2, "ccv3" for V3).

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const isPng = (b: Buffer) => b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATURE);

interface Chunk {
  type: string;
  data: Buffer;
}

function chunks(png: Buffer): Chunk[] {
  if (!isPng(png)) throw new Error('not a PNG file');
  const out: Chunk[] = [];
  let pos = 8;
  while (pos + 12 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('ascii', pos + 4, pos + 8);
    const dataEnd = pos + 8 + len;
    if (dataEnd + 4 > png.length) break;
    out.push({ type, data: png.subarray(pos + 8, dataEnd) });
    pos = dataEnd + 4;
    if (type === 'IEND') break;
  }
  return out;
}

// Every text chunk: tEXt, compressed zTXt and international iTXt. The first of a key wins.
export function readPngTextChunks(png: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of chunks(png)) {
    try {
      const nul = c.data.indexOf(0);
      if (nul <= 0) continue;
      const key = c.data.toString('latin1', 0, nul);
      if (out.has(key)) continue;
      if (c.type === 'tEXt') {
        out.set(key, c.data.toString('latin1', nul + 1));
      } else if (c.type === 'zTXt') {
        out.set(key, inflateSync(c.data.subarray(nul + 2), { maxOutputLength: 20 * 1024 * 1024 }).toString('latin1'));
      } else if (c.type === 'iTXt') {
        const compressed = c.data[nul + 1] === 1;
        let p = nul + 3;
        const langEnd = c.data.indexOf(0, p);
        if (langEnd < 0) continue;
        const transEnd = c.data.indexOf(0, langEnd + 1);
        if (transEnd < 0) continue;
        p = transEnd + 1;
        const body = c.data.subarray(p);
        out.set(key, (compressed ? inflateSync(body, { maxOutputLength: 20 * 1024 * 1024 }) : body).toString('utf8'));
      }
    } catch {
      // a damaged chunk: skip it
    }
  }
  return out;
}

function encodeChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

// The picture with its text chunks for these keys replaced (old ones of the same keys and
// any other card data removed, so an old app never reads a stale copy).
export function writePngText(png: Buffer, entries: Record<string, string>): Buffer {
  const drop = new Set(['chara', 'ccv3', ...Object.keys(entries)]);
  const parts: Buffer[] = [PNG_SIGNATURE];
  for (const c of chunks(png)) {
    if (['tEXt', 'zTXt', 'iTXt'].includes(c.type)) {
      const nul = c.data.indexOf(0);
      const key = nul > 0 ? c.data.toString('latin1', 0, nul) : '';
      if (drop.has(key)) continue;
    }
    if (c.type === 'IEND') {
      for (const [k, v] of Object.entries(entries)) {
        parts.push(encodeChunk('tEXt', Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(v, 'latin1')])));
      }
    }
    parts.push(encodeChunk(c.type, c.data));
  }
  return Buffer.concat(parts);
}

// A plain picture for a card with no PNG portrait: a soft two-colour gradient from the name.
export function placeholderPng(seed: string, width = 400, height = 600): Buffer {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  const rgb = (hDeg: number, s: number, l: number) => {
    const k = (n: number) => (n + hDeg / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [f(0), f(8), f(4)].map((v) => Math.round(v * 255));
  };
  const top = rgb(hue, 0.55, 0.55);
  const bottom = rgb((hue + 40) % 360, 0.6, 0.3);
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const t = y / (height - 1);
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    const c = top.map((v, i) => Math.round(v + (bottom[i] - v) * t));
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = c[0];
      raw[row + 2 + x * 3] = c[1];
      raw[row + 3 + x * 3] = c[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([PNG_SIGNATURE, encodeChunk('IHDR', ihdr), encodeChunk('IDAT', deflateSync(raw)), encodeChunk('IEND', Buffer.alloc(0))]);
}
