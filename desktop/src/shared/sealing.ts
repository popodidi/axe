/**
 * Sealing in Desktop: the shared code (`@axe-os/client-core/sealing`) on this
 * process's WebCrypto, with the node keys last seen in the renderer's
 * `localStorage`. The first run, a form card in chat and the Control Plane's
 * bridge (`main/pane-seal.ts`) all seal with it.
 */
import { createSealing } from "@axe-os/client-core/sealing";

export { complete, typedProblem, type FormValue, type OpenedForm } from "@axe-os/client-core/sealing";

export const { openFormLink, openLoginForm, sealForm, keyTrust, trustKey } = createSealing({
  crypto: globalThis.crypto,
  parseUrl: (url) => new URL(url),
  store: {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
  },
});
