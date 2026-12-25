import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from '../api';
import { useApp } from '../state';
import { emptyGenerator, type Generator, type GeneratorDraft, type Owned } from '../types';
import { AdultBadge, Empty, ErrorBanner, Sheet } from '../ui';
import { AdultToggle, LibraryHeader, OwnerTag, readOnly, Sharing } from './LibraryParts';
import { MacroTesterSheet } from './WorldParts';

// Generators: lists of choices with weights. {{gen::Name}} rolls one anywhere macros work;
// in a chat they can be rolled for every reply, or the AI can roll them (Chat options › World).

interface Editing {
  id: string | null;
  item?: Owned & { id: string; name: string };
  draft: GeneratorDraft;
}

export function Generators() {
  const { adultUnlocked } = useApp();
  const [items, setItems] = useState<Generator[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [macros, setMacros] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.generators());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);

  const open = (g: Generator) => setEditing({ id: g.id, draft: { name: g.name, description: g.description, items: g.items, adult: g.adult }, item: g });

  return (
    <>
      <LibraryHeader
        section="generators"
        add={[
          { label: 'New generator', icon: 'edit', onClick: () => setEditing({ id: null, draft: emptyGenerator() }) },
          { label: 'Try macros', icon: 'search', onClick: () => setMacros(true) },
        ]}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {items && items.length === 0 && (
          <Empty title="No generators yet">
            A generator is a list of choices, some likelier than others: the weather, a tavern's name, what a stranger wants. Write {'{{gen::Weather}}'}{' '}
            in a character, lore note or message to roll it, or let a chat roll it for every reply.
          </Empty>
        )}
        <ul className="list">
          {items?.map((g) => (
            <li key={g.id}>
              <button type="button" className="row" onClick={() => open(g)}>
                <div className="row-main">
                  <div className="row-title">
                    {g.name} {g.adult && <AdultBadge />} <OwnerTag item={g} />
                  </div>
                  <div className="row-sub">
                    {g.items.length} {g.items.length === 1 ? 'choice' : 'choices'}
                    {g.description ? ` · ${g.description}` : ''}
                  </div>
                </div>
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="text-btn small" onClick={() => setMacros(true)}>
          🧪 Try macros
        </button>
      </main>
      {editing && (
        <GeneratorEditor
          key={editing.id ?? 'new'}
          editing={editing}
          onClose={() => setEditing(null)}
          onCopied={(copy) => {
            void load();
            open(copy);
          }}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
      {macros && <MacroTesterSheet onClose={() => setMacros(false)} />}
    </>
  );
}

function GeneratorEditor({
  editing,
  onClose,
  onSaved,
  onCopied,
}: {
  editing: Editing;
  onClose: () => void;
  onSaved: () => void;
  onCopied: (copy: Generator) => void;
}) {
  const locked = readOnly(editing.item);
  const [draft, setDraft] = useState(editing.draft);
  const [rolls, setRolls] = useState<string[] | null>(null);
  const [pasting, setPasting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof GeneratorDraft>(k: K, v: GeneratorDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const setItem = (i: number, patch: Partial<GeneratorDraft['items'][number]>) => set('items', draft.items.map((x, n) => (n === i ? { ...x, ...patch } : x)));
  const total = draft.items.filter((i) => i.text.trim()).reduce((s, i) => s + (i.weight > 0 ? i.weight : 0), 0);

  // Paste a list: one choice per line, with an optional weight after a | ("Rain | 3").
  const pasteList = (text: string) => {
    const items = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const m = /^(.*?)\s*\|\s*(\d+(?:\.\d+)?)$/.exec(l);
        return m ? { text: m[1], weight: Number(m[2]) } : { text: l, weight: 1 };
      });
    if (items.length) set('items', [...draft.items.filter((i) => i.text.trim()), ...items]);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body = { ...draft, name: draft.name.trim(), items: draft.items.filter((i) => i.text.trim()) };
      if (editing.id) await api.updateGenerator(editing.id, body);
      else await api.createGenerator(body);
      onSaved();
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!editing.id || !confirm(`Delete ${draft.name}?`)) return;
    try {
      await api.deleteGenerator(editing.id);
      onSaved();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const roll = async () => {
    if (!editing.id) return;
    try {
      setRolls((await api.rollGenerator(editing.id, 5)).results);
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Sheet
      title={locked ? 'Shared generator' : editing.id ? 'Edit generator' : 'New generator'}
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
        {locked && editing.item && <Sharing<Generator> kind="generators" item={editing.item} onCopied={onCopied} />}
        <fieldset className="bare" disabled={locked}>
          <label className="field">
            <span>Name</span>
            <input value={draft.name} placeholder="e.g. Weather" onChange={(e) => set('name', e.target.value)} />
          </label>
          <p className="hint">
            Roll it with <span className="mono">{`{{gen::${draft.name.trim() || 'Name'}}}`}</span>.
          </p>
          <label className="field">
            <span>What it's for (the AI sees this when it may roll it)</span>
            <input value={draft.description} placeholder="e.g. The weather right now" onChange={(e) => set('description', e.target.value)} />
          </label>
          <h3 className="sheet-subhead">Choices</h3>
          <ul className="gen-items">
            {draft.items.map((item, i) => (
              <li key={i} className="gen-item">
                <input value={item.text} placeholder={`Choice ${i + 1}`} onChange={(e) => setItem(i, { text: e.target.value })} aria-label={`Choice ${i + 1}`} />
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={item.weight}
                  onChange={(e) => setItem(i, { weight: Math.max(0, Math.min(1000, Number(e.target.value) || 0)) })}
                  aria-label={`Weight of choice ${i + 1}`}
                />
                <span className="muted gen-chance">{total && item.text.trim() && item.weight > 0 ? `${Math.round((item.weight / total) * 100)}%` : '–'}</span>
                <button type="button" className="icon-btn" aria-label={`Remove choice ${i + 1}`} onClick={() => set('items', draft.items.filter((_, n) => n !== i))}>
                  ✕
                </button>
              </li>
            ))}
          </ul>
          <div className="inline wrap">
            <button type="button" className="secondary" onClick={() => set('items', [...draft.items, { text: '', weight: 1 }])}>
              Add a choice
            </button>
            <button type="button" className="secondary" onClick={() => setPasting((v) => (v === null ? '' : null))}>
              Paste a list
            </button>
          </div>
          {pasting !== null && (
            <div className="form">
              <textarea
                rows={5}
                value={pasting}
                placeholder={'One choice per line. Add " | 3" to make one 3 times as likely:\nRain | 3\nSnow\nFog'}
                onChange={(e) => setPasting(e.target.value)}
              />
              <button
                type="button"
                className="secondary"
                disabled={!pasting.trim()}
                onClick={() => {
                  pasteList(pasting);
                  setPasting(null);
                }}
              >
                Add these
              </button>
            </div>
          )}
          <p className="hint">The number is how likely each choice is compared with the others. A choice can use macros too, even another generator.</p>
          <AdultToggle checked={draft.adult} onChange={(v) => set('adult', v)} what="generator" />
        </fieldset>
        {editing.id && (
          <>
            <button type="button" className="secondary" onClick={() => void roll()}>
              🎲 Roll it 5 times
            </button>
            {rolls && <p className="hint">{rolls.map((r, i) => (r ? r : '(nothing)') + (i < rolls.length - 1 ? ' · ' : '')).join('')}</p>}
          </>
        )}
        {!locked && editing.item && <Sharing<Generator> kind="generators" item={editing.item} onCopied={onCopied} />}
        {error && <p className="form-error">{error}</p>}
        {editing.id && !locked && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete generator
          </button>
        )}
      </div>
    </Sheet>
  );
}
