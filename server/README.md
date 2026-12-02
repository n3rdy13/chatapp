# Story app server (Phase 1)

API for the two-person scenario/character chat app. See the build plan doc for the full roadmap.

## Run it

```
npm install
SETUP_KEY=choose-a-secret OPENROUTER_API_KEY=sk-or-... npm start
```

- `SETUP_KEY`: lets you create the two accounts (`POST /auth/setup`). A third account is refused.
- `OPENROUTER_API_KEY`: without it, replies are echoed so you can test the plumbing.
- `DEFAULT_MODEL`: OpenRouter model slug used when a chat doesn't pick one. Check the slug on openrouter.ai.
- `ADULT_MODEL`: OpenRouter model slug used for every adult chat. Unset means adult chats are disabled. Pick a model whose provider allows adult fiction; mainstream models decline it.
- `DATABASE_URL`: real Postgres for the server. If unset, it uses an embedded Postgres (PGlite) stored in `DATA_DIR` (default `./data`).
- `PORT`: default 8787.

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
- Adult lock: adult characters and chats are hidden from every route unless the app sends `X-Adult-Unlocked: 1` (it does that only after Face ID)
- Editable memory facts per chat, included in the prompt
- `src/prompt.ts` is where lore, rulebooks and rolled outcomes plug in during Phase 2

## Not yet

Scenarios, lore books, rulebooks, automatic memory extraction, shared live play, push, images, video.
