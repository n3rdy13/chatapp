import { useEffect, useMemo, useState } from 'react';
import { api, errorText } from '../api';
import type { AppSettings, ImageModels, ModelInfo, Source, VideoModels } from '../types';
import { ErrorBanner, Icon, IconButton, Sheet } from '../ui';
import { refreshOnlineVoices } from '../speech';

const ELEVEN_MODELS = [
  { id: 'eleven_multilingual_v2', label: 'Multilingual v2: steady and natural (default)' },
  { id: 'eleven_v4', label: 'Eleven v4: the most emotional' },
  { id: 'eleven_v4_turbo', label: 'Eleven v4 Turbo: emotional and quick to start' },
  { id: 'eleven_flash_v2_5', label: 'Flash v2.5: fastest, half the price' },
];

const sourceText = (s: Source) =>
  s === 'app' ? 'Saved in the app' : s === 'server' ? 'From the server file' : s === 'default' ? 'Built-in default' : 'Not set';

// A rough cost for one reply in a short chat: ~2,000 tokens in, ~300 out. Longer chats cost more.
function perReply(m: ModelInfo): string {
  const dollars = (2000 * m.prompt_price + 300 * m.completion_price) / 1e6;
  if (dollars === 0) return 'free';
  const cents = dollars * 100;
  if (cents < 0.1) return 'under 0.1¢ a reply';
  if (cents < 10) return `about ${cents.toFixed(cents < 1 ? 2 : 1)}¢ a reply`;
  return `about $${dollars.toFixed(2)} a reply`;
}

// Settings › AI connection, Models and Adult models.
export function ModelSettings({ adultUnlocked }: { adultUnlocked: boolean }) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [catalogue, setCatalogue] = useState<ModelInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.settings().then(setSettings, (e) => setError(errorText(e)));
  }, [adultUnlocked]);
  useEffect(() => {
    api.models().then(setCatalogue, () => setCatalogue([]));
  }, []);

  const save = async (update: Parameters<typeof api.saveSettings>[0]) => {
    try {
      setSettings(await api.saveSettings(update));
      setError(null);
      if (update.keys || update.options) refreshOnlineVoices();
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (!settings) return error ? <ErrorBanner error={error} onClose={() => setError(null)} /> : null;
  const byId = new Map((catalogue ?? []).map((m) => [m.id, m]));
  // The keys are shared by both accounts; only the one who set up the app changes them.
  const keysBy = settings.keys_editable === false ? (settings.keys_owner ?? 'the first account') : null;

  return (
    <>
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <KeyEditor
        lockedBy={keysBy}
        title="AI connection (OpenRouter)"
        state={settings.keys.openrouter}
        placeholder="sk-or-…"
        help={
          <>
            Get a key at <a href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">openrouter.ai/keys</a>. It's kept on
            your server and never shown again in full.
          </>
        }
        onSave={(value) => save({ keys: { openrouter: value } })}
      />

      <ModelChain
        title="Models"
        help="Replies come from the first model. If it fails or doesn't answer, the next one is tried, and so on."
        list={settings.models.normal.list}
        source={settings.models.normal.source}
        byId={byId}
        catalogue={catalogue}
        minimum={1}
        onChange={(list) => save({ models: { normal: list } })}
        onReset={settings.models.normal.source === 'app' ? () => save({ models: { normal: null } }) : undefined}
      />

      <section className="group">
        <h2>Voices</h2>
        <p className="footnote top">
          Online voices sound far more natural than the device's own. Add a key for either service, then pick voices for
          your characters (and the narrator below). Each piece of audio is only paid for once.
        </p>
      </section>
      <KeyEditor
        lockedBy={keysBy}
        title="ElevenLabs"
        state={settings.keys.elevenlabs}
        placeholder="sk_…"
        help={
          <>
            Find it at <a href="https://elevenlabs.io/app/settings/api-keys" target="_blank" rel="noreferrer">elevenlabs.io › API keys</a>.
            Your own and cloned voices show up too.
          </>
        }
        onSave={(value) => save({ keys: { elevenlabs: value } })}
      />
      {settings.keys.elevenlabs?.set && (
        <section className="group">
          <div className="card">
            <label className="card-row stack">
              <span>ElevenLabs voice model</span>
              <select
                value={settings.options.elevenlabs_model}
                onChange={(e) => void save({ options: { elevenlabs_model: e.target.value } })}
              >
                {ELEVEN_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                {!ELEVEN_MODELS.some((m) => m.id === settings.options.elevenlabs_model) && (
                  <option value={settings.options.elevenlabs_model}>{settings.options.elevenlabs_model}</option>
                )}
              </select>
            </label>
          </div>
        </section>
      )}
      <KeyEditor
        lockedBy={keysBy}
        title="Venice"
        state={settings.keys.venice}
        placeholder="Venice API key"
        help={
          <>
            Find it at <a href="https://venice.ai/settings/api" target="_blank" rel="noreferrer">venice.ai › Settings › API</a>. Gives
            about 200 voices, from very cheap (Kokoro) to premium, and pictures, including adult ones.
          </>
        }
        onSave={(value) => save({ keys: { venice: value } })}
      />
      {(settings.keys.venice?.set || settings.keys.venice_backup?.set) && (
        <KeyEditor
        lockedBy={keysBy}
          title="Venice backup key"
          state={settings.keys.venice_backup}
          placeholder="A second Venice API key"
          help={
            <>
              Optional. If Venice refuses the main key (for example, it runs out of credit), the same request is tried again
              with this one, so pictures, videos and voices keep working.
            </>
          }
          onSave={(value) => save({ keys: { venice_backup: value } })}
        />
      )}

      <InstructionSettings settings={settings} adultUnlocked={adultUnlocked} save={save} />

      <ReplySettings settings={settings} save={save} />

      <PictureSettings settings={settings} adultUnlocked={adultUnlocked} save={save} />

      <VideoSettings settings={settings} adultUnlocked={adultUnlocked} save={save} />

      {adultUnlocked && settings.models.adult && (
        <ModelChain
          title="Adult models"
          help="Used for every adult chat. Pick models whose provider allows adult fiction; mainstream ones refuse. Leave empty to keep adult chats off."
          list={settings.models.adult.list}
          source={settings.models.adult.source}
          byId={byId}
          catalogue={catalogue}
          minimum={0}
          onChange={(list) => save({ models: { adult: list } })}
          onReset={settings.models.adult.source === 'app' ? () => save({ models: { adult: null } }) : undefined}
        />
      )}
    </>
  );
}

// How replies are written: creativity, good hosts only, and hosts blocked for writing nonsense.
function ReplySettings({ settings, save }: { settings: AppSettings; save: (update: Parameters<typeof api.saveSettings>[0]) => Promise<void> }) {
  const creativity = settings.options.reply_creativity ?? '';
  const blocked = Object.entries(settings.blocked_hosts ?? {}).flatMap(([model, hosts]) => hosts.map((host) => ({ model, host })));
  const unblock = (model: string, host: string) => {
    const next = { ...(settings.blocked_hosts ?? {}) };
    next[model] = (next[model] ?? []).filter((h) => h !== host);
    if (!next[model].length) delete next[model];
    void save({ blocked_hosts: next });
  };
  return (
    <section className="group">
      <h2>Replies</h2>
      <div className="card">
        <div className="card-row stack">
          <span>Creativity</span>
          <div className="segments in-sheet" role="radiogroup" aria-label="Creativity">
            {(
              [
                ['steady', 'Steady'],
                ['', 'Balanced'],
                ['lively', 'Lively'],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={creativity === v}
                className={creativity === v ? 'current' : ''}
                onClick={() => void save({ options: { reply_creativity: v || null } })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="card-row stack">
          <span>Chat history sent with each reply</span>
          <div className="segments in-sheet" role="radiogroup" aria-label="Chat history sent with each reply">
            {(
              [
                ['short', 'Short'],
                ['', 'Standard'],
                ['long', 'Long'],
                ['max', 'Most'],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={(settings.options.history_length ?? '') === v}
                className={(settings.options.history_length ?? '') === v ? 'current' : ''}
                onClick={() => void save({ options: { history_length: v || null } })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="card-row toggle-row">
          <span>Only use good-quality hosts</span>
          <input
            type="checkbox"
            className="switch"
            checked={settings.options.reply_hosts !== 'any'}
            onChange={(e) => void save({ options: { reply_hosts: e.target.checked ? null : 'any' } })}
          />
        </label>
        {blocked.map(({ model, host }) => (
          <div key={`${model}|${host}`} className="card-row blocked-host">
            <span>
              {host} <span className="muted small">· {model}</span>
            </span>
            <button type="button" className="text-btn small" onClick={() => unblock(model, host)}>
              Unblock
            </button>
          </div>
        ))}
      </div>
      <p className="footnote">
        If replies sometimes come out as nonsense, try Steady. OpenRouter runs most models at several companies ("hosts"); some run
        cut-down copies that can write gibberish, so the app only uses good-quality ones (if a model has none, any host is used).
        When a reply is nonsense, tap 👎 under it: that host is skipped for that model from then on, and the reply is written
        again.{blocked.length ? ' Hosts you have skipped are listed above.' : ''}
      </p>
      <p className="footnote">
        Chat history: long chats are too big to send whole. The newest messages go with each reply (Standard is about 24,000 words, or
        less if the model takes less), and a summary of the older ones goes in their place. Shorter is faster and costs less; Most sends
        as much as the model takes.
      </p>
    </section>
  );
}

// Your own system prompt: instructions the AI gets in every chat.
function InstructionSettings({
  settings,
  adultUnlocked,
  save,
}: {
  settings: AppSettings;
  adultUnlocked: boolean;
  save: (update: Parameters<typeof api.saveSettings>[0]) => Promise<void>;
}) {
  const [main, setMain] = useState(settings.options.system_prompt);
  const [adult, setAdult] = useState(settings.options.system_prompt_adult ?? '');
  useEffect(() => setMain(settings.options.system_prompt), [settings.options.system_prompt]);
  useEffect(() => setAdult(settings.options.system_prompt_adult ?? ''), [settings.options.system_prompt_adult]);
  const replace = settings.options.system_prompt_replace === '1';
  return (
    <section className="group">
      <h2>System prompt</h2>
      <div className="card">
        <label className="card-row stack">
          <span>Instructions for every chat</span>
          <textarea
            rows={5}
            value={main}
            placeholder="e.g. Write in the second person, present tense. Keep replies under 200 words. Describe smells and sounds."
            onChange={(e) => setMain(e.target.value)}
            onBlur={() => main !== settings.options.system_prompt && void save({ options: { system_prompt: main.trim() || null } })}
          />
        </label>
        <label className="card-row toggle-row">
          <span>Replace the app's built-in instruction</span>
          <input
            type="checkbox"
            className="switch"
            checked={replace}
            onChange={(e) => void save({ options: { system_prompt_replace: e.target.checked ? '1' : null } })}
          />
        </label>
        {adultUnlocked && settings.options.system_prompt_adult !== undefined && (
          <label className="card-row stack">
            <span>Extra instructions for adult chats</span>
            <textarea
              rows={4}
              value={adult}
              placeholder="Only added to adult chats."
              onChange={(e) => setAdult(e.target.value)}
              onBlur={() =>
                adult !== settings.options.system_prompt_adult && void save({ options: { system_prompt_adult: adult.trim() || null } })
              }
            />
          </label>
        )}
      </div>
      <p className="footnote">
        Sent to the AI at the start of every chat. Write <code>{'{{char}}'}</code> for the character's name and{' '}
        <code>{'{{user}}'}</code> for yours. The app normally opens with "You are playing [character]… never speak or act for
        you"; turn on Replace to use your instructions instead of that line. The character, story, rules and memories are
        still included. Characters and single chats can have their own instructions too (in the character editor, and in a
        chat under the brain button).
      </p>
    </section>
  );
}

function KeyEditor({
  title,
  state,
  placeholder,
  help,
  onSave,
  lockedBy,
}: {
  // Set when someone else manages the keys: you see whether there is one, nothing more.
  lockedBy?: string | null;
  title: string;
  state: { set: boolean; hint?: string; source: Source } | undefined;
  placeholder: string;
  help: React.ReactNode;
  onSave: (value: string | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  if (lockedBy) {
    return (
      <section className="group">
        <h2>{title}</h2>
        <div className="card">
          <div className="card-row">
            <span>{state?.set ? 'Key added ✓' : 'No key yet'}</span>
          </div>
        </div>
        <p className="footnote">
          Both accounts use the same keys. Only {lockedBy}, who set up the app, can add or change them.
        </p>
      </section>
    );
  }
  return (
    <section className="group">
      <h2>{title}</h2>
      <div className="card">
        <div className="card-row">
          <span>{state?.set ? <code className="key-hint">{state.hint}</code> : 'No key yet'}</span>
          <span className="muted small">{sourceText(state?.source ?? null)}</span>
        </div>
        {editing ? (
          <form
            className="card-row key-form"
            onSubmit={async (e) => {
              e.preventDefault();
              await onSave(value.trim());
              setValue('');
              setEditing(false);
            }}
          >
            <input
              type="password"
              autoComplete="off"
              placeholder={placeholder}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              aria-label="API key"
              autoFocus
            />
            <button type="submit" className="secondary" disabled={!value.trim()}>
              Save
            </button>
            <button type="button" className="text-btn small" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <button type="button" className="card-row link" onClick={() => setEditing(true)}>
            {state?.set ? 'Replace key' : 'Add key'}
          </button>
        )}
        {state?.source === 'app' && !editing && (
          <button type="button" className="card-row link danger-text" onClick={() => void onSave(null)}>
            Remove key saved in the app
          </button>
        )}
      </div>
      <p className="footnote">{help}</p>
    </section>
  );
}

function ModelChain({
  title,
  help,
  list,
  source,
  byId,
  catalogue,
  minimum,
  onChange,
  onReset,
}: {
  title: string;
  help: string;
  list: string[];
  source: Source;
  byId: Map<string, ModelInfo>;
  catalogue: ModelInfo[] | null;
  minimum: number;
  onChange: (list: string[]) => void;
  onReset?: () => void;
}) {
  const [picking, setPicking] = useState<number | null>(null); // index to replace, or list.length to add

  const move = (i: number, step: number) => {
    const next = [...list];
    [next[i], next[i + step]] = [next[i + step], next[i]];
    onChange(next);
  };

  return (
    <section className="group">
      <h2>{title}</h2>
      <div className="card">
        {list.length === 0 && <div className="card-row muted">None chosen</div>}
        {list.map((id, i) => {
          const info = byId.get(id);
          return (
            <div className="card-row model-row" key={id}>
              <button type="button" className="model-main" onClick={() => setPicking(i)}>
                <span className="model-rank">{i === 0 ? 'Main' : `Backup ${i}`}</span>
                <span className="model-name">{info?.name ?? id}</span>
                <span className="muted small">{info ? perReply(info) : id}</span>
              </button>
              <div className="model-tools">
                <IconButton icon="up" label="Move up" size={18} disabled={i === 0} onClick={() => move(i, -1)} />
                <IconButton icon="down" label="Move down" size={18} disabled={i === list.length - 1} onClick={() => move(i, 1)} />
                <IconButton
                  icon="trash"
                  label="Remove"
                  size={18}
                  disabled={list.length <= minimum}
                  onClick={() => onChange(list.filter((m) => m !== id))}
                />
              </div>
            </div>
          );
        })}
        <button type="button" className="card-row link" onClick={() => setPicking(list.length)}>
          {list.length === 0 ? 'Choose a model' : 'Add a backup model'}
        </button>
        {onReset && (
          <button type="button" className="card-row link muted" onClick={onReset}>
            Use the server file's choice instead
          </button>
        )}
      </div>
      <p className="footnote">
        {help} <span className="muted">({sourceText(source)}.)</span>
      </p>
      {picking !== null && (
        <ModelPicker
          catalogue={catalogue}
          exclude={list}
          onClose={() => setPicking(null)}
          onPick={(id) => {
            const next = [...list];
            next[picking] = id;
            onChange(next);
            setPicking(null);
          }}
        />
      )}
    </section>
  );
}

function ModelPicker({
  catalogue,
  exclude,
  onPick,
  onClose,
}: {
  catalogue: ModelInfo[] | null;
  exclude: string[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (catalogue ?? [])
      .filter((m) => m.output.includes('text') && !exclude.includes(m.id))
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q))
      .slice(0, 80);
  }, [catalogue, query, exclude]);

  return (
    <Sheet title="Choose a model" onClose={onClose}>
      <label className="search">
        <Icon name="search" size={18} />
        <input
          placeholder="Search, e.g. claude, deepseek, cydonia"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
          aria-label="Search models"
        />
      </label>
      {catalogue === null && <p className="hint center">Loading models…</p>}
      {catalogue?.length === 0 && (
        <form
          className="memory-add"
          onSubmit={(e) => {
            e.preventDefault();
            if (query.trim()) onPick(query.trim());
          }}
        >
          <p className="hint">Couldn't load the list. Type the exact model name from openrouter.ai above and tap Use.</p>
          <button type="submit" className="secondary" disabled={!query.trim()}>
            Use
          </button>
        </form>
      )}
      <ul className="list">
        {results.map((m) => (
          <li key={m.id}>
            <button type="button" className="row" onClick={() => onPick(m.id)}>
              <div className="row-main">
                <div className="row-title">{m.name}</div>
                <div className="row-sub">
                  {m.id} · {perReply(m)}
                  {m.context ? ` · remembers ~${Math.round((m.context * 0.75) / 1000)}k words` : ''}
                </div>
              </div>
            </button>
          </li>
        ))}
      </ul>
      {results.length === 80 && <p className="hint center">Showing the first 80. Search to narrow it down.</p>}
    </Sheet>
  );
}

function VideoSettings({
  settings,
  adultUnlocked,
  save,
}: {
  settings: AppSettings;
  adultUnlocked: boolean;
  save: (update: Parameters<typeof api.saveSettings>[0]) => Promise<void>;
}) {
  const [models, setModels] = useState<VideoModels | null>(null);
  const keysSet = `${settings.keys.openrouter?.set}${settings.keys.venice?.set}${settings.keys.venice_backup?.set}`;
  useEffect(() => {
    api.videoModels().then(setModels, () => setModels(null));
  }, [keysSet, adultUnlocked]);

  const label = (p: string) => (p === 'venice' ? 'Venice' : 'OpenRouter');
  const nameOf = (value: string | null | undefined) => {
    if (!value) return 'none available';
    const [provider, ...rest] = value.split(':');
    const id = rest.join(':');
    const m = models?.providers[provider as 'openrouter' | 'venice']?.models.find((x) => x.id === id);
    return `${m?.name ?? id} (${label(provider)})`;
  };
  // Venice lists text and picture versions separately; pick the text one and the app uses its twin to animate.
  const choices = (p: 'openrouter' | 'venice') => (models?.providers[p]?.models ?? []).filter((m) => m.kind !== 'image' && !m.refs);

  const picker = (title: string, value: string, auto: string | null | undefined, onChange: (v: string | null) => void) => (
    <label className="card-row stack">
      <span>{title}</span>
      <select value={value} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">Automatic: {nameOf(auto)}</option>
        {(['openrouter', 'venice'] as const).map((p) =>
          choices(p).length ? (
            <optgroup key={p} label={label(p)}>
              {choices(p).map((m) => (
                <option key={m.id} value={`${p}:${m.id}`}>
                  {m.name}
                  {m.detail ? ` · ${m.detail}` : ''}
                </option>
              ))}
            </optgroup>
          ) : null,
        )}
        {value && !choices(value.split(':')[0] as 'openrouter' | 'venice').some((m) => `${value.split(':')[0]}:${m.id}` === value) && (
          <option value={value}>{value}</option>
        )}
      </select>
    </label>
  );

  const errors = models ? Object.entries(models.providers).filter(([, v]) => v.error) : [];
  return (
    <section className="group">
      <h2>Videos</h2>
      <div className="card">
        {picker('Video model', settings.options.video_model, models?.auto.normal, (v) => void save({ options: { video_model: v } }))}
        {adultUnlocked &&
          settings.options.video_model_adult !== undefined &&
          picker('Adult video model', settings.options.video_model_adult, models?.auto.adult, (v) => void save({ options: { video_model_adult: v } }))}
      </div>
      <p className="footnote">
        Make a short video from any reply (the film button), or open a picture and tap Animate. You always see the price before
        it's made; a 5-second video costs from a few cents to a couple of dollars, depending on the model. Adult chats use Venice's uncensored models.
      </p>
      {errors.map(([p, v]) => (
        <p key={p} className="form-error">
          {label(p)}: {v.error}
        </p>
      ))}
    </section>
  );
}

const STYLES = [
  'cinematic digital painting',
  'photorealistic, natural light',
  'anime illustration',
  'watercolor illustration',
  'oil painting',
  'comic book art',
  'dark fantasy concept art',
];

// Which models draw pictures, and the art style.
function PictureSettings({
  settings,
  adultUnlocked,
  save,
}: {
  settings: AppSettings;
  adultUnlocked: boolean;
  save: (update: Parameters<typeof api.saveSettings>[0]) => Promise<void>;
}) {
  const [models, setModels] = useState<ImageModels | null>(null);
  const [style, setStyle] = useState(settings.options.picture_style);
  const [negative, setNegative] = useState(settings.options.picture_negative ?? '');
  const [negativeAdult, setNegativeAdult] = useState(settings.options.picture_negative_adult ?? '');
  useEffect(() => setNegative(settings.options.picture_negative ?? ''), [settings.options.picture_negative]);
  useEffect(() => setNegativeAdult(settings.options.picture_negative_adult ?? ''), [settings.options.picture_negative_adult]);
  const keysSet = `${settings.keys.openrouter?.set}${settings.keys.venice?.set}${settings.keys.venice_backup?.set}`;
  useEffect(() => {
    api.imageModels().then(setModels, () => setModels(null));
  }, [keysSet, adultUnlocked]);
  useEffect(() => setStyle(settings.options.picture_style), [settings.options.picture_style]);

  const nameOf = (value: string | null | undefined) => {
    if (!value) return 'none available';
    const [provider, ...rest] = value.split(':');
    const id = rest.join(':');
    const m = models?.providers[provider as 'openrouter' | 'venice']?.models.find((x) => x.id === id);
    return `${m?.name ?? id} (${provider === 'venice' ? 'Venice' : 'OpenRouter'})`;
  };

  const refName = (id: string | null | undefined) => (id ? (models?.refs?.models.find((m) => m.id === id)?.name ?? id) : 'none available');

  const picker = (label: string, value: string, auto: string | null | undefined, onChange: (v: string | null) => void) => (
    <label className="card-row stack">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">Automatic: {nameOf(auto)}</option>
        {(['openrouter', 'venice'] as const).map((p) => {
          const shown = models?.providers[p]?.models ?? [];
          return shown.length ? (
            <optgroup key={p} label={p === 'venice' ? 'Venice' : 'OpenRouter'}>
              {shown.map((m) => (
                <option key={m.id} value={`${p}:${m.id}`}>
                  {m.name}
                  {m.detail ? ` · ${m.detail}` : ''}
                </option>
              ))}
            </optgroup>
          ) : null;
        })}
        {value && !models?.providers[value.split(':')[0] as 'openrouter' | 'venice']?.models.some((m) => `${value.split(':')[0]}:${m.id}` === value) && (
          <option value={value}>{value}</option>
        )}
      </select>
    </label>
  );

  const errors = models ? Object.entries(models.providers).filter(([, v]) => v.error) : [];
  return (
    <section className="group">
      <h2>Pictures</h2>
      <div className="card">
        {picker('Picture model', settings.options.image_model, models?.auto.normal, (v) => void save({ options: { image_model: v } }))}
        {adultUnlocked &&
          settings.options.image_model_adult !== undefined &&
          picker(
            'Adult picture model',
            settings.options.image_model_adult,
            models?.auto.adult,
            (v) => void save({ options: { image_model_adult: v } }),
          )}
        <label className="card-row stack">
          <span>Art style (optional)</span>
          <input
            list="picture-styles"
            value={style}
            placeholder="Chosen to suit each story"
            onChange={(e) => setStyle(e.target.value)}
            onBlur={() => style !== settings.options.picture_style && void save({ options: { picture_style: style || null } })}
          />
          <datalist id="picture-styles">
            {STYLES.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </label>
        {models?.refs?.configured && (
          <>
            <label className="card-row toggle-row">
              <span>Keep faces the same (uses the characters' portraits)</span>
              <input
                type="checkbox"
                className="switch"
                checked={settings.options.picture_refs !== 'off'}
                onChange={(e) => void save({ options: { picture_refs: e.target.checked ? null : 'off' } })}
              />
            </label>
            {settings.options.picture_refs !== 'off' && (
              <label className="card-row stack">
                <span>Model for keeping faces</span>
                <select
                  value={settings.options.image_ref_model ?? ''}
                  onChange={(e) => void save({ options: { image_ref_model: e.target.value || null } })}
                >
                  <option value="">
                    Automatic: {refName(models.refs.auto.normal)}
                    {adultUnlocked && models.refs.auto.adult !== models.refs.auto.normal ? ` (adult: ${refName(models.refs.auto.adult)})` : ''}
                  </option>
                  {models.refs.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                      {m.detail ? ` · ${m.detail}` : ''}
                    </option>
                  ))}
                  {settings.options.image_ref_model && !models.refs.models.some((m) => m.id === settings.options.image_ref_model) && (
                    <option value={settings.options.image_ref_model}>{settings.options.image_ref_model}</option>
                  )}
                </select>
              </label>
            )}
          </>
        )}
        <label className="card-row toggle-row">
          <span>High quality (bigger and sharper, about twice the price)</span>
          <input
            type="checkbox"
            className="switch"
            checked={settings.options.picture_quality === 'high'}
            onChange={(e) => void save({ options: { picture_quality: e.target.checked ? 'high' : null } })}
          />
        </label>
        <label className="card-row stack">
          <span>Things to avoid (optional)</span>
          <textarea
            rows={3}
            value={negative}
            placeholder="e.g. hats, sunglasses, cartoon style"
            onChange={(e) => setNegative(e.target.value)}
            onBlur={() => negative !== (settings.options.picture_negative ?? '') && void save({ options: { picture_negative: negative || null } })}
          />
        </label>
        {adultUnlocked && settings.options.picture_negative_adult !== undefined && (
          <label className="card-row stack">
            <span>Things to avoid in adult pictures (optional)</span>
            <textarea
              rows={3}
              value={negativeAdult}
              placeholder="Added to the list above for adult chats"
              onChange={(e) => setNegativeAdult(e.target.value)}
              onBlur={() =>
                negativeAdult !== (settings.options.picture_negative_adult ?? '') &&
                void save({ options: { picture_negative_adult: negativeAdult || null } })
              }
            />
          </label>
        )}
      </div>
      <p className="footnote">
        Pictures use your OpenRouter or Venice key. Automatic picks a good model for each: adult chats use Venice's Seedream,
        which follows detailed scene descriptions. The app writes each picture's description from the story like a shot list:
        one moment, who is where, the camera, the light. Pick the camera when you make a picture. Common faults (extra fingers,
        merged bodies, blur, text) are always avoided; add your own above, separated by commas. Some models ignore the list.
        {models?.refs?.configured &&
          " Keep faces the same: when a picture's description names characters who have a portrait, their portraits are sent along so they look like themselves every time (Venice, up to a few people per picture). Give your characters portraits first; a clear, front-on face works best. If it can't be done, the picture is made the usual way."}
      </p>
      {models?.refs?.error && <p className="form-error">Keeping faces (Venice): {models.refs.error}</p>}
      {errors.map(([p, v]) => (
        <p key={p} className="form-error">
          {p === 'venice' ? 'Venice' : 'OpenRouter'}: {v.error}
        </p>
      ))}
    </section>
  );
}
