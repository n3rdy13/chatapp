import type { Message } from './tree.js';

export interface PromptCharacter {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  example_dialogue: string;
}

export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

// Builds the exact messages sent to the model. This is the heart of the app:
// later phases add lore entries, rulebook text and rolled outcomes at the marked spots.
export function buildPrompt(opts: {
  character: PromptCharacter;
  memories: string[];
  path: Message[];
  playerName: string;
}): ChatMsg[] {
  const { character: c, memories, path, playerName } = opts;
  const parts: string[] = [];
  parts.push(
    `You are playing ${c.name} in an ongoing story with ${playerName}. Stay in character, move the story forward, and never speak or act for ${playerName}.`,
  );
  if (c.description.trim()) parts.push(`## About ${c.name}\n${c.description.trim()}`);
  if (c.personality.trim()) parts.push(`## Personality\n${c.personality.trim()}`);
  if (c.scenario.trim()) parts.push(`## Setting\n${c.scenario.trim()}`);
  // Phase 2: lore entries retrieved for this turn go here.
  // Phase 2: rulebook text and server-rolled outcomes go here.
  if (memories.length) parts.push(`## Things to remember\n${memories.map((m) => `- ${m}`).join('\n')}`);
  if (c.example_dialogue.trim()) parts.push(`## Example dialogue\n${c.example_dialogue.trim()}`);

  const messages: ChatMsg[] = [{ role: 'system', content: parts.join('\n\n') }];
  for (const m of path) {
    if (m.role === 'system') continue;
    messages.push({ role: m.role, content: m.content });
  }
  return messages;
}
