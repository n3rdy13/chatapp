import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from '../api';
import { useApp } from '../state';
import { emptyRulebook, type Rulebook, type RulebookDraft } from '../types';
import { AdultBadge, Empty, ErrorBanner, Sheet } from '../ui';
import { AdultToggle, LibraryHeader } from './LibraryParts';

export interface Editing {
  id: string | null;
  draft: RulebookDraft;
}

export function Rulebooks() {
  const { adultUnlocked } = useApp();
  const [items, setItems] = useState<Rulebook[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.rulebooks());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);

  return (
    <>
      <LibraryHeader
        section="rulebooks"
        add={[{ label: 'New rulebook', icon: 'edit', onClick: () => setEditing({ id: null, draft: emptyRulebook() }) }]}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {items && items.length === 0 && (
          <Empty title="No rulebooks yet">
            A rulebook holds the rules of a game or world, and can use dice. Add one to a scenario to use it.
          </Empty>
        )}
        <ul className="list">
          {items?.map((r) => (
            <li key={r.id}>
              <button type="button" className="row" onClick={() => setEditing({ id: r.id, draft: { ...r } })}>
                <div className="row-main">
                  <div className="row-title">
                    {r.name} {r.adult && <AdultBadge />}
                  </div>
                  <div className="row-sub">
                    {[r.player_dice && 'You roll dice', r.ai_dice && 'AI rolls dice'].filter(Boolean).join(' · ') || 'No dice'}
                  </div>
                </div>
              </button>
            </li>
          ))}
        </ul>
      </main>
      {editing && (
        <RulebookEditor
          editing={editing}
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

export function RulebookEditor({
  editing,
  onClose,
  onSaved,
}: {
  editing: Editing;
  onClose: () => void;
  onSaved: (savedId?: string) => void;
}) {
  const [draft, setDraft] = useState(editing.draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof RulebookDraft>(k: K, v: RulebookDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body: RulebookDraft = {
        name: draft.name.trim(),
        rules: draft.rules,
        player_dice: draft.player_dice,
        ai_dice: draft.ai_dice,
        adult: draft.adult,
      };
      const saved = editing.id ? await api.updateRulebook(editing.id, body) : await api.createRulebook(body);
      onSaved(saved.id);
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!editing.id || !confirm(`Delete ${draft.name}? Scenarios using it will have no rulebook.`)) return;
    try {
      await api.deleteRulebook(editing.id);
      onSaved();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Sheet
      title={editing.id ? 'Edit rulebook' : 'New rulebook'}
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={!draft.name.trim() || saving} onClick={() => void save()}>
          Save
        </button>
      }
    >
      <div className="form">
        <label className="field">
          <span>Name</span>
          <input value={draft.name} placeholder="e.g. Simple d20" onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="field">
          <span>Rules</span>
          <textarea
            rows={10}
            value={draft.rules}
            placeholder={'e.g.\nRoll 1d20 and add your skill bonus. 10 or more succeeds.\nYou have 10 health; a hit costs 1d6.\nMagic always has a price.'}
            onChange={(e) => set('rules', e.target.value)}
          />
        </label>
        <label className="toggle">
          <input type="checkbox" checked={draft.player_dice} onChange={(e) => set('player_dice', e.target.checked)} />
          <span>I roll dice</span>
        </label>
        <p className="hint">
          When you try something risky, the AI stops and asks you to roll (for example "Roll 1d20 for Stealth"). Tap the 🎲
          button in the chat to roll. Dice are rolled by the server, so the results are fair.
        </p>
        <label className="toggle">
          <input type="checkbox" checked={draft.ai_dice} onChange={(e) => set('ai_dice', e.target.checked)} />
          <span>The AI rolls dice too</span>
        </label>
        <p className="hint">
          Each reply, the server rolls dice for the characters the AI plays, and the AI has to use them. Shown under each
          reply.
        </p>
        <AdultToggle checked={draft.adult} onChange={(v) => set('adult', v)} what="rulebook" />
        {error && <p className="form-error">{error}</p>}
        {editing.id && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete rulebook
          </button>
        )}
      </div>
    </Sheet>
  );
}
