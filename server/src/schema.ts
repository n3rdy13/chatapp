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
`;
