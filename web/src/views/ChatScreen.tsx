import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, errorText } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import { settings, speaker, speechSupported, useSpeakingId, useSpeechError } from '../speech';
import type { Chat, ChatDetail, Memory, Message, Picture, PictureShape } from '../types';
import { PictureImg, PictureViewer } from '../pictures';
import { AdultBadge, ErrorBanner, Header, Icon, IconButton, Sheet, StoryText } from '../ui';

const STREAMING = 'streaming';
const LOCAL_USER = 'local-user';
const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;

export function ChatScreen({ id }: { id: string }) {
  const { adultUnlocked } = useApp();
  const speakingId = useSpeakingId();
  const speechError = useSpeechError();
  const [chat, setChat] = useState<Chat | null>(null);
  const [cast, setCast] = useState<ChatDetail['cast']>([]);
  const [rulebook, setRulebook] = useState<ChatDetail['rulebook']>(null);
  const [showDice, setShowDice] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [missing, setMissing] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [editingFrom, setEditingFrom] = useState<Message | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoRead, setAutoRead] = useState(settings.autoRead);
  const [showMemory, setShowMemory] = useState(false);
  const [pictures, setPictures] = useState<Picture[]>([]);
  // How many pictures are being made for each message.
  const [painting, setPainting] = useState<Record<string, number>>({});
  const [pictureFor, setPictureFor] = useState<Message | null>(null);
  const [viewing, setViewing] = useState<Picture | null>(null);

  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const abort = useRef<AbortController | null>(null);
  // Replies are read in the character's voice when there's one character; otherwise the narrator's.
  const voiceId = cast.length === 1 ? cast[0].voice_id : null;
  // Read inside async callbacks, so keep the latest values in refs too.
  const voiceRef = useRef(voiceId);
  voiceRef.current = voiceId;
  // Where the cursor was in the text box, so the format buttons work even after it loses focus.
  const lastSelection = useRef({ start: 0, end: 0 });
  // Where to put the cursor once the text box shows new text from a button.
  const pendingCursor = useRef<number | null>(null);
  const autoReadRef = useRef(autoRead);
  autoReadRef.current = autoRead;

  // ---- loading ----
  const reload = useCallback(async () => {
    const detail = await api.chatDetail(id);
    setChat(detail.chat);
    setMessages(detail.messages);
    setCast(detail.cast);
    setRulebook(detail.rulebook);
    setPictures(detail.pictures ?? []);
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
        setCast(detail.cast);
        setRulebook(detail.rulebook);
        setPictures(detail.pictures ?? []);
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
    if (pendingCursor.current !== null) {
      el.focus();
      el.setSelectionRange(pendingCursor.current, pendingCursor.current);
      pendingCursor.current = null;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [input]);

  // ---- sending ----
  const appendToStreaming = (piece: string) =>
    setMessages((ms) => ms.map((m) => (m.id === STREAMING ? { ...m, content: m.content + piece } : m)));

  const readLastReplyIfWanted = (ms: Message[]) => {
    const last = ms[ms.length - 1];
    if (autoReadRef.current && last?.role === 'assistant') {
      speaker.speak(last.content, last.id, voiceRef.current);
    }
  };

  const runStream = async (path: string, body: object) => {
    setSending(true);
    stickToBottom.current = true;
    abort.current = new AbortController();
    try {
      await api.stream(path, body, appendToStreaming, abort.current.signal);
      const ms = await reload();
      readLastReplyIfWanted(ms);
      // Auto-pictures: one for every new reply.
      const last = ms[ms.length - 1];
      if (chatRef.current?.auto_picture && last?.role === 'assistant') void paint(last.id);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setError(errorText(e));
      await reload().catch(() => {});
    } finally {
      setSending(false);
    }
  };

  // ---- pictures ----
  const paint = async (messageId: string, prompt?: string, shape?: PictureShape) => {
    setPainting((p) => ({ ...p, [messageId]: (p[messageId] ?? 0) + 1 }));
    try {
      const pic = await api.makePicture(id, { messageId, prompt, shape });
      setPictures((ps) => [...ps, pic]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPainting((p) => ({ ...p, [messageId]: Math.max(0, (p[messageId] ?? 1) - 1) }));
    }
  };

  const deletePicture = async (pic: Picture) => {
    if (!confirm('Delete this picture?')) return;
    try {
      await api.deletePicture(pic.id);
      setPictures((ps) => ps.filter((p) => p.id !== pic.id));
      setViewing(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const toggleAutoPicture = async (on: boolean) => {
    try {
      setChat(await api.setAutoPicture(id, on));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const send = async (override?: string) => {
    const text = (override ?? input).trim();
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
    else speaker.speak(m.content, m.id, m.role === 'assistant' ? voiceId : null);
  };

  const toggleAutoRead = () => {
    const next = !autoRead;
    setAutoRead(next);
    settings.autoRead = next;
    if (next) speaker.prime();
    else speaker.stop();
  };

  // ---- format buttons ----
  const rememberSelection = () => {
    const el = textarea.current;
    if (el) lastSelection.current = { start: el.selectionStart, end: el.selectionEnd };
  };

  // Wraps the selected words (or puts an empty pair at the cursor) in e.g. *…*.
  const wrap = (open: string, close: string) => {
    const el = textarea.current;
    const value = input;
    let { start, end } = lastSelection.current;
    if (start > value.length || end > value.length) start = end = value.length;
    const selected = value.slice(start, end);
    const before = value.slice(0, start);
    const space = before && !/\s$/.test(before) ? ' ' : '';
    const next = before + space + open + selected + close + value.slice(end);
    const cursor = start + space.length + open.length + selected.length + (selected ? close.length : 0);
    lastSelection.current = { start: cursor, end: cursor };
    pendingCursor.current = cursor;
    setInput(next);
    if (next === input) el?.focus();
  };

  // Puts "/roll 1d20 " at the start of your message (replacing any earlier roll).
  const pickDice = (expr: string, sendNow = false) => {
    const rest = input.replace(/^\/r(?:oll)?\s+\S+\s*/i, '');
    const next = `/roll ${expr} ${rest}`;
    setShowDice(false);
    if (sendNow) {
      void send(next);
      return;
    }
    lastSelection.current = { start: next.length, end: next.length };
    pendingCursor.current = next.length;
    setInput(next);
  };

  // Dice the AI just asked for ("Roll 1d20 for Stealth"), offered as one-tap buttons.
  const last = messages[messages.length - 1];
  const asked =
    rulebook?.player_dice && last?.role === 'assistant' && last.id !== STREAMING ? diceIn(last.content) : [];
  const pendingRoll = /^\/r(?:oll)?\s+(\S+)/i.exec(input)?.[1];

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
            <IconButton
              icon="image"
              label="Make a picture"
              active={!!chat?.auto_picture}
              onClick={() => {
                const target = [...messages].reverse().find((m) => m.role === 'assistant' && m.id !== STREAMING);
                if (target) setPictureFor(target);
              }}
            />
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
              pictures={pictures.filter((p) => p.message_id === m.id)}
              painting={painting[m.id] ?? 0}
              onPicture={() => setPictureFor(m)}
              onOpenPicture={setViewing}
            />
          ))}
        </div>
      </div>

      <SelectionBar voiceId={voiceId} />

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
        {asked.length > 0 && !pendingRoll && (
          <div className="roll-asks">
            {asked.map((d) => (
              <button key={d} type="button" className="pill" onMouseDown={(e) => e.preventDefault()} onClick={() => pickDice(d)}>
                🎲 Roll {d}
              </button>
            ))}
          </div>
        )}
        {pendingRoll && (
          <div className="composer-note">
            <span>🎲 The server will roll {pendingRoll} when you send.</span>
          </div>
        )}
        <div className="format-bar" role="toolbar" aria-label="Formatting">
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => wrap('*', '*')} title="Action: wraps in *asterisks*">
            <em>*Action*</em>
          </button>
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => wrap('"', '"')} title="Speech: wraps in quotes">
            "Speech"
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => wrap('((', '))')}
            title="Out of character: a note to the AI, not part of the story"
          >
            ((OOC))
          </button>
          <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setShowDice(true)} title="Roll dice">
            🎲 Dice
          </button>
        </div>
        <div className="composer-row">
          <textarea
            ref={textarea}
            onSelect={rememberSelection}
            onKeyUp={rememberSelection}
            onClick={rememberSelection}
            rows={1}
            placeholder="Say something…"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              lastSelection.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
            }}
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
      {pictureFor && (
        <PictureSheet
          chatId={id}
          message={pictureFor}
          autoOn={!!chat?.auto_picture}
          onAuto={(on) => void toggleAutoPicture(on)}
          onCreate={(prompt, shape) => {
            const target = pictureFor;
            setPictureFor(null);
            void paint(target.id, prompt, shape);
          }}
          onClose={() => setPictureFor(null)}
        />
      )}
      {viewing && (
        <PictureViewer id={viewing.id} prompt={viewing.prompt} onClose={() => setViewing(null)} onDelete={() => void deletePicture(viewing)} />
      )}
      {showDice && <DiceSheet onClose={() => setShowDice(false)} onUse={pickDice} hasText={!!input.trim()} />}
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
  pictures,
  painting,
  onPicture,
  onOpenPicture,
}: {
  message: Message;
  speaking: boolean;
  busy: boolean;
  onSpeak: () => void;
  onRegenerate: () => void;
  onEdit: () => void;
  onBranch: (step: number) => void;
  pictures: Picture[];
  painting: number;
  onPicture: () => void;
  onOpenPicture: (p: Picture) => void;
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
      {(pictures.length > 0 || painting > 0) && (
        <div className="msg-pictures">
          {pictures.map((p) => (
            <PictureImg key={p.id} id={p.id} alt="Story picture" className="msg-picture" onClick={() => onOpenPicture(p)} />
          ))}
          {Array.from({ length: painting }, (_, i) => (
            <div key={`p${i}`} className="painting" role="status">
              🎨 Painting… <span>this can take up to a minute</span>
            </div>
          ))}
        </div>
      )}
      {!local && <MessageExtras message={message} />}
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
          {!isUser && <IconButton icon="image" label="Picture this" onClick={onPicture} size={18} />}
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

// Finds dice like "1d20" or "2d6+1" in a message (at most 3, no repeats).
export function diceIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/\b(\d{0,2}d(?:4|6|8|10|12|20|100))(\s*[+-]\s*\d{1,2})?\b/gi)) {
    const expr = (m[1] + (m[2] ?? '')).replace(/\s+/g, '').toLowerCase();
    found.add(expr.startsWith('d') ? `1${expr}` : expr);
    if (found.size === 3) break;
  }
  return [...found];
}

// Under a reply: the dice the server rolled for the AI, and which lore notes it was given.
function MessageExtras({ message }: { message: Message }) {
  const [showLore, setShowLore] = useState(false);
  const ai = message.rolls?.ai;
  const lore = message.lore_used ?? [];
  if (!ai && !lore.length) return null;
  return (
    <div className="msg-extras">
      {ai && (
        <div className="msg-note">
          🎲 AI dice: d20 {ai.d20.join(', ')} · d100 {ai.d100}
        </div>
      )}
      {lore.length > 0 && (
        <>
          <button type="button" className="msg-note as-link" onClick={() => setShowLore((v) => !v)} aria-expanded={showLore}>
            📖 {lore.length} lore {lore.length === 1 ? 'note' : 'notes'} used
          </button>
          {showLore && (
            <ul className="lore-used">
              {lore.map((l, i) => (
                <li key={i}>
                  <strong>{l.title}</strong> <span className="muted">· {l.reason === 'always on' ? 'always on' : `“${l.reason}” came up`}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

const DICE = [4, 6, 8, 10, 12, 20, 100];

function DiceSheet({
  onClose,
  onUse,
  hasText,
}: {
  onClose: () => void;
  onUse: (expr: string, sendNow?: boolean) => void;
  hasText: boolean;
}) {
  const [count, setCount] = useState(1);
  const [sides, setSides] = useState(20);
  const [mod, setMod] = useState(0);
  const expr = `${count}d${sides}${mod ? (mod > 0 ? `+${mod}` : mod) : ''}`;
  return (
    <Sheet title="Roll dice" onClose={onClose}>
      <div className="form">
        <div className="dice-grid">
          {DICE.map((d) => (
            <button key={d} type="button" className={`dice${d === sides ? ' current' : ''}`} onClick={() => setSides(d)}>
              d{d}
            </button>
          ))}
        </div>
        <div className="inline dice-steppers">
          <Stepper label="How many" value={count} min={1} max={20} onChange={setCount} />
          <Stepper label="Add" value={mod} min={-20} max={20} onChange={setMod} signed />
        </div>
        <div className="dice-expr" aria-live="polite">
          {expr}
        </div>
        <button type="button" className="primary" onClick={() => onUse(expr, true)}>
          🎲 Roll {expr} now{hasText ? ' with my message' : ''}
        </button>
        <button type="button" className="secondary" onClick={() => onUse(expr)}>
          Add to my message first
        </button>
        <p className="hint">
          The server rolls the dice when you send, and the result is added to your message for the story to use. You can also
          type it yourself: <code>/roll 1d20+3 I try to pick the lock</code>
        </p>
      </div>
    </Sheet>
  );
}

function Stepper({
  label,
  value,
  min,
  max,
  onChange,
  signed,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  signed?: boolean;
}) {
  return (
    <div className="stepper">
      <span>{label}</span>
      <div>
        <button type="button" aria-label={`${label}: less`} disabled={value <= min} onClick={() => onChange(value - 1)}>
          −
        </button>
        <output>{signed && value > 0 ? `+${value}` : value}</output>
        <button type="button" aria-label={`${label}: more`} disabled={value >= max} onClick={() => onChange(value + 1)}>
          +
        </button>
      </div>
    </div>
  );
}

// Make a picture of a moment: the description is written for you, and you can change it.
function PictureSheet({
  chatId,
  message,
  autoOn,
  onAuto,
  onCreate,
  onClose,
}: {
  chatId: string;
  message: Message;
  autoOn: boolean;
  onAuto: (on: boolean) => void;
  onCreate: (prompt: string, shape: PictureShape) => void;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [writing, setWriting] = useState(true);
  const [shape, setShape] = useState<PictureShape>(() => {
    try {
      return (localStorage.getItem('pictureShape') as PictureShape) || 'portrait';
    } catch {
      return 'portrait';
    }
  });
  const [error, setError] = useState<string | null>(null);

  const write = useCallback(async () => {
    setWriting(true);
    setError(null);
    try {
      setPrompt((await api.picturePrompt(chatId, message.id)).prompt);
    } catch (e) {
      setError(errorText(e));
    }
    setWriting(false);
  }, [chatId, message.id]);
  useEffect(() => {
    void write();
  }, [write]);

  const pickShape = (s: PictureShape) => {
    setShape(s);
    try {
      localStorage.setItem('pictureShape', s);
    } catch {
      // private mode
    }
  };

  return (
    <Sheet
      title="Make a picture"
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={!prompt.trim() || writing} onClick={() => onCreate(prompt.trim(), shape)}>
          Create
        </button>
      }
    >
      <div className="form">
        <label className="field">
          <span>What the picture shows</span>
          <textarea
            rows={7}
            value={writing ? '' : prompt}
            placeholder={writing ? 'Writing a description of the scene…' : 'Describe the picture'}
            disabled={writing}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>
        {error && <p className="form-error">{error}</p>}
        <button type="button" className="secondary" disabled={writing} onClick={() => void write()}>
          Write a new description
        </button>
        <div className="segments in-sheet" role="radiogroup" aria-label="Shape">
          {(['portrait', 'square', 'landscape'] as PictureShape[]).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={shape === s}
              className={shape === s ? 'current' : ''}
              onClick={() => pickShape(s)}
            >
              {s === 'portrait' ? 'Tall' : s === 'square' ? 'Square' : 'Wide'}
            </button>
          ))}
        </div>
        <button type="button" className="primary" disabled={!prompt.trim() || writing} onClick={() => onCreate(prompt.trim(), shape)}>
          🎨 Create picture
        </button>
        <label className="toggle">
          <input type="checkbox" checked={autoOn} onChange={(e) => onAuto(e.target.checked)} />
          <span>Make a picture after every reply in this chat</span>
        </label>
        <p className="hint">
          Each picture costs a little (usually a few cents) on your OpenRouter or Venice account. You can keep chatting while it's
          made. Characters look more consistent when their Appearance is filled in (Library › Characters).
        </p>
      </div>
    </Sheet>
  );
}
