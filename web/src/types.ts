// These mirror the server's JSON.

export interface Me {
  id: string;
  name: string;
  // How you look, for pictures and videos that show you.
  appearance?: string;
  // A picture of you, used to keep your look the same in pictures; photo_made: made by the app.
  photo_id?: string | null;
  photo_made?: boolean;
  adult_model_configured?: boolean;
}

// Who a library item belongs to. Everything is private to whoever made it unless they share
// it; shared things can be used by the other person but only changed by the one who made it.
export interface Owned {
  created_by?: string;
  shared?: boolean;
  mine?: boolean;
  owner_name?: string | null;
}
export type LibraryKind = 'characters' | 'scenarios' | 'lorebooks' | 'rulebooks' | 'generators';

export interface StoryCharacter extends Owned {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  first_message: string;
  example_dialogue: string;
  voice_id: string | null;
  adult: boolean;
  lorebook_ids: string[];
  appearance: string;
  system_prompt: string;
  portrait_id?: string | null;
  // The structured editor's extra parts.
  speech_style: string;
  background: string;
  rules: string;
  alternate_greetings: string[];
  creator: string;
  creator_notes: string;
  folder: string;
  tags: string[];
  // Imported cards: the card as it came (JSON text), kept so an export gives back everything.
  card_original?: string | null;
  card_source?: string | null;
}

// What the server sends back on top of a character's own fields.
export interface CharacterExtras {
  favorite?: boolean;
  has_original?: boolean;
  tag_colors?: Record<string, string>;
  created_at?: string;
  updated_at?: string;
}

export type CharacterDraft = Omit<StoryCharacter, 'id' | 'portrait_id' | keyof Owned>;

export const emptyDraft = (): CharacterDraft => ({
  name: '',
  description: '',
  personality: '',
  scenario: '',
  first_message: '',
  example_dialogue: '',
  voice_id: null,
  adult: false,
  lorebook_ids: [],
  appearance: '',
  system_prompt: '',
  speech_style: '',
  background: '',
  rules: '',
  alternate_greetings: [],
  creator: '',
  creator_notes: '',
  folder: '',
  tags: [],
});

export type ImportedCard = Pick<
  StoryCharacter,
  'name' | 'description' | 'personality' | 'scenario' | 'first_message' | 'example_dialogue' | 'system_prompt'
> &
  Partial<
    Pick<
      StoryCharacter,
      'appearance' | 'speech_style' | 'background' | 'rules' | 'alternate_greetings' | 'creator' | 'creator_notes' | 'tags' | 'card_original'
    >
  > & {
  // Which kind of file it was, e.g. "Tavern card V2 (PNG)".
  format?: string;
  lorebook?: LorebookDraft;
  // From an online card: its picture (base64), whether it's for adults, and where it came from.
  picture?: string;
  adult?: boolean;
  source?: string;
};

// A character card found online.
export interface CardHit {
  site: 'chub';
  url: string;
  name: string;
  tagline: string;
  tags: string[];
  creator: string;
  picture: string | null;
  stars: number;
  downloads: number;
  tokens: number;
  adult: boolean;
}
export type CardSort = 'download_count' | 'star_count' | 'last_activity_at' | 'trending_downloads';

// One of a character's extra reference pictures, or one you add for a single picture.
export interface CharacterRef {
  id: string;
  label: string;
}
export interface PictureRef {
  fileBase64: string;
  label: string;
}

export interface Chat {
  id: string;
  title: string;
  character_id: string | null;
  character_name?: string | null;
  scenario_id?: string | null;
  scenario_name?: string | null;
  adult: boolean;
  auto_picture?: boolean;
  // The AI may use the remote device (Pulse Remote) in this chat.
  device_enabled?: boolean;
  // How often the AI should use it.
  device_use?: DeviceUse;
  system_prompt?: string;
  // Played together: both of you see it and write in it.
  together?: boolean;
  created_by?: string;
  owner_name?: string;
  // The character's portrait (for a scenario, the first cast member who has one).
  portrait_id?: string | null;
  active_leaf: string | null;
  updated_at?: string;
  // 'story': the AI writes a book with you (story writer mode); 'group': several characters.
  mode?: 'chat' | 'story' | 'group';
  // A group chat: how the next speaker is chosen.
  turn_mode?: TurnMode;
  // Course correction: the note the AI follows, and how often it's made by itself (0: never).
  course_note?: string;
  course_every?: number;
  // Memory facts are pulled out of the chat by the app (on unless switched off).
  auto_memory?: boolean;
  // A reply is being written right now (on the server, even with the chat closed).
  replying?: boolean;
}

// Steering one reply (nothing is saved).
export interface Steer {
  length?: 'short' | 'medium' | 'long';
  pace?: 'slower' | 'faster';
  tone?: string;
  fresh?: boolean;
  instruction?: string;
  prefill?: string;
}

export interface QuickReply {
  id?: string;
  label: string;
  text: string;
}

// A story's settings.
export interface StoryOptions {
  premise: string;
  outline: string;
  pov: 'first' | 'third' | 'second';
  tense: 'past' | 'present';
  length: 'short' | 'medium' | 'long';
  chapters: number;
  style: string;
  focus: string;
}

export interface Message {
  id: string;
  parent_id: string | null;
  role: 'user' | 'assistant' | 'system';
  content: string;
  author_id?: string | null;
  branch_index?: number;
  branch_count?: number;
  model?: string | null;
  // The company (host) that ran the model for this reply, when known.
  provider?: string | null;
  used_backup?: boolean;
  // gens: generators rolled for this reply (every turn, or by the AI).
  rolls?: { player?: Roll; ai?: { d20: number[]; d100: number }; gens?: { name: string; result: string }[] } | null;
  lore_used?: { title: string; reason: string }[] | null;
  // A group chat: the character who wrote this reply.
  speaker_id?: string | null;
}

export interface Roll {
  expr: string;
  dice: { sides: number; results: number[] }[];
  modifier: number;
  total: number;
}

export interface ChatDetail {
  chat: Chat;
  messages: Message[];
  cast: { id: string; name: string; voice_id: string | null; portrait_id?: string | null }[];
  pictures: Picture[];
  videos: Video[];
  comics?: Comic[];
  players?: { id: string; name: string }[];
  scenario: { id: string; name: string } | null;
  rulebook: { id: string; name: string; player_dice: boolean; ai_dice: boolean } | null;
  // Stories only.
  story?: StoryOptions;
  // Chapters being written by themselves on the server.
  writing?: { done: number; total: number; stop: boolean; by: string } | null;
  write_error?: string | null;
  // Group chats: the members and their settings.
  members?: GroupMember[];
  // The names players go by in this chat (their personas), by user id.
  persona_names?: Record<string, string>;
}

export type TurnMode = 'rotate' | 'addressed' | 'smart';

export interface GroupMember {
  id: string;
  name: string;
  portrait_id?: string | null;
  voice_id?: string | null;
  joined_at?: string;
  sees_all: boolean;
  model: string | null;
  instructions: string;
  muted: boolean;
}

export interface Persona {
  id: string;
  name: string;
  ai_name: string;
  pronouns: string;
  appearance: string;
  personality: string;
  example_dialogue: string;
  adult: boolean;
  is_default: boolean;
  chat_id: string | null;
  lorebook_ids: string[];
}
export type PersonaDraft = Omit<Persona, 'id' | 'chat_id'> & { chat_id?: string | null };
export const emptyPersona = (): PersonaDraft => ({
  name: '',
  ai_name: '',
  pronouns: '',
  appearance: '',
  personality: '',
  example_dialogue: '',
  adult: false,
  is_default: false,
  lorebook_ids: [],
});

// ---- library: lorebooks, rulebooks, scenarios ----

export type LoreLogic = 'and_any' | 'and_all' | 'not_any' | 'not_all';
export type LorePosition = 'before' | 'after' | 'depth';
export type LoreRole = 'system' | 'user' | 'assistant';

export interface LoreEntry {
  id?: string; // missing until saved
  title: string;
  // A word, or a pattern written like /dragons?/i.
  keys: string[];
  content: string;
  always_on: boolean;
  enabled: boolean;
  priority: number;
  secondary_keys: string[];
  logic: LoreLogic;
  position: LorePosition;
  depth: number;
  role: LoreRole;
  probability: number;
  case_sensitive: boolean;
  whole_words: boolean;
}

export type LoreFileFormat = 'st' | 'novelai' | 'agnai';

export interface LoreCheck {
  entry_id: string;
  title: string;
  book: string;
  used: boolean;
  why: string;
  position: LorePosition;
}

export interface GeneratorItem {
  text: string;
  weight: number;
}

export interface Generator extends Owned {
  id: string;
  name: string;
  description: string;
  items: GeneratorItem[];
  adult: boolean;
}

export type GeneratorDraft = Pick<Generator, 'name' | 'description' | 'items' | 'adult'>;
export const emptyGenerator = (): GeneratorDraft => ({ name: '', description: '', items: [{ text: '', weight: 1 }], adult: false });

export interface ChatGenerator {
  generator_id: string;
  name: string;
  each_turn: boolean;
  ai_can_roll: boolean;
}

export interface Variables {
  chat: Record<string, string>;
  mine: Record<string, string>;
}

export interface Lorebook extends Owned {
  id: string;
  name: string;
  description: string;
  scan_depth: number;
  budget: number;
  adult: boolean;
  entry_count?: number;
  entries?: LoreEntry[];
  // You use it in all your chats.
  global?: boolean;
}

export type LorebookDraft = Omit<Lorebook, 'id' | 'entry_count' | 'entries' | 'adult' | 'global' | keyof Owned> & {
  adult?: boolean;
  entries: LoreEntry[];
  // Which app an imported book came from.
  format?: string;
};

export const entryDefaults = {
  secondary_keys: [] as string[],
  logic: 'and_any' as LoreLogic,
  position: 'after' as LorePosition,
  depth: 4,
  role: 'system' as LoreRole,
  probability: 100,
  case_sensitive: false,
  whole_words: true,
};
export const emptyEntry = (): LoreEntry => ({ title: '', keys: [], content: '', always_on: false, enabled: true, priority: 0, ...entryDefaults });
export const emptyLorebook = (): LorebookDraft => ({ name: '', description: '', scan_depth: 4, budget: 4000, adult: false, entries: [] });

export interface Rulebook extends Owned {
  id: string;
  name: string;
  rules: string;
  player_dice: boolean;
  ai_dice: boolean;
  adult: boolean;
}
export type RulebookDraft = Omit<Rulebook, 'id' | keyof Owned>;
export const emptyRulebook = (): RulebookDraft => ({ name: '', rules: '', player_dice: true, ai_dice: false, adult: false });

export interface Scenario extends Owned {
  id: string;
  name: string;
  premise: string;
  opening: string;
  rulebook_id: string | null;
  adult: boolean;
  character_ids: string[];
  characters: { id: string; name: string }[];
  lorebook_ids: string[];
  lorebooks: { id: string; name: string }[];
  rulebook: { id: string; name: string } | null;
}
export type ScenarioDraft = Pick<Scenario, 'name' | 'premise' | 'opening' | 'rulebook_id' | 'adult' | 'character_ids' | 'lorebook_ids'>;
export const emptyScenario = (): ScenarioDraft => ({
  name: '',
  premise: '',
  opening: '',
  rulebook_id: null,
  adult: false,
  character_ids: [],
  lorebook_ids: [],
});

export interface Memory {
  id: string;
  chat_id: string;
  fact: string;
  pinned: boolean;
  // Added by the app from the chat; editing it makes it yours.
  auto?: boolean;
  // false: an automatic fact from another version of the chat, not used on this one.
  on_branch?: boolean;
}

// Long chats: what happened in the older messages, sent in their place.
export interface ChatSummary {
  id: string;
  content: string;
  // How many of the first messages it covers.
  covers: number;
}

export type Source = 'app' | 'server' | 'default' | null;
// How much chat history goes with each reply (Settings › Replies).
export type HistoryLength = '' | 'short' | 'long' | 'max';

export interface AppSettings {
  keys: Record<string, { set: boolean; hint?: string; source: Source }>;
  // The keys are shared; only the account that set up the app (keys_owner) changes them.
  keys_editable?: boolean;
  keys_owner?: string | null;
  // Hosts marked as writing nonsense, per model.
  blocked_hosts?: Record<string, string[]>;
  options: {
    reply_creativity?: '' | 'steady' | 'lively';
    reply_hosts?: '' | 'any';
    history_length?: HistoryLength;
    elevenlabs_model: string;
    image_model: string;
    image_model_adult?: string;
    picture_style: string;
    picture_negative: string;
    picture_negative_adult?: string;
    picture_quality: '' | 'high';
    picture_refs?: '' | 'off';
    image_ref_model?: string;
    system_prompt: string;
    system_prompt_adult?: string;
    system_prompt_replace: '' | '1';
    video_model: string;
    video_model_adult?: string;
  };
  models: {
    normal: { list: string[]; source: Source };
    adult?: { list: string[]; source: Source };
  };
}

export interface SettingsUpdate {
  keys?: Record<string, string | null>;
  blocked_hosts?: Record<string, string[]> | null;
  options?: {
    reply_creativity?: '' | 'steady' | 'lively' | null;
    reply_hosts?: '' | 'any' | null;
    history_length?: HistoryLength | null;
    elevenlabs_model?: string | null;
    image_model?: string | null;
    image_model_adult?: string | null;
    picture_style?: string | null;
    picture_negative?: string | null;
    picture_negative_adult?: string | null;
    picture_quality?: '' | 'high' | null;
    picture_refs?: '' | 'off' | null;
    image_ref_model?: string | null;
    system_prompt?: string | null;
    system_prompt_adult?: string | null;
    system_prompt_replace?: '' | '1' | null;
    video_model?: string | null;
    video_model_adult?: string | null;
  };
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

// ---- Story Assistant ----

export type DraftType = 'character' | 'scenario' | 'lorebook' | 'rulebook';

export interface Draft {
  type: DraftType;
  id?: string; // set when it changes something already in the library
  data: Record<string, any>;
  saved_id?: string;
}

export interface AssistantThread {
  id: string;
  title: string;
  adult: boolean;
  updated_at?: string;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  drafts: Draft[];
  model?: string | null;
  used_backup?: boolean;
}

// ---- pictures ----

export interface Picture {
  id: string;
  message_id: string | null;
  prompt: string;
  model?: string | null;
  created_at?: string;
  // Only right after making it: whose portraits kept the faces the same, or why that didn't work.
  faces?: string[];
  faces_note?: string;
}

export type PictureShape = 'portrait' | 'square' | 'landscape';
// Where the camera is when a picture or video description is written.
export type Framing = 'auto' | 'side' | 'behind' | 'pov' | 'wide' | 'close';

export interface ImageModel {
  id: string;
  name: string;
  detail?: string;
  uncensored?: boolean;
  maxImages?: number;
}

export interface Video {
  id: string;
  // Just after starting: whose faces are kept the same from their pictures, or why they weren't.
  faces?: string[];
  faces_note?: string;
  chat_id: string;
  message_id: string | null;
  picture_id: string | null;
  prompt: string;
  model: string;
  status: 'working' | 'done' | 'failed';
  progress: number | null;
  error: string | null;
  duration: number | null;
  cost: number | null;
  created_at?: string;
}

export interface VideoModel {
  id: string;
  name: string;
  detail?: string;
  kind: 'text' | 'image' | 'both';
  durations: number[];
  uncensored?: boolean;
  // A model that keeps faces the same from reference pictures: used automatically, not picked.
  refs?: number;
}

export interface VideoModels {
  providers: Record<'openrouter' | 'venice', { configured: boolean; models: VideoModel[]; error?: string }>;
  auto: { normal: string | null; adult?: string | null };
}

export interface VideoQuote {
  model: string;
  name: string;
  durations: number[];
  duration: number;
  audio: boolean;
  audioOptional: boolean;
  usd: number | null;
  estimated: boolean;
  priceError?: string;
  // Whose faces this video keeps the same from their pictures.
  faces?: string[];
}

export interface ImageModels {
  providers: Record<'openrouter' | 'venice', { configured: boolean; models: ImageModel[]; error?: string }>;
  auto: { normal: string | null; adult?: string | null };
  // Venice models that keep faces the same using the characters' portraits.
  refs?: { configured: boolean; models: ImageModel[]; error?: string; auto: { normal: string | null; adult?: string | null } };
}

// Settings › Backups (only the first account sees the list).
export interface BackupInfo {
  name: string;
  kind: 'nightly' | 'manual' | 'before-restore';
  media: boolean;
  size: number;
  created_at: string;
}
export type Backups =
  | { owner: false; ownerName: string }
  | { owner: true; available: boolean; backups: BackupInfo[]; running?: boolean; error?: string | null; keep?: number; free?: number | null };

// ---- comics ----
export interface ComicLine {
  who: string;
  text: string;
}
export interface ComicScriptPanel {
  scene: string;
  caption: string;
  lines: ComicLine[];
}
export interface ComicScript {
  title: string;
  panels: ComicScriptPanel[];
}
export interface ComicPanel extends ComicScriptPanel {
  picture_id: string | null;
  status: 'waiting' | 'drawing' | 'done' | 'failed';
  error?: string;
}
export interface Comic {
  id: string;
  chat_id: string;
  message_id: string | null;
  created_by: string;
  title: string;
  style: string;
  shape: PictureShape;
  // working: panels are being drawn on the server.
  status: 'working' | 'done';
  adult: boolean;
  created_at: string;
  panels: ComicPanel[];
}

// How often the AI uses the remote. Nonstop keeps it running the whole time the chat is open.
export type DeviceUse = 'sometimes' | 'often' | 'always' | 'nonstop';

// ---- the character library ----

export interface Tag {
  id: string;
  name: string;
  color: string | null;
  // How many of your characters (that you can see right now) have it.
  count: number;
}

// One file looked at for a bulk import, before anything is saved.
export interface ImportCheck {
  status: 'new' | 'match' | 'duplicate' | 'error';
  error?: string;
  name?: string;
  format?: string;
  tags?: string[];
  adult?: boolean;
  description?: string;
  greetings?: number;
  lorebook_entries?: number;
  has_picture?: boolean;
  fingerprint?: string;
  // One of your characters with the same name (same: it's the same card).
  match?: { id: string; name: string; same: boolean } | null;
}

export type TagMode = 'all' | 'existing' | 'none' | 'custom';
export type CardFormat = 'png' | 'json' | 'json-v3';

export interface SearchResults {
  characters: { id: string; name: string; description: string; portrait_id: string | null; adult: boolean }[];
  chats: { id: string; title: string; mode: 'chat' | 'story'; updated_at: string }[];
  messages: { id: string; chat_id: string; chat_title: string; chat_mode: 'chat' | 'story'; role: string; created_at: string; snippet: string }[];
}

export interface CharacterVersion {
  id: string;
  created_at: string;
  adult: boolean;
  character: Partial<StoryCharacter>;
}

export interface Duplicates {
  characters: { id: string; name: string; portrait_id: string | null; mine: boolean }[][];
  lorebooks: { id: string; name: string; mine: boolean }[][];
}
