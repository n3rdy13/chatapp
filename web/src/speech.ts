import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, errorText } from './api';
import type { OnlineVoices } from './types';

// Reads text aloud with either:
//   - a voice built into the device (free, works offline), or
//   - an online voice (ElevenLabs, Venice), made by the server and played here.
// On iPhone, Enhanced and Premium device voices sound much better: download them in
// Settings > Accessibility > Spoken Content > Voices.

export interface VoiceOption {
  id: string; // device voices: SpeechSynthesisVoice.voiceURI; online: "elevenlabs:…" / "venice:…"
  label: string;
}

const synth: SpeechSynthesis | undefined = typeof window !== 'undefined' ? window.speechSynthesis : undefined;

// The read-aloud buttons show if either kind of voice can play here.
export const speechSupported = !!synth || typeof Audio !== 'undefined';

export const isOnlineVoice = (id: string | null | undefined) => !!id && /^(elevenlabs|venice):/.test(id);

// ---- settings kept on this device ----
const read = (k: string, fallback: string) => {
  try {
    return localStorage.getItem(k) ?? fallback;
  } catch {
    return fallback;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    // ignore
  }
};

export const settings = {
  get narratorVoice() {
    return read('narratorVoice', '');
  },
  set narratorVoice(v: string) {
    write('narratorVoice', v);
  },
  get rate() {
    return Number(read('speechRate', '1')) || 1;
  },
  set rate(v: number) {
    write('speechRate', String(v));
  },
  get autoRead() {
    return read('autoRead', '0') === '1';
  },
  set autoRead(v: boolean) {
    write('autoRead', v ? '1' : '0');
  },
};

// ---- device voices ----
const quality = (v: SpeechSynthesisVoice) => {
  const n = v.name.toLowerCase();
  if (n.includes('premium')) return 2;
  if (n.includes('enhanced') || n.includes('natural') || n.includes('neural')) return 1;
  return 0;
};

function englishVoices(): SpeechSynthesisVoice[] {
  if (!synth) return [];
  return synth
    .getVoices()
    .filter((v) => v.lang.toLowerCase().startsWith('en'))
    .sort((a, b) => quality(b) - quality(a) || a.name.localeCompare(b.name));
}

const toOptions = (vs: SpeechSynthesisVoice[]) => vs.map((v) => ({ id: v.voiceURI, label: `${v.name} (${v.lang})` }));

// Device voices load asynchronously in most browsers.
export function useVoices(): VoiceOption[] {
  const [voices, setVoices] = useState<VoiceOption[]>(() => toOptions(englishVoices()));
  useEffect(() => {
    if (!synth) return;
    const update = () => setVoices(toOptions(englishVoices()));
    update();
    synth.addEventListener('voiceschanged', update);
    return () => synth.removeEventListener('voiceschanged', update);
  }, []);
  return voices;
}

// ---- online voices (asked for once per visit; refresh() after a key changes) ----
let onlineCache: Promise<OnlineVoices> | null = null;
const onlineListeners = new Set<() => void>();

export function refreshOnlineVoices() {
  onlineCache = null;
  onlineListeners.forEach((fn) => fn());
}

export function useOnlineVoices(): OnlineVoices | null {
  const [voices, setVoices] = useState<OnlineVoices | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    onlineListeners.add(bump);
    return () => void onlineListeners.delete(bump);
  }, []);
  useEffect(() => {
    let live = true;
    // A failed lookup isn't remembered: the next time a picker opens, it asks again.
    const asked = (onlineCache ??= api.voices().catch((e) => {
      onlineCache = null;
      throw e;
    }));
    asked.then(
      (v) => live && setVoices(v),
      () => live && setVoices({} as OnlineVoices),
    );
    return () => {
      live = false;
    };
  }, [version]);
  return voices;
}

// Picks the character's voice, else the narrator voice, else the best device voice.
function chooseVoice(preferred?: string | null): string {
  return preferred || settings.narratorVoice || '';
}

function deviceVoice(id?: string): SpeechSynthesisVoice | undefined {
  const all = synth?.getVoices() ?? [];
  return (id && all.find((v) => v.voiceURI === id)) || englishVoices()[0];
}

// Roleplay text is full of *action markers*; don't read the asterisks out.
const spoken = (text: string) => text.replace(/\*/g, '').replace(/_/g, ' ');

// Sentence-sized pieces: device voices cut off long text, and online voices start sooner.
function chunks(text: string, max: number): string[] {
  const sentences = text.match(/[^.!?\n]+[.!?]*["'”’)]*\s*|\n+/g) ?? [text];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if ((cur + s).length > max && cur) {
      out.push(cur);
      cur = '';
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur);
  return out.map((c) => c.trim()).filter(Boolean);
}

// A tiny silent WAV. Playing it during a tap lets iPhone Safari play our audio later
// (after it has been fetched), which it otherwise blocks.
function silentWav(): string {
  const samples = 800;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true);
  v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples * 2, true);
  let bin = '';
  new Uint8Array(buf).forEach((b) => (bin += String.fromCharCode(b)));
  return `data:audio/wav;base64,${btoa(bin)}`;
}

class Speaker {
  private speakingId: string | null = null;
  private error: string | null = null;
  private listeners = new Set<() => void>();
  private run = 0;
  private player: HTMLAudioElement | null = typeof Audio !== 'undefined' ? new Audio() : null;
  private abort: AbortController | null = null;
  private urls: string[] = [];
  private silence = typeof Audio !== 'undefined' ? silentWav() : '';

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSpeakingId = () => this.speakingId;
  getError = () => this.error;
  clearError = () => this.setError(null);

  private emit() {
    this.listeners.forEach((fn) => fn());
  }
  private set(id: string | null) {
    this.speakingId = id;
    this.emit();
  }
  private setError(e: string | null) {
    this.error = e;
    this.emit();
  }

  // Call this from a tap; it can then play everything that follows.
  private unlockPlayer() {
    if (!this.player) return;
    this.player.src = this.silence;
    this.player.play().catch(() => {});
  }

  speak(text: string, id: string, voiceId?: string | null) {
    this.stop();
    const voice = chooseVoice(voiceId);
    const clean = spoken(text);
    if (!clean.trim()) return;
    if (isOnlineVoice(voice) && this.player) {
      // The iPhone app needs no tap to play, and its audio element can get stuck for good after
      // a call, Siri or a long time in the background, so each reading gets a fresh one.
      if (typeof window !== 'undefined' && window.storyNative) this.player = new Audio();
      this.unlockPlayer();
      void this.speakOnline(clean, id, voice);
    } else {
      this.speakDevice(clean, id, voice);
    }
  }

  private speakDevice(text: string, id: string, voiceId?: string) {
    if (!synth) return;
    const run = this.run;
    const voice = deviceVoice(isOnlineVoice(voiceId) ? undefined : voiceId);
    const pieces = chunks(text, 220);
    this.set(id);
    pieces.forEach((piece, i) => {
      const u = new SpeechSynthesisUtterance(piece);
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      }
      u.rate = settings.rate;
      if (i === pieces.length - 1) u.onend = () => run === this.run && this.set(null);
      u.onerror = () => run === this.run && this.set(null);
      synth.speak(u);
    });
  }

  // Fetches a few sentences at a time from the server, playing one while the next loads.
  private async speakOnline(text: string, id: string, voice: string) {
    const run = this.run;
    const player = this.player!;
    const pieces = chunks(text, 500);
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.set(id);

    const fetchPiece = (i: number) =>
      api.tts(voice, pieces[i], signal).then((blob) => {
        const url = URL.createObjectURL(blob);
        this.urls.push(url);
        return url;
      });

    try {
      let next = fetchPiece(0);
      for (let i = 0; i < pieces.length; i++) {
        const url = await next;
        if (run !== this.run) return;
        if (i + 1 < pieces.length) next = fetchPiece(i + 1);
        await new Promise<void>((resolve, reject) => {
          // If playback never starts (a stuck audio session), give up instead of waiting forever.
          const watchdog = setTimeout(() => reject(new Error('The audio did not start.')), 12_000);
          player.onplaying = () => clearTimeout(watchdog);
          player.onended = () => {
            clearTimeout(watchdog);
            resolve();
          };
          player.onerror = () => {
            clearTimeout(watchdog);
            reject(new Error('The audio could not be played.'));
          };
          player.src = url;
          player.playbackRate = settings.rate;
          player.play().catch((e) => {
            clearTimeout(watchdog);
            reject(e);
          });
        });
        if (run !== this.run) return;
      }
      this.set(null);
    } catch (e) {
      if (run !== this.run || (e as Error).name === 'AbortError') return;
      // Don't leave you in silence: say why, and read it with a device voice instead.
      this.setError(`${errorText(e)} Reading with a device voice instead.`);
      this.speakDevice(text, id);
    }
  }

  stop() {
    this.run++;
    synth?.cancel();
    this.abort?.abort();
    this.abort = null;
    if (this.player) {
      this.player.onended = null;
      this.player.onerror = null;
      this.player.onplaying = null;
      this.player.pause();
    }
    this.urls.forEach((u) => URL.revokeObjectURL(u));
    this.urls = [];
    if (this.speakingId) this.set(null);
  }

  // iPhone Safari only allows speech that starts from a tap. Calling this from a tap
  // (for example turning on auto-read) lets later replies be read without one.
  prime() {
    this.unlockPlayer();
    if (!synth) return;
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    synth.speak(u);
  }
}

export const speaker = new Speaker();

export function useSpeakingId(): string | null {
  return useSyncExternalStore(speaker.subscribe, speaker.getSpeakingId);
}

export function useSpeechError(): string | null {
  return useSyncExternalStore(speaker.subscribe, speaker.getError);
}
