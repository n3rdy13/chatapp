import { useEffect, useState } from 'react';
import { api, errorText } from './api';
import { pictureUrl, usePictureUrl } from './pictures';
import type { Comic, ComicLine, ComicPanel, ComicScript, ComicScriptPanel, PictureShape } from './types';
import { Icon, IconButton, Sheet } from './ui';

// Comics: the app writes a script from the story (what each panel shows, a caption and who
// says what), you change anything you like, then each panel is drawn as one picture on the
// server. The words are lettered on top here, never drawn into the picture, so they're
// always readable and you can change them for free.

const STYLES: { id: string; label: string; style: string }[] = [
  { id: 'comic', label: 'Comic book', style: 'Comic book art: bold clean ink outlines, flat colours with cel shading, dramatic lighting' },
  { id: 'manga', label: 'Manga', style: 'Black and white manga: crisp ink lines, screentone shading, expressive faces' },
  { id: 'novel', label: 'Graphic novel', style: 'Painted graphic novel: rich colours, painterly brushwork, moody cinematic lighting' },
  { id: 'cartoon', label: 'Cartoon', style: 'Bright cartoon: thick outlines, simple rounded shapes, cheerful saturated colours' },
  { id: 'own', label: 'My own', style: '' },
];
const COUNTS = [3, 4, 6];

function remembered<T extends string>(key: string, fallback: T): T {
  try {
    return (localStorage.getItem(key) as T) || fallback;
  } catch {
    return fallback;
  }
}
function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // private mode
  }
}

// ---------- making one ----------

export function ComicSheet({
  chatId,
  messageId,
  onStarted,
  onClose,
}: {
  chatId: string;
  messageId?: string;
  onStarted: (c: Comic) => void;
  onClose: () => void;
}) {
  const [count, setCount] = useState(() => Number(remembered('comicPanels', '4')) || 4);
  const [styleId, setStyleId] = useState<string>(() => remembered<string>('comicStyle', 'comic'));
  const [ownStyle, setOwnStyle] = useState<string>(() => remembered<string>('comicOwnStyle', ''));
  const [shape, setShape] = useState<PictureShape>(() => remembered<PictureShape>('comicShape', 'square'));
  const [script, setScript] = useState<ComicScript | null>(null);
  const [writing, setWriting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const style = styleId === 'own' ? ownStyle.trim() : (STYLES.find((s) => s.id === styleId)?.style ?? STYLES[0].style);

  const write = async () => {
    setWriting(true);
    setError(null);
    try {
      setScript(await api.comicScript(chatId, { messageId, panels: count }));
    } catch (e) {
      setError(errorText(e));
    }
    setWriting(false);
  };

  const setPanel = (i: number, p: ComicScriptPanel) => setScript((s) => (s ? { ...s, panels: s.panels.map((x, j) => (j === i ? p : x)) } : s));
  const removePanel = (i: number) => setScript((s) => (s ? { ...s, panels: s.panels.filter((_, j) => j !== i) } : s));

  const panels = script?.panels.filter((p) => p.scene.trim()) ?? [];
  const ready = !!script && panels.length > 0 && !starting && !writing && (styleId !== 'own' || !!style);

  const start = async () => {
    if (!script) return;
    setStarting(true);
    setError(null);
    try {
      const comic = await api.makeComic(chatId, {
        messageId,
        title: script.title,
        style,
        shape,
        panels: panels.map((p) => ({ ...p, lines: p.lines.filter((l) => l.text.trim()) })),
      });
      onStarted(comic);
    } catch (e) {
      setError(errorText(e));
      setStarting(false);
    }
  };

  const segments = <T extends string | number>(label: string, items: { id: T; label: string }[], value: T, pick: (v: T) => void) => (
    <div className="segments in-sheet" role="radiogroup" aria-label={label}>
      {items.map((it) => (
        <button key={String(it.id)} type="button" role="radio" aria-checked={value === it.id} className={value === it.id ? 'current' : ''} onClick={() => pick(it.id)}>
          {it.label}
        </button>
      ))}
    </div>
  );

  return (
    <Sheet
      title="Make a comic"
      onClose={onClose}
      actions={
        script ? (
          <button type="button" className="text-btn strong" disabled={!ready} onClick={() => void start()}>
            Draw
          </button>
        ) : undefined
      }
    >
      <div className="form">
        <div className="field">
          <span>Style</span>
          <div className="chip-row">
            {STYLES.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`pill${styleId === s.id ? ' on' : ''}`}
                aria-pressed={styleId === s.id}
                onClick={() => {
                  setStyleId(s.id);
                  remember('comicStyle', s.id);
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
          {styleId === 'own' && (
            <input
              type="text"
              value={ownStyle}
              placeholder="For example: watercolour, soft pastel colours"
              onChange={(e) => {
                setOwnStyle(e.target.value);
                remember('comicOwnStyle', e.target.value);
              }}
            />
          )}
        </div>
        {segments(
          'Panel shape',
          [
            { id: 'square' as PictureShape, label: 'Square' },
            { id: 'landscape' as PictureShape, label: 'Wide' },
            { id: 'portrait' as PictureShape, label: 'Tall' },
          ],
          shape,
          (s) => {
            setShape(s);
            remember('comicShape', s);
          },
        )}

        {!script ? (
          <>
            {segments(
              'Panels',
              COUNTS.map((n) => ({ id: n, label: `${n} panels` })),
              count,
              (n) => {
                setCount(n);
                remember('comicPanels', String(n));
              },
            )}
            <button type="button" className="primary" disabled={writing} onClick={() => void write()}>
              {writing ? 'Writing the script…' : '✍️ Write the script'}
            </button>
            <p className="hint">
              The script covers the story up to this reply. You can change every panel before anything is drawn, and writing it costs
              nothing extra.
            </p>
          </>
        ) : (
          <>
            <label className="field">
              <span>Title</span>
              <input type="text" value={script.title} onChange={(e) => setScript({ ...script, title: e.target.value })} />
            </label>
            {script.panels.map((p, i) => (
              <PanelEditor
                key={i}
                index={i}
                panel={p}
                onChange={(np) => setPanel(i, np)}
                onRemove={script.panels.length > 1 ? () => removePanel(i) : undefined}
              />
            ))}
            <button type="button" className="secondary" disabled={writing} onClick={() => void write()}>
              {writing ? 'Writing…' : 'Write a new script'}
            </button>
            <button type="button" className="primary" disabled={!ready} onClick={() => void start()}>
              🖼️ {starting ? 'Starting…' : `Draw ${panels.length} panel${panels.length === 1 ? '' : 's'}`}
            </button>
            <p className="hint">
              Each panel is one picture, so this costs the same as making {panels.length} picture{panels.length === 1 ? '' : 's'}. They're
              drawn one at a time, about a minute each. The comic shows up in the chat and fills in as panels finish, so you can keep
              chatting.
            </p>
          </>
        )}
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

function LinesEditor({ lines, onChange }: { lines: ComicLine[]; onChange: (l: ComicLine[]) => void }) {
  return (
    <>
      {lines.map((l, j) => (
        <div key={j} className="comic-line-edit">
          <input
            type="text"
            className="who"
            value={l.who}
            placeholder="Who"
            aria-label={`Line ${j + 1}: who says it`}
            onChange={(e) => onChange(lines.map((x, k) => (k === j ? { ...x, who: e.target.value } : x)))}
          />
          <input
            type="text"
            value={l.text}
            placeholder="What they say"
            aria-label={`Line ${j + 1}: what they say`}
            onChange={(e) => onChange(lines.map((x, k) => (k === j ? { ...x, text: e.target.value } : x)))}
          />
          <IconButton icon="close" label={`Remove line ${j + 1}`} size={16} onClick={() => onChange(lines.filter((_, k) => k !== j))} />
        </div>
      ))}
      {lines.length < 2 && (
        <button type="button" className="text-btn small" onClick={() => onChange([...lines, { who: '', text: '' }])}>
          + Add a spoken line
        </button>
      )}
    </>
  );
}

function PanelEditor({
  index,
  panel,
  onChange,
  onRemove,
}: {
  index: number;
  panel: ComicScriptPanel;
  onChange: (p: ComicScriptPanel) => void;
  onRemove?: () => void;
}) {
  return (
    <div className="card comic-panel-edit">
      <div className="comic-panel-edit-head">
        <strong>Panel {index + 1}</strong>
        {onRemove && (
          <button type="button" className="text-btn small danger-text" onClick={onRemove}>
            Remove
          </button>
        )}
      </div>
      <label className="field">
        <span>What it shows</span>
        <textarea rows={3} value={panel.scene} onChange={(e) => onChange({ ...panel, scene: e.target.value })} />
      </label>
      <label className="field">
        <span>Caption</span>
        <input type="text" value={panel.caption} placeholder="None" onChange={(e) => onChange({ ...panel, caption: e.target.value })} />
      </label>
      <LinesEditor lines={panel.lines} onChange={(lines) => onChange({ ...panel, lines })} />
    </div>
  );
}

// ---------- showing one ----------

function PanelView({ panel, shape, onOpen }: { panel: ComicPanel; shape: PictureShape; onOpen: () => void }) {
  const { url, error } = usePictureUrl(panel.picture_id);
  const state =
    panel.status === 'drawing'
      ? '🎨 Drawing…'
      : panel.status === 'waiting'
        ? 'Waiting its turn'
        : panel.status === 'failed'
          ? `Couldn't draw this panel. Tap to try again.`
          : error
            ? 'Picture unavailable'
            : '';
  return (
    <button type="button" className={`comic-panel ${shape}`} onClick={onOpen} aria-label="Panel: change the words or draw it again">
      {url ? <img src={url} alt={panel.scene} /> : <span className={`panel-state${panel.status === 'drawing' ? ' busy' : ''}`}>{state}</span>}
      {panel.caption && <span className="comic-caption">{panel.caption}</span>}
      {panel.lines.length > 0 && (
        <span className="comic-bubbles">
          {panel.lines.map((l, i) => (
            <span key={i} className="comic-bubble">
              {l.who && <b>{l.who}</b>}
              {l.text}
            </span>
          ))}
        </span>
      )}
    </button>
  );
}

export function ComicCard({ comic, onChange, onDelete }: { comic: Comic; onChange: (c: Comic) => void; onDelete: () => void }) {
  const [open, setOpen] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = comic.panels.filter((p) => p.status === 'done').length;
  const working = comic.status === 'working';
  const failed = comic.panels.filter((p) => p.status === 'failed').length;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await saveComicPage(comic);
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') setError(errorText(e));
    }
    setSaving(false);
  };

  return (
    <div className="comic-card">
      <div className="comic-title">{comic.title}</div>
      <div className="comic-panels">
        {comic.panels.map((p, i) => (
          <PanelView key={i} panel={p} shape={comic.shape} onOpen={() => setOpen(i)} />
        ))}
      </div>
      <div className="video-bar">
        <span className="small muted">
          {working ? `Drawing · ${done} of ${comic.panels.length} done` : failed ? `${failed} panel${failed === 1 ? '' : 's'} not drawn` : 'Tap a panel to change it'}
        </span>
        <span className="grow" />
        {!working && done > 0 && (
          <IconButton icon="download" label={saving ? 'Saving…' : 'Save the page as a picture'} onClick={() => void save()} disabled={saving} size={18} />
        )}
        <IconButton icon="trash" label="Delete comic" onClick={onDelete} size={18} />
      </div>
      {error && <p className="small form-error">{error}</p>}
      {open !== null && comic.panels[open] && (
        <PanelSheet comic={comic} index={open} onChange={onChange} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

// One panel: change its words (free), or draw it again (one picture).
function PanelSheet({ comic, index, onChange, onClose }: { comic: Comic; index: number; onChange: (c: Comic) => void; onClose: () => void }) {
  const panel = comic.panels[index];
  const [caption, setCaption] = useState(panel.caption);
  const [lines, setLines] = useState<ComicLine[]>(panel.lines);
  const [scene, setScene] = useState(panel.scene);
  const [title, setTitle] = useState(comic.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changedWords =
    caption.trim() !== panel.caption || JSON.stringify(lines.filter((l) => l.text.trim())) !== JSON.stringify(panel.lines) || title.trim() !== comic.title;

  const run = async (fn: () => Promise<Comic>) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await fn());
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={`Panel ${index + 1} of ${comic.panels.length}`}
      onClose={onClose}
      actions={
        <button
          type="button"
          className="text-btn strong"
          disabled={busy || !changedWords}
          onClick={() =>
            void run(() =>
              api.updateComic(comic.id, {
                ...(title.trim() !== comic.title ? { title } : {}),
                panel: { index, caption, lines: lines.filter((l) => l.text.trim()) },
              }),
            )
          }
        >
          Save
        </button>
      }
    >
      <div className="form">
        <label className="field">
          <span>Comic title</span>
          <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="field">
          <span>Caption</span>
          <input type="text" value={caption} placeholder="None" onChange={(e) => setCaption(e.target.value)} />
        </label>
        <LinesEditor lines={lines} onChange={setLines} />
        <p className="hint">Changing the words is free: they're lettered on top of the picture.</p>

        <h3 className="sheet-subhead">Draw it again</h3>
        {panel.error && <p className="form-error">{panel.error}</p>}
        <label className="field">
          <span>What it shows</span>
          <textarea rows={4} value={scene} onChange={(e) => setScene(e.target.value)} />
        </label>
        <button
          type="button"
          className="secondary"
          disabled={busy || comic.status === 'working' || !scene.trim()}
          onClick={() => void run(() => api.redrawPanel(comic.id, index, scene.trim() !== panel.scene ? scene.trim() : undefined))}
        >
          <Icon name="retry" size={18} /> Draw this panel again
        </button>
        <p className="hint">
          {comic.status === 'working' ? 'Wait until the other panels are drawn.' : 'Costs one picture. The old picture is replaced when the new one is ready.'}
        </p>
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

// ---------- saving the page as one picture ----------

const COMIC_FONT = "'Chalkboard SE', 'Comic Sans MS', 'Comic Neue', sans-serif";

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("A panel's picture couldn't be loaded."));
    img.src = src;
  });
}

function wrap(ctx: CanvasRenderingContext2D, text: string, max: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width > max && line) {
      out.push(line);
      line = word;
    } else line = next;
  }
  if (line) out.push(line);
  return out;
}

function box(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill: string) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#111';
  ctx.stroke();
}

// Draws the title and every drawn panel, with its words, onto one tall picture, then shares
// it (so it can go to Photos) or downloads it.
export async function saveComicPage(comic: Comic) {
  const W = 1080;
  const M = 36;
  const GAP = 28;
  const PW = W - 2 * M;
  const panels = comic.panels.filter((p) => p.status === 'done' && p.picture_id);
  const images = await Promise.all(panels.map(async (p) => loadImage(await pictureUrl(p.picture_id!))));
  const heights = images.map((img) => Math.round((PW * img.naturalHeight) / Math.max(1, img.naturalWidth)));
  const TITLE = 110;
  const H = TITLE + heights.reduce((a, b) => a + b + GAP, 0) + M - GAP;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fffdf7';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#111';
  ctx.textBaseline = 'top';
  ctx.font = `800 56px ${COMIC_FONT}`;
  ctx.textAlign = 'center';
  ctx.fillText(comic.title.toUpperCase(), W / 2, 30, PW);
  ctx.textAlign = 'left';

  let y = TITLE;
  panels.forEach((p, i) => {
    const h = heights[i];
    ctx.drawImage(images[i], M, y, PW, h);
    ctx.lineWidth = 8;
    ctx.strokeStyle = '#111';
    ctx.strokeRect(M, y, PW, h);

    if (p.caption) {
      ctx.font = `700 30px ${COMIC_FONT}`;
      const lines = wrap(ctx, p.caption.toUpperCase(), PW * 0.7 - 28);
      const bh = lines.length * 38 + 20;
      const bw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 28;
      box(ctx, M + 16, y + 16, bw, bh, 4, '#fff3b0');
      ctx.fillStyle = '#111';
      lines.forEach((l, k) => ctx.fillText(l, M + 30, y + 28 + k * 38));
    }

    // Speech bubbles stack up from the bottom of the panel, alternating left and right.
    let bottom = y + h - 18;
    [...p.lines].reverse().forEach((l, k) => {
      ctx.font = `700 30px ${COMIC_FONT}`;
      const lines = wrap(ctx, l.text.toUpperCase(), PW * 0.72 - 40);
      const nameH = l.who ? 30 : 0;
      ctx.font = `700 22px ${COMIC_FONT}`;
      const nameW = l.who ? ctx.measureText(l.who.toUpperCase()).width : 0;
      ctx.font = `700 30px ${COMIC_FONT}`;
      const bw = Math.max(nameW, ...lines.map((t) => ctx.measureText(t).width)) + 40;
      const bh = lines.length * 38 + nameH + 22;
      const left = (p.lines.length - 1 - k) % 2 === 0;
      const x = left ? M + 18 : M + PW - 18 - bw;
      const top = bottom - bh;
      box(ctx, x, top, bw, bh, 26, '#ffffff');
      ctx.fillStyle = '#111';
      if (l.who) {
        ctx.font = `700 22px ${COMIC_FONT}`;
        ctx.globalAlpha = 0.6;
        ctx.fillText(l.who.toUpperCase(), x + 20, top + 12);
        ctx.globalAlpha = 1;
      }
      ctx.font = `700 30px ${COMIC_FONT}`;
      lines.forEach((t, j) => ctx.fillText(t, x + 20, top + 12 + nameH + j * 38));
      bottom = top - 10;
    });
    y += h + GAP;
  });

  const blob: Blob = await new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't make the picture."))), 'image/png'),
  );
  const name = `${comic.title.replace(/[^\w -]+/g, '').trim() || 'comic'}.png`;
  const file = new File([blob], name, { type: 'image/png' });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], title: comic.title });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// Keeps comics that are still being drawn up to date.
export function useComicUpdates(comics: Comic[], update: (c: Comic | { id: string; gone: true }) => void) {
  const working = comics.filter((c) => c.status === 'working').map((c) => c.id).join(',');
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(async () => {
      for (const id of working.split(',')) {
        try {
          update(await api.comic(id));
        } catch (e: any) {
          if (e?.status === 404) update({ id, gone: true });
        }
      }
    }, 4000);
    return () => clearInterval(timer);
  }, [working, update]);
}
