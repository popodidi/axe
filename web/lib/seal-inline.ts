// Sealing a runtime login's reply in the sign-in dialog itself (task 4269),
// so the owner types the code or key here instead of in the separate form
// page. Three paths, the first that works:
//
// 1. `desktop`: the Control Plane runs in an Axe Desktop browser pane, whose
//    preload offers `window.axeDesktop.seal` (`desktop/src/preload/browser-pane.ts`):
//    Desktop verifies the form link and seals in its Main process with its own
//    sealing code (`desktop/src/shared/sealing.ts`). Works on plain http.
// 2. `page`: a secure context (https, localhost) seals here with WebCrypto,
//    through the same `@axe/sealed-form` module the form page runs.
// 3. `form`: plain http without Desktop has no WebCrypto: the form link and
//    paste-the-sealed-reply flow as before.
//
// Either way only `sealed.v1.<form>.…` leaves the page, never a value.
import { checkValues, openSpec, peekSpec, seal, tokenFrom, type Field } from "@axe/sealed-form";

export type SealPath = "desktop" | "page" | "form";

export type DesktopSealRequest = { link: string; form: string; values: Record<string, string> };
export type DesktopSealReply = { ok: true; sealed: string; fingerprint: string } | { ok: false; error: string };

/** What the page reads of its host (`window`). */
export type SealHost = {
  axeDesktop?: { seal?: (req: DesktopSealRequest) => Promise<DesktopSealReply> };
  isSecureContext?: boolean;
  crypto?: { subtle?: unknown };
};

const host = (): SealHost | undefined => (typeof window === "undefined" ? undefined : (window as unknown as SealHost));

/** The way this page seals, in the order of preference above. */
export function sealPath(h: SealHost | undefined = host()): SealPath {
  if (!h) return "form";
  if (typeof h.axeDesktop?.seal === "function") return "desktop";
  if (h.isSecureContext && h.crypto?.subtle) return "page";
  return "form";
}

/** The kinds the dialog lays out inline; a form with any other kind goes to the form page. */
const INLINE: Field["type"][] = ["secret", "text", "code"];

const tokenOf = (link: string): string | null => {
  try {
    const u = new URL(link);
    return tokenFrom(u.hash, u.search);
  } catch {
    return null;
  }
};

/**
 * The fields of the form behind `link`, read for layout only (no signature
 * check: a plain-http page cannot verify; sealing verifies first). Null when
 * the link is not that form's, or it has a field the dialog does not lay out.
 */
export function inlineFields(link: string, form: string, now = Date.now()): Field[] | null {
  const token = tokenOf(link);
  if (!token) return null;
  try {
    const { spec } = peekSpec(token, now);
    if (spec.form !== form || !spec.fields.every((f) => INLINE.includes(f.type))) return null;
    return spec.fields;
  } catch {
    return null;
  }
}

/** The values with the empty ones left out, as the page leaves empty optional fields out. */
const cleaned = (values: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ""));

/**
 * Seals `values` to the form's key, by Desktop or in the page; returns the
 * sealed reply. Throws a plain reason on a bad link, a value the form refuses,
 * or a key other than `expected` (the fingerprint the server showed).
 */
export async function sealInline(
  path: Exclude<SealPath, "form">,
  link: string,
  form: string,
  values: Record<string, string>,
  expected?: string | null,
  h: SealHost | undefined = host(),
): Promise<string> {
  const vals = cleaned(values);
  let sealed: string;
  let fp: string;
  if (path === "desktop") {
    const fn = h?.axeDesktop?.seal;
    if (!fn) throw new Error("Axe Desktop is not available here");
    const r = await fn({ link, form, values: vals });
    if (!r.ok) throw new Error(r.error);
    ({ sealed, fingerprint: fp } = r);
  } else {
    const token = tokenOf(link);
    if (!token) throw new Error("the sign-in form link carries no form");
    const opened = await openSpec(token);
    if (opened.spec.form !== form) throw new Error("the signed form is not the one the server started");
    const problem = checkValues(opened.spec, vals);
    if (problem) throw new Error(problem);
    sealed = await seal(opened.spec, opened.rawKey, vals);
    fp = opened.fingerprint;
  }
  if (expected && fp !== expected) throw new Error(`the form's key (${fp}) is not the node's (${expected})`);
  if (!sealed.startsWith(`sealed.v1.${form}.`)) throw new Error("the sealed reply is not for this form");
  return sealed;
}
