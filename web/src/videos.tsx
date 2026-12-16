import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from './api';
import type { Framing, PictureShape, Video, VideoQuote } from './types';
import { CameraPicker, rememberedFraming } from './pictures';
import { Icon, IconButton, Sheet } from './ui';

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

function useVideoUrl(id: string, ready: boolean) {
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

// Choose what the video shows, its shape and length, see the price, then make it.
export function VideoSheet({
  chatId,
  messageId,
  pictureId,
  onStarted,
  onClose,
}: {
  chatId: string;
  messageId?: string;
  pictureId?: string;
  onStarted: (v: Video) => void;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [writing, setWriting] = useState(true);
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
  const [framing, setFraming] = useState<Framing>(rememberedFraming);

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
    void write();
  }, [write]);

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
    api.videoQuote(chatId, { pictureId, prompt: quotePrompt || undefined, duration, shape, audio }).then(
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
  }, [chatId, pictureId, quotePrompt, duration, shape, audio]);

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
      onStarted(await api.makeVideo(chatId, { messageId, pictureId, prompt: prompt.trim(), duration: shown, shape, audio }));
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
            placeholder={writing ? 'Writing a description…' : 'Describe the video'}
            disabled={writing}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>
        <button type="button" className="secondary" disabled={writing} onClick={() => void write()}>
          Write a new description
        </button>
        {!pictureId && <CameraPicker value={framing} disabled={writing} onChange={setFraming} />}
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
          Making one takes a few minutes; it appears in the chat when it's ready. Choose the video model in Settings › Videos.
        </p>
      </div>
    </Sheet>
  );
}
