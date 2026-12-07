// Video makers. Like pictures, the app never sees the API keys: the server calls the service.
// Videos take minutes, so making one has three steps: start a job, check on it, download it.
//
// A video model is stored as one string:  openrouter:<model id>  or  venice:<model id>

import type { ImageShape } from './images.js';
import { withStatus } from './keys.js';

export type VideoProvider = 'openrouter' | 'venice';
export const VIDEO_PROVIDERS: VideoProvider[] = ['openrouter', 'venice'];

export interface VideoModel {
  id: string; // without the provider prefix
  name: string;
  detail?: string;
  // What it starts from: a description ('text'), a picture ('image'), or either ('both').
  kind: 'text' | 'image' | 'both';
  durations: number[]; // seconds it can make
  aspectRatios: string[];
  resolutions: string[];
  audio: boolean; // can make sound
  audioOptional?: boolean; // sound can be turned off (it's usually cheaper without)
  uncensored?: boolean;
  pricing?: Record<string, string>; // OpenRouter's price list for this model
  // A reference-to-video model (Venice): how many reference pictures it takes. It needs at
  // least one, so it's only used when there are pictures to keep faces the same.
  refs?: number;
}

export interface VideoInput {
  prompt: string;
  duration: number;
  shape: ImageShape;
  audio: boolean;
  image?: { data: Buffer; mime: string } | null;
  // Reference pictures (portraits) for a reference-to-video model.
  refs?: { data: Buffer; mime: string }[];
}

export type VideoCheck =
  | { state: 'working'; progress?: number }
  | { state: 'done'; data: Buffer; mime: string; cost?: number }
  | { state: 'failed'; error: string };

export interface VideoService {
  list(apiKey: string): Promise<VideoModel[]>;
  // Price in US dollars, or null when the service can't say in advance.
  quote(apiKey: string, model: VideoModel, input: Omit<VideoInput, 'prompt'>): Promise<{ usd: number | null; estimated: boolean }>;
  start(apiKey: string, model: VideoModel, input: VideoInput): Promise<string>;
  check(apiKey: string, model: string, jobId: string): Promise<VideoCheck>;
}

export function parseVideoModel(value: string): { provider: VideoProvider; model: string } | null {
  const m = /^(openrouter|venice):(.+)$/.exec(value);
  return m ? { provider: m[1] as VideoProvider, model: m[2] } : null;
}

// ---------- choosing settings a model supports ----------

const SHAPE_RATIO: Record<ImageShape, number> = { portrait: 9 / 16, square: 1, landscape: 16 / 9 };

export function pickRatio(shape: ImageShape, available: string[]): string | undefined {
  const value = (r: string) => {
    const [w, h] = r.split(':').map(Number);
    return w && h ? w / h : NaN;
  };
  const want = SHAPE_RATIO[shape];
  return available
    .filter((r) => Number.isFinite(value(r)))
    .sort((a, b) => Math.abs(Math.log(value(a) / want)) - Math.abs(Math.log(value(b) / want)))[0];
}

// 720p keeps videos sharp on a phone without paying for 4K.
export function pickResolution(available: string[]): string | undefined {
  const px = (r: string) => Number(/(\d+)/.exec(r)?.[1] ?? 0) * (/k/i.test(r) ? 540 : 1);
  const sorted = [...available].sort((a, b) => px(a) - px(b));
  return sorted.find((r) => px(r) >= 700) ?? sorted.at(-1);
}

export function pickDuration(want: number, available: number[]): number {
  if (!available.length) return want;
  return [...available].sort((a, b) => Math.abs(a - want) - Math.abs(b - want) || a - b)[0];
}

async function failure(service: string, res: Response): Promise<Error> {
  let detail = '';
  try {
    const body: any = await res.json();
    detail = body?.error?.message ?? body?.error ?? body?.message ?? body?.details ?? '';
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch {
    // not JSON
  }
  const err = (m: string) => withStatus(new Error(m), res.status);
  if (res.status === 401 || res.status === 403) return err(`${service} didn't accept the API key.`);
  if (res.status === 402) return err(`${service} says there isn't enough credit on the account.`);
  return err(`${service} couldn't make the video${detail ? `: ${detail}` : ` (error ${res.status})`}.`);
}

const dataUrl = (img: { data: Buffer; mime: string }) => `data:${img.mime};base64,${img.data.toString('base64')}`;

// ---------- Venice ----------

const VENICE = 'https://api.venice.ai/api/v1';

// How many reference pictures to send a reference-to-video model. The models take more
// (Seedance 2.0 up to 9), but each is sent inside the request, which Venice caps at 25 MB.
export function veniceRefLimit(id: string): number {
  if (/^wan/.test(id)) return 5;
  if (/^kling/.test(id)) return 3;
  return 6;
}
let veniceList: { at: number; key: string; list: VideoModel[] } | null = null;

function veniceBody(model: VideoModel, input: Omit<VideoInput, 'prompt'>) {
  const body: Record<string, unknown> = { model: model.id, duration: `${pickDuration(input.duration, model.durations)}s` };
  const res = pickResolution(model.resolutions);
  if (res) body.resolution = res;
  // Picture-to-video keeps the picture's shape unless the model asks for one.
  const ratio = pickRatio(input.shape, model.aspectRatios);
  if (ratio && !(input.image && model.aspectRatios.some((r) => /auto|adaptive/i.test(r)))) body.aspect_ratio = ratio;
  if (model.audioOptional) body.audio = input.audio;
  return body;
}

export const veniceVideos: VideoService = {
  async list(apiKey) {
    if (veniceList && veniceList.key === apiKey && Date.now() - veniceList.at < 3_600_000) return veniceList.list;
    const res = await fetch(`${VENICE}/models?type=video`, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!res.ok) throw await failure('Venice', res);
    const body: any = await res.json();
    const list: VideoModel[] = [];
    for (const m of body.data ?? []) {
      const id: string = m?.id;
      const spec = m?.model_spec ?? {};
      const c = spec.constraints ?? {};
      if (typeof id !== 'string' || spec.offline) continue;
      // Text-to-video, picture-to-video and reference-to-video (faces kept the same from
      // reference pictures). Not editing, extending or motion transfer.
      const isRef = /reference-to-video/i.test(id);
      if (!isRef && c.model_type !== 'text-to-video' && c.model_type !== 'image-to-video') continue;
      if (/multi-angle|motion|recast|edit|extend/i.test(id) || (!isRef && /reference/i.test(id))) continue;
      const durations = (c.durations ?? [])
        .map((d: unknown) => parseInt(String(d), 10))
        .filter((n: number) => Number.isFinite(n) && n > 0);
      const uncensored = !!spec.uncensored || (spec.model_sets ?? []).includes('uncensored');
      const kind = isRef || c.model_type === 'text-to-video' ? 'text' : 'image';
      list.push({
        id,
        name: `${spec.name || id}${isRef ? ' (keeps faces)' : kind === 'image' ? ' (animate a picture)' : ''}`,
        ...(isRef ? { refs: veniceRefLimit(id) } : {}),
        detail: [uncensored && 'uncensored', c.audio && 'sound'].filter(Boolean).join(' · ') || undefined,
        kind,
        durations,
        aspectRatios: c.aspect_ratios ?? [],
        resolutions: c.resolutions ?? [],
        audio: !!c.audio,
        audioOptional: !!c.audio_configurable,
        uncensored,
      });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    veniceList = { at: Date.now(), key: apiKey, list };
    return list;
  },

  async quote(apiKey, model, input) {
    const res = await fetch(`${VENICE}/video/quote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(veniceBody(model, input)),
    });
    if (!res.ok) throw await failure('Venice', res);
    const body: any = await res.json();
    return { usd: typeof body.quote === 'number' ? body.quote : null, estimated: false };
  },

  async start(apiKey, model, input) {
    const body: Record<string, unknown> = { ...veniceBody(model, input), prompt: input.prompt.slice(0, 2500) };
    if (input.image) body.image_url = dataUrl(input.image);
    if (input.refs?.length) body.reference_image_urls = input.refs.map(dataUrl);
    const res = await fetch(`${VENICE}/video/queue`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await failure('Venice', res);
    const out: any = await res.json();
    if (!out.queue_id) throw new Error('Venice did not start the video.');
    return String(out.queue_id);
  },

  async check(apiKey, _model, jobId) {
    const res = await fetch(`${VENICE}/video/retrieve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queue_id: jobId, delete_media_on_completion: true }),
    });
    const type = res.headers.get('content-type') ?? '';
    if (res.ok && type.startsWith('video/')) return { state: 'done', data: Buffer.from(await res.arrayBuffer()), mime: type.split(';')[0] };
    if (res.status === 422 || res.status === 400 || res.status === 404) {
      const err = await failure('Venice', res);
      return { state: 'failed', error: err.message };
    }
    if (!res.ok) return { state: 'working' }; // a hiccup: try again later
    const body: any = await res.json().catch(() => ({}));
    if (body.status === 'PROCESSING' || body.status === 'QUEUED') {
      const avg = Number(body.average_execution_time);
      const ran = Number(body.execution_duration);
      return { state: 'working', progress: avg > 0 && ran >= 0 ? Math.min(0.95, ran / avg) : undefined };
    }
    if (body.download_url) {
      const file = await fetch(body.download_url);
      if (!file.ok) return { state: 'working' };
      return { state: 'done', data: Buffer.from(await file.arrayBuffer()), mime: file.headers.get('content-type')?.split(';')[0] || 'video/mp4' };
    }
    if (body.status === 'FAILED' || body.error) return { state: 'failed', error: `Venice couldn't make the video: ${body.error ?? 'it failed'}.` };
    return { state: 'working' };
  },
};

// ---------- OpenRouter ----------

const OPENROUTER = 'https://openrouter.ai/api/v1';

// OpenRouter lists prices per second in several shapes (dollars or cents, by resolution,
// with or without sound). This picks the one that matches; null when it's priced another way.
export function openRouterPrice(pricing: Record<string, string> | undefined, resolution: string | undefined, audio: boolean, seconds: number): number | null {
  if (!pricing) return null;
  const res = resolution?.toLowerCase();
  const perSecond: { key: string; usd: number }[] = [];
  for (const [key, raw] of Object.entries(pricing)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || !/second/.test(key) || /input|reference|minimum|long_duration|megapixel|video_con/.test(key)) continue;
    perSecond.push({ key, usd: /cents/.test(key) ? n / 100 : n });
  }
  if (!perSecond.length) return null;
  const resolutions = ['360p', '480p', '540p', '720p', '768p', '1080p', '2k', '4k'];
  const resOf = (k: string) => resolutions.find((r) => k.endsWith(`_${r}`));
  let pool = res && perSecond.some((p) => resOf(p.key) === res) ? perSecond.filter((p) => resOf(p.key) === res) : perSecond.filter((p) => !resOf(p.key));
  if (!pool.length) pool = perSecond;
  const sound = pool.filter((p) => (audio ? /with_audio/.test(p.key) && !/without/.test(p.key) : /without_audio/.test(p.key)));
  const pick = (sound.length ? sound : pool.filter((p) => !/audio/.test(p.key)))[0] ?? pool[0];
  return Math.round(pick.usd * seconds * 1000) / 1000;
}

export const openRouterVideos: VideoService = {
  async list(apiKey) {
    const res = await fetch(`${OPENROUTER}/videos/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
    if (!res.ok) throw await failure('OpenRouter', res);
    const body: any = await res.json();
    const list: VideoModel[] = [];
    for (const m of body.data ?? []) {
      if (typeof m?.id !== 'string') continue;
      const durations = (m.supported_durations ?? []).filter((n: unknown) => typeof n === 'number' && n > 0);
      if (!durations.length) continue; // avatars, editing and upscaling: not for stories
      const frames: string[] = m.supported_frame_images ?? [];
      const resolutions: string[] = m.supported_resolutions ?? [];
      const sample = openRouterPrice(m.pricing_skus, pickResolution(resolutions), !!m.generate_audio, 1);
      list.push({
        id: m.id,
        name: m.name || m.id,
        detail: [m.generate_audio && 'sound', sample !== null && `about $${sample.toFixed(2)}/second`].filter(Boolean).join(' · ') || undefined,
        kind: frames.includes('first_frame') ? 'both' : 'text',
        durations: [...durations].sort((a, b) => a - b),
        aspectRatios: m.supported_aspect_ratios ?? [],
        resolutions,
        audio: !!m.generate_audio,
        audioOptional: !!m.generate_audio,
        pricing: m.pricing_skus ?? undefined,
      });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
  },

  async quote(_apiKey, model, input) {
    const seconds = pickDuration(input.duration, model.durations);
    return { usd: openRouterPrice(model.pricing, pickResolution(model.resolutions), input.audio && model.audio, seconds), estimated: true };
  },

  async start(apiKey, model, input) {
    const body: Record<string, unknown> = {
      model: model.id,
      prompt: input.prompt,
      duration: pickDuration(input.duration, model.durations),
    };
    const res0 = pickResolution(model.resolutions);
    if (res0) body.resolution = res0;
    const ratio = pickRatio(input.shape, model.aspectRatios);
    if (ratio) body.aspect_ratio = ratio;
    if (model.audio) body.generate_audio = input.audio;
    if (input.image) body.frame_images = [{ type: 'image_url', image_url: { url: dataUrl(input.image) }, frame_type: 'first_frame' }];
    const res = await fetch(`${OPENROUTER}/videos`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await failure('OpenRouter', res);
    const out: any = await res.json();
    if (!out.id) throw new Error('OpenRouter did not start the video.');
    return String(out.id);
  },

  async check(apiKey, _model, jobId) {
    const auth = { Authorization: `Bearer ${apiKey}` };
    const res = await fetch(`${OPENROUTER}/videos/${encodeURIComponent(jobId)}`, { headers: auth });
    if (res.status === 404) return { state: 'failed', error: 'OpenRouter lost the video job.' };
    if (!res.ok) return { state: 'working' };
    const body: any = await res.json();
    if (body.status === 'completed') {
      const url = body.unsigned_urls?.[0] ?? `${OPENROUTER}/videos/${encodeURIComponent(jobId)}/content?index=0`;
      const file = await fetch(url, { headers: auth });
      if (!file.ok) return { state: 'working' };
      const cost = Number(body.usage?.cost);
      return {
        state: 'done',
        data: Buffer.from(await file.arrayBuffer()),
        mime: file.headers.get('content-type')?.split(';')[0] || 'video/mp4',
        cost: Number.isFinite(cost) ? cost : undefined,
      };
    }
    if (['failed', 'cancelled', 'expired'].includes(body.status)) {
      const why = typeof body.error === 'string' ? body.error : body.error?.message;
      return { state: 'failed', error: `OpenRouter couldn't make the video${why ? `: ${why}` : ` (${body.status})`}.` };
    }
    const p = Number(body.progress);
    return { state: 'working', progress: Number.isFinite(p) ? (p > 1 ? p / 100 : p) : undefined };
  },
};

export const defaultVideoServices: Record<VideoProvider, VideoService> = { openrouter: openRouterVideos, venice: veniceVideos };

// When no video model is chosen, pick a sensible one from what the keys allow.
export function autoPickVideo(
  adult: boolean,
  needImage: boolean,
  lists: Partial<Record<VideoProvider, VideoModel[]>>,
): { provider: VideoProvider; model: string } | null {
  const fits = (m: VideoModel) => !m.refs && (needImage ? m.kind !== 'text' : m.kind !== 'image');
  const venice = (lists.venice ?? []).filter(fits);
  const openrouter = (lists.openrouter ?? []).filter(fits);
  const byPrefix = (list: VideoModel[], prefixes: string[]) =>
    prefixes.map((p) => list.find((m) => m.id.startsWith(p))).find(Boolean);
  if (adult) {
    // Adult videos: Venice's uncensored models.
    const unc = venice.filter((m) => m.uncensored);
    const pick = byPrefix(unc, ['wan-2-7-enhanced', 'wan-2.6', 'wan-3-0-', 'wan-2-7', 'wan-2.5']) ?? unc[0];
    return pick ? { provider: 'venice', model: pick.id } : null;
  }
  const or = byPrefix(openrouter, ['google/veo-3.1-lite', 'alibaba/wan-3.0', 'bytedance/seedance-2.0-fast', 'google/veo-3.1-fast']) ?? openrouter[0];
  if (or) return { provider: 'openrouter', model: or.id };
  const v =
    byPrefix(venice, ['seedance-2-0-fast', 'veo3.1-fast', 'kling-v3-standard', 'wan-2.6']) ?? venice.find((m) => !m.uncensored) ?? venice[0];
  return v ? { provider: 'venice', model: v.id } : null;
}

// A reference-to-video model (Venice) for a video whose people have reference pictures:
// the same family as the chosen video model if there is one, otherwise Seedance first.
// Adult videos only use uncensored ones. Null when there isn't one: the video is then made
// the usual way, without the pictures.
export function pickRefVideo(adult: boolean, lists: Partial<Record<VideoProvider, VideoModel[]>>, chosen?: string): VideoModel | null {
  const refs = (lists.venice ?? []).filter((m) => m.refs && (!adult || m.uncensored));
  if (!refs.length) return null;
  if (chosen) {
    const family = chosen.replace(/-(text|image|reference)-to-video.*$/, '');
    const same = refs.find((m) => m.id.startsWith(`${family}-reference-to-video`));
    if (same) return same;
  }
  return ['seedance-2-0-fast', 'seedance-2-0', 'seedance', 'wan'].map((p) => refs.find((m) => m.id.startsWith(p))).find(Boolean) ?? refs[0];
}
