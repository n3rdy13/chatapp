import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { clearPictures } from './pictures';
import { clearVideos } from './videos';
import { api, ApiError } from './api';
import { deviceUnlockAvailable, hasDevicePasskey, setUpDevicePasskey, unlockWithDevice } from './lock';
import type { Me } from './types';
import { speaker } from './speech';
import { forgetDevice } from './notifications';

interface AppState {
  me: Me | null;
  ready: boolean;
  adultUnlocked: boolean;
  // Shown when Face ID isn't available or failed: asks for the account password instead.
  passwordPrompt: boolean;
  covered: boolean;
  login: (name: string, password: string) => Promise<void>;
  logout: () => void;
  unlockAdult: () => Promise<void>;
  unlockWithPassword: (password: string) => Promise<void>;
  cancelPasswordPrompt: () => void;
  lockAdult: () => void;
}

const Ctx = createContext<AppState | null>(null);

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      // private mode: stay signed in for this visit only
    }
  },
  remove: (k: string) => {
    try {
      localStorage.removeItem(k);
    } catch {
      // ignore
    }
  },
};

export function AppProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(() => {
    // Restore the login right away: screens start loading before the effects below run.
    api.token = store.get('token');
    const saved = store.get('me');
    return saved ? (JSON.parse(saved) as Me) : null;
  });
  const [ready, setReady] = useState(false);
  // Adult mode is a setting: it stays on (on this device) until you turn it off in Settings.
  const [adultUnlocked, setAdultUnlocked] = useState(() => {
    // Signing out turns it off, so this is only on for a signed-in device.
    const on = store.get('adultMode') === '1';
    api.adultUnlocked = on;
    return on;
  });
  const [passwordPrompt, setPasswordPrompt] = useState(false);
  const [covered, setCovered] = useState(false);
  // While the Face ID sheet is up the page may briefly lose focus; don't lock because of that.
  const prompting = useRef(false);

  const setAdult = useCallback((value: boolean) => {
    api.adultUnlocked = value;
    if (value) store.set('adultMode', '1');
    else store.remove('adultMode');
    // Drop every picture held in memory, so none can show after turning it off.
    if (!value) {
      clearPictures();
      clearVideos();
    }
    setAdultUnlocked(value);
  }, []);

  const lockAdult = useCallback(() => setAdult(false), [setAdult]);

  const logout = useCallback(() => {
    setAdult(false);
    speaker.stop();
    forgetDevice();
    void api.logout().catch(() => {});
    api.token = null;
    store.remove('token');
    store.remove('me');
    setMe(null);
  }, [setAdult]);

  // At launch: if the server no longer accepts our login, sign out. Offline: stay signed in.
  // If the phone cleared the saved login, the server's long-lived login cookie brings it back.
  useEffect(() => {
    api.onUnauthorized = logout;
    const token = store.get('token');
    const start = token
      ? Promise.resolve(token)
      : api.restore().then(
          (r) => r.token,
          () => null,
        );
    void start.then((t) => {
      if (!t) {
        setMe(null);
        setReady(true);
        return;
      }
      api.token = t;
      store.set('token', t);
      return api
      .me()
      .then((m) => {
        setMe(m);
        store.set('me', JSON.stringify(m));
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) logout();
      })
      .finally(() => setReady(true));
    });
  }, [logout]);

  // While adult mode is on, cover the screen when the app is in the background,
  // so nothing shows in the app switcher. Nothing gets locked.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (prompting.current || !api.adultUnlocked) return;
        setCovered(true);
      } else {
        setCovered(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const login = useCallback(async (name: string, password: string) => {
    const result = await api.login(name.trim(), password);
    api.token = result.token;
    store.set('token', result.token);
    const m = await api.me();
    store.set('me', JSON.stringify(m));
    setMe(m);
  }, []);

  const unlockAdult = useCallback(async () => {
    if (!me) return;
    prompting.current = true;
    try {
      if (hasDevicePasskey(me.id)) {
        if (await unlockWithDevice(me.id)) return setAdult(true);
      } else if (await deviceUnlockAvailable()) {
        try {
          await setUpDevicePasskey(me.id, me.name);
          return setAdult(true);
        } catch {
          // fall through to the password
        }
      }
      setPasswordPrompt(true);
    } finally {
      // The visibility event from the Face ID sheet can arrive just after it closes.
      setTimeout(() => (prompting.current = false), 800);
    }
  }, [me, setAdult]);

  const unlockWithPassword = useCallback(
    async (password: string) => {
      await api.verifyPassword(password);
      setPasswordPrompt(false);
      setAdult(true);
    },
    [setAdult],
  );

  const value: AppState = {
    me,
    ready,
    adultUnlocked,
    passwordPrompt,
    covered,
    login,
    logout,
    unlockAdult,
    unlockWithPassword,
    cancelPasswordPrompt: () => setPasswordPrompt(false),
    lockAdult,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp outside AppProvider');
  return v;
}
