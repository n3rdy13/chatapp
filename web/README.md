# Story (web app)

The app you use in the browser. It talks to the server in `../server`, which also hosts it. On iPhone, open it in Safari, tap Share, then **Add to Home Screen**. After that it opens full screen like an app.

## What's in this version

- Sign in, or create one of the two accounts with the server's setup key
- Library tab with four sections:
  - Characters: create, edit, delete, and import PNG/JSON character cards (a card's built-in lorebook is saved too)
  - Scenarios: a premise, an opening scene, any number of characters, lorebooks and a rulebook. The AI narrates and plays everyone but you
  - Lorebooks: notes about your world that reach the AI only when their trigger words come up (whole words, any case). Import SillyTavern World Info files. Link them to characters or scenarios
  - Rulebooks: written rules, plus dice. You roll with the 🎲 button (or type `/roll 1d20+3 …`) and the server does the rolling. The AI can be given server-rolled dice each reply too
- Story Assistant tab: talk with an AI that builds characters, scenarios, lorebooks and rulebooks with you. It drafts them as cards; tap one to open it in the normal editor, change anything, and Save. It can see your Library, so you can ask it to change things already there. Adult conversations (when unlocked) use your adult models and can see adult items
- Pictures: tap the picture button on a reply (or at the top of a chat). The app writes a description of the moment from the story and the characters' Appearance; edit it if you like, pick Tall/Square/Wide, and it's drawn while you keep chatting. Optional picture after every reply. Normal chats use an OpenRouter picture model; adult chats use Venice's uncensored models. Choose models and an art style in Settings › Pictures
- Character portraits: make one from the character's Appearance, or upload your own
- Under each reply: which lore notes were used and why, and the AI's dice
- Format buttons above the message box: *Action*, "Speech", ((out of character)) and 🎲 Dice. Select words first to wrap them
- Chats with streaming replies, try again, edit an earlier message, and a version switcher on every branch
- Settings: add your OpenRouter key and choose models (with backups that take over if one fails) right in the app
- Memory: facts per chat the story should always remember (pin the important ones)
- Select any words in a message, then Speak or Copy them
- Speaker button on every message, plus an auto-read switch for new replies
- Per-character voices and a narrator voice: the device's own voices, or online voices from ElevenLabs and Venice (add a key in Settings › Voices). Online voices play a few sentences at a time so they start quickly, and fall back to a device voice if the service fails
- Adult profile: hidden until you unlock with Face ID (via a passkey on the device) or, where that isn't available, your account password. It locks again when you leave the app or switch tabs, and the screen is blanked in the app switcher.

Not yet: video, hands-free voice mode, shared live play.

## Develop

Run the server (`npm run dev` in `../server`), then:

```
npm install
npm run dev
```

Vite serves the app on http://localhost:5173 and passes API calls to the server on port 8787.

## Build

```
npm run build
```

Writes `dist/`, which the server serves at `/`.

## Notes

- **https is required** for Face ID unlock and for "Add to Home Screen" to work well. For a droplet, use a domain name and a free certificate (Caddy does this automatically). `localhost` works for testing.
- The Face ID check happens on the device, the same as in the old iPhone app. It's a privacy screen, not a lock against someone who knows your password.
- iPhone Safari only starts speech after a tap. Turning on auto-read is a tap, so auto-read works after that.
- Voices from the old iPhone app don't carry over. Pick them again in the character editor.
- A character's online voice works on every device. A device voice only works on devices that have that voice.
