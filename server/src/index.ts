import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { openDb } from './db.js';
import { openRouterCompleter } from './llm.js';

const db = await openDb({ dataDir: process.env.DATABASE_URL ? undefined : (process.env.DATA_DIR ?? './data') });
const apiKey = process.env.OPENROUTER_API_KEY;
const app = buildApp({
  db,
  completer: openRouterCompleter,
  setupKey: process.env.SETUP_KEY,
  adultModel: process.env.ADULT_MODEL || undefined,
  defaultModel: process.env.DEFAULT_MODEL || undefined,
  keys: { openrouter: apiKey || undefined },
  webDir: process.env.WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
});

if (!process.env.SETUP_KEY) console.warn('SETUP_KEY is not set: nobody can create an account.');
if (!apiKey) console.warn('No OpenRouter key in the server file: add one in the app (Settings) or replies will be echoed.');

const port = Number(process.env.PORT ?? 8787);
await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
console.log(`Server listening on :${port}`);
