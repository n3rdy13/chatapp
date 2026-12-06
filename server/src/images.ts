// Picture makers. The app never sees the API keys: it asks this server for a picture and
// the server calls the service.
//
// A picture model is stored as one string:  openrouter:<model id>  or  venice:<model id>

import { withStatus } from './keys.js';

export type ImageProvider = 'openrouter' | 'venice';
export const IMAGE_PROVIDERS: ImageProvider[] = ['openrouter', 'venice'];
export type ImageShape = 'portrait' | 'square' | 'landscape';

export interface ImageModel {
  id: string; // without the provider prefix
  name: string;
  detail?: string; // e.g. the price
  uncensored?: boolean;
  isDefault?: boolean;
  // Reference-picture models: how many pictures one request can take.
  maxImages?: number;
}

// A picture the model copies people's looks from (a character's portrait).
export interface RefImage {
  data: Buffer;
  mime: string;
}

export interface MadeImage {
  data: Buffer;
  mime: string;
}

export interface MakeOptions {
  adult: boolean;
  // Things the picture must not have (extra fingers, blur, text…). Models that can't use it ignore it.
  negative?: string;
  // 'high': a bigger, sharper picture where the model offers one (costs more).
  quality?: 'standard' | 'high';
}

export interface ImageService {
  list(apiKey: string): Promise<ImageModel[]>;
  make(apiKey: string, model: string, prompt: string, shape: ImageShape, opts: MakeOptions): Promise<MadeImage>;
  // Optional: models that make a new picture from a description plus reference pictures,
  // so faces stay the same from picture to picture.
  listRef?(apiKey: string): Promise<ImageModel[]>;
  makeWithRefs?(apiKey: string, model: string, prompt: string, shape: ImageShape, refs: RefImage[], opts: MakeOptions): Promise<MadeImage>;
}

// Common picture faults every picture is steered away from. Your own additions (Settings ›
// Pictures) are added after these.
export const BASE_NEGATIVE = [
  'extra limbs', 'extra arms', 'extra legs', 'extra hands', 'extra fingers', 'fused fingers', 'missing fingers',
  'merged bodies', 'fused bodies', 'floating limbs', 'disembodied limbs', 'duplicate heads', 'duplicate people',
  'distorted face', 'deformed anatomy', 'cropped heads', 'cartoon proportions', 'plastic skin', 'waxy skin',
  'oversaturated', 'blurry', 'low quality', 'jpeg artifacts', 'watermark', 'text', 'caption', 'logo',
].join(', ');

export function parseImageModel(value: string): { provider: ImageProvider; model: string } | null {
  const m = /^(openrouter|venice):(.+)$/.exec(value);
  return m ? { provider: m[1] as ImageProvider, model: m[2] } : null;
}

const RATIO: Record<ImageShape, string> = { portrait: '2:3', square: '1:1', landscape: '3:2' };

async function failure(service: string, res: Response): Promise<Error> {
  let detail = '';
  try {
    const body: any = await res.json();
    detail = body?.error?.message ?? body?.error ?? body?.message ?? '';
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch {
    // not JSON
  }
  const err = (m: string) => withStatus(new Error(m), res.status);
  if (res.status === 401 || res.status === 403) return err(`${service} didn't accept the API key.`);
  if (res.status === 402) return err(`${service} says there isn't enough credit on the account.`);
  return err(`${service} couldn't make the picture${detail ? `: ${detail}` : ` (error ${res.status})`}.`);
}

// ---------- OpenRouter (its Images API) ----------

export const openRouterImages: ImageService = {
  async list(apiKey) {
    const res = await fetch('https://openrouter.ai/api/v1/images/models', {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if (!res.ok) throw await failure('OpenRouter', res);
    const body: any = await res.json();
    return (body.data ?? [])
      .filter((m: any) => typeof m?.id === 'string')
      .map((m: any) => ({ id: m.id, name: m.name || m.id }))
      .sort((a: ImageModel, b: ImageModel) => a.name.localeCompare(b.name));
  },
  async make(apiKey, model, prompt, shape) {
    const res = await fetch('https://openrouter.ai/api/v1/images', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt, aspect_ratio: RATIO[shape], n: 1, response_format: 'b64_json' }),
    });
    if (!res.ok) throw await failure('OpenRouter', res);
    const body: any = await res.json();
    const item = body.data?.[0];
    if (item?.b64_json) return { data: Buffer.from(item.b64_json, 'base64'), mime: item.media_type || 'image/png' };
    if (item?.url) {
      // Some providers only give a link (valid for a day): fetch it now and keep the picture.
      const img = await fetch(item.url);
      if (!img.ok) throw new Error('OpenRouter made the picture but it could not be downloaded.');
      return { data: Buffer.from(await img.arrayBuffer()), mime: img.headers.get('content-type') || item.media_type || 'image/png' };
    }
    throw new Error('OpenRouter returned no picture. The prompt may have been refused; try rewording it.');
  },
};

// ---------- Venice ----------

interface VeniceSpec {
  aspectRatios?: string[];
  resolutions?: string[];
  widthHeightDivisor?: number;
  promptCharacterLimit?: number;
}

interface VeniceRefSpec extends VeniceSpec {
  maxInputImages?: number;
}

const veniceSpecs = new Map<string, VeniceSpec>();
let veniceList: { at: number; key: string; list: ImageModel[] } | null = null;
const veniceRefSpecs = new Map<string, VeniceRefSpec>();
let veniceRefList: { at: number; key: string; list: ImageModel[] } | null = null;

// Venice's reference-picture endpoint takes at most 32 MB per request (pictures are sent as text,
// which makes them a third bigger), so pictures are added only while they fit.
export const REF_REQUEST_LIMIT = 30 * 1024 * 1024;
const priceOf = (spec: any) => spec?.pricing?.generation?.usd ?? spec?.pricing?.resolutions?.['1K']?.usd;

// The offered aspect ratio closest to the shape ("auto" and odd values skipped).
function closestRatio(ratios: string[] | undefined, shape: ImageShape): string | undefined {
  const want = { portrait: 2 / 3, square: 1, landscape: 3 / 2 }[shape];
  const value = (r: string) => {
    const [w, h] = r.split(':').map(Number);
    return w && h ? w / h : NaN;
  };
  return (ratios ?? [])
    .filter((r) => Number.isFinite(value(r)))
    .sort((a, b) => Math.abs(value(a) - want) - Math.abs(value(b) - want))[0];
}

function veniceSize(spec: VeniceSpec | undefined, shape: ImageShape): Record<string, unknown> {
  // Models that take an aspect ratio: pick the closest one they offer.
  const best = closestRatio(spec?.aspectRatios, shape);
  if (best) return { aspect_ratio: best };
  // Models that take pixel sizes (each side at most 1280, a multiple of the divisor).
  const d = spec?.widthHeightDivisor || 8;
  const round = (n: number) => Math.floor(n / d) * d;
  const [w, h] = { portrait: [832, 1216], square: [1024, 1024], landscape: [1216, 832] }[shape];
  return { width: round(w), height: round(h) };
}

export const veniceImages: ImageService = {
  async list(apiKey) {
    if (veniceList && veniceList.key === apiKey && Date.now() - veniceList.at < 3_600_000) return veniceList.list;
    const res = await fetch('https://api.venice.ai/api/v1/models?type=image', { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!res.ok) throw await failure('Venice', res);
    const body: any = await res.json();
    const list: ImageModel[] = [];
    for (const m of body.data ?? []) {
      const id: string = m?.id;
      if (typeof id !== 'string' || /edit|upscal|inpaint/i.test(id)) continue;
      const spec = m.model_spec ?? {};
      veniceSpecs.set(id, spec.constraints ?? {});
      const usd = priceOf(spec);
      const uncensored = !!spec.uncensored || /lustify|uncensored/i.test(id);
      list.push({
        id,
        name: spec.name || id,
        detail: [uncensored && 'uncensored', typeof usd === 'number' && `$${usd} each`].filter(Boolean).join(' · ') || undefined,
        uncensored,
        isDefault: Array.isArray(spec.traits) && spec.traits.includes('default'),
      });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    veniceList = { at: Date.now(), key: apiKey, list };
    return list;
  },
  async make(apiKey, model, prompt, shape, { adult, negative, quality }) {
    if (!veniceSpecs.has(model)) await veniceImages.list(apiKey).catch(() => {});
    const spec = veniceSpecs.get(model);
    // High quality: the 2K size, on models that offer sizes.
    const resolution = quality === 'high' && spec?.resolutions?.includes('2K') ? { resolution: '2K' } : {};
    const res = await fetch('https://api.venice.ai/api/v1/image/generate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt: prompt.slice(0, spec?.promptCharacterLimit || 1500),
        ...veniceSize(spec, shape),
        ...resolution,
        ...(negative ? { negative_prompt: negative.slice(0, spec?.promptCharacterLimit || 1500) } : {}),
        format: 'webp',
        // Adult chats get unblurred pictures; normal chats keep Venice's safe mode on.
        safe_mode: !adult,
        hide_watermark: true,
      }),
    });
    if (!res.ok) throw await failure('Venice', res);
    const body: any = await res.json();
    const b64 = body.images?.[0];
    if (!b64) throw new Error('Venice returned no picture. The prompt may have been refused; try rewording it.');
    return { data: Buffer.from(b64, 'base64'), mime: 'image/webp' };
  },

  // Venice's editing models (listed under "inpaint"); only those that take several pictures.
  async listRef(apiKey) {
    if (veniceRefList && veniceRefList.key === apiKey && Date.now() - veniceRefList.at < 3_600_000) return veniceRefList.list;
    const res = await fetch('https://api.venice.ai/api/v1/models?type=inpaint', { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!res.ok) throw await failure('Venice', res);
    const body: any = await res.json();
    const list: ImageModel[] = [];
    for (const m of body.data ?? []) {
      const id: string = m?.id;
      if (typeof id !== 'string') continue;
      const spec = m.model_spec ?? {};
      const constraints: VeniceRefSpec = spec.constraints ?? {};
      // Venice's rule: without a stated limit, a model takes 3 pictures (1 if it can't combine them).
      const maxImages = constraints.maxInputImages ?? ((constraints as any).combineImages === false ? 1 : 3);
      if (maxImages < 2) continue;
      veniceRefSpecs.set(id, constraints);
      const usd = priceOf(spec);
      const uncensored = !!spec.uncensored || /uncensored/i.test(id);
      list.push({
        id,
        name: spec.name || id,
        detail: [uncensored && 'uncensored', `up to ${maxImages} faces`, typeof usd === 'number' && `$${usd} each`].filter(Boolean).join(' · '),
        uncensored,
        maxImages,
      });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    veniceRefList = { at: Date.now(), key: apiKey, list };
    return list;
  },

  async makeWithRefs(apiKey, model, prompt, shape, refs, { adult, quality }) {
    if (!veniceRefSpecs.has(model)) await veniceImages.listRef!(apiKey).catch(() => {});
    const spec = veniceRefSpecs.get(model);
    const ratio = closestRatio(spec?.aspectRatios, shape);
    const res = await fetch('https://api.venice.ai/api/v1/image/multi-edit', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: model,
        prompt: prompt.slice(0, spec?.promptCharacterLimit || 4000),
        images: refs.map((r) => `data:${r.mime};base64,${r.data.toString('base64')}`),
        ...(ratio ? { aspect_ratio: ratio } : {}),
        ...(quality === 'high' && spec?.resolutions?.includes('2K') ? { resolution: '2K' } : {}),
        output_format: 'webp',
        safe_mode: !adult,
      }),
    });
    if (!res.ok) throw await failure('Venice', res);
    const data = Buffer.from(await res.arrayBuffer());
    const mime = sniffImage(data);
    if (!mime) throw new Error('Venice returned no picture. The prompt may have been refused; try rewording it.');
    return { data, mime };
  },
};

export const defaultImageServices: Record<ImageProvider, ImageService> = { openrouter: openRouterImages, venice: veniceImages };

// When no picture model is chosen, pick a sensible one from what the keys allow.
export function autoPick(
  adult: boolean,
  lists: Partial<Record<ImageProvider, ImageModel[]>>,
): { provider: ImageProvider; model: string } | null {
  const venice = lists.venice ?? [];
  const openrouter = lists.openrouter ?? [];
  if (adult) {
    // Adult pictures: Venice's uncensored models. Seedream follows long, detailed descriptions
    // of who is where (and gets anatomy right); Lustify only reads short prompts, so it's the fallback.
    const unc = venice.filter((m) => m.uncensored).sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
    const preferred = ['seedream-v5-5', 'seedream-v5-pro', 'seedream-v5-lite', 'seedream-v4'];
    const seedream = preferred.map((id) => unc.find((m) => m.id === id)).find(Boolean) ?? unc.find((m) => /seedream/i.test(m.id));
    const lustify = unc.find((m) => /lustify/i.test(m.id));
    const pick = seedream ?? lustify ?? unc[0] ?? venice.find((m) => m.isDefault) ?? venice[0];
    return pick ? { provider: 'venice', model: pick.id } : null;
  }
  const preferred = ['google/gemini-3.1-flash-image', 'google/gemini-2.5-flash-image', 'bytedance-seed/seedream-5-5'];
  const or = preferred.map((id) => openrouter.find((m) => m.id === id)).find(Boolean) ?? openrouter[0];
  if (or) return { provider: 'openrouter', model: or.id };
  const v = venice.find((m) => m.isDefault) ?? venice.find((m) => !m.uncensored) ?? venice[0];
  return v ? { provider: 'venice', model: v.id } : null;
}

// The reference-picture model to use when none is chosen. Seedream keeps faces well and
// follows long scene descriptions; adult chats only use models Venice marks uncensored.
export function autoPickRef(adult: boolean, list: ImageModel[]): string | null {
  const usable = list.filter((m) => (m.maxImages ?? 3) >= 2 && (!adult || m.uncensored));
  const preferred = ['seedream-v5-5-edit', 'seedream-v5-pro-edit', 'seedream-v4-edit', 'seedream-v5-lite-edit', 'qwen-image-2-1-pro-edit', 'flux-3-1-image-edit'];
  const pick = preferred.map((id) => usable.find((m) => m.id === id)).find(Boolean) ?? usable.find((m) => /seedream/i.test(m.id));
  return pick?.id ?? null;
}

// Works out what kind of picture a file is from its first bytes.
export function sniffImage(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return null;
}
