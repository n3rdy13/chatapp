import { useEffect, useRef, useState } from 'react';
import { api, errorText, pictureToBase64 } from '../api';
import { Avatar, PictureViewer } from '../pictures';
import { ErrorBanner } from '../ui';

// Settings › You in pictures: how you look, so pictures and videos that show you get it right,
// and a picture of you so your face stays the same.
export function AppearanceSettings() {
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState(false);
  const [photo, setPhoto] = useState<{ id: string | null; made: boolean }>({ id: null, made: false });
  const [busy, setBusy] = useState<'upload' | 'make' | null>(null);
  const [viewing, setViewing] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.me().then(
      (m) => {
        setSaved(m.appearance ?? '');
        setText(m.appearance ?? '');
        setPhoto({ id: m.photo_id ?? null, made: !!m.photo_made });
      },
      (e) => setError(errorText(e)),
    );
  }, []);

  const save = async () => {
    if (saved === null || text.trim() === saved) return;
    try {
      const r = await api.setAppearance(text);
      setSaved(r.appearance);
      setNote(true);
      setTimeout(() => setNote(false), 2000);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const run = async (kind: 'upload' | 'make', fn: () => Promise<{ photo_id: string; photo_made: boolean }>) => {
    setBusy(kind);
    setError(null);
    try {
      const r = await fn();
      setPhoto({ id: r.photo_id, made: r.photo_made });
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(null);
  };

  const remove = async () => {
    if (!confirm('Remove your picture?')) return;
    try {
      await api.deletePhoto();
      setPhoto({ id: null, made: false });
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <section className="group">
      <h2>You in pictures</h2>
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <div className="card">
        <label className="card-row stack">
          <span>How you look {note && <span className="muted small">· Saved</span>}</span>
          <textarea
            rows={3}
            value={text}
            disabled={saved === null}
            placeholder="e.g. tall man, early 30s, tanned, short dark hair, stubble, lean build"
            onChange={(e) => setText(e.target.value)}
            onBlur={() => void save()}
          />
        </label>
        <div className="card-row stack">
          <span>A picture of you</span>
          <div className="portrait">
            <button type="button" className="portrait-pic" onClick={() => photo.id && setViewing(true)} aria-label="View your picture">
              <Avatar id={photo.id} name="?" size={72} />
            </button>
            <div className="portrait-actions">
              <button type="button" className="secondary" disabled={!!busy} onClick={() => file.current?.click()}>
                {busy === 'upload' ? 'Uploading…' : photo.id ? 'Upload a different photo' : 'Upload a photo'}
              </button>
              <div className="inline">
                <button
                  type="button"
                  className="text-btn small"
                  disabled={!!busy || !text.trim()}
                  onClick={() => void save().then(() => run('make', api.makePhoto))}
                >
                  {busy === 'make' ? '🎨 Painting…' : 'Make one from my description'}
                </button>
                {photo.id && (
                  <button type="button" className="text-btn small danger-text" disabled={!!busy} onClick={() => void remove()}>
                    Remove
                  </button>
                )}
              </div>
              {photo.id && (
                <span className="hint">{photo.made ? 'Made by the app: used in all pictures.' : 'Your photo: used in pictures, but never in adult ones.'}</span>
              )}
            </div>
          </div>
        </div>
      </div>
      <input
        ref={file}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void run('upload', async () => api.uploadPhoto(await pictureToBase64(f)));
        }}
      />
      <p className="footnote">
        Your description is used when a picture or video shows you (or your hands, with the "Your eyes" camera). Short and
        physical works best: build, skin, hair, face, clothes. With "Keep faces the same" on (Settings › Pictures, needs Venice),
        your picture is also sent along whenever a picture's description names you, so you look like yourself. A photo you
        upload is never used for adult pictures; one the app makes from your description is.
      </p>
      {viewing && photo.id && <PictureViewer id={photo.id} onClose={() => setViewing(false)} />}
    </section>
  );
}
