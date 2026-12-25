import { useEffect, useRef, useState } from 'react';
import { api, errorText } from '../api';
import { go } from '../router';
import type { Chat, QuickReply, Steer } from '../types';
import { Sheet } from '../ui';

// Chat controls: steering a reply, quick replies, switching between open chats (with a dot
// for new replies and a notice when a reply written in the background is ready), keeping the
// story on course, and exporting a chat.

// ---------- downloads ----------

// Opens a short-lived download link; in the iPhone app the share sheet opens (Save to Files...).
export function openDownload(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---------- seen and recent chats (kept on this phone) ----------

const SEEN_KEY = 'stories.chatSeen';
const RECENT_KEY = 'stories.recentChats';

function readJson<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '') ?? fallback;
  } catch {
    return fallback;
  }
}

// When you last looked at each chat, for the "new reply" dot.
export function markSeen(chatId: string, when = new Date().toISOString()) {
  const seen = readJson<Record<string, string>>(SEEN_KEY, {});
  seen[chatId] = when;
  localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
}
export function isUnread(chat: Chat): boolean {
  const seen = readJson<Record<string, string>>(SEEN_KEY, {})[chat.id];
  // A chat you've never opened here isn't "new" (it would light up everything at first).
  return !!seen && !!chat.updated_at && new Date(chat.updated_at).getTime() > new Date(seen).getTime() + 1000;
}

export function rememberOpen(chatId: string) {
  const list = readJson<string[]>(RECENT_KEY, []).filter((id) => id !== chatId);
  localStorage.setItem(RECENT_KEY, JSON.stringify([chatId, ...list].slice(0, 8)));
}
const recentIds = () => readJson<string[]>(RECENT_KEY, []);

// ---------- chat tabs ----------

// The chats you've had open lately, along the top of a chat, to switch between them. A dot
// marks one with a new reply; dots that move mean a reply is being written there (it carries
// on on the server while you're elsewhere). When it's ready, onReady says so.
export function ChatTabs({ current, onReady }: { current: string; onReady: (chat: Chat) => void }) {
  const [chats, setChats] = useState<Chat[]>([]);
  const was = useRef<Map<string, boolean>>(new Map());
  const readyRef = useRef(onReady);
  readyRef.current = onReady;

  useEffect(() => {
    rememberOpen(current);
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const list = await api.chats();
        if (!live) return;
        const ids = recentIds();
        const shown = ids.map((id) => list.find((c) => c.id === id)).filter((c): c is Chat => !!c);
        for (const c of shown) {
          if (c.id !== current && was.current.get(c.id) && !c.replying) readyRef.current(c);
          was.current.set(c.id, !!c.replying);
        }
        setChats(shown);
        timer = setTimeout(tick, shown.some((c) => c.replying && c.id !== current) ? 4000 : 15000);
      } catch {
        if (live) timer = setTimeout(tick, 20000);
      }
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [current]);

  if (chats.length < 2) return null;
  return (
    <nav className="chat-tabs" aria-label="Open chats">
      {chats.map((c) => (
        <button
          key={c.id}
          type="button"
          className={`chat-tab${c.id === current ? ' current' : ''}`}
          aria-current={c.id === current ? 'page' : undefined}
          onClick={() => c.id !== current && go(`/${c.mode === 'story' ? 'stories' : 'chats'}/${c.id}`)}
        >
          <span className="chat-tab-title">{c.title}</span>
          {c.id !== current && c.replying && <span className="tab-writing" aria-label="Writing a reply">•••</span>}
          {c.id !== current && !c.replying && isUnread(c) && <span className="tab-dot" aria-label="New reply" />}
        </button>
      ))}
    </nav>
  );
}

// ---------- steering ----------

const TONES = ['lighter', 'darker', 'funnier', 'more romantic', 'more tense', 'calmer', 'more dramatic'];

export const steerSummary = (s: Steer) =>
  [
    s.length && `${s.length}`,
    s.pace && `${s.pace}`,
    s.tone && `${s.tone} tone`,
    s.fresh && 'no repeats',
    s.instruction && `"${s.instruction.slice(0, 30)}${s.instruction.length > 30 ? '…' : ''}"`,
    s.prefill && `starts "${s.prefill.slice(0, 20)}${s.prefill.length > 20 ? '…' : ''}"`,
  ]
    .filter(Boolean)
    .join(' · ');

export const steerIsEmpty = (s: Steer) => !steerSummary(s);

// Choices for one reply: length, pace, tone, no repeats, your own words, and how it starts.
export function SteerSheet({
  title,
  start,
  allowPrefill = true,
  goLabel,
  onGo,
  onClose,
}: {
  title: string;
  start?: Steer;
  allowPrefill?: boolean;
  goLabel: string;
  onGo: (s: Steer) => void;
  onClose: () => void;
}) {
  const [s, setS] = useState<Steer>(start ?? {});
  const set = <K extends keyof Steer>(k: K, v: Steer[K] | undefined) => setS((x) => ({ ...x, [k]: v || undefined }));
  const pick = <K extends 'length' | 'pace'>(k: K, options: [Steer[K] | undefined, string][]) => (
    <div className="segments in-sheet wrap">
      {options.map(([v, label]) => (
        <button key={label} type="button" className={s[k] === v ? 'current' : ''} onClick={() => set(k, v)}>
          {label}
        </button>
      ))}
    </div>
  );
  const clean = (): Steer => {
    const out: Steer = {};
    if (s.length) out.length = s.length;
    if (s.pace) out.pace = s.pace;
    if (s.tone?.trim()) out.tone = s.tone.trim().slice(0, 60);
    if (s.fresh) out.fresh = true;
    if (s.instruction?.trim()) out.instruction = s.instruction.trim().slice(0, 2000);
    if (allowPrefill && s.prefill?.trim()) out.prefill = s.prefill.slice(0, 2000);
    return out;
  };
  return (
    <Sheet
      title={title}
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" onClick={() => onGo(clean())}>
          {goLabel}
        </button>
      }
    >
      <div className="form">
        <div className="field">
          <span>Length</span>
          {pick('length', [
            [undefined, 'Any'],
            ['short', 'Short'],
            ['medium', 'Medium'],
            ['long', 'Long'],
          ])}
        </div>
        <div className="field">
          <span>Pace</span>
          {pick('pace', [
            [undefined, 'As it is'],
            ['slower', 'Slower'],
            ['faster', 'Faster'],
          ])}
        </div>
        <div className="field">
          <span>Tone</span>
          <div className="chip-row">
            {TONES.map((t) => (
              <button key={t} type="button" className={`pill${s.tone === t ? ' on' : ''}`} onClick={() => set('tone', s.tone === t ? undefined : t)}>
                {t}
              </button>
            ))}
          </div>
          <input value={s.tone ?? ''} maxLength={60} placeholder="Or your own, e.g. bittersweet" onChange={(e) => setS((x) => ({ ...x, tone: e.target.value }))} />
        </div>
        <label className="toggle">
          <input type="checkbox" checked={!!s.fresh} onChange={(e) => set('fresh', e.target.checked)} />
          <span>Don't repeat earlier words and openings</span>
        </label>
        <label className="field">
          <span>Anything else for this reply</span>
          <textarea rows={3} value={s.instruction ?? ''} placeholder='e.g. "Have the storm break." Only for this reply.' onChange={(e) => setS((x) => ({ ...x, instruction: e.target.value }))} />
        </label>
        {allowPrefill && (
          <label className="field">
            <span>Start the reply with (optional)</span>
            <textarea rows={2} value={s.prefill ?? ''} placeholder="*She hesitates,*" onChange={(e) => setS((x) => ({ ...x, prefill: e.target.value }))} />
          </label>
        )}
        <p className="hint">These change only this one reply. Nothing is saved with the chat.</p>
      </div>
    </Sheet>
  );
}

// ---------- quick replies ----------

let quickCache: QuickReply[] | null = null;
const quickListeners = new Set<(q: QuickReply[]) => void>();
export function useQuickReplies(): [QuickReply[], (q: QuickReply[]) => Promise<void>] {
  const [list, setList] = useState<QuickReply[]>(quickCache ?? []);
  useEffect(() => {
    quickListeners.add(setList);
    if (!quickCache) api.quickReplies().then((q) => {
      quickCache = q;
      quickListeners.forEach((l) => l(q));
    }, () => {});
    return () => {
      quickListeners.delete(setList);
    };
  }, []);
  const save = async (q: QuickReply[]) => {
    const saved = await api.saveQuickReplies(q);
    quickCache = saved;
    quickListeners.forEach((l) => l(saved));
  };
  return [list, save];
}

// {{char}} and {{user}} in a quick reply become the names.
export const fillQuick = (text: string, char: string, user: string) => text.replace(/\{\{char\}\}/gi, char).replace(/\{\{user\}\}/gi, user);

export function QuickRepliesSheet({ onClose }: { onClose: () => void }) {
  const [list, save] = useQuickReplies();
  const [draft, setDraft] = useState<QuickReply[]>(() => (list.length ? list : [{ label: '', text: '' }]));
  const [error, setError] = useState<string | null>(null);
  const done = async () => {
    try {
      await save(draft.filter((q) => q.label.trim() && q.text.trim()));
      onClose();
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <Sheet
      title="Quick replies"
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" onClick={() => void done()}>
          Save
        </button>
      }
    >
      <div className="form">
        <p className="hint">Buttons above the message box that send a message in one tap. {'{{char}}'} and {'{{user}}'} become the names.</p>
        {draft.map((q, i) => (
          <div key={i} className="quick-edit">
            <div className="inline">
              <input value={q.label} maxLength={40} placeholder="Button label" onChange={(e) => setDraft((d) => d.map((x, n) => (n === i ? { ...x, label: e.target.value } : x)))} />
              <button type="button" className="icon-btn" aria-label="Move up" disabled={i === 0} onClick={() => setDraft((d) => { const c = [...d]; [c[i - 1], c[i]] = [c[i], c[i - 1]]; return c; })}>
                ↑
              </button>
              <button type="button" className="icon-btn" aria-label={`Remove ${q.label || 'this one'}`} onClick={() => setDraft((d) => d.filter((_, n) => n !== i))}>
                ✕
              </button>
            </div>
            <textarea rows={2} value={q.text} maxLength={4000} placeholder='e.g. ((Describe the room in more detail.))' onChange={(e) => setDraft((d) => d.map((x, n) => (n === i ? { ...x, text: e.target.value } : x)))} />
          </div>
        ))}
        {draft.length < 30 && (
          <button type="button" className="secondary" onClick={() => setDraft((d) => [...d, { label: '', text: '' }])}>
            ＋ Add a quick reply
          </button>
        )}
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

// ---------- keeping on course, and exporting (in Chat options) ----------

export function CourseOptions({ chat, onChat }: { chat: Chat; onChat: (c: Chat) => void }) {
  const [note, setNote] = useState(chat.course_note ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.courseCheck(chat.id);
      setNote(r.note);
      onChat({ ...chat, course_note: r.note });
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  const save = async (body: { every?: number; note?: string }) => {
    try {
      onChat(await api.setCourse(chat.id, body));
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <>
      <h3 className="sheet-subhead">Keep the story on course</h3>
      <div className="card">
        <button type="button" className="card-row link" disabled={busy} onClick={() => void check()}>
          {busy ? 'Looking back…' : '🧭 Look back over the last replies now'}
        </button>
        <label className="card-row">
          <span>By itself</span>
          <select value={chat.course_every ?? 0} onChange={(e) => void save({ every: Number(e.target.value) })}>
            <option value={0}>Only when I ask</option>
            <option value={5}>Every 5 replies</option>
            <option value={10}>Every 10 replies</option>
            <option value={20}>Every 20 replies</option>
          </select>
        </label>
      </div>
      {(note || chat.course_note) && (
        <div className="form">
          <textarea rows={4} value={note} onChange={(e) => setNote(e.target.value)} onBlur={() => note !== chat.course_note && void save({ note })} />
          <button type="button" className="text-btn small" onClick={() => (setNote(''), void save({ note: '' }))}>
            Clear the note
          </button>
        </div>
      )}
      <p className="hint">
        Reads the last 8 replies for repeated words and dropped story threads, and keeps a short note the AI follows from then on, along with this
        chat's instructions. Each look back is one request to your model.
      </p>
      {error && <p className="form-error">{error}</p>}
    </>
  );
}

export function ExportChatOptions({ chat }: { chat: Chat }) {
  const [error, setError] = useState<string | null>(null);
  const run = async (format: 'md' | 'txt' | 'jsonl') => {
    try {
      openDownload((await api.chatExportLink(chat.id, format)).url);
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <>
      <h3 className="sheet-subhead">Export</h3>
      <div className="chip-row">
        <button type="button" className="pill" onClick={() => void run('md')}>
          Markdown
        </button>
        <button type="button" className="pill" onClick={() => void run('txt')}>
          Plain text
        </button>
        <button type="button" className="pill" onClick={() => void run('jsonl')}>
          JSONL (SillyTavern)
        </button>
      </div>
      <p className="hint">The version of the chat you're reading now. JSONL also keeps the other versions of each reply.</p>
      {error && <p className="form-error">{error}</p>}
    </>
  );
}
