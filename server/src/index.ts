import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { openDb } from './db.js';
import { echoCompleter, openRouterCompleter } from './llm.js';

const db = await openDb({ dataDir: process.env.DATABASE_URL ? undefined : (process.env.DATA_DIR ?? './data') });
const apiKey = process.env.OPENROUTER_API_KEY;
const app = buildApp({
  db,
  completer: apiKey ? openRouterCompleter(apiKey) : echoCompleter,
  setupKey: process.env.SETUP_KEY,
  adultModel: process.env.ADULT_MODEL,
  webDir: process.env.WEB_DIR ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
});
if (!process.env.ADULT_MODEL) console.warn('ADULT_MODEL is not set: adult chats are disabled until you pick a model.');

if (!process.env.SETUP_KEY) console.warn('SETUP_KEY is not set: nobody can create an account.');
if (!apiKey) console.warn('OPENROUTER_API_KEY is not set: replies will be echoed, not generated.');

const port = Number(process.env.PORT ?? 8787);
await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
console.log(`Server listening on :${port}`);
