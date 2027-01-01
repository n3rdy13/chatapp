import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText, pictureToBase64 } from './api';
import type { Framing, PictureRef, PictureShape, StoryCharacter, Video, VideoQuote } from './types';
import { Avatar, CameraPicker, rememberedFraming } from './pictures';
import { AdultBadge, AdultOption, Icon, IconButton, Sheet } from './ui';
import { ideaDraft } from './studio';

// Videos play straight from the server through a short-lived signed address, so the player can
// stream and seek. (Loading the whole file into memory as a blob made the iPhone's web view stall
// and go blank.) Links last 2 hours on the server; refresh well before that.
const LINK_LIFE_MS = 90 * 60_000;
const cache = new Map<string, { at: number; url: Promise<string> }>();
let generation = 0;

export function clearVideos() {
  generation++;
  cache.clear();
}

function load(id: string, fresh = false): Promise<string> {
  const hit = cache.get(id);
  if (hit && !fresh && Date.now() - hit.at < LINK_LIFE_MS) return hit.url;
  const url = api.videoLink(id).then((r) => r.url);
  const entry = { at: Date.now(), url };
  url.catch(() => cache.get(id) === entry && cache.delete(id));
  cache.set(id, entry);
  return url;
}

export function useVideoUrl(id: string, ready: boolean) {
  const [state, setState] = useState<{ id?: string; url: string | null; error: string | null }>({ url: null, error: null });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    const gen = generation;
    load(id, round > 0).then(
      (url) => live && gen === generation && setState({ id, url, error: null }),
      (e) => live && setState({ id, url: null, error: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [id, ready, round]);
  // If the player can't load the link (it ran out, or the server restarted), get a new one once.
  const onError = useCallback(() => setRound((r) => (r < 1 ? r + 1 : r)), []);
  const shown = state.id === id ? state : { url: null, error: null };
  return { ...shown, onError };
}

const money = (usd: number) => (usd < 0.995 ? `${Math.round(usd * 100)}¢` : `$${usd.toFixed(2)}`);

// A video in the chat: still being made, failed, or ready to play.
export function VideoCard({ video, onDelete }: { video: Video; onDelete: () => void }) {
  const { url, error, onError } = useVideoUrl(video.id, video.status === 'done');
  const [showPrompt, setShowPrompt] = useState(false);
  if (video.status === 'working') {
    const pct = video.progress ? Math.round(video.progress * 100) : null;
    return (
      <div className="video-card working" role="status">
        <span>🎬 Making a video{pct ? ` · ${pct}%` : '…'}</span>
        <span className="small muted">It usually takes 1 to 5 minutes. You can keep chatting.</span>
        {pct !== null && (
          <span className="video-progress">
            <span style={{ width: `${pct}%` }} />
          </span>
        )}
      </div>
    );
  }
  if (video.status === 'failed') {
    return (
      <div className="video-card failed">
        <span>🎬 The video couldn't be made.</span>
        {video.error && <span className="small">{video.error}</span>}
        <button type="button" className="text-btn small" onClick={onDelete}>
          Remove
        </button>
      </div>
    );
  }
  return (
    <div className="video-card done">
      {url ? (
        <video src={url} controls playsInline loop preload="metadata" aria-label="Story video" onError={onError} />
      ) : (
        <div className="picture-loading video-loading">{error ? 'Video unavailable' : ''}</div>
      )}
      <div className="video-bar">
        <button type="button" className="text-btn small" onClick={() => setShowPrompt((v) => !v)}>
          {showPrompt ? 'Hide description' : 'Description'}
        </button>
        <span className="grow" />
        {video.cost ? <span className="small muted">{money(video.cost)}</span> : null}
        {url && (
          <a className="icon-btn" href={url} download={`story-video-${video.id}.mp4`} aria-label="Save video" title="Save video">
            <Icon name="download" size={18} />
          </a>
        )}
        <IconButton icon="trash" label="Delete video" onClick={onDelete} size={18} />
      </div>
      {showPrompt && <p className="small video-prompt">{video.prompt}</p>}
    </div>
  );
}

const LENGTHS = [5, 10];
const MAX_VIDEO_REFS = 4;
const MAX_VIDEO_CAST = 6;

// Choose what the video shows, its shape and length, see the price, then make it.
// Without a chat (the Create tab), you say what it shows, and the app can fill in the details.
export function VideoSheet({
  chatId,
  messageId,
  pictureId,
  canAdult = false,
  onStarted,
  onClose,
}: {
  chatId: string | null;
  // Create tab: offer 18+ (Adult mode is on).
  canAdult?: boolean;
  messageId?: string;
  pictureId?: string;
  onStarted: (v: Video) => void;
  onClose: () => void;
}) {
  // Your own idea, rather than a moment from a chat or a picture to animate.
  const fromIdea = !chatId && !pictureId;
  const [prompt, setPrompt] = useState(() => (fromIdea ? ideaDraft.get(canAdult).text : ''));
  const [adult, setAdult] = useState(() => fromIdea && ideaDraft.get(canAdult).adult);
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(fromIdea ? null : []);
  const [cast, setCast] = useState<string[]>([]);
  const [refs, setRefs] = useState<(PictureRef & { preview: string })[]>([]);
  const refInput = useRef<HTMLInputElement>(null);
  const [faces, setFaces] = useState<{ ok: boolean; text: string } | null>(null);
  const [writing, setWriting] = useState(!fromIdea);
  // The camera choice the description was last written for.
  const [workedIn, setWorkedIn] = useState('auto|');
  const [shape, setShape] = useState<PictureShape>(() => {
    try {
      return (localStorage.getItem('videoShape') as PictureShape) || 'portrait';
    } catch {
      return 'portrait';
    }
  });
  const [duration, setDuration] = useState(5);
  const [audio, setAudio] = useState(true);
  const [quote, setQuote] = useState<VideoQuote | null>(null);
  const [quoting, setQuoting] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [framing, setFraming] = useState<Framing>(() => (fromIdea ? 'auto' : rememberedFraming()));
  const castKey = cast.join(',');
  const choicesKey = `${framing}|${castKey}`;
  const refsKey = refs.map((r) => r.preview).join('|');
  useEffect(() => {
    if (fromIdea) ideaDraft.set(prompt, adult);
  }, [fromIdea, prompt, adult]);
  useEffect(() => {
    if (!fromIdea) return;
    let live = true;
    api.characters().then(
      (cs) => live && setCharacters(cs),
      (e) => {
        if (!live) return;
        setCharacters([]);
        setError(errorText(e));
      },
    );
    return () => void (live = false);
  }, [fromIdea]);
  // An adult character needs this video to be 18+ too.
  useEffect(() => {
    if (!fromIdea || adult || !characters) return;
    setCast((ids) => ids.filter((id) => !characters.find((c) => c.id === id)?.adult));
  }, [adult, characters, fromIdea]);
  useEffect(() => {
    if (!fromIdea) return;
    let live = true;
    Promise.all([api.videoModels(), api.settings()]).then(
      ([models, current]) => {
        if (!live) return;
        const venice = models.providers.venice;
        if (!venice.configured) {
          setFaces({ ok: false, text: 'To keep faces the same, add a Venice key in Settings › Venice.' });
          return;
        }
        if (current.options.picture_refs === 'off') {
          setFaces({ ok: false, text: '“Keep faces the same” is off in Settings › Pictures.' });
          return;
        }
        const usable = venice.models.filter((m) => m.refs && (!adult || m.uncensored));
        if (!usable.length) {
          setFaces({ ok: false, text: 'No reference-to-video model is available. See Settings › Videos.' });
          return;
        }
        setFaces({ ok: true, text: 'Faces are kept with a Venice reference-to-video model.' });
      },
      () => live && setFaces(null),
    );
    return () => void (live = false);
  }, [adult, fromIdea]);

  const write = useCallback(async () => {
    setWriting(true);
    setError(null);
    try {
      setPrompt((await api.videoPrompt(chatId, { messageId, pictureId, framing: pictureId ? undefined : framing })).prompt);
    } catch (e) {
      setError(errorText(e));
    }
    setWriting(false);
  }, [chatId, messageId, pictureId, framing]);
  useEffect(() => {
    if (!fromIdea) void write();
  }, [write, fromIdea]);

  // Create tab: the writer turns your idea into a full description, with the chosen camera.
  const fillIn = async (): Promise<string | null> => {
    setWriting(true);
    setError(null);
    try {
      const { prompt: written } = await api.videoPrompt(null, {
        idea: prompt.trim(),
        framing,
        adult,
        characterIds: cast.length ? cast : undefined,
      });
      setPrompt(written);
      setWorkedIn(choicesKey);
      return written;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      setWriting(false);
    }
  };
  const addRefs = async (files: FileList | null) => {
    for (const f of Array.from(files ?? []).slice(0, MAX_VIDEO_REFS - refs.length)) {
      try {
        const fileBase64 = await pictureToBase64(f);
        setRefs((rs) => (rs.length >= MAX_VIDEO_REFS ? rs : [...rs, { fileBase64, label: '', preview: URL.createObjectURL(f) }]));
      } catch (e) {
        setError(errorText(e));
      }
    }
  };

  // The description goes along with the price check (a moment after you stop typing): when
  // the people in it have portraits, a model that keeps their faces the same is used.
  const [quotePrompt, setQuotePrompt] = useState('');
  useEffect(() => {
    if (writing || pictureId) return;
    const t = setTimeout(() => setQuotePrompt(prompt.trim()), 700);
    return () => clearTimeout(t);
  }, [prompt, writing, pictureId]);

  useEffect(() => {
    let live = true;
    setQuoting(true);
    const quotedRefs = fromIdea && refs.length ? refs.map(({ fileBase64, label }) => ({ fileBase64, label: label.trim() })) : undefined;
    api
      .videoQuote(chatId, {
        pictureId,
        prompt: quotePrompt || undefined,
        duration,
        shape,
        audio,
        ...(fromIdea ? { adult, characterIds: cast.length ? cast : undefined, refs: quotedRefs } : {}),
      })
      .then(
        (q) => {
          if (!live) return;
          setQuote(q);
          setQuoting(false);
        },
        (e) => {
          if (!live) return;
          setQuote(null);
          setError(errorText(e));
          setQuoting(false);
        },
      );
    return () => {
      live = false;
    };
  }, [chatId, pictureId, quotePrompt, duration, shape, audio, fromIdea, adult, castKey, refsKey]);

  const pickShape = (s: PictureShape) => {
    setShape(s);
    try {
      localStorage.setItem('videoShape', s);
    } catch {
      // private mode
    }
  };

  // Offer a short and a longer option the model can make (plus its own lengths if they differ).
  const lengths = quote?.durations.length
    ? [...new Set(LENGTHS.map((l) => quote.durations.reduce((a, b) => (Math.abs(b - l) < Math.abs(a - l) ? b : a))))]
    : LENGTHS;
  const shown = quote ? quote.duration : duration;
  const price =
    quote?.usd != null ? `${quote.estimated ? 'about ' : ''}${money(quote.usd)}` : quote ? 'shown on your account afterwards' : '';
  const ready = !!prompt.trim() && !writing && !!quote && !starting;

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      // A camera or character choice that isn't in the description yet is worked in first.
      const needsWriting = fromIdea && choicesKey !== workedIn && (framing !== 'auto' || cast.length > 0);
      const text = needsWriting ? await fillIn() : prompt;
      if (text === null) return setStarting(false);
      const ownRefs = fromIdea && refs.length ? refs.map(({ fileBase64, label }) => ({ fileBase64, label: label.trim() })) : undefined;
      const video = await api.makeVideo(chatId, {
        messageId,
        pictureId,
        prompt: text.trim(),
        duration: shown,
        shape,
        audio,
        ...(fromIdea ? { adult, characterIds: cast.length ? cast : undefined, refs: ownRefs } : {}),
      });
      if (fromIdea) ideaDraft.set('', adult);
      onStarted(video);
    } catch (e) {
      setError(errorText(e));
      setStarting(false);
    }
  };

  return (
    <Sheet
      title={pictureId ? 'Animate picture' : 'Make a video'}
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={!ready} onClick={() => void start()}>
          Make
        </button>
      }
    >
      <div className="form">
        <label className="field">
          <span>{pictureId ? 'How the picture moves' : 'What the video shows'}</span>
          <textarea
            rows={6}
            value={writing ? '' : prompt}
            placeholder={writing ? 'Writing a description…' : fromIdea ? 'A fox running through fresh snow at sunrise' : 'Describe the video'}
            disabled={writing}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>
        {fromIdea ? (
          <button type="button" className="secondary" disabled={writing || !prompt.trim()} onClick={() => void fillIn()}>
            Fill in the details for me
          </button>
        ) : (
          <button type="button" className="secondary" disabled={writing} onClick={() => void write()}>
            Write a new description
          </button>
        )}
        {fromIdea && canAdult && <AdultOption checked={adult} onChange={setAdult} />}
        {fromIdea && (
          <>
            <div className="field">
              <span>Characters in the video (optional)</span>
              {characters === null ? (
                <p className="hint">Loading characters…</p>
              ) : characters.length === 0 ? (
                <p className="hint">
                  No characters yet. Add one in <a href="#/library/characters">Library › Characters</a>, then choose them here to keep their face the same.
                </p>
              ) : (
                <ul className="cast-pick">
                  {characters.map((c) => {
                    const on = cast.includes(c.id);
                    const full = !on && cast.length >= MAX_VIDEO_CAST;
                    return (
                      <li key={c.id}>
                        <label
                          className={`${on ? 'on' : ''}${full ? ' disabled' : ''}`}
                          title={
                            full
                              ? `Up to ${MAX_VIDEO_CAST} characters at a time.`
                              : !c.portrait_id
                                ? 'No portrait yet: only their description is used. Add a portrait in Library › Characters to keep their face the same.'
                                : c.adult && !adult
                                  ? 'Selecting this character turns on 18+ for this video.'
                                  : undefined
                          }
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            disabled={full || writing}
                            onChange={(e) => {
                              if (!e.target.checked) {
                                setCast((ids) => ids.filter((id) => id !== c.id));
                                return;
                              }
                              if (cast.length >= MAX_VIDEO_CAST) return;
                              setCast((ids) => (ids.includes(c.id) ? ids : [...ids, c.id]));
                              if (c.adult) setAdult(true);
                            }}
                          />
                          <Avatar id={c.portrait_id} name={c.name} size={32} />
                          <span>
                            {c.name} {c.adult && <AdultBadge />}
                            {!c.portrait_id && <small className="hint"> no portrait</small>}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
              {faces && (cast.length > 0 || !faces.ok) && <p className={`hint${faces.ok ? '' : ' warn'}`}>{faces.text}</p>}
              {cast.length > 0 && characters?.some((c) => cast.includes(c.id) && !c.portrait_id) && (
                <p className="hint">Characters without a portrait only guide the description. Add a portrait in Library › Characters to keep their face the same.</p>
              )}
              <p className="hint">Pick up to {MAX_VIDEO_CAST}. Their portraits are sent with the description so they look like themselves each time.</p>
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
                        disabled={writing}
                        placeholder="What it shows, e.g. her dress"
                        aria-label={`What picture ${i + 1} shows`}
                        onChange={(e) => setRefs((rs) => rs.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={writing}
                        aria-label={`Remove picture ${i + 1}`}
                        onClick={() => setRefs((rs) => rs.filter((_, j) => j !== i))}
                      >
                        <Icon name="close" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {refs.length < MAX_VIDEO_REFS && (
                <button type="button" className="secondary" disabled={writing} onClick={() => refInput.current?.click()}>
                  ＋ Add a picture to copy from
                </button>
              )}
              <input
                ref={refInput}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                hidden
                disabled={writing}
                onChange={(e) => {
                  void addRefs(e.target.files);
                  e.target.value = '';
                }}
              />
              <p className="hint">Clothes, a place, an object or a person to copy into this video. Say what each one shows. Uses Venice.</p>
            </div>
          </>
        )}
        {!pictureId && <CameraPicker value={framing} disabled={writing} remember={!fromIdea} onChange={setFraming} />}
        {!pictureId && (
          <div className="segments in-sheet" role="radiogroup" aria-label="Shape">
            {(['portrait', 'square', 'landscape'] as PictureShape[]).map((s) => (
              <button key={s} type="button" role="radio" aria-checked={shape === s} className={shape === s ? 'current' : ''} onClick={() => pickShape(s)}>
                {s === 'portrait' ? 'Tall' : s === 'square' ? 'Square' : 'Wide'}
              </button>
            ))}
          </div>
        )}
        <div className="segments in-sheet" role="radiogroup" aria-label="Length">
          {lengths.map((l) => (
            <button key={l} type="button" role="radio" aria-checked={shown === l} className={shown === l ? 'current' : ''} onClick={() => setDuration(l)}>
              {l} seconds
            </button>
          ))}
        </div>
        {quote?.audioOptional && (
          <label className="toggle">
            <input type="checkbox" checked={audio} onChange={(e) => setAudio(e.target.checked)} />
            <span>With sound</span>
          </label>
        )}
        <div className="video-price" aria-live="polite">
          {quoting ? (
            'Checking the price…'
          ) : quote ? (
            <>
              <strong>Price: {price}</strong>
              <span className="small muted">
                {quote.name} · {shown} seconds{quote.audio ? (audio || !quote.audioOptional ? ' · with sound' : ' · no sound') : ''}
              </span>
              {!!quote.faces?.length && (
                <span className="small muted">
                  Keeps {quote.faces.join(' and ')} looking like {quote.faces.length === 1 ? 'their picture' : 'their pictures'}
                </span>
              )}
            </>
          ) : null}
        </div>
        {error && <p className="form-error">{error}</p>}
        <button type="button" className="primary" disabled={!ready} onClick={() => void start()}>
          🎬 {starting ? 'Starting…' : `Make video${quote?.usd != null ? ` · ${money(quote.usd)}` : ''}`}
        </button>
        <p className="hint">
          Videos cost more than pictures and are paid from your {quote?.model.startsWith('venice:') ? 'Venice' : 'OpenRouter'} account.
          Making one takes a few minutes; it appears {chatId ? 'in the chat' : 'on the Create tab'} when it's ready. Choose the video model in Settings › Videos.
        </p>
      </div>
    </Sheet>
  );
}
