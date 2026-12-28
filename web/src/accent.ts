import { useEffect, useState, type CSSProperties } from 'react';
import { usePictureUrl } from './pictures';

// Each chat takes its colour from the character's portrait; without one, from the name.
function hueFromName(name: string) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}

// The most common strong colour in the picture (greys, near-black and near-white don't count).
function hueFromImage(img: HTMLImageElement): number | null {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, x: 0, y: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    if (d < 0.12 || max < 0.2) continue;
    const hue = 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
    const bin = bins[Math.floor(hue / 15) % 24];
    const weight = d * max;
    bin.weight += weight;
    bin.x += weight * Math.cos((hue * Math.PI) / 180);
    bin.y += weight * Math.sin((hue * Math.PI) / 180);
  }
  const best = bins.reduce((a, b) => (b.weight > a.weight ? b : a));
  if (best.weight < 4) return null;
  return Math.round(((Math.atan2(best.y, best.x) * 180) / Math.PI + 360) % 360);
}

export function useAccent(portraitId: string | null | undefined, name: string): { url: string | null; style: CSSProperties } {
  const { url } = usePictureUrl(portraitId ?? null);
  const [found, setFound] = useState<{ url: string; hue: number | null } | null>(null);
  useEffect(() => {
    if (!url) return;
    let live = true;
    const img = new Image();
    img.onload = () => live && setFound({ url, hue: hueFromImage(img) });
    img.src = url;
    return () => {
      live = false;
    };
  }, [url]);
  const hue = (found && found.url === url ? found.hue : null) ?? hueFromName(name);
  const style = {
    '--accent': `hsl(${hue} 95% 77%)`,
    '--accent-ink': `hsl(${hue} 75% 10%)`,
    '--accent-soft': `hsl(${hue} 90% 72% / 0.16)`,
    '--speech': `hsl(${hue} 100% 83%)`,
    '--user-bubble': `hsl(${hue} 95% 77%)`,
    '--user-ink': `hsl(${hue} 75% 10%)`,
    '--bg': `hsl(${hue} 55% 6%)`,
    '--surface': `hsl(${hue} 34% 12%)`,
    '--surface-2': `hsl(${hue} 30% 17%)`,
  } as CSSProperties;
  return { url, style };
}
