// Voices from online services. The app never sees the API keys: it asks this server
// for audio, and the server calls the service.
//
// A voice is stored on a character as one string:
//   elevenlabs:<voice_id>          an ElevenLabs voice
//   venice:<model>:<voice>         a Venice voice (voices belong to a model)
//   anything else                  a voice built into the device (handled in the browser)

import { withStatus } from './keys.js';

export interface VoiceOption {
  id: string;
  name: string;
  group: string; // shown as a heading in the picker
  detail?: string;
}

export interface Speech {
  audio: Buffer;
  contentType: string;
}

export interface VoiceService {
  list(apiKey: string): Promise<VoiceOption[]>;
  speak(apiKey: string, voice: string, text: string, opts: { elevenlabsModel: string }): Promise<Speech>;
}

export type VoiceProvider = 'elevenlabs' | 'venice';

export function parseVoice(id: string): { provider: VoiceProvider; rest: string } | null {
  const m = /^(elevenlabs|venice):(.+)$/.exec(id);
  return m ? { provider: m[1] as VoiceProvider, rest: m[2] } : null;
}

async function failure(res: Response, service: string): Promise<never> {
  let detail = '';
  try {
    const body: any = await res.json();
    detail = body?.detail?.message ?? body?.detail ?? body?.error ?? body?.message ?? '';
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch {
    // not JSON
  }
  if (res.status === 401) detail = 'the API key was refused. Check it in Settings.';
  if (res.status === 402) detail = 'out of credit. Top up your account.';
  throw withStatus(new Error(`${service} error ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`), res.status);
}

// ---- ElevenLabs ----
const EL = 'https://api.elevenlabs.io';

export const elevenLabs: VoiceService = {
  async list(apiKey) {
    const out: VoiceOption[] = [];
    let token: string | null = null;
    for (let page = 0; page < 5; page++) {
      const url = new URL(`${EL}/v2/voices`);
      url.searchParams.set('page_size', '100');
      url.searchParams.set('include_total_count', 'false');
      if (token) url.searchParams.set('next_page_token', token);
      const res = await fetch(url, { headers: { 'xi-api-key': apiKey } });
      if (!res.ok) await failure(res, 'ElevenLabs');
      const body: any = await res.json();
      for (const v of body.voices ?? []) {
        const labels = v.labels && typeof v.labels === 'object' ? Object.values(v.labels).filter((x) => typeof x === 'string') : [];
        out.push({
          id: `elevenlabs:${v.voice_id}`,
          name: String(v.name ?? v.voice_id),
          group: v.category === 'premade' ? 'ElevenLabs' : 'ElevenLabs · My voices',
          detail: (labels as string[]).slice(0, 3).join(', ') || undefined,
        });
      }
      if (!body.has_more || !body.next_page_token) break;
      token = body.next_page_token;
    }
    // Your own voices first.
    return out.sort((a, b) => (a.group === b.group ? a.name.localeCompare(b.name) : a.group.includes('My') ? -1 : 1));
  },

  async speak(apiKey, voice, text, opts) {
    const url = `${EL}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: opts.elevenlabsModel }),
    });
    if (!res.ok) await failure(res, 'ElevenLabs');
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: 'audio/mpeg' };
  },
};

// ---- Venice ----
const VENICE = 'https://api.venice.ai/api/v1';

interface VeniceTtsModel {
  id: string;
  name: string;
  voices: string[];
  formats: string[];
  usdPerMillionChars?: number;
}

let veniceModels: { at: number; list: VeniceTtsModel[] } | null = null;

async function veniceTtsModels(apiKey?: string): Promise<VeniceTtsModel[]> {
  if (veniceModels && Date.now() - veniceModels.at < 3_600_000) return veniceModels.list;
  const res = await fetch(`${VENICE}/models?type=tts`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
  if (!res.ok) await failure(res, 'Venice');
  const body: any = await res.json();
  const list: VeniceTtsModel[] = (body.data ?? [])
    .filter((m: any) => !m.model_spec?.offline && Array.isArray(m.model_spec?.voices))
    .map((m: any) => ({
      id: String(m.id),
      name: String(m.model_spec?.name ?? m.id),
      voices: m.model_spec.voices.map(String),
      formats: Array.isArray(m.model_spec?.supported_formats) ? m.model_spec.supported_formats : [],
      usdPerMillionChars: Number(m.model_spec?.pricing?.input?.usd) || undefined,
    }));
  veniceModels = { at: Date.now(), list };
  return list;
}

// Kokoro names its voices like "af_bella": accent letter, then f/m, then the name.
const KOKORO_ACCENTS: Record<string, string> = {
  a: 'American', b: 'British', e: 'Spanish', f: 'French', h: 'Hindi',
  i: 'Italian', j: 'Japanese', p: 'Portuguese', z: 'Chinese',
};
function voiceLabel(model: string, voice: string): string {
  const m = /^([a-z])([fm])_(.+)$/.exec(voice);
  if (model === 'tts-kokoro' && m) {
    const name = m[3].charAt(0).toUpperCase() + m[3].slice(1);
    return `${name} (${KOKORO_ACCENTS[m[1]] ?? m[1]} ${m[2] === 'f' ? 'woman' : 'man'})`;
  }
  return voice.replace(/_/g, ' ');
}

// Cents to read about 1,000 characters (a long-ish reply).
const centsPer1k = (usdPerMillion?: number) =>
  usdPerMillion === undefined ? undefined : `about ${((usdPerMillion / 1000) * 100).toFixed(usdPerMillion < 10 ? 2 : 1)}¢ per long reply`;

export const venice: VoiceService = {
  async list(apiKey) {
    const models = await veniceTtsModels(apiKey);
    // Cheapest models first.
    models.sort((a, b) => (a.usdPerMillionChars ?? 1e9) - (b.usdPerMillionChars ?? 1e9));
    return models.flatMap((m) =>
      m.voices.map((v) => ({
        id: `venice:${m.id}:${v}`,
        name: voiceLabel(m.id, v),
        group: `Venice · ${m.name}`,
        detail: centsPer1k(m.usdPerMillionChars),
      })),
    );
  },

  async speak(apiKey, ref, text) {
    const colon = ref.indexOf(':');
    if (colon < 0) throw new Error('Venice voice is missing its model');
    const model = ref.slice(0, colon);
    const voice = ref.slice(colon + 1);
    const info = (await veniceTtsModels(apiKey).catch(() => [])).find((m) => m.id === model);
    // mp3 plays everywhere; only ask for it when the model offers it.
    const format = !info || info.formats.includes('mp3') ? 'mp3' : undefined;
    const res = await fetch(`${VENICE}/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, voice, input: text.slice(0, 4096), ...(format ? { response_format: format } : {}) }),
    });
    if (!res.ok) await failure(res, 'Venice');
    const type = res.headers.get('content-type') ?? (format === 'mp3' ? 'audio/mpeg' : 'audio/wav');
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: type.split(';')[0] };
  },
};

export const defaultVoiceServices: Record<VoiceProvider, VoiceService> = { elevenlabs: elevenLabs, venice };
