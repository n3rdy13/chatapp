import { useEffect, useState } from 'react';
import { api, errorText } from './api';
import { Icon, IconButton } from './ui';
import type { Framing } from './types';
import { bake, cssFilter, isUnchanged, NO_EDITS, PRESETS, RATIOS, tint, type Crop, type Edits } from './edits';

// Pictures are fetched with your login (so links can't be shared), then kept in memory as
// object URLs. Turning Adult mode off throws them all away.
const cache = new Map<string, Promise<string>>();
let generation = 0;

export function clearPictures() {
  generation++;
  for (const p of cache.values()) p.then((url) => URL.revokeObjectURL(url), () => {});
  cache.clear();
}

// An object URL for a picture (fetched once, then kept).
export function pictureUrl(id: string): Promise<string> {
  return load(id);
}

function load(id: string): Promise<string> {
  let p = cache.get(id);
  if (!p) {
    p = api.pictureBlob(id).then((b) => URL.createObjectURL(b));
    p.catch(() => cache.delete(id));
    cache.set(id, p);
  }
  return p;
}

export function usePictureUrl(id: string | null | undefined): { url: string | null; error: string | null } {
  const [state, setState] = useState<{ id?: string; url: string | null; error: string | null }>({ url: null, error: null });
  useEffect(() => {
    if (!id) return;
    let live = true;
    const gen = generation;
    load(id).then(
      (url) => live && gen === generation && setState({ id, url, error: null }),
      (e) => live && setState({ id, url: null, error: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [id]);
  return state.id === id ? state : { url: null, error: null };
}

// A picture drawn with your adjustments.
function Adjusted({ url, alt, className, edits }: { url: string; alt: string; className?: string; edits: Edits }) {
  const t = tint(edits);
  const crop = edits.crop === 'full' ? null : RATIOS[edits.crop];
  return (
    <span className={`adjusted ${className ?? ''}`}>
      <img
        src={url}
        alt={alt}
        style={{ filter: cssFilter(edits), ...(crop ? { aspectRatio: String(crop), objectFit: 'cover', objectPosition: `50% ${edits.y}%` } : {}) }}
      />
      {t.alpha > 0 && <span className="adjusted-tint" style={{ background: `rgb(${t.rgb.join(' ')})`, opacity: t.alpha }} />}
    </span>
  );
}

export function PictureImg({ id, alt, className, edits, onClick }: { id: string; alt: string; className?: string; edits?: Edits | null; onClick?: () => void }) {
  const { url, error } = usePictureUrl(id);
  if (error) return <div className={`picture-missing ${className ?? ''}`}>Picture unavailable</div>;
  if (!url) return <div className={`picture-loading ${className ?? ''}`} aria-label="Loading picture" />;
  const img = edits ? <Adjusted url={url} alt={alt} className={className} edits={edits} /> : <img src={url} alt={alt} className={className} />;
  return onClick ? (
    <button type="button" className="picture-button" onClick={onClick} aria-label={`Open ${alt}`}>
      {img}
    </button>
  ) : (
    img
  );
}

const SLIDERS = [
  ['b', 'Brightness'],
  ['c', 'Contrast'],
  ['s', 'Colour'],
  ['w', 'Warmth'],
] as const;
const CROPS: [Crop, string][] = [
  ['full', 'Full'],
  ['tall', 'Tall'],
  ['square', 'Square'],
  ['wide', 'Wide'],
];

// Looks, sliders and crop, under the picture in the full-screen view.
function AdjustPanel({ url, value, onChange }: { url: string; value: Edits; onChange: (e: Edits) => void }) {
  const [tab, setTab] = useState<'adjust' | 'crop'>('adjust');
  return (
    <div className="adjust-panel">
      <div className="segments in-sheet">
        {(['adjust', 'crop'] as const).map((t) => (
          <button key={t} type="button" className={tab === t ? 'current' : ''} onClick={() => setTab(t)}>
            {t === 'adjust' ? 'Adjust' : 'Crop'}
          </button>
        ))}
      </div>
      {tab === 'adjust' ? (
        <>
          <div className="preset-row">
            {PRESETS.map((p) => {
              const on = value.b === p.b && value.c === p.c && value.s === p.s && value.w === p.w;
              const next = { ...value, b: p.b, c: p.c, s: p.s, w: p.w };
              return (
                <button key={p.name} type="button" className={`preset${on ? ' on' : ''}`} aria-pressed={on} onClick={() => onChange(next)}>
                  <Adjusted url={url} alt="" edits={{ ...next, crop: 'square' }} />
                  <span>{p.name}</span>
                </button>
              );
            })}
          </div>
          {SLIDERS.map(([key, label]) => (
            <label key={key} className="adjust-slider">
              <span>{label}</span>
              <input type="range" min={-100} max={100} value={value[key]} onChange={(e) => onChange({ ...value, [key]: Number(e.target.value) })} />
              <output>{value[key]}</output>
            </label>
          ))}
        </>
      ) : (
        <>
          <div className="segments in-sheet" role="radiogroup" aria-label="Crop">
            {CROPS.map(([id, label]) => (
              <button key={id} type="button" role="radio" aria-checked={value.crop === id} className={value.crop === id ? 'current' : ''} onClick={() => onChange({ ...value, crop: id })}>
                {label}
              </button>
            ))}
          </div>
          {value.crop !== 'full' && (
            <label className="adjust-slider">
              <span>Up / down</span>
              <input type="range" min={0} max={100} value={value.y} onChange={(e) => onChange({ ...value, y: Number(e.target.value) })} />
              <output />
            </label>
          )}
        </>
      )}
    </div>
  );
}

// A soft two-colour cover from a name, for a character without a picture.
export function coverFor(name: string) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  return `linear-gradient(135deg, hsl(${hue} 60% 58%), hsl(${(hue + 50) % 360} 65% 38%))`;
}

// A round portrait, or the first letter of the name (on a coloured cover with `cover`).
export function Avatar({ id, name, size = 40, cover }: { id?: string | null; name: string; size?: number; cover?: boolean }) {
  const { url } = usePictureUrl(id ?? null);
  const bg = cover && !url ? { background: coverFor(name), color: '#fff' } : {};
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.42, ...bg }} aria-hidden="true">
      {url ? <img src={url} alt="" /> : name.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}

// Full-screen view of a picture, with its description, save and delete.
export function PictureViewer({
  id,
  prompt,
  onClose,
  onDelete,
  onAnimate,
  edits,
  onSaveEdits,
}: {
  id: string;
  prompt?: string;
  onClose: () => void;
  onDelete?: () => void;
  onAnimate?: () => void;
  // Your saved adjustments; with onSaveEdits, the picture can be adjusted here.
  edits?: Edits | null;
  onSaveEdits?: (edits: Edits | null) => Promise<void>;
}) {
  const { url } = usePictureUrl(id);
  // What the sliders show while adjusting; null when not adjusting.
  const [draft, setDraft] = useState<Edits | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The file to save to the phone: the original, or the adjusted copy.
  const [baked, setBaked] = useState<string | null>(null);
  const b = edits?.b, c = edits?.c, sat = edits?.s, w = edits?.w, crop = edits?.crop, y = edits?.y;
  useEffect(() => {
    setBaked(null);
    if (!url || !edits) return;
    let live = true;
    let made: string | null = null;
    bake(url, edits).then(
      (blob) => live && setBaked((made = URL.createObjectURL(blob))),
      () => {},
    );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url, b, c, sat, w, crop, y]);
  const download = edits ? baked : url;
  const shown = draft ?? edits;
  const save = async () => {
    if (!draft || !onSaveEdits) return;
    setSaving(true);
    setError(null);
    try {
      await onSaveEdits(isUnchanged(draft) ? null : draft);
      setDraft(null);
    } catch (e) {
      setError(errorText(e));
    }
    setSaving(false);
  };
  const [showPrompt, setShowPrompt] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="Picture" onClick={(e) => e.target === e.currentTarget && onClose()}>
      {draft ? (
        <div className="viewer-bar">
          <button type="button" className="text-btn viewer-text" onClick={() => setDraft(null)}>
            Cancel
          </button>
          <div className="grow" />
          <button type="button" className="text-btn viewer-text" onClick={() => setDraft(NO_EDITS)}>
            Reset
          </button>
          <button type="button" className="text-btn viewer-text strong" disabled={saving} onClick={() => void save()}>
            Save
          </button>
        </div>
      ) : (
        <div className="viewer-bar">
          <IconButton icon="close" label="Close picture" onClick={onClose} />
          <div className="grow" />
          {prompt && (
            <button type="button" className="text-btn viewer-text" onClick={() => setShowPrompt((v) => !v)}>
              {showPrompt ? 'Hide description' : 'Description'}
            </button>
          )}
          {onSaveEdits && url && (
            <button type="button" className="text-btn viewer-text" onClick={() => setDraft(edits ?? NO_EDITS)}>
              Adjust
            </button>
          )}
          {onAnimate && (
            <button type="button" className="text-btn viewer-text" onClick={onAnimate}>
              🎬 Animate
            </button>
          )}
          {download && (
            <a className="icon-btn viewer-icon" href={download} download={`story-picture-${id}${edits ? '.png' : ''}`} aria-label="Save picture" title="Save picture">
              <Icon name="download" />
            </a>
          )}
          {onDelete && <IconButton icon="trash" label="Delete picture" onClick={onDelete} />}
        </div>
      )}
      <div className="viewer-body" onClick={(e) => e.target === e.currentTarget && !draft && onClose()}>
        {!url ? <div className="picture-loading big" /> : shown ? <Adjusted url={url} alt={prompt || 'Picture'} edits={shown} /> : <img src={url} alt={prompt || 'Picture'} />}
      </div>
      {error && <p className="form-error">{error}</p>}
      {draft && url && <AdjustPanel url={url} value={draft} onChange={setDraft} />}
      {showPrompt && prompt && <p className="viewer-prompt">{prompt}</p>}
    </div>
  );
}

// Where the camera is. Changing it writes the description again.
export const FRAMING_LABELS: { id: Framing; label: string }[] = [
  { id: 'auto', label: 'Best fit' },
  { id: 'side', label: 'Side view' },
  { id: 'behind', label: 'From behind' },
  { id: 'pov', label: 'Your eyes' },
  { id: 'wide', label: 'Whole room' },
  { id: 'close', label: 'Close-up' },
];

export function rememberedFraming(): Framing {
  try {
    const v = localStorage.getItem('pictureFraming') as Framing | null;
    return v && FRAMING_LABELS.some((f) => f.id === v) ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function CameraPicker({
  value,
  disabled,
  remember = true,
  onChange,
}: {
  value: Framing;
  disabled?: boolean;
  // Start from this choice next time (chats do; the Create tab starts fresh).
  remember?: boolean;
  onChange: (f: Framing) => void;
}) {
  return (
    <div className="field">
      <span>Camera</span>
      <div className="segments in-sheet wrap" role="radiogroup" aria-label="Camera">
        {FRAMING_LABELS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="radio"
            aria-checked={value === f.id}
            className={value === f.id ? 'current' : ''}
            disabled={disabled}
            onClick={() => {
              try {
                if (remember) localStorage.setItem('pictureFraming', f.id);
              } catch {
                // private mode
              }
              onChange(f.id);
            }}
          >
            {f.label}
          </button>
        ))}
      </div>
    </div>
  );
}
