# Story (web app)

The app you use in the browser. It talks to the server in `../server`, which also hosts it. On iPhone, open it in Safari, tap Share, then **Add to Home Screen**. After that it opens full screen like an app.

## What's in this version

- Sign in, or create one of the two accounts with the server's setup key
- Library tab with four sections:
  - Characters: create, edit, delete, and import PNG/JSON character cards (a card's built-in lorebook is saved too)
  - Scenarios: a premise, an opening scene, any number of characters, lorebooks and a rulebook. The AI narrates and plays everyone but you
  - Lorebooks: notes about your world that reach the AI only when their trigger words come up (whole words, any case). Import SillyTavern World Info files. Link them to characters or scenarios
  - Rulebooks: written rules, plus dice. You roll with the 🎲 button (or type `/roll 1d20+3 …`) and the server does the rolling. The AI can be given server-rolled dice each reply too
- Story Assistant tab: talk with an AI that builds characters, scenarios, lorebooks and rulebooks with you. It drafts them as cards; tap one to open it in the normal editor, change anything, and Save. It can see your Library, so you can ask it to change things already there. Adult conversations (when Adult mode is on) use your adult models and can see adult items
- Pictures: tap the picture button on a reply (or at the top of a chat). The app writes a description of the moment from the story and the characters' Appearance; edit it if you like, pick Tall/Square/Wide, and it's drawn while you keep chatting. Optional picture after every reply. Normal chats use an OpenRouter picture model; adult chats use Venice's uncensored models. Choose models and an art style in Settings › Pictures
- Better pictures: the app writes each picture's description like a shot list (one frozen moment, who is where in the frame with their looks beside their pose, how they touch, the camera, the light, what may be cropped). Pick the camera when you make a picture or video: Best fit, Side view, From behind, Your eyes, Whole room or Close-up. Describe yourself in Settings › You in pictures. Adult pictures use Venice's Seedream automatically. Settings › Pictures has High quality and a list of things to avoid
- Story writer mode: tap + in Chats, then "Write a story instead". Give it a title, what it's about, a style, who tells it, and pick characters (and a scenario if you like). The AI writes the story as a book page; you steer with directions, or tap Continue or Next chapter. "Plan the story" writes a chapter-by-chapter outline it then follows. "More…" lets it write several chapters by itself on the server (you can lock your phone; a notification says when they're done) or write the ending. Tap any passage to read it aloud, make a picture, change the words or write it again. Story details has the contents, the outline, memory, writing together, and download as a text file
- Replies that come out as nonsense: replies use steadier settings, and only good-quality hosts on OpenRouter (any host if a model has none). If a reply is still gibberish, tap 👎 under it: that host is skipped for that model from then on and the reply is written again. Settings › Replies has Creativity (Steady, Balanced, Lively), the good-quality hosts switch, and the list of skipped hosts (with Unblock)
- Your own reference pictures (needs Venice): when making a picture, add up to 4 of your own pictures to copy from (clothes, a place, an object, a person) and say what each shows. Give a character more pictures (outfits, other angles) in their editor; they're sent along with the portrait. Add a picture of yourself in Settings › You in pictures (a photo, or one made from your description) so you look like yourself. Uploaded pictures are never used for adult pictures; ones the app made are
- Skip my turn: tap ⏭ Skip above the message box and the character carries the scene on by themselves (what you've typed stays in the box)
- Find characters online: Library › Characters › + › Find characters online searches Chub (adult cards only in Adult mode), or paste a link from Chub, JannyAI/JanitorAI, RisuRealm, or a direct PNG/JSON card link. The card opens in the editor first, with its picture as the portrait and its lorebook. (JannyAI sometimes blocks servers; CrushOn doesn't offer cards)
- Character portraits: make one from the character's Appearance, or upload your own
- Same faces in every picture: when a picture's description names characters who have a portrait, their portraits go along with it (Venice's Seedream), so they look like themselves each time. On by default with a Venice key; switch it off or pick the model in Settings › Pictures. If it can't be done, the picture is made the usual way and a note says why
- Notifications: turn them on per phone in Settings › Notifications. You're told when the other person writes in a chat you play together, when the AI's reply is ready, and when a video is ready, but never about the chat you're looking at. Adult chats never show their text on the lock screen. On iPhone, add the app to your Home Screen first
- Under each reply: which lore notes were used and why, and the AI's dice
- A calmer row under each reply: read aloud, versions and Try again stay; the ⋯ button holds Picture, Video, Comic, Copy, Edit and "Reads like nonsense". Spoken lines in "quotes" show in their own colour so they stand out from narration and *actions*
- Comics: ⋯ under a reply › Make a comic of the story so far. Pick a style (comic book, manga, graphic novel, cartoon or your own), a panel shape and 3, 4 or 6 panels. The app writes a script (what each panel shows, a caption, and up to two spoken lines); change anything, then Draw. Each panel is one picture (same cost as making that many pictures), drawn one at a time on the server with the characters' portraits so faces stay the same; the comic fills in while you keep chatting. The words are lettered on top by the app, never drawn into the picture, so they're always readable and changing them is free. Tap a panel to change its words or draw it again; the download button saves the whole page as one picture (Share › Save Image on iPhone)
- Format buttons above the message box: *Action*, "Speech", ((out of character)) and 🎲 Dice. Select words first to wrap them
- Chats with streaming replies, try again, edit an earlier message, and a version switcher on every branch
- Settings: add your OpenRouter key and choose models (with backups that take over if one fails) right in the app
- Memory: facts per chat the story should always remember (pin the important ones)
- Select any words in a message, then Speak or Copy them
- Speaker button on every message, plus an auto-read switch for new replies
- Per-character voices and a narrator voice: the device's own voices, or online voices from ElevenLabs and Venice (add a key in Settings › Voices). Online voices play a few sentences at a time so they start quickly, and fall back to a device voice if the service fails
- Videos: tap the film button on a reply, or open a picture and tap Animate. The app writes what the video shows (or how the picture moves); pick the shape, length and sound, see the exact price, then it's made in the background (usually 1 to 5 minutes) and plays in the chat. Adult chats use Venice's uncensored video models. Choose models in Settings › Videos
- Videos keep faces the same: when the people in a video have portraits (and "Keep faces the same" is on in Settings › Pictures), the video is made by a Venice reference-to-video model (like Seedance) with their portraits, and the price line says "Keeps … looking like their picture". If there's no such model, or Venice won't take the pictures, the video is made the usual way instead of failing. Adult videos only use uncensored reference models, and never uploaded photos
- Venice backup key: add a second Venice key in Settings. If Venice refuses the main key (for example, it runs out of credit), pictures, videos and voices switch to the backup automatically
- Backups: the server saves everything (chats, characters, settings, pictures and videos) every night and keeps the newest 5. The first account can back up now, download a backup, or restore one in Settings › Backups
- Character portraits show in the chat list, the chat header and beside the character's replies. In Library › Characters, one tap makes portraits for every character that doesn't have one yet
- Edit any message, yours or a character's, in place (the pencil button). Your own messages can also be saved and sent again for a new reply, keeping the old version
- System prompts: your own instructions for every chat (and extra ones for adult chats) in Settings › System prompt, optionally replacing the app's built-in opening instruction; instructions per character (imported from card files too) and per chat (brain button). {{char}} and {{user}} are filled in
- Play together: start a chat (or turn it on later under the ⋯ Chat options button) with "Play together", and the other person sees it in their Chats list. You both see every message as it's sent and the AI's reply as it's written, plus who's here and who's typing. The AI knows which of you wrote what and answers both. "✋ Hold reply" sends one message without a reply, so the other person can add theirs; then either of you taps "Get the reply now"
- Private chats: each person only sees the chats they started, plus chats shared with them to play together (marked "Together" in the Chats list). Story Assistant conversations are private too
- Private library: your characters, scenarios, lorebooks and rulebooks are yours alone until you share them. Open one and turn on "Share with …": the other person can then see it and play with it, but only you can change or delete it ("From james" shows on theirs, "Shared" on yours). Sharing a scenario also shares its characters, lorebooks and rulebook; sharing a character shares its lorebooks. To change something shared with you, tap "Make a copy": the copy is yours and private. If you stop sharing, chats the other person already started with it keep working
- Settings are each person's own (models, instructions, picture and reply settings). The API keys are shared: both accounts use them, but only the account that set up the app can see or change them
- Delete chats: Edit on the Chats list, or ⋯ Chat options › Delete this chat (deletes its messages, memories, pictures and videos). Only the person who started a chat can delete it; the other person can leave a shared chat
- Stays signed in: the login is kept on the device, with a backup cookie on the server in case the phone clears the app's data
- Adult mode: a switch in Settings. Turning it on asks for Face ID (via a passkey on the device) or your account password, once; it then stays on, on that device, until you turn it off. While it's on, the screen is blanked in the app switcher.

Not yet: hands-free voice mode.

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
