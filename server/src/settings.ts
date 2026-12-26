import type { Db } from './db.js';
import type { ModelTuning } from './llm.js';
import { currentUserId } from './scope.js';

// Settings from the app (Settings tab). Values saved in the app win over the server file
// (/etc/story.env); the file is the fallback.
//
// API keys are shared: everyone uses the keys the owner added. Everything else (models,
// instructions, picture and reply settings, blocked hosts) is each person's own. A person's
// own value is saved as "user:<id>:<setting>"; until they change a setting they get the
// shared value from before settings were per person, so nothing changes for anyone at first.

export type ModelKind = 'normal' | 'adult';
export type KeyName = 'openrouter' | 'elevenlabs' | 'venice' | 'venice_backup';
export const KEY_NAMES: KeyName[] = ['openrouter', 'elevenlabs', 'venice', 'venice_backup'];
// A second key tried when the main one is refused or out of credit.
export const BACKUP_KEY: Partial<Record<KeyName, KeyName>> = { venice: 'venice_backup' };

// Simple choices saved from the app, with their defaults.
export const OPTION_DEFAULTS = {
  elevenlabs_model: 'eleven_multilingual_v2',
  // Picture models ("openrouter:<id>" or "venice:<id>"); empty means pick automatically.
  image_model: '',
  image_model_adult: '',
  // Added to every picture description, e.g. "watercolor illustration".
  picture_style: '',
  // Extra things pictures must not have, added to the built-in list (normal and adult chats).
  picture_negative: '',
  picture_negative_adult: '',
  // 'high': bigger, sharper pictures where the model offers them (costs more).
  picture_quality: '',
  // Keep faces the same by giving the picture model the characters' portraits ('off' to stop),
  // and which Venice model does it (empty: pick automatically).
  picture_refs: '',
  image_ref_model: '',
  // Your own instructions for the AI: one for every chat, one only for adult chats.
  system_prompt: '',
  system_prompt_adult: '',
  // '1' means your instructions replace the app's built-in opening instruction.
  system_prompt_replace: '',
  // How replies are written: '' balanced, 'steady' (calmer, fewer odd turns) or 'lively'.
  reply_creativity: '',
  // '' only uses hosts that run models at good quality; 'any' lets OpenRouter use any host.
  reply_hosts: '',
  // How much chat history goes with each reply: 'short', '' standard, 'long' or 'max' (as much
  // as the model takes). Older messages are covered by a summary (context.ts).
  history_length: '',
  // Video models, like the picture ones; empty means pick automatically.
  video_model: '',
  video_model_adult: '',
};
export type OptionName = keyof typeof OPTION_DEFAULTS;
// Only shown and changed while Adult mode is on.
export const ADULT_ONLY_OPTIONS: OptionName[] = ['image_model_adult', 'system_prompt_adult', 'video_model_adult', 'picture_negative_adult'];

export interface EnvDefaults {
  keys: Partial<Record<KeyName, string>>;
  defaultModel?: string; // from the server file
  builtinModel: string; // used when nothing else is set
  adultModel?: string;
}

export type Source = 'app' | 'server' | 'default' | null;

export const CREATIVITY: Record<string, number> = { steady: 0.6, '': 0.8, lively: 1.0 };
// Hosts (companies running a model) marked as writing nonsense, per model.
export type BlockedHosts = Record<string, string[]>;

const dbKey = {
  key: (name: KeyName) => `key:${name}`,
  option: (name: OptionName) => `option:${name}`,
  models: (kind: ModelKind) => `models:${kind}`,
};

// Shows enough of a key to recognise it, never the whole thing.
export const hint = (v: string) => (v.length > 12 ? `${v.slice(0, 6)}…${v.slice(-4)}` : '••••');

// Saved for a person who cleared a setting: use the built-in default, not the shared value.
const CLEARED = '␀cleared␀';

export class Settings {
  constructor(
    private db: Db,
    private env: EnvDefaults,
    // Whose settings; when not given, the person the current request is for.
    private userId?: string | null,
  ) {}

  // The same settings, for one person (for work that isn't part of their request).
  for(userId: string | null) {
    return new Settings(this.db, this.env, userId);
  }

  private who(key: string): string | null {
    if (key.startsWith('key:')) return null; // keys are shared
    return this.userId !== undefined ? this.userId : currentUserId();
  }

  private async raw(key: string): Promise<string | null> {
    const user = this.who(key);
    if (user) {
      const own = await this.db.query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [`user:${user}:${key}`]);
      if (own[0]) return own[0].value === CLEARED ? null : own[0].value;
    }
    const rows = await this.db.query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0]?.value ?? null;
  }

  private async put(key: string, value: string | null) {
    const user = this.who(key);
    if (user) {
      await this.db.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [`user:${user}:${key}`, value ?? CLEARED],
      );
      return;
    }
    if (value === null) {
      await this.db.query('DELETE FROM settings WHERE key = $1', [key]);
    } else {
      await this.db.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, value],
      );
    }
  }

  async key(name: KeyName): Promise<{ value?: string; source: Source }> {
    const saved = await this.raw(dbKey.key(name));
    if (saved) return { value: saved, source: 'app' };
    const fromEnv = this.env.keys[name];
    if (fromEnv) return { value: fromEnv, source: 'server' };
    return { source: null };
  }

  // The main key, then the backup key (if the service has one), skipping any not set.
  async keys(name: KeyName): Promise<{ name: KeyName; value: string }[]> {
    const out: { name: KeyName; value: string }[] = [];
    for (const n of [name, BACKUP_KEY[name]].filter(Boolean) as KeyName[]) {
      const v = (await this.key(n)).value;
      if (v && !out.some((k) => k.value === v)) out.push({ name: n, value: v });
    }
    return out;
  }

  // null removes the app's value (the server file's value, if any, applies again).
  setKey(name: KeyName, value: string | null) {
    return this.put(dbKey.key(name), value?.trim() || null);
  }

  async option(name: OptionName): Promise<string> {
    return (await this.raw(dbKey.option(name))) ?? OPTION_DEFAULTS[name];
  }

  setOption(name: OptionName, value: string | null) {
    return this.put(dbKey.option(name), value?.trim() || null);
  }

  // The models to try, in order. The first is the main one; the rest are backups.
  async models(kind: ModelKind): Promise<{ list: string[]; source: Source }> {
    const saved = await this.raw(dbKey.models(kind));
    if (saved !== null) {
      try {
        const list = JSON.parse(saved);
        if (Array.isArray(list)) return { list: list.filter((m) => typeof m === 'string' && m), source: 'app' };
      } catch {
        // fall through to the defaults
      }
    }
    if (kind === 'adult') return this.env.adultModel ? { list: [this.env.adultModel], source: 'server' } : { list: [], source: null };
    if (this.env.defaultModel) return { list: [this.env.defaultModel], source: 'server' };
    return { list: [this.env.builtinModel], source: 'default' };
  }

  async blockedHosts(): Promise<BlockedHosts> {
    try {
      const v = JSON.parse((await this.raw('hosts:blocked')) ?? '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }

  async setBlockedHosts(hosts: BlockedHosts | null) {
    const clean: BlockedHosts = {};
    for (const [model, list] of Object.entries(hosts ?? {})) {
      const l = [...new Set((Array.isArray(list) ? list : []).filter((h) => typeof h === 'string' && h.trim()))];
      if (l.length) clean[model] = l;
    }
    await this.put('hosts:blocked', Object.keys(clean).length ? JSON.stringify(clean) : null);
    return clean;
  }

  async blockHost(model: string, host: string) {
    const all = await this.blockedHosts();
    return this.setBlockedHosts({ ...all, [model]: [...(all[model] ?? []), host] });
  }

  // How every reply is asked for (see ModelTuning in llm.ts).
  async tuning(): Promise<Omit<ModelTuning, 'ignore'> & { blocked: BlockedHosts }> {
    return {
      temperature: CREATIVITY[await this.option('reply_creativity')] ?? CREATIVITY[''],
      minP: 0.05,
      skipLowQuality: (await this.option('reply_hosts')) !== 'any',
      blocked: await this.blockedHosts(),
    };
  }

  // null goes back to the server file's choice.
  setModels(kind: ModelKind, list: string[] | null) {
    const clean = list === null ? null : [...new Set(list.map((m) => m.trim()).filter(Boolean))];
    return this.put(dbKey.models(kind), clean === null ? null : JSON.stringify(clean));
  }
}
