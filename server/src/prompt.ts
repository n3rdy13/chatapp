import type { Message } from './tree.js';
import { deviceInstructions, deviceReminder, deviceState, withDeviceTags, type DeviceUse } from './device.js';

export interface PromptCharacter {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  example_dialogue: string;
  appearance?: string;
  // The character's own instructions for the AI.
  system_prompt?: string;
  // The structured editor's extra parts.
  background?: string;
  speech_style?: string;
  rules?: string;
}

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface PromptScenario {
  name: string;
  premise: string;
}

export interface PromptRulebook {
  name: string;
  rules: string;
  player_dice: boolean;
}

export interface PromptOpts {
  // Who the AI plays. A character chat has one; a scenario has zero or more.
  cast: PromptCharacter[];
  scenario?: PromptScenario | null;
  // World notes. 'before' ones go before the characters, the rest after them.
  lore?: { title: string; content: string; position?: string }[];
  rulebook?: PromptRulebook | null;
  // Dice the server rolled for the AI this turn, if the rulebook asks for them.
  aiDice?: { d20: number[]; d100: number } | null;
  memories: string[];
  path: Message[];
  // What happened in the older messages that are no longer sent (long chats).
  summary?: string | null;
  playerName: string;
  // Everyone writing in the chat. Two names when you play together.
  players?: string[];
  // Who wrote each message (user id -> name), so the AI knows which player said what.
  authorNames?: Record<string, string>;
  // Your own instructions: `own` from Settings (it can replace the built-in opening line),
  // `chat` for this chat only.
  instructions?: { own?: string; replaceBuiltIn?: boolean; chat?: string };
  // The remote device is switched on for this chat: the AI gets its tags, with the names of
  // the saved patterns on the phone that asked for this reply.
  device?: { patterns: string[]; use?: DeviceUse } | null;
  // Who the players are in the story (their personas), when they've described themselves.
  personas?: PromptPersona[];
  // A group chat: the AI writes only `speaker`'s message; the others are in the scene too.
  // speakerOf names the character who wrote each earlier reply (message id -> name).
  group?: { speaker: PromptCharacter & { instructions?: string }; others: PromptCharacter[]; speakerOf: Record<string, string> } | null;
}

export interface PromptPersona {
  name: string;
  pronouns?: string;
  appearance?: string;
  personality?: string;
  example_dialogue?: string;
}

// Pronouns as "she/her", "he/him/his", "they/them/their": subject, object, possessive.
export function pronounSet(text: string | undefined) {
  const parts = (text ?? '').toLowerCase().split(/[\/,\s]+/).filter(Boolean);
  const known: Record<string, [string, string, string, string, string]> = {
    she: ['she', 'her', 'her', 'hers', 'herself'],
    he: ['he', 'him', 'his', 'his', 'himself'],
    they: ['they', 'them', 'their', 'theirs', 'themselves'],
    it: ['it', 'it', 'its', 'its', 'itself'],
  };
  const base = known[parts[0] ?? ''];
  if (base) return { sub: base[0], obj: base[1], poss: base[2], poss_p: base[3], ref: base[4] };
  if (parts.length >= 2) return { sub: parts[0], obj: parts[1], poss: parts[2] ?? parts[1], poss_p: parts[3] ?? parts[2] ?? parts[1], ref: parts[4] ?? `${parts[1]}self` };
  return null;
}

// {{sub}}, {{obj}}, {{poss}}, {{poss_p}} and {{ref}} for the player's pronouns (also with
// "user." in front, as some card sites write them).
export function fillPronouns(text: string, pronouns: string | undefined): string {
  const p = pronounSet(pronouns) ?? { sub: 'they', obj: 'them', poss: 'their', poss_p: 'theirs', ref: 'themselves' };
  return text.replace(/\{\{(?:user\.)?(sub|obj|poss_p|poss|ref)\}\}/gi, (_, k: string) => (p as any)[k.toLowerCase()]);
}

function personaBlock(p: PromptPersona): string {
  const parts: string[] = [];
  if (p.pronouns?.trim()) parts.push(`Pronouns: ${p.pronouns.trim()}`);
  if (p.appearance?.trim()) parts.push(`Appearance: ${p.appearance.trim()}`);
  if (p.personality?.trim()) parts.push(`Personality: ${p.personality.trim()}`);
  if (p.example_dialogue?.trim()) parts.push(`How they talk (example):\n${p.example_dialogue.trim()}`);
  return parts.length ? `### ${p.name}\n${parts.join('\n')}` : '';
}

function worldNotes(lore: { title: string; content: string }[]): string {
  return `## World notes\nBackground that matters right now. Use it naturally; don't recite it.\n\n${lore.map((l) => `### ${l.title}\n${l.content.trim()}`).join('\n\n')}`;
}

function groupNote(players: string[]): string {
  return `## Playing together\n${players.join(' and ')} are playing this story together, each as their own character. Each of their messages starts with the writer's name. Reply to what everyone has just done, give each of them something to react to, and keep track of who did what.`;
}

// Long chats: the summary sent in place of the older messages.
export function summaryBlock(summary: string): string {
  return `## The story so far\nThe earliest part of this story is no longer shown to you. This is what happened in it; what follows carries on from there.\n\n${summary.trim()}`;
}

// "Skip my turn": saved as your message, so the AI carries the scene on by itself.
export const SKIP = '[skip]';
export const isSkip = (text: string) => text.trim() === SKIP;

// {{char}} and {{user}}, as used in community character cards.
export function fillNames(text: string, char: string, user: string): string {
  return text.replace(/\{\{char\}\}|<BOT>/gi, char).replace(/\{\{user\}\}|<USER>/gi, user);
}

function characterBlock(c: PromptCharacter, heading: string): string {
  const parts: string[] = [];
  if (c.description.trim()) parts.push(c.description.trim());
  if (c.appearance?.trim()) parts.push(`Appearance: ${c.appearance.trim()}`);
  if (c.personality.trim()) parts.push(`Personality: ${c.personality.trim()}`);
  if (c.background?.trim()) parts.push(`Background: ${c.background.trim()}`);
  if (c.speech_style?.trim()) parts.push(`How they talk: ${c.speech_style.trim()}`);
  if (c.rules?.trim()) parts.push(`Rules for playing them: ${c.rules.trim()}`);
  if (c.scenario.trim()) parts.push(`Setting: ${c.scenario.trim()}`);
  return `${heading}\n${parts.join('\n\n') || '(no details yet)'}`;
}

// Builds the exact messages sent to the model. This is the heart of the app.
export function buildPrompt(opts: PromptOpts): ChatMsg[] {
  const { cast, scenario, lore = [], rulebook, aiDice, memories, path, playerName, instructions = {} } = opts;
  const players = opts.players?.length ? opts.players : [playerName];
  const group = players.length > 1;
  const both = (word: string) => (group ? `${players.slice(0, -1).join(', ')} ${word} ${players.at(-1)}` : players[0]);
  const withWho = both('and');
  const notFor = both('or');
  const parts: string[] = [];
  const solo = !scenario && cast.length === 1 ? cast[0] : null;
  const own = instructions.own?.trim() ?? '';
  const replace = !!own && !!instructions.replaceBuiltIn;
  // The opening instruction: the app's own, or yours in its place.
  // World notes marked "before the characters" come right after it.
  const beforeLore = lore.filter((l) => l.position === 'before');
  const opening = (builtIn: string) => {
    parts.push(replace ? own : builtIn);
    if (own && !replace) parts.push(`## Instructions\n${own}`);
    if (beforeLore.length) parts.push(worldNotes(beforeLore));
  };

  const g = opts.group;
  if (g) {
    // A group chat: the AI writes one character's message at a time.
    const sp = g.speaker;
    const others = g.others.map((c) => c.name);
    opening(
      `This is a group scene with ${[...others, ...players].join(', ')}. You are playing ${sp.name}. Write only ${sp.name}'s next message, as ${sp.name}: never speak or act for ${[...others, ...players].join(' or ')}. Each earlier message starts with the name of whoever wrote it; don't start yours with a name.`,
    );
    if (sp.system_prompt?.trim()) parts.push(`## How to play ${sp.name}\n${sp.system_prompt.trim()}`);
    if (sp.instructions?.trim()) parts.push(`## For ${sp.name} in this chat\n${sp.instructions.trim()}`);
    parts.push(characterBlock(sp, `## About ${sp.name}`));
    if (g.others.length) {
      parts.push(`## Others in the scene\n\n${g.others.map((c) => characterBlock({ ...c, scenario: '' }, `### ${c.name}`)).join('\n\n')}`);
    }
  } else if (solo) {
    // A one-on-one chat with a character.
    opening(
      `You are playing ${solo.name} in an ongoing story with ${withWho}. Stay in character, move the story forward, and never speak or act for ${notFor}.`,
    );
    if (group) parts.push(groupNote(players));
    if (solo.system_prompt?.trim()) parts.push(`## How to play ${solo.name}\n${solo.system_prompt.trim()}`);
    if (solo.description.trim()) parts.push(`## About ${solo.name}\n${solo.description.trim()}`);
    if (solo.appearance?.trim()) parts.push(`## Appearance\n${solo.appearance.trim()}`);
    if (solo.personality.trim()) parts.push(`## Personality\n${solo.personality.trim()}`);
    if (solo.background?.trim()) parts.push(`## Background\n${solo.background.trim()}`);
    if (solo.speech_style?.trim()) parts.push(`## How ${solo.name} talks\n${solo.speech_style.trim()}`);
    if (solo.rules?.trim()) parts.push(`## Rules for playing ${solo.name}\n${solo.rules.trim()}`);
    if (solo.scenario.trim()) parts.push(`## Setting\n${solo.scenario.trim()}`);
  } else {
    // A scenario: the AI narrates and plays everyone except the player.
    const names = cast.map((c) => c.name);
    opening(
      `You are the narrator of an ongoing interactive story with ${withWho}. ` +
        (names.length
          ? `You voice ${names.length === 1 ? names[0] : `all of these characters: ${names.join(', ')}`}, plus anyone else in the world. `
          : 'You describe the world and voice everyone in it. ') +
        `Move the story forward, keep each character true to themselves, and never speak or act for ${notFor}.`,
    );
    if (group) parts.push(groupNote(players));
    if (scenario?.premise.trim()) parts.push(`## Scenario: ${scenario.name}\n${scenario.premise.trim()}`);
    else if (scenario) parts.push(`## Scenario: ${scenario.name}`);
    if (cast.length) parts.push(`## Characters\n\n${cast.map((c) => characterBlock(c, `### ${c.name}`)).join('\n\n')}`);
    const notes = cast.filter((c) => c.system_prompt?.trim());
    if (notes.length) {
      parts.push(`## How to play them\n${notes.map((c) => `### ${c.name}\n${c.system_prompt!.trim()}`).join('\n\n')}`);
    }
  }

  const personas = (opts.personas ?? []).map(personaBlock).filter(Boolean);
  if (personas.length) parts.push(`## Who ${group ? 'the players are' : `${playerName} is`}\n${personas.join('\n\n')}`);

  const afterLore = lore.filter((l) => l.position !== 'before');
  if (afterLore.length) parts.push(worldNotes(afterLore));

  if (rulebook) {
    const ruleParts: string[] = [];
    if (rulebook.rules.trim()) ruleParts.push(rulebook.rules.trim());
    if (rulebook.player_dice) {
      ruleParts.push(
        `Dice: when ${group ? 'a player' : playerName} tries something risky or uncertain, don't decide the outcome yourself. Stop and ask ${group ? 'that player' : 'them'} to roll, naming the dice and what it's for, e.g. "${group ? `${players[0]}, roll` : 'Roll'} 1d20 for Stealth." Their roll arrives in their next message as "🎲 Rolled …", made by the server. Respect the result.`,
      );
    }
    parts.push(`## Rules (${rulebook.name})\nFollow these rules at all times.\n\n${ruleParts.join('\n\n')}`);
  }
  if (aiDice) {
    parts.push(
      `## Your dice for this reply\nThe server rolled these for you. When a character you play acts and the result is uncertain, use them in order instead of choosing an outcome: d20: ${aiDice.d20.join(', ')}; d100: ${aiDice.d100}. Don't mention the numbers unless it fits the story.`,
    );
  }

  // Matches the formatting buttons in the chat box.
  parts.push(
    `## How ${group ? 'the players write' : `${playerName} writes`}\n*Text in asterisks* is an action, "text in quotes" is speech, and ((text in double brackets)) is an out-of-character note to you. Follow those notes; if one asks you something, answer briefly out of character in ((double brackets)), then carry on with the story.`,
  );

  if (opts.device) parts.push(deviceInstructions(group ? null : playerName, opts.device.patterns, opts.device.use));

  if (instructions.chat?.trim()) parts.push(`## Instructions for this chat\n${instructions.chat.trim()}`);

  if (opts.summary?.trim()) parts.push(summaryBlock(opts.summary));

  if (memories.length) parts.push(`## Things to remember\n${memories.map((m) => `- ${m}`).join('\n')}`);

  const examples = g ? [g.speaker].filter((c) => c.example_dialogue.trim()) : cast.filter((c) => c.example_dialogue.trim());
  if (examples.length) {
    parts.push(
      examples.length === 1 && (solo || g)
        ? `## Example dialogue\n${examples[0].example_dialogue.trim()}`
        : `## Example dialogue\n${examples.map((c) => `### ${c.name}\n${c.example_dialogue.trim()}`).join('\n\n')}`,
    );
  }

  const charName = g?.speaker.name ?? solo?.name ?? (cast.length === 1 ? cast[0].name : 'the narrator');
  const myPronouns = !group ? opts.personas?.[0]?.pronouns : undefined;
  const fill = (t: string) => fillPronouns(fillNames(t, charName, playerName), myPronouns);
  const messages: ChatMsg[] = [{ role: 'system', content: fill(parts.join('\n\n')) }];
  for (const m of path) {
    if (m.role === 'system') continue;
    if (g) {
      // Group: the speaker's own messages are theirs; everyone else's arrive with a name in front.
      const by = m.role === 'assistant' ? (g.speakerOf[m.id] ?? 'Narrator') : (opts.authorNames?.[m.author_id ?? ''] ?? playerName);
      if (m.role === 'assistant' && by === g.speaker.name) messages.push({ role: 'assistant', content: fill(m.content) });
      else if (m.role === 'user' && isSkip(m.content)) messages.push({ role: 'user', content: `((${by} says and does nothing this turn.))` });
      else messages.push({ role: 'user', content: `${by}: ${fill(m.content)}` });
      continue;
    }
    // Together: each player's message starts with their name.
    const author = group && m.role === 'user' ? opts.authorNames?.[m.author_id ?? ''] : undefined;
    if (m.role === 'user' && isSkip(m.content)) {
      const who = author ?? (group ? 'A player' : playerName);
      messages.push({
        role: 'user',
        content: `((${who} skips this turn and says and does nothing. Carry the scene forward on your own: have the characters act, talk and move things along, without speaking or acting for ${notFor}. Then leave room for ${who} to respond.))`,
      });
      continue;
    }
    // With the device on, the AI sees the tags it used before, so it keeps track of what it did.
    const content = opts.device && m.role === 'assistant' ? withDeviceTags(m.content, m.device) : m.content;
    messages.push({ role: m.role, content: author ? `${author}: ${fill(content)}` : fill(content) });
  }
  // The device reminder goes right after the newest message, where it's hardest to overlook.
  if (opts.device) {
    const note = deviceReminder(opts.device.use ?? 'often', deviceState(path.filter((m) => m.role === 'assistant').map((m) => m.device), opts.device.use === 'nonstop'));
    const last = messages[messages.length - 1];
    if (last && last.role === 'user') last.content += `\n\n${note}`;
    else messages.push({ role: 'user', content: note });
  }
  return messages;
}
