import { useEffect, useState } from 'react';
import { errorText } from '../api';
import { changePrefs, deviceStatus, isInstalled, isIos, pushSupported, sendTest, turnOff, turnOn, type PushPrefs } from '../notifications';
import { ErrorBanner } from '../ui';

// Settings › Notifications, for this phone (each phone is turned on separately).
export function NotificationSettings() {
  const supported = pushSupported();
  const [status, setStatus] = useState<({ on: boolean } & Partial<PushPrefs>) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (supported) deviceStatus().then(setStatus, () => setStatus({ on: false }));
  }, [supported]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };

  if (!supported) {
    return (
      <section className="group">
        <h2>Notifications</h2>
        <p className="footnote top">
          {isIos() && !isInstalled()
            ? 'To get notifications on iPhone, first add this app to your Home Screen: in Safari tap Share, then Add to Home Screen. Open it from the Home Screen and come back here.'
            : "This browser can't show notifications."}
        </p>
      </section>
    );
  }

  const blocked = Notification.permission === 'denied';
  const prefs: PushPrefs = { together: status?.together ?? true, videos: status?.videos ?? true, stories: status?.stories ?? true };
  const setPref = (change: Partial<PushPrefs>) => run(async () => setStatus(await changePrefs({ ...prefs, ...change })));

  return (
    <section className="group">
      <h2>Notifications</h2>
      <ErrorBanner error={error} onClose={() => setError(null)} />
      <div className="card">
        <label className="card-row toggle-row">
          <span>Notifications on this {isIos() ? 'iPhone' : 'device'}</span>
          <input
            type="checkbox"
            className="switch"
            checked={!!status?.on}
            disabled={busy || !status || blocked}
            onChange={(e) =>
              void run(async () => {
                if (e.target.checked) setStatus(await turnOn(prefs));
                else {
                  await turnOff();
                  setStatus({ on: false });
                }
              })
            }
          />
        </label>
        {status?.on && (
          <>
            <label className="card-row toggle-row">
              <span>Chats you play together</span>
              <input type="checkbox" className="switch" checked={prefs.together} disabled={busy} onChange={(e) => void setPref({ together: e.target.checked })} />
            </label>
            <label className="card-row toggle-row">
              <span>Videos and comics ready</span>
              <input type="checkbox" className="switch" checked={prefs.videos} disabled={busy} onChange={(e) => void setPref({ videos: e.target.checked })} />
            </label>
            <label className="card-row toggle-row">
              <span>Story chapters written</span>
              <input type="checkbox" className="switch" checked={prefs.stories} disabled={busy} onChange={(e) => void setPref({ stories: e.target.checked })} />
            </label>
            <button
              type="button"
              className="card-row link"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await sendTest();
                  setNote('Sent. It should arrive in a few seconds.');
                })
              }
            >
              Send a test notification
            </button>
          </>
        )}
      </div>
      <p className="footnote">
        {blocked
          ? "Notifications are blocked for this app. Allow them in your phone's Settings › Notifications, then come back here."
          : note ??
            "Get a notification when the other person writes in a chat you play together, when the AI's reply is ready, when a video or comic is ready, or when a story has finished writing chapters by itself. Nothing is sent about the chat you're looking at. Adult chats never show their text on the lock screen."}
      </p>
    </section>
  );
}
