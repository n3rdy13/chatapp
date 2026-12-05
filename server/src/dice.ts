import { randomInt } from 'node:crypto';

// Dice are always rolled here on the server, never by the AI, so results can't be faked.
// Notation: "1d20+3", "2d6", "d100", "3d6+1d4-2". Up to 100 dice per term, up to 1000 sides.

export interface Roll {
  expr: string; // normalised, e.g. "1d20+3"
  dice: { sides: number; results: number[] }[];
  modifier: number;
  total: number;
}

export type RandomInt = (minInclusive: number, maxExclusive: number) => number;

const TERM = /([+-]?)\s*(\d*)d(\d+)|([+-]?)\s*(\d+)/gi;

export function parseDice(input: string): { terms: { sign: 1 | -1; count: number; sides: number }[]; modifier: number } | null {
  const text = input.replace(/\s+/g, '').toLowerCase();
  if (!/^[+-]?(\d*d\d+|\d+)([+-](\d*d\d+|\d+))*$/.test(text) || !text.includes('d')) return null;
  const terms: { sign: 1 | -1; count: number; sides: number }[] = [];
  let modifier = 0;
  for (const m of text.matchAll(TERM)) {
    if (m[3] !== undefined) {
      const count = m[2] ? Number(m[2]) : 1;
      const sides = Number(m[3]);
      if (count < 1 || count > 100 || sides < 2 || sides > 1000) return null;
      terms.push({ sign: m[1] === '-' ? -1 : 1, count, sides });
    } else if (m[5] !== undefined) {
      modifier += (m[4] === '-' ? -1 : 1) * Number(m[5]);
    }
  }
  if (!terms.length || Math.abs(modifier) > 10_000) return null;
  return { terms, modifier };
}

export function roll(input: string, rand: RandomInt = randomInt): Roll | null {
  const parsed = parseDice(input);
  if (!parsed) return null;
  const dice = parsed.terms.map((t) => ({
    sides: t.sides,
    sign: t.sign,
    results: Array.from({ length: t.count }, () => rand(1, t.sides + 1)),
  }));
  const total = dice.reduce((sum, d) => sum + d.sign * d.results.reduce((a, b) => a + b, 0), 0) + parsed.modifier;
  const expr =
    parsed.terms.map((t, i) => `${i === 0 ? (t.sign < 0 ? '-' : '') : t.sign < 0 ? '-' : '+'}${t.count}d${t.sides}`).join('') +
    (parsed.modifier ? `${parsed.modifier > 0 ? '+' : ''}${parsed.modifier}` : '');
  return { expr, dice: dice.map(({ sides, results }) => ({ sides, results })), modifier: parsed.modifier, total };
}

// "🎲 Rolled 1d20+3: [14] + 3 = **17**"
export function describeRoll(r: Roll): string {
  const parts = r.dice.map((d) => `[${d.results.join(', ')}]`).join(' ');
  const mod = r.modifier ? ` ${r.modifier > 0 ? '+' : '−'} ${Math.abs(r.modifier)}` : '';
  const simple = r.dice.length === 1 && r.dice[0].results.length === 1 && !r.modifier;
  return simple ? `🎲 Rolled ${r.expr}: **${r.total}**` : `🎲 Rolled ${r.expr}: ${parts}${mod} = **${r.total}**`;
}

// A message starting "/roll 1d20+3 I try to pick the lock" becomes your text plus the
// server's roll. Returns null if the message isn't a roll command.
export function applyRollCommand(
  content: string,
  rand: RandomInt = randomInt,
): { content: string; roll: Roll } | { error: string } | null {
  const m = /^\/r(?:oll)?\s+(\S+)\s*([\s\S]*)$/i.exec(content.trim());
  if (!m) return null;
  const r = roll(m[1], rand);
  if (!r) return { error: `"${m[1]}" isn't dice I can roll. Try something like 1d20+3 or 2d6.` };
  const text = m[2].trim();
  return { content: `${text ? `${text}\n\n` : ''}${describeRoll(r)}`, roll: r };
}

// Dice the server rolls for the AI each turn (when the rulebook turns this on).
export function aiDice(rand: RandomInt = randomInt): { d20: number[]; d100: number } {
  return { d20: [rand(1, 21), rand(1, 21), rand(1, 21)], d100: rand(1, 101) };
}
