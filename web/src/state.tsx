import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { clearPictures } from './pictures';
import { api, ApiError } from './api';
import { deviceUnlockAvailable, hasDevicePasskey, setUpDevicePasskey, unlockWithDevice } from './lock';
import type { Me } from './types';
import { speaker } from './speech';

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
  const [adultUnlocked, setAdultUnlocked] = useState(false);
  const [passwordPrompt, setPasswordPrompt] = useState(false);
  const [covered, setCovered] = useState(false);
  // While the Face ID sheet is up the page may briefly lose focus; don't lock because of that.
  const prompting = useRef(false);

  const setAdult = useCallback((value: boolean) => {
    api.adultUnlocked = value;
    // Drop every picture held in memory, so none can show after locking.
    if (!value) clearPictures();
    setAdultUnlocked(value);
  }, []);

  const lockAdult = useCallback(() => setAdult(false), [setAdult]);

  const logout = useCallback(() => {
    setAdult(false);
    speaker.stop();
    api.token = null;
    store.remove('token');
    store.remove('me');
    setMe(null);
  }, [setAdult]);

  // At launch: if the server no longer accepts our login, sign out. Offline: stay signed in.
  useEffect(() => {
    api.onUnauthorized = logout;
    const token = store.get('token');
    if (!token) {
      setMe(null);
      setReady(true);
      return;
    }
    api.token = token;
    api
      .me()
      .then((m) => {
        setMe(m);
        store.set('me', JSON.stringify(m));
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) logout();
      })
      .finally(() => setReady(true));
  }, [logout]);

  // Lock again whenever the page is hidden (app switcher, other tab, screen off),
  // and cover the screen so nothing shows in the app switcher.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (prompting.current) return;
        setAdult(false);
        speaker.stop();
        setCovered(true);
      } else {
        setCovered(false);
      }
    };
    const onPageHide = () => setAdult(false);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [setAdult]);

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
