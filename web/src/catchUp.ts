import { api, ApiError } from './api';

// Waits `ms`, or less if the phone comes back online or the app comes back to the front
// (timers are frozen while the app is in the background, so this is when to look again).
function nap(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener('online', done);
      document.removeEventListener('visibilitychange', onVisible);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') done();
    };
    const timer = setTimeout(done, ms);
    window.addEventListener('online', done);
    document.addEventListener('visibilitychange', onVisible);
    signal.addEventListener('abort', done, { once: true });
  });
}

// After the connection dropped mid-reply: the server keeps writing the reply, so follow it
// (onText gets everything written so far) until it's finished. Gives up after 10 minutes.
export async function followReply(chatId: string, onText: (text: string) => void, signal: AbortSignal): Promise<void> {
  const started = Date.now();
  let wait = 1000;
  while (!signal.aborted && Date.now() - started < 10 * 60_000) {
    try {
      const now = await api.replyProgress(chatId);
      if (!now.replying) return;
      if (now.text) onText(now.text);
      wait = 1000;
    } catch (e) {
      // The server answered with a refusal: nothing to follow.
      if (e instanceof ApiError && e.status >= 400) return;
      // Still offline: keep trying, less often.
      wait = Math.min(wait * 2, 10_000);
    }
    await nap(wait, signal);
  }
}
