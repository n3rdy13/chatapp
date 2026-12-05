import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, errorText } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import {
  emptyDraft,
  emptyLorebook,
  emptyRulebook,
  emptyScenario,
  type AssistantMessage,
  type AssistantThread,
  type Draft,
  type LoreEntry,
} from '../types';
import { AdultBadge, AdultLockButton, Empty, ErrorBanner, Header, Icon, IconButton, StoryText } from '../ui';
import { timeAgo } from './Chats';
import { CharacterEditor, type Editing as CharacterEditing } from './Characters';
import { LorebookEditor, type Editing as LorebookEditing } from './Lorebooks';
import { RulebookEditor, type Editing as RulebookEditing } from './Rulebooks';
import { ScenarioEditor, type Editing as ScenarioEditing } from './Scenarios';

const STREAMING = 'streaming';
const LOCAL_USER = 'local-user';
const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;

// ================= the list of conversations =================

export function AssistantList() {
  const { adultUnlocked } = useApp();
  const [threads, setThreads] = useState<AssistantThread[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);

  const load = useCallback(async () => {
    try {
      setThreads(await api.assistantThreads());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);

  const start = async (adult: boolean) => {
    setMenu(false);
    try {
      const t = await api.createThread(adult);
      go(`/assistant/${t.id}`);
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <>
      <Header
        title="Story Assistant"
        left={<AdultLockButton />}
        right={
          adultUnlocked ? (
            <div className="menu-wrap">
              <IconButton icon="plus" label="New conversation" onClick={() => setMenu((m) => !m)} />
              {menu && (
                <div className="menu" onMouseLeave={() => setMenu(false)}>
                  <button type="button" onClick={() => void start(false)}>
                    <Icon name="sparkle" size={18} /> New conversation
                  </button>
                  <button type="button" onClick={() => void start(true)}>
                    <Icon name="sparkle" size={18} /> New adult conversation
                  </button>
                </div>
              )}
            </div>
          ) : (
            <IconButton icon="plus" label="New conversation" onClick={() => void start(false)} />
          )
        }
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {threads && threads.length === 0 && (
          <Empty title="Build something together">
            Talk with the assistant to create characters, scenarios, lorebooks and rulebooks. It drafts them for you to
            review; nothing is saved until you tap Save.
            <br />
            <button type="button" className="primary start-btn" onClick={() => void start(false)}>
              Start a conversation
            </button>
          </Empty>
        )}
        <ul className="list">
          {threads?.map((t) => (
            <li key={t.id}>
              <a className="row" href={`#/assistant/${t.id}`}>
                <div className="row-main">
                  <div className="row-title">
                    {t.title} {t.adult && <AdultBadge />}
                  </div>
                </div>
                <div className="row-meta">{timeAgo(t.updated_at)}</div>
              </a>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}

// ================= one conversation =================

const STARTERS = [
  'Help me create a new character',
  'Build a lorebook for a fantasy world',
  'Make a simple dice system for a horror story',
  'Turn some of my characters into a scenario',
];

type Opening =
  | { kind: 'character'; editing: CharacterEditing; msgId: string; index: number }
  | { kind: 'lorebook'; editing: LorebookEditing; msgId: string; index: number }
  | { kind: 'rulebook'; editing: RulebookEditing; msgId: string; index: number }
  | { kind: 'scenario'; editing: ScenarioEditing; msgId: string; index: number };

export function AssistantThreadScreen({ id }: { id: string }) {
  const { adultUnlocked } = useApp();
  const [thread, setThread] = useState<AssistantThread | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [missing, setMissing] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<Opening | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const abort = useRef<AbortController | null>(null);
  const threadRef = useRef(thread);
  threadRef.current = thread;

  const reload = useCallback(async () => {
    const d = await api.assistantThread(id);
    setThread(d.thread);
    setMessages(d.messages);
  }, [id]);

  useEffect(() => {
    if (threadRef.current?.id === id && threadRef.current.adult && !adultUnlocked) return;
    let live = true;
    setMissing(false);
    stick.current = true;
    api.assistantThread(id).then(
      (d) => {
        if (!live) return;
        setThread(d.thread);
        setMessages(d.messages);
      },
      (e) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 404) setMissing(true);
        else setError(errorText(e));
      },
    );
    return () => {
      live = false;
      abort.current?.abort();
    };
  }, [id, adultUnlocked]);

  // Locking while an adult conversation is open leaves it right away.
  useEffect(() => {
    if (thread?.adult && !adultUnlocked) {
      setMessages([]);
      setOpening(null);
      go('/assistant');
    }
  }, [thread?.adult, adultUnlocked]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, drafting]);
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [input]);

  const run = async (path: string, body: object) => {
    setSending(true);
    setDrafting(false);
    stick.current = true;
    abort.current = new AbortController();
    try {
      await api.stream<AssistantMessage>(
        path,
        body,
        (piece) => setMessages((ms) => ms.map((m) => (m.id === STREAMING ? { ...m, content: m.content + piece } : m))),
        abort.current.signal,
        setDrafting,
      );
      await reload();
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setError(errorText(e));
      await reload().catch(() => {});
    } finally {
      setSending(false);
      setDrafting(false);
    }
  };

  const send = async (override?: string) => {
    const text = (override ?? input).trim();
    if (!text || sending) return;
    setInput('');
    setMessages((ms) => [
      ...ms,
      { id: LOCAL_USER, role: 'user', content: text, drafts: [] },
      { id: STREAMING, role: 'assistant', content: '', drafts: [] },
    ]);
    await run(`/assistant/threads/${id}/messages`, { content: text });
  };

  const retry = async () => {
    if (sending) return;
    setMessages((ms) => {
      const last = ms[ms.length - 1];
      const kept = last?.role === 'assistant' ? ms.slice(0, -1) : ms;
      return [...kept, { id: STREAMING, role: 'assistant', content: '', drafts: [] }];
    });
    await run(`/assistant/threads/${id}/retry`, {});
  };

  const remove = async () => {
    if (!confirm('Delete this conversation? Anything you saved stays in your Library.')) return;
    try {
      await api.deleteThread(id);
      go('/assistant');
    } catch (e) {
      setError(errorText(e));
    }
  };

  const open = async (msgId: string, index: number, draft: Draft) => {
    try {
      setOpening(await editorFor(draft, msgId, index));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const onSaved = async (savedId?: string) => {
    const o = opening;
    setOpening(null);
    if (!o || !savedId) return;
    try {
      const updated = await api.markDraftSaved(o.msgId, o.index, savedId);
      setMessages((ms) => ms.map((m) => (m.id === updated.id ? updated : m)));
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (missing) {
    return (
      <>
        <Header title="Assistant" left={<IconButton icon="back" label="Back" onClick={() => go('/assistant')} />} />
        <main className="page">
          <Empty title="Conversation not found">It may have been deleted, or it's hidden while the adult profile is locked.</Empty>
        </main>
      </>
    );
  }

  const last = messages[messages.length - 1];
  // After a reply, or after a message whose reply failed.
  const canRetry = !sending && !!last && last.id !== LOCAL_USER && last.id !== STREAMING;

  return (
    <div className="chat-screen">
      <Header
        title={
          <span className="chat-title">
            {thread?.title ?? ''} {thread?.adult && <AdultBadge />}
          </span>
        }
        left={<IconButton icon="back" label="Back to conversations" onClick={() => go('/assistant')} />}
        right={<IconButton icon="trash" label="Delete conversation" onClick={() => void remove()} />}
      />
      <ErrorBanner error={error} onClose={() => setError(null)} />

      <div className="messages" ref={scroller} onScroll={onScroll}>
        <div className="messages-inner">
          {thread && messages.length === 0 && (
            <div className="assistant-intro">
              <Icon name="sparkle" size={32} />
              <p>
                Tell me what you'd like to make, as much or as little as you know. I'll ask a few questions and draft it for
                you. I can also see your Library, so you can ask me to change things in it.
              </p>
              <div className="starters">
                {STARTERS.map((s) => (
                  <button key={s} type="button" className="pill" onClick={() => void send(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {messages.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              {(m.content || m.id === STREAMING) && (
                <div className="bubble" data-selectable="true">
                  {m.content ? (
                    <StoryText text={m.content} />
                  ) : (
                    !drafting && (
                      <span className="typing" aria-label="Writing">
                        •••
                      </span>
                    )
                  )}
                </div>
              )}
              {m.id === STREAMING && drafting && <div className="drafting">✏️ Writing a draft…</div>}
              {m.drafts.map((d, i) => (
                <DraftCard key={i} draft={d} onOpen={() => void open(m.id, i, d)} />
              ))}
              {m.role === 'assistant' && m.used_backup && (
                <div className="msg-note">Answered by a backup model{m.model ? ` · ${m.model.split('/').pop()}` : ''}</div>
              )}
            </div>
          ))}
          {canRetry && last && (
            <div className="retry-row">
              <button type="button" className="text-btn small" onClick={() => void retry()}>
                <Icon name="retry" size={16} /> {last.role === 'assistant' ? 'Try that reply again' : 'Get a reply'}
              </button>
            </div>
          )}
        </div>
      </div>

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className="composer-row">
          <textarea
            ref={textarea}
            rows={1}
            placeholder="Describe what you'd like…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button type="submit" className="send" disabled={!input.trim() || sending} aria-label="Send" title="Send">
            <Icon name="send" />
          </button>
        </div>
      </form>

      {opening?.kind === 'character' && (
        <CharacterEditor editing={opening.editing} onClose={() => setOpening(null)} onSaved={(sid) => void onSaved(sid)} />
      )}
      {opening?.kind === 'lorebook' && (
        <LorebookEditor editing={opening.editing} onClose={() => setOpening(null)} onSaved={(sid) => void onSaved(sid)} />
      )}
      {opening?.kind === 'rulebook' && (
        <RulebookEditor editing={opening.editing} onClose={() => setOpening(null)} onSaved={(sid) => void onSaved(sid)} />
      )}
      {opening?.kind === 'scenario' && (
        <ScenarioEditor editing={opening.editing} onClose={() => setOpening(null)} onSaved={(sid) => void onSaved(sid)} />
      )}
    </div>
  );
}

// ================= draft cards =================

const TYPE_LABEL: Record<Draft['type'], string> = {
  character: '👤 Character',
  scenario: '🎬 Scenario',
  lorebook: '📖 Lorebook',
  rulebook: '🎲 Rulebook',
};

function preview(d: Draft): string {
  const x = d.data;
  if (d.type === 'character') return x.description || x.personality || '';
  if (d.type === 'scenario') {
    const cast = (x.characters ?? []).join(', ');
    return [cast && `With ${cast}`, x.premise].filter(Boolean).join(' · ');
  }
  if (d.type === 'lorebook') {
    const n = x.entries?.length ?? 0;
    const titles = (x.entries ?? []).slice(0, 4).map((e: LoreEntry) => e.title).join(', ');
    return `${n} ${n === 1 ? 'note' : 'notes'}${titles ? `: ${titles}${n > 4 ? '…' : ''}` : ''}`;
  }
  return x.rules || '';
}

function DraftCard({ draft, onOpen }: { draft: Draft; onOpen: () => void }) {
  const saved = !!draft.saved_id;
  return (
    <div className={`draft-card${saved ? ' saved' : ''}`}>
      <div className="draft-type">
        {TYPE_LABEL[draft.type]}
        {draft.id && <span className="draft-tag">Changes to existing</span>}
        {draft.data.adult && <AdultBadge />}
      </div>
      <div className="draft-name">{draft.data.name}</div>
      {preview(draft) && <div className="draft-preview">{preview(draft)}</div>}
      <button type="button" className={saved ? 'secondary' : 'primary'} onClick={onOpen}>
        {saved ? '✓ Saved · Open' : draft.id ? 'Review changes' : 'Review & save'}
      </button>
    </div>
  );
}

// Turns a draft into what the Library editor needs. Drafts that change an existing item are
// laid over its current version; a saved draft opens what's in the Library now.
async function editorFor(d: Draft, msgId: string, index: number): Promise<Opening> {
  const target = d.saved_id ?? d.id ?? null;
  const overlay = !d.saved_id;
  const x = d.data;
  const tryGet = async <T,>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch {
      return null; // deleted since: open as new
    }
  };

  if (d.type === 'character') {
    const fields = {
      name: x.name,
      description: x.description ?? '',
      appearance: x.appearance ?? '',
      personality: x.personality ?? '',
      scenario: x.scenario ?? '',
      first_message: x.first_message ?? '',
      example_dialogue: x.example_dialogue ?? '',
      adult: !!x.adult,
    };
    const existing = target ? await tryGet(() => api.character(target)) : null;
    return {
      kind: 'character',
      msgId,
      index,
      editing: existing
        ? { id: existing.id, draft: { ...existing, ...(overlay ? fields : {}) }, portraitId: existing.portrait_id }
        : { id: null, draft: { ...emptyDraft(), ...fields } },
    };
  }

  if (d.type === 'rulebook') {
    const fields = { name: x.name, rules: x.rules ?? '', player_dice: x.player_dice ?? true, ai_dice: !!x.ai_dice, adult: !!x.adult };
    const existing = target ? await tryGet(() => api.rulebook(target)) : null;
    return {
      kind: 'rulebook',
      msgId,
      index,
      editing: existing
        ? { id: existing.id, draft: { ...existing, ...(overlay ? fields : {}) } }
        : { id: null, draft: { ...emptyRulebook(), ...fields } },
    };
  }

  if (d.type === 'lorebook') {
    const drafted: LoreEntry[] = (x.entries ?? []).map((e: LoreEntry) => ({ ...e, enabled: true }));
    const existing = target ? await tryGet(() => api.lorebook(target)) : null;
    if (existing) {
      let entries = existing.entries ?? [];
      if (overlay) {
        // Changed entries replace the ones with the same title; new ones are added.
        const key = (t: string) => t.trim().toLowerCase();
        const remove = new Set<string>((x.remove ?? []).map(key));
        entries = entries.filter((e) => !remove.has(key(e.title)));
        for (const e of drafted) {
          const i = entries.findIndex((old) => key(old.title) === key(e.title));
          if (i >= 0) entries[i] = { ...e, id: entries[i].id, enabled: entries[i].enabled };
          else entries.push(e);
        }
      }
      return {
        kind: 'lorebook',
        msgId,
        index,
        editing: {
          id: existing.id,
          draft: {
            ...existing,
            ...(overlay ? { name: x.name, description: x.description || existing.description, adult: existing.adult || !!x.adult } : {}),
            entries,
          },
        },
      };
    }
    return {
      kind: 'lorebook',
      msgId,
      index,
      editing: { id: null, draft: { ...emptyLorebook(), name: x.name, description: x.description ?? '', adult: !!x.adult, entries: drafted } },
    };
  }

  // Scenario: characters, lorebooks and the rulebook are named; find them in the Library.
  const existing = target ? await tryGet(() => api.scenario(target)) : null;
  if (existing && !overlay) {
    const { name, premise, opening, rulebook_id, adult, character_ids, lorebook_ids } = existing;
    return {
      kind: 'scenario',
      msgId,
      index,
      editing: { id: existing.id, draft: { name, premise, opening, rulebook_id, adult, character_ids, lorebook_ids } },
    };
  }
  const [chars, books, rules] = await Promise.all([api.characters(), api.lorebooks(), api.rulebooks()]);
  const missing: string[] = [];
  const find = <T extends { id: string; name: string }>(list: T[], n: string) => {
    const hit = list.find((it) => it.name.trim().toLowerCase() === n.trim().toLowerCase());
    if (!hit) missing.push(n);
    return hit?.id ?? null;
  };
  const character_ids = ((x.characters ?? []) as string[]).map((n) => find(chars, n)).filter((v): v is string => !!v);
  const lorebook_ids = ((x.lorebooks ?? []) as string[]).map((n) => find(books, n)).filter((v): v is string => !!v);
  const rulebook_id = x.rulebook ? find(rules, x.rulebook) : null;
  return {
    kind: 'scenario',
    msgId,
    index,
    editing: {
      id: existing?.id ?? null,
      draft: {
        ...emptyScenario(),
        name: x.name,
        premise: x.premise ?? '',
        opening: x.opening ?? '',
        adult: !!x.adult,
        character_ids,
        lorebook_ids,
        rulebook_id,
      },
      note: missing.length
        ? `Not in your Library yet: ${missing.join(', ')}. Save ${missing.length === 1 ? 'it' : 'them'} from the earlier draft cards first, then open this again (or pick others below).`
        : undefined,
    },
  };
}
