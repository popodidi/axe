# @axe/sealed-form

The sealed form crypto and field checks in one zero-dependency ES module,
[`sealed.js`](sealed.js) (types: [`sealed.d.ts`](sealed.d.ts)). Every client
that fills a sealed form runs this same file:

- the form page `axe server` serves at `/form/`
  ([`crates/axe-server/form`](../../crates/axe-server/form), where
  `sealed.js` is a symlink to this file so the crate, and its crates.io
  package, embed it; `src/form_page.rs`);
- the copy of that page on GitHub Pages
  ([`.github/workflows/form-page.yml`](../../.github/workflows/form-page.yml)
  stages this file);
- `@axe-os/client-core/sealing` (`packages/client-core/src/sealing.ts`), with
  which Axe Desktop and the phone app verify a node-signed form and seal the
  reply in the app; each passes its own crypto and storage.

What it does (verify a spec link, format checks, fingerprint, seal, open a
sealed message) is described in the form page's
[README](../../crates/axe-server/form/README.md). Its tests are
`crates/axe-server/form/test/unit.mjs` (`npm -w @axe/sealed-form test`).

Licensed under MIT or Apache-2.0, at your option.
