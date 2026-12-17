// The remote device (Pulse Remote): the AI controls it with tags in its reply, like
// [[device 4]], [[device 5 20s]], [[device stop]] or [[device pattern Waves]].
// Tags are taken out of the saved text (so nobody reads or hears them) and kept as a list
// of actions with the place in the text where each one happened.
//
// The web app has its own copy of this parser (web/src/device.ts) to act on tags as a
// reply streams in. Keep the two in step.

export const DEVICE_MAX_LEVEL = 7; // frequencies 8-15 are calculated but untested on the device
export const DEVICE_MAX_SECONDS = 600;

export type DeviceAction =
  | { kind: 'level'; level: number; seconds?: number }
  | { kind: 'stop' }
  | { kind: 'pattern'; name: string; seconds?: number };

export type PlacedAction = DeviceAction & { at: number };

// [[device ...]] with some slack for how models write it: [[Device: 4]], [[ device - stop ]].
const TAG = /\[\[\s*device\b\s*[:\-]?\s*([^\]\n]{0,80}?)\s*\]\]/gi;

function seconds(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?$/i);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] && /^m/i.test(m[2]) ? 60 : 1);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.round(n), DEVICE_MAX_SECONDS);
}

// One tag's inside ("5 20s", "stop", "pattern Waves 1m") as an action, or null if it makes no sense.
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
    if (!name) return null;
    return { kind: 'pattern', name, ...(secs ? { seconds: secs } : {}) };
  }
  return null;
}

// Takes the tags out of a reply: the clean text, and the actions with where they were.
// The spaces around a tag go with it, and a tag on a line of its own takes the line with it.
export function extractDeviceTags(text: string): { text: string; actions: PlacedAction[] } {
  const actions: PlacedAction[] = [];
  let out = '';
  let last = 0;
  for (const m of text.matchAll(TAG)) {
    let s = m.index!;
    let e = s + m[0].length;
    while (e < text.length && (text[e] === ' ' || text[e] === '\t')) e++;
    const lineStart = s === 0 || text[s - 1] === '\n';
    if (lineStart && text[e] === '\n') {
      e++;
      // A blank line on both sides: keep just one.
      if ((s < 2 || text[s - 2] === '\n') && text[e] === '\n') e++;
    }
    else if (e >= text.length || text[e] === '\n') while (s > last && (text[s - 1] === ' ' || text[s - 1] === '\t')) s--;
    out += text.slice(last, s);
    last = e;
    const action = parseDeviceTag(m[1]);
    if (action) actions.push({ ...action, at: out.length });
  }
  if (!last) return { text, actions };
  out += text.slice(last);
  const lead = out.length - out.trimStart().length;
  const clean = out.trim();
  return { text: clean, actions: actions.map((a) => ({ ...a, at: Math.min(Math.max(a.at - lead, 0), clean.length) })) };
}

// How an action is written as a tag (for the AI's own earlier replies in the prompt).
export function deviceTag(a: DeviceAction): string {
  if (a.kind === 'stop') return '[[device stop]]';
  const t = a.seconds ? ` ${a.seconds}s` : '';
  return a.kind === 'level' ? `[[device ${a.level}${t}]]` : `[[device pattern ${a.name}${t}]]`;
}

// Puts the tags back into a saved reply, so the AI sees what it did before.
export function withDeviceTags(text: string, actions: PlacedAction[] | null | undefined): string {
  if (!actions?.length) return text;
  let out = '';
  let last = 0;
  for (const a of [...actions].sort((x, y) => x.at - y.at)) {
    const at = Math.max(last, Math.min(a.at, text.length));
    out += text.slice(last, at);
    if (out && !/\s$/.test(out)) out += ' ';
    out += deviceTag(a);
    if (at < text.length && !/^\s/.test(text.slice(at))) out += ' ';
    last = at;
  }
  return out + text.slice(last);
}

// 'nonstop': the device stays on the whole time the chat is open; the AI only changes its
// strength or pattern (the app eases a stop tag to level 1 and keeps it going between tags).
export type DeviceUse = 'sometimes' | 'often' | 'always' | 'nonstop';
export const DEVICE_USES: DeviceUse[] = ['sometimes', 'often', 'always', 'nonstop'];
export const asDeviceUse = (v: unknown): DeviceUse => (DEVICE_USES.includes(v as DeviceUse) ? (v as DeviceUse) : 'often');

// How the setting is worded to the AI.
const USE_RULE: Record<DeviceUse, string> = {
  sometimes: 'Use it at the story\'s big moments, and change it when the scene changes.',
  often: 'Use it in most replies while a scene is active: set a strength early in the reply, and change it as things build or ease. Don\'t leave a reply without a tag unless the scene is calm or over.',
  always: 'Put at least one device tag in every reply while the scene is active, and keep changing the strength as the scene moves. Only stop it when the scene ends or someone asks.',
  nonstop:
    'The device stays on the whole time: never switch it off and never use [[device stop]]. Put at least one device tag in every reply and keep varying the strength as the scene moves, building up and easing off; in calm moments ease down to 1 or 2 instead of stopping.',
};

// What the device was last told to do, from the AI's own earlier tags (newest reply first).
// In nonstop mode the app keeps it running, so a timed tag doesn't mean it switched off.
export function deviceState(history: (PlacedAction[] | null | undefined)[], nonstop = false): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const list = history[i];
    if (!list?.length) continue;
    const last = [...list].sort((x, y) => x.at - y.at)[list.length - 1];
    if (last.kind === 'stop') return nonstop ? 'level 1' : 'off';
    if (nonstop) return last.kind === 'level' ? `level ${last.level}` : `pattern ${last.name}`;
    if (last.kind === 'level') return last.seconds ? `level ${last.level} (set for ${last.seconds}s, so it may already have switched off)` : `level ${last.level}`;
    return `pattern ${last.name}${last.seconds ? ` (set for ${last.seconds}s)` : ''}`;
  }
  return nonstop ? 'not started yet' : 'off';
}

// A short reminder placed right after the newest message, where the AI pays the most attention.
export function deviceReminder(use: DeviceUse, state: string): string {
  return `((Remote reminder: the device is on for this chat and currently ${state}. ${USE_RULE[use]} Tags are hidden, so never mention them.))`;
}

// The instructions the AI gets when the remote is switched on for a chat.
// `who` is the player's name, or null when several people play together.
export function deviceInstructions(who: string | null, patterns: string[], use: DeviceUse = 'often'): string {
  const subject = who ?? 'The players';
  const them = who ?? 'them';
  const whose = who ? `${who}'s` : "the players'";
  const names = patterns.length ? patterns.map((p) => p.trim()).filter(Boolean).slice(0, 20) : [];
  const nonstop = use === 'nonstop';
  return [
    `## The remote device`,
    `${subject} ${who ? 'has' : 'have'} a remote-controlled vibrating device connected to this chat, and you control it. To change it, put a tag in your reply at the moment in the story where it should happen:`,
    `- [[device 1]] to [[device ${DEVICE_MAX_LEVEL}]] sets the strength (1 is gentle, ${DEVICE_MAX_LEVEL} is the strongest). It stays at that strength until your next tag.`,
    nonstop ? '' : `- Add a time to hold it and then switch off, like [[device 5 20s]] or [[device 3 2m]].`,
    nonstop ? '' : `- [[device stop]] switches it off.`,
    names.length
      ? `- [[device pattern NAME]] plays one of ${whose} saved patterns over and over${nonstop ? '' : ' (add a time to limit it)'}: ${names.join(', ')}.`
      : '',
    nonstop
      ? `Tags are hidden from ${them} and carried out as your words appear, in order. ${USE_RULE[use]} If ${who ?? 'someone'} asks for a break, ease it down to 1; ${who ? `${who} has` : 'they have'} a Stop button for a full stop. Never mention the tags or the numbers in the story.`
      : `Tags are hidden from ${them} and carried out as your words appear, in order: a tag with a time finishes before the next one starts. ${USE_RULE[use]} Switch it off when the scene winds down or when ${who ?? 'someone'} asks. Never mention the tags or the numbers in the story.`,
  ]
    .filter(Boolean)
    .join('\n');
}
