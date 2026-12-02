# Story app (iPhone)

SwiftUI app for iOS 17 and later. No third-party packages.

## What's in this version

- Sign in to your server; the login token is kept in the Keychain
- Characters: create, edit, delete, import PNG/JSON character cards
- Chats with streaming replies, try-again, edit-an-earlier-message, and a version switcher for every branch
- Message text is selectable down to single words (select, then Speak or Copy)
- Speaker button on every message, plus an auto-read switch for new replies
- Per-character voices and a narrator voice, using the iPhone's own voices
- Adult profile: hidden until you unlock with Face ID (or passcode); locks again when you leave the app; the app switcher shows a blank screen

Not yet: hands-free voice mode, scenarios, lore books, rulebooks, shared live play, images, comics, video.

## Build

This project is generated with XcodeGen, so there's no `.xcodeproj` to commit.

```
brew install xcodegen
cd ios
xcodegen generate
open StoryApp.xcodeproj
```

Before building for your phone, edit `project.yml` and set:

- `PRODUCT_BUNDLE_IDENTIFIER` to your own bundle ID
- `DEVELOPMENT_TEAM` to your Apple team ID

The GitHub workflow in `.github/workflows/ci.yml` compiles the app on a Mac runner on every push, without signing. It only proves the code compiles; it does not make an installable build.

## Server address

The server must be reachable over **https**. iOS blocks plain http except on your local network. For a droplet you'll want a domain name and a free certificate (Caddy does this automatically).
