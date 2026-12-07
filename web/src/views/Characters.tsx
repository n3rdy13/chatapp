import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText, fileToBase64, pictureToBase64 } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import { speaker, speechSupported, useSpeechError } from '../speech';
import { VoicePicker } from '../VoicePicker';
import { emptyDraft, type CharacterDraft, type CharacterRef, type ImportedCard, type Lorebook, type LorebookDraft, type StoryCharacter, type Owned } from '../types';
import { AdultBadge, Empty, ErrorBanner, Sheet } from '../ui';
import { AdultToggle, LibraryHeader, MultiPick, OwnerTag, readOnly, Sharing } from './LibraryParts';
import { Avatar, PictureImg, PictureViewer } from '../pictures';
import { CardSearchSheet } from './CardSearch';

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
  portraitId?: string | null;
}

const editingFor = (c: StoryCharacter): Editing => ({ id: c.id, draft: { ...c }, portraitId: c.portrait_id, item: c });

// A card's picture can be big: made smaller first (like any picture you upload).
async function shrinkBase64(b64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const type = bytes[0] === 0xff ? 'image/jpeg' : bytes[0] === 0x52 ? 'image/webp' : bytes[0] === 0x47 ? 'image/gif' : 'image/png';
  return pictureToBase64(new File([bytes], 'card', { type }));
}

// An imported card, ready for the editor.
const fromCard = ({ lorebook, picture, adult, source: _source, ...card }: ImportedCard): Editing => ({
  id: null,
  draft: { ...emptyDraft(), ...card, adult: !!adult },
  cardLorebook: lorebook,
  cardPicture: picture,
});

export function Characters() {
  const { adultUnlocked } = useApp();
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [finding, setFinding] = useState(false);
  const [painting, setPainting] = useState<{ done: number; total: number } | null>(null);

  const load = useCallback(async () => {
    try {
      setCharacters(await api.characters());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);

  const startChat = async (c: StoryCharacter) => {
    try {
      const chat = await api.createChat(c.id);
      go(`/chats/${chat.id}`);
    } catch (e) {
      setError(errorText(e));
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

  // The imported card opens in the editor so you can review it before anything is saved.
  const onImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      const base64 = await fileToBase64(file);
      const card = await api.importCard(base64);
      // A PNG card is also the character's picture.
      const isPng = file.type === 'image/png' || /\.png$/i.test(file.name);
      setEditing(fromCard({ ...card, picture: isPng ? base64 : undefined }));
    } catch (e) {
      setError(errorText(e));
    }
    if (fileInput.current) fileInput.current.value = '';
  };

  return (
    <>
      <LibraryHeader
        section="characters"
        add={[
          { label: 'New character', icon: 'edit', onClick: () => setEditing({ id: null, draft: emptyDraft() }) },
          { label: 'Find characters online', icon: 'search', onClick: () => setFinding(true) },
          { label: 'Import card file (PNG or JSON)', icon: 'upload', onClick: () => fileInput.current?.click() },
        ]}
      />
      <input
        ref={fileInput}
        type="file"
        accept=".png,.json,image/png,application/json"
        hidden
        onChange={(e) => void onImport(e.target.files?.[0])}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {characters && characters.length === 0 && (
          <Empty title="No characters yet">Tap + to make one, find one online, or import a character card.</Empty>
        )}
        {missingCount > 0 && (
          <button type="button" className="pill paint-missing" onClick={() => void paintMissing()} disabled={!!painting}>
            {painting
              ? `🎨 Painting ${painting.done + 1} of ${painting.total}…`
              : missingCount === 1 ? '🎨 Make a portrait for the character without one' : `🎨 Make portraits for ${missingCount} characters without one`}
          </button>
        )}
        <ul className="list">
          {characters?.map((c) => (
            <li key={c.id} className="row">
              <button
                type="button"
                className="row-main as-button with-avatar"
                onClick={() => setEditing(editingFor(c))}
              >
                <Avatar id={c.portrait_id} name={c.name} />
                <div className="grow">
                  <div className="row-title">
                    {c.name} {c.adult && <AdultBadge />} <OwnerTag item={c} />
                  </div>
                  {c.description && <div className="row-sub clamp">{c.description}</div>}
                </div>
              </button>
              <button type="button" className="pill" onClick={() => void startChat(c)}>
                Chat
              </button>
            </li>
          ))}
        </ul>
      </main>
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
}: {
  editing: Editing;
  onClose: () => void;
  onSaved: (savedId?: string) => void;
  // After making your own copy of something shared with you (otherwise the editor closes).
  onCopied?: (copy: StoryCharacter) => void;
}) {
  // Something shared with you: shown, but only the person who made it can change it.
  const locked = readOnly(editing.item);
  const copied = (copy: StoryCharacter) => (onCopied ? onCopied(copy) : onSaved(copy.id));
  const speechError = useSpeechError();
  const [draft, setDraft] = useState<CharacterDraft>(editing.draft);
  const [lorebooks, setLorebooks] = useState<Lorebook[]>([]);
  const [keepCardBook, setKeepCardBook] = useState(true);
  const [useCardPicture, setUseCardPicture] = useState(true);

  useEffect(() => {
    api.lorebooks().then(setLorebooks, () => {});
  }, []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof CharacterDraft>(k: K, v: CharacterDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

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
        voice_id: draft.voice_id || null,
        adult: draft.adult,
        lorebook_ids: lorebookIds,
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

  const area = (k: keyof CharacterDraft, label: string, placeholder: string, rows = 4) => (
    <label className="field">
      <span>{label}</span>
      <textarea rows={rows} placeholder={placeholder} value={String(draft[k] ?? '')} onChange={(e) => set(k, e.target.value as never)} />
    </label>
  );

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
        {area('description', 'Description', 'Background, and how they come across')}
        {area('appearance', 'Appearance', 'What they look like: age, build, hair, eyes, clothes, anything distinctive. Used for pictures.', 3)}
        {area('personality', 'Personality', 'How they think, talk and behave')}
        {area('scenario', 'Setting', 'Where and when the story starts', 3)}
        {area('first_message', 'Opening message', 'The first thing they say or do')}
        {area('example_dialogue', 'Example dialogue (optional)', 'A sample of how they talk', 3)}
        {area(
          'system_prompt',
          'Instructions for the AI (optional)',
          'How the AI should play them, e.g. "Never break character. {{char}} only speaks in rhymes." Added to every chat with them.',
          3,
        )}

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

        <AdultToggle checked={draft.adult} onChange={(v) => set('adult', v)} what="character" />

        {!locked && editing.item && <Sharing<StoryCharacter> kind="characters" item={editing.item} onCopied={copied} />}
        {error && <p className="form-error">{error}</p>}
        {editing.id && !locked && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete character
          </button>
        )}
        </fieldset>
      </div>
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
