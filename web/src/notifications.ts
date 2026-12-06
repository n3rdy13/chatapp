// Phone notifications (web push). On iPhone they only work once the app is added to the
// Home Screen and opened from there.
import { api } from './api';

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isInstalled = () => matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;

export interface PushPrefs {
  together: boolean;
  videos: boolean;
  stories: boolean;
}

// Starts the small background script that shows notifications. Also lets a tapped
// notification switch the open app to its chat.
export function startNotifications() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'open' && typeof e.data.hash === 'string') location.hash = e.data.hash;
  });
}

async function registration() {
  return (await navigator.serviceWorker.getRegistration('/')) ?? (await navigator.serviceWorker.register('/sw.js'));
}

async function subscription() {
  if (!pushSupported()) return null;
  return (await registration()).pushManager.getSubscription();
}

export async function deviceStatus(): Promise<{ on: boolean } & Partial<PushPrefs>> {
  const s = await subscription();
  if (!s || Notification.permission !== 'granted') return { on: false };
  return api.pushStatus(s.endpoint);
}

const keyBytes = (base64url: string) => {
  const raw = atob(base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '='));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

// Must be called straight from a tap: the phone asks for permission.
export async function turnOn(prefs: PushPrefs) {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error("Notifications weren't allowed. You can allow them in your phone's Settings › Notifications.");
  }
  const { publicKey } = await api.pushKey();
  const reg = await registration();
  // Start fresh, in case an old subscription was made with a different key.
  const old = await reg.pushManager.getSubscription();
  if (old) await old.unsubscribe().catch(() => {});
  const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  return api.savePush(s.toJSON(), prefs);
}

export async function changePrefs(prefs: PushPrefs) {
  const s = await subscription();
  if (!s) throw new Error('Notifications are off on this device.');
  return api.savePush(s.toJSON(), prefs);
}

export async function turnOff() {
  const s = await subscription();
  if (!s) return;
  await api.deletePush(s.endpoint).catch(() => {});
  await s.unsubscribe().catch(() => {});
}

export async function sendTest() {
  const s = await subscription();
  if (!s) throw new Error('Notifications are off on this device.');
  await api.testPush(s.endpoint);
}

// When signing out: this device stops getting notifications. (The server forgets it the
// next time it tries to send.)
export function forgetDevice() {
  void subscription()
    .then((s) => s?.unsubscribe())
    .catch(() => {});
}
