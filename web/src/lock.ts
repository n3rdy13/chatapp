import './device';
// Unlocking the adult profile with Face ID / Touch ID / Windows Hello.
//
// The browser can't call Face ID directly, so this uses a passkey kept on this device:
// creating it once, then asking for it with "user verification required", makes the
// device show its own Face ID (or passcode) prompt. Like the iPhone app, this is checked
// on the device only. Devices without it fall back to the account password.

const keyFor = (userId: string) => `adultPasskey:${userId}`;

// In the Stories iPhone app, passkeys don't work (a sideloaded app can't have the domain
// link they need), so the app asks for Face ID itself.
const nativeAuth = () => (window.storyNative?.faceID ? window.webkit?.messageHandlers?.storyAuth : undefined);
async function askApp(reason: string): Promise<boolean> {
  try {
    return (await nativeAuth()!.postMessage({ reason })) === true;
  } catch {
    return false;
  }
}

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

const toB64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function deviceUnlockAvailable(): Promise<boolean> {
  if (nativeAuth()) return true;
  try {
    return (
      window.isSecureContext &&
      typeof PublicKeyCredential !== 'undefined' &&
      (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())
    );
  } catch {
    return false;
  }
}

export function hasDevicePasskey(userId: string): boolean {
  if (nativeAuth()) return true;
  try {
    return !!localStorage.getItem(keyFor(userId));
  } catch {
    return false;
  }
}

export function forgetDevicePasskey(userId: string) {
  try {
    localStorage.removeItem(keyFor(userId));
  } catch {
    // storage unavailable
  }
}

// Creates the passkey. The device asks for Face ID while doing it.
export async function setUpDevicePasskey(userId: string, userName: string): Promise<void> {
  if (nativeAuth()) {
    if (!(await askApp('Use Face ID for adult mode'))) throw new Error('Face ID setup was cancelled.');
    return;
  }
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: random(32),
      rp: { name: 'Story' },
      user: { id: random(16), name: `${userName} (adult lock)`, displayName: `${userName} adult lock` },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'discouraged',
      },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Face ID setup was cancelled.');
  localStorage.setItem(keyFor(userId), toB64(cred.rawId));
}

// Asks for Face ID (or the device passcode). Resolves true if it succeeded.
export async function unlockWithDevice(userId: string): Promise<boolean> {
  if (nativeAuth()) return askApp('Unlock adult mode');
  const saved = localStorage.getItem(keyFor(userId));
  if (!saved) return false;
  try {
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: random(32),
        allowCredentials: [{ type: 'public-key', id: fromB64(saved) }],
        userVerification: 'required',
        timeout: 60_000,
      },
    });
    return !!cred;
  } catch {
    return false;
  }
}
