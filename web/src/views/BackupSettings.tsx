import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText } from '../api';
import type { BackupInfo, Backups } from '../types';
import { ErrorBanner, Sheet } from '../ui';

const size = (bytes: number) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const KIND: Record<BackupInfo['kind'], string> = { nightly: 'Nightly', manual: 'Made by you', 'before-restore': 'Before a restore' };

// Settings › Backups. Only the first account manages them, since they hold everyone's chats.
export function BackupSettings() {
  const [data, setData] = useState<Backups | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<BackupInfo | null>(null);
  const [restoring, setRestoring] = useState<BackupInfo | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api.backups();
      setData(d);
      // While a backup is being made, check back every couple of seconds.
      if (timer.current) window.clearTimeout(timer.current);
      if (d.owner && d.running) timer.current = window.setTimeout(() => void load(), 2000);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [load]);

  if (!data) return error ? <ErrorBanner error={error} onClose={() => setError(null)} /> : null;
  if (!data.owner) {
    return (
      <section className="group">
        <h2>Backups</h2>
        <p className="footnote top">
          The server backs everything up every night. {data.ownerName} (the first account) can download or restore backups in
          their Settings.
        </p>
      </section>
    );
  }
  if (!data.available) return null;

  const backUpNow = async () => {
    try {
      await api.startBackup();
      await load();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const download = async (b: BackupInfo) => {
    try {
      const { url } = await api.backupLink(b.name);
      const a = document.createElement('a');
      a.href = url;
      a.download = b.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setOpen(null);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const remove = async (b: BackupInfo) => {
    if (!confirm(`Delete the backup from ${when(b.created_at)}?`)) return;
    try {
      await api.deleteBackup(b.name);
      setOpen(null);
      await load();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <section className="group">
      <h2>Backups</h2>
      <ErrorBanner error={error ?? data.error ?? null} onClose={() => setError(null)} />
      <div className="card">
        {data.backups.length === 0 && <div className="card-row muted">No backups yet. The first one is made tonight.</div>}
        {data.backups.map((b) => (
          <button key={b.name} type="button" className="card-row backup-row" onClick={() => setOpen(b)} aria-label={`Backup from ${when(b.created_at)}`}>
            <span className="backup-when">{when(b.created_at)}</span>
            <span className="muted small">
              {KIND[b.kind]} · {size(b.size)}
              {!b.media && ' · no pictures or videos'}
            </span>
          </button>
        ))}
        <button type="button" className="card-row link" onClick={() => void backUpNow()} disabled={data.running}>
          {data.running ? 'Backing up…' : 'Back up now'}
        </button>
      </div>
      <p className="footnote">
        Every night the server saves everything: chats, characters, settings, pictures and videos. The newest {data.keep ?? 5}{' '}
        are kept. They're on the same server, so now and then tap one and download it to keep a copy somewhere else. Backups
        include your API keys, so keep them private.
        {data.free != null && ` Free space on the server: ${size(data.free)}.`}
      </p>

      {open && (
        <Sheet title="Backup" onClose={() => setOpen(null)}>
          <div className="form">
            <p className="hint">
              {when(open.created_at)} · {KIND[open.kind]} · {size(open.size)}
              {open.media ? '' : '. This one has no pictures or videos (the server was low on space).'}
            </p>
            <div className="card">
              <button type="button" className="card-row link" onClick={() => void download(open)}>
                Download
              </button>
              <button
                type="button"
                className="card-row link"
                onClick={() => {
                  setRestoring(open);
                  setOpen(null);
                }}
              >
                Restore…
              </button>
              <button type="button" className="card-row link danger-text" onClick={() => void remove(open)}>
                Delete
              </button>
            </div>
          </div>
        </Sheet>
      )}
      {restoring && <RestoreSheet backup={restoring} onClose={() => setRestoring(null)} />}
    </section>
  );
}

function RestoreSheet({ backup, onClose }: { backup: BackupInfo; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const submit = async () => {
    setWorking(true);
    setError(null);
    try {
      await api.restoreBackup(backup.name, password);
      alert('Restored. The app will reload.');
      location.reload();
    } catch (e) {
      setError(errorText(e));
      setWorking(false);
    }
  };

  return (
    <Sheet
      title="Restore backup"
      onClose={working ? () => {} : onClose}
      actions={
        <button type="submit" form="restore-form" className="text-btn strong danger-text" disabled={!password || working}>
          {working ? 'Restoring…' : 'Restore'}
        </button>
      }
    >
      <form
        id="restore-form"
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="hint">
          Everything goes back to how it was on <strong>{when(backup.created_at)}</strong>, for both accounts. Chats,
          characters, pictures and videos made after that are replaced.
        </p>
        <p className="hint">A backup of how things are right now is made first, so you can undo this by restoring it.</p>
        <label className="field">
          <span>Your password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p className="form-error">{error}</p>}
      </form>
    </Sheet>
  );
}
