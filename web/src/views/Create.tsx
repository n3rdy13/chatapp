import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorText, pictureToBase64 } from '../api';
import { parseEdits } from '../edits';
import { LookPicker } from '../lookPicker';
import { Avatar, CameraPicker, PictureImg, PictureViewer } from '../pictures';
import { useApp } from '../state';
import { ideaDraft, paintStudio, useMaking } from '../studio';
import type { Framing, Picture, PictureLook, PictureRef, PictureShape, StoryCharacter, Video } from '../types';
import { AdultBadge, AdultOption, Empty, ErrorBanner, Icon, IconButton, Sheet } from '../ui';
import { useVideoUrl, VideoCard, VideoSheet } from '../videos';

// The Create tab: make pictures and videos any time, without a chat or story. They're made the
// same way as in chats (same models, keys and settings) and kept here, for you only.

const PAGE = 24;
const MAX_PICTURE_REFS = 4;
const MAX_CREATE_CAST = 6;

export function Create() {
  const { adultUnlocked } = useApp();
  const [pictures, setPictures] = useState<Picture[] | null>(null);
  const [videos, setVideos] = useState<Video[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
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

  const paint = async (prompt: string, shape: PictureShape, adult: boolean, characterIds: string[], refs: PictureRef[]) => {
    setSheet(null);
    setError(null);
    setNotice(null);
    try {
      const created = await paintStudio({ prompt, shape, adult, characterIds, refs });
      if (created.faces?.length) setNotice(`Faces kept from ${created.faces.join(', ')}.`);
      else if (created.faces_note) setNotice(created.faces_note);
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
        {notice && (
          <p className="hint" role="status">
            {notice}
          </p>
        )}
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
            if (v.faces?.length) setNotice(`Video faces kept from ${v.faces.join(', ')}.`);
            else if (v.faces_note) setNotice(v.faces_note);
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
  onCreate: (prompt: string, shape: PictureShape, adult: boolean, characterIds: string[], refs: PictureRef[]) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(() => ideaDraft.get(canAdult).text);
  const [adult, setAdult] = useState(() => ideaDraft.get(canAdult).adult);
  const [characters, setCharacters] = useState<StoryCharacter[] | null>(null);
  const [cast, setCast] = useState<string[]>([]);
  const [refs, setRefs] = useState<(PictureRef & { preview: string })[]>([]);
  const refInput = useRef<HTMLInputElement>(null);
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
  // Whether choosing characters can actually keep their faces, and why not when it can't.
  const [faces, setFaces] = useState<{ ok: boolean; text: string } | null>(null);
  // The choices the description was last written with. Anything else still has to be worked in.
  const choices = [look.light, look.mood, look.style, framing === 'auto' ? undefined : framing, cast.join(',')].map((c) => c ?? '').join('|');
  const [workedIn, setWorkedIn] = useState('||||');
  const pending = choices !== workedIn && choices !== '||||';
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  useEffect(() => ideaDraft.set(text, adult), [text, adult]);
  useEffect(() => {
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
  }, []);
  // A character who is adult needs this picture to be 18+ too.
  useEffect(() => {
    if (adult || !characters) return;
    setCast((ids) => ids.filter((id) => !characters.find((c) => c.id === id)?.adult));
  }, [adult, characters]);
  useEffect(() => {
    let live = true;
    Promise.all([api.imageModels(), api.settings()]).then(
      ([models, current]) => {
        if (!live) return;
        const refInfo = models.refs;
        if (!refInfo?.configured) {
          setFaces({ ok: false, text: 'To keep faces the same, add a Venice key in Settings › Venice.' });
          return;
        }
        if (current.options.picture_refs === 'off') {
          setFaces({ ok: false, text: '“Keep faces the same” is off in Settings › Pictures.' });
          return;
        }
        const model = current.options.image_ref_model || (adult ? refInfo.auto.adult : refInfo.auto.normal);
        if (!model) {
          setFaces({ ok: false, text: 'No face-matching model is available. Pick one in Settings › Pictures.' });
          return;
        }
        setFaces({ ok: true, text: `Faces are kept with Venice using ${refInfo.models.find((m) => m.id === model)?.name ?? model}.` });
      },
      () => live && setFaces(null),
    );
    return () => void (live = false);
  }, [adult]);

  const fillIn = async (): Promise<string | null> => {
    setWriting(true);
    setError(null);
    try {
      const { prompt } = await api.studioPicturePrompt({
        idea: text.trim(),
        adult,
        framing,
        look,
        characterIds: cast.length ? cast : undefined,
      });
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
    onCreate(prompt, shape, adult, cast, refs.map(({ fileBase64, label }) => ({ fileBase64, label: label.trim() })));
  };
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
        <div className="field">
          <span>Characters in the picture (optional)</span>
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
                const full = !on && cast.length >= MAX_CREATE_CAST;
                return (
                  <li key={c.id}>
                    <label
                      className={`${on ? 'on' : ''}${full ? ' disabled' : ''}`}
                      title={
                        full
                          ? `Up to ${MAX_CREATE_CAST} characters at a time.`
                          : !c.portrait_id
                            ? 'No portrait yet: only their description is used. Add a portrait in Library › Characters to keep their face the same.'
                            : c.adult && !adult
                              ? 'Selecting this character turns on 18+ for this picture.'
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
                          if (cast.length >= MAX_CREATE_CAST) return;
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
          <p className="hint">Pick up to {MAX_CREATE_CAST}. Their portraits are sent with the description so they look like themselves each time.</p>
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
          {refs.length < MAX_PICTURE_REFS && (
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
          <p className="hint">Clothes, a place, an object or a person to copy into this picture. Say what each one shows. Uses Venice.</p>
        </div>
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
