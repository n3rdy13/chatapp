// Postgres schema. Runs unchanged on PGlite (dev/tests) and real Postgres (production).
// Later phases add: scenarios, lore_entries (with pgvector), rulebooks, media.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  pass_hash   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Characters belong to the shared library (both users can use any character).
CREATE TABLE IF NOT EXISTS characters (
  id            TEXT PRIMARY KEY,
  created_by    TEXT NOT NULL REFERENCES users(id),
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  personality   TEXT NOT NULL DEFAULT '',
  scenario      TEXT NOT NULL DEFAULT '',
  first_message TEXT NOT NULL DEFAULT '',
  example_dialogue TEXT NOT NULL DEFAULT '',
  voice_id      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chats (
  id            TEXT PRIMARY KEY,
  created_by    TEXT NOT NULL REFERENCES users(id),
  character_id  TEXT NOT NULL REFERENCES characters(id),
  title         TEXT NOT NULL DEFAULT 'New chat',
  model         TEXT,
  active_leaf   TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Messages form a tree: parent_id points at the message this one follows.
-- Two messages with the same parent are sibling branches.
CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  parent_id   TEXT REFERENCES messages(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  author_id   TEXT REFERENCES users(id),
  content     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_chat_idx ON messages(chat_id);
CREATE INDEX IF NOT EXISTS messages_parent_idx ON messages(parent_id);

-- Adult content lock: adult characters and the chats made from them are hidden
-- unless the app sends X-Adult-Unlocked (it does so only after Face ID).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS adult BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS adult BOOLEAN NOT NULL DEFAULT false;

-- Editable memory facts, per chat. Extraction arrives in Phase 2.
CREATE TABLE IF NOT EXISTS memories (
  id          TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  fact        TEXT NOT NULL,
  pinned      BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Settings changed from the app (API keys, model lists). Override the server file.
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Which model wrote each reply, and whether it was a backup.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS used_backup BOOLEAN NOT NULL DEFAULT false;

-- ---- Library: lorebooks, rulebooks, scenarios (shared by both users) ----

CREATE TABLE IF NOT EXISTS lorebooks (
  id          TEXT PRIMARY KEY,
  created_by  TEXT NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scan_depth  INTEGER NOT NULL DEFAULT 4,
  budget      INTEGER NOT NULL DEFAULT 4000,
  adult       BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- keys is a JSON array of trigger words.
CREATE TABLE IF NOT EXISTS lore_entries (
  id          TEXT PRIMARY KEY,
  lorebook_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
  title       TEXT NOT NULL DEFAULT '',
  keys        TEXT NOT NULL DEFAULT '[]',
  content     TEXT NOT NULL DEFAULT '',
  always_on   BOOLEAN NOT NULL DEFAULT false,
  enabled     BOOLEAN NOT NULL DEFAULT true,
  priority    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lore_entries_book_idx ON lore_entries(lorebook_id);

CREATE TABLE IF NOT EXISTS rulebooks (
  id          TEXT PRIMARY KEY,
  created_by  TEXT NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL,
  rules       TEXT NOT NULL DEFAULT '',
  player_dice BOOLEAN NOT NULL DEFAULT true,
  ai_dice     BOOLEAN NOT NULL DEFAULT false,
  adult       BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scenarios (
  id          TEXT PRIMARY KEY,
  created_by  TEXT NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL,
  premise     TEXT NOT NULL DEFAULT '',
  opening     TEXT NOT NULL DEFAULT '',
  rulebook_id TEXT REFERENCES rulebooks(id) ON DELETE SET NULL,
  adult       BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scenario_characters (
  scenario_id  TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scenario_id, character_id)
);

CREATE TABLE IF NOT EXISTS scenario_lorebooks (
  scenario_id TEXT NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  lorebook_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
  PRIMARY KEY (scenario_id, lorebook_id)
);

CREATE TABLE IF NOT EXISTS character_lorebooks (
  character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  lorebook_id  TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
  PRIMARY KEY (character_id, lorebook_id)
);

-- A chat starts from either a character or a scenario.
ALTER TABLE chats ADD COLUMN IF NOT EXISTS scenario_id TEXT REFERENCES scenarios(id);
ALTER TABLE chats ALTER COLUMN character_id DROP NOT NULL;

-- Dice rolled for a message (yours, or the AI's dice) and the lore notes used for a reply.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS rolls TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS lore_used TEXT;

-- The Story Assistant: conversations that draft characters, scenarios, lorebooks and rulebooks.
CREATE TABLE IF NOT EXISTS assistant_threads (
  id          TEXT PRIMARY KEY,
  created_by  TEXT NOT NULL REFERENCES users(id),
  title       TEXT NOT NULL DEFAULT 'New conversation',
  adult       BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id          TEXT PRIMARY KEY,
  thread_id   TEXT NOT NULL REFERENCES assistant_threads(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content     TEXT NOT NULL,
  drafts      TEXT,
  model       TEXT,
  used_backup BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS assistant_messages_thread_idx ON assistant_messages(thread_id);

-- Pictures: made for a chat message, or a character's portrait. Files live in DATA_DIR/media/pictures.
CREATE TABLE IF NOT EXISTS pictures (
  id           TEXT PRIMARY KEY,
  created_by   TEXT REFERENCES users(id),
  chat_id      TEXT REFERENCES chats(id) ON DELETE CASCADE,
  message_id   TEXT REFERENCES messages(id) ON DELETE CASCADE,
  character_id TEXT REFERENCES characters(id) ON DELETE CASCADE,
  prompt       TEXT NOT NULL DEFAULT '',
  model        TEXT,
  mime         TEXT NOT NULL,
  adult        BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pictures_chat_idx ON pictures(chat_id);

ALTER TABLE characters ADD COLUMN IF NOT EXISTS appearance TEXT NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS portrait_id TEXT;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS auto_picture BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS system_prompt TEXT NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS system_prompt TEXT NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS together BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS videos (
  id           TEXT PRIMARY KEY,
  created_by   TEXT REFERENCES users(id),
  chat_id      TEXT REFERENCES chats(id) ON DELETE CASCADE,
  message_id   TEXT,
  picture_id   TEXT,
  prompt       TEXT NOT NULL DEFAULT '',
  provider     TEXT NOT NULL,
  model        TEXT NOT NULL,
  job_id       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'working',
  progress     REAL,
  error        TEXT,
  mime         TEXT,
  duration     INTEGER,
  cost         REAL,
  adult        BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS videos_chat_idx ON videos(chat_id);
ALTER TABLE videos ADD COLUMN IF NOT EXISTS key_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS appearance TEXT NOT NULL DEFAULT '';

-- Phones (or browsers) that get notifications, and which kinds.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint         TEXT NOT NULL UNIQUE,
  p256dh           TEXT NOT NULL,
  auth             TEXT NOT NULL,
  notify_together  BOOLEAN NOT NULL DEFAULT true,
  notify_videos    BOOLEAN NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Story writer mode: a chat whose AI writes a book with you. mode is 'chat' or 'story'.
-- story holds the story's settings as JSON text (premise, outline, point of view...).
ALTER TABLE chats ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'chat';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS story TEXT;
-- A story's cast: any number of characters (chats use character_id or a scenario instead).
CREATE TABLE IF NOT EXISTS chat_characters (
  chat_id       TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  character_id  TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, character_id)
);
ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS notify_stories BOOLEAN NOT NULL DEFAULT true;
-- Which host (company) ran the model for a reply, and OpenRouter's id for it, so a host that
-- writes nonsense can be blocked.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS provider TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS generation_id TEXT;
-- Your own reference pictures. A character's extra pictures (outfits, other angles) have a
-- ref_label (an empty label is fine), and a person's photo of themselves is users.photo_id.
ALTER TABLE pictures ADD COLUMN IF NOT EXISTS ref_label TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_id TEXT;
-- Library items are private to whoever made them (created_by) unless shared with the other
-- person, who can then use them but not change them.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS shared BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE scenarios ADD COLUMN IF NOT EXISTS shared BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE lorebooks ADD COLUMN IF NOT EXISTS shared BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE rulebooks ADD COLUMN IF NOT EXISTS shared BOOLEAN NOT NULL DEFAULT false;

-- Comics: a page of panels made from a part of a chat. The script (each panel's scene,
-- caption and spoken lines) is kept as JSON. Each panel's picture is a row in pictures
-- with comic_id set. The words are lettered on top by the app, not drawn into the picture.
CREATE TABLE IF NOT EXISTS comics (
  id          TEXT PRIMARY KEY,
  created_by  TEXT REFERENCES users(id),
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id  TEXT,
  title       TEXT NOT NULL DEFAULT '',
  style       TEXT NOT NULL DEFAULT '',
  shape       TEXT NOT NULL DEFAULT 'square',
  panels      TEXT NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL DEFAULT 'working',
  adult       BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comics_chat_idx ON comics(chat_id);
ALTER TABLE pictures ADD COLUMN IF NOT EXISTS comic_id TEXT;
-- The remote device (Pulse Remote): switched on per chat. The AI's device tags are taken out
-- of a reply's text and kept here as JSON: [{ kind, level?, name?, seconds?, at }].
ALTER TABLE chats ADD COLUMN IF NOT EXISTS device_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS device TEXT;
-- How often the AI should use the remote: 'sometimes' | 'often' | 'always' | 'nonstop'.
ALTER TABLE chats ADD COLUMN IF NOT EXISTS device_use TEXT NOT NULL DEFAULT 'often';

-- ---- Character library: richer cards, folders, tags, favourites, version history ----
-- alternate_greetings is a JSON array of other opening messages (each becomes a branch of the
-- first message). card_original keeps the card a character was imported from, as JSON text
-- ({ format, card }), so an export can give back fields this app doesn't use.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS alternate_greetings TEXT NOT NULL DEFAULT '[]';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS speech_style TEXT NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS background TEXT NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS rules TEXT NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS creator TEXT NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS creator_notes TEXT NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS card_original TEXT;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS card_source TEXT;
-- Tags belong to the person who made them, and a character carries its maker's tags.
CREATE TABLE IF NOT EXISTS tags (
  id          TEXT PRIMARY KEY,
  created_by  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  color       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_owner_name_idx ON tags(created_by, lower(name));
CREATE TABLE IF NOT EXISTS character_tags (
  character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  tag_id       TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (character_id, tag_id)
);
-- Favourites are each person's own.
CREATE TABLE IF NOT EXISTS character_favorites (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, character_id)
);
-- How a character was before each save (snapshot is the row as JSON text).
CREATE TABLE IF NOT EXISTS character_versions (
  id           TEXT PRIMARY KEY,
  character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  snapshot     TEXT NOT NULL,
  adult        BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS character_versions_char_idx ON character_versions(character_id);

-- ---- Chat controls ----
-- Course correction: a short note from a look back over the recent replies, which the AI
-- follows from then on, and how often that look back runs by itself (0: only when asked).
ALTER TABLE chats ADD COLUMN IF NOT EXISTS course_note TEXT NOT NULL DEFAULT '';
ALTER TABLE chats ADD COLUMN IF NOT EXISTS course_every INTEGER NOT NULL DEFAULT 0;
-- Saved messages that go in with one tap, each person's own.
CREATE TABLE IF NOT EXISTS quick_replies (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  text        TEXT NOT NULL,
  position    INTEGER NOT NULL DEFAULT 0
);

-- ---- Group chats and personas ----
-- A group chat (mode 'group') has several characters, each answering as themselves. Its cast is
-- chat_characters, with when each joined (a late joiner only knows what came after, unless
-- sees_all), its own model and instructions, and muted (skipped when taking turns).
-- turn_mode: 'rotate' (in order), 'addressed' (whoever was named, else in order), 'smart'
-- (whoever was named, else the model picks, else in order).
ALTER TABLE chat_characters ADD COLUMN IF NOT EXISTS joined_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE chat_characters ADD COLUMN IF NOT EXISTS sees_all BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE chat_characters ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE chat_characters ADD COLUMN IF NOT EXISTS instructions TEXT NOT NULL DEFAULT '';
ALTER TABLE chat_characters ADD COLUMN IF NOT EXISTS muted BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS turn_mode TEXT NOT NULL DEFAULT 'addressed';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS speaker_id TEXT;
-- Personas: who you are in a story. name is shown in the app, ai_name is what the AI calls you
-- (empty: the same). pronouns fill {{sub}}, {{obj}}, {{poss}} and the like. chat_id set: a
-- temporary persona for that one chat, which can be kept for good.
CREATE TABLE IF NOT EXISTS personas (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  ai_name          TEXT NOT NULL DEFAULT '',
  pronouns         TEXT NOT NULL DEFAULT '',
  appearance       TEXT NOT NULL DEFAULT '',
  personality      TEXT NOT NULL DEFAULT '',
  example_dialogue TEXT NOT NULL DEFAULT '',
  adult            BOOLEAN NOT NULL DEFAULT false,
  is_default       BOOLEAN NOT NULL DEFAULT false,
  chat_id          TEXT REFERENCES chats(id) ON DELETE CASCADE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS persona_lorebooks (
  persona_id  TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
  lorebook_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
  PRIMARY KEY (persona_id, lorebook_id)
);
-- Which persona each person uses in a chat (none: their default persona, or just their name).
CREATE TABLE IF NOT EXISTS chat_personas (
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  persona_id  TEXT NOT NULL REFERENCES personas(id) ON DELETE CASCADE,
  PRIMARY KEY (chat_id, user_id)
);
-- ---- World building ----
-- Lore entries: second words (and how they combine with the first), where the note goes,
-- the chance it's used, and how words match. See lore.ts.
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS secondary_keys TEXT NOT NULL DEFAULT '[]';
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS logic TEXT NOT NULL DEFAULT 'and_any';
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS position TEXT NOT NULL DEFAULT 'after';
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS depth INTEGER NOT NULL DEFAULT 4;
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'system';
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS probability INTEGER NOT NULL DEFAULT 100;
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS case_sensitive BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE lore_entries ADD COLUMN IF NOT EXISTS whole_words BOOLEAN NOT NULL DEFAULT true;
-- Lorebooks someone uses in all their chats, and ones added to one chat.
CREATE TABLE IF NOT EXISTS lorebook_global (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lorebook_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, lorebook_id)
);
CREATE TABLE IF NOT EXISTS chat_lorebooks (
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  lorebook_id TEXT NOT NULL REFERENCES lorebooks(id) ON DELETE CASCADE,
  PRIMARY KEY (chat_id, lorebook_id)
);
-- Generators: lists of weighted choices rolled with {{gen::name}}, every turn, or by the AI.
-- items is a JSON array of { text, weight }.
CREATE TABLE IF NOT EXISTS generators (
  id          TEXT PRIMARY KEY,
  created_by  TEXT NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  items       TEXT NOT NULL DEFAULT '[]',
  adult       BOOLEAN NOT NULL DEFAULT false,
  shared      BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS chat_generators (
  chat_id      TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  generator_id TEXT NOT NULL REFERENCES generators(id) ON DELETE CASCADE,
  each_turn    BOOLEAN NOT NULL DEFAULT false,
  ai_can_roll  BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (chat_id, generator_id)
);
-- Macro variables: {{setvar::name::value}} keeps one per chat, {{setglobalvar}} one per person.
CREATE TABLE IF NOT EXISTS chat_variables (
  chat_id    TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  value      TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (chat_id, name)
);
CREATE TABLE IF NOT EXISTS user_variables (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  value      TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, name)
);

-- Long chats (Dec 26). A summary of a chat up to one message: it's used only when that
-- message is on the branch being read, so swipes and branches never mix summaries.
CREATE TABLE IF NOT EXISTS chat_summaries (
  id              TEXT PRIMARY KEY,
  chat_id         TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  upto_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  content         TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_summaries_chat_idx ON chat_summaries(chat_id);
-- Memory facts the app pulled out of a chat by itself, and the message they came from (they
-- only apply on branches that have it). Editing one makes it yours.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS source_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE;
ALTER TABLE chats ADD COLUMN IF NOT EXISTS auto_memory BOOLEAN NOT NULL DEFAULT true;
-- How far each branch has been read for memory facts.
CREATE TABLE IF NOT EXISTS chat_memory_runs (
  chat_id         TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  upto_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, upto_message_id)
);
`;
