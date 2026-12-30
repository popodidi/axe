/**
 * In-app sealing of a sealed form: a runtime login, or a form card in chat
 * (`axe form ask --channel chat`). The form's link carries the spec the node
 * signed; it is checked with the shared `@axe/sealed-form` module (the same
 * file the `/form/` page and its GitHub Pages copy run): the signature
 * against the key it names, the expiry, the fields. The values are checked
 * (`fieldProblem`), a file is read here, and everything is sealed to the
 * node's key: only the sealed reply is sent (`POST /api/forms/<id>/submit`),
 * never a value. The client passes in its crypto, URL parser and storage.
 */
import { b64Encode, checkValues, fieldProblem, openSpec, seal, tokenFrom, type Field, type FieldValue, type OpenedSpec, type SealCrypto } from "@axe/sealed-form";

export type { Field, SealCrypto } from "@axe/sealed-form";
export type OpenedForm = OpenedSpec;
/** A picked file: a browser's `File`, or a phone's with the same three. */
export type SealFile = { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> };
/** A field's value as typed: text, or a picked file. */
export type FormValue = string | SealFile;

/** What sealing takes from the client's platform. */
export type SealingPlatform = {
  crypto: SealCrypto;
  /** A URL's `hash` and `search`; throws on a malformed one. */
  parseUrl: (url: string) => { hash: string; search: string };
  /** Where the node keys last seen are remembered. */
  store: { getItem(key: string): string | null; setItem(key: string, value: string): void };
};

/** A value as `fieldProblem` takes it: a file as `{size}`. */
const rawValue = (f: Field, v: FormValue | undefined): FieldValue =>
  f.type === "file" ? (v !== undefined && typeof v !== "string" ? { size: v.size } : null) : typeof v === "string" ? v : "";

/** The first problem with a field's value as typed (none while empty). */
export function typedProblem(f: Field, v: FormValue | undefined): string | null {
  const raw = rawValue(f, v);
  return raw === "" || raw === null ? null : fieldProblem(f, raw);
}

/** Whether every required field has a value and none has a problem. */
export const complete = (fields: Field[], values: Record<string, FormValue>) =>
  fields.every((f) => {
    const raw = rawValue(f, values[f.name]);
    return (!f.required || (raw !== "" && raw !== null)) && !typedProblem(f, values[f.name]);
  });

/** Opening, sealing and key trust on one platform. */
export function createSealing({ crypto, parseUrl, store }: SealingPlatform) {
  // Without one, the shared module would quietly take the global's.
  if (!crypto) throw new Error("sealing needs the platform's crypto");

  /** Verifies a form link; throws with a plain reason when it does not hold. */
  async function openFormLink(link: string, form: string, now = Date.now(), what = "form"): Promise<OpenedForm> {
    let u: { hash: string; search: string };
    try {
      u = parseUrl(link);
    } catch {
      throw new Error(`the ${what} link is malformed`);
    }
    const token = tokenFrom(u.hash, u.search);
    if (!token) throw new Error(`the ${what} link carries no form`);
    const opened = await openSpec(token, now, crypto);
    if (opened.spec.form !== form) throw new Error(`the signed form is not the one the server ${what === "form" ? "posted" : "started"}`);
    return opened;
  }

  /** Verifies a login's form link (as [`openFormLink`], worded for sign-in). */
  const openLoginForm = (link: string, form: string, now = Date.now()): Promise<OpenedForm> => openFormLink(link, form, now, "sign-in form");

  /**
   * Checks every value and seals them; throws on the first problem or past the
   * expiry. A file is sent as `{name, data}` (base64), as the page sends it;
   * empty optional fields are left out.
   */
  async function sealForm(f: OpenedForm, values: Record<string, FormValue>, now = Date.now()): Promise<string> {
    if (now > f.expires) throw new Error(`this form expired at ${f.spec.expires}`);
    const raw = Object.fromEntries(f.spec.fields.map((x) => [x.name, rawValue(x, values[x.name])]));
    const problem = checkValues(f.spec, raw);
    if (problem) throw new Error(problem);
    const out: Record<string, unknown> = {};
    for (const x of f.spec.fields) {
      const v = values[x.name];
      if (x.type === "file") {
        if (v !== undefined && typeof v !== "string") out[x.name] = { name: v.name, data: b64Encode(new Uint8Array(await v.arrayBuffer())) };
      } else if (typeof v === "string" && v !== "") out[x.name] = v;
    }
    return seal(f.spec, f.rawKey, out, crypto);
  }

  /**
   * The node key last seen for a dispatcher (trust on first use, as the form
   * page keeps it): `new` (remembered now), `same`, or the old fingerprint when
   * the key changed. [`trustKey`] accepts a changed key.
   */
  function keyTrust(dispatcher: string, fp: string): "new" | "same" | string {
    const k = `sealed-form:key:${dispatcher}`;
    try {
      const old = store.getItem(k);
      if (!old) {
        store.setItem(k, fp);
        return "new";
      }
      return old === fp ? "same" : old;
    } catch {
      return "new";
    }
  }

  function trustKey(dispatcher: string, fp: string) {
    try {
      store.setItem(`sealed-form:key:${dispatcher}`, fp);
    } catch {
      /* private mode: nothing to remember */
    }
  }

  return { openFormLink, openLoginForm, sealForm, keyTrust, trustKey };
}
