import { useEffect, useState } from 'react';
import { api, errorText } from '../api';
import { useApp } from '../state';
import type { Chat, GroupMember, Persona, StoryCharacter, TurnMode } from '../types';
import { AdultBadge, Sheet } from '../ui';
import { Avatar } from '../pictures';
import { PersonaEditor } from './Personas';

// Group chats (several characters, each answering as themselves) and choosing who you are in a
// chat (your persona).

const TURN_NAMES: Record<TurnMode, string> = {
  addressed: 'Whoever you name, otherwise in turn',
  smart: 'Whoever you name, otherwise the AI picks',
  rotate: 'Always in turn',
};

// Above the message box: tap a member to have them answer now, or let them talk among
// themselves for a few turns.
export function GroupBar({
  members,
  busy,
  auto,
  onSpeak,
  onAuto,
  onStop,
}: {
  members: GroupMember[];
  busy: boolean;
  auto: { done: number; total: number } | null;
  onSpeak: (id: string) => void;
  onAuto: (turns: number) => void;
  onStop: () => void;
}) {
  const [turns, setTurns] = useState(4);
  return (
    <div className="group-bar" role="toolbar" aria-label="Group members">
      {members.map((m) => (
        <button
          key={m.id}
          type="button"
          className={`group-member${m.muted ? ' muted' : ''}`}
          disabled={busy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onSpeak(m.id)}
          title={`Have ${m.name} answer now`}
        >
          <Avatar id={m.portrait_id} name={m.name} size={30} cover />
          <span>{m.name.split(/\s+/)[0]}</span>
        </button>
      ))}
      {auto ? (
        <button type="button" className="pill on" onClick={onStop}>
          ■ Stop ({auto.done}/{auto.total})
        </button>
      ) : (
        <span className="auto-pick">
          <button type="button" className="pill" disabled={busy} onClick={() => onAuto(turns)} title="Let them talk among themselves">
            ▶ Auto
          </button>
          <select value={turns} aria-label="How many turns" onChange={(e) => setTurns(Number(e.target.value))}>
            {[2, 3, 4, 6, 8, 10].map((n) => (
              <option key={n} value={n}>
                {n} turns
              </option>
            ))}
          </select>
        </span>
      )}
    </div>
  );
}

// Members, their settings and how turns go (in Chat options).
export function GroupMembersSheet({ chat, members, onSaved, onChat, onClose }: { chat: Chat; members: GroupMember[]; onSaved: (m: GroupMember[]) => void; onChat: (c: Chat) => void; onClose: () => void }) {
  const { adultUnlocked } = useApp();
  const [list, setList] = useState<GroupMember[]>(members);
  const [characters, setCharacters] = useState<StoryCharacter[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    api.characters().then(setCharacters, () => {});
  }, [adultUnlocked]);
  const set = (id: string, patch: Partial<GroupMember>) => setList((l) => l.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  const move = (i: number, step: number) =>
    setList((l) => {
      const c = [...l];
      const j = i + step;
      if (j < 0 || j >= c.length) return l;
      [c[i], c[j]] = [c[j], c[i]];
      return c;
    });
  const add = (c: StoryCharacter) =>
    setList((l) => [...l, { id: c.id, name: c.name, portrait_id: c.portrait_id, voice_id: c.voice_id, sees_all: false, model: null, instructions: '', muted: false }]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.setMembers(chat.id, list.map((m) => ({ character_id: m.id, sees_all: m.sees_all, model: m.model, instructions: m.instructions, muted: m.muted }))));
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };

  const outside = characters.filter((c) => !list.some((m) => m.id === c.id) && (chat.adult || !c.adult));
  return (
    <Sheet
      title="Group members"
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={!list.length || saving} onClick={() => void save()}>
          Save
        </button>
      }
    >
      <div className="form">
        <label className="field">
          <span>Who answers next</span>
          <select
            value={chat.turn_mode ?? 'addressed'}
            onChange={(e) => api.setTurnMode(chat.id, e.target.value as TurnMode).then(onChat, (err) => setError(errorText(err)))}
          >
            {(Object.keys(TURN_NAMES) as TurnMode[]).map((t) => (
              <option key={t} value={t}>
                {TURN_NAMES[t]}
              </option>
            ))}
          </select>
        </label>
        <ul className="list">
          {list.map((m, i) => (
            <li key={m.id} className="row stack-row">
              <div className="inline member-head">
                <button type="button" className="row-main as-button with-avatar" onClick={() => setOpen(open === m.id ? null : m.id)}>
                  <Avatar id={m.portrait_id} name={m.name} cover />
                  <div className="grow">
                    <div className="row-title">
                      {m.name} {m.muted && <span className="row-meta">· muted</span>}
                    </div>
                    <div className="row-sub">{[m.model && `model: ${m.model.split('/').pop()}`, m.sees_all ? 'sees the whole chat' : '', m.instructions && 'has notes'].filter(Boolean).join(' · ') || 'Tap for settings'}</div>
                  </div>
                </button>
                <button type="button" className="icon-btn" aria-label={`Move ${m.name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                  ↑
                </button>
                <button type="button" className="icon-btn" aria-label={`Remove ${m.name}`} onClick={() => setList((l) => l.filter((x) => x.id !== m.id))}>
                  ✕
                </button>
              </div>
              {open === m.id && (
                <div className="member-settings">
                  <label className="toggle">
                    <input type="checkbox" checked={m.muted} onChange={(e) => set(m.id, { muted: e.target.checked })} />
                    <span>Muted (skipped when taking turns; can still be asked)</span>
                  </label>
                  <label className="toggle">
                    <input type="checkbox" checked={m.sees_all} onChange={(e) => set(m.id, { sees_all: e.target.checked })} />
                    <span>Knows the whole chat (otherwise only what happened since they joined)</span>
                  </label>
                  <label className="field">
                    <span>Their own model (optional)</span>
                    <input value={m.model ?? ''} placeholder="e.g. anthropic/claude-sonnet-5.5" onChange={(e) => set(m.id, { model: e.target.value || null })} />
                  </label>
                  <label className="field">
                    <span>Notes for them in this chat</span>
                    <textarea rows={2} value={m.instructions} maxLength={5000} placeholder="e.g. Is secretly the thief. Keep it hidden." onChange={(e) => set(m.id, { instructions: e.target.value })} />
                  </label>
                </div>
              )}
            </li>
          ))}
        </ul>
        {outside.length > 0 && list.length < 12 && (
          <div className="field">
            <span>Add someone</span>
            <div className="chip-row">
              {outside.map((c) => (
                <button key={c.id} type="button" className="pill" onClick={() => add(c)}>
                  ＋ {c.name} {c.adult && <AdultBadge />}
                </button>
              ))}
            </div>
          </div>
        )}
        <p className="hint">
          Someone added now joins now: they know only what happens from here, unless "Knows the whole chat" is on. In an adult chat, a member's own model
          is used only if it's one of your adult models.
        </p>
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

// "You are": the persona you use in this chat (in Chat options).
export function PersonaChooser({ chat }: { chat: Chat }) {
  const [state, setState] = useState<{ persona: Persona | null; temporary: Persona[] } | null>(null);
  const [all, setAll] = useState<Persona[]>([]);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    api.chatPersona(chat.id).then(setState, (e) => setError(errorText(e)));
    api.personas().then(setAll, () => {});
  };
  useEffect(load, [chat.id]);
  const choose = async (id: string | null) => {
    try {
      setState(await api.setChatPersona(chat.id, id));
    } catch (e) {
      setError(errorText(e));
    }
  };
  const choices = [...all, ...(state?.temporary ?? [])].filter((p) => chat.adult || !p.adult);
  const current = state?.persona;
  return (
    <>
      <h3 className="sheet-subhead">You are</h3>
      <div className="card">
        <label className="card-row">
          <span>Persona</span>
          <select value={current?.id ?? ''} onChange={(e) => void choose(e.target.value || null)}>
            <option value="">{all.find((p) => p.is_default && (chat.adult || !p.adult)) ? 'My default persona' : 'Just my name'}</option>
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.chat_id ? ' (this chat only)' : ''}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="card-row link" onClick={() => setMaking(true)}>
          ＋ Make a persona just for this chat
        </button>
        {current?.chat_id && (
          <button type="button" className="card-row link" onClick={() => api.keepPersona(current.id).then(load, (e) => setError(errorText(e)))}>
            Keep "{current.name}" for other chats too
          </button>
        )}
      </div>
      <p className="hint">The AI calls you by your persona's name and knows how you look and act. Make personas in Library › Personas.</p>
      {error && <p className="form-error">{error}</p>}
      {making && (
        <PersonaEditor
          id={null}
          chatId={chat.id}
          start={{ name: '', ai_name: '', pronouns: '', appearance: '', personality: '', example_dialogue: '', adult: false, is_default: false, lorebook_ids: [] }}
          onClose={() => setMaking(false)}
          onSaved={() => {
            setMaking(false);
            load();
          }}
        />
      )}
    </>
  );
}
