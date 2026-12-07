import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import {
  emptyScenario,
  type Lorebook,
  type Rulebook,
  type Scenario,
  type ScenarioDraft,
  type StoryCharacter,
  type Owned,
} from '../types';
import { AdultBadge, Empty, ErrorBanner, Sheet } from '../ui';
import { AdultToggle, LibraryHeader, MultiPick, OwnerTag, readOnly, Sharing } from './LibraryParts';

export interface Editing {
  id: string | null;
  // The saved item, for whose it is and sharing.
  item?: Owned & { id: string; name: string };
  draft: ScenarioDraft;
  // Shown at the top, e.g. which named characters couldn't be found.
  note?: string;
}

const editingFor = (s: Scenario): Editing => ({
  id: s.id,
  draft: {
    name: s.name,
    premise: s.premise,
    opening: s.opening,
    rulebook_id: s.rulebook_id,
    adult: s.adult,
    character_ids: s.character_ids,
    lorebook_ids: s.lorebook_ids,
  },
  item: s,
});

export function Scenarios() {
  const { adultUnlocked } = useApp();
  const [items, setItems] = useState<Scenario[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.scenarios());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);

  const start = async (s: Scenario) => {
    try {
      const chat = await api.startScenario(s.id);
      go(`/chats/${chat.id}`);
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <>
      <LibraryHeader
        section="scenarios"
        add={[{ label: 'New scenario', icon: 'edit', onClick: () => setEditing({ id: null, draft: emptyScenario() }) }]}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {items && items.length === 0 && (
          <Empty title="No scenarios yet">
            A scenario is a ready-made story: a premise, an opening scene, any number of characters, plus lorebooks and a
            rulebook. The AI narrates and plays everyone but you.
          </Empty>
        )}
        <ul className="list">
          {items?.map((s) => (
            <li key={s.id} className="row">
              <button
                type="button"
                className="row-main as-button"
                onClick={() => setEditing(editingFor(s))}
              >
                <div className="row-title">
                  {s.name} {s.adult && <AdultBadge />} <OwnerTag item={s} />
                </div>
                <div className="row-sub clamp">
                  {[s.characters.map((c) => c.name).join(', '), s.rulebook && `🎲 ${s.rulebook.name}`]
                    .filter(Boolean)
                    .join(' · ') || s.premise}
                </div>
              </button>
              <button type="button" className="pill" onClick={() => void start(s)}>
                Start
              </button>
            </li>
          ))}
        </ul>
      </main>
      {editing && (
        <ScenarioEditor
          key={editing.id ?? 'new'}
          editing={editing}
          onCopied={(copy) => {
            void load();
            setEditing(editingFor(copy));
          }}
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

export function ScenarioEditor({
  editing,
  onClose,
  onSaved,
  onCopied,
}: {
  editing: Editing;
  onClose: () => void;
  onSaved: (savedId?: string) => void;
  // After making your own copy of something shared with you (otherwise the editor closes).
  onCopied?: (copy: Scenario) => void;
}) {
  // Something shared with you: shown, but only the person who made it can change it.
  const locked = readOnly(editing.item);
  const copied = (copy: Scenario) => (onCopied ? onCopied(copy) : onSaved(copy.id));
  const [draft, setDraft] = useState(editing.draft);
  const [characters, setCharacters] = useState<StoryCharacter[]>([]);
  const [lorebooks, setLorebooks] = useState<Lorebook[]>([]);
  const [rulebooks, setRulebooks] = useState<Rulebook[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof ScenarioDraft>(k: K, v: ScenarioDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  useEffect(() => {
    Promise.all([api.characters(), api.lorebooks(), api.rulebooks()]).then(
      ([c, l, r]) => {
        setCharacters(c);
        setLorebooks(l);
        setRulebooks(r);
      },
      (e) => setError(errorText(e)),
    );
  }, []);

  // Anything adult in the scenario makes the whole scenario adult.
  const forcedAdult =
    characters.some((c) => c.adult && draft.character_ids.includes(c.id)) ||
    lorebooks.some((b) => b.adult && draft.lorebook_ids.includes(b.id)) ||
    rulebooks.some((r) => r.adult && r.id === draft.rulebook_id);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body = { ...draft, name: draft.name.trim(), adult: draft.adult || forcedAdult };
      const saved = editing.id ? await api.updateScenario(editing.id, body) : await api.createScenario(body);
      onSaved(saved.id);
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!editing.id || !confirm(`Delete ${draft.name}?`)) return;
    try {
      await api.deleteScenario(editing.id);
      onSaved();
    } catch (e) {
      setError(errorText(e) === 'scenario has chats' ? "This scenario has chats, so it can't be deleted." : errorText(e));
    }
  };

  return (
    <Sheet
      title={locked ? 'Shared scenario' : editing.id ? 'Edit scenario' : 'New scenario'}
      onClose={onClose}
      actions={
        locked ? undefined : (
          <button type="button" className="text-btn strong" disabled={!draft.name.trim() || saving} onClick={() => void save()}>
            Save
          </button>
        )
      }
    >
      <div className="form">
        {locked && editing.item && <Sharing<Scenario> kind="scenarios" item={editing.item} onCopied={copied} />}
        <fieldset className="bare" disabled={locked}>
        {editing.note && <p className="notice">{editing.note}</p>}
        <label className="field">
          <span>Name</span>
          <input value={draft.name} placeholder="e.g. The Ash Road" onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="field">
          <span>Premise</span>
          <textarea
            rows={5}
            value={draft.premise}
            placeholder="The situation, the world, and who you are in it"
            onChange={(e) => set('premise', e.target.value)}
          />
        </label>
        <label className="field">
          <span>Opening scene</span>
          <textarea
            rows={4}
            value={draft.opening}
            placeholder="How the story begins (the narrator's first message)"
            onChange={(e) => set('opening', e.target.value)}
          />
        </label>

        <div className="field">
          <span>Characters (the AI plays them)</span>
          <MultiPick
            items={characters.map((c) => ({ id: c.id, name: c.name, adult: c.adult, sub: c.mine === false ? `From ${c.owner_name}` : undefined }))}
            value={draft.character_ids}
            onChange={(v) => set('character_ids', v)}
            numbered
            empty="No characters yet. You can still run a scenario with just a narrator."
          />
        </div>

        <div className="field">
          <span>Lorebooks</span>
          <MultiPick
            items={lorebooks.map((b) => ({ id: b.id, name: b.name, adult: b.adult, sub: `${b.entry_count ?? 0} notes` }))}
            value={draft.lorebook_ids}
            onChange={(v) => set('lorebook_ids', v)}
            empty="No lorebooks yet. Make one on the Lorebooks tab."
          />
          <p className="hint">The characters' own lorebooks come along automatically.</p>
        </div>

        <label className="field">
          <span>Rulebook</span>
          <select value={draft.rulebook_id ?? ''} onChange={(e) => set('rulebook_id', e.target.value || null)}>
            <option value="">None</option>
            {rulebooks.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.adult ? ' (18+)' : ''}
              </option>
            ))}
          </select>
        </label>

        <AdultToggle checked={draft.adult || forcedAdult} onChange={(v) => set('adult', v)} what="scenario" />
        {forcedAdult && <p className="hint">It uses something adult, so the scenario is adult too.</p>}

        {!locked && editing.item && <Sharing<Scenario> kind="scenarios" item={editing.item} onCopied={copied} />}
        {error && <p className="form-error">{error}</p>}
        {editing.id && !locked && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete scenario
          </button>
        )}
        </fieldset>
      </div>
    </Sheet>
  );
}
