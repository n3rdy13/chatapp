# Story app: handoff for Claude Code

Private two-person iOS app for James and his wife Stacey. A Reverie-style (reverie.im) character chat and story app, but not a public product: no payments, no public library, no moderation system. **Scenarios are the main feature** (not built yet).

Full plan: "Scenario Story App: Build Plan" (Claude Doc): https://claude.ai/artifact/RsLo1x63nDDi1DDzqEWw7X
Status notes also live in the claude.ai Project "chat app" (`claude/status.md`).

## How to work with James
- He dictates with voice-to-text, so expect transcription errors; read past them.
- Be direct and honest. Challenge bad ideas and say plainly when something is flawed or unverified. No flattery.
- Before starting any build, recommend the model and effort level that fits it. Opus 5.5 at high effort for the server, the scenario/prompt engine, the rules engine and live sync. Sonnet 5.5 at medium effort for SwiftUI screens, forms and CRUD.
- He uses the phone mostly. Keep chat replies short.

## Layout
```
server/   Node 22 + TypeScript + Fastify API. Tests with node:test via tsx.
web/      React + Vite web app (PWA), served by the server. This is the chat app.
ios/      "Stories" iPhone app: the web app in a WKWebView plus the Pulse Remote device code (from n3rdy13/Pulseremote). XcodeGen (ios/project.yml); .github/workflows/ios.yml builds Stories-unsigned.ipa, which James signs and sideloads.
.github/workflows/ci.yml   server tests (Linux) + iOS compile check (macos-15, no signing)
```

## Commands
```
# server
cd server && npm install
npm test            # node:test, in-memory PGlite
npm run typecheck
SETUP_KEY=secret OPENROUTER_API_KEY=... ADULT_MODEL=... npm start   # port 8787, data in ./data

# iOS (needs a Mac)
brew install xcodegen
cd ios && xcodegen generate && open StoryApp.xcodeproj
```
The first session had no Swift toolchain; it verified the iOS code only through the CI job. If you have a Mac, run it in the simulator and fix what breaks.

## State of things (as of 2026-12-02)
- **Server: built and tested.** Two accounts only (setup needs `SETUP_KEY`), shared character library, PNG/JSON card import, chats stored as a message tree (regenerate, edit-an-earlier-message and branch switching never overwrite), streaming replies (SSE or JSON with `"stream": false`), editable per-chat memory facts, adult lock.
- **iOS app: compiles in CI (`BUILD SUCCEEDED`), never run on a device or simulator.** Login (token in Keychain), characters (create, edit, delete, import cards), chats with streaming, try-again, edit-and-resend, version switcher, selectable text (UITextView wrapper), speaker button, auto-read, per-character voices, adult lock with Face ID.
- **Not built:** hands-free voice mode, scenarios, lore books, rulebooks, Labs builder, shared live play, push notifications, images, comics, video. (Automatic memory extraction: built Dec 26, see Long chats.)
- **Not set up:** TestFlight signing/upload, hosting, https.

## Decisions already made (don't re-ask)
- Native SwiftUI, installed through TestFlight. James has a paid Apple developer account and already builds his Work Time iOS app through GitHub; reuse that signing setup.
- Server on a DigitalOcean $12/month droplet (2 GB RAM, 1 vCPU) with Postgres and pgvector. Needs a domain and https (Caddy). Not created yet. iOS blocks plain http except on the local network.
- Text AI through OpenRouter. Images, comics and video through fal.ai (same as his GenStudio project).
- Adult profiles are kept. Adult characters and the chats made from them are hidden from every route unless the request has `X-Adult-Unlocked: 1`; the app sends that only after Face ID or passcode, and re-locks on `.background`. Adult chats always use `ADULT_MODEL` (separate setting; unset means adult chats are disabled). The household has children, so keep this gate airtight and test any new route against it (see `server/test/adult.test.ts`).
- Mainstream models (Anthropic, OpenAI) decline explicit content, so `ADULT_MODEL` must be a model whose provider allows adult fiction. James picks it. Do not write explicit content yourself.
- Reading aloud uses the iPhone's built-in voices (AVSpeechSynthesizer). Voice conversation means hands-free talk-and-listen on the device, not phone-call style realtime voice. No voice calls, no cloud voices for now.
- Dropped from Reverie: Moments, achievements, public library, payments, novel writer tools. Kept: characters, lore books, memory, branching, group chat, the comic generator.

## Architecture notes
- `server/src/prompt.ts` builds every model request. Marked spots show where lore entries, rulebook text and server-rolled outcomes plug in during Phase 2.
- `server/src/tree.ts`: messages have `parent_id`; siblings share a parent; `chats.active_leaf` is the branch being read. Recursive CTE gives the path root to leaf.
- `server/src/db.ts`: uses real Postgres when `DATABASE_URL` is set, otherwise PGlite (Postgres in WASM). Same SQL runs on both. The schema runs statement by statement at startup; new columns use `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`.
- **The server rolls dice and tracks stats in code; the AI only narrates outcomes.** Keep it that way in the rules engine.
- iOS: `AppState` (login, adult lock), `APIClient` (async/await, SSE streaming through `URLSession.bytes`), `Speaker` (speech), views under `ios/StoryApp/Views`. Screens with async helpers are marked `@MainActor`.

## Character library (Dec 25)
- Card import (`server/src/cards.ts`): Tavern V1/V2/V3 JSON and PNG (tEXt, zTXt and iTXt chunks), Pygmalion/TavernAI JSON, text-generation-webui YAML (`yaml.ts`, a small reader for flat files), Agnai JSON, Backyard AI `.byaf` and RisuAI `.charx` archives (`zip.ts`). `characters.card_original` keeps the imported card (`{ format, card }`) so exports give back fields the app doesn't use.
- Export (`cardExport.ts`): JSON V2 with V1 mirror fields, JSON V3, PNG with both `chara` and `ccv3`. The app's own fields (appearance, background, speech_style, rules) go in `data.extensions.stories` and are also written into the description for other apps. Non-PNG portraits get a plain gradient PNG (no image library on the server). The phone downloads through `POST /characters/export-link` (short-lived link, the iPhone app turns downloads into the share sheet).
- `characterLibrary.ts`: tags (each person's own; `tags`, `character_tags`), favourites (per person), folders (`characters.folder`), `/search` over characters and chat messages, version history (`character_versions`, before each change, last 30), bulk import preview (`/characters/import-check` then `/characters/import-save`), duplicates. Matching art is found in the web app (difference hash on a canvas), since the server can't decode pictures.
- `alternate_greetings` become sibling branches of the first message when a chat starts.

## Chat controls (Dec 25)
- `steer.ts`: one reply's steering (length with a token cap, pace, tone, no repeats, your own note, prefill), added as a ((For this reply only…)) note; nothing is saved. Try again shows the model how earlier versions began (`vary`, on by default) so rerolls differ. Continue saves the longer reply as a sibling (swipe back to undo). Prefill is sent as a trailing assistant message and saved as part of the reply.
- `chatTools.ts`: delete a message (and its subtree), impersonate (writes your next line, not saved), course correction (`chats.course_note`, followed by the AI; `course_every` runs it in the background after replies), quick replies (per person), chat export (Markdown, text, SillyTavern JSONL with swipes) and import.
- `GET /chats` says `replying` per chat. The web app keeps recent chats as tabs (localStorage), with a dot for new replies and a notice when a background reply finishes; a chat opened mid-reply follows it via `/chats/:id/reply`.

## Group chats and personas (Dec 25)
- Group chat = `chats.mode = 'group'`, cast in `chat_characters` (with `joined_at`, `sees_all`, `model`, `instructions`, `muted`). Each reply is one member's (`messages.speaker_id`); `buildPrompt` gets `group` and shows other members' and players' messages as user turns with a name in front. `pickSpeaker` in app.ts: chosen member, else (unless `turn_mode = 'rotate'`) the member named in the newest message, else with `'smart'` a short model call, else the next member after the last speaker. A late joiner's history starts at `joined_at` unless `sees_all`. `/chats/:id/reply` works after an assistant message in a group (members answering each other; the web app's Auto loops it).
- `personas.ts`: per-user personas (display `name`, `ai_name` for the AI, pronouns for `{{sub}}`/`{{obj}}`/`{{poss}}`/`{{poss_p}}`/`{{ref}}`, appearance, personality, example, lorebooks). Default persona, per-chat choice (`chat_personas`), temporary per-chat personas (`chat_id`) that can be kept. Adult personas are hidden while locked and never used in a normal chat. `spreadAdult` also marks group chats and stories with an adult cast member as adult.

## World building (Dec 25)
- `lore.ts`: entries can have second words with a logic (`and_any`, `and_all`, `not_any`, `not_all`), pattern keys written `/like this/i`, case and whole-word matching, a chance (`probability`), and a position: before the characters, after them (the old default), or `depth` messages from the newest as `role` (`insertAtDepth`; depth 0 is added to your newest message, the AI's role never ends the prompt). `checkLore` says why each entry was or wasn't used (the tester, `POST /lorebooks/test`).
- Imports read SillyTavern World Info (with its numbered settings), card books, NovelAI `.lorebook`, Agnai memory books and RisuAI exports; exports write World Info, NovelAI and Agnai (`/lorebooks/:id/export-link`).
- `world.ts`: lorebooks in all of someone's chats (`lorebook_global`, per person) and in one chat (`chat_lorebooks`); generators (`generators`, weighted items, shareable like the library) used in a chat every turn or by the AI (`chat_generators`); macro variables (`chat_variables`, `user_variables`).
- `macros.ts`: `{{random}}`, `{{pick}}` (stable per chat), `{{roll}}`, `{{getvar}}`/`{{setvar}}`/`{{addvar}}`/`{{incvar}}`/`{{decvar}}` and the global ones, `{{if::a < b}}…{{else}}…{{/if}}`, `{{gen::Name}}`, dates. Filled in on the system prompt and lore every reply without saving variables; your own messages are filled in when sent and their variable changes are kept. The AI's reply only has `{{gen}}` and `{{roll}}` filled in, and only for generators the chat lets it roll. Rolls are saved in `messages.rolls.gens`.

## Long chats (Dec 26)
- Before Dec 26 chats and group chats sent the whole path every reply; stories capped at `MAX_STORY_CHARS`. Now `promptFor` (app.ts) fits history to a budget (`context.ts`): the smallest context length among the chat's models (OpenRouter catalogue via `modelContexts()`, never waits more than 4 s; unknown model = `FALLBACK_CONTEXT` 32k) less reply room, a margin and the rest of the prompt, capped by Settings › Replies › Chat history (`history_length`: short 12k, standard 32k, long 64k, max). Token counts are estimates (chars / 3.5).
- `history.ts`: `chat_summaries` rows are keyed by `upto_message_id`; a summary is used only when that message is on the path being read, so swipes and branches stay correct. After each reply (background, `maintenance: true` in index.ts, off in tests unless passed), the summary is brought forward once raw history passes 85% of its room, down to 50% (`refreshTarget`), in chunks of 10k tokens. Editing a message deletes summaries that cover it. Late joiners in group chats get no summary.
- Automatic memory facts: every 10 new messages on a branch (`chat_memory_runs` marks how far), the newest exchange left for next time. `memories.auto` + `source_message_id`: an auto fact is only sent on branches containing its source message. Editing an auto fact makes it a normal one. Per-chat switch `chats.auto_memory`. At most 50 auto facts per branch.
- Background calls go through `completeAll` = `modelsFor(chat)`, so adult chats use the adult models; nothing runs for an adult chat with no adult model set. New routes (`GET/PUT /chats/:id/summary`, `PUT /chats/:id/auto-memory`) go through `chatFor`.

## Remote device (Pulse Remote)
- The device listens for Bluetooth advertisements (see ios/Stories/DeviceProtocol.swift). Only a native app in the foreground can send them; browsers can't advertise at all. That's why the iPhone app exists.
- Always on (James's choice, Dec 17): every chat and story gets `deviceInstructions` in nonstop mode, and the web app always runs tags in nonstop mode when the device is available. The old per-chat columns `device_enabled`/`device_use` and PUT /chats/:id/device remain but are ignored. Originally: per-chat switch `chats.device_enabled`. When on, `prompt.ts` adds `deviceInstructions` and the AI writes tags: `[[device 1-7]]`, `[[device 5 20s]]`, `[[device stop]]`, `[[device pattern NAME]]`.
- The server strips tags from every reply (on or off) and stores them in `messages.device` with their positions; with the device on, the AI sees its earlier tags again in the prompt.
- The web app (`web/src/device.ts`) reads tags while the reply streams, hides them, and runs them in order through `window.webkit.messageHandlers.storyDevice`. Timing logic lives in the web app, so it changes without a new IPA. Parsers in server/src/device.ts and web/src/device.ts must stay in step.
- Limits James chose: AI only uses frequencies 1-7 (clamped in the parser, the web queue and the app). Stops on Stop button, leaving the chat, switching off, and after 30 minutes with no new tag. Leaving the app does NOT stop it (James's choice, same as Pulse Remote) unless "Stop when I leave the app" is on in the app's Settings.
- The iPhone app's device code (ios/Stories: DeviceProtocol, Broadcaster, Remote, Patterns, Components, Control/Patterns/Settings views, Intents) is copied from n3rdy13/Pulseremote. Keep it in step when Pulse Remote changes. Chat-driven calls pass `fromChat: true`; anything else posts `story-native` events (`stopped`, `manual`) so the page drops its queue.
- Nonstop mode (`device_use = 'nonstop'`, the last "How often" choice; chats and stories share it): the AI is told never to stop and to vary strength every reply. In `web/src/device.ts` the queue starts at level 1 when a reply begins, turns the AI's stop tags into level 1, lets timed steps keep going, and drifts one level up or down (within one of the AI's last level) after 25-45 s without a tag. Your Stop, the app's Stop, or taking over in the app holds it off until the AI sends a new level or pattern. Leaving the chat, switching the remote off, and 30 minutes with no messages still stop it.
- In the app, the adult lock uses native Face ID (`storyAuth` handler) because passkeys need an associated-domains entitlement a sideloaded app doesn't have.

## Known gaps and risks
- The iOS app has not been run. Expect UI and runtime bugs.
- `DEFAULT_MODEL` in `server/src/llm.ts` is a model slug written from memory (`anthropic/claude-sonnet-4.5`). Check it against OpenRouter's current list.
- No way yet to delete a chat; adult-profile unlock is a client-side Face ID gate plus a header the server trusts (fine for two people on a private server, not a security boundary against someone with the token).
- `ios/project.yml` has placeholder `PRODUCT_BUNDLE_IDENTIFIER` (`com.example.storyapp`) and empty `DEVELOPMENT_TEAM`. James must supply real values.
- Voice picker lists English voices only.

## Next steps, in order
1. TestFlight upload workflow. Ask James for his Work Time app's workflow to adapt, plus bundle ID and Apple team ID.
2. Deploy the server: droplet, Postgres, Caddy with a domain, systemd service. Ask James whether he has a domain.
3. First run on the phone; fix what breaks.
4. Phase 1b: hands-free voice mode. Apple on-device speech recognition listens; about 1 second of silence sends the turn; reply is read aloud; then listen again with a chime. Spoken commands: stop, repeat that, try again, go back, end session. Different voice per character and narrator. Siri shortcut "continue my story" (App Intents, same approach as his Work Time app). Known limit: interrupting mid-reply works on AirPods/Bluetooth but not on the phone speaker (the mic hears the app's own voice).
5. Phase 2: scenarios (setting, premise, cast, lore books, rulebook, opening scene, goals), lore books with pgvector retrieval, rulebooks and the rules engine, Labs builder that drafts a whole scenario in stages. Video and image batches must need a confirm tap because they cost money.
6. Phase 3: shared play (both phones in one story, turn indicator, push notifications, joint storyline where they take turns writing and the AI can co-write, suggest or stay out).
7. Phase 4 and 5: scene images and comic generator (save a reference image per character and send it with every panel for consistent faces), then video.

## Open questions for James
- Which OpenRouter models for `DEFAULT_MODEL` and `ADULT_MODEL`.
- Bundle ID and Apple team ID.
- Does he have a domain name for the server.
