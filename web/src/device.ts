// The remote device (Pulse Remote), driven by the AI's tags while a reply streams in.
//
// Only the Stories iPhone app can run the device: it broadcasts the Bluetooth signals and
// gives this page a bridge (window.webkit.messageHandlers.storyDevice). In Safari or on a
// computer, `deviceAvailable()` is false and nothing here does anything.
//
// The server has the same tag parser (server/src/device.ts). Keep the two in step.

import { useSyncExternalStore } from 'react';

export const DEVICE_MAX_LEVEL = 7;
const MAX_SECONDS = 600;
// A level with no time stays on until the AI's next tag. If nothing changes for this long,
// it's switched off anyway (someone fell asleep, or the chat was left open).
// In nonstop mode, any chat activity counts, not just tags: it only switches off after this
// long with nobody writing at all.
const IDLE_STOP_MS = 30 * 60 * 1000;
// Nonstop mode: when the AI hasn't changed anything for a while, the level drifts one step up
// or down on its own (never more than one step from the AI's last level).
const DRIFT_MIN_MS = 25_000;
const DRIFT_MAX_MS = 45_000;
// Where nonstop mode starts when a reply begins and the device is off.
const NONSTOP_START_LEVEL = 1;

export type DeviceAction =
  | { kind: 'level'; level: number; seconds?: number }
  | { kind: 'stop' }
  | { kind: 'pattern'; name: string; seconds?: number };

const TAG = /\[\[\s*device\b\s*[:\-]?\s*([^\]\n]{0,80}?)\s*\]\]/gi;
// The start of a tag still being written at the end of the text: hidden until it's finished.
const PARTIAL = /\[(?:\[\s*(?:d(?:e(?:v(?:i(?:c(?:e[^\]\n]{0,80}(?:\])?)?)?)?)?)?)?)?$/i;

function seconds(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?$/i);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] && /^m/i.test(m[2]) ? 60 : 1);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.round(n), MAX_SECONDS);
}

export function parseDeviceTag(body: string): DeviceAction | null {
  const b = body.trim().replace(/\s+/g, ' ');
  if (/^(stop|off|0)$/i.test(b)) return { kind: 'stop' };
  const lvl = b.match(/^(?:level\s*)?(\d{1,2})(?:\s+(?:for\s+)?(.+))?$/i);
  if (lvl) {
    const level = Number(lvl[1]);
    if (level === 0) return { kind: 'stop' };
    const secs = seconds(lvl[2]?.trim());
    return { kind: 'level', level: Math.min(level, DEVICE_MAX_LEVEL), ...(secs ? { seconds: secs } : {}) };
  }
  const pat = b.match(/^pattern\s+(.+?)(?:\s+(?:for\s+)?(\d+(?:\.\d+)?\s*[a-z]*))?$/i);
  if (pat) {
    const secs = seconds(pat[2]?.trim());
    const name = pat[1].replace(/^["']|["']$/g, '').trim().slice(0, 40);
    return name ? { kind: 'pattern', name, ...(secs ? { seconds: secs } : {}) } : null;
  }
  return null;
}

// Text as it streams in: the words to show (tags and a half-written tag hidden), and every
// finished tag so far, in order.
export function readStreaming(raw: string): { text: string; actions: DeviceAction[] } {
  const actions: DeviceAction[] = [];
  for (const m of raw.matchAll(TAG)) {
    const a = parseDeviceTag(m[1]);
    if (a) actions.push(a);
  }
  const text = raw
    .replace(TAG, '')
    .replace(PARTIAL, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ');
  return { text, actions };
}

// Follows one reply as it streams: hands back the text to show, and runs each new tag once.
export class DeviceReader {
  private done = 0;
  constructor(private run: boolean) {}
  read(raw: string): string {
    const { text, actions } = readStreaming(raw);
    if (this.run) for (const a of actions.slice(this.done)) deviceQueue.add(a);
    this.done = Math.max(this.done, actions.length);
    return text;
  }
}

// ---- the iPhone app's bridge ----
interface NativeInfo {
  device?: boolean;
  faceID?: boolean;
  patterns?: string[];
}
declare global {
  interface Window {
    storyNative?: NativeInfo;
    webkit?: { messageHandlers?: Record<string, { postMessage: (m: unknown) => unknown }> };
  }
}

const bridge = () => window.webkit?.messageHandlers?.storyDevice;
export const deviceAvailable = () => !!bridge() && !!window.storyNative?.device;
export const devicePatterns = (): string[] => (deviceAvailable() ? (window.storyNative?.patterns ?? []).slice(0, 20) : []);

type NativeCommand = { type: 'level'; level: number } | { type: 'stop' } | { type: 'pattern'; name: string };
function send(cmd: NativeCommand) {
  try {
    bridge()?.postMessage(cmd);
  } catch {
    // The bridge went away (page reloading); nothing to do.
  }
}

// ---- running the AI's tags in order ----
export interface DeviceStatus {
  running: boolean;
  label: string; // "Level 4", "Waves", "Off"
  queued: number;
  nonstop: boolean; // nonstop mode is on and keeping the device going
}

class DeviceQueue {
  private queue: DeviceAction[] = [];
  private current: DeviceAction | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private drift: ReturnType<typeof setTimeout> | undefined;
  private status: DeviceStatus = { running: false, label: 'Off', queued: 0, nonstop: false };
  // Nonstop mode (the chat's "How often" is Nonstop): the AI's stop tags ease to level 1, a
  // timed step running out keeps going, and the level drifts gently between tags.
  private nonstop = false;
  // You stopped it (Stop button, the app's own Stop, or you took over in the app): nonstop
  // mode lets go until the AI sends a new level or pattern, so Stop always means stop.
  private held = false;
  // The AI's last level, which drift stays within one step of.
  private base: number | null = null;
  private listeners = new Set<() => void>();

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getStatus = () => this.status;

  private set(running: boolean, label: string) {
    this.status = { running, label, queued: this.queue.length, nonstop: this.keepsGoing() };
    this.listeners.forEach((fn) => fn());
  }

  private keepsGoing() {
    return this.nonstop && !this.held;
  }

  // The chat or story screen says whether its remote is set to Nonstop (off when you leave).
  setNonstop(on: boolean) {
    if (this.nonstop === on) return;
    this.nonstop = on;
    this.held = false;
    if (on) this.scheduleDrift();
    else clearTimeout(this.drift);
    this.set(this.status.running, this.status.label);
  }

  // A tag from the AI. A tag with a time holds for that time before the next one runs;
  // a tag without one lasts until the next tag arrives.
  add(a: DeviceAction) {
    if (!deviceAvailable()) return;
    if (this.nonstop) {
      if (a.kind === 'stop') {
        // Nonstop never switches off from a tag. After your Stop it stays off, though.
        if (this.held) return;
        a = { kind: 'level', level: 1 };
      } else {
        // A real level or pattern from the AI picks nonstop back up after your Stop.
        this.held = false;
        // Timed tags just hold their place; nothing switches off when the time runs out.
      }
    }
    this.queue.push(a);
    // A timed step is holding: this waits its turn. Otherwise it runs now.
    if (this.timer) this.set(this.status.running, this.status.label);
    else this.next();
  }

  // A new reply is starting: drop what the last one still had waiting (the device keeps
  // doing what it's doing until the new reply says otherwise).
  newReply() {
    // A timed step that's holding finishes on its own.
    this.queue = [];
    if (this.keepsGoing() && deviceAvailable()) {
      // Someone is chatting: the 30-minute safety stop starts over.
      this.resetIdle();
      // Nonstop and currently off: start gently now; the reply's tags take it from here.
      if (!this.status.running) {
        this.current = { kind: 'level', level: NONSTOP_START_LEVEL };
        this.base = NONSTOP_START_LEVEL;
        send({ type: 'level', level: NONSTOP_START_LEVEL });
        this.set(true, `Level ${NONSTOP_START_LEVEL}`);
        this.scheduleDrift();
        return;
      }
    }
    this.set(this.status.running, this.status.label);
  }

  // Off now, and forget anything waiting. (The Stop button, leaving the chat.)
  stop() {
    this.queue = [];
    this.current = null;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.idle);
    clearTimeout(this.drift);
    if (this.nonstop) this.held = true;
    const was = this.status.running;
    this.set(false, 'Off');
    if (was || deviceAvailable()) send({ type: 'stop' });
  }

  // The app stopped the device itself (its own Stop button, or it left the screen).
  stoppedByApp() {
    this.clear();
    this.set(false, 'Off');
  }

  // You started something by hand on the app's Remote or Patterns tab: the chat lets go and
  // drops what it had queued. It no longer counts as the chat's run, so leaving the chat
  // doesn't stop it, but the Stop button here still does.
  takenOverByApp() {
    this.clear();
    this.set(false, 'set in the app');
  }

  private clear() {
    this.queue = [];
    this.current = null;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.idle);
    clearTimeout(this.drift);
    if (this.nonstop) this.held = true;
  }

  private resetIdle() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_STOP_MS);
  }

  // Nonstop: after a quiet spell with no new tag, move one step up or down from where it is,
  // staying within one step of the AI's last level. Patterns are left to play.
  private scheduleDrift() {
    clearTimeout(this.drift);
    if (!this.keepsGoing()) return;
    const wait = DRIFT_MIN_MS + Math.random() * (DRIFT_MAX_MS - DRIFT_MIN_MS);
    this.drift = setTimeout(() => {
      const cur = this.current;
      if (this.keepsGoing() && this.status.running && !this.timer && !this.queue.length && cur?.kind === 'level') {
        const base = this.base ?? cur.level;
        const lo = Math.max(1, base - 1);
        const hi = Math.min(DEVICE_MAX_LEVEL, base + 1);
        const options = [cur.level - 1, cur.level + 1].filter((l) => l >= lo && l <= hi);
        if (options.length) {
          const level = options[Math.floor(Math.random() * options.length)];
          this.current = { kind: 'level', level };
          send({ type: 'level', level });
          this.set(true, `Level ${level}`);
        }
      }
      this.scheduleDrift();
    }, wait);
  }

  private next() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const a = this.queue.shift();
    if (!a) {
      // A timed step ran out with nothing after it: switch off (nonstop: keep it going).
      if (this.current && 'seconds' in this.current && this.current.seconds && !this.keepsGoing()) {
        this.current = null;
        send({ type: 'stop' });
        this.set(false, 'Off');
      }
      return;
    }
    this.current = a;
    clearTimeout(this.idle);
    if (a.kind === 'stop') {
      send({ type: 'stop' });
      this.set(false, 'Off');
    } else {
      if (a.kind === 'level') {
        this.base = Math.max(1, Math.min(a.level, DEVICE_MAX_LEVEL));
        send({ type: 'level', level: this.base });
      } else send({ type: 'pattern', name: a.name });
      this.set(true, a.kind === 'level' ? `Level ${a.level}` : a.name);
      this.resetIdle();
      this.scheduleDrift();
    }
    if ('seconds' in a && a.seconds) this.timer = setTimeout(() => this.next(), a.seconds * 1000);
    else if (this.queue.length) this.next();
  }
}

export const deviceQueue = new DeviceQueue();

// The iPhone app tells the page when it stopped the device on its own, and when you took
// over by hand. Leaving the app doesn't stop anything from here: like Pulse Remote, the
// device keeps its last level while another app is open, unless "Stop when I leave the app"
// is on in the app's Settings (the app then sends Stop and tells this page).
if (typeof window !== 'undefined') {
  window.addEventListener('story-native', (e) => {
    const d = (e as CustomEvent).detail ?? {};
    if (d.type === 'stopped') deviceQueue.stoppedByApp();
    else if (d.type === 'manual') deviceQueue.takenOverByApp();
  });
}

export function useDeviceStatus(): DeviceStatus {
  return useSyncExternalStore(deviceQueue.subscribe, deviceQueue.getStatus);
}
