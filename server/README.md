# Story app server (Phase 1)

API for the two-person scenario/character chat app. See the build plan doc for the full roadmap.

## Run it

Build the web app once (and again after changing it), then start the server. The server serves the web app at `/`.

```
cd ../web && npm ci && npm run build && cd ../server
npm install
SETUP_KEY=choose-a-secret OPENROUTER_API_KEY=sk-or-... npm start
```

Open `http://localhost:8787`. Use **First time? Create an account** with your `SETUP_KEY` to make the two accounts.

- `SETUP_KEY`: lets you create the two accounts (`POST /auth/setup`). A third account is refused.
- `OPENROUTER_API_KEY`: without it (here or in the app's Settings), replies are echoed so you can test the plumbing.
- `DEFAULT_MODEL`: OpenRouter model slug used when a chat doesn't pick one. Default `anthropic/claude-sonnet-5.5`.
- `ADULT_MODEL`: OpenRouter model slug used for every adult chat. Unset means adult chats are disabled. Pick a model whose provider allows adult fiction; mainstream models decline it.
- `DATABASE_URL`: real Postgres for the server. If unset, it uses an embedded Postgres (PGlite) stored in `DATA_DIR` (default `./data`).
- `ELEVENLABS_API_KEY`, `VENICE_API_KEY`: keys for online voices (easier to add in the app's Settings).
- `FIRST_TOKEN_TIMEOUT_MS`: how long to wait for a model to start replying before trying the next one. Default 90000.
- `PORT`: default 8787.

The key and the model lists can also be set from the app (Settings). Values saved there win over these.
- `HOST`: address to listen on. Default `0.0.0.0`; the deploy script sets `127.0.0.1` so only Caddy can reach it.
- `WEB_DIR`: where the built web app is. Default `../web/dist`.

## Test

```
npm test
npm run typecheck
```

## What's here

- Two accounts, bearer-token login
- Shared character library, plus import of PNG/JSON character cards
- Chats stored as a message tree: regenerate, edit-an-earlier-message and branch switching all keep the original
- Replies stream as server-sent events (or JSON with `"stream": false`)
- Adult lock: adult characters and chats are hidden from every route unless the app sends `X-Adult-Unlocked: 1` (it does that only after Face ID, or the account password via `POST /auth/verify`)
- Serves the web app from `web/dist`
- Editable memory facts per chat, included in the prompt
- Backup models: each reply tries the model list in order and records which model answered
- Settings (`GET/PUT /settings`): API keys (never returned in full) and model lists; `GET /models` lists OpenRouter's catalogue
- Online voices: `GET /voices` lists ElevenLabs and Venice voices for the keys you've added; `POST /tts` returns audio for a few sentences, and keeps a copy in `DATA_DIR/media/tts` so the same words in the same voice are only paid for once
- Comics (`src/comics.ts`): `POST /chats/:id/comic-script` writes a panel script, `POST /chats/:id/comics` draws it in the background (one picture per panel, kept with the comic via `pictures.comic_id`), `PUT /comics/:id` changes the words, `POST /comics/:id/panels/:n/redraw` draws one panel again
- `src/prompt.ts` is where lore, rulebooks and rolled outcomes plug in during Phase 2

## Not yet

Scenarios, lore books, rulebooks, automatic memory extraction, shared live play, push, images, video.
