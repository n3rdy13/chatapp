import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, DroppedError, errorText, type LiveEvent } from '../api';
import { go } from '../router';
import { useApp } from '../state';
import { settings, speaker, speechSupported, useSpeakingId, useSpeechError } from '../speech';
import type { Chat, ChatDetail, DeviceUse, Message, Picture, PictureRef, PictureShape, Scenario, StoryCharacter, StoryOptions } from '../types';
import { Avatar, PictureImg, PictureViewer } from '../pictures';
import { AdultBadge, ErrorBanner, Header, Icon, IconButton, Sheet, StoryText } from '../ui';
import { DeviceBar, EditBox, MemorySheet, PictureSheet, RemoteOptions, SelectionBar } from './ChatScreen';
import { DeviceReader, deviceAvailable, devicePatterns, deviceQueue } from '../device';
import { blockNonsenseHost } from '../nonsense';
import { followReply } from '../catchUp';

// Story writer mode: the AI writes a book with you. You steer with directions or the buttons
// (Continue, Next chapter); it can also write chapters by itself on the server.

// What the buttons send (the server turns them into instructions for the writer).
const CONTINUE = '[continue]';
const NEXT_CHAPTER = '[chapter]';
const ENDING = '[ending]';
const BUTTONS: Record<string, string> = { [CONTINUE]: 'Continue', [NEXT_CHAPTER]: 'Next chapter', [ENDING]: 'The ending' };
const STREAMING = 'streaming';
const LOCAL = 'local-direction';
const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;

export const DEFAULT_STORY: StoryOptions = {
  premise: '',
  outline: '',
  pov: 'third',
  tense: 'past',
  length: 'medium',
  chapters: 10,
  style: '',
  focus: '',
};

const STYLES = [
  'Cozy fantasy, warm and witty',
  'Epic fantasy, sweeping and dramatic',
  'Gritty noir, terse and atmospheric',
  'Slow-burn romance, tender and emotional',
  'Romantic comedy, light and funny',
  'Gothic horror, creeping dread',
  'Science fiction adventure, fast-paced',
  'Literary fiction, quiet and lyrical',
  "Children's bedtime story, gentle and simple",
];

const remembered = (key: string, fallback: boolean) => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
};
const remember = (key: string, on: boolean) => {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    // private mode
  }
};

// A chapter heading line: "## Chapter 3: The Gate", "Chapter 3", "# The End"...
const HEADING = /^\s{0,3}#{1,3}\s+(.+)$|^\s*(Chapter\s+\d+\b.*)$/i;

// The story text as paragraphs and headings.
function Passage({ text }: { text: string }) {
  const blocks = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  return (
    <>
      {blocks.map((b, i) => {
        const h = HEADING.exec(b);
        if (h) return <h2 key={i} className="book-heading">{(h[1] ?? h[2]).replace(/\*+/g, '')}</h2>;
        return (
          <p key={i}>
            <StoryText text={b} />
          </p>
        );
      })}
    </>
  );
}

// For reading aloud and downloading: headings without the # marks.
const plain = (text: string) => text.replace(/^\s{0,3}#{1,3}\s+/gm, '').replace(/\*\*?([^*\n]+)\*\*?/g, '$1');

export function StoryScreen({ id }: { id: string }) {
  const { adultUnlocked, me } = useApp();
  const speakingId = useSpeakingId();
  const speechError = useSpeechError();
  const [detail, setDetail] = useState<ChatDetail | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showDirections, setShowDirections] = useState(() => remembered('storyDirections', true));
  const [autoRead, setAutoRead] = useState(settings.autoRead);
  const [sheet, setSheet] = useState<'details' | 'write' | 'memory' | 'contents' | null>(null);
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [painting, setPainting] = useState<Record<string, number>>({});
  const [pictureFor, setPictureFor] = useState<Message | null>(null);
  const [viewing, setViewing] = useState<Picture | null>(null);
  // Words being written elsewhere (chapters writing by themselves, or the other author's turn).
  const [remote, setRemote] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);

  const chat = detail?.chat ?? null;
  const story = detail?.story ?? DEFAULT_STORY;
  const writing = detail?.writing ?? null;
  const busy = sending || !!writing || !!remote;

  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const abort = useRef<AbortController | null>(null);
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const autoReadRef = useRef(autoRead);
  autoReadRef.current = autoRead;
  // ---- the remote device: only in the iPhone app, and only when switched on for this story ----
  const deviceOn = !!chat?.device_enabled && deviceAvailable();
  const deviceOnRef = useRef(false);
  deviceOnRef.current = deviceOn;
  // The passage being streamed, with its device tags still in it.
  const rawReply = useRef('');
  const replyReader = useRef<DeviceReader | null>(null);
  const remoteReader = useRef<{ parentId: string; reader: DeviceReader } | null>(null);
  // Leaving the story, or switching the remote off, stops the device.
  useEffect(() => {
    if (!deviceOn) return;
    return () => {
      if (deviceQueue.getStatus().running) deviceQueue.stop();
    };
  }, [deviceOn, id]);
  // Nonstop: keeps the device going the whole time this story is open (see device.ts).
  const nonstop = deviceOn && chat?.device_use === 'nonstop';
  useEffect(() => {
    if (!nonstop) return;
    deviceQueue.setNonstop(true);
    return () => deviceQueue.setNonstop(false);
  }, [nonstop, id]);

  // ---- loading ----
  const reload = useCallback(async () => {
    const d = await api.chatDetail(id);
    setDetail(d);
    setMessages(d.messages);
    setPictures(d.pictures ?? []);
    if (d.write_error) setError(d.write_error);
    return d;
  }, [id]);

  useEffect(() => {
    let live = true;
    setMissing(false);
    stickToBottom.current = true;
    reload().catch((e) => {
      if (!live) return;
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setError(errorText(e));
    });
    return () => {
      live = false;
      abort.current?.abort();
      speaker.stop();
    };
  }, [id, adultUnlocked, reload]);

  useEffect(() => {
    if (chat?.adult && !adultUnlocked) {
      setMessages([]);
      speaker.stop();
      go('/chats');
    }
  }, [chat?.adult, adultUnlocked]);

  // ---- live: chapters written on the server (and the other author, when writing together) ----
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  const [liveRound, setLiveRound] = useState(0);
  useEffect(() => {
    const onChange = () => {
      const now = document.visibilityState === 'visible';
      setVisible(now);
      if (now) setLiveRound((n) => n + 1);
    };
    // Back online (Wi-Fi to cellular and the like): reconnect now rather than at the next retry.
    const onOnline = () => {
      if (document.visibilityState === 'visible') setLiveRound((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onChange);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onChange);
      window.removeEventListener('online', onOnline);
    };
  }, []);
  useEffect(() => {
    if (!visible || missing) return;
    const ctrl = new AbortController();
    let stale: ReturnType<typeof setTimeout> | undefined;
    const onEvent = (e: LiveEvent) => {
      if (e.type === 'streaming') {
        if (sendingRef.current) return;
        // Tags in words written elsewhere are run here too, if this phone has the device.
        const parentId = e.parentId ?? '';
        if (remoteReader.current?.parentId !== parentId) {
          remoteReader.current = { parentId, reader: new DeviceReader(deviceOnRef.current) };
          if (deviceOnRef.current) deviceQueue.newReply();
        }
        setRemote(remoteReader.current.reader.read(e.text ?? ''));
        clearTimeout(stale);
        stale = setTimeout(() => {
          remoteReader.current = null;
          setRemote(null);
          void reload().catch(() => {});
        }, 30000);
      } else if (e.type === 'changed') {
        if (sendingRef.current) return;
        void reload().then(() => {
          clearTimeout(stale);
          remoteReader.current = null;
          setRemote(null);
        }, () => {});
      } else if (e.type === 'deleted') {
        alert(`${e.by ?? 'The other author'} deleted this story.`);
        go('/chats');
      } else if (e.type === 'left') {
        void reload().catch(() => go('/chats'));
      }
    };
    void (async () => {
      let wait = 1000;
      let first = true;
      while (!ctrl.signal.aborted) {
        const opened = Date.now();
        try {
          if (!first || liveRound > 0) await reload();
          first = false;
          await api.live(id, onEvent, ctrl.signal);
          wait = 1000;
        } catch (e) {
          if (ctrl.signal.aborted) return;
          if (e instanceof ApiError && e.status === 404) return;
          // A connection that worked for a while and then dropped comes back quickly.
          if (Date.now() - opened > 30_000) wait = 1000;
        }
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 15000);
      }
    })();
    return () => {
      ctrl.abort();
      clearTimeout(stale);
      setRemote(null);
    };
  }, [id, reload, liveRound, visible, missing]);

  // While chapters are writing themselves, check now and then too (in case the live connection drops).
  useEffect(() => {
    if (!writing) return;
    const timer = setInterval(() => void reload().catch(() => {}), 8000);
    return () => clearInterval(timer);
  }, [writing, reload]);

  // Notes go away by themselves after a while (or when tapped).
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), 9000);
    return () => clearTimeout(timer);
  }, [note]);

  // ---- scrolling: follow new words unless you've scrolled up to read ----
  const onScroll = () => {
    const el = scroller.current;
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, remote]);

  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [input]);

  // ---- writing ----
  const appendToStreaming = (piece: string) => {
    // Device tags are hidden from the text and (with the remote on) carried out as they arrive.
    rawReply.current += piece;
    const text = replyReader.current ? replyReader.current.read(rawReply.current) : rawReply.current;
    setMessages((ms) => ms.map((m) => (m.id === STREAMING ? { ...m, content: text } : m)));
  };

  // Everything the server has written of this part so far (when catching up after a drop).
  const showSoFar = (serverText: string) => {
    rawReply.current = serverText;
    const text = replyReader.current ? replyReader.current.read(serverText) : serverText;
    setMessages((ms) => ms.map((m) => (m.id === STREAMING ? { ...m, content: text } : m)));
  };

  const runStream = async (path: string, body: object) => {
    setSending(true);
    setSelected(null);
    stickToBottom.current = true;
    abort.current = new AbortController();
    const signal = abort.current.signal;
    rawReply.current = '';
    replyReader.current = new DeviceReader(deviceOnRef.current);
    if (deviceOnRef.current) deviceQueue.newReply();
    // The phone's saved patterns, so the AI can pick one by name.
    const withDevice = deviceOnRef.current ? { ...body, devicePatterns: devicePatterns() } : body;
    const known = new Set(messagesRef.current.map((m) => m.id));
    try {
      let d: ChatDetail;
      try {
        await api.stream(path, withDevice, appendToStreaming, signal);
        d = await reload();
      } catch (e) {
        if (!(e instanceof DroppedError)) throw e;
        // The connection dropped (the app went to the background, the network changed). The
        // server carries on writing, so follow it there instead of showing an error.
        setNote('Reconnecting… getting the rest of the story.');
        await followReply(id, showSoFar, signal);
        if (signal.aborted) return;
        setNote(null);
        d = await reload();
        const end = d.messages[d.messages.length - 1];
        // Nothing new: the direction never reached the server, or the writing failed there.
        if (end?.role !== 'assistant' || known.has(end.id)) throw e;
      }
      const last = d.messages[d.messages.length - 1];
      if (last?.role === 'assistant') {
        if (autoReadRef.current) speaker.speak(plain(last.content), last.id, null);
        if (d.chat.auto_picture) void paint(last.id);
      }
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setError(errorText(e));
      await reload().catch(() => {});
    } finally {
      setSending(false);
    }
  };

  // A direction (or a button), then the next part streams in. `editing`: a direction changed and sent again.
  const write = async (content: string, editing: Message | null = null) => {
    const text = content.trim();
    if (!text || busy) return;
    if (!editing && !(text in BUTTONS)) setInput('');
    setEditingId(null);
    speaker.stop();
    setMessages((ms) => {
      const idx = editing ? ms.findIndex((m) => m.id === editing.id) : -1;
      const kept = idx >= 0 ? ms.slice(0, idx) : ms;
      return [
        ...kept,
        { id: LOCAL, parent_id: null, role: 'user', content: text, author_id: me?.id },
        { id: STREAMING, parent_id: null, role: 'assistant', content: '' },
      ];
    });
    await runStream(`/chats/${id}/messages`, editing ? { content: text, parentId: editing.parent_id } : { content: text });
  };

  const regenerate = async (m: Message) => {
    if (busy || m.role !== 'assistant') return;
    speaker.stop();
    setMessages((ms) => [...ms.slice(0, ms.findIndex((x) => x.id === m.id)), { id: STREAMING, parent_id: null, role: 'assistant', content: '' }]);
    await runStream(`/chats/${id}/regenerate`, { messageId: m.id });
  };

  const saveEdit = async (m: Message, text: string) => {
    try {
      const saved = await api.editMessage(m.id, text);
      setMessages((ms) => ms.map((x) => (x.id === m.id ? { ...x, content: saved.content } : x)));
      setEditingId(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const switchBranch = async (m: Message, step: number) => {
    try {
      const sibs = await api.siblings(m.id);
      const target = sibs[sibs.findIndex((s) => s.id === m.id) + step];
      if (!target) return;
      speaker.stop();
      stickToBottom.current = false;
      await api.setBranch(id, target.id);
      await reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const toggleDevice = async (on: boolean) => {
    try {
      const c = await api.setDevice(id, on);
      setDetail((d) => (d ? { ...d, chat: { ...d.chat, ...c } } : d));
      if (!on) deviceQueue.stop();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const changeDeviceUse = async (use: DeviceUse) => {
    try {
      const c = await api.setDeviceUse(id, use);
      setDetail((d) => (d ? { ...d, chat: { ...d.chat, ...c } } : d));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const startWriting = async (chapters: number) => {
    setSheet(null);
    setSelected(null);
    try {
      await api.writeChapters(id, chapters);
      stickToBottom.current = true;
      await reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const stopWriting = async () => {
    try {
      await api.stopWriting(id);
      await reload();
      setNote('Stopping after the chapter being written now.');
    } catch (e) {
      setError(errorText(e));
    }
  };

  const plan = async () => {
    if (story.outline.trim() && !confirm('Write a new outline? It replaces the one you have.')) return;
    setPlanning(true);
    try {
      const r = await api.planStory(id);
      setDetail((d) => (d ? { ...d, chat: { ...d.chat, ...r.chat }, story: r.story } : d));
      setNote('The outline is ready: see Story details. The story follows it chapter by chapter.');
    } catch (e) {
      setError(errorText(e));
    }
    setPlanning(false);
  };

  // ---- pictures ----
  const paint = async (messageId: string, prompt?: string, shape?: PictureShape, refs?: PictureRef[]) => {
    setPainting((p) => ({ ...p, [messageId]: (p[messageId] ?? 0) + 1 }));
    try {
      const pic = await api.makePicture(id, { messageId, prompt, shape, refs: refs?.length ? refs : undefined });
      setPictures((ps) => [...ps, pic]);
      if (pic.faces_note) setNote(pic.faces_note);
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

  // ---- reading aloud ----
  const toggleAutoRead = () => {
    const next = !autoRead;
    setAutoRead(next);
    settings.autoRead = next;
    if (next) speaker.prime();
    else speaker.stop();
  };

  const deleteStory = async () => {
    if (!chat) return;
    if (!confirm(`Delete "${chat.title}"? The whole story, its pictures and memories are deleted. This can't be undone.`)) return;
    try {
      await api.deleteChat(id);
      go('/chats');
    } catch (e) {
      setError(errorText(e));
    }
  };

  const download = () => {
    if (!chat) return;
    const text = `${chat.title}\n\n${messages
      .filter((m) => m.role === 'assistant')
      .map((m) => plain(m.content).trim())
      .join('\n\n')}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${chat.title.replace(/[\\/:*?"<>|]+/g, '').trim() || 'story'}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (missing) {
    return (
      <>
        <Header title="Story" left={<IconButton icon="back" label="Back" onClick={() => go('/chats')} />} />
        <main className="page">
          <div className="empty">
            <h2>Story not found</h2>
            <p>It may have been removed, or it's hidden while Adult mode is off.</p>
          </div>
        </main>
      </>
    );
  }

  const passages = messages.filter((m) => m.role === 'assistant' && m.id !== STREAMING);
  const empty = !messages.length && !remote;
  const lastPassage = passages[passages.length - 1];
  const headings = passages.flatMap((m) =>
    m.content
      .split('\n')
      .map((l) => HEADING.exec(l.trim()))
      .filter(Boolean)
      .map((h) => ({ id: m.id, title: (h![1] ?? h![2]).replace(/\*+/g, '') })),
  );
  const nameOf = (authorId?: string | null) => detail?.players?.find((p) => p.id === authorId)?.name ?? null;

  return (
    <div className="chat-screen story-screen">
      <Header
        title={
          <span className="chat-title">
            {chat?.title ?? ''} {chat?.adult && <AdultBadge />}
          </span>
        }
        left={<IconButton icon="back" label="Back to chats" onClick={() => go('/chats')} />}
        right={
          <>
            <IconButton icon="image" label="Make a picture" disabled={!lastPassage} onClick={() => lastPassage && setPictureFor(lastPassage)} />
            <IconButton icon="more" label="Story details" onClick={() => setSheet('details')} />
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
      {deviceOn && <DeviceBar />}
      {writing && (
        <div className="together-bar writing-bar" role="status">
          <span className="dot on" aria-hidden="true" />
          <span className="grow">
            {writing.stop
              ? 'Finishing this chapter, then stopping…'
              : `${writing.total === 1 ? 'Writing a chapter by itself' : `Writing ${writing.total} chapters by itself (${writing.done} done)`}… You can lock your phone.`}
          </span>
          {!writing.stop && (
            <button type="button" className="text-btn small" onClick={() => void stopWriting()}>
              Stop
            </button>
          )}
        </div>
      )}
      {note && (
        <button type="button" className="notice as-button" onClick={() => setNote(null)}>
          {note}
        </button>
      )}
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <ErrorBanner error={speechError} onClose={speaker.clearError} />

      <div className="messages" ref={scroller} onScroll={onScroll}>
        <article className="book" data-selectable="true">
          {detail?.cast && detail.cast.length > 0 && empty && (
            <div className="book-cast">
              {detail.cast.map((c) => (
                <span key={c.id}>
                  <Avatar id={c.portrait_id} name={c.name} size={44} />
                  <small>{c.name}</small>
                </span>
              ))}
            </div>
          )}
          {empty && detail && (
            <div className="book-start">
              <h1 className="book-title">{chat?.title}</h1>
              {story.premise && <p className="book-premise">{story.premise}</p>}
              <div className="book-start-actions">
                {!story.outline.trim() && (
                  <button type="button" className="secondary" disabled={planning} onClick={() => void plan()}>
                    {planning ? '🗺 Planning the chapters…' : `🗺 Plan the story (${story.chapters} chapters)`}
                  </button>
                )}
                <button type="button" className="primary" disabled={busy || planning} onClick={() => void write(CONTINUE)}>
                  ✍️ Write the opening
                </button>
                <button type="button" className="secondary" disabled={busy || planning} onClick={() => void write(NEXT_CHAPTER)}>
                  📖 Write chapter 1
                </button>
                <button type="button" className="secondary" disabled={busy || planning} onClick={() => setSheet('write')}>
                  ✨ Write chapters by itself…
                </button>
              </div>
              <p className="hint">
                Or type what should happen below. You can steer at any time, change any passage, and try again for a different
                version.
              </p>
            </div>
          )}
          {messages.map((m) => {
            if (m.role === 'user') {
              const button = BUTTONS[m.content.trim()];
              if (!showDirections || m.content.trim() === CONTINUE) return null;
              if (editingId === m.id && !button) {
                return (
                  <EditBox
                    key={m.id}
                    initial={m.content}
                    isUser
                    busy={busy}
                    onCancel={() => setEditingId(null)}
                    onSave={(t) => saveEdit(m, t)}
                    onResend={(t) => void write(t, m)}
                  />
                );
              }
              const who = detail?.chat.together ? nameOf(m.author_id) : null;
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`direction${button ? ' is-button' : ''}`}
                  disabled={!!button || m.id === LOCAL || busy}
                  onClick={() => setEditingId(m.id)}
                  title={button ? undefined : 'Tap to change this direction'}
                >
                  ✎ {who ? `${who}: ` : ''}
                  {button ?? m.content}
                </button>
              );
            }
            const isSelected = selected === m.id;
            const local = m.id === STREAMING;
            const count = m.branch_count ?? 1;
            const index = m.branch_index ?? 0;
            const pics = pictures.filter((p) => p.message_id === m.id);
            return (
              <Fragment key={m.id}>
                {editingId === m.id ? (
                  <EditBox initial={m.content} isUser={false} busy={busy} onCancel={() => setEditingId(null)} onSave={(t) => saveEdit(m, t)} onResend={() => {}} />
                ) : (
                  <section
                    id={`passage-${m.id}`}
                    className={`passage${isSelected ? ' selected' : ''}${speakingId === m.id ? ' speaking' : ''}`}
                    onClick={() => !local && setSelected(isSelected ? null : m.id)}
                  >
                    {m.content ? <Passage text={m.content} /> : <span className="typing" aria-label="Writing">•••</span>}
                  </section>
                )}
                {(pics.length > 0 || (painting[m.id] ?? 0) > 0) && (
                  <div className="msg-pictures book-pictures">
                    {pics.map((p) => (
                      <PictureImg key={p.id} id={p.id} alt="Story picture" className="msg-picture" onClick={() => setViewing(p)} />
                    ))}
                    {Array.from({ length: painting[m.id] ?? 0 }, (_, i) => (
                      <div key={`p${i}`} className="painting" role="status">
                        🎨 Painting… <span>this can take up to a minute</span>
                      </div>
                    ))}
                  </div>
                )}
                {isSelected && !local && editingId !== m.id && (
                  <div className="msg-actions passage-actions">
                    {speechSupported && (
                      <IconButton
                        icon={speakingId === m.id ? 'stop' : 'speaker'}
                        label={speakingId === m.id ? 'Stop reading' : 'Read aloud'}
                        onClick={() => (speakingId === m.id ? speaker.stop() : speaker.speak(plain(m.content), m.id, null))}
                        size={18}
                      />
                    )}
                    {count > 1 && (
                      <span className="branches">
                        <IconButton icon="left" label="Previous version" onClick={() => void switchBranch(m, -1)} disabled={busy || index === 0} size={18} />
                        <span className="branch-count">
                          {index + 1}/{count}
                        </span>
                        <IconButton icon="right" label="Next version" onClick={() => void switchBranch(m, 1)} disabled={busy || index === count - 1} size={18} />
                      </span>
                    )}
                    <IconButton icon="image" label="Picture this" onClick={() => setPictureFor(m)} size={18} />
                    <IconButton icon="edit" label="Change the words" onClick={() => setEditingId(m.id)} disabled={busy} size={18} />
                    {m.parent_id && <IconButton icon="retry" label="Write it again" onClick={() => void regenerate(m)} disabled={busy} size={18} />}
                    {m.parent_id && m.model && (
                      <IconButton
                        icon="thumbsDown"
                        label="Nonsense? Write it again with another host"
                        disabled={busy}
                        size={18}
                        onClick={() =>
                          void blockNonsenseHost(m.id).then(
                            (n) => {
                              setNote(n);
                              void regenerate(m);
                            },
                            (e) => setError(errorText(e)),
                          )
                        }
                      />
                    )}
                  </div>
                )}
              </Fragment>
            );
          })}
          {remote !== null && !sending && (
            <section className="passage">
              {remote ? <Passage text={remote} /> : <span className="typing" aria-label="Writing">•••</span>}
            </section>
          )}
        </article>
      </div>

      <SelectionBar voiceId={null} />

      {!empty && (
        <form
          className="composer story-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void write(input);
          }}
        >
          <div className="story-buttons">
            <button type="button" className="pill" disabled={busy} onClick={() => void write(CONTINUE)}>
              ✍️ Continue
            </button>
            <button type="button" className="pill" disabled={busy} onClick={() => void write(NEXT_CHAPTER)}>
              📖 Next chapter
            </button>
            <button type="button" className="pill" disabled={busy} onClick={() => setSheet('write')}>
              ✨ More…
            </button>
          </div>
          <div className="composer-row">
            <textarea
              ref={textarea}
              rows={1}
              placeholder="What happens next? (a direction)"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void write(input);
                }
              }}
            />
            <button type="submit" className="send" disabled={!input.trim() || busy} aria-label="Write it" title="Write it">
              <Icon name="send" />
            </button>
          </div>
        </form>
      )}

      {sheet === 'write' && (
        <WriteSheet
          story={story}
          hasStory={passages.length > 0}
          onWrite={(n) => void startWriting(n)}
          onEnding={() => {
            setSheet(null);
            void write(ENDING);
          }}
          onClose={() => setSheet(null)}
        />
      )}
      {sheet === 'details' && chat && detail && (
        <StoryDetailsSheet
          chat={chat}
          story={story}
          cast={detail.cast}
          headings={headings}
          isOwner={!chat.created_by || chat.created_by === me?.id}
          partner={detail.players?.find((p) => p.id !== me?.id)?.name ?? null}
          planning={planning}
          showDirections={showDirections}
          onShowDirections={(on) => {
            setShowDirections(on);
            remember('storyDirections', on);
          }}
          onSaved={(c, s) => setDetail((d) => (d ? { ...d, chat: { ...d.chat, ...c }, story: s } : d))}
          onCastChanged={() => void reload()}
          onPlan={() => void plan()}
          onMemory={() => setSheet('memory')}
          onJump={(messageId) => {
            setSheet(null);
            stickToBottom.current = false;
            setTimeout(() => document.getElementById(`passage-${messageId}`)?.scrollIntoView({ block: 'start' }), 50);
          }}
          onDownload={download}
          onDevice={(on) => void toggleDevice(on)}
          onDeviceUse={(u) => void changeDeviceUse(u)}
          onTogether={async (on) => {
            try {
              await api.setTogether(id, on);
              if (!on && chat.created_by !== me?.id) go('/chats');
              else await reload();
            } catch (e) {
              setError(errorText(e));
            }
          }}
          onDelete={() => void deleteStory()}
          onClose={() => setSheet(null)}
        />
      )}
      {sheet === 'memory' && chat && (
        <MemorySheet chat={chat} onChatChange={(c) => setDetail((d) => (d ? { ...d, chat: { ...d.chat, ...c } } : d))} onClose={() => setSheet(null)} />
      )}
      {pictureFor && (
        <PictureSheet
          chatId={id}
          message={pictureFor}
          autoOn={!!chat?.auto_picture}
          onAuto={async (on) => {
            try {
              const c = await api.setAutoPicture(id, on);
              setDetail((d) => (d ? { ...d, chat: { ...d.chat, ...c } } : d));
            } catch (e) {
              setError(errorText(e));
            }
          }}
          onCreate={(prompt, shape, refs) => {
            const target = pictureFor;
            setPictureFor(null);
            void paint(target.id, prompt, shape, refs);
          }}
          onClose={() => setPictureFor(null)}
        />
      )}
      {viewing && (
        <PictureViewer id={viewing.id} prompt={viewing.prompt} onClose={() => setViewing(null)} onDelete={() => void deletePicture(viewing)} />
      )}
    </div>
  );
}

// ✨ More…: chapters written by themselves, or the ending.
function WriteSheet({
  story,
  hasStory,
  onWrite,
  onEnding,
  onClose,
}: {
  story: StoryOptions;
  hasStory: boolean;
  onWrite: (chapters: number) => void;
  onEnding: () => void;
  onClose: () => void;
}) {
  const [count, setCount] = useState(Math.min(3, story.chapters));
  return (
    <Sheet title="Write by itself" onClose={onClose}>
      <div className="form">
        <div className="stepper">
          <span>Chapters to write</span>
          <div>
            <button type="button" aria-label="Fewer chapters" disabled={count <= 1} onClick={() => setCount(count - 1)}>
              −
            </button>
            <output>{count}</output>
            <button type="button" aria-label="More chapters" disabled={count >= 20} onClick={() => setCount(count + 1)}>
              +
            </button>
          </div>
        </div>
        <button type="button" className="primary" onClick={() => onWrite(count)}>
          ✨ Write {count} {count === 1 ? 'chapter' : 'chapters'}
        </button>
        <p className="hint">
          The server writes them one after another{story.outline.trim() ? ', following the outline' : ''}. You can close the app or lock your
          phone; with notifications on, you'll get one when they're done. Each chapter costs about as much as a few long replies.
          {!story.outline.trim() && ' Tip: plan the story first (Story details) so the chapters build to an ending.'}
        </p>
        {hasStory && (
          <>
            <h3 className="sheet-subhead">Finish</h3>
            <button type="button" className="secondary" onClick={onEnding}>
              🏁 Write the ending
            </button>
          </>
        )}
      </div>
    </Sheet>
  );
}

// The settings shared by "New story" and "Story details".
function StoryFields({
  value,
  onChange,
  castNames,
}: {
  value: StoryOptions;
  onChange: (change: Partial<StoryOptions>) => void;
  castNames: string[];
}) {
  const seg = <K extends keyof StoryOptions>(key: K, label: string, options: [StoryOptions[K], string][]) => (
    <div className="field">
      <span>{label}</span>
      <div className="segments in-sheet wrap" role="radiogroup" aria-label={label}>
        {options.map(([v, text]) => (
          <button key={String(v)} type="button" role="radio" aria-checked={value[key] === v} className={value[key] === v ? 'current' : ''} onClick={() => onChange({ [key]: v } as Partial<StoryOptions>)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
  return (
    <>
      <label className="field">
        <span>What's it about?</span>
        <textarea
          rows={4}
          value={value.premise}
          placeholder="e.g. A lighthouse keeper finds a door in the rock beneath the lighthouse that wasn't there yesterday."
          onChange={(e) => onChange({ premise: e.target.value })}
        />
      </label>
      <label className="field">
        <span>Style (optional)</span>
        <input list="story-styles" value={value.style} placeholder="Genre, tone, or an author's style" onChange={(e) => onChange({ style: e.target.value })} />
        <datalist id="story-styles">
          {STYLES.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </label>
      {seg('pov', 'Told as', [
        ['third', 'She / he / they'],
        ['first', 'I'],
        ['second', 'You'],
      ])}
      <label className="field">
        <span>{value.pov === 'first' ? 'Who is telling it?' : 'Whose story is it? (optional)'}</span>
        <input list="story-focus" value={value.focus} placeholder={castNames[0] ?? 'The main character'} onChange={(e) => onChange({ focus: e.target.value })} />
        <datalist id="story-focus">
          {castNames.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      </label>
      {seg('tense', 'Tense', [
        ['past', 'Past (she walked)'],
        ['present', 'Present (she walks)'],
      ])}
      {seg('length', 'Each part', [
        ['short', 'Short'],
        ['medium', 'Medium'],
        ['long', 'Long'],
      ])}
      <div className="stepper">
        <span>Chapters in the plan</span>
        <div>
          <button type="button" aria-label="Fewer chapters" disabled={value.chapters <= 1} onClick={() => onChange({ chapters: value.chapters - 1 })}>
            −
          </button>
          <output>{value.chapters}</output>
          <button type="button" aria-label="More chapters" disabled={value.chapters >= 50} onClick={() => onChange({ chapters: value.chapters + 1 })}>
            +
          </button>
        </div>
      </div>
    </>
  );
}

// Picks characters for the cast (any number).
function CastPicker({ characters, value, onChange }: { characters: StoryCharacter[] | null; value: string[]; onChange: (ids: string[]) => void }) {
  if (!characters) return <p className="hint">Loading characters…</p>;
  if (!characters.length) {
    return (
      <p className="hint">
        No characters yet. You can still write a story; add characters in the <a href="#/library/characters">Library</a> to use their
        looks and personalities.
      </p>
    );
  }
  return (
    <ul className="cast-pick">
      {characters.map((c) => {
        const on = value.includes(c.id);
        return (
          <li key={c.id}>
            <label className={on ? 'on' : ''}>
              <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked ? [...value, c.id] : value.filter((x) => x !== c.id))} />
              <Avatar id={c.portrait_id} name={c.name} size={32} />
              <span>
                {c.name} {c.adult && <AdultBadge />}
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

export function NewStorySheet({ onClose }: { onClose: () => void }) {
  const { adultUnlocked } = useApp();
  const [title, setTitle] = useState('');
  const [story, setStory] = useState<StoryOptions>(DEFAULT_STORY);
  const [cast, setCast] = useState<string[]>([]);
  const [scenarioId, setScenarioId] = useState('');
  const [adult, setAdult] = useState(false);
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.characters().then(setCharacters, (e) => setError(errorText(e)));
    api.scenarios().then(setScenarios, () => {});
  }, []);

  const castNames = (characters ?? []).filter((c) => cast.includes(c.id)).map((c) => c.name);
  const anyAdult = adult || (characters ?? []).some((c) => c.adult && cast.includes(c.id)) || !!scenarios.find((s) => s.id === scenarioId)?.adult;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const chat = await api.createStory({ title: title.trim(), characterIds: cast, scenarioId: scenarioId || undefined, adult, story });
      go(`/stories/${chat.id}`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title="New story"
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={!title.trim() || busy} onClick={() => void create()}>
          Create
        </button>
      }
    >
      <div className="form">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        <p className="hint">The AI writes a book with you: it writes the story, you steer it, or let it write chapters by itself.</p>
        <label className="field">
          <span>Title</span>
          <input value={title} placeholder="e.g. The Door Below" onChange={(e) => setTitle(e.target.value)} autoFocus={!touch} />
        </label>
        <StoryFields value={story} onChange={(c) => setStory((s) => ({ ...s, ...c }))} castNames={castNames} />
        <h3 className="sheet-subhead">Characters</h3>
        <CastPicker characters={characters} value={cast} onChange={setCast} />
        {scenarios.length > 0 && (
          <label className="field">
            <span>Scenario (optional): its setting and lorebooks</span>
            <select value={scenarioId} onChange={(e) => setScenarioId(e.target.value)}>
              <option value="">None</option>
              {scenarios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.adult ? ' (18+)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        {adultUnlocked && (
          <label className="toggle">
            <input type="checkbox" checked={anyAdult} disabled={anyAdult && !adult} onChange={(e) => setAdult(e.target.checked)} />
            <span>Adult story (uses your adult models; hidden while Adult mode is off)</span>
          </label>
        )}
        <button type="button" className="primary" disabled={!title.trim() || busy} onClick={() => void create()}>
          📖 Create story
        </button>
      </div>
    </Sheet>
  );
}

function StoryDetailsSheet({
  chat,
  story,
  cast,
  headings,
  isOwner,
  partner,
  planning,
  showDirections,
  onShowDirections,
  onSaved,
  onCastChanged,
  onPlan,
  onMemory,
  onJump,
  onDownload,
  onTogether,
  onDevice,
  onDeviceUse,
  onDelete,
  onClose,
}: {
  chat: Chat;
  story: StoryOptions;
  cast: ChatDetail['cast'];
  headings: { id: string; title: string }[];
  isOwner: boolean;
  partner: string | null;
  planning: boolean;
  showDirections: boolean;
  onShowDirections: (on: boolean) => void;
  onSaved: (chat: Chat, story: StoryOptions) => void;
  onCastChanged: () => void;
  onPlan: () => void;
  onMemory: () => void;
  onJump: (messageId: string) => void;
  onDownload: () => void;
  onTogether: (on: boolean) => void;
  onDevice: (on: boolean) => void;
  onDeviceUse: (use: DeviceUse) => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(chat.title);
  const [draft, setDraft] = useState<StoryOptions>(story);
  const [castIds, setCastIds] = useState(cast.map((c) => c.id));
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(null);
  const [editingCast, setEditingCast] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // A new outline arrived (Plan the story) while the sheet is open.
  useEffect(() => setDraft((d) => ({ ...d, outline: story.outline })), [story.outline]);
  useEffect(() => {
    if (editingCast && !characters) api.characters().then(setCharacters, (e) => setError(errorText(e)));
  }, [editingCast, characters]);

  const castChanged = castIds.join() !== cast.map((c) => c.id).join();
  const changed = title.trim() !== chat.title || JSON.stringify(draft) !== JSON.stringify(story) || castChanged;

  const save = async () => {
    if (!changed) return onClose();
    setSaving(true);
    try {
      const r = await api.updateStory(chat.id, { title: title.trim() || chat.title, story: draft, ...(castChanged ? { characterIds: castIds } : {}) });
      onSaved(r.chat, r.story);
      if (castChanged) onCastChanged();
      onClose();
    } catch (e) {
      setError(errorText(e));
      setSaving(false);
    }
  };

  return (
    <Sheet
      title="Story details"
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={saving} onClick={() => void save()}>
          {changed ? 'Save' : 'Done'}
        </button>
      }
    >
      <div className="form">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        {headings.length > 0 && (
          <>
            <h3 className="sheet-subhead">Contents</h3>
            <div className="card">
              {headings.map((h, i) => (
                <button key={`${h.id}-${i}`} type="button" className="card-row link" onClick={() => onJump(h.id)}>
                  {h.title}
                </button>
              ))}
            </div>
          </>
        )}
        <label className="field">
          <span>Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <StoryFields value={draft} onChange={(c) => setDraft((d) => ({ ...d, ...c }))} castNames={cast.map((c) => c.name)} />
        <label className="field">
          <span>Outline (the plan, chapter by chapter)</span>
          <textarea
            rows={8}
            value={draft.outline}
            placeholder="Empty: the story goes wherever you steer it. Tap Plan the story to have one written."
            onChange={(e) => setDraft((d) => ({ ...d, outline: e.target.value }))}
          />
        </label>
        <button type="button" className="secondary" disabled={planning} onClick={onPlan}>
          {planning ? '🗺 Planning…' : story.outline.trim() ? '🗺 Plan it again' : `🗺 Plan the story (${draft.chapters} chapters)`}
        </button>
        {JSON.stringify(draft) !== JSON.stringify(story) && <p className="hint">Save first to plan with your changes.</p>}

        <h3 className="sheet-subhead">Characters</h3>
        {editingCast ? (
          <CastPicker characters={characters} value={castIds} onChange={setCastIds} />
        ) : (
          <div className="card">
            {cast.length ? (
              cast.map((c) => (
                <div key={c.id} className="card-row cast-row">
                  <Avatar id={c.portrait_id} name={c.name} size={28} /> {c.name}
                </div>
              ))
            ) : (
              <div className="card-row muted">No characters</div>
            )}
            <button type="button" className="card-row link" onClick={() => setEditingCast(true)}>
              Change characters
            </button>
          </div>
        )}

        <h3 className="sheet-subhead">More</h3>
        <div className="card">
          <button type="button" className="card-row link" onClick={onMemory}>
            🧠 Memory &amp; instructions
          </button>
          <label className="card-row toggle-row">
            <span>Show my directions in the story</span>
            <input type="checkbox" className="switch" checked={showDirections} onChange={(e) => onShowDirections(e.target.checked)} />
          </label>
          <button type="button" className="card-row link" onClick={onDownload}>
            ⬇️ Download as a text file
          </button>
          {isOwner && partner && (
            <label className="card-row toggle-row">
              <span>Write together with {partner}</span>
              <input type="checkbox" className="switch" checked={!!chat.together} onChange={(e) => onTogether(e.target.checked)} />
            </label>
          )}
          {!isOwner && (
            <button type="button" className="card-row link danger-text" onClick={() => confirm("Leave this story? You won't see it any more.") && onTogether(false)}>
              Leave this story
            </button>
          )}
          {isOwner && (
            <button type="button" className="card-row link danger-text" onClick={onDelete}>
              Delete this story
            </button>
          )}
        </div>

        <RemoteOptions chat={chat} onDevice={onDevice} onDeviceUse={onDeviceUse} />
      </div>
    </Sheet>
  );
}
