import { useEffect, useState } from 'react';
import { useApp } from '../state';
import { deviceUnlockAvailable, forgetDevicePasskey, hasDevicePasskey } from '../lock';
import { settings, speaker, speechSupported, useSpeechError } from '../speech';
import { VoicePicker } from '../VoicePicker';
import { ErrorBanner, Header } from '../ui';
import { ModelSettings } from './ModelSettings';
import { AppearanceSettings } from './AppearanceSettings';
import { BackupSettings } from './BackupSettings';
import { NotificationSettings } from './NotificationSettings';

export function Settings() {
  const { me, adultUnlocked, unlockAdult, lockAdult, logout } = useApp();
  const speechError = useSpeechError();
  const [autoRead, setAutoRead] = useState(settings.autoRead);
  const [rate, setRate] = useState(settings.rate);
  const [narrator, setNarrator] = useState(settings.narratorVoice);
  const [faceId, setFaceId] = useState<boolean | null>(null);
  const [hasPasskey, setHasPasskey] = useState(() => (me ? hasDevicePasskey(me.id) : false));

  useEffect(() => {
    void deviceUnlockAvailable().then(setFaceId);
  }, []);
  useEffect(() => {
    if (me) setHasPasskey(hasDevicePasskey(me.id));
  }, [me, adultUnlocked]);

  return (
    <>
      <Header title="Settings" />
      <main className="page">
        <section className="group">
          <h2>Signed in</h2>
          <div className="card">
            <div className="card-row">{me?.name}</div>
            <div className="card-row muted small">{location.host}</div>
          </div>
        </section>

        <AppearanceSettings />

        <ModelSettings adultUnlocked={adultUnlocked} />

        <section className="group">
          <h2>Adult mode</h2>
          <div className="card">
            <label className="card-row toggle-row">
              <span>Adult mode</span>
              <input
                type="checkbox"
                className="switch"
                checked={adultUnlocked}
                onChange={(e) => (e.target.checked ? void unlockAdult() : lockAdult())}
              />
            </label>
            {hasPasskey && me && (
              <button
                type="button"
                className="card-row link muted"
                onClick={() => {
                  forgetDevicePasskey(me.id);
                  setHasPasskey(false);
                }}
              >
                Reset Face ID on this device
              </button>
            )}
          </div>
          <p className="footnote">
            When on, adult characters, chats and pictures show up everywhere in the app. It stays on, on this device, until
            you turn it off here. Turning it on asks for {faceId ? 'Face ID' : 'your password'} once.{' '}
            {adultUnlocked && 'Choose the models for adult chats under Adult models above.'}
          </p>
        </section>

        {speechSupported && (
          <section className="group">
            <h2>Reading aloud</h2>
            <ErrorBanner error={speechError} onClose={speaker.clearError} />
            <div className="card">
              <label className="card-row toggle-row">
                <span>Read new replies aloud</span>
                <input
                  type="checkbox"
                  className="switch"
                  checked={autoRead}
                  onChange={(e) => {
                    setAutoRead(e.target.checked);
                    settings.autoRead = e.target.checked;
                    if (e.target.checked) speaker.prime();
                  }}
                />
              </label>
              <label className="card-row stack">
                <span>Speed ({rate.toFixed(1)}×)</span>
                <input
                  type="range"
                  min={0.5}
                  max={2}
                  step={0.1}
                  value={rate}
                  onChange={(e) => {
                    setRate(Number(e.target.value));
                    settings.rate = Number(e.target.value);
                  }}
                />
              </label>
              <label className="card-row stack">
                <span>Narrator voice</span>
                <VoicePicker
                  label="Narrator voice"
                  value={narrator || null}
                  emptyLabel="Best available device voice"
                  onChange={(v) => {
                    setNarrator(v ?? '');
                    settings.narratorVoice = v ?? '';
                  }}
                />
              </label>
              <button
                type="button"
                className="card-row link"
                onClick={() => speaker.speak('The door creaks open, and the story begins.', 'test')}
              >
                Test voice
              </button>
            </div>
            <p className="footnote">
              The narrator reads for characters without their own voice. You can also select any words in a message and tap
              Speak. On iPhone, Enhanced device voices sound better: download them in Settings › Accessibility › Spoken
              Content › Voices.
            </p>
          </section>
        )}

        <NotificationSettings />

        <BackupSettings />

        <section className="group">
          <h2>Install</h2>
          <p className="footnote">
            On iPhone, open this page in Safari, tap Share, then <strong>Add to Home Screen</strong>. It then opens full
            screen like an app.
          </p>
        </section>

        <section className="group">
          <div className="card">
            <button type="button" className="card-row link danger-text" onClick={logout}>
              Sign out
            </button>
          </div>
        </section>
      </main>
    </>
  );
}
