import { useEffect, useState } from 'react';
import { api, errorText } from './api';
import { Icon, IconButton } from './ui';
import type { Framing } from './types';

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

export function PictureImg({ id, alt, className, onClick }: { id: string; alt: string; className?: string; onClick?: () => void }) {
  const { url, error } = usePictureUrl(id);
  if (error) return <div className={`picture-missing ${className ?? ''}`}>Picture unavailable</div>;
  if (!url) return <div className={`picture-loading ${className ?? ''}`} aria-label="Loading picture" />;
  const img = <img src={url} alt={alt} className={className} />;
  return onClick ? (
    <button type="button" className="picture-button" onClick={onClick} aria-label={`Open ${alt}`}>
      {img}
    </button>
  ) : (
    img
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
}: {
  id: string;
  prompt?: string;
  onClose: () => void;
  onDelete?: () => void;
  onAnimate?: () => void;
}) {
  const { url } = usePictureUrl(id);
  const [showPrompt, setShowPrompt] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="Picture" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="viewer-bar">
        <IconButton icon="close" label="Close picture" onClick={onClose} />
        <div className="grow" />
        {prompt && (
          <button type="button" className="text-btn viewer-text" onClick={() => setShowPrompt((v) => !v)}>
            {showPrompt ? 'Hide description' : 'Description'}
          </button>
        )}
        {onAnimate && (
          <button type="button" className="text-btn viewer-text" onClick={onAnimate}>
            🎬 Animate
          </button>
        )}
        {url && (
          <a className="icon-btn viewer-icon" href={url} download={`story-picture-${id}`} aria-label="Save picture" title="Save picture">
            <Icon name="download" />
          </a>
        )}
        {onDelete && <IconButton icon="trash" label="Delete picture" onClick={onDelete} />}
      </div>
      <div className="viewer-body" onClick={(e) => e.target === e.currentTarget && onClose()}>
        {url ? <img src={url} alt={prompt || 'Picture'} /> : <div className="picture-loading big" />}
      </div>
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

export function CameraPicker({ value, disabled, onChange }: { value: Framing; disabled?: boolean; onChange: (f: Framing) => void }) {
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
                localStorage.setItem('pictureFraming', f.id);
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
