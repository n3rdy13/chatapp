import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText, fileToBase64 } from '../api';
import { useApp } from '../state';
import { emptyEntry, emptyLorebook, type LoreEntry, type Lorebook, type LorebookDraft, type Owned } from '../types';
import { AdultBadge, Empty, ErrorBanner, Sheet } from '../ui';
import { AdultToggle, LibraryHeader, OwnerTag, readOnly, Sharing } from './LibraryParts';

export interface Editing {
  id: string | null;
  // The saved item, for whose it is and sharing.
  item?: Owned & { id: string; name: string };
  draft: LorebookDraft;
}

export function Lorebooks() {
  const { adultUnlocked } = useApp();
  const [items, setItems] = useState<Lorebook[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.lorebooks());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);

  const open = async (b: Lorebook) => {
    try {
      const full = await api.lorebook(b.id);
      setEditing({ id: b.id, draft: { ...full, entries: full.entries ?? [] }, item: full });
    } catch (e) {
      setError(errorText(e));
    }
  };

  // An imported file opens in the editor for review; nothing is saved until you tap Save.
  const onImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      const book = await api.importLorebook(await fileToBase64(file), file.name);
      setEditing({ id: null, draft: { ...emptyLorebook(), ...book } });
    } catch (e) {
      setError(errorText(e));
    }
    if (fileInput.current) fileInput.current.value = '';
  };

  return (
    <>
      <LibraryHeader
        section="lorebooks"
        add={[
          { label: 'New lorebook', icon: 'edit', onClick: () => setEditing({ id: null, draft: emptyLorebook() }) },
          { label: 'Import lorebook (JSON or card)', icon: 'upload', onClick: () => fileInput.current?.click() },
        ]}
      />
      <input
        ref={fileInput}
        type="file"
        accept=".json,.png,application/json,image/png"
        hidden
        onChange={(e) => void onImport(e.target.files?.[0])}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {items && items.length === 0 && (
          <Empty title="No lorebooks yet">
            A lorebook is a set of notes about your world: places, people, history. A note only reaches the AI when its trigger
            words come up, so you can write as much as you like.
          </Empty>
        )}
        <ul className="list">
          {items?.map((b) => (
            <li key={b.id}>
              <button type="button" className="row" onClick={() => void open(b)}>
                <div className="row-main">
                  <div className="row-title">
                    {b.name} {b.adult && <AdultBadge />} <OwnerTag item={b} />
                  </div>
                  <div className="row-sub">
                    {b.entry_count ?? 0} {b.entry_count === 1 ? 'note' : 'notes'}
                    {b.description ? ` · ${b.description}` : ''}
                  </div>
                </div>
              </button>
            </li>
          ))}
        </ul>
      </main>
      {editing && (
        <LorebookEditor
          key={editing.id ?? 'new'}
          editing={editing}
          onCopied={(copy) => {
            void load();
            void open(copy);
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

// Entries being edited carry a stable key and the trigger words as typed.
type DraftEntry = LoreEntry & { _key: string; keysText: string };
let nextKey = 0;
const toDraft = (e: LoreEntry): DraftEntry => ({ ...e, _key: `e${nextKey++}`, keysText: e.keys.join(', ') });
const fromDraft = ({ _key, keysText, ...e }: DraftEntry): LoreEntry => ({
  ...e,
  title: e.title.trim() || keysText.split(',')[0]?.trim() || 'Untitled',
  keys: keysText
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean),
});
const same = (a: LoreEntry, b: LoreEntry) => JSON.stringify(a) === JSON.stringify(b);

export function LorebookEditor({
  editing,
  onClose,
  onSaved,
  onCopied,
}: {
  editing: Editing;
  onClose: () => void;
  onSaved: (savedId?: string) => void;
  // After making your own copy of something shared with you (otherwise the editor closes).
  onCopied?: (copy: Lorebook) => void;
}) {
  // Something shared with you: shown, but only the person who made it can change it.
  const locked = readOnly(editing.item);
  const copied = (copy: Lorebook) => (onCopied ? onCopied(copy) : onSaved(copy.id));
  const [draft, setDraft] = useState(editing.draft);
  const [entries, setEntries] = useState<DraftEntry[]>(() => editing.draft.entries.map(toDraft));
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof LorebookDraft>(k: K, v: LorebookDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const setEntry = (key: string, patch: Partial<DraftEntry>) =>
    setEntries((es) => es.map((e) => (e._key === key ? { ...e, ...patch } : e)));

  const addEntry = () => {
    const e = toDraft(emptyEntry());
    setEntries((es) => [e, ...es]);
    setOpenKey(e._key);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const list = entries.filter((e) => e.content.trim()).map(fromDraft);
      const book = { ...draft, name: draft.name.trim(), adult: !!draft.adult };
      let savedId = editing.id;
      if (!editing.id) {
        savedId = (await api.createLorebook({ ...book, entries: list })).id;
      } else {
        await api.updateLorebook(editing.id, book);
        // Save only what changed.
        const before = new Map(editing.draft.entries.filter((e) => e.id).map((e) => [e.id!, e]));
        for (const e of list) {
          if (!e.id) await api.addEntry(editing.id, e);
          else if (!same(e, before.get(e.id)!)) await api.updateEntry(e.id, e);
          before.delete(e.id!);
        }
        for (const id of before.keys()) await api.deleteEntry(id);
      }
      onSaved(savedId ?? undefined);
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!editing.id || !confirm(`Delete ${draft.name} and all its notes?`)) return;
    try {
      await api.deleteLorebook(editing.id);
      onSaved();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Sheet
      title={locked ? 'Shared lorebook' : editing.id ? 'Edit lorebook' : 'New lorebook'}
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
        {locked && editing.item && <Sharing<Lorebook> kind="lorebooks" item={editing.item} onCopied={copied} />}
        <fieldset className="bare" disabled={locked}>
        <label className="field">
          <span>Name</span>
          <input value={draft.name} placeholder="e.g. The Ashlands" onChange={(e) => set('name', e.target.value)} />
        </label>
        <label className="field">
          <span>Description (just for you)</span>
          <input value={draft.description} onChange={(e) => set('description', e.target.value)} />
        </label>
        <div className="inline">
          <label className="field grow">
            <span>Look back</span>
            <select value={draft.scan_depth} onChange={(e) => set('scan_depth', Number(e.target.value))}>
              {[1, 2, 3, 4, 6, 8, 10, 15, 20].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? 'message' : 'messages'}
                </option>
              ))}
            </select>
          </label>
          <label className="field grow">
            <span>Most text per reply</span>
            <select value={draft.budget} onChange={(e) => set('budget', Number(e.target.value))}>
              {[1000, 2000, 4000, 6000, 8000, 12000].includes(draft.budget) ? null : (
                <option value={draft.budget}>{draft.budget.toLocaleString()} letters</option>
              )}
              {[1000, 2000, 4000, 6000, 8000, 12000].map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()} letters
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="hint">
          A note is given to the AI when one of its trigger words appears in the last few messages. Higher priority notes
          win when there's too much.
        </p>
        <AdultToggle checked={!!draft.adult} onChange={(v) => set('adult', v)} what="lorebook" />
        </fieldset>

        <div className="entries-head">
          <h3>
            Notes <span className="muted">({entries.length})</span>
          </h3>
          {!locked && (
            <button type="button" className="secondary" onClick={addEntry}>
              Add note
            </button>
          )}
        </div>
        {entries.length === 0 && <p className="hint">No notes yet.</p>}
        <ul className="entries">
          {entries.map((e) => (
            <li key={e._key} className={`entry${e.enabled ? '' : ' off'}`}>
              {openKey === e._key ? (
                <div className="entry-edit">
                  <fieldset className="bare" disabled={locked}>
                  <label className="field">
                    <span>Title</span>
                    <input value={e.title} placeholder="e.g. Ash City" onChange={(ev) => setEntry(e._key, { title: ev.target.value })} />
                  </label>
                  <label className="field">
                    <span>Trigger words (separate with commas)</span>
                    <input
                      value={e.keysText}
                      placeholder="e.g. Ash City, the grey city"
                      disabled={e.always_on}
                      onChange={(ev) => setEntry(e._key, { keysText: ev.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>Note</span>
                    <textarea
                      rows={5}
                      value={e.content}
                      placeholder="What the AI should know"
                      onChange={(ev) => setEntry(e._key, { content: ev.target.value })}
                    />
                  </label>
                  <label className="toggle">
                    <input type="checkbox" checked={e.always_on} onChange={(ev) => setEntry(e._key, { always_on: ev.target.checked })} />
                    <span>Always include (no trigger words needed)</span>
                  </label>
                  <label className="toggle">
                    <input type="checkbox" checked={e.enabled} onChange={(ev) => setEntry(e._key, { enabled: ev.target.checked })} />
                    <span>On</span>
                  </label>
                  <label className="field">
                    <span>Priority</span>
                    <input
                      type="number"
                      value={e.priority}
                      onChange={(ev) => setEntry(e._key, { priority: Math.max(-1000, Math.min(1000, Number(ev.target.value) || 0)) })}
                    />
                  </label>
                  </fieldset>
                  <div className="inline">
                    <button type="button" className="secondary" onClick={() => setOpenKey(null)}>
                      Done
                    </button>
                    {!locked && (
                      <button
                        type="button"
                        className="text-btn danger-text"
                        onClick={() => setEntries((es) => es.filter((x) => x._key !== e._key))}
                      >
                        Delete note
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <button type="button" className="entry-summary" onClick={() => setOpenKey(e._key)}>
                  <span className="row-title">{e.title || e.keysText.split(',')[0] || 'Untitled'}</span>
                  <span className="row-sub">
                    {e.always_on ? 'Always included' : e.keysText ? `When: ${e.keysText}` : 'No trigger words yet'}
                    {e.enabled ? '' : ' · off'}
                  </span>
                </button>
              )}
            </li>
          ))}
        </ul>

        {!locked && editing.item && <Sharing<Lorebook> kind="lorebooks" item={editing.item} onCopied={copied} />}
        {error && <p className="form-error">{error}</p>}
        {editing.id && !locked && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete lorebook
          </button>
        )}
      </div>
    </Sheet>
  );
}
