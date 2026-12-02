import { useEffect, useState, useSyncExternalStore } from 'react';

// Reads text aloud with the device's own voices (free, works offline).
// On iPhone, Enhanced and Premium voices sound much better: download them in
// Settings > Accessibility > Spoken Content > Voices.

export interface VoiceOption {
  id: string; // SpeechSynthesisVoice.voiceURI
  label: string;
}

const synth: SpeechSynthesis | undefined = typeof window !== 'undefined' ? window.speechSynthesis : undefined;

export const speechSupported = !!synth;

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

// Voices load asynchronously in most browsers.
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

const toOptions = (vs: SpeechSynthesisVoice[]) =>
  vs.map((v) => ({ id: v.voiceURI, label: `${v.name} (${v.lang})` }));

// Picks the character's voice, else the narrator voice, else the best English voice.
function resolveVoice(preferred?: string | null): SpeechSynthesisVoice | undefined {
  const all = synth?.getVoices() ?? [];
  const byId = (id: string) => all.find((v) => v.voiceURI === id);
  return (preferred && byId(preferred)) || (settings.narratorVoice && byId(settings.narratorVoice)) || englishVoices()[0];
}

// Roleplay text is full of *action markers*; don't read the asterisks out.
const spoken = (text: string) => text.replace(/\*/g, '').replace(/_/g, ' ');

// Some browsers cut off long utterances, so read in sentence-sized pieces.
function chunks(text: string): string[] {
  const sentences = text.match(/[^.!?\n]+[.!?]*["'”’)]*\s*|\n+/g) ?? [text];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if ((cur + s).length > 220 && cur) {
      out.push(cur);
      cur = '';
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur);
  return out.filter((c) => c.trim());
}

class Speaker {
  private speakingId: string | null = null;
  private listeners = new Set<() => void>();
  private run = 0;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSpeakingId = () => this.speakingId;

  private set(id: string | null) {
    this.speakingId = id;
    this.listeners.forEach((fn) => fn());
  }

  speak(text: string, id: string, voiceId?: string | null) {
    if (!synth) return;
    this.stop();
    const run = ++this.run;
    const voice = resolveVoice(voiceId);
    const pieces = chunks(spoken(text));
    if (!pieces.length) return;
    this.set(id);
    pieces.forEach((piece, i) => {
      const u = new SpeechSynthesisUtterance(piece);
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      }
      u.rate = settings.rate;
      if (i === pieces.length - 1) {
        u.onend = () => run === this.run && this.set(null);
      }
      u.onerror = () => run === this.run && this.set(null);
      synth.speak(u);
    });
  }

  stop() {
    this.run++;
    synth?.cancel();
    if (this.speakingId) this.set(null);
  }

  // iPhone Safari only allows speech that starts from a tap. Calling this from a tap
  // (for example turning on auto-read) lets later replies be read without one.
  prime() {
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
