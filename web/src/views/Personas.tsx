import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from '../api';
import { useApp } from '../state';
import { emptyPersona, type Lorebook, type Persona, type PersonaDraft } from '../types';
import { AdultBadge, Empty, ErrorBanner, Sheet } from '../ui';
import { AdultToggle, LibraryHeader, MultiPick } from './LibraryParts';

// Library › Personas: who you are in a story. The AI calls you by the persona's name, knows how
// you look and act, and its pronouns fill {{sub}}, {{obj}} and {{poss}} in cards. One can be
// your default; a chat can use another (Chat options › You are).

export function Personas() {
  const { adultUnlocked } = useApp();
  const [list, setList] = useState<Persona[] | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; draft: PersonaDraft } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api.personas());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);

  return (
    <>
      <LibraryHeader section="personas" add={[{ label: 'New persona', icon: 'edit', onClick: () => setEditing({ id: null, draft: emptyPersona() }) }]} />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {list && !list.length && (
          <Empty title="No personas yet">
            A persona is who you are in a story: a name, how you look and act. Without one, the AI uses your account name.
          </Empty>
        )}
        <ul className="list">
          {list?.map((p) => (
            <li key={p.id}>
              <button type="button" className="row" onClick={() => setEditing({ id: p.id, draft: { ...p } })}>
                <div className="row-main">
                  <div className="row-title">
                    {p.name} {p.adult && <AdultBadge />} {p.is_default && <span className="badge-together">Default</span>}
                  </div>
                  <div className="row-sub clamp">
                    {[p.ai_name && p.ai_name !== p.name ? `The AI calls you ${p.ai_name}` : '', p.pronouns, p.appearance].filter(Boolean).join(' · ')}
                  </div>
                </div>
              </button>
            </li>
          ))}
        </ul>
      </main>
      {editing && (
        <PersonaEditor
          id={editing.id}
          start={editing.draft}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
    </>
  );
}

export function PersonaEditor({
  id,
  start,
  onClose,
  onSaved,
  chatId,
}: {
  id: string | null;
  start: PersonaDraft;
  onClose: () => void;
  onSaved: (p: Persona) => void;
  // A temporary persona for this chat only.
  chatId?: string;
}) {
  const [d, setD] = useState<PersonaDraft>(start);
  const [books, setBooks] = useState<Lorebook[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.lorebooks().then(setBooks, () => {});
  }, []);
  const set = <K extends keyof PersonaDraft>(k: K, v: PersonaDraft[K]) => setD((x) => ({ ...x, [k]: v }));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body = { ...d, name: d.name.trim(), ...(chatId && !id ? { chat_id: chatId, is_default: false } : {}) };
      onSaved(id ? await api.updatePersona(id, body) : await api.createPersona(body));
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };
  const remove = async () => {
    if (!id || !confirm(`Delete the persona "${d.name}"?`)) return;
    try {
      await api.deletePersona(id);
      onSaved({ id } as Persona);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const area = (k: 'appearance' | 'personality' | 'example_dialogue', label: string, placeholder: string) => (
    <label className="field">
      <span>{label}</span>
      <textarea rows={3} value={d[k]} placeholder={placeholder} onChange={(e) => set(k, e.target.value)} />
    </label>
  );

  return (
    <Sheet
      title={id ? 'Edit persona' : chatId ? 'Persona for this chat' : 'New persona'}
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={!d.name.trim() || saving} onClick={() => void save()}>
          Save
        </button>
      }
    >
      <div className="form">
        {chatId && !id && <p className="hint">Just for this chat. You can keep it for good later (Chat options › You are).</p>}
        <label className="field">
          <span>Name (shown in the app)</span>
          <input value={d.name} maxLength={100} onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="field">
          <span>What the AI calls you (optional)</span>
          <input value={d.ai_name} maxLength={100} placeholder={d.name || 'Same as the name'} onChange={(e) => set('ai_name', e.target.value)} />
        </label>
        <label className="field">
          <span>Pronouns</span>
          <input value={d.pronouns} maxLength={60} placeholder="e.g. he/him, she/her, they/them" onChange={(e) => set('pronouns', e.target.value)} />
        </label>
        {area('appearance', 'Appearance', 'How you look in the story')}
        {area('personality', 'Personality', 'How you come across')}
        {area('example_dialogue', 'How you talk (optional)', 'A line or two in your voice')}
        <div className="field">
          <span>Lorebooks</span>
          <MultiPick
            items={books.map((b) => ({ id: b.id, name: b.name, adult: b.adult, sub: `${b.entry_count ?? 0} notes` }))}
            value={d.lorebook_ids}
            onChange={(v) => set('lorebook_ids', v)}
            empty="No lorebooks yet. A lorebook here can hold your character's history."
          />
        </div>
        {!chatId && (
          <label className="toggle">
            <input type="checkbox" checked={d.is_default} onChange={(e) => set('is_default', e.target.checked)} />
            <span>Use this persona in every chat unless I pick another</span>
          </label>
        )}
        <AdultToggle checked={d.adult} onChange={(v) => set('adult', v)} what="persona" />
        <p className="hint">
          Pronouns fill {'{{sub}}'}, {'{{obj}}'}, {'{{poss}}'}, {'{{poss_p}}'} and {'{{ref}}'} in characters and messages (he, him, his, his, himself).
        </p>
        {error && <p className="form-error">{error}</p>}
        {id && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete persona
          </button>
        )}
      </div>
    </Sheet>
  );
}
