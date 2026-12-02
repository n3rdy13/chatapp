import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import type { Chat, StoryCharacter } from '../types';
import { AdultBadge, AdultLockButton, Empty, ErrorBanner, Header, IconButton, Sheet } from '../ui';

function timeAgo(iso?: string) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function Chats() {
  const { adultUnlocked } = useApp();
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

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

  return (
    <>
      <Header
        title="Chats"
        left={<AdultLockButton />}
        right={<IconButton icon="plus" label="New chat" onClick={() => setPicking(true)} />}
      />
      <main className="page">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {chats && chats.length === 0 && (
          <Empty title="No chats yet">Tap + to pick a character and start one.</Empty>
        )}
        <ul className="list">
          {chats?.map((chat) => (
            <li key={chat.id}>
              <a className="row" href={`#/chats/${chat.id}`}>
                <div className="row-main">
                  <div className="row-title">
                    {chat.title} {chat.adult && <AdultBadge />}
                  </div>
                  {chat.character_name && <div className="row-sub">{chat.character_name}</div>}
                </div>
                <div className="row-meta">{timeAgo(chat.updated_at)}</div>
              </a>
            </li>
          ))}
        </ul>
      </main>
      {picking && <CharacterPicker onClose={() => setPicking(false)} />}
    </>
  );
}

function CharacterPicker({ onClose }: { onClose: () => void }) {
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.characters().then(setCharacters, (e) => setError(errorText(e)));
  }, []);

  const start = async (c: StoryCharacter) => {
    setBusy(true);
    try {
      const chat = await api.createChat(c.id);
      go(`/chats/${chat.id}`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Sheet title="Chat with…" onClose={onClose}>
      <ErrorBanner error={error} onClose={() => setError(null)} />
      {characters && characters.length === 0 && (
        <Empty title="No characters yet">
          Make one first on the <a href="#/characters">Characters</a> tab.
        </Empty>
      )}
      <ul className="list">
        {characters?.map((c) => (
          <li key={c.id}>
            <button type="button" className="row" onClick={() => void start(c)} disabled={busy}>
              <div className="row-main">
                <div className="row-title">
                  {c.name} {c.adult && <AdultBadge />}
                </div>
                {c.description && <div className="row-sub clamp">{c.description}</div>}
              </div>
            </button>
          </li>
        ))}
      </ul>
    </Sheet>
  );
}
