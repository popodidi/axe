/**
 * The Control Plane's sealing bridge (task 4269): a Control Plane page in a
 * canvas browser pane seals a runtime login's reply through Desktop, which
 * works where the page has no WebCrypto (a plain-http server). The pane's
 * preload (`preload/browser-pane.ts`) offers `window.axeDesktop.seal` only
 * when Main says the page is the connected server's Control Plane; Main
 * checks again on every call (`main/pane-seal.ts`).
 */

/** Whether this pane's page may seal here: answers a boolean. */
export const PANE_SEAL_ALLOWED = "axe:pane-seal-allowed";
/** Seals a form's values: takes a [`PaneSealRequest`], answers a [`PaneSealReply`]. */
export const PANE_SEAL = "axe:pane-seal";

/** The form's link (as the server gave it), its id and the values by field name. */
export type PaneSealRequest = { link: string; form: string; values: Record<string, string> };
/** The sealed reply and the fingerprint of the key it is sealed to, or why not. */
export type PaneSealReply = { ok: true; sealed: string; fingerprint: string } | { ok: false; error: string };
