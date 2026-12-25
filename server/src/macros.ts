import { randomInt } from 'node:crypto';
import { roll } from './dice.js';

// Macros: {{...}} in character cards, lore notes, instructions, quick replies and your own
// messages, filled in before the AI sees them. The ones most apps use, plus a few more:
//
//   {{char}} {{user}}                      names
//   {{date}} {{time}} {{weekday}} {{isodate}} {{isotime}}
//   {{random::a::b::c}} or {{random:a,b,c}} one at random, each time
//   {{pick::a::b::c}}                       one at random, but the same one every time in this chat
//   {{roll:2d6+1}} or {{roll::d20}}         dice, rolled on the server
//   {{getvar::name}} {{setvar::name::value}} {{addvar::name::5}} {{incvar::name}} {{decvar::name}}
//   {{getglobalvar::name}} ... the same for variables that belong to you, in every chat
//   {{if::{{getvar::hp}} < 5}}...{{else}}...{{/if}}   compare: == != > < >= <= contains
//   {{gen::Weather}}                        a roll of one of your generators
//   {{lastMessage}} {{lastUserMessage}} {{lastCharMessage}} {{newline}} {{// a comment}}
//
// Anything else in {{ }} is left as it is.

export interface GeneratorItem {
  text: string;
  weight: number;
}

export interface MacroContext {
  char: string;
  user: string;
  // This chat's variables and your own (changed in place by setvar and the like).
  vars: Map<string, string>;
  globals: Map<string, string>;
  // Generators by name (any case).
  generators?: Map<string, GeneratorItem[]>;
  // Generator rolls made while filling in, for showing what came up.
  rolled?: { name: string; result: string }[];
  // Stable choices for {{pick}} (usually the chat id).
  seed?: string;
  random?: () => number;
  now?: Date;
  timeZone?: string;
  lastMessage?: string;
  lastUserMessage?: string;
  lastCharMessage?: string;
  // Only these macros are filled in (others are left as they are). Used for the AI's own text.
  only?: Set<string>;
}

type Node = { t: 'text'; v: string } | { t: 'macro'; parts: Node[] } | { t: 'if'; cond: Node[]; then: Node[]; else: Node[] };

const MAX_STEPS = 5000;
const MAX_OUTPUT = 200_000;
const MAX_GEN_DEPTH = 5;

// Reads the text into pieces: plain text, {{macros}} (which can hold macros) and if-blocks.
function parse(s: string, pos: number, stops: string[]): { nodes: Node[]; pos: number; stop: string | null } {
  const nodes: Node[] = [];
  let text = '';
  while (pos < s.length) {
    const open = s.indexOf('{{', pos);
    if (open < 0) {
      text += s.slice(pos);
      pos = s.length;
      break;
    }
    text += s.slice(pos, open);
    const inner = parseInner(s, open + 2);
    if (!inner) {
      // No closing braces: the rest is plain text.
      text += s.slice(open);
      pos = s.length;
      break;
    }
    const head = inner.parts[0]?.t === 'text' ? inner.parts[0].v : '';
    const plain = inner.parts.every((p) => p.t === 'text') ? head.trim().toLowerCase() : null;
    if (plain !== null && stops.includes(plain)) {
      if (text) nodes.push({ t: 'text', v: text });
      return { nodes, pos: inner.end, stop: plain };
    }
    const ifHead = /^\s*if(::|\s+)/i.exec(head);
    if (ifHead) {
      if (text) nodes.push({ t: 'text', v: text });
      text = '';
      const cond: Node[] = [{ t: 'text', v: head.slice(ifHead[0].length) }, ...inner.parts.slice(1)];
      const thenPart = parse(s, inner.end, ['else', '/if']);
      let elsePart: Node[] = [];
      let after = thenPart.pos;
      if (thenPart.stop === 'else') {
        const e = parse(s, thenPart.pos, ['/if']);
        elsePart = e.nodes;
        after = e.pos;
      }
      nodes.push({ t: 'if', cond, then: thenPart.nodes, else: elsePart });
      pos = after;
      continue;
    }
    if (text) nodes.push({ t: 'text', v: text });
    text = '';
    nodes.push({ t: 'macro', parts: inner.parts });
    pos = inner.end;
  }
  if (text) nodes.push({ t: 'text', v: text });
  return { nodes, pos, stop: null };
}

// What's inside {{ }} starting at pos (just after the opening braces), up to the matching }}.
function parseInner(s: string, pos: number): { parts: Node[]; end: number } | null {
  const parts: Node[] = [];
  let text = '';
  while (pos < s.length) {
    const close = s.indexOf('}}', pos);
    const open = s.indexOf('{{', pos);
    if (close < 0) return null;
    if (open >= 0 && open < close) {
      text += s.slice(pos, open);
      const nested = parseInner(s, open + 2);
      if (!nested) return null;
      if (text) parts.push({ t: 'text', v: text });
      text = '';
      parts.push({ t: 'macro', parts: nested.parts });
      pos = nested.end;
      continue;
    }
    text += s.slice(pos, close);
    if (text) parts.push({ t: 'text', v: text });
    return { parts, end: close + 2 };
  }
  return null;
}

const isNumber = (v: string) => v.trim() !== '' && Number.isFinite(Number(v));

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Picks from weighted items.
export function pickWeighted(items: GeneratorItem[], random: () => number = Math.random): GeneratorItem | null {
  const usable = items.filter((i) => i.weight > 0 && i.text.trim());
  const total = usable.reduce((s, i) => s + i.weight, 0);
  if (!total) return null;
  let n = random() * total;
  for (const i of usable) {
    n -= i.weight;
    if (n < 0) return i;
  }
  return usable[usable.length - 1];
}

// "a < 5", "{{getvar::mood}} == happy", "name contains Ann", or just a value (true unless
// empty, 0 or false).
export function testCondition(cond: string): boolean {
  const m = /^([\s\S]*?)\s*(==|!=|>=|<=|>|<|\bnot contains\b|\bcontains\b)\s*([\s\S]*)$/i.exec(cond.trim());
  if (!m) {
    const v = cond.trim().toLowerCase();
    if (v.startsWith('!')) return !testCondition(v.slice(1));
    return v !== '' && v !== '0' && v !== 'false' && v !== 'no';
  }
  const [, rawA, op, rawB] = m;
  const a = rawA.trim();
  const b = rawB.trim();
  const numeric = isNumber(a) && isNumber(b);
  const x = numeric ? Number(a) : a.toLowerCase();
  const y = numeric ? Number(b) : b.toLowerCase();
  switch (op.toLowerCase()) {
    case '==':
      return x === y;
    case '!=':
      return x !== y;
    case '>':
      return x > y;
    case '<':
      return x < y;
    case '>=':
      return x >= y;
    case '<=':
      return x <= y;
    case 'contains':
      return String(x).includes(String(y));
    default:
      return !String(x).includes(String(y));
  }
}

export function runMacros(text: string, ctx: MacroContext): string {
  if (!text.includes('{{')) return text;
  const random = ctx.random ?? Math.random;
  const now = ctx.now ?? new Date();
  const tz = ctx.timeZone;
  let steps = 0;
  let genDepth = 0;

  const fmt = (o: Intl.DateTimeFormatOptions) => now.toLocaleString('en-US', { ...o, timeZone: tz });
  const pad = (n: number) => String(n).padStart(2, '0');
  const iso = () => {
    // The date where you are, not in UTC.
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((p) => [p.type, p.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${pad(Number(parts.hour))}:${parts.minute}` };
  };

  const varOp = (store: Map<string, string>, op: string, args: string[]): string => {
    const name = (args[0] ?? '').trim();
    if (!name) return '';
    const current = store.get(name) ?? '';
    switch (op) {
      case 'get':
        return current;
      case 'set':
        store.set(name, args.slice(1).join('::'));
        return '';
      case 'add': {
        const add = args.slice(1).join('::');
        store.set(name, isNumber(add) && (isNumber(current) || current === '') ? String(Number(current || 0) + Number(add)) : current + add);
        return '';
      }
      case 'inc':
        store.set(name, String(Number(isNumber(current) ? current : 0) + 1));
        return '';
      case 'dec':
        store.set(name, String(Number(isNumber(current) ? current : 0) - 1));
        return '';
    }
    return '';
  };

  const generator = (name: string): string | null => {
    const items = ctx.generators?.get(name.trim().toLowerCase());
    if (!items) return null;
    const item = pickWeighted(items, random);
    if (!item) return '';
    // A result can use macros too (another generator, dice...), a few levels deep.
    let result = item.text;
    if (genDepth < MAX_GEN_DEPTH && result.includes('{{')) {
      genDepth++;
      result = evalNodes(parse(result, 0, []).nodes);
      genDepth--;
    }
    ctx.rolled?.push({ name: name.trim(), result });
    return result;
  };

  const call = (raw: string): string => {
    const inner = raw.trim();
    if (inner.startsWith('//')) return '';
    let name: string;
    let args: string[];
    if (inner.includes('::')) {
      [name, ...args] = inner.split('::');
    } else {
      const m = /^([\w.]+):([\s\S]*)$/.exec(inner);
      if (m) {
        name = m[1];
        args = [m[2]];
      } else {
        name = inner;
        args = [];
      }
    }
    const key = name.trim().toLowerCase();
    const keep = `{{${raw}}}`;
    if (ctx.only && !ctx.only.has(key)) return keep;
    switch (key) {
      case 'char':
      case 'bot':
        return ctx.char;
      case 'user':
        return ctx.user;
      case 'newline':
        return '\n';
      case 'noop':
        return '';
      case 'date':
        return fmt({ month: 'long', day: 'numeric', year: 'numeric' });
      case 'time':
        return fmt({ hour: 'numeric', minute: '2-digit' });
      case 'weekday':
        return fmt({ weekday: 'long' });
      case 'isodate':
        return iso().date;
      case 'isotime':
        return iso().time;
      case 'random':
      case 'pick': {
        const list = args.length === 1 && !inner.includes('::') ? args[0].split(',') : args;
        const choices = list.map((c) => c.trim()).filter((c, i, all) => c || all.length === 1);
        if (!choices.length) return '';
        if (key === 'pick') return choices[hash(`${ctx.seed ?? ''}|${list.join('|')}`) % choices.length];
        return choices[Math.floor(random() * choices.length)];
      }
      case 'roll':
      case 'dice': {
        const expr = (args[0] ?? '').trim();
        const r = roll(/^\d+$/.test(expr) ? `1d${expr}` : expr, (lo, hi) => (ctx.random ? lo + Math.floor(random() * (hi - lo)) : randomInt(lo, hi)));
        return r ? String(r.total) : keep;
      }
      case 'getvar':
      case 'setvar':
      case 'addvar':
      case 'incvar':
      case 'decvar':
        return varOp(ctx.vars, key.slice(0, 3), args);
      case 'getglobalvar':
      case 'setglobalvar':
      case 'addglobalvar':
      case 'incglobalvar':
      case 'decglobalvar':
        return varOp(ctx.globals, key.slice(0, 3), args);
      case 'gen':
      case 'generator': {
        const result = generator(args.join('::'));
        return result ?? keep;
      }
      case 'lastmessage':
        return ctx.lastMessage ?? '';
      case 'lastusermessage':
        return ctx.lastUserMessage ?? '';
      case 'lastcharmessage':
        return ctx.lastCharMessage ?? '';
    }
    return keep;
  };

  const evalNodes = (nodes: Node[]): string => {
    let out = '';
    for (const n of nodes) {
      if (++steps > MAX_STEPS || out.length > MAX_OUTPUT) break;
      if (n.t === 'text') out += n.v;
      else if (n.t === 'macro') out += call(evalNodes(n.parts));
      else if (ctx.only) out += `{{if::${evalNodes(n.cond)}}}${evalNodes(n.then)}${n.else.length ? `{{else}}${evalNodes(n.else)}` : ''}{{/if}}`;
      else out += evalNodes(testCondition(evalNodes(n.cond)) ? n.then : n.else);
    }
    return out;
  };

  return evalNodes(parse(text, 0, []).nodes).slice(0, MAX_OUTPUT);
}

// The macros the AI may use in its own replies (when the chat lets it roll generators).
export const AI_MACROS = new Set(['gen', 'generator', 'roll', 'dice']);
