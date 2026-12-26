import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, DroppedError, errorText, pictureToBase64, type LiveEvent } from '../api';
import { WorldOptions } from './WorldParts';
import { go } from '../router';
import { useApp } from '../state';
import { settings, speaker, speechSupported, useSpeakingId, useSpeechError } from '../speech';
import type { Chat, ChatDetail, ChatSummary, Comic, Framing, GroupMember, Memory, Message, Picture, PictureRef, PictureShape, Steer, Video } from '../types';
import { GroupBar, GroupMembersSheet, PersonaChooser } from './GroupParts';
import {
  ChatTabs,
  CourseOptions,
  ExportChatOptions,
  QuickRepliesSheet,
  SteerSheet,
  fillQuick,
  markSeen,
  steerIsEmpty,
  steerSummary,
  useQuickReplies,
} from './ChatControls';
import { VideoCard, VideoSheet } from '../videos';
import { ComicCard, ComicSheet, useComicUpdates } from '../comics';
import { Avatar, CameraPicker, PictureImg, PictureViewer, rememberedFraming } from '../pictures';
import { AdultBadge, ErrorBanner, Header, Icon, IconButton, Sheet, StoryText } from '../ui';
import { blockNonsenseHost } from '../nonsense';
import { followReply } from '../catchUp';
import { DeviceReader, deviceAvailable, devicePatterns, deviceQueue, useDeviceStatus } from '../device';

const STREAMING = 'streaming';
const LOCAL_USER = 'local-user';
// "Skip my turn" is saved as this message (the server asks the AI to carry on by itself).
const SKIP = '[skip]';
// Pictures you can add to copy from when making one picture.
const MAX_PICTURE_REFS = 4;
const touch = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;

export function ChatScreen({ id }: { id: string }) {
  const { adultUnlocked, me } = useApp();
  const speakingId = useSpeakingId();
  const speechError = useSpeechError();
  const [chat, setChat] = useState<Chat | null>(null);
  const [cast, setCast] = useState<ChatDetail['cast']>([]);
  const [rulebook, setRulebook] = useState<ChatDetail['rulebook']>(null);
  const [showDice, setShowDice] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [missing, setMissing] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoRead, setAutoRead] = useState(settings.autoRead);
  const [showMemory, setShowMemory] = useState(false);
  const [pictures, setPictures] = useState<Picture[]>([]);
  // How many pictures are being made for each message.
  const [painting, setPainting] = useState<Record<string, number>>({});
  const [pictureFor, setPictureFor] = useState<Message | null>(null);
  const [viewing, setViewing] = useState<Picture | null>(null);
  const [videos, setVideos] = useState<Video[]>([]);
  const [videoFor, setVideoFor] = useState<{ messageId?: string; pictureId?: string } | null>(null);
  const [comics, setComics] = useState<Comic[]>([]);
  // The reply a comic is being made up to.
  const [comicFor, setComicFor] = useState<string | null>(null);
  const [showOptions, setShowOptions] = useState(false);
  // The reply whose ⋯ menu is open.
  const [moreFor, setMoreFor] = useState<Message | null>(null);
  // Steering: for your next reply, or for trying a reply again.
  const [nextSteer, setNextSteer] = useState<Steer>({});
  const [steerFor, setSteerFor] = useState<{ kind: 'next' } | { kind: 'retry'; message: Message } | null>(null);
  const [quick] = useQuickReplies();
  const [editQuick, setEditQuick] = useState(false);
  const [impersonating, setImpersonating] = useState(false);
  // ---- group chats ----
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [personaNames, setPersonaNames] = useState<Record<string, string>>({});
  const [auto, setAuto] = useState<{ done: number; total: number } | null>(null);
  const autoStop = useRef(false);
  const [showMembers, setShowMembers] = useState(false);
  // ---- playing together ----
  const [players, setPlayers] = useState<{ id: string; name: string }[]>([]);
  const [present, setPresent] = useState<string[]>([]); // names of who else has the chat open
  const [typingName, setTypingName] = useState<string | null>(null);
  // The AI's reply to the other player, as it's being written.
  const [remote, setRemote] = useState<{ parentId: string; text: string } | null>(null);
  const [holdReply, setHoldReply] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  const sendingRef = useRef(false);
  sendingRef.current = sending;
  const lastTyping = useRef(0);
  // ---- the remote device: only in the iPhone app, and only when switched on for this chat ----
  // On in every chat (James's choice): the AI always has the remote, in nonstop mode.
  const deviceOn = !!chat && deviceAvailable();
  const deviceOnRef = useRef(false);
  deviceOnRef.current = deviceOn;
  // The reply being streamed, with its device tags still in it.
  const rawReply = useRef('');
  const replyReader = useRef<DeviceReader | null>(null);
  const remoteReader = useRef<{ parentId: string; reader: DeviceReader } | null>(null);
  // Leaving the chat, or switching the remote off, stops the device.
  useEffect(() => {
    if (!deviceOn) return;
    return () => {
      if (deviceQueue.getStatus().running) deviceQueue.stop();
    };
  }, [deviceOn, id]);
  // Nonstop: keeps the device going the whole time this chat is open (see device.ts).
  const nonstop = deviceOn;
  useEffect(() => {
    if (!nonstop) return;
    deviceQueue.setNonstop(true);
    return () => deviceQueue.setNonstop(false);
  }, [nonstop, id]);

  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const abort = useRef<AbortController | null>(null);
  // Replies are read in the character's voice when there's one character; otherwise the narrator's.
  const voiceId = cast.length === 1 && chat?.mode !== 'group' ? cast[0].voice_id : null;
  // One character: their face beside each reply. (A scenario's replies speak for several.)
  const face = cast.length === 1 && chat?.mode !== 'group' ? cast[0] : null;
  // A group chat: each reply shows (and is read in the voice of) the member who wrote it.
  const isGroup = chat?.mode === 'group';
  const memberOf = (m: Message) => (isGroup && m.speaker_id ? members.find((x) => x.id === m.speaker_id) ?? null : null);
  const faceFor = (m: Message) => (m.role !== 'assistant' ? null : isGroup ? memberOf(m) : face);
  const voiceFor = (m: Message) => (m.role !== 'assistant' ? null : isGroup ? (memberOf(m)?.voice_id ?? null) : voiceId);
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
    setVideos(detail.videos ?? []);
    setComics(detail.comics ?? []);
    setPlayers(detail.players ?? []);
    setMembers(detail.members ?? []);
    setPersonaNames(detail.persona_names ?? {});
    markSeen(id);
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
        // A story (e.g. opened from a notification) has its own screen.
        if (detail.chat.mode === 'story') {
          location.replace(`#/stories/${id}`);
          return;
        }
        setChat(detail.chat);
        setMessages(detail.messages);
        setCast(detail.cast);
        setRulebook(detail.rulebook);
        setPictures(detail.pictures ?? []);
        setVideos(detail.videos ?? []);
        setComics(detail.comics ?? []);
        setPlayers(detail.players ?? []);
        setMembers(detail.members ?? []);
        setPersonaNames(detail.persona_names ?? {});
        markSeen(id);
        // A reply still being written (you left the chat while it was coming, or it was asked
        // for elsewhere): show it as it comes. Chats played together get it over the live line.
        if (!detail.chat.together) {
          const now = await api.replyProgress(id).catch(() => null);
          if (live && now?.replying) void catchUp(now.text);
        }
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

  // ---- playing together: live updates from the other player ----
  const together = !!chat?.together;
  const [liveRound, setLiveRound] = useState(0);
  // The live connection is closed while the app is in the background, so the server knows
  // you're not looking and sends a notification instead.
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    if (!together || !visible) {
      setPresent([]);
      return;
    }
    const ctrl = new AbortController();
    let typingTimer: ReturnType<typeof setTimeout> | undefined;
    let staleTimer: ReturnType<typeof setTimeout> | undefined;
    const onEvent = (e: LiveEvent) => {
      if (e.type === 'presence') setPresent((e.users ?? []).filter((u) => u.id !== me?.id).map((u) => u.name));
      else if (e.type === 'typing') {
        setTypingName(e.name ?? null);
        clearTimeout(typingTimer);
        typingTimer = setTimeout(() => setTypingName(null), 4000);
      } else if (e.type === 'streaming') {
        setTypingName(null);
        if (!sendingRef.current) {
          // Their reply carries device tags too; run them here if this phone has the device.
          const parentId = e.parentId ?? '';
          if (remoteReader.current?.parentId !== parentId) {
            remoteReader.current = { parentId, reader: new DeviceReader(deviceOnRef.current) };
            if (deviceOnRef.current) deviceQueue.newReply();
          }
          setRemote({ parentId, text: remoteReader.current.reader.read(e.text ?? '') });
        }
        // If the "finished" message never arrives (a dropped connection), catch up anyway.
        clearTimeout(staleTimer);
        staleTimer = setTimeout(() => {
          remoteReader.current = null;
          setRemote(null);
          void reload().catch(() => {});
        }, 30000);
      } else if (e.type === 'changed') {
        setTypingName(null);
        // While your own reply is coming in, the reload at its end picks this up.
        if (sendingRef.current) return;
        const finishedReply = !!remoteRef.current;
        void reload().then((ms) => {
          if (!finishedReply) return;
          clearTimeout(staleTimer);
          remoteReader.current = null;
          setRemote(null);
          const last = ms[ms.length - 1];
          if (autoReadRef.current && last?.role === 'assistant') speaker.speak(last.content, last.id, voiceRef.current);
        }, () => {});
      } else if (e.type === 'deleted') {
        alert(`${e.by ?? 'The other player'} deleted this chat.`);
        go('/chats');
      } else if (e.type === 'left') {
        if (chatRef.current?.created_by === me?.id) {
          setNote(`${e.by ?? 'The other player'} left. This chat is private to you again.`);
          void reload().catch(() => {});
        } else {
          alert(`${e.by ?? 'The other player'} stopped sharing this chat.`);
          go('/chats');
        }
      }
    };
    // Keep the connection open; reconnect (and catch up) if it drops.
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
      clearTimeout(typingTimer);
      clearTimeout(staleTimer);
      setRemote(null);
      setTypingName(null);
    };
  }, [id, together, me?.id, reload, liveRound, visible]);

  // Back from the background: reconnect and catch up on anything missed.
  useEffect(() => {
    if (!together) return;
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
  }, [together]);

  const nameOf = (authorId?: string | null) => (authorId && personaNames[authorId]) || (players.find((p) => p.id === authorId)?.name ?? null);
  const partner = players.find((p) => p.id !== me?.id)?.name ?? chat?.owner_name ?? 'the other player';

  // ---- scrolling: follow new text unless you've scrolled up to read ----
  const onScroll = () => {
    const el = scroller.current;
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, remote?.text]);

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
  const appendToStreaming = (piece: string) => {
    rawReply.current += piece;
    // Device tags are hidden from the text and (with the remote on) carried out as they arrive.
    const text = replyReader.current ? replyReader.current.read(rawReply.current) : rawReply.current;
    setMessages((ms) => ms.map((m) => (m.id === STREAMING ? { ...m, content: text } : m)));
  };

  const readLastReplyIfWanted = (ms: Message[]) => {
    const last = ms[ms.length - 1];
    if (autoReadRef.current && last?.role === 'assistant') {
      speaker.speak(last.content, last.id, voiceFor(last) ?? voiceRef.current);
    }
  };

  // Everything the server has written of the reply so far (when catching up after a drop).
  const showSoFar = (serverText: string) => {
    rawReply.current = serverText;
    const text = replyReader.current ? replyReader.current.read(serverText) : serverText;
    setMessages((ms) => ms.map((m) => (m.id === STREAMING ? { ...m, content: text } : m)));
  };

  // Follows a reply the server is writing without this screen having asked for it.
  const catchUp = async (soFar: string) => {
    if (sendingRef.current) return;
    setSending(true);
    abort.current = new AbortController();
    const signal = abort.current.signal;
    rawReply.current = '';
    // Only hides any remote-device tags; they were carried out when the reply was asked for.
    replyReader.current = new DeviceReader(false);
    setMessages((ms) => [...ms, { id: STREAMING, parent_id: null, role: 'assistant', content: '' }]);
    showSoFar(soFar);
    try {
      await followReply(id, showSoFar, signal);
      if (!signal.aborted) await reload();
    } catch {
      // the next reload shows whatever was saved
    } finally {
      if (!signal.aborted) setSending(false);
    }
  };

  // startText: the words already there (continuing a reply), shown before the new ones.
  const runStream = async (path: string, body: object, startText = '') => {
    setSending(true);
    stickToBottom.current = true;
    abort.current = new AbortController();
    const signal = abort.current.signal;
    rawReply.current = startText;
    replyReader.current = new DeviceReader(deviceOnRef.current);
    if (deviceOnRef.current) deviceQueue.newReply();
    // The phone's saved patterns, so the AI can pick one by name.
    const withDevice = deviceOnRef.current ? { ...body, devicePatterns: devicePatterns() } : body;
    const known = new Set(messagesRef.current.map((m) => m.id));
    try {
      let ms: Message[];
      try {
        await api.stream(path, withDevice, appendToStreaming, signal);
        ms = await reload();
      } catch (e) {
        if (!(e instanceof DroppedError)) throw e;
        // The connection dropped (the app went to the background, the network changed). The
        // server carries on writing the reply, so follow it there instead of showing an error.
        setNote('Reconnecting… getting the rest of the reply.');
        await followReply(id, showSoFar, signal);
        if (signal.aborted) return;
        setNote(null);
        ms = await reload();
        const last = ms[ms.length - 1];
        // No new reply: the message never reached the server, or the reply failed there.
        if (last?.role !== 'assistant' || known.has(last.id)) throw e;
      }
      readLastReplyIfWanted(ms);
      // Auto-pictures: one for every new reply.
      const last = ms[ms.length - 1];
      if (chatRef.current?.auto_picture && last?.role === 'assistant') void paint(last.id);
      return true;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return false;
      setError(errorText(e));
      await reload().catch(() => {});
      return false;
    } finally {
      setSending(false);
    }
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

  // ---- videos: made in the background on the server; check on unfinished ones ----
  const working = videos.filter((v) => v.status === 'working').map((v) => v.id).join(',');
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(async () => {
      for (const vid of working.split(',')) {
        try {
          const fresh = await api.video(vid);
          setVideos((vs) => vs.map((v) => (v.id === vid ? fresh : v)));
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) setVideos((vs) => vs.filter((v) => v.id !== vid));
        }
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [working]);

  // ---- comics: panels are drawn in the background on the server ----
  const updateComic = useCallback((c: Comic | { id: string; gone: true }) => {
    setComics((cs) => ('gone' in c ? cs.filter((x) => x.id !== c.id) : cs.map((x) => (x.id === c.id ? c : x))));
  }, []);
  useComicUpdates(comics, updateComic);
  const deleteComic = async (comic: Comic) => {
    if (!confirm(`Delete the comic "${comic.title}"? Its panel pictures are deleted too.`)) return;
    try {
      await api.deleteComic(comic.id);
      setComics((cs) => cs.filter((c) => c.id !== comic.id));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const deleteVideo = async (video: Video) => {
    if (video.status === 'done' && !confirm('Delete this video?')) return;
    try {
      await api.deleteVideo(video.id);
      setVideos((vs) => vs.filter((v) => v.id !== video.id));
    } catch (e) {
      setError(errorText(e));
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

  // `editing`: one of your earlier messages, changed and sent again (that makes a new branch).
  const send = async (override?: string, editing: Message | null = null) => {
    const text = (override ?? input).trim();
    if (!text || sending) return;
    if (!editing) setInput('');
    setEditingId(null);
    speaker.stop();

    // Together: add your message and let the other player add theirs before the AI replies.
    if (holdReply && together && !editing) {
      setHoldReply(false); // just for this one message
      setMessages((ms) => [...ms, { id: LOCAL_USER, parent_id: null, role: 'user', content: text, author_id: me?.id }]);
      try {
        await api.sendWithoutReply(id, text);
      } catch (e) {
        setError(errorText(e));
        setInput(text);
      }
      await reload().catch(() => {});
      return;
    }

    // Show your message and an empty reply right away; the reply fills in as it streams.
    setMessages((ms) => {
      const idx = editing ? ms.findIndex((m) => m.id === editing.id) : -1;
      const kept = idx >= 0 ? ms.slice(0, idx) : ms;
      return [
        ...kept,
        { id: LOCAL_USER, parent_id: null, role: 'user', content: text, author_id: me?.id },
        { id: STREAMING, parent_id: null, role: 'assistant', content: '' },
      ];
    });
    // Editing an earlier message continues from the message before it (that makes a new branch).
    // Your choices for the next reply (length, tone...) go with it, then reset.
    const steer = steerIsEmpty(nextSteer) ? undefined : nextSteer;
    setNextSteer({});
    const body = editing ? { content: text, parentId: editing.parent_id, steer } : { content: text, steer };
    await runStream(`/chats/${id}/messages`, body);
  };

  // Writes your next message for you (from what you've typed, if anything), to change and send.
  const impersonate = async () => {
    if (impersonating || sending) return;
    setImpersonating(true);
    setError(null);
    try {
      const { text } = await api.impersonate(id, input.trim());
      setInput(text);
      pendingCursor.current = text.length;
      lastSelection.current = { start: text.length, end: text.length };
    } catch (e) {
      setError(errorText(e));
    }
    setImpersonating(false);
  };

  // The AI carries on its reply from where it stopped (as a new version beside the old one).
  const continueReply = async (message: Message) => {
    if (sending || message.role !== 'assistant') return;
    speaker.stop();
    setMessages((ms) => {
      const idx = ms.findIndex((m) => m.id === message.id);
      return [...ms.slice(0, idx), { id: STREAMING, parent_id: null, role: 'assistant', content: message.content }];
    });
    await runStream(`/chats/${id}/continue`, { messageId: message.id }, message.content);
  };

  // Deletes a message and everything after it.
  const deleteMessage = async (message: Message) => {
    if (sending) return;
    const after = messages.length - 1 - messages.findIndex((m) => m.id === message.id);
    const more = after > 0 ? ` and the ${after === 1 ? 'message' : `${after} messages`} after it` : '';
    if (!confirm(`Delete this message${more}? Other versions stay. This can't be undone.`)) return;
    try {
      await api.deleteMessage(message.id);
      await reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  // "Skip my turn": the AI carries the scene on by itself. Whatever you've typed stays in the box.
  const skipTurn = async () => {
    if (sending || remote) return;
    speaker.stop();
    setMessages((ms) => [
      ...ms,
      { id: LOCAL_USER, parent_id: null, role: 'user', content: SKIP, author_id: me?.id },
      { id: STREAMING, parent_id: null, role: 'assistant', content: '' },
    ]);
    await runStream(`/chats/${id}/messages`, { content: SKIP });
  };

  // The AI's reply to the messages waiting at the end (after "hold reply"). In a group, the
  // next member's reply (or the one you tapped), even right after another member's.
  const getReply = async (speakerId?: string) => {
    if (sendingRef.current) return false;
    speaker.stop();
    setMessages((ms) => [...ms, { id: STREAMING, parent_id: null, role: 'assistant', content: '', speaker_id: speakerId ?? null }]);
    return runStream(`/chats/${id}/reply`, speakerId ? { speakerId } : {});
  };

  // Group: the members talk among themselves for a few turns (Stop ends it after the current one).
  const runAuto = async (turns: number) => {
    autoStop.current = false;
    for (let i = 0; i < turns && !autoStop.current; i++) {
      setAuto({ done: i, total: turns });
      if (!(await getReply())) break;
    }
    setAuto(null);
  };


  const toggleTogether = async (on: boolean) => {
    try {
      const updated = await api.setTogether(id, on);
      if (!on && chat?.created_by !== me?.id) {
        go('/chats');
        return;
      }
      setChat(updated);
      setNote(null);
      await reload();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const deleteChat = async () => {
    if (!chat) return;
    const extra = chat.together ? `, for ${partner} as well` : '';
    if (!confirm(`Delete "${chat.title}"? Its messages, memories, pictures and videos are deleted too${extra}. This can't be undone.`)) return;
    try {
      await api.deleteChat(id);
      go('/chats');
    } catch (e) {
      setError(errorText(e));
    }
  };

  const regenerate = async (message: Message, steer?: Steer) => {
    if (sending || message.role !== 'assistant') return;
    speaker.stop();
    setMessages((ms) => {
      const idx = ms.findIndex((m) => m.id === message.id);
      return [...ms.slice(0, idx), { id: STREAMING, parent_id: null, role: 'assistant', content: '' }];
    });
    await runStream(`/chats/${id}/regenerate`, { messageId: message.id, steer: steer && !steerIsEmpty(steer) ? steer : undefined });
  };

  // Gibberish: stop using the host that wrote it, then write it again.
  const nonsense = async (message: Message) => {
    if (sending) return;
    try {
      setNote(await blockNonsenseHost(message.id));
    } catch (e) {
      setError(errorText(e));
      return;
    }
    await regenerate(message);
  };

  // Change a message's words in place. Nothing is re-sent.
  const saveEdit = async (message: Message, text: string) => {
    try {
      const saved = await api.editMessage(message.id, text);
      setMessages((ms) => ms.map((m) => (m.id === message.id ? { ...m, content: saved.content } : m)));
      setEditingId(null);
    } catch (e) {
      setError(errorText(e));
    }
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
    else speaker.speak(m.content, m.id, voiceFor(m));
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
            <p>It may have been removed, or it's hidden while Adult mode is off.</p>
          </div>
        </main>
      </>
    );
  }

  return (
    <div className="chat-screen">
      <Header
        title={
          <span className="chat-head">
            {cast.length > 0 && (
              <span className="cast-faces">
                {cast.slice(0, 3).map((c) => (
                  <Avatar key={c.id} id={c.portrait_id} name={c.name} size={28} />
                ))}
              </span>
            )}
            <span className="chat-title">
              {chat?.title ?? ''} {chat?.adult && <AdultBadge />}
            </span>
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
            <IconButton icon="more" label="Chat options" onClick={() => setShowOptions(true)} />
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
      {together && (
        <div className="together-bar" role="status">
          <span className={`dot ${present.length ? 'on' : ''}`} aria-hidden="true" />
          <span>
            Playing together with {partner}
            {typingName ? ` · ${typingName} is typing…` : remote ? ' · the story is being written…' : present.length ? ' · here now' : ''}
          </span>
        </div>
      )}
      <ChatTabs current={id} onReady={(c) => setNote(`"${c.title}" has a new reply.`)} />
      {deviceOn && <DeviceBar />}
      {note && <div className="notice">{note}</div>}
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <ErrorBanner error={speechError} onClose={speaker.clearError} />

      <div className="messages" ref={scroller} onScroll={onScroll}>
        <div className="messages-inner">
          {messages.map((m) =>
            m.role === 'user' && m.content.trim() === SKIP ? (
              <div key={m.id} className="skip-note" role="note">
                ⏭{' '}
                {together && m.author_id && m.author_id !== me?.id
                  ? `${nameOf(m.author_id) ?? partner} skipped their turn`
                  : 'You skipped your turn'}
              </div>
            ) : (
            <MessageBubble
              key={m.id}
              message={m}
              speaking={speakingId === m.id}
              busy={sending}
              onSpeak={() => toggleSpeak(m)}
              onRegenerate={() => void regenerate(m)}
              editing={editingId === m.id}
              onEdit={() => setEditingId(m.id)}
              onCancelEdit={() => setEditingId(null)}
              onSaveEdit={(text) => saveEdit(m, text)}
              onResendEdit={(text) => void send(text, m)}
              onBranch={(step) => void switchBranch(m, step)}
              onDelete={() => void deleteMessage(m)}
              pictures={pictures.filter((p) => p.message_id === m.id)}
              painting={painting[m.id] ?? 0}
              onOpenPicture={setViewing}
              videos={videos.filter((v) => v.message_id === m.id)}
              onMore={() => setMoreFor(m)}
              comics={comics.filter((c) => c.message_id === m.id)}
              onComicChange={updateComic}
              onDeleteComic={(c) => void deleteComic(c)}
              onDeleteVideo={(v) => void deleteVideo(v)}
              authorName={
                together && m.role === 'user'
                  ? (nameOf(m.author_id) ?? me?.name ?? null)
                  : isGroup && m.role === 'assistant'
                    ? (memberOf(m)?.name ?? null)
                    : null
              }
              face={faceFor(m)}
              other={together && m.role === 'user' && !!m.author_id && m.author_id !== me?.id}
            />
            ),
          )}
          {remote && !sending && (
            <div className={`msg assistant${face ? ' has-face' : ''}`}>
              {face && <Avatar id={face.portrait_id} name={face.name} size={30} />}
              <div className="bubble">
                {remote.text ? <StoryText text={remote.text} /> : <span className="typing" aria-label="Writing">•••</span>}
              </div>
            </div>
          )}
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
        {together && last?.role === 'user' && last.id !== LOCAL_USER && !sending && !remote && (
          <div className="roll-asks">
            <button type="button" className="pill" onClick={() => void getReply()}>
              ✨ Get the reply now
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
        {!steerIsEmpty(nextSteer) && (
          <div className="composer-note">
            <span>Next reply: {steerSummary(nextSteer)}</span>
            <button type="button" className="text-btn small" onClick={() => setNextSteer({})} aria-label="Clear the choices for the next reply">
              ✕
            </button>
          </div>
        )}
        {isGroup && members.length > 0 && (
          <GroupBar
            members={members}
            busy={sending || !!remote}
            auto={auto}
            onSpeak={(sid) => void getReply(sid)}
            onAuto={(n) => void runAuto(n)}
            onStop={() => {
              autoStop.current = true;
            }}
          />
        )}
        {quick.length > 0 && (
          <div className="quick-bar" role="toolbar" aria-label="Quick replies">
            {quick.map((q) => (
              <button
                key={q.id ?? q.label}
                type="button"
                className="pill"
                disabled={sending || !!remote}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void send(fillQuick(q.text, face?.name ?? cast[0]?.name ?? 'the narrator', me?.name ?? 'you'))}
              >
                {q.label}
              </button>
            ))}
            <button type="button" className="pill" aria-label="Change quick replies" onClick={() => setEditQuick(true)}>
              ✎
            </button>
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
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void impersonate()}
            disabled={sending || impersonating || !!remote}
            title="Write my next message for me (from what I've typed, if anything)"
          >
            {impersonating ? '🪄 Writing…' : '🪄 Write mine'}
          </button>
          <button
            type="button"
            className={steerIsEmpty(nextSteer) ? '' : 'on'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setSteerFor({ kind: 'next' })}
            title="Length, pace, tone and how the next reply starts"
          >
            🎚 Reply
          </button>
          {!quick.length && (
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => setEditQuick(true)} title="Saved messages you send in one tap">
              ⚡ Quick
            </button>
          )}
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void skipTurn()}
            disabled={sending || !!remote}
            title="Skip your turn: the AI carries the scene on by itself"
          >
            ⏭ Skip
          </button>
          {together && (
            <button
              type="button"
              className={holdReply ? 'on' : ''}
              aria-pressed={holdReply}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setHoldReply((v) => !v)}
              title="Send without the AI replying yet, so the other player can add theirs"
            >
              ✋ Hold reply
            </button>
          )}
        </div>
        <div className="composer-row">
          <textarea
            ref={textarea}
            onSelect={rememberSelection}
            onKeyUp={rememberSelection}
            onClick={rememberSelection}
            rows={1}
            placeholder={holdReply && together ? 'Your move (the AI waits)…' : 'Say something…'}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              lastSelection.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
              // Let the other player see you're typing (at most every few seconds).
              if (together && Date.now() - lastTyping.current > 3000) {
                lastTyping.current = Date.now();
                void api.typing(id).catch(() => {});
              }
            }}
            onKeyDown={(e) => {
              // On a keyboard, Enter sends and Shift+Enter adds a line. On a phone, use the button.
              if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button type="submit" className="send" disabled={!input.trim() || sending || !!remote} aria-label="Send" title="Send">
            <Icon name="send" />
          </button>
        </div>
      </form>

      {showOptions && chat && (
        <ChatOptionsSheet
          chat={chat}
          isOwner={!chat.created_by || chat.created_by === me?.id}
          partner={players.find((p) => p.id !== me?.id)?.name ?? null}
          onMemory={() => {
            setShowOptions(false);
            setShowMemory(true);
          }}
          onTogether={(on) => void toggleTogether(on)}
          onDelete={() => void deleteChat()}
          onChat={setChat}
          onMembers={
            isGroup
              ? () => {
                  setShowOptions(false);
                  setShowMembers(true);
                }
              : undefined
          }
          onClose={() => setShowOptions(false)}
        />
      )}
      {showMembers && chat && (
        <GroupMembersSheet
          chat={chat}
          members={members}
          onChat={setChat}
          onSaved={(m) => {
            setMembers(m);
            setShowMembers(false);
            void reload();
          }}
          onClose={() => setShowMembers(false)}
        />
      )}
      {steerFor && (
        <SteerSheet
          title={steerFor.kind === 'next' ? 'Your next reply' : 'Try again with changes'}
          start={steerFor.kind === 'next' ? nextSteer : {}}
          goLabel={steerFor.kind === 'next' ? 'Done' : 'Write it'}
          onGo={(s) => {
            const target = steerFor;
            setSteerFor(null);
            if (target.kind === 'next') setNextSteer(s);
            else void regenerate(target.message, s);
          }}
          onClose={() => setSteerFor(null)}
        />
      )}
      {editQuick && <QuickRepliesSheet onClose={() => setEditQuick(false)} />}
      {showMemory && chat && (
        <MemorySheet chat={chat} onChatChange={setChat} onClose={() => setShowMemory(false)} />
      )}
      {pictureFor && (
        <PictureSheet
          chatId={id}
          message={pictureFor}
          autoOn={!!chat?.auto_picture}
          onAuto={(on) => void toggleAutoPicture(on)}
          onCreate={(prompt, shape, refs) => {
            const target = pictureFor;
            setPictureFor(null);
            void paint(target.id, prompt, shape, refs);
          }}
          onClose={() => setPictureFor(null)}
        />
      )}
      {viewing && (
        <PictureViewer
          id={viewing.id}
          prompt={viewing.prompt}
          onClose={() => setViewing(null)}
          onDelete={() => void deletePicture(viewing)}
          onAnimate={() => {
            setVideoFor({ pictureId: viewing.id });
            setViewing(null);
          }}
        />
      )}
      {videoFor && (
        <VideoSheet
          chatId={id}
          messageId={videoFor.messageId}
          pictureId={videoFor.pictureId}
          onStarted={(v) => {
            setVideos((vs) => [...vs, v]);
            setVideoFor(null);
            if (v.faces_note) setNote(v.faces_note);
          }}
          onClose={() => setVideoFor(null)}
        />
      )}
      {moreFor && (
        <ReplyActionsSheet
          message={moreFor}
          busy={sending}
          onClose={() => setMoreFor(null)}
          onPicture={() => setPictureFor(moreFor)}
          onVideo={() => setVideoFor({ messageId: moreFor.id })}
          onEdit={() => setEditingId(moreFor.id)}
          onNonsense={() => void nonsense(moreFor)}
          onComic={() => setComicFor(moreFor.id)}
          onSteer={() => setSteerFor({ kind: 'retry', message: moreFor })}
          onContinue={() => void continueReply(moreFor)}
          onDelete={() => void deleteMessage(moreFor)}
        />
      )}
      {comicFor && (
        <ComicSheet
          chatId={id}
          messageId={comicFor}
          onStarted={(c) => {
            setComics((cs) => [...cs, c]);
            setComicFor(null);
          }}
          onClose={() => setComicFor(null)}
        />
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
  editing,
  onEdit,
  onCancelEdit,
  onSaveEdit,
  onResendEdit,
  onBranch,
  onDelete,
  pictures,
  painting,
  onOpenPicture,
  videos,
  onMore,
  comics,
  onComicChange,
  onDeleteComic,
  onDeleteVideo,
  authorName,
  other,
  face,
}: {
  message: Message;
  speaking: boolean;
  busy: boolean;
  onSpeak: () => void;
  onRegenerate: () => void;
  editing: boolean;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (text: string) => Promise<void>;
  onResendEdit: (text: string) => void;
  onBranch: (step: number) => void;
  onDelete: () => void;
  pictures: Picture[];
  painting: number;
  onOpenPicture: (p: Picture) => void;
  videos: Video[];
  onMore: () => void;
  comics: Comic[];
  onComicChange: (c: Comic) => void;
  onDeleteComic: (c: Comic) => void;
  onDeleteVideo: (v: Video) => void;
  authorName?: string | null;
  other?: boolean;
  // The character's portrait, shown beside their messages.
  face?: { name: string; portrait_id?: string | null } | null;
}) {
  const isUser = message.role === 'user';
  const local = message.id === STREAMING || message.id === LOCAL_USER;
  const count = message.branch_count ?? 1;
  const index = message.branch_index ?? 0;
  return (
    <div className={`msg ${isUser ? 'user' : 'assistant'}${other ? ' other' : ''}${face ? ' has-face' : ''}`}>
      {face && <Avatar id={face.portrait_id} name={face.name} size={30} />}
      {authorName && <div className="msg-name">{authorName}</div>}
      {editing ? (
        <EditBox
          initial={message.content}
          isUser={isUser}
          busy={busy}
          onCancel={onCancelEdit}
          onSave={onSaveEdit}
          onResend={onResendEdit}
        />
      ) : (
        <div className="bubble" data-selectable="true">
          {message.content ? <StoryText text={message.content} /> : <span className="typing" aria-label="Writing">•••</span>}
        </div>
      )}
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
      {videos.length > 0 && (
        <div className="msg-videos">
          {videos.map((v) => (
            <VideoCard key={v.id} video={v} onDelete={() => onDeleteVideo(v)} />
          ))}
        </div>
      )}
      {comics.length > 0 && (
        <div className="msg-comics">
          {comics.map((c) => (
            <ComicCard key={c.id} comic={c} onChange={onComicChange} onDelete={() => onDeleteComic(c)} />
          ))}
        </div>
      )}
      {!local && <MessageExtras message={message} />}
      {!local && message.used_backup && (
        <div className="msg-note">Answered by a backup model{message.model ? ` · ${message.model.split('/').pop()}` : ''}</div>
      )}
      {!local && !editing && (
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
            <>
              <IconButton icon="edit" label="Edit message" onClick={onEdit} disabled={busy} size={18} />
              <IconButton icon="trash" label="Delete this message and what follows" onClick={onDelete} disabled={busy} size={18} />
            </>
          ) : (
            <>
              {message.parent_id && (
                <IconButton icon="retry" label="Try again" onClick={onRegenerate} disabled={busy} size={18} />
              )}
              <IconButton icon="more" label="More for this reply" onClick={onMore} size={18} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

// The ⋯ menu under a reply: the things you do now and then, so the row under every reply
// keeps only reading aloud, versions and try again.
function ReplyActionsSheet({
  message,
  busy,
  onClose,
  onPicture,
  onVideo,
  onEdit,
  onNonsense,
  onComic,
  onSteer,
  onContinue,
  onDelete,
}: {
  message: Message;
  busy: boolean;
  onClose: () => void;
  onPicture: () => void;
  onVideo: () => void;
  onEdit: () => void;
  onNonsense: () => void;
  onComic: () => void;
  onSteer: () => void;
  onContinue: () => void;
  onDelete: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(onClose, 700);
    } catch {
      onClose();
    }
  };
  return (
    <Sheet title="This reply" onClose={onClose}>
      <div className="card action-list">
        <button type="button" className="card-row link" onClick={run(onPicture)}>
          <Icon name="image" size={20} /> Picture this moment
        </button>
        <button type="button" className="card-row link" onClick={run(onVideo)}>
          <Icon name="film" size={20} /> Make a video
        </button>
        <button type="button" className="card-row link" onClick={run(onComic)}>
          <Icon name="comic" size={20} /> Make a comic of the story so far
        </button>
      </div>
      <div className="card action-list">
        <button type="button" className="card-row link" onClick={run(onContinue)} disabled={busy}>
          <Icon name="right" size={20} /> Continue this reply
        </button>
        {message.parent_id && (
          <button type="button" className="card-row link" onClick={run(onSteer)} disabled={busy}>
            <Icon name="retry" size={20} /> Try again with changes (length, tone…)
          </button>
        )}
        <button type="button" className="card-row link danger-text" onClick={run(onDelete)} disabled={busy}>
          <Icon name="trash" size={20} /> Delete this reply
        </button>
      </div>
      <div className="card action-list">
        <button type="button" className="card-row link" onClick={() => void copy()}>
          <Icon name="copy" size={20} /> {copied ? 'Copied' : 'Copy the text'}
        </button>
        <button type="button" className="card-row link" onClick={run(onEdit)} disabled={busy}>
          <Icon name="edit" size={20} /> Edit this reply
        </button>
        {message.parent_id && message.model && (
          <button type="button" className="card-row link" onClick={run(onNonsense)} disabled={busy}>
            <Icon name="thumbsDown" size={20} /> Reads like nonsense: write it again
          </button>
        )}
      </div>
      {message.parent_id && message.model && (
        <p className="hint">"Reads like nonsense" skips the host that wrote this one for this model from now on.</p>
      )}
    </Sheet>
  );
}

// Memory, playing together, and deleting the chat.
function ChatOptionsSheet({
  chat,
  isOwner,
  partner,
  onMemory,
  onTogether,
  onDelete,
  onChat,
  onMembers,
  onClose,
}: {
  chat: Chat;
  isOwner: boolean;
  partner: string | null;
  onMemory: () => void;
  onTogether: (on: boolean) => void;
  onDelete: () => void;
  onChat: (c: Chat) => void;
  onMembers?: () => void;
  onClose: () => void;
}) {
  const [other, setOther] = useState<string | null>(partner);
  const { me } = useApp();
  useEffect(() => {
    if (!other) api.users().then((us) => setOther(us.find((u) => u.id !== me?.id)?.name ?? null), () => {});
  }, [other, me?.id]);
  return (
    <Sheet title="Chat options" onClose={onClose}>
      <div className="card">
        <button type="button" className="card-row link" onClick={onMemory}>
          🧠 Memory &amp; instructions
        </button>
        {onMembers && (
          <button type="button" className="card-row link" onClick={onMembers}>
            👥 Members &amp; turns
          </button>
        )}
      </div>

      <PersonaChooser chat={chat} />

      <h3 className="sheet-subhead">Play together</h3>
      {isOwner ? (
        other ? (
          <>
            <div className="card">
              <label className="card-row toggle-row">
                <span>Play together with {other}</span>
                <input type="checkbox" className="switch" checked={!!chat.together} onChange={(e) => onTogether(e.target.checked)} />
              </label>
            </div>
            <p className="hint">
              {other} sees this chat in their Chats list and can write in it. You both see every message as it's written, and the AI
              replies to each of you. Turn it off to make the chat private again.
              {chat.adult ? ` ${other} needs Adult mode on to see an adult chat.` : ''}
            </p>
          </>
        ) : (
          <p className="hint">
            The other person needs their own account first: on the sign-in screen, "First time? Create an account" with the setup key.
          </p>
        )
      ) : (
        <>
          <p className="hint">{chat.owner_name ?? 'The other player'} shared this chat with you.</p>
          <div className="card">
            <button type="button" className="card-row link danger-text" onClick={() => confirm('Leave this chat? You won\'t see it any more.') && onTogether(false)}>
              Leave this chat
            </button>
          </div>
        </>
      )}

      <RemoteOptions chat={chat} />

      <WorldOptions chat={chat} />
      <CourseOptions chat={chat} onChat={onChat} />
      <ExportChatOptions chat={chat} />

      {isOwner && (
        <>
          <h3 className="sheet-subhead">Delete</h3>
          <div className="card">
            <button type="button" className="card-row link danger-text" onClick={onDelete}>
              Delete this chat
            </button>
          </div>
          <p className="hint">Deletes every message, memory, picture and video in it{chat.together ? ', for both of you' : ''}.</p>
        </>
      )}
    </Sheet>
  );
}

// Editing a message in place. Your own messages can also be sent again for a new reply.
export function EditBox({
  initial,
  isUser,
  busy,
  onCancel,
  onSave,
  onResend,
}: {
  initial: string;
  isUser: boolean;
  busy: boolean;
  onCancel: () => void;
  onSave: (text: string) => Promise<void>;
  onResend: (text: string) => void;
}) {
  const [text, setText] = useState(initial);
  const [saving, setSaving] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, window.innerHeight * 0.6)}px`;
  }, [text]);
  useEffect(() => {
    const el = box.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const changed = text.trim() && text.trim() !== initial.trim();
  return (
    <div className="edit-box">
      <textarea ref={box} value={text} onChange={(e) => setText(e.target.value)} aria-label="Edit message" />
      <div className="edit-actions">
        <button type="button" className="text-btn small" onClick={onCancel}>
          Cancel
        </button>
        <div className="grow" />
        {isUser && (
          <button
            type="button"
            className="text-btn small"
            disabled={!text.trim() || busy}
            onClick={() => onResend(text)}
            title="Keeps the old version and gets a new reply to this one"
          >
            Save &amp; new reply
          </button>
        )}
        <button
          type="button"
          className="text-btn small strong"
          disabled={!changed || saving}
          onClick={async () => {
            setSaving(true);
            await onSave(text.trim());
            setSaving(false);
          }}
        >
          Save
        </button>
      </div>
    </div>
  );
}

// Select any words in a message, then Speak or Copy them.
export function SelectionBar({ voiceId }: { voiceId: string | null }) {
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
export function MemorySheet({ chat, onChatChange, onClose }: { chat: Chat; onChatChange: (c: Chat) => void; onClose: () => void }) {
  const chatId = chat.id;
  const [items, setItems] = useState<Memory[] | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [instructions, setInstructions] = useState(chat.system_prompt ?? '');
  const [savedNote, setSavedNote] = useState(false);

  const saveInstructions = async () => {
    if (instructions.trim() === (chat.system_prompt ?? '')) return;
    try {
      onChatChange(await api.setChatInstructions(chatId, instructions));
      setSavedNote(true);
      setTimeout(() => setSavedNote(false), 1500);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const [summary, setSummary] = useState<ChatSummary | null>(null);
  const [summaryText, setSummaryText] = useState('');
  const [summarySaved, setSummarySaved] = useState(false);
  const load = useCallback(async () => {
    try {
      const [mems, s] = await Promise.all([api.memories(chatId), api.chatSummary(chatId)]);
      setItems(mems);
      setSummary(s.summary);
      setSummaryText(s.summary?.content ?? '');
    } catch (e) {
      setError(errorText(e));
    }
  }, [chatId]);
  const saveSummary = async () => {
    const text = summaryText.trim();
    if (!summary || !text || text === summary.content) return;
    try {
      await api.saveChatSummary(chatId, text);
      setSummary({ ...summary, content: text });
      setSummarySaved(true);
      setTimeout(() => setSummarySaved(false), 1500);
    } catch (e) {
      setError(errorText(e));
    }
  };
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
    <Sheet
      title="Memory & instructions"
      onClose={onClose}
      actions={
        <button
          type="button"
          className="text-btn strong"
          onClick={async () => {
            await saveInstructions();
            await saveSummary();
            onClose();
          }}
        >
          Done
        </button>
      }
    >
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <label className="field">
        <span>Instructions for this chat {savedNote && <span className="saved-note">Saved</span>}</span>
        <textarea
          rows={3}
          value={instructions}
          placeholder="Only for this chat, e.g. Keep it slow-burn. It's always night."
          onChange={(e) => setInstructions(e.target.value)}
          onBlur={() => void saveInstructions()}
        />
      </label>
      <h3 className="sheet-subhead">Memory</h3>
      <p className="hint">Facts the story should always remember. Pinned facts come first.</p>
      <div className="card">
        <label className="card-row toggle-row">
          <span>Add facts from the chat automatically</span>
          <input
            type="checkbox"
            className="switch"
            checked={chat.auto_memory !== false}
            onChange={async (e) => {
              try {
                onChatChange(await api.setAutoMemory(chatId, e.target.checked));
              } catch (err) {
                setError(errorText(err));
              }
            }}
          />
        </label>
      </div>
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
      {items?.some((m) => m.auto) && (
        <p className="footnote">Auto: added by the app from the chat. Edit one and it's yours. Faded ones came from another version of the chat and aren't used here.</p>
      )}
      {summary && (
        <>
          <h3 className="sheet-subhead">
            Story so far {summarySaved && <span className="saved-note">Saved</span>}
          </h3>
          <p className="hint">
            The chat is too long to send whole, so this summary of the first {summary.covers} messages goes in their place. It's kept up to date by
            itself; you can fix anything it got wrong.
          </p>
          <label className="field">
            <textarea rows={8} value={summaryText} aria-label="Story so far" onChange={(e) => setSummaryText(e.target.value)} onBlur={() => void saveSummary()} />
          </label>
        </>
      )}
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
    <li className={`memory-row${memory.on_branch === false ? ' off-branch' : ''}`}>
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
      {memory.auto && (
        <span className="memory-auto" title={memory.on_branch === false ? 'From another version of the chat' : 'Added by the app'}>
          Auto
        </span>
      )}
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
  const gens = message.rolls?.gens ?? [];
  const lore = message.lore_used ?? [];
  if (!ai && !lore.length && !gens.length) return null;
  return (
    <div className="msg-extras">
      {gens.length > 0 && <div className="msg-note">🎲 {gens.map((g) => `${g.name}: ${g.result}`).join(' · ')}</div>}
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
export function PictureSheet({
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
  onCreate: (prompt: string, shape: PictureShape, refs: PictureRef[]) => void;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState('');
  // Your own pictures for this one (clothes, a place, an object, a person to copy).
  const [refs, setRefs] = useState<(PictureRef & { preview: string })[]>([]);
  const refInput = useRef<HTMLInputElement>(null);
  const addRefs = async (files: FileList | null) => {
    for (const f of Array.from(files ?? []).slice(0, MAX_PICTURE_REFS - refs.length)) {
      try {
        const fileBase64 = await pictureToBase64(f);
        setRefs((rs) => (rs.length >= MAX_PICTURE_REFS ? rs : [...rs, { fileBase64, label: '', preview: URL.createObjectURL(f) }]));
      } catch (e) {
        setError(errorText(e));
      }
    }
  };
  const create = () => onCreate(prompt.trim(), shape, refs.map(({ fileBase64, label }) => ({ fileBase64, label: label.trim() })));
  const [writing, setWriting] = useState(true);
  const [shape, setShape] = useState<PictureShape>(() => {
    try {
      return (localStorage.getItem('pictureShape') as PictureShape) || 'portrait';
    } catch {
      return 'portrait';
    }
  });
  const [error, setError] = useState<string | null>(null);
  const [framing, setFraming] = useState<Framing>(rememberedFraming);

  const write = useCallback(async () => {
    setWriting(true);
    setError(null);
    try {
      setPrompt((await api.picturePrompt(chatId, message.id, framing)).prompt);
    } catch (e) {
      setError(errorText(e));
    }
    setWriting(false);
  }, [chatId, message.id, framing]);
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
        <button type="button" className="text-btn strong" disabled={!prompt.trim() || writing} onClick={create}>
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
        <CameraPicker value={framing} disabled={writing} onChange={setFraming} />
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
        <div className="field">
          <span>Your own pictures (optional)</span>
          {refs.length > 0 && (
            <ul className="ref-list">
              {refs.map((r, i) => (
                <li key={r.preview} className="ref-item">
                  <img src={r.preview} alt="" />
                  <input
                    value={r.label}
                    maxLength={200}
                    placeholder="What it shows, e.g. her dress"
                    aria-label={`What picture ${i + 1} shows`}
                    onChange={(e) => setRefs((rs) => rs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove picture ${i + 1}`}
                    onClick={() => setRefs((rs) => rs.filter((_, j) => j !== i))}
                  >
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {refs.length < MAX_PICTURE_REFS && (
            <button type="button" className="secondary" onClick={() => refInput.current?.click()}>
              ＋ Add a picture to copy from
            </button>
          )}
          <input
            ref={refInput}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => {
              void addRefs(e.target.files);
              e.target.value = '';
            }}
          />
          <p className="hint">
            Clothes, a place, an object or a person to copy into this picture. Say what each one shows. Uses Venice; in normal and adult chats alike.
          </p>
        </div>
        <button type="button" className="primary" disabled={!prompt.trim() || writing} onClick={create}>
          🎨 Create picture
        </button>
        <label className="toggle">
          <input type="checkbox" checked={autoOn} onChange={(e) => onAuto(e.target.checked)} />
          <span>Make a picture after every reply in this chat</span>
        </label>
        <p className="hint">
          Each picture costs a little (usually a few cents) on your OpenRouter or Venice account. You can keep chatting while it's
          made. Characters look more consistent when their Appearance is filled in (Library › Characters), and you do when
          you describe yourself in Settings › You in pictures.
        </p>
      </div>
    </Sheet>
  );
}

// The bar at the top of a chat or story while the remote is on: what it's doing, and Stop.
export function DeviceBar() {
  const device = useDeviceStatus();
  return (
    <div className={`device-bar${device.running ? ' on' : ''}`} role="status">
      <span className="dot" aria-hidden="true" />
      <span className="device-label">
        Remote: {device.label}
        {device.nonstop ? ' · nonstop' : ''}
        {device.queued ? ` · ${device.queued} waiting` : ''}
      </span>
      <button type="button" className="device-stop" onClick={() => deviceQueue.stop()}>
        Stop
      </button>
    </div>
  );
}

// What the remote does here. It's always on and nonstop (James's choice), so there's nothing
// to switch. Shared by chats and stories.
export function RemoteOptions({ chat }: { chat: Chat }) {
  return (
    <>
      <h3 className="sheet-subhead">Remote</h3>
      <p className="hint">
        The AI always runs your Pulse Remote device here, nonstop: it starts gently with the next reply and only changes the strength (1–7) as the{' '}
        {chat.mode === 'story' ? 'story' : 'scene'} goes, drifting a little between replies. Stop always stops it until the AI picks it back up. It also stops
        when you leave, or after 30 minutes with no messages. It only works in the Stories iPhone app, with the app open on screen.
        {!deviceAvailable() ? " You're not in the app right now, so nothing will happen here." : ''}
      </p>
    </>
  );
}
