# Axe for iPhone and Android

Connects to an Axe server with its address and an API key, shows Desktop's chat
list, reads a chat live and sends messages. Drafts and messages that were not
sent are kept on the phone (`src/writing.ts`).

Expo SDK 58, React Native 0.88.2 and `expo-router`, with no Expo cloud service.
It has its own `npm install`: React Native needs one exact React version, which
is not the one the other apps use. The shared packages are read from source
(`metro.config.js`, `tsconfig.json`): the connection and the list's rules from
`packages/client-core`, live data from `packages/data-hub`, which runs in the
app's own process (`src/session.ts`).

```sh
npm ci
npm run typecheck
npm test                 # unit and whole-app screen tests, on a made-up server
npm run bundle           # what CI bundles, iOS and Android
engine/hermes.sh /tmp/hermes && npm run engine -- /tmp/hermes
```

The last line builds the JavaScript engine that React Native ships and runs the
shared packages in it (`engine/`). CI runs all of these on a pull request that
touches `mobile/` or a shared package.

## Run it on a phone or emulator

```sh
npx expo run:android     # needs the Android SDK
npx expo run:ios         # needs a Mac with Xcode
```

Both write a native project (`android/`, `ios/`) from `app.config.ts`; neither
is committed. The default is **Axe Edge** (`io.axeos.mobile.edge`);
`AXE_MOBILE_VARIANT=stable` makes **Axe** (`io.axeos.mobile`).

On the server, `axe token create --label phone` prints a key. An Android
emulator reaches the computer it runs on at `10.0.2.2`.

## Test builds and pictures from CI

`.github/workflows/mobile.yml` builds Axe Edge for both phones when `main`
changes it, and for any branch by hand:

```sh
gh workflow run mobile.yml --ref <branch>
gh run download <run id>
```

Each run keeps an APK that installs on a phone, an app for the iPhone simulator
(`xcrun simctl install booted "Axe Edge.app"`), and pictures of the main
screens, light and dark. `screens/screens.sh` takes the same pictures here: it
installs the app and follows `screens/flow.yaml` on the made-up server of the
tests. A new screen gets its steps there.

The version is the next minor's, as for Axe Edge on the Mac, and the build
number is the run's (`app.config.ts`). The iPhone app is not signed, and the APK
has a public test key: neither is for a store.

## Addresses

HTTPS is tried first, for every address. Plain HTTP works only for a `.local`
name, a name without a dot or a private IP address, and only after the switch
for that address (`src/address.ts`, `src/probe.ts`).
