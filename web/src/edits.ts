// Adjustments to a picture: sliders and crop. The file is never changed; the app draws it this way.
export type Crop = 'full' | 'tall' | 'square' | 'wide';
export type Edits = { b: number; c: number; s: number; w: number; crop: Crop; y: number };

export const NO_EDITS: Edits = { b: 0, c: 0, s: 0, w: 0, crop: 'full', y: 50 };

export const PRESETS: { name: string; b: number; c: number; s: number; w: number }[] = [
  { name: 'Original', b: 0, c: 0, s: 0, w: 0 },
  { name: 'Ember', b: 4, c: 14, s: 22, w: 70 },
  { name: 'Moonlit', b: -16, c: 12, s: -24, w: -85 },
  { name: 'Faded', b: 16, c: -34, s: -38, w: 26 },
  { name: 'Noir', b: -4, c: 42, s: -100, w: 0 },
];

export const RATIOS: Record<Exclude<Crop, 'full'>, number> = { tall: 2 / 3, square: 1, wide: 3 / 2 };

export function parseEdits(text: string | null | undefined): Edits | null {
  if (!text) return null;
  try {
    return { ...NO_EDITS, ...JSON.parse(text) };
  } catch {
    return null;
  }
}

export const isUnchanged = (e: Edits) => !e.b && !e.c && !e.s && !e.w && e.crop === 'full';

const factors = (e: Edits) => ({ bright: 1 + e.b / 160, contrast: 1 + e.c / 140, sat: 1 + e.s / 100 });
export function cssFilter(e: Edits) {
  const f = factors(e);
  return `brightness(${f.bright}) contrast(${f.contrast}) saturate(${f.sat})`;
}
// Warmth is a soft colour wash: orange for warmer, blue for cooler.
export const tint = (e: Edits) => ({ rgb: e.w >= 0 ? [255, 138, 31] : [31, 107, 255], alpha: Math.abs(e.w) / 115 });

// The adjusted picture as a file, for saving to the phone. Done pixel by pixel because
// iPhones don't support filters when drawing on a canvas.
export async function bake(url: string, e: Edits): Promise<Blob> {
  const img = new Image();
  img.src = url;
  await img.decode();
  let sw = img.naturalWidth;
  let sh = img.naturalHeight;
  if (e.crop !== 'full') {
    const ratio = RATIOS[e.crop];
    if (sw / sh > ratio) sw = Math.round(sh * ratio);
    else sh = Math.round(sw / ratio);
  }
  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d')!;
  // Same placement as the on-screen crop: centred across, "y" up and down.
  ctx.drawImage(img, (img.naturalWidth - sw) / 2, ((img.naturalHeight - sh) * e.y) / 100, sw, sh, 0, 0, sw, sh);
  const data = ctx.getImageData(0, 0, sw, sh);
  const px = data.data;
  const f = factors(e);
  const t = tint(e);
  const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
  const soft = (base: number, over: number) => {
    const b = base / 255;
    const o = over / 255;
    const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
    return 255 * (o <= 0.5 ? b - (1 - 2 * o) * b * (1 - b) : b + (2 * o - 1) * (d - b));
  };
  for (let i = 0; i < px.length; i += 4) {
    let [r, g, b] = [px[i], px[i + 1], px[i + 2]].map((v) => clamp((clamp(v * f.bright) - 127.5) * f.contrast + 127.5));
    const grey = 0.213 * r + 0.715 * g + 0.072 * b;
    [r, g, b] = [r, g, b].map((v) => clamp(grey + (v - grey) * f.sat));
    if (t.alpha) [r, g, b] = [r, g, b].map((v, k) => v + (soft(v, t.rgb[k]) - v) * t.alpha);
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = b;
  }
  ctx.putImageData(data, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not save'))), 'image/png'));
}
