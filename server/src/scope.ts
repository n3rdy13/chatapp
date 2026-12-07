import { AsyncLocalStorage } from 'node:async_hooks';

// Who a request is for. Set once per request (app.ts) and filled in when the login is checked
// (auth.ts), so code deep inside (like settings) knows whose settings to use without passing
// the user everywhere. Work started by a request (a chapter written in the background, say)
// carries the same user along.
export const requestScope = new AsyncLocalStorage<{ userId: string | null }>();
export const currentUserId = (): string | null => requestScope.getStore()?.userId ?? null;
