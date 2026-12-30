# Axe for iPhone and Android

Connects to an Axe server with its address and an API key, shows Desktop's chat
list, reads a chat live and sends messages. It opens and starts threads, replies
to a message, lists all threads of a chat and the runs of its bot, presses a
bot's buttons and opens what a message links to. Drafts, replies and messages
that were not sent are kept on the phone (`src/writing.ts`); a press that is
tried again is still one press (`src/presses.ts`). What a message says and
offers comes from `packages/client-core/src/messages.ts`, for Desktop too.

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

## Search

Search on the chat list and in a chat's header is Desktop's ⌘K as a page
(`src/app/search.tsx`, `src/search.ts`): the same questions to the server,
filters, prefixes, order and words, from `packages/client-core`
(`cmdk-filters.ts`, `cmdk-items.ts`). Both apps test them on one sample
(`cmdk-sample.ts`). It lists only what the app can open: under Widgets the
built-in ones it draws, and none a bot made.

## Overviews

Tasks, Fleet, Runs, Services and Pulse open from search in the same sheet as a
link, and full screen from a pin above the chats (`src/tiles/`, `src/pins.ts`;
the list is the server's: [Pins](../docs/user/reference/api.md#pins)). All but
Pulse, which has its own view, are described once in `packages/client-core`
(`widgets.ts`): what to read, the filters and the blocks to draw.
`src/item/widget.tsx` reads that live while the sheet is in sight, and
`src/item/blocks.tsx` has one native component for each type of block. A block
type without one does not compile, nor does a widget with its own view on
Desktop that `src/links.ts` neither shows nor calls "desktop-only". Both apps
test the blocks on one sample (`widget-sample.ts`): the same words and the same
things to press.

## What a link opens

A ref or link in a message opens in one sheet over the chat (`src/app/open.tsx`,
`src/item/`): a task and its runs, a doc, a run, a picture or another file. A
link inside it opens on top, with Back. `src/links.ts` decides what a link is,
by Desktop's rules in `packages/client-core`; a web address opens in the
system's browser sheet. A kind this version does not show says so and offers
the link.

A stored HTML page opens in a web view of its own (`src/item/page.tsx`). No
script runs in it, it has no bridge to the app, no origin, no cookies and no
key. It may load styles, pictures, fonts and media over HTTP and HTTPS, as in
Desktop (`packages/client-core/src/html-csp.ts`), and nothing else: no request,
frame or form. It cannot go to another page; a link in it opens only when
tapped. iOS also refuses plain HTTP there.

## Addresses

HTTPS is tried first, for every address. Plain HTTP works only for a `.local`
name, a name without a dot or a private IP address, and only after the switch
for that address (`src/address.ts`, `src/probe.ts`).
