import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errorText, fileToBase64, pictureToBase64 } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import { speaker, speechSupported, useSpeechError } from '../speech';
import { VoicePicker } from '../VoicePicker';
import {
  emptyDraft,
  type CharacterDraft,
  type CharacterExtras,
  type CharacterRef,
  type ImportedCard,
  type Lorebook,
  type LorebookDraft,
  type StoryCharacter,
  type Owned,
  type Tag,
} from '../types';
import { AdultBadge, Empty, ErrorBanner, Sheet } from '../ui';
import { AdultToggle, LibraryHeader, MultiPick, OwnerTag, readOnly, Sharing } from './LibraryParts';
import { Avatar, PictureImg, PictureViewer } from '../pictures';
import { CardSearchSheet } from './CardSearch';
import {
  CARD_ACCEPT,
  DuplicatesSheet,
  ImportCardsSheet,
  LibrarySearchSheet,
  TagChip,
  TagInput,
  TagManagerSheet,
  VersionsSheet,
  downloadCards,
  hiddenFolders,
  setHiddenFolders,
  shrinkBase64,
  tokens,
} from './CharacterTools';

type Character = StoryCharacter & CharacterExtras;

// What the editor is open for: a new character, an imported card, or an existing one.
export interface Editing {
  id: string | null;
  // The saved item, for whose it is and sharing.
  item?: Owned & { id: string; name: string };
  draft: CharacterDraft;
  // A lorebook that came inside an imported card.
  cardLorebook?: LorebookDraft;
  // An imported card's picture (base64), offered as the portrait.
  cardPicture?: string;
  // Which kind of file an imported card was.
  cardFormat?: string;
  portraitId?: string | null;
}

const editingFor = (c: StoryCharacter): Editing => ({ id: c.id, draft: { ...emptyDraft(), ...c }, portraitId: c.portrait_id, item: c });

// An imported card, ready for the editor.
const fromCard = ({ lorebook, picture, adult, source, format, ...card }: ImportedCard): Editing => ({
  id: null,
  draft: { ...emptyDraft(), ...card, adult: !!adult, card_source: source ?? null },
  cardLorebook: lorebook,
  cardPicture: picture,
  cardFormat: format,
});

type Sort = 'name' | 'changed' | 'newest' | 'favorites';
const SORT_KEY = 'stories.characterSort';

export function Characters() {
  const { adultUnlocked } = useApp();
  const [characters, setCharacters] = useState<Character[] | null>(null);
  const [tags, setTags] = useState<Tag[]>([]);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const manyInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [finding, setFinding] = useState(false);
  const [importing, setImporting] = useState<File[] | null>(null);
  const [tool, setTool] = useState<'tags' | 'duplicates' | 'search' | null>(null);
  const [painting, setPainting] = useState<{ done: number; total: number } | null>(null);
  // Narrowing the list.
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>(() => (localStorage.getItem(SORT_KEY) as Sort) || 'name');
  const [folder, setFolder] = useState<string | null>(null); // null: all, '': no folder
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [hidden, setHidden] = useState<string[]>(hiddenFolders);
  const [showFilters, setShowFilters] = useState(false);
  // Choosing several.
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [bulk, setBulk] = useState<'folder' | 'addTag' | 'removeTag' | 'export' | null>(null);
  const [bulkText, setBulkText] = useState('');

  const load = useCallback(async () => {
    try {
      const [list, t] = await Promise.all([api.characters() as Promise<Character[]>, api.tags().catch(() => [] as Tag[])]);
      setCharacters(list);
      setTags(t);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);
  useEffect(() => localStorage.setItem(SORT_KEY, sort), [sort]);

  const folders = useMemo(() => [...new Set((characters ?? []).map((c) => c.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [characters]);
  const tagColor = useMemo(() => new Map(tags.map((t) => [t.name.toLowerCase(), t.color])), [tags]);
  const usedTags = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of characters ?? []) for (const t of c.tags ?? []) m.set(t, (m.get(t) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  }, [characters]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = (characters ?? []).filter((c) => {
      if (folder === null ? hidden.includes(c.folder) && c.folder !== '' : c.folder !== folder) return false;
      if (favoritesOnly && !c.favorite) return false;
      if (tagFilter.length && !tagFilter.every((t) => c.tags?.some((x) => x.toLowerCase() === t.toLowerCase()))) return false;
      if (!q) return true;
      return [c.name, c.description, c.personality, c.creator_notes, c.folder, ...(c.tags ?? [])].some((f) => (f ?? '').toLowerCase().includes(q));
    });
    const by = {
      name: (a: Character, b: Character) => a.name.localeCompare(b.name),
      changed: (a: Character, b: Character) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')),
      newest: (a: Character, b: Character) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')),
      favorites: (a: Character, b: Character) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name),
    }[sort];
    list = [...list].sort(by);
    return list;
  }, [characters, query, folder, favoritesOnly, tagFilter, sort, hidden]);

  const startChat = async (c: StoryCharacter) => {
    try {
      const chat = await api.createChat(c.id);
      go(`/chats/${chat.id}`);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const toggleFavorite = async (c: Character) => {
    setCharacters((list) => list?.map((x) => (x.id === c.id ? { ...x, favorite: !c.favorite } : x)) ?? list);
    try {
      await api.setFavorite(c.id, !c.favorite);
    } catch (e) {
      setError(errorText(e));
      void load();
    }
  };

  // Paints a portrait for every character that doesn't have one yet, one at a time.
  const paintMissing = async () => {
    const missing = (characters ?? []).filter((c) => !c.portrait_id && c.mine !== false);
    if (!missing.length) return;
    const n = missing.length;
    if (!confirm(`Make ${n === 1 ? 'a portrait' : `${n} portraits`} from ${n === 1 ? 'the character\'s' : 'their'} Appearance? Each is one picture on your picture service.`)) return;
    setError(null);
    for (let i = 0; i < n; i++) {
      setPainting({ done: i, total: n });
      try {
        const { prompt } = await api.portraitPrompt(missing[i].id);
        await api.makePortrait(missing[i].id, prompt);
      } catch (e) {
        setError(`${missing[i].name}: ${errorText(e)}`);
        break;
      }
      await load();
    }
    setPainting(null);
    await load();
  };
  const missingCount = (characters ?? []).filter((c) => !c.portrait_id && c.mine !== false).length;

  // One card opens in the editor so you can review it before anything is saved. Several (or a
  // folder, or one with the same name as a character you have) go to the import preview instead.
  const onFiles = async (list: FileList | null) => {
    const files = Array.from(list ?? []);
    for (const input of [fileInput, manyInput, folderInput]) if (input.current) input.current.value = '';
    if (!files.length) return;
    if (files.length > 1) {
      setImporting(files);
      return;
    }
    const file = files[0];
    try {
      const base64 = await fileToBase64(file);
      const card = await api.importCard(base64, file.name);
      // One you already have goes to the preview, which offers to replace it or keep both.
      const name = card.name.trim().toLowerCase();
      if (name && characters?.some((c) => c.name.trim().toLowerCase() === name)) {
        setImporting(files);
        return;
      }
      // A PNG card is also the character's picture.
      const isPng = file.type === 'image/png' || /\.png$/i.test(file.name);
      setEditing(fromCard({ ...card, picture: isPng ? base64 : card.picture }));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const runBulk = async () => {
    const ids = picked;
    setError(null);
    try {
      if (bulk === 'folder') await api.bulkCharacters({ ids, folder: bulkText.trim() });
      if (bulk === 'addTag') await api.bulkCharacters({ ids, add_tags: bulkText.split(',').map((t) => t.trim()).filter(Boolean) });
      if (bulk === 'removeTag') await api.bulkCharacters({ ids, remove_tags: bulkText.split(',').map((t) => t.trim()).filter(Boolean) });
    } catch (e) {
      setError(errorText(e));
    }
    setBulk(null);
    setBulkText('');
    await load();
  };

  const exportPicked = async (format: 'png' | 'json') => {
    setBulk(null);
    try {
      await downloadCards(picked, format, true);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const filtersOn = folder !== null || tagFilter.length > 0 || favoritesOnly;

  return (
    <>
      <LibraryHeader
        section="characters"
        add={[
          { label: 'New character', icon: 'edit', onClick: () => setEditing({ id: null, draft: { ...emptyDraft(), folder: folder ?? '' } }) },
          { label: 'Find characters online', icon: 'search', onClick: () => setFinding(true) },
          { label: 'Import card files', icon: 'upload', onClick: () => manyInput.current?.click() },
          { label: 'Import a folder of cards', icon: 'upload', onClick: () => folderInput.current?.click() },
          { label: 'Search characters and chats', icon: 'search', onClick: () => setTool('search') },
          { label: 'Manage tags', icon: 'edit', onClick: () => setTool('tags') },
          { label: 'Find duplicates', icon: 'copy', onClick: () => setTool('duplicates') },
        ]}
      />
      <input ref={fileInput} type="file" accept={CARD_ACCEPT} hidden onChange={(e) => void onFiles(e.target.files)} />
      <input ref={manyInput} type="file" accept={CARD_ACCEPT} multiple hidden onChange={(e) => void onFiles(e.target.files)} />
      <input
        ref={(el) => {
          folderInput.current = el;
          // Lets the browser pick a whole folder (not every phone can).
          el?.setAttribute('webkitdirectory', '');
        }}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (folderInput.current) folderInput.current.value = '';
          if (files.length) setImporting(files);
        }}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {characters && characters.length > 0 && (
          <div className="library-tools">
            <div className="inline">
              <div className="search grow-row">
                <input value={query} placeholder={`Search ${characters.length} characters`} onChange={(e) => setQuery(e.target.value)} enterKeyHint="search" />
                {query && (
                  <button type="button" className="text-btn small" onClick={() => setTool('search')}>
                    In chats too
                  </button>
                )}
              </div>
              <button type="button" className={`pill${filtersOn || showFilters ? ' on' : ''}`} onClick={() => setShowFilters((v) => !v)}>
                Filter
              </button>
              <button
                type="button"
                className={`pill${selecting ? ' on' : ''}`}
                onClick={() => {
                  setSelecting((v) => !v);
                  setPicked([]);
                }}
              >
                {selecting ? 'Done' : 'Select'}
              </button>
            </div>
            {showFilters && (
              <div className="filters">
                <div className="chip-row">
                  <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Order">
                    <option value="name">A to Z</option>
                    <option value="changed">Recently changed</option>
                    <option value="newest">Newest</option>
                    <option value="favorites">Favorites first</option>
                  </select>
                  <button type="button" className={`pill${favoritesOnly ? ' on' : ''}`} onClick={() => setFavoritesOnly((v) => !v)}>
                    ★ Favorites
                  </button>
                </div>
                {folders.length > 0 && (
                  <div className="chip-row">
                    <button type="button" className={`pill${folder === null ? ' on' : ''}`} onClick={() => setFolder(null)}>
                      All
                    </button>
                    {folders.map((f) => (
                      <button key={f} type="button" className={`pill${folder === f ? ' on' : ''}${hidden.includes(f) ? ' faded' : ''}`} onClick={() => setFolder(folder === f ? null : f)}>
                        📁 {f}
                      </button>
                    ))}
                    <button type="button" className={`pill${folder === '' ? ' on' : ''}`} onClick={() => setFolder(folder === '' ? null : '')}>
                      No folder
                    </button>
                  </div>
                )}
                {folder && (
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={hidden.includes(folder)}
                      onChange={(e) => {
                        const next = e.target.checked ? [...hidden, folder] : hidden.filter((h) => h !== folder);
                        setHidden(next);
                        setHiddenFolders(next);
                      }}
                    />
                    <span>Hide "{folder}" from All (on this phone)</span>
                  </label>
                )}
                {usedTags.length > 0 && (
                  <div className="chip-row">
                    {usedTags.slice(0, 40).map((t) => (
                      <TagChip
                        key={t}
                        name={t}
                        color={tagColor.get(t.toLowerCase())}
                        on={tagFilter.includes(t)}
                        onClick={() => setTagFilter((f) => (f.includes(t) ? f.filter((x) => x !== t) : [...f, t]))}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        {selecting && (
          <div className="bulk-bar">
            <span className="hint">{picked.length} chosen</span>
            <button type="button" className="text-btn small" onClick={() => setPicked(picked.length === shown.length ? [] : shown.map((c) => c.id))}>
              {picked.length === shown.length ? 'None' : 'All'}
            </button>
            <div className="chip-row">
              <button type="button" className="pill" disabled={!picked.length} onClick={() => setBulk('export')}>
                Export
              </button>
              <button type="button" className="pill" disabled={!picked.length} onClick={() => setBulk('folder')}>
                Folder
              </button>
              <button type="button" className="pill" disabled={!picked.length} onClick={() => setBulk('addTag')}>
                Add tag
              </button>
              <button type="button" className="pill" disabled={!picked.length} onClick={() => setBulk('removeTag')}>
                Remove tag
              </button>
              <button
                type="button"
                className="pill"
                disabled={!picked.length}
                onClick={() => void api.bulkCharacters({ ids: picked, favorite: true }).then(load, (e) => setError(errorText(e)))}
              >
                ★
              </button>
            </div>
          </div>
        )}
        {characters && characters.length === 0 && (
          <Empty title="No characters yet">Tap + to make one, find one online, or import character cards.</Empty>
        )}
        {characters && characters.length > 0 && shown.length === 0 && <p className="hint center">No characters match.</p>}
        {missingCount > 0 && !selecting && (
          <button type="button" className="pill paint-missing" onClick={() => void paintMissing()} disabled={!!painting}>
            {painting
              ? `🎨 Painting ${painting.done + 1} of ${painting.total}…`
              : missingCount === 1 ? '🎨 Make a portrait for the character without one' : `🎨 Make portraits for ${missingCount} characters without one`}
          </button>
        )}
        <ul className="list">
          {shown.map((c) => (
            <li key={c.id} className="row">
              {selecting && (
                <input
                  type="checkbox"
                  className="row-check"
                  aria-label={`Choose ${c.name}`}
                  checked={picked.includes(c.id)}
                  onChange={(e) => setPicked((p) => (e.target.checked ? [...p, c.id] : p.filter((x) => x !== c.id)))}
                />
              )}
              <button
                type="button"
                className="row-main as-button with-avatar"
                onClick={() => (selecting ? setPicked((p) => (p.includes(c.id) ? p.filter((x) => x !== c.id) : [...p, c.id])) : setEditing(editingFor(c)))}
              >
                <Avatar id={c.portrait_id} name={c.name} cover />
                <div className="grow">
                  <div className="row-title">
                    {c.name} {c.adult && <AdultBadge />} <OwnerTag item={c} />
                  </div>
                  {c.description && <div className="row-sub clamp">{c.description}</div>}
                  {(c.tags?.length > 0 || c.folder) && (
                    <div className="row-tags">
                      {c.folder && <span className="folder-label">📁 {c.folder}</span>}
                      {c.tags?.slice(0, 4).map((t) => <TagChip key={t} name={t} color={tagColor.get(t.toLowerCase())} />)}
                      {c.tags?.length > 4 && <span className="row-meta">+{c.tags.length - 4}</span>}
                    </div>
                  )}
                </div>
              </button>
              {!selecting && (
                <>
                  <button
                    type="button"
                    className={`icon-btn star${c.favorite ? ' on' : ''}`}
                    aria-label={c.favorite ? `Unfavorite ${c.name}` : `Favorite ${c.name}`}
                    onClick={() => void toggleFavorite(c)}
                  >
                    {c.favorite ? '★' : '☆'}
                  </button>
                  <button type="button" className="pill" onClick={() => void startChat(c)}>
                    Chat
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      </main>
      {bulk && (
        <Sheet title={bulk === 'export' ? `Export ${picked.length}` : bulk === 'folder' ? 'Move to folder' : bulk === 'addTag' ? 'Add tags' : 'Remove tags'} onClose={() => setBulk(null)}
          actions={bulk === 'export' ? undefined : (
            <button type="button" className="text-btn strong" disabled={bulk !== 'folder' && !bulkText.trim()} onClick={() => void runBulk()}>
              Save
            </button>
          )}
        >
          <div className="form">
            {bulk === 'export' ? (
              <>
                <p className="hint">
                  One ZIP file with each character as its own card file (names never clash), plus their lorebooks as World Info files. Other apps
                  {' '}(SillyTavern and the like) read both kinds of card.
                </p>
                <button type="button" className="secondary" onClick={() => void exportPicked('png')}>
                  PNG cards (with pictures)
                </button>
                <button type="button" className="secondary" onClick={() => void exportPicked('json')}>
                  JSON cards
                </button>
              </>
            ) : bulk === 'folder' ? (
              <label className="field">
                <span>Folder (empty for none)</span>
                <input value={bulkText} list="folder-names" maxLength={100} autoFocus onChange={(e) => setBulkText(e.target.value)} />
                <datalist id="folder-names">
                  {folders.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </label>
            ) : (
              <label className="field">
                <span>Tags (separate with commas)</span>
                <input value={bulkText} list="known-tags-bulk" autoFocus onChange={(e) => setBulkText(e.target.value)} />
                <datalist id="known-tags-bulk">
                  {tags.map((t) => (
                    <option key={t.id} value={t.name} />
                  ))}
                </datalist>
              </label>
            )}
            {bulk !== 'export' && <p className="hint">Only your own characters change; ones shared with you stay as they are.</p>}
          </div>
        </Sheet>
      )}
      {importing && (
        <ImportCardsSheet files={importing} folder={folder ?? ''} onClose={() => setImporting(null)} onDone={() => void load()} />
      )}
      {tool === 'tags' && <TagManagerSheet onClose={() => setTool(null)} onChanged={() => void load()} />}
      {tool === 'duplicates' && characters && (
        <DuplicatesSheet
          characters={characters}
          onOpen={(c) => {
            setTool(null);
            setEditing(editingFor(c));
          }}
          onClose={() => setTool(null)}
        />
      )}
      {tool === 'search' && characters && (
        <LibrarySearchSheet
          start={query}
          characters={characters}
          onOpen={(c) => {
            setTool(null);
            setEditing(editingFor(c));
          }}
          onClose={() => setTool(null)}
        />
      )}
      {finding && (
        <CardSearchSheet
          onPick={(card) => {
            setFinding(false);
            setEditing(fromCard(card));
          }}
          onClose={() => setFinding(false)}
        />
      )}
      {editing && (
        <CharacterEditor
          key={editing.id ?? 'new'}
          editing={editing}
          knownTags={tags.map((t) => t.name)}
          folders={folders}
          onCopied={(copy) => {
            void load();
            setEditing(editingFor(copy));
          }}
          onClose={() => {
            setEditing(null);
            void load(); // the portrait may have changed
          }}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}
    </>
  );
}

export function CharacterEditor({
  editing,
  onClose,
  onSaved,
  onCopied,
  knownTags = [],
  folders = [],
}: {
  editing: Editing;
  onClose: () => void;
  onSaved: (savedId?: string) => void;
  // After making your own copy of something shared with you (otherwise the editor closes).
  onCopied?: (copy: StoryCharacter) => void;
  knownTags?: string[];
  folders?: string[];
}) {
  // Something shared with you: shown, but only the person who made it can change it.
  const locked = readOnly(editing.item);
  const copied = (copy: StoryCharacter) => (onCopied ? onCopied(copy) : onSaved(copy.id));
  const speechError = useSpeechError();
  const [draft, setDraft] = useState<CharacterDraft>(editing.draft);
  const [lorebooks, setLorebooks] = useState<Lorebook[]>([]);
  const [keylessNotes, setKeylessNotes] = useState(0);
  const [keepCardBook, setKeepCardBook] = useState(true);
  const [useCardPicture, setUseCardPicture] = useState(true);
  const [history, setHistory] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [more, setMore] = useState(() => !!(editing.draft.creator_notes || editing.draft.creator));

  useEffect(() => {
    api.lorebooks().then(setLorebooks, () => {});
  }, []);
  // Notes in the linked lorebooks with no trigger words never come up (unless always on).
  useEffect(() => {
    let live = true;
    void Promise.all(draft.lorebook_ids.map((id) => api.lorebook(id).catch(() => null))).then((books) => {
      if (!live) return;
      setKeylessNotes(books.reduce((n, b) => n + (b?.entries ?? []).filter((e) => e.enabled && !e.always_on && !e.keys.length).length, 0));
    });
    return () => {
      live = false;
    };
  }, [draft.lorebook_ids]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof CharacterDraft>(k: K, v: CharacterDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  // What the AI reads every reply, roughly in tokens.
  const sent = ['description', 'appearance', 'personality', 'background', 'speech_style', 'rules', 'scenario', 'example_dialogue', 'system_prompt'] as const;
  const total = sent.reduce((n, k) => n + tokens(draft[k] as string), 0);
  const notes: string[] = [];
  if (!draft.first_message.trim() && !draft.alternate_greetings.some((g) => g.trim())) notes.push('No opening message: the chat starts empty and you write first.');
  if (tokens(draft.description) > 1500) notes.push(`The description is long (about ${tokens(draft.description)} tokens). Long descriptions leave less room for the chat itself.`);
  if (total > 3000) notes.push(`Everything the AI reads about them comes to about ${total} tokens. Over 3,000 crowds out the chat's history on smaller models.`);
  if (keylessNotes) notes.push(`${keylessNotes} lorebook note${keylessNotes === 1 ? ' has' : 's have'} no trigger words, so ${keylessNotes === 1 ? 'it never comes' : 'they never come'} up.`);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const lorebookIds = [...draft.lorebook_ids];
      // A card's built-in lorebook is saved as its own lorebook, linked to the character.
      if (editing.cardLorebook && keepCardBook) {
        const book = await api.createLorebook({ ...editing.cardLorebook, adult: draft.adult });
        lorebookIds.push(book.id);
      }
      const body: CharacterDraft = {
        name: draft.name.trim(),
        description: draft.description,
        personality: draft.personality,
        scenario: draft.scenario,
        first_message: draft.first_message,
        example_dialogue: draft.example_dialogue,
        appearance: draft.appearance ?? '',
        system_prompt: draft.system_prompt ?? '',
        speech_style: draft.speech_style ?? '',
        background: draft.background ?? '',
        rules: draft.rules ?? '',
        alternate_greetings: (draft.alternate_greetings ?? []).filter((g) => g.trim()),
        creator: draft.creator ?? '',
        creator_notes: draft.creator_notes ?? '',
        folder: (draft.folder ?? '').trim(),
        tags: draft.tags ?? [],
        voice_id: draft.voice_id || null,
        adult: draft.adult,
        lorebook_ids: lorebookIds,
        ...(editing.id ? {} : { card_original: draft.card_original ?? null, card_source: draft.card_source ?? null }),
      };
      const saved = editing.id ? await api.updateCharacter(editing.id, body) : await api.createCharacter(body);
      // The card's picture becomes the portrait (if it can't, the character is saved anyway).
      if (!editing.id && editing.cardPicture && useCardPicture) {
        await shrinkBase64(editing.cardPicture)
          .then((small) => api.uploadPortrait(saved.id, small))
          .catch(() => {});
      }
      onSaved(saved.id);
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!editing.id || !confirm(`Delete ${draft.name}? This can't be undone.`)) return;
    try {
      await api.deleteCharacter(editing.id);
      onSaved();
    } catch (e) {
      setError(
        errorText(e) === 'character has chats' ? "This character has chats, so it can't be deleted." : errorText(e),
      );
    }
  };

  const doExport = async (format: 'png' | 'json' | 'json-v3') => {
    if (!editing.id) return;
    setExporting(false);
    try {
      await downloadCards([editing.id], format);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const area = (k: keyof CharacterDraft, label: string, placeholder: string, rows = 4, counted = true) => (
    <label className="field">
      <span>
        {label}
        {counted && tokens(draft[k] as string) > 0 && <em className="token-count">~{tokens(draft[k] as string)} tokens</em>}
      </span>
      <textarea rows={rows} placeholder={placeholder} value={String(draft[k] ?? '')} onChange={(e) => set(k, e.target.value as never)} />
    </label>
  );

  const greetings = draft.alternate_greetings ?? [];

  return (
    <Sheet
      title={locked ? 'Shared character' : editing.id ? 'Edit character' : 'New character'}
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
        {locked && editing.item && <Sharing<StoryCharacter> kind="characters" item={editing.item} onCopied={copied} />}
        {editing.cardFormat && <p className="hint">Read from a {editing.cardFormat}. Nothing is saved until you tap Save.</p>}
        <fieldset className="bare" disabled={locked}>
        <label className="field">
          <span>Name</span>
          <input value={draft.name} onChange={(e) => set('name', e.target.value)} />
        </label>
        {editing.id && locked ? (
          editing.portraitId ? <div className="portrait-row"><Avatar id={editing.portraitId} name={draft.name} /></div> : null
        ) : editing.id ? (
          <PortraitPicker characterId={editing.id} name={draft.name} initial={editing.portraitId ?? null} />
        ) : editing.cardPicture ? (
          <label className="toggle with-picture">
            <input type="checkbox" checked={useCardPicture} onChange={(e) => setUseCardPicture(e.target.checked)} />
            <img src={`data:image/png;base64,${editing.cardPicture}`} alt="" className="card-picture" />
            <span>Use the card's picture as the portrait</span>
          </label>
        ) : (
          <p className="hint">Save the character first, then you can make or upload a portrait.</p>
        )}
        {editing.id && !locked && <CharacterRefs characterId={editing.id} adult={draft.adult} />}

        <div className="field">
          <span>Tags</span>
          <TagInput value={draft.tags ?? []} onChange={(v) => set('tags', v)} known={knownTags} />
        </div>
        <label className="field">
          <span>Folder</span>
          <input value={draft.folder ?? ''} list="character-folders" maxLength={100} placeholder="No folder" onChange={(e) => set('folder', e.target.value)} />
          <datalist id="character-folders">
            {folders.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
        </label>

        <h3 className="form-section">Who they are</h3>
        {area('description', 'Description', 'Who they are and how they come across')}
        {area('appearance', 'Appearance', 'What they look like: age, build, hair, eyes, clothes, anything distinctive. Used for pictures.', 3)}
        {area('personality', 'Personality', 'How they think, feel and behave')}
        {area('background', 'Background', 'Their history: where they come from, what happened to them', 3)}
        {area('speech_style', 'Speech style', 'How they talk: accent, favourite words, short or long sentences, formal or slangy', 3)}

        <h3 className="form-section">How to play them</h3>
        {area('rules', 'Behavior rules', 'Things they always or never do, e.g. "Never lies. Always calls {{user}} by their last name."', 3)}
        {area(
          'system_prompt',
          'Instructions for the AI (optional)',
          'How the AI should play them, e.g. "Never break character. {{char}} only speaks in rhymes." Added to every chat with them.',
          3,
        )}

        <h3 className="form-section">The story</h3>
        {area('scenario', 'Setting', 'Where and when the story starts', 3)}
        {area('first_message', 'Opening message', 'The first thing they say or do')}
        <div className="field">
          <span>Other opening messages {greetings.length > 0 && <em className="token-count">{greetings.length}</em>}</span>
          {greetings.map((g, i) => (
            <div key={i} className="greeting">
              <textarea
                rows={3}
                value={g}
                placeholder="Another way the chat could start"
                onChange={(e) => set('alternate_greetings', greetings.map((x, n) => (n === i ? e.target.value : x)))}
              />
              <button type="button" className="icon-btn" aria-label={`Remove opening ${i + 2}`} onClick={() => set('alternate_greetings', greetings.filter((_, n) => n !== i))}>
                ✕
              </button>
            </div>
          ))}
          {greetings.length < 50 && (
            <button type="button" className="secondary" onClick={() => set('alternate_greetings', [...greetings, ''])}>
              ＋ Add another opening
            </button>
          )}
          <p className="hint">A new chat starts with the opening message; swipe it to pick one of these instead.</p>
        </div>
        {area('example_dialogue', 'Example dialogue (optional)', 'A sample of how they talk', 3)}

        {speechSupported && (
          <div className="field">
            <span>Voice</span>
            <div className="inline">
              <div className="grow">
                <VoicePicker value={draft.voice_id} emptyLabel="Narrator voice" onChange={(v) => set('voice_id', v)} />
              </div>
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  speaker.speak(`Hello, I'm ${draft.name.trim() || 'your character'}.`, 'preview', draft.voice_id)
                }
              >
                Preview
              </button>
            </div>
          </div>
        )}

        {speechError && <p className="form-error">{speechError}</p>}

        <div className="field">
          <span>Lorebooks</span>
          <MultiPick
            items={lorebooks.map((b) => ({ id: b.id, name: b.name, adult: b.adult, sub: `${b.entry_count ?? 0} notes` }))}
            value={draft.lorebook_ids}
            onChange={(v) => set('lorebook_ids', v)}
            empty="No lorebooks yet. Lorebooks hold notes about the world that the AI is given when they come up."
          />
          {editing.cardLorebook && (
            <label className="toggle">
              <input type="checkbox" checked={keepCardBook} onChange={(e) => setKeepCardBook(e.target.checked)} />
              <span>
                Also save the card's lorebook "{editing.cardLorebook.name}" ({editing.cardLorebook.entries.length} notes)
              </span>
            </label>
          )}
        </div>

        <button type="button" className="text-btn small" onClick={() => setMore((m) => !m)}>
          {more ? 'Hide' : 'Show'} card details (creator, notes)
        </button>
        {more && (
          <>
            <label className="field">
              <span>Creator</span>
              <input value={draft.creator ?? ''} maxLength={200} onChange={(e) => set('creator', e.target.value)} />
            </label>
            {area('creator_notes', "Creator's notes (not sent to the AI)", 'Notes from whoever made the card: how to use it, credits', 3, false)}
          </>
        )}

        <AdultToggle checked={draft.adult} onChange={(v) => set('adult', v)} what="character" />

        <div className={`card-check${notes.length ? ' warn' : ''}`}>
          <strong>About {total.toLocaleString()} tokens</strong> go to the AI with every reply.
          {notes.map((n) => (
            <p key={n}>⚠️ {n}</p>
          ))}
        </div>

        {!locked && editing.item && <Sharing<StoryCharacter> kind="characters" item={editing.item} onCopied={copied} />}
        {error && <p className="form-error">{error}</p>}
        </fieldset>
        {editing.id && (
          <div className="inline wrap">
            <button type="button" className="secondary" onClick={() => setExporting((v) => !v)}>
              Export card
            </button>
            {!locked && (
              <button type="button" className="secondary" onClick={() => setHistory(true)}>
                Earlier versions
              </button>
            )}
          </div>
        )}
        {exporting && (
          <div className="chip-row">
            <button type="button" className="pill" onClick={() => void doExport('png')}>
              PNG card (with picture)
            </button>
            <button type="button" className="pill" onClick={() => void doExport('json')}>
              JSON (V2)
            </button>
            <button type="button" className="pill" onClick={() => void doExport('json-v3')}>
              JSON (V3)
            </button>
          </div>
        )}
        {editing.id && !locked && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete character
          </button>
        )}
      </div>
      {history && editing.id && (
        <VersionsSheet
          character={{ ...(editing.item as StoryCharacter), ...draft, id: editing.id }}
          onRestored={(c) => {
            setHistory(false);
            setDraft({ ...emptyDraft(), ...c });
          }}
          onClose={() => setHistory(false)}
        />
      )}
    </Sheet>
  );
}

// A character's portrait: make one from their Appearance, upload one, or remove it.
function PortraitPicker({ characterId, name, initial }: { characterId: string; name: string; initial: string | null }) {
  const [portraitId, setPortraitId] = useState<string | null>(initial);
  const [busy, setBusy] = useState<'paint' | 'upload' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const run = async (kind: 'paint' | 'upload', fn: () => Promise<{ portrait_id: string }>) => {
    setBusy(kind);
    setError(null);
    try {
      setPortraitId((await fn()).portrait_id);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(null);
  };

  return (
    <div className="portrait">
      <button type="button" className="portrait-pic" onClick={() => portraitId && setViewing(true)} aria-label="View portrait">
        <Avatar id={portraitId} name={name || '?'} size={88} />
      </button>
      <div className="portrait-actions">
        <button type="button" className="secondary" disabled={!!busy} onClick={() => void run('paint', () => api.makePortrait(characterId))}>
          {busy === 'paint' ? '🎨 Painting…' : portraitId ? 'New portrait' : 'Create portrait'}
        </button>
        <div className="inline">
          <button type="button" className="text-btn small" disabled={!!busy} onClick={() => file.current?.click()}>
            {busy === 'upload' ? 'Uploading…' : 'Upload picture'}
          </button>
          {portraitId && (
            <button
              type="button"
              className="text-btn small danger-text"
              disabled={!!busy}
              onClick={() => {
                if (!confirm('Remove this portrait?')) return;
                api.deletePortrait(characterId).then(() => setPortraitId(null), (e) => setError(errorText(e)));
              }}
            >
              Remove
            </button>
          )}
        </div>
        <span className="hint">Made from the saved Appearance. Save changes first.</span>
        {error && <span className="form-error">{error}</span>}
      </div>
      <input
        ref={file}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void run('upload', async () => api.uploadPortrait(characterId, await fileToBase64(f)));
        }}
      />
      {viewing && portraitId && <PictureViewer id={portraitId} onClose={() => setViewing(false)} />}
    </div>
  );
}

// A character's extra pictures (outfits, other angles), sent along with the portrait when
// they're in a picture, so they look the same.
function CharacterRefs({ characterId, adult }: { characterId: string; adult: boolean }) {
  const [refs, setRefs] = useState<CharacterRef[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.characterRefs(characterId).then(setRefs, (e) => setError(errorText(e)));
  }, [characterId]);

  const add = async (files: FileList | null) => {
    setBusy(true);
    setError(null);
    for (const f of Array.from(files ?? [])) {
      try {
        const r = await api.addCharacterRef(characterId, await pictureToBase64(f), '');
        setRefs((rs) => [...(rs ?? []), r]);
      } catch (e) {
        setError(errorText(e));
        break;
      }
    }
    setBusy(false);
  };

  const label = (id: string, text: string) => {
    setRefs((rs) => rs?.map((r) => (r.id === id ? { ...r, label: text } : r)) ?? rs);
  };
  const saveLabel = (r: CharacterRef) => {
    api.labelCharacterRef(characterId, r.id, r.label).catch((e) => setError(errorText(e)));
  };
  const remove = (r: CharacterRef) => {
    if (!confirm('Remove this picture?')) return;
    api.deleteCharacterRef(characterId, r.id).then(
      () => setRefs((rs) => rs?.filter((x) => x.id !== r.id) ?? rs),
      (e) => setError(errorText(e)),
    );
  };

  return (
    <div className="field">
      <span>More pictures of them (optional)</span>
      {refs && refs.length > 0 && (
        <ul className="ref-list">
          {refs.map((r, i) => (
            <li key={r.id} className="ref-item">
              <PictureImg id={r.id} alt={`Picture ${i + 1}`} />
              <input
                value={r.label}
                maxLength={200}
                placeholder="What it shows, e.g. her red coat"
                aria-label={`What picture ${i + 1} shows`}
                onChange={(e) => label(r.id, e.target.value)}
                onBlur={() => saveLabel(r)}
              />
              <button type="button" className="icon-btn" aria-label={`Remove picture ${i + 1}`} onClick={() => remove(r)}>
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      {(refs?.length ?? 0) < 8 && (
        <button type="button" className="secondary" disabled={busy || !refs} onClick={() => file.current?.click()}>
          {busy ? 'Uploading…' : '＋ Add a picture'}
        </button>
      )}
      <input
        ref={file}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        hidden
        onChange={(e) => {
          void add(e.target.files);
          e.target.value = '';
        }}
      />
      <p className="hint">
        Outfits, other angles, a full-body shot. With "Keep faces the same" on, they're sent along with the portrait whenever
        {' '}they're in a picture (the picture model takes only a few, so the portrait comes first).
        {adult ? ' Uploaded pictures are never used for adult pictures.' : ''}
      </p>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
