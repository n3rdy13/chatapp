import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorText } from '../api';
import { parseEdits } from '../edits';
import { LookPicker } from '../lookPicker';
import { CameraPicker, PictureImg, PictureViewer } from '../pictures';
import { useApp } from '../state';
import { ideaDraft, paintStudio, useMaking } from '../studio';
import type { Framing, Picture, PictureLook, PictureShape, Video } from '../types';
import { AdultBadge, AdultOption, Empty, ErrorBanner, Icon, IconButton, Sheet } from '../ui';
import { useVideoUrl, VideoCard, VideoSheet } from '../videos';

// The Create tab: make pictures and videos any time, without a chat or story. They're made the
// same way as in chats (same models, keys and settings) and kept here, for you only.

const PAGE = 24;

export function Create() {
  const { adultUnlocked } = useApp();
  const [pictures, setPictures] = useState<Picture[] | null>(null);
  const [videos, setVideos] = useState<Video[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'picture' | 'video' | { animate: string } | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [watching, setWatching] = useState<string | null>(null);
  // Only so many at once: each picture is loaded at full size.
  const [limit, setLimit] = useState(PAGE);
  const making = useMaking();

  const load = useCallback(async () => {
    try {
      const [ps, vs] = await Promise.all([api.studioPictures(), api.studioVideos()]);
      setPictures(ps);
      setVideos(vs);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  // Also when a picture finishes, even one started before you left this tab and came back.
  useEffect(() => {
    void load();
  }, [load, adultUnlocked, making.length]);

  // Videos are made on the server in the background; check on unfinished ones.
  const working = videos.filter((v) => v.status === 'working').map((v) => v.id).join(',');
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(async () => {
      for (const id of working.split(',')) {
        try {
          const fresh = await api.video(id);
          setVideos((vs) => vs.map((v) => (v.id === id ? fresh : v)));
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) setVideos((vs) => vs.filter((v) => v.id !== id));
        }
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [working]);

  const paint = async (prompt: string, shape: PictureShape, adult: boolean) => {
    setSheet(null);
    setError(null);
    try {
      await paintStudio({ prompt, shape, adult });
    } catch (e) {
      // Put the words back, so nothing has to be typed again.
      if (!ideaDraft.get(true).text) ideaDraft.set(prompt, adult);
      setError(errorText(e));
    }
  };
  const removePicture = async (p: Picture) => {
    if (!confirm("Delete this picture? This can't be undone.")) return;
    try {
      await api.deletePicture(p.id);
      setPictures((ps) => ps?.filter((x) => x.id !== p.id) ?? null);
      setViewing(null);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const removeVideo = async (v: Video) => {
    if (v.status !== 'failed' && !confirm("Delete this video? This can't be undone.")) return;
    try {
      await api.deleteVideo(v.id);
      setVideos((vs) => vs.filter((x) => x.id !== v.id));
      setWatching(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const items = [...(pictures ?? []).map((p) => ({ at: p.created_at ?? '', picture: p, video: null })), ...videos.map((v) => ({ at: v.created_at ?? '', picture: null, video: v }))].sort(
    (a, b) => b.at.localeCompare(a.at),
  );
  const open = pictures?.find((p) => p.id === viewing);
  const playing = videos.find((v) => v.id === watching);

  return (
    <>
      <header className="home-bar">
        <h1>Create</h1>
      </header>
      <main className="page home">
        <ErrorBanner error={error} onClose={() => setError(null)} />
        <div className="make-row">
          <button type="button" onClick={() => setSheet('picture')}>
            <Icon name="image" size={26} />
            Picture
          </button>
          <button type="button" onClick={() => setSheet('video')}>
            <Icon name="film" size={26} />
            Video
          </button>
        </div>
        {pictures && !items.length && !making.length && (
          <Empty title="Nothing here yet">Tap Picture or Video and say what you want to see. Everything you make here is kept here, and only you can see it.</Empty>
        )}
        {(items.length > 0 || making.length > 0) && (
          <div className="made-grid">
            {making.map((m) => (
              <div key={`m${m.key}`} className="made-tile busy" role="status">
                Making a picture…
              </div>
            ))}
            {items.slice(0, limit).map(({ picture, video }) =>
              picture ? (
                <button key={picture.id} type="button" className="made-tile" aria-label={`Open picture: ${picture.prompt.slice(0, 80)}`} onClick={() => setViewing(picture.id)}>
                  <PictureImg id={picture.id} alt="" edits={parseEdits(picture.edits)} />
                  {picture.adult && <AdultBadge />}
                </button>
              ) : (
                <VideoTile key={video!.id} video={video!} onOpen={() => setWatching(video!.id)} />
              ),
            )}
          </div>
        )}
        {items.length > limit && (
          <button type="button" className="secondary made-more" onClick={() => setLimit((n) => n + PAGE)}>
            Show more
          </button>
        )}
      </main>

      {sheet === 'picture' && <IdeaSheet canAdult={adultUnlocked} onCreate={(...a) => void paint(...a)} onClose={() => setSheet(null)} />}
      {sheet && sheet !== 'picture' && (
        <VideoSheet
          chatId={null}
          pictureId={sheet === 'video' ? undefined : sheet.animate}
          canAdult={adultUnlocked}
          onStarted={(v) => {
            setVideos((vs) => [v, ...vs]);
            setSheet(null);
          }}
          onClose={() => setSheet(null)}
        />
      )}
      {open && (
        <PictureViewer
          id={open.id}
          prompt={open.prompt}
          onClose={() => setViewing(null)}
          onDelete={() => void removePicture(open)}
          edits={parseEdits(open.edits)}
          onSaveEdits={async (next) => {
            await api.savePictureEdits(open.id, next);
            const edits = next ? JSON.stringify(next) : null;
            setPictures((ps) => ps?.map((p) => (p.id === open.id ? { ...p, edits } : p)) ?? null);
          }}
          onAnimate={() => {
            setViewing(null);
            setSheet({ animate: open.id });
          }}
        />
      )}
      {playing && (
        <div className="viewer" role="dialog" aria-modal="true" aria-label="Video">
          <div className="viewer-bar">
            <IconButton icon="close" label="Close video" onClick={() => setWatching(null)} />
          </div>
          <div className="viewer-body made-video">
            <VideoCard video={playing} onDelete={() => void removeVideo(playing)} />
          </div>
        </div>
      )}
    </>
  );
}

// A video in the grid: being made, failed, or its first frame.
function VideoTile({ video, onOpen }: { video: Video; onOpen: () => void }) {
  const { url, onError } = useVideoUrl(video.id, video.status === 'done');
  if (video.status === 'working') {
    return (
      <div className="made-tile busy" role="status">
        Making a video{video.progress ? ` · ${Math.round(video.progress * 100)}%` : '…'}
        <small>Usually 1 to 5 minutes</small>
      </div>
    );
  }
  return (
    <button type="button" className={`made-tile${video.status === 'failed' ? ' busy failed' : ''}`} aria-label={`Open video: ${video.prompt.slice(0, 80)}`} onClick={onOpen}>
      {video.status === 'failed' ? (
        <>
          Video couldn't be made
          <small>Tap to see why</small>
        </>
      ) : (
        <>
          {url && <video src={`${url}#t=0.1`} muted playsInline preload="metadata" tabIndex={-1} onError={onError} />}
          <span className="made-play">
            <Icon name="film" size={18} />
          </span>
        </>
      )}
      {video.adult && <AdultBadge />}
    </button>
  );
}

const SHAPES: [PictureShape, string][] = [
  ['portrait', 'Tall'],
  ['square', 'Square'],
  ['landscape', 'Wide'],
];

// Say what you want to see. Your words are used as they are, unless you ask for the details to
// be filled in or pick a light, mood, style or camera (those are worked into the description).
function IdeaSheet({
  canAdult,
  onCreate,
  onClose,
}: {
  canAdult: boolean;
  onCreate: (prompt: string, shape: PictureShape, adult: boolean) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(() => ideaDraft.get(canAdult).text);
  const [adult, setAdult] = useState(() => ideaDraft.get(canAdult).adult);
  const [look, setLook] = useState<PictureLook>({});
  const [framing, setFraming] = useState<Framing>('auto');
  const [shape, setShape] = useState<PictureShape>(() => {
    try {
      return (localStorage.getItem('pictureShape') as PictureShape) || 'portrait';
    } catch {
      return 'portrait';
    }
  });
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The choices the description was last written with. Anything else still has to be worked in.
  const choices = [look.light, look.mood, look.style, framing === 'auto' ? undefined : framing].map((c) => c ?? '').join('|');
  const [workedIn, setWorkedIn] = useState('|||');
  const pending = choices !== workedIn && choices !== '|||';
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  useEffect(() => ideaDraft.set(text, adult), [text, adult]);

  const fillIn = async (): Promise<string | null> => {
    setWriting(true);
    setError(null);
    try {
      const { prompt } = await api.studioPicturePrompt({ idea: text.trim(), adult, framing, look });
      setText(prompt);
      setWorkedIn(choices);
      return prompt;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      setWriting(false);
    }
  };
  const create = async () => {
    const prompt = pending ? await fillIn() : text.trim();
    // Closed while the description was being written: don't spend money on it.
    if (!prompt || !live.current) return;
    ideaDraft.set('', adult);
    onCreate(prompt, shape, adult);
  };
  const ready = !!text.trim() && !writing;

  return (
    <Sheet
      title="Make a picture"
      onClose={onClose}
      actions={
        <button type="button" className="text-btn strong" disabled={!ready} onClick={() => void create()}>
          Create
        </button>
      }
    >
      <div className="form">
        <label className="field">
          <span>What the picture shows</span>
          <textarea
            rows={6}
            maxLength={6000}
            value={writing ? '' : text}
            placeholder={writing ? 'Writing the description…' : 'A lighthouse on a cliff in a storm'}
            disabled={writing}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        {error && <p className="form-error">{error}</p>}
        <button type="button" className="secondary" disabled={!ready} onClick={() => void fillIn()}>
          Fill in the details for me
        </button>
        {canAdult && <AdultOption checked={adult} onChange={setAdult} />}
        <LookPicker value={look} onChange={setLook} />
        <CameraPicker value={framing} disabled={writing} remember={false} onChange={setFraming} />
        <div className="segments in-sheet" role="radiogroup" aria-label="Shape">
          {SHAPES.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={shape === id}
              className={shape === id ? 'current' : ''}
              onClick={() => {
                setShape(id);
                try {
                  localStorage.setItem('pictureShape', id);
                } catch {
                  // private mode
                }
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <button type="button" className="primary" disabled={!ready} onClick={() => void create()}>
          🎨 {writing ? 'Writing the description…' : 'Create picture'}
        </button>
        <p className="hint">
          {pending ? 'Your choices above are worked into the description first. ' : ''}
          Each picture costs a little (usually a few cents) on your OpenRouter or Venice account, the same as in chats. Choose the picture model in
          Settings › Pictures.
        </p>
      </div>
    </Sheet>
  );
}
