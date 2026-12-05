// These mirror the server's JSON.

export interface Me {
  id: string;
  name: string;
  adult_model_configured?: boolean;
}

export interface StoryCharacter {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  first_message: string;
  example_dialogue: string;
  voice_id: string | null;
  adult: boolean;
}

export type CharacterDraft = Omit<StoryCharacter, 'id'>;

export const emptyDraft = (): CharacterDraft => ({
  name: '',
  description: '',
  personality: '',
  scenario: '',
  first_message: '',
  example_dialogue: '',
  voice_id: null,
  adult: false,
});

export type ImportedCard = Pick<
  StoryCharacter,
  'name' | 'description' | 'personality' | 'scenario' | 'first_message' | 'example_dialogue'
>;

export interface Chat {
  id: string;
  title: string;
  character_id: string;
  character_name?: string;
  adult: boolean;
  active_leaf: string | null;
  updated_at?: string;
}

export interface Message {
  id: string;
  parent_id: string | null;
  role: 'user' | 'assistant' | 'system';
  content: string;
  branch_index?: number;
  branch_count?: number;
  model?: string | null;
  used_backup?: boolean;
}

export interface ChatDetail {
  chat: Chat;
  messages: Message[];
}

export interface Memory {
  id: string;
  chat_id: string;
  fact: string;
  pinned: boolean;
}

export type Source = 'app' | 'server' | 'default' | null;

export interface AppSettings {
  keys: Record<string, { set: boolean; hint?: string; source: Source }>;
  options: { elevenlabs_model: string };
  models: {
    normal: { list: string[]; source: Source };
    adult?: { list: string[]; source: Source };
  };
}

export interface SettingsUpdate {
  keys?: Record<string, string | null>;
  options?: { elevenlabs_model?: string | null };
  models?: { normal?: string[] | null; adult?: string[] | null };
}

export interface ModelInfo {
  id: string;
  name: string;
  context: number;
  prompt_price: number; // dollars per million tokens
  completion_price: number;
  output: string[];
}

export interface OnlineVoice {
  id: string;
  name: string;
  group: string;
  detail?: string;
}

export type OnlineVoices = Record<string, { configured: boolean; voices: OnlineVoice[]; error?: string }>;
