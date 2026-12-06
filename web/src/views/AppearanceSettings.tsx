import { useEffect, useState } from 'react';
import { api, errorText } from '../api';
import { ErrorBanner } from '../ui';

// Settings › You in pictures: how you look, so pictures and videos that show you get it right.
export function AppearanceSettings() {
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState(false);

  useEffect(() => {
    api.me().then(
      (m) => {
        setSaved(m.appearance ?? '');
        setText(m.appearance ?? '');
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
      </div>
      <p className="footnote">
        Used when a picture or video shows you (or your hands, with the "Your eyes" camera). Short and physical works best:
        build, skin, hair, face, clothes.
      </p>
    </section>
  );
}
