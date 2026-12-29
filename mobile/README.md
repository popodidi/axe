# Axe for iPhone and Android

Connects to an Axe server with its address and an API key, shows Desktop's chat
list, reads a chat live and sends messages. It opens and starts threads, replies
to a message, lists all threads of a chat and the runs of its bot, and presses a
bot's buttons. Drafts, replies and messages that were not sent are kept on the
phone (`src/writing.ts`); a press that is tried again is still one press
(`src/presses.ts`). What a message says and offers comes from
`packages/client-core/src/messages.ts`, for Desktop too.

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

## Addresses

HTTPS is tried first, for every address. Plain HTTP works only for a `.local`
name, a name without a dot or a private IP address, and only after the switch
for that address (`src/address.ts`, `src/probe.ts`).
