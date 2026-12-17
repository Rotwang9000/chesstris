# Offline mode and the phone app

Offline mode runs the whole game on the device: battles against computer
opponents, no server and no network. It's the basis for the Android/iOS app.

## Trying it

- In a browser: `https://tetches.com/?offline=1`. Add `&seaScale=0.2` to run the
  sea 5× faster for testing.
- As a self-contained folder: `npm run build:app` writes `app/www/` (about 4.4 MB),
  which runs from any static file server with no internet.

## Installing from the website

tetches.com is installable ("Add to Home screen" or "Install app"):

- **Opening offline:** the manifest's `start_url` is `/?offline=1&app=1`, so the
  installed app opens in offline mode.
- **Going online:** the welcome screen offers **🌐 PLAY ONLINE** once a quick
  `/api/health` check (2.5 s at most) finds the server. Otherwise it reads
  "You're offline".
- **Coming back:** in the app's online mode, the welcome screen links back to
  offline play.
- **Shortcuts:** long-pressing the app icon offers both modes.

`public/sw.js` keeps the app working with no connection. It's registered only
for the installed app, offline mode, or while an install is in progress
(`public/js/offline/appShell.js`), never for the ordinary website or inside a
portal's frame. Its caching rules:

| Request | Handling |
|---|---|
| The game's files | Network first, so you always get the latest deploy online; the cached copy offline |
| three.js and the font from the CDNs | Cache first |
| socket.io, the API, admin and ads | Never touched |

After loading, the page asks the worker to cache everything it loaded, plus
the offline engine. The engine's URL carries the build version, so a cached
page and its cached engine always match.

## How it works

The game's own server code runs in a Web Worker inside the page:

| Piece | File |
|---|---|
| Service wiring, shared by the Node server and the engine | `server/services.js` |
| Worker entry: an empty world, battles only | `offline/engine.js` |
| In-memory stand-in for the socket.io server | `offline/fakeIo.js` |
| Browser versions of Node-only modules (persistence, logging, metrics, Sentry, funnel, HTTP API, crypto, Buffer/process) | `offline/shims/` |
| Engine bundler → `public/dist/offline-engine.js` | `scripts/build-offline.js` |
| socket.io-client lookalike that talks to the worker | `public/js/offline/localSocket.js` |
| The `?offline=1` / `window.__TETCHES_OFFLINE__` switch | `public/js/offline/offlineMode.js` |
| Self-contained app folder: local three.js and font, no socket.io | `scripts/build-app.js` |

The client code is unchanged apart from choosing the local socket. When
offline, the UI does the following:

- The welcome screen offers Battle only.
- The battle menu picks opponents (1–3 bots), difficulty and Quick (10 pieces) or Tide (16),
  then starts the game straight away.
- Ads, accounts, world codes and invite links are hidden (`<html data-offline>`).

The world starts empty on each launch, and nothing is saved yet.

## Android app (Capacitor)

The Android project lives in `android/` (Capacitor 8: compile/target
API 36, min API 24; app id `com.tetches.app`, which Play never lets
change). It packages `app/www/`, so the app is offline battles against
the computer. PLAY ONLINE pings `https://tetches.com/api/health` (a
no-cors fetch; the route sends `Cross-Origin-Resource-Policy:
cross-origin` for this) and opens tetches.com in the phone's browser.

Toolchain, in `~/android` on the dev box (not system-wide): `jdk21/`
(Temurin 21) and `sdk/` (platform 36, build-tools 36, platform-tools).
Capacitor 9 needs Node 24, and the box runs Node 22 (as does the live
server), so we stay on Capacitor 8 until that changes.

```bash
export JAVA_HOME=~/android/jdk21 ANDROID_HOME=~/android/sdk
npm run build:android
# → android/app/build/outputs/bundle/release/app-release.aab  (upload to Play)
# → android/app/build/outputs/apk/release/app-release.apk     (sideload to test)
```

Release builds are signed with the Play **upload key**,
`~/android/keys/tetches-upload.jks`, whose passwords are in
`~/android/keys/keystore.properties` (or the file that
`TETCHES_KEYSTORE_PROPS` names). Neither is in the repo; back them up.
With Play App Signing, Google holds the real app-signing key, and a
lost upload key can be reset through Play support.

Raise `versionCode` (and `versionName`) in `android/app/build.gradle`
for every upload. `scripts/android-icons.sh` regenerates the launcher
icons and splash screens from `public/img/icon-512x512.png`.

The box can't run the emulator (no KVM access), so check a build by
sideloading the APK onto a phone, or by serving `app/www/` and opening it
in a phone-sized browser window.

## Next steps

1. **Google Play.** An organisation developer account (D-U-N-S) avoids
   the 12-tester closed-testing rule. The store listing needs a privacy
   policy URL, the data-safety and content-rating forms, a 512 px icon, a
   1024×500 feature graphic and phone screenshots.
2. **Polish:**
   - stats or a win streak saved on the device;
   - pass-and-play;
   - pausing the engine when the app goes to the background.
