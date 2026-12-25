import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorText, fileToBase64, pictureToBase64 } from '../api';
import { go } from '../router';
import type { CardFormat, CharacterVersion, Duplicates, ImportCheck, SearchResults, StoryCharacter, Tag, TagMode } from '../types';
import { AdultBadge, Sheet } from '../ui';
import { Avatar, pictureUrl } from '../pictures';

// The tools around the character list: bulk import with a preview, the tag manager, finding
// duplicates, searching characters and chats, version history, tag entry and exporting.

// ---------- small helpers ----------

// Roughly how many tokens a text is (about 4 characters each), as most apps estimate it.
export const tokens = (text: string | undefined | null) => Math.ceil((text ?? '').trim().length / 4);

export const TAG_COLORS = ['#c0392b', '#d35400', '#c29d0b', '#27ae60', '#16a085', '#2980b9', '#5b3f8c', '#8e44ad', '#7f8c8d'];

// Card files the import understands.
export const CARD_ACCEPT = '.png,.json,.yaml,.yml,.byaf,.charx,image/png,application/json';
export const isCardFile = (f: File) => /\.(png|json|ya?ml|byaf|charx)$/i.test(f.name);

// Downloads an export. The server makes a short-lived link so the phone downloads the file
// itself (in the iPhone app, the share sheet opens: Save to Files, AirDrop...).
export async function downloadCards(ids: string[], format: CardFormat, lorebooks = false) {
  const { url } = await api.exportLink(ids, format, lorebooks);
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// A card's picture can be big: made smaller first (like any picture you upload).
export async function shrinkBase64(b64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const type = bytes[0] === 0xff ? 'image/jpeg' : bytes[0] === 0x52 ? 'image/webp' : bytes[0] === 0x47 ? 'image/gif' : 'image/png';
  return pictureToBase64(new File([bytes], 'card', { type }));
}

// Folders you've hidden from "All" (kept on this phone).
const HIDDEN_KEY = 'stories.hiddenFolders';
export function hiddenFolders(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]');
  } catch {
    return [];
  }
}
export function setHiddenFolders(list: string[]) {
  localStorage.setItem(HIDDEN_KEY, JSON.stringify(list));
}

export function TagChip({ name, color, onRemove, onClick, on }: { name: string; color?: string | null; onRemove?: () => void; onClick?: () => void; on?: boolean }) {
  const style = color ? { borderColor: color, color: on ? undefined : color } : undefined;
  const inner = (
    <>
      {color && <span className="tag-dot" style={{ background: color }} />}
      {name}
      {onRemove && (
        <span
          role="button"
          tabIndex={0}
          className="tag-x"
          aria-label={`Remove ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          ✕
        </span>
      )}
    </>
  );
  return onClick ? (
    <button type="button" className={`tag-chip${on ? ' on' : ''}`} style={style} onClick={onClick}>
      {inner}
    </button>
  ) : (
    <span className="tag-chip" style={style}>
      {inner}
    </span>
  );
}

// Typing tags: Enter or a comma adds one, with your existing tags offered as you type.
export function TagInput({ value, onChange, known }: { value: string[]; onChange: (v: string[]) => void; known: string[] }) {
  const [text, setText] = useState('');
  const add = (raw: string) => {
    const names = raw.split(',').map((t) => t.trim()).filter(Boolean);
    const next = [...value];
    for (const n of names) if (!next.some((t) => t.toLowerCase() === n.toLowerCase())) next.push(n);
    onChange(next.slice(0, 50));
    setText('');
  };
  return (
    <div className="tag-input">
      {value.map((t) => (
        <TagChip key={t} name={t} onRemove={() => onChange(value.filter((x) => x !== t))} />
      ))}
      <input
        value={text}
        list="known-tags"
        placeholder={value.length ? 'Add a tag' : 'Add tags, e.g. fantasy, romance'}
        onChange={(e) => (e.target.value.endsWith(',') ? add(e.target.value) : setText(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (text.trim()) add(text);
          } else if (e.key === 'Backspace' && !text && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={() => text.trim() && add(text)}
      />
      <datalist id="known-tags">
        {known.filter((k) => !value.includes(k)).map((k) => (
          <option key={k} value={k} />
        ))}
      </datalist>
    </div>
  );
}

// ---------- importing many cards ----------

interface ImportItem {
  file: File;
  base64?: string;
  check?: ImportCheck;
  // Same card as an earlier file in this import.
  dupeOf?: string;
  action: 'add' | 'skip' | 'replace';
  result?: 'added' | 'replaced' | 'skipped' | string;
}

const TAG_PREF_KEY = 'stories.importTagMode';

export function ImportCardsSheet({ files, folder: startFolder, onClose, onDone }: { files: File[]; folder?: string; onClose: () => void; onDone: () => void }) {
  const [items, setItems] = useState<ImportItem[]>(() => files.filter(isCardFile).map((file) => ({ file, action: 'add' })));
  const skippedFiles = files.length - items.length;
  const [checked, setChecked] = useState(0);
  const [tagMode, setTagMode] = useState<TagMode>(() => (localStorage.getItem(TAG_PREF_KEY) as TagMode) || 'all');
  const [remember, setRemember] = useState(!!localStorage.getItem(TAG_PREF_KEY));
  const [keepTags, setKeepTags] = useState<string[]>([]);
  const [keepLorebook, setKeepLorebook] = useState(true);
  const [folder, setFolder] = useState(startFolder ?? '');
  const [saving, setSaving] = useState<{ done: number; total: number } | null>(null);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Looks at each file in turn (nothing is saved yet).
  useEffect(() => {
    let live = true;
    void (async () => {
      const seen = new Map<string, string>();
      for (let i = 0; i < items.length; i++) {
        if (!live) return;
        const it = items[i];
        let check: ImportCheck;
        let base64: string | undefined;
        try {
          if (it.file.size > 18 * 1024 * 1024) throw new Error('This file is too big (most 18 MB).');
          base64 = await fileToBase64(it.file);
          check = await api.importCheck(base64, it.file.name);
        } catch (e) {
          check = { status: 'error', error: errorText(e) };
        }
        const dupeOf = check.fingerprint ? seen.get(check.fingerprint) : undefined;
        if (check.fingerprint && !dupeOf) seen.set(check.fingerprint, it.file.name);
        const action: ImportItem['action'] = check.status === 'error' || check.status === 'duplicate' || dupeOf ? 'skip' : 'add';
        if (!live) return;
        setItems((list) => list.map((x, n) => (n === i ? { ...x, base64, check, dupeOf, action } : x)));
        setChecked(i + 1);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const allTags = useMemo(() => {
    const out = new Map<string, string>();
    for (const it of items) for (const t of it.check?.tags ?? []) if (!out.has(t.toLowerCase())) out.set(t.toLowerCase(), t);
    return [...out.values()].sort((a, b) => a.localeCompare(b));
  }, [items]);

  const counts = {
    new: items.filter((i) => i.check?.status === 'new' && !i.dupeOf).length,
    match: items.filter((i) => i.check?.status === 'match').length,
    duplicate: items.filter((i) => i.check?.status === 'duplicate' || i.dupeOf).length,
    error: items.filter((i) => i.check?.status === 'error').length,
  };
  const toSave = items.filter((i) => i.action !== 'skip' && i.check && i.check.status !== 'error');
  const ready = checked === items.length;

  const setAction = (i: number, action: ImportItem['action']) => setItems((list) => list.map((x, n) => (n === i ? { ...x, action } : x)));

  const save = async () => {
    if (remember) localStorage.setItem(TAG_PREF_KEY, tagMode);
    else localStorage.removeItem(TAG_PREF_KEY);
    setError(null);
    const todo = items.map((it, i) => ({ it, i })).filter(({ it }) => it.action !== 'skip' && it.check && it.check.status !== 'error' && it.base64);
    for (let n = 0; n < todo.length; n++) {
      const { it, i } = todo[n];
      setSaving({ done: n, total: todo.length });
      let result: string;
      try {
        const r = await api.importSave({
          fileBase64: it.base64!,
          fileName: it.file.name,
          replaceId: it.action === 'replace' ? it.check!.match?.id : undefined,
          tagMode,
          keepTags,
          keepLorebook,
          folder: folder.trim(),
        });
        // The portrait: a PNG card is its own picture; archives send theirs back.
        const picture = r.picture ?? (/\.png$/i.test(it.file.name) ? it.base64 : undefined);
        if (picture && !r.replaced) await shrinkBase64(picture).then((small) => api.uploadPortrait(r.character.id, small)).catch(() => {});
        result = r.replaced ? 'replaced' : 'added';
      } catch (e) {
        result = errorText(e);
      }
      setItems((list) => list.map((x, k) => (k === i ? { ...x, result } : x)));
    }
    setSaving(null);
    setFinished(true);
    onDone();
  };

  const statusText = (it: ImportItem) => {
    if (it.result) return it.result === 'added' ? 'Added' : it.result === 'replaced' ? 'Replaced' : it.result;
    if (!it.check) return 'Looking…';
    if (it.check.status === 'error') return it.check.error ?? "Couldn't read it";
    if (it.dupeOf) return `Same card as ${it.dupeOf}`;
    if (it.check.status === 'duplicate') return 'You already have this one';
    if (it.check.status === 'match') return `You have a different ${it.check.match?.name}`;
    return 'New';
  };

  return (
    <Sheet
      title={finished ? 'Import done' : `Import ${items.length === 1 ? 'a card' : `${items.length} cards`}`}
      onClose={onClose}
      actions={
        finished ? (
          <button type="button" className="text-btn strong" onClick={onClose}>
            Done
          </button>
        ) : (
          <button type="button" className="text-btn strong" disabled={!ready || !toSave.length || !!saving} onClick={() => void save()}>
            {saving ? `${saving.done + 1} of ${saving.total}…` : `Import ${toSave.length || ''}`.trim()}
          </button>
        )
      }
    >
      <div className="form">
        {!items.length && <p className="hint">None of those files are character cards (PNG, JSON, YAML, .byaf or .charx).</p>}
        {skippedFiles > 0 && <p className="hint">{skippedFiles === 1 ? '1 file was' : `${skippedFiles} files were`} left out because they aren't card files.</p>}
        {!ready && items.length > 0 && <p className="hint">Looking at {checked + 1} of {items.length}…</p>}
        {ready && !finished && (
          <p className="hint">
            {[
              counts.new && `${counts.new} new`,
              counts.match && `${counts.match} with the same name as one you have`,
              counts.duplicate && `${counts.duplicate} you already have`,
              counts.error && `${counts.error} couldn't be read`,
            ]
              .filter(Boolean)
              .join(', ')}
            . Nothing is saved until you tap Import.
          </p>
        )}
        <ul className="list import-list">
          {items.map((it, i) => (
            <li key={i} className="row">
              <div className="row-main">
                <div className="row-title">
                  {it.check?.name ?? it.file.name} {it.check?.adult && <AdultBadge />}
                </div>
                <div className={`row-sub${it.check?.status === 'error' || (it.result && !['added', 'replaced'].includes(it.result)) ? ' danger-text' : ''}`}>
                  {statusText(it)}
                  {it.check?.format ? ` · ${it.check.format}` : ''}
                  {it.check?.lorebook_entries ? ` · lorebook (${it.check.lorebook_entries})` : ''}
                  {it.check?.greetings && it.check.greetings > 1 ? ` · ${it.check.greetings} greetings` : ''}
                </div>
              </div>
              {!finished && it.check && it.check.status !== 'error' && (
                <select value={it.action} onChange={(e) => setAction(i, e.target.value as ImportItem['action'])} aria-label={`What to do with ${it.check.name}`}>
                  <option value="add">{it.check.status === 'new' && !it.dupeOf ? 'Add' : 'Add anyway'}</option>
                  {it.check.match && <option value="replace">Replace mine</option>}
                  <option value="skip">Skip</option>
                </select>
              )}
            </li>
          ))}
        </ul>

        {!finished && allTags.length > 0 && (
          <div className="field">
            <span>Tags on these cards ({allTags.length})</span>
            <select value={tagMode} onChange={(e) => setTagMode(e.target.value as TagMode)}>
              <option value="all">Keep all their tags</option>
              <option value="existing">Only tags I already use</option>
              <option value="none">No tags</option>
              <option value="custom">Let me pick</option>
            </select>
            {tagMode === 'custom' && (
              <div className="chip-row">
                {allTags.map((t) => (
                  <TagChip
                    key={t}
                    name={t}
                    on={keepTags.includes(t)}
                    onClick={() => setKeepTags((k) => (k.includes(t) ? k.filter((x) => x !== t) : [...k, t]))}
                  />
                ))}
              </div>
            )}
            <label className="toggle">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span>Remember this choice</span>
            </label>
          </div>
        )}
        {!finished && (
          <>
            <label className="field">
              <span>Put them in a folder (optional)</span>
              <input value={folder} maxLength={100} placeholder="No folder" onChange={(e) => setFolder(e.target.value)} />
            </label>
            {items.some((i) => i.check?.lorebook_entries) && (
              <label className="toggle">
                <input type="checkbox" checked={keepLorebook} onChange={(e) => setKeepLorebook(e.target.checked)} />
                <span>Also save the lorebooks that come inside the cards</span>
              </label>
            )}
            <p className="hint">Replacing one of yours keeps its old version in its history, so it can come back.</p>
          </>
        )}
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

// ---------- the tag manager ----------

export function TagManagerSheet({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [tags, setTags] = useState<Tag[] | null>(null);
  const [similar, setSimilar] = useState<Tag[][]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [preview, setPreview] = useState<{ from: string; to: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const [t, s] = await Promise.all([api.tags(), api.similarTags()]);
      setTags(t);
      setSimilar(s);
    } catch (e) {
      setError(errorText(e));
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await load();
      onChanged();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Sheet title="Tags" onClose={onClose}>
      <div className="form">
        {tags && !tags.length && <p className="hint">No tags yet. Add tags to a character in its editor, or bring them in with cards.</p>}
        {picked.length > 1 && (
          <div className="inline wrap">
            <span className="hint">Merge {picked.length} tags into:</span>
            {picked.map((id) => {
              const t = tags?.find((x) => x.id === id);
              return t ? (
                <button key={id} type="button" className="pill" onClick={() => void run(() => api.mergeTags(picked, id)).then(() => setPicked([]))}>
                  {t.name}
                </button>
              ) : null;
            })}
          </div>
        )}
        <ul className="list">
          {tags?.map((t) => (
            <li key={t.id} className="row tag-row">
              <input
                type="checkbox"
                aria-label={`Choose ${t.name} to merge`}
                checked={picked.includes(t.id)}
                onChange={(e) => setPicked((p) => (e.target.checked ? [...p, t.id] : p.filter((x) => x !== t.id)))}
              />
              {editing === t.id ? (
                <div className="grow">
                  <input value={name} maxLength={60} autoFocus onChange={(e) => setName(e.target.value)} />
                  <div className="chip-row">
                    {TAG_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={`swatch${t.color === c ? ' on' : ''}`}
                        style={{ background: c }}
                        aria-label={`Colour ${c}`}
                        onClick={() => void run(() => api.updateTag(t.id, { color: t.color === c ? null : c }))}
                      />
                    ))}
                  </div>
                  <div className="inline">
                    <button type="button" className="secondary" onClick={() => void run(() => api.updateTag(t.id, { name })).then(() => setEditing(null))}>
                      Save name
                    </button>
                    <button
                      type="button"
                      className="text-btn small danger-text"
                      onClick={() => confirm(`Delete the tag "${t.name}"? It comes off ${t.count} characters.`) && void run(() => api.deleteTag(t.id))}
                    >
                      Delete tag
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="row-main as-button"
                  onClick={() => {
                    setEditing(t.id);
                    setName(t.name);
                  }}
                >
                  <TagChip name={t.name} color={t.color} />
                  <span className="row-meta">{t.count}</span>
                </button>
              )}
            </li>
          ))}
        </ul>

        {similar.length > 0 && (
          <div className="field">
            <span>Spelled nearly the same</span>
            {similar.map((g) => (
              <div key={g.map((t) => t.id).join()} className="inline wrap">
                <span className="hint">{g.map((t) => `${t.name} (${t.count})`).join(', ')}</span>
                <button type="button" className="pill" onClick={() => void run(() => api.mergeTags(g.map((t) => t.id), g[0].id))}>
                  Merge into {g[0].name}
                </button>
              </div>
            ))}
          </div>
        )}

        {tags && tags.length > 0 && (
          <div className="field">
            <span>Capital letters</span>
            <div className="chip-row">
              <button type="button" className="pill" onClick={() => void run(() => api.normalizeTags('lower'))}>
                all lower case
              </button>
              <button type="button" className="pill" onClick={() => void run(() => api.normalizeTags('first'))}>
                First letter
              </button>
              <button type="button" className="pill" onClick={() => void run(() => api.normalizeTags('title'))}>
                Every Word
              </button>
            </div>
          </div>
        )}

        {tags && tags.length > 0 && (
          <div className="field">
            <span>Find and replace in tag names</span>
            <div className="inline">
              <input value={find} placeholder="Find" maxLength={60} onChange={(e) => (setFind(e.target.value), setPreview(null))} />
              <input value={replace} placeholder="Replace with" maxLength={60} onChange={(e) => (setReplace(e.target.value), setPreview(null))} />
            </div>
            <div className="inline">
              <button
                type="button"
                className="secondary"
                disabled={!find}
                onClick={() => api.replaceInTags(find, replace, true).then((r) => setPreview(r.changes), (e) => setError(errorText(e)))}
              >
                Preview
              </button>
              {preview && preview.length > 0 && (
                <button type="button" className="secondary" onClick={() => void run(() => api.replaceInTags(find, replace, false)).then(() => setPreview(null))}>
                  Change {preview.length}
                </button>
              )}
            </div>
            {preview && (
              <p className="hint">{preview.length ? preview.map((c) => `${c.from} → ${c.to || '(removed)'}`).join(', ') : 'No tag names have that in them.'}</p>
            )}
          </div>
        )}
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

// ---------- duplicates ----------

// A fingerprint of what a picture looks like (a "difference hash"): the same picture resized,
// recompressed or saved in another format gives nearly the same 64 bits.
async function pictureHash(id: string): Promise<bigint | null> {
  try {
    const url = await pictureUrl(id);
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 9;
    canvas.height = 8;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0, 9, 8);
    const px = ctx.getImageData(0, 0, 9, 8).data;
    const gray = (x: number, y: number) => {
      const o = (y * 9 + x) * 4;
      return px[o] * 0.299 + px[o + 1] * 0.587 + px[o + 2] * 0.114;
    };
    let h = 0n;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) h = (h << 1n) | (gray(x, y) > gray(x + 1, y) ? 1n : 0n);
    return h;
  } catch {
    return null;
  }
}
const distance = (a: bigint, b: bigint) => {
  let x = a ^ b;
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
};

export function DuplicatesSheet({ characters, onOpen, onClose }: { characters: StoryCharacter[]; onOpen: (c: StoryCharacter) => void; onClose: () => void }) {
  const [server, setServer] = useState<Duplicates | null>(null);
  const [art, setArt] = useState<StoryCharacter[][] | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const withArt = characters.filter((c) => c.portrait_id);

  useEffect(() => {
    api.duplicates().then(setServer, (e) => setError(errorText(e)));
    let live = true;
    void (async () => {
      const hashes: { c: StoryCharacter; h: bigint }[] = [];
      for (let i = 0; i < withArt.length; i++) {
        if (!live) return;
        const h = await pictureHash(withArt[i].portrait_id!);
        if (h !== null) hashes.push({ c: withArt[i], h });
        setProgress(i + 1);
      }
      const used = new Set<string>();
      const groups: StoryCharacter[][] = [];
      for (const a of hashes) {
        if (used.has(a.c.id)) continue;
        const g = hashes.filter((b) => !used.has(b.c.id) && distance(a.h, b.h) <= 6);
        if (g.length > 1) {
          g.forEach((b) => used.add(b.c.id));
          groups.push(g.map((b) => b.c));
        }
      }
      if (live) setArt(groups);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const byId = new Map(characters.map((c) => [c.id, c]));
  const group = (list: { id: string; name: string }[]) => (
    <ul className="list dupe-group">
      {list.map((x) => {
        const c = byId.get(x.id);
        return (
          <li key={x.id} className="row">
            <button type="button" className="row-main as-button with-avatar" disabled={!c} onClick={() => c && onOpen(c)}>
              <Avatar id={c?.portrait_id} name={x.name} />
              <div className="grow">
                <div className="row-title">{x.name}</div>
                {c?.folder && <div className="row-sub">{c.folder}</div>}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <Sheet title="Find duplicates" onClose={onClose}>
      <div className="form">
        <div className="field">
          <span>The same card more than once</span>
          {!server ? <p className="hint">Looking…</p> : server.characters.length ? server.characters.map((g) => <div key={g[0].id}>{group(g)}</div>) : <p className="hint">None.</p>}
        </div>
        <div className="field">
          <span>The same picture (even resized)</span>
          {!art ? (
            <p className="hint">
              Comparing pictures, {progress} of {withArt.length}…
            </p>
          ) : art.length ? (
            art.map((g) => <div key={g[0].id}>{group(g)}</div>)
          ) : (
            <p className="hint">None.</p>
          )}
        </div>
        <div className="field">
          <span>Lorebooks with the same notes</span>
          {!server ? (
            <p className="hint">Looking…</p>
          ) : server.lorebooks.length ? (
            server.lorebooks.map((g) => (
              <p key={g[0].id} className="hint">
                {g.map((b) => b.name).join(', ')} (Library › Lorebooks)
              </p>
            ))
          ) : (
            <p className="hint">None.</p>
          )}
        </div>
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

// ---------- search across characters and chats ----------

export function LibrarySearchSheet({ start, characters, onOpen, onClose }: { start: string; characters: StoryCharacter[]; onOpen: (c: StoryCharacter) => void; onClose: () => void }) {
  const [q, setQ] = useState(start);
  const [results, setResults] = useState<SearchResults | null>(null);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(0);

  const search = async (text: string) => {
    if (!text.trim()) return;
    const n = ++asked.current;
    setError(null);
    try {
      const r = await api.search(text.trim());
      if (n === asked.current) setResults(r);
    } catch (e) {
      if (n === asked.current) setError(errorText(e));
    }
  };
  // Searches as you type, after a short pause.
  useEffect(() => {
    if (q.trim().length < 2) return;
    const t = setTimeout(() => void search(q), 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const openMessage = async (m: SearchResults['messages'][number]) => {
    // Opens the chat on the branch with that message in it.
    await api.setBranch(m.chat_id, m.id).catch(() => {});
    go(`/${m.chat_mode === 'story' ? 'stories' : 'chats'}/${m.chat_id}`);
  };

  return (
    <Sheet title="Search" onClose={onClose}>
      <div className="form">
        <form
          className="search"
          onSubmit={(e) => {
            e.preventDefault();
            void search(q);
          }}
        >
          <input value={q} autoFocus placeholder="Characters, chats and messages" onChange={(e) => setQ(e.target.value)} enterKeyHint="search" />
        </form>
        {results && (
          <>
            <div className="field">
              <span>Characters</span>
              {results.characters.length ? (
                <ul className="list">
                  {results.characters.map((c) => {
                    const full = characters.find((x) => x.id === c.id);
                    return (
                      <li key={c.id} className="row">
                        <button type="button" className="row-main as-button with-avatar" onClick={() => full && onOpen(full)}>
                          <Avatar id={c.portrait_id} name={c.name} />
                          <div className="grow">
                            <div className="row-title">
                              {c.name} {c.adult && <AdultBadge />}
                            </div>
                            {c.description && <div className="row-sub clamp">{c.description}</div>}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="hint">No characters.</p>
              )}
            </div>
            {results.chats.length > 0 && (
              <div className="field">
                <span>Chats</span>
                <ul className="list">
                  {results.chats.map((c) => (
                    <li key={c.id} className="row">
                      <button type="button" className="row-main as-button" onClick={() => go(`/${c.mode === 'story' ? 'stories' : 'chats'}/${c.id}`)}>
                        <div className="row-title">{c.title}</div>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="field">
              <span>Messages</span>
              {results.messages.length ? (
                <ul className="list">
                  {results.messages.map((m) => (
                    <li key={m.id} className="row">
                      <button type="button" className="row-main as-button" onClick={() => void openMessage(m)}>
                        <div className="row-title">{m.chat_title}</div>
                        <div className="row-sub">{m.snippet}</div>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="hint">No messages.</p>
              )}
            </div>
          </>
        )}
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

// ---------- version history ----------

const FIELD_NAMES: Record<string, string> = {
  name: 'name',
  description: 'description',
  personality: 'personality',
  scenario: 'setting',
  first_message: 'opening message',
  example_dialogue: 'example dialogue',
  appearance: 'appearance',
  system_prompt: 'instructions',
  speech_style: 'speech style',
  background: 'background',
  rules: 'behavior rules',
  alternate_greetings: 'other greetings',
  creator_notes: 'creator notes',
  tags: 'tags',
  folder: 'folder',
  adult: 'adult',
  voice_id: 'voice',
};

export function VersionsSheet({ character, onRestored, onClose }: { character: StoryCharacter; onRestored: (c: StoryCharacter) => void; onClose: () => void }) {
  const [versions, setVersions] = useState<CharacterVersion[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.characterVersions(character.id).then(setVersions, (e) => setError(errorText(e)));
  }, [character.id]);

  // What's different from the character as it is now.
  const changes = (v: CharacterVersion) =>
    Object.keys(FIELD_NAMES).filter((k) => JSON.stringify((v.character as any)[k] ?? '') !== JSON.stringify((character as any)[k] ?? ''));

  const restore = async (v: CharacterVersion) => {
    if (!confirm('Bring back this version? How it is now is kept in the history too.')) return;
    try {
      onRestored(await api.restoreVersion(character.id, v.id));
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Sheet title="Earlier versions" onClose={onClose}>
      <div className="form">
        {versions && !versions.length && <p className="hint">No earlier versions yet. Each time you save, how it was before is kept here (the last 30).</p>}
        <ul className="list">
          {versions?.map((v) => {
            const diff = changes(v);
            return (
              <li key={v.id} className="row stack-row">
                <button type="button" className="row-main as-button" onClick={() => setOpen(open === v.id ? null : v.id)}>
                  <div className="row-title">{new Date(v.created_at).toLocaleString()}</div>
                  <div className="row-sub">{diff.length ? `Different: ${diff.map((k) => FIELD_NAMES[k]).join(', ')}` : 'The same as now'}</div>
                </button>
                {open === v.id && (
                  <div className="version-detail">
                    {diff.map((k) => (
                      <p key={k} className="hint">
                        <strong>{FIELD_NAMES[k]}:</strong>{' '}
                        {String(Array.isArray((v.character as any)[k]) ? (v.character as any)[k].join(', ') : (v.character as any)[k] ?? '').slice(0, 300) || '(empty)'}
                      </p>
                    ))}
                    <button type="button" className="secondary" onClick={() => void restore(v)}>
                      Bring back this version
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}
