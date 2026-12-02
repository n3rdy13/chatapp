import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText, fileToBase64 } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import { speaker, speechSupported, useVoices } from '../speech';
import { emptyDraft, type CharacterDraft, type StoryCharacter } from '../types';
import { AdultBadge, AdultLockButton, Empty, ErrorBanner, Header, Icon, IconButton, Sheet } from '../ui';

// What the editor is open for: a new character, an imported card, or an existing one.
interface Editing {
  id: string | null;
  draft: CharacterDraft;
}

export function Characters() {
  const { adultUnlocked } = useApp();
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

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

  // The imported card opens in the editor so you can review it before anything is saved.
  const onImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      const card = await api.importCard(await fileToBase64(file));
      setEditing({ id: null, draft: { ...emptyDraft(), ...card } });
    } catch (e) {
      setError(errorText(e));
    }
    if (fileInput.current) fileInput.current.value = '';
  };

  return (
    <>
      <Header
        title="Characters"
        left={<AdultLockButton />}
        right={
          <div className="menu-wrap">
            <IconButton icon="plus" label="Add character" onClick={() => setMenu((m) => !m)} />
            {menu && (
              <div className="menu" onMouseLeave={() => setMenu(false)}>
                <button
                  type="button"
                  onClick={() => {
                    setMenu(false);
                    setEditing({ id: null, draft: emptyDraft() });
                  }}
                >
                  <Icon name="edit" size={18} /> New character
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenu(false);
                    fileInput.current?.click();
                  }}
                >
                  <Icon name="upload" size={18} /> Import card (PNG or JSON)
                </button>
              </div>
            )}
          </div>
        }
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
          <Empty title="No characters yet">Tap + to make one, or import a character card.</Empty>
        )}
        <ul className="list">
          {characters?.map((c) => (
            <li key={c.id} className="row">
              <button
                type="button"
                className="row-main as-button"
                onClick={() => setEditing({ id: c.id, draft: { ...c } })}
              >
                <div className="row-title">
                  {c.name} {c.adult && <AdultBadge />}
                </div>
                {c.description && <div className="row-sub clamp">{c.description}</div>}
              </button>
              <button type="button" className="pill" onClick={() => void startChat(c)}>
                Chat
              </button>
            </li>
          ))}
        </ul>
      </main>
      {editing && (
        <CharacterEditor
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

function CharacterEditor({ editing, onClose, onSaved }: { editing: Editing; onClose: () => void; onSaved: () => void }) {
  const { adultUnlocked } = useApp();
  const voices = useVoices();
  const [draft, setDraft] = useState<CharacterDraft>(editing.draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof CharacterDraft>(k: K, v: CharacterDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const body: CharacterDraft = {
        name: draft.name.trim(),
        description: draft.description,
        personality: draft.personality,
        scenario: draft.scenario,
        first_message: draft.first_message,
        example_dialogue: draft.example_dialogue,
        voice_id: draft.voice_id || null,
        adult: draft.adult,
      };
      if (editing.id) await api.updateCharacter(editing.id, body);
      else await api.createCharacter(body);
      onSaved();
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
      title={editing.id ? 'Edit character' : 'New character'}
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
          <input value={draft.name} onChange={(e) => set('name', e.target.value)} />
        </label>
        {area('description', 'Description', 'Looks, background, how they come across')}
        {area('personality', 'Personality', 'How they think, talk and behave')}
        {area('scenario', 'Setting', 'Where and when the story starts', 3)}
        {area('first_message', 'Opening message', 'The first thing they say or do')}
        {area('example_dialogue', 'Example dialogue (optional)', 'A sample of how they talk', 3)}

        {speechSupported && (
          <div className="field">
            <span>Voice</span>
            <div className="inline">
              <select value={draft.voice_id ?? ''} onChange={(e) => set('voice_id', e.target.value || null)}>
                <option value="">Narrator voice</option>
                {voices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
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

        <label className={`toggle${adultUnlocked ? '' : ' disabled'}`}>
          <input
            type="checkbox"
            checked={draft.adult}
            disabled={!adultUnlocked}
            onChange={(e) => set('adult', e.target.checked)}
          />
          <span>Adult (18+) character</span>
        </label>
        <p className="hint">
          {adultUnlocked
            ? 'Adult characters and their chats stay hidden whenever the adult profile is locked.'
            : 'Unlock the adult profile (lock icon at the top) to make an adult character.'}
        </p>

        {error && <p className="form-error">{error}</p>}
        {editing.id && (
          <button type="button" className="danger" onClick={() => void remove()}>
            Delete character
          </button>
        )}
      </div>
    </Sheet>
  );
}
