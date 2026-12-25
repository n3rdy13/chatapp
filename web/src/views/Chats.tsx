import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnread } from './ChatControls';
import { api, errorText, fileToBase64 } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import type { Chat, Scenario, StoryCharacter } from '../types';
import { AdultBadge, Empty, ErrorBanner, Header, IconButton, Sheet } from '../ui';
import { Avatar } from '../pictures';
import { NewStorySheet } from './StoryScreen';

export function timeAgo(iso?: string) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function Chats() {
  const { adultUnlocked, me } = useApp();
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [newStory, setNewStory] = useState(false);
  const [editing, setEditing] = useState(false);

  // Your own chats can be deleted; a together chat someone else started can be left.
  const remove = async (chat: Chat) => {
    const mine = !chat.created_by || chat.created_by === me?.id;
    const question = mine
      ? `Delete "${chat.title}"? Its messages, memories, pictures and videos are deleted too${chat.together ? `, for ${partnerOf(chat)} as well` : ''}. This can't be undone.`
      : `Leave "${chat.title}"? It stays with ${chat.owner_name}, and you won't see it any more.`;
    if (!confirm(question)) return;
    try {
      if (mine) await api.deleteChat(chat.id);
      else await api.setTogether(chat.id, false);
      setChats((cs) => cs?.filter((c) => c.id !== chat.id) ?? null);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const partnerOf = (chat: Chat) => (chat.created_by === me?.id ? 'the other player' : chat.owner_name);

  const load = useCallback(async () => {
    try {
      setChats(await api.chats());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, adultUnlocked]);
  // While a reply is being written somewhere, check back now and then.
  const writingSomewhere = !!chats?.some((c) => c.replying);
  useEffect(() => {
    if (!writingSomewhere) return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [writingSomewhere, load]);

  return (
    <>
      <Header
        title="Chats"
        left={
          chats && chats.length > 0 ? (
            <button type="button" className="text-btn" onClick={() => setEditing((v) => !v)}>
              {editing ? 'Done' : 'Edit'}
            </button>
          ) : undefined
        }
        right={<IconButton icon="plus" label="New chat" onClick={() => setPicking(true)} />}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {chats && chats.length === 0 && (
          <Empty title="No chats yet">Tap + to pick a character or scenario and start one, or to write a story with the AI.</Empty>
        )}
        <ul className="list">
          {chats?.map((chat) => (
            <li key={chat.id} className={editing ? 'row-with-action' : undefined}>
              <a className="row" href={chat.mode === 'story' ? `#/stories/${chat.id}` : `#/chats/${chat.id}`}>
                <Avatar id={chat.portrait_id} name={chat.character_name ?? chat.scenario_name ?? chat.title} size={44} />
                <div className="row-main">
                  <div className="row-title">
                    {chat.title} {chat.adult && <AdultBadge />} {chat.together && <span className="badge-together">Together</span>}
                  </div>
                  {(chat.character_name || chat.scenario_name || chat.together || chat.mode === 'story' || chat.mode === 'group') && (
                    <div className="row-sub">
                      {[
                        chat.mode === 'story' ? '📖 Story' : chat.mode === 'group' ? '👥 Group' : null,
                        chat.character_name ?? (chat.scenario_name ? `Scenario · ${chat.scenario_name}` : null),
                        chat.together && chat.created_by !== me?.id ? `shared by ${chat.owner_name}` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  )}
                </div>
                {!editing && (
                  <div className="row-meta chat-meta">
                    {timeAgo(chat.updated_at)}
                    {chat.replying ? (
                      <span className="tab-writing" aria-label="Writing a reply">•••</span>
                    ) : (
                      isUnread(chat) && <span className="tab-dot" aria-label="New reply" />
                    )}
                  </div>
                )}
              </a>
              {editing && (
                <button
                  type="button"
                  className="row-action danger-text"
                  onClick={() => void remove(chat)}
                  aria-label={`${!chat.created_by || chat.created_by === me?.id ? 'Delete' : 'Leave'} ${chat.title}`}
                >
                  {!chat.created_by || chat.created_by === me?.id ? 'Delete' : 'Leave'}
                </button>
              )}
            </li>
          ))}
        </ul>
      </main>
      {picking && (
        <CharacterPicker
          onClose={() => setPicking(false)}
          onStory={() => {
            setPicking(false);
            setNewStory(true);
          }}
        />
      )}
      {newStory && <NewStorySheet onClose={() => setNewStory(false)} />}
    </>
  );
}

function CharacterPicker({ onClose, onStory }: { onClose: () => void; onStory: () => void }) {
  const [tab, setTab] = useState<'characters' | 'scenarios' | 'group'>('characters');
  const [groupPick, setGroupPick] = useState<string[]>([]);
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { me } = useApp();
  const [partner, setPartner] = useState<string | null>(null);
  const [together, setTogether] = useState(false);

  useEffect(() => {
    api.characters().then(setCharacters, (e) => setError(errorText(e)));
    api.scenarios().then(setScenarios, (e) => setError(errorText(e)));
    api.users().then((us) => setPartner(us.find((u) => u.id !== me?.id)?.name ?? null), () => {});
  }, [me?.id]);

  // Bringing in a chat file (SillyTavern JSONL, or Markdown/text) for a character.
  const [importMode, setImportMode] = useState(false);
  const importFor = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const onChatFile = async (file: File | undefined) => {
    const characterId = importFor.current;
    if (fileInput.current) fileInput.current.value = '';
    if (!file || !characterId) return;
    await start(async () => api.importChat(await fileToBase64(file), file.name, characterId));
  };

  const start = async (make: () => Promise<Chat>) => {
    setBusy(true);
    try {
      const chat = await make();
      go(`/chats/${chat.id}`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Sheet title="New chat" onClose={onClose}>
      <button type="button" className="story-cta" onClick={onStory}>
        <span className="story-cta-icon" aria-hidden="true">📖</span>
        <span>
          <strong>Write a story instead</strong>
          <small>The AI writes a book with you, chapter by chapter</small>
        </span>
      </button>
      <div className="segments in-sheet" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'characters'} className={tab === 'characters' ? 'current' : ''} onClick={() => setTab('characters')}>
          Characters
        </button>
        <button type="button" role="tab" aria-selected={tab === 'scenarios'} className={tab === 'scenarios' ? 'current' : ''} onClick={() => setTab('scenarios')}>
          Scenarios
        </button>
        <button type="button" role="tab" aria-selected={tab === 'group'} className={tab === 'group' ? 'current' : ''} onClick={() => setTab('group')}>
          Group
        </button>
      </div>
      {tab === 'group' && (
        <div className="form">
          <p className="hint">Pick two or more characters. Each answers as themselves, in turn or when you name them, and they can talk to each other.</p>
          <button
            type="button"
            className="secondary"
            disabled={groupPick.length < 2 || busy}
            onClick={() => void start(() => api.createGroup(groupPick, together))}
          >
            {groupPick.length < 2 ? 'Pick at least two' : `Start a group chat with ${groupPick.length}`}
          </button>
          <ul className="checklist">
            {characters?.map((c) => (
              <li key={c.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={groupPick.includes(c.id)}
                    onChange={(e) => setGroupPick((p) => (e.target.checked ? [...p, c.id] : p.filter((x) => x !== c.id)).slice(0, 12))}
                  />
                  <span className="grow">
                    {c.name} {c.adult && <AdultBadge />}
                  </span>
                  {groupPick.includes(c.id) && <span className="order">{groupPick.indexOf(c.id) + 1}</span>}
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ErrorBanner error={error} onClose={() => setError(null)} />
      {partner ? (
        <label className="toggle together-toggle">
          <input type="checkbox" checked={together} onChange={(e) => setTogether(e.target.checked)} />
          <span>
            Play together with {partner}
            <span className="small muted"> · you both see this chat and write in it</span>
          </span>
        </label>
      ) : (
        <p className="hint">
          To play together, the other person needs their own account: on the sign-in screen, tap "First time? Create an
          account" and use the setup key.
        </p>
      )}
      <input ref={fileInput} type="file" accept=".jsonl,.md,.txt,application/json,text/plain,text/markdown" hidden onChange={(e) => void onChatFile(e.target.files?.[0])} />
      {tab === 'characters' && characters && characters.length > 0 && (
        <label className="toggle">
          <input type="checkbox" checked={importMode} onChange={(e) => setImportMode(e.target.checked)} />
          <span>Bring in a chat file (SillyTavern JSONL, Markdown or text): tap the character it's with</span>
        </label>
      )}
      {tab === 'characters' && characters && characters.length === 0 && (
        <Empty title="No characters yet">
          Make one first in the <a href="#/library/characters">Library</a>.
        </Empty>
      )}
      {tab === 'scenarios' && scenarios && scenarios.length === 0 && (
        <Empty title="No scenarios yet">
          Make one in the <a href="#/library/scenarios">Library</a>.
        </Empty>
      )}
      <ul className="list">
        {tab === 'characters' &&
          characters?.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className="row"
                onClick={() => {
                  if (importMode) {
                    importFor.current = c.id;
                    fileInput.current?.click();
                  } else void start(() => api.createChat(c.id, together));
                }}
                disabled={busy}
              >
                <div className="row-main">
                  <div className="row-title">
                    {c.name} {c.adult && <AdultBadge />}
                  </div>
                  {c.description && <div className="row-sub clamp">{c.description}</div>}
                </div>
              </button>
            </li>
          ))}
        {tab === 'scenarios' &&
          scenarios?.map((s) => (
            <li key={s.id}>
              <button type="button" className="row" onClick={() => void start(() => api.startScenario(s.id, together))} disabled={busy}>
                <div className="row-main">
                  <div className="row-title">
                    {s.name} {s.adult && <AdultBadge />}
                  </div>
                  <div className="row-sub clamp">{s.characters.map((c) => c.name).join(', ') || s.premise}</div>
                </div>
              </button>
            </li>
          ))}
      </ul>
    </Sheet>
  );
}
