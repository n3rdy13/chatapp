import { z } from 'zod';
import type { Message } from './tree.js';
import { deviceInstructions, deviceReminder, deviceState, withDeviceTags, type DeviceUse } from './device.js';
import { fillNames, summaryBlock, type ChatMsg, type PromptCharacter, type PromptScenario } from './prompt.js';

// Story writer mode. A story is a chat with mode = 'story': the AI writes a book with you.
// Your messages are directions ("she finds the letter"), or one of the buttons below; the
// AI's messages are the story itself, read as one flowing text with chapter headings.

// What the buttons send. They're saved as your message so "try again" and versions work.
export const CONTINUE = '[continue]';
export const NEXT_CHAPTER = '[chapter]';
export const ENDING = '[ending]';
export const BUTTONS = [CONTINUE, NEXT_CHAPTER, ENDING];

const fields = {
  premise: z.string().max(6000),
  // The plan, chapter by chapter. Written by "Plan the story" or by you.
  outline: z.string().max(30000),
  pov: z.enum(['first', 'third', 'second']),
  tense: z.enum(['past', 'present']),
  // How long each passage is.
  length: z.enum(['short', 'medium', 'long']),
  // How many chapters the plan has.
  chapters: z.number().int().min(1).max(50),
  // Genre, tone, author style.
  style: z.string().max(400),
  // Whose story it is (the narrator, in the first person).
  focus: z.string().max(100),
};
export const storyOptionsSchema = z.object({
  premise: fields.premise.default(''),
  outline: fields.outline.default(''),
  pov: fields.pov.default('third'),
  tense: fields.tense.default('past'),
  length: fields.length.default('medium'),
  chapters: fields.chapters.default(10),
  style: fields.style.default(''),
  focus: fields.focus.default(''),
});
// Changes to some settings (the rest stay as they are).
export const storyPatchSchema = z.object(fields).partial();
export type StoryOptions = z.infer<typeof storyOptionsSchema>;

export function storyOf(chat: { story?: string | null }): StoryOptions {
  let raw: unknown = {};
  try {
    raw = chat.story ? JSON.parse(chat.story) : {};
  } catch {
    // keep the defaults
  }
  const parsed = storyOptionsSchema.safeParse(raw);
  return parsed.success ? parsed.data : storyOptionsSchema.parse({});
}

const WORDS = {
  short: { passage: '150–250', chapter: '700–1000' },
  medium: { passage: '350–500', chapter: '1500–2000' },
  long: { passage: '700–900', chapter: '2500–3000' },
};

// A chapter heading at the start of a line: "## Chapter 3: The Gate" or "Chapter 3".
const HEADING = /^\s{0,3}#{0,3}\s*Chapter\s+\d+\b/im;
export const CHAPTER_LINE = /^\s{0,3}#{0,3}\s*Chapter\s+(\d+)\b.*$/gim;

// Which chapter "next chapter" would be, given the story written before it.
export function nextChapterNumber(passages: string[]): number {
  const text = passages.join('\n\n');
  const numbers = [...text.matchAll(CHAPTER_LINE)].map((m) => Number(m[1]));
  if (numbers.length) return Math.max(...numbers) + 1;
  // Story written without headings counts as chapter 1.
  return text.trim() ? 2 : 1;
}

function characterBlock(c: PromptCharacter): string {
  const parts: string[] = [];
  if (c.description.trim()) parts.push(c.description.trim());
  if (c.appearance?.trim()) parts.push(`Appearance: ${c.appearance.trim()}`);
  if (c.personality.trim()) parts.push(`Personality: ${c.personality.trim()}`);
  if (c.scenario.trim()) parts.push(`Background: ${c.scenario.trim()}`);
  if (c.background?.trim()) parts.push(`History: ${c.background.trim()}`);
  if (c.speech_style?.trim()) parts.push(`How they talk: ${c.speech_style.trim()}`);
  if (c.rules?.trim()) parts.push(`Keep in mind: ${c.rules.trim()}`);
  if (c.example_dialogue.trim()) parts.push(`How they talk (example):\n${c.example_dialogue.trim()}`);
  return `### ${c.name}\n${parts.join('\n\n') || '(no details yet)'}`;
}

const POV = {
  first: (focus: string) => `first person ("I"), narrated by ${focus || 'the main character'}`,
  third: (focus: string) => `close third person${focus ? `, following ${focus}` : ''}`,
  second: (focus: string) => `second person ("you")${focus ? `, with the reader as ${focus}` : ''}`,
};

export interface StoryPromptOpts {
  title: string;
  options: StoryOptions;
  cast: PromptCharacter[];
  scenario?: PromptScenario | null;
  lore?: { title: string; content: string }[];
  memories: string[];
  path: Message[];
  // Who is writing it with the AI (two names when you write together).
  authors: string[];
  authorNames?: Record<string, string>;
  instructions?: { own?: string; chat?: string };
  // Long stories: leave out the passages before this one (counting only story and direction
  // messages), with a summary of them in their place.
  startAt?: number;
  summary?: string | null;
  // The remote device is on for this story (see device.ts).
  device?: { patterns: string[]; use?: DeviceUse } | null;
}

// The most story text sent each time (about 50,000 words). Older parts are left out; the
// outline and memory keep the thread.
export const MAX_STORY_CHARS = 280_000;

export function buildStoryPrompt(opts: StoryPromptOpts): ChatMsg[] {
  const { options: o, cast, scenario, lore = [], memories, authors, instructions = {} } = opts;
  const words = WORDS[o.length];
  const who = authors.length > 1 ? `${authors.slice(0, -1).join(', ')} and ${authors.at(-1)}` : authors[0];
  const parts: string[] = [
    [
      `You are a skilled novelist writing a story called "${opts.title}" together with ${who}, the author${authors.length > 1 ? 's' : ''}.`,
      `You write the story itself: polished, vivid prose with natural dialogue, in ${POV[o.pov](o.focus.trim())}, ${o.tense} tense.`,
      `The author steers with directions in their messages. Directions are instructions to you, never part of the story: follow them closely, but never repeat, quote or mention them.`,
      'Write only story text: no title, no notes or comments, no questions to the author, no "to be continued", no summary of what comes next. Use a chapter heading only when asked to start a chapter.',
      'Pick up exactly where the story stopped and never repeat earlier text. Keep every character true to their description and to what has already happened. Show, don\'t tell; vary the rhythm of your sentences; avoid clichés.',
      `Unless asked for a chapter, write about ${words.passage} words, ending at a natural pause that leaves room for what comes next. A whole chapter is about ${words.chapter} words. Don't wrap up the story unless asked to write the ending.`,
    ].join('\n'),
  ];
  if (o.style.trim()) parts.push(`## Style\n${o.style.trim()}`);
  if (instructions.own?.trim()) parts.push(`## Instructions\n${instructions.own.trim()}`);
  if (o.premise.trim()) parts.push(`## Premise\n${o.premise.trim()}`);
  if (scenario?.premise.trim()) parts.push(`## Setting: ${scenario.name}\n${scenario.premise.trim()}`);
  if (cast.length) parts.push(`## Characters\n\n${cast.map(characterBlock).join('\n\n')}`);
  if (lore.length) {
    parts.push(
      `## World notes\nBackground that matters right now. Use it naturally; don't recite it.\n\n${lore
        .map((l) => `### ${l.title}\n${l.content.trim()}`)
        .join('\n\n')}`,
    );
  }
  if (o.outline.trim()) {
    parts.push(
      `## Outline\nThe plan for the story (${o.chapters} chapters). Follow it chapter by chapter, but the author's directions come first.\n\n${o.outline.trim()}`,
    );
  }
  if (instructions.chat?.trim()) parts.push(`## Instructions for this story\n${instructions.chat.trim()}`);
  if (opts.device) {
    parts.push(
      `${deviceInstructions(authors.length > 1 ? null : authors[0], opts.device.patterns, opts.device.use)}\nThese tags are the one exception to "write only story text": put them inside the prose at the moment they happen, and write the story around them as if they weren't there.`,
    );
  }
  if (memories.length) parts.push(`## Things to remember\n${memories.map((m) => `- ${m}`).join('\n')}`);

  // The story so far, newest kept when it's too long.
  const all = opts.path.filter((m) => m.role !== 'system');
  let total = 0;
  let start = all.length;
  while (start > 0 && total + all[start - 1].content.length <= MAX_STORY_CHARS) total += all[--start].content.length;
  start = Math.max(start, Math.min(opts.startAt ?? 0, all.length));
  if (opts.summary?.trim()) parts.push(summaryBlock(opts.summary));
  else if (start > 0) parts.push('## Note\nThe beginning of the story is too long to include; what follows is the most recent part.');

  const charName = cast.length === 1 ? cast[0].name : 'the narrator';
  const fill = (t: string) => fillNames(t, charName, authors[0]);
  const messages: ChatMsg[] = [{ role: 'system', content: fill(parts.join('\n\n')) }];
  // Every story passage so far, to work out chapter numbers and whether the story has begun.
  const written = all.filter((m) => m.role === 'assistant').map((m) => m.content);
  let seen = all.slice(0, start).filter((m) => m.role === 'assistant').length;
  const before = () => written.slice(0, seen);
  for (const m of all.slice(start)) {
    if (m.role === 'assistant') {
      seen++;
      messages.push({ role: 'assistant', content: fill(opts.device ? withDeviceTags(m.content, m.device) : m.content) });
      continue;
    }
    const nothingYet = !before().join('').trim();
    let content: string;
    const text = m.content.trim();
    if (text === CONTINUE) {
      content = nothingYet ? 'Begin the story.' : 'Continue the story from exactly where it stopped.';
    } else if (text === NEXT_CHAPTER) {
      const n = nextChapterNumber(before());
      content = `Write Chapter ${n}${o.outline.trim() ? ', following the outline' : ''}. Start with the heading "## Chapter ${n}: <a short title>" on its own line, then the whole chapter.`;
    } else if (text === ENDING) {
      content = 'Write the ending: bring the story to a satisfying close in this passage, resolving the main threads.';
    } else {
      const author = authors.length > 1 ? opts.authorNames?.[m.author_id ?? ''] : undefined;
      content = `${author ? `${author}'s direction` : 'Direction'}: ${fill(text)}\n\n${nothingYet ? 'Begin the story following this direction.' : 'Write the next part of the story following this direction.'}`;
    }
    messages.push({ role: 'user', content });
  }
  // The device reminder goes right after the newest direction, where it's hardest to overlook.
  if (opts.device) {
    const note = deviceReminder(opts.device.use ?? 'often', deviceState(all.filter((m) => m.role === 'assistant').map((m) => m.device), opts.device.use === 'nonstop'));
    const last = messages[messages.length - 1];
    if (last && last.role === 'user') last.content += `\n\n${note}`;
    else messages.push({ role: 'user', content: note });
  }
  return messages;
}

// "Plan the story": the outline, chapter by chapter.
export function outlinePrompt(opts: {
  title: string;
  options: StoryOptions;
  cast: PromptCharacter[];
  scenario?: PromptScenario | null;
  storySoFar: string;
  own?: string;
}): ChatMsg[] {
  const { options: o } = opts;
  const system = [
    `You plan novels. Write an outline for a story called "${opts.title}" in exactly ${o.chapters} chapters.`,
    `Format: one line per chapter, "Chapter N: <title> — <2 to 4 sentences: what happens, who is involved, how it ends>". No other text before or after.`,
    'Give the story a clear arc: a hook, rising stakes, a turning point near the middle, a climax and a resolution. Each chapter should move the story forward and end with a reason to keep reading. Use the characters as described.',
    opts.storySoFar.trim() ? 'Part of the story is already written: the outline must fit it and continue from it.' : '',
    opts.own?.trim() ? `Instructions from the author:\n${opts.own.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const material = [
    o.premise.trim() ? `## Premise\n${o.premise.trim()}` : '## Premise\n(none given: invent one that suits the characters)',
    o.style.trim() ? `## Style\n${o.style.trim()}` : '',
    opts.scenario?.premise.trim() ? `## Setting: ${opts.scenario.name}\n${opts.scenario.premise.trim()}` : '',
    opts.cast.length ? `## Characters\n\n${opts.cast.map(characterBlock).join('\n\n')}` : '',
    `## Point of view\n${POV[o.pov](o.focus.trim())}, ${o.tense} tense.`,
    opts.storySoFar.trim() ? `## Written so far\n${opts.storySoFar.slice(-40000)}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: material },
  ];
}

// For pictures and the lock screen: the story's own words without your directions.
export const isButton = (text: string) => BUTTONS.includes(text.trim());
export { HEADING as CHAPTER_HEADING };
