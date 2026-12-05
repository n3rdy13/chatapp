import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, errorText } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import { settings, speaker, speechSupported, useSpeakingId, useSpeechError } from '../speech';
import type { Chat, Memory, Message, StoryCharacter } from '../types';
import { AdultBadge, ErrorBanner, Header, Icon, IconButton, Sheet, StoryText } from '../ui';

const STREAMING = 'streaming';
const LOCAL_USER = 'local-user';
const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;

export function ChatScreen({ id }: { id: string }) {
  const { adultUnlocked } = useApp();
  const speakingId = useSpeakingId();
  const speechError = useSpeechError();
  const [chat, setChat] = useState<Chat | null>(null);
  const [character, setCharacter] = useState<StoryCharacter | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [missing, setMissing] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [editingFrom, setEditingFrom] = useState<Message | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoRead, setAutoRead] = useState(settings.autoRead);
  const [showMemory, setShowMemory] = useState(false);

  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const abort = useRef<AbortController | null>(null);
  // Read inside async callbacks, so keep the latest values in refs too.
  const characterRef = useRef(character);
  characterRef.current = character;
  const autoReadRef = useRef(autoRead);
  autoReadRef.current = autoRead;

  // ---- loading ----
  const reload = useCallback(async () => {
    const detail = await api.chatDetail(id);
    setChat(detail.chat);
    setMessages(detail.messages);
    return detail.messages;
  }, [id]);

  const chatRef = useRef(chat);
  chatRef.current = chat;

  useEffect(() => {
    // Locking while an adult chat is open: the effect below leaves the chat, nothing to load.
    if (chatRef.current?.id === id && chatRef.current.adult && !adultUnlocked) return;
    let live = true;
    setMissing(false);
    stickToBottom.current = true;
    (async () => {
      try {
        const detail = await api.chatDetail(id);
        if (!live) return;
        setChat(detail.chat);
        setMessages(detail.messages);
        setCharacter(await api.character(detail.chat.character_id));
      } catch (e) {
        if (!live) return;
        if (e instanceof ApiError && e.status === 404) setMissing(true);
        else setError(errorText(e));
      }
    })();
    return () => {
      live = false;
      abort.current?.abort();
      speaker.stop();
    };
  }, [id, adultUnlocked]);

  // Locking while an adult chat is open clears it from the screen right away.
  useEffect(() => {
    if (chat?.adult && !adultUnlocked) {
      setMessages([]);
      speaker.stop();
      go('/chats');
    }
  }, [chat?.adult, adultUnlocked]);

  // ---- scrolling: follow new text unless you've scrolled up to read ----
  const onScroll = () => {
    const el = scroller.current;
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // Grow the text box with its content, up to a limit.
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [input]);

  // ---- sending ----
  const appendToStreaming = (piece: string) =>
    setMessages((ms) => ms.map((m) => (m.id === STREAMING ? { ...m, content: m.content + piece } : m)));

  const readLastReplyIfWanted = (ms: Message[]) => {
    const last = ms[ms.length - 1];
    if (autoReadRef.current && last?.role === 'assistant') {
      speaker.speak(last.content, last.id, characterRef.current?.voice_id);
    }
  };

  const runStream = async (path: string, body: object) => {
    setSending(true);
    stickToBottom.current = true;
    abort.current = new AbortController();
    try {
      await api.stream(path, body, appendToStreaming, abort.current.signal);
      readLastReplyIfWanted(await reload());
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setError(errorText(e));
      await reload().catch(() => {});
    } finally {
      setSending(false);
    }
  };

  const send = async () => {
    const text = input.trim();
    if (!text || sending) return;
    const editing = editingFrom;
    setInput('');
    setEditingFrom(null);
    speaker.stop();

    // Show your message and an empty reply right away; the reply fills in as it streams.
    setMessages((ms) => {
      const idx = editing ? ms.findIndex((m) => m.id === editing.id) : -1;
      const kept = idx >= 0 ? ms.slice(0, idx) : ms;
      return [
        ...kept,
        { id: LOCAL_USER, parent_id: null, role: 'user', content: text },
        { id: STREAMING, parent_id: null, role: 'assistant', content: '' },
      ];
    });
    // Editing an earlier message continues from the message before it (that makes a new branch).
    const body = editing ? { content: text, parentId: editing.parent_id } : { content: text };
    await runStream(`/chats/${id}/messages`, body);
  };

  const regenerate = async (message: Message) => {
    if (sending || message.role !== 'assistant') return;
    speaker.stop();
    setMessages((ms) => {
      const idx = ms.findIndex((m) => m.id === message.id);
      return [...ms.slice(0, idx), { id: STREAMING, parent_id: null, role: 'assistant', content: '' }];
    });
    await runStream(`/chats/${id}/regenerate`, { messageId: message.id });
  };

  const beginEdit = (message: Message) => {
    setEditingFrom(message);
    setInput(message.content);
    setTimeout(() => textarea.current?.focus(), 0);
  };

  // step is -1 for the previous alternative, +1 for the next.
  const switchBranch = async (message: Message, step: number) => {
    try {
      const sibs = await api.siblings(message.id);
      const target = sibs[sibs.findIndex((s) => s.id === message.id) + step];
      if (!target) return;
      speaker.stop();
      stickToBottom.current = false;
      await api.setBranch(id, target.id);
      await reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  // ---- reading aloud ----
  const toggleSpeak = (m: Message) => {
    if (speakingId === m.id) speaker.stop();
    else speaker.speak(m.content, m.id, m.role === 'assistant' ? character?.voice_id : null);
  };

  const toggleAutoRead = () => {
    const next = !autoRead;
    setAutoRead(next);
    settings.autoRead = next;
    if (next) speaker.prime();
    else speaker.stop();
  };

  if (missing) {
    return (
      <>
        <Header title="Chat" left={<IconButton icon="back" label="Back" onClick={() => go('/chats')} />} />
        <main className="page">
          <div className="empty">
            <h2>Chat not found</h2>
            <p>It may have been removed, or it's hidden while the adult profile is locked.</p>
          </div>
        </main>
      </>
    );
  }

  return (
    <div className="chat-screen">
      <Header
        title={
          <span className="chat-title">
            {chat?.title ?? ''} {chat?.adult && <AdultBadge />}
          </span>
        }
        left={<IconButton icon="back" label="Back to chats" onClick={() => go('/chats')} />}
        right={
          <>
            <IconButton icon="brain" label="Memory" onClick={() => setShowMemory(true)} />
            {speechSupported && (
              <IconButton
                icon={autoRead ? 'speaker' : 'mute'}
                label={autoRead ? 'Turn off auto-read' : 'Turn on auto-read'}
                active={autoRead}
                onClick={toggleAutoRead}
              />
            )}
          </>
        }
      />
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <ErrorBanner error={speechError} onClose={speaker.clearError} />

      <div className="messages" ref={scroller} onScroll={onScroll}>
        <div className="messages-inner">
          {messages.map((m) => (
            <MessageBubble
              key={m.id}
              message={m}
              speaking={speakingId === m.id}
              busy={sending}
              onSpeak={() => toggleSpeak(m)}
              onRegenerate={() => void regenerate(m)}
              onEdit={() => beginEdit(m)}
              onBranch={(step) => void switchBranch(m, step)}
            />
          ))}
        </div>
      </div>

      <SelectionBar voiceId={character?.voice_id ?? null} />

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {editingFrom && (
          <div className="composer-note">
            <span>Editing an earlier message. The original stays as another version.</span>
            <button
              type="button"
              className="text-btn small"
              onClick={() => {
                setEditingFrom(null);
                setInput('');
              }}
            >
              Cancel
            </button>
          </div>
        )}
        <div className="composer-row">
          <textarea
            ref={textarea}
            rows={1}
            placeholder="Say something…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // On a keyboard, Enter sends and Shift+Enter adds a line. On a phone, use the button.
              if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button type="submit" className="send" disabled={!input.trim() || sending} aria-label="Send" title="Send">
            <Icon name="send" />
          </button>
        </div>
      </form>

      {showMemory && <MemorySheet chatId={id} onClose={() => setShowMemory(false)} />}
    </div>
  );
}

function MessageBubble({
  message,
  speaking,
  busy,
  onSpeak,
  onRegenerate,
  onEdit,
  onBranch,
}: {
  message: Message;
  speaking: boolean;
  busy: boolean;
  onSpeak: () => void;
  onRegenerate: () => void;
  onEdit: () => void;
  onBranch: (step: number) => void;
}) {
  const isUser = message.role === 'user';
  const local = message.id === STREAMING || message.id === LOCAL_USER;
  const count = message.branch_count ?? 1;
  const index = message.branch_index ?? 0;
  return (
    <div className={`msg ${isUser ? 'user' : 'assistant'}`}>
      <div className="bubble" data-selectable="true">
        {message.content ? <StoryText text={message.content} /> : <span className="typing" aria-label="Writing">•••</span>}
      </div>
      {!local && message.used_backup && (
        <div className="msg-note">Answered by a backup model{message.model ? ` · ${message.model.split('/').pop()}` : ''}</div>
      )}
      {!local && (
        <div className="msg-actions">
          {speechSupported && (
            <IconButton
              icon={speaking ? 'stop' : 'speaker'}
              label={speaking ? 'Stop reading' : 'Read aloud'}
              onClick={onSpeak}
              size={18}
            />
          )}
          {count > 1 && (
            <span className="branches">
              <IconButton icon="left" label="Previous version" onClick={() => onBranch(-1)} disabled={busy || index === 0} size={18} />
              <span className="branch-count">
                {index + 1}/{count}
              </span>
              <IconButton
                icon="right"
                label="Next version"
                onClick={() => onBranch(1)}
                disabled={busy || index === count - 1}
                size={18}
              />
            </span>
          )}
          {isUser ? (
            <IconButton icon="edit" label="Edit and resend" onClick={onEdit} disabled={busy} size={18} />
          ) : (
            message.parent_id && <IconButton icon="retry" label="Try again" onClick={onRegenerate} disabled={busy} size={18} />
          )}
        </div>
      )}
    </div>
  );
}

// Select any words in a message, then Speak or Copy them.
function SelectionBar({ voiceId }: { voiceId: string | null }) {
  const [text, setText] = useState('');
  useEffect(() => {
    const onChange = () => {
      const sel = document.getSelection();
      const node = sel?.anchorNode;
      const el = node && (node.nodeType === 1 ? (node as Element) : node.parentElement);
      const inMessage = !!el?.closest('[data-selectable]');
      setText(inMessage ? (sel?.toString().trim() ?? '') : '');
    };
    document.addEventListener('selectionchange', onChange);
    return () => document.removeEventListener('selectionchange', onChange);
  }, []);
  if (!text) return null;
  return (
    <div className="selection-bar">
      {speechSupported && (
        <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => speaker.speak(text, 'selection', voiceId)}>
          <Icon name="speaker" size={18} /> Speak
        </button>
      )}
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void navigator.clipboard?.writeText(text)}
      >
        <Icon name="copy" size={18} /> Copy
      </button>
    </div>
  );
}

// Facts the story should remember. Pinned ones go first in the prompt.
function MemorySheet({ chatId, onClose }: { chatId: string; onClose: () => void }) {
  const [items, setItems] = useState<Memory[] | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.memories(chatId));
    } catch (e) {
      setError(errorText(e));
    }
  }, [chatId]);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Sheet title="Memory" onClose={onClose}>
      <p className="hint">Facts the story should always remember. Pinned facts come first.</p>
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <form
        className="memory-add"
        onSubmit={(e) => {
          e.preventDefault();
          const fact = draft.trim();
          if (!fact) return;
          setDraft('');
          void act(() => api.addMemory(chatId, fact));
        }}
      >
        <input placeholder="e.g. Mira owes the player a favour" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="secondary" disabled={!draft.trim()}>
          Add
        </button>
      </form>
      {items && items.length === 0 && <p className="hint center">Nothing saved yet.</p>}
      <ul className="memory-list">
        {items?.map((m) => (
          <MemoryRow
            key={m.id}
            memory={m}
            onSave={(fact, pinned) => act(() => api.updateMemory(m.id, fact, pinned))}
            onDelete={() => act(() => api.deleteMemory(m.id))}
          />
        ))}
      </ul>
    </Sheet>
  );
}

function MemoryRow({
  memory,
  onSave,
  onDelete,
}: {
  memory: Memory;
  onSave: (fact: string, pinned: boolean) => Promise<unknown>;
  onDelete: () => void;
}) {
  const [fact, setFact] = useState(memory.fact);
  useEffect(() => setFact(memory.fact), [memory.fact]);
  return (
    <li className="memory-row">
      <IconButton
        icon="pin"
        label={memory.pinned ? 'Unpin' : 'Pin'}
        active={memory.pinned}
        onClick={() => void onSave(memory.fact, !memory.pinned)}
        size={18}
      />
      <input
        value={fact}
        onChange={(e) => setFact(e.target.value)}
        onBlur={() => fact.trim() && fact !== memory.fact && void onSave(fact.trim(), memory.pinned)}
        aria-label="Memory fact"
      />
      <IconButton icon="trash" label="Delete" onClick={onDelete} size={18} />
    </li>
  );
}
