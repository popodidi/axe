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
import type { FormState } from "@axe-os/api-types";
import { b64Encode, peekSpec, checkValues, fieldProblem, openSpec, seal, tokenFrom, type Field, type FieldValue, type OpenedSpec, type SealCrypto } from "@axe/sealed-form";

export type { Field, SealCrypto } from "@axe/sealed-form";
export type OpenedForm = OpenedSpec;
/** A picked file: a browser's `File`, or a phone's with the same three. */
export type SealFile = { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> };
/** A field's value as typed: text, or a picked file. */
export type FormValue = string | SealFile;

/** What sealing takes from the client's platform. */
export type SealingPlatform = {
  crypto: SealCrypto;
  /** Require durable trust on platforms with a secure key store. */
  strictStore?: boolean;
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
export function createSealing({ crypto, parseUrl, store, strictStore }: SealingPlatform) {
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
   * page keeps it): `new` (remembered unless remember is false), `same`, or the old fingerprint when
   * the key changed. [`trustKey`] accepts a changed key.
   */
  function keyTrust(dispatcher: string, fp: string, remember = true): "new" | "same" | string {
    const k = `sealed-form:key:${dispatcher}`;
    try {
      const old = store.getItem(k);
      if (!old) {
        if (remember) store.setItem(k, fp);
        return "new";
      }
      return old === fp ? "same" : old;
    } catch (error) {
      if (strictStore) throw error;
      return "new";
    }
  }

  function trustKey(dispatcher: string, fp: string) {
    try {
      store.setItem(`sealed-form:key:${dispatcher}`, fp);
    } catch (error) {
      if (strictStore) throw error;
      /* private mode: nothing to remember */
    }
  }

  return { openFormLink, openLoginForm, sealForm, keyTrust, trustKey };
}

export type CardState = "checking" | "open" | "submitting" | "delivered" | "expired" | "invalid";

/** Who the values go to, from the signed spec's target. */
export function targetOf(spec: OpenedForm["spec"]): string {
  const t = spec.target as { kind?: string; task?: number; bot?: string; host?: string } | undefined;
  if (t?.kind === "task") return `task ${t.task}`;
  if (t?.kind === "bot") return `bot ${t.bot}`;
  if (t?.kind === "git") return `git ${t.host}`;
  return t?.kind ?? "";
}

export function closesIn(ms: number) {
  const m = Math.ceil(ms / 60_000);
  return m >= 60 ? `closes in ${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `closes in ${m}m`;
}

/** The unverified spec a form link carries (its id and expiry), or a throw. */
export function specOf(link: string, parse: SealingPlatform["parseUrl"]): { form: string; expires: string } {
  const { hash, search } = parse(link);
  const token = tokenFrom(hash, search);
  const spec = token ? peekSpec(token, -Infinity).spec : null;
  if (!spec || typeof spec.form !== "string" || typeof spec.expires !== "string") throw new Error("the form link carries no form");
  return spec;
}

/** The card's state from the verified spec, the server's word and the clock. */
export function cardState(o: { opened: OpenedForm | null; bad: string | null; card: string; server: FormState | undefined; done: boolean; sending: boolean; now: number }): CardState {
  if (o.bad) return "invalid";
  if (!o.opened) return "checking";
  // The server forgot it (404): finished over an hour ago.
  const server = o.server === null ? (o.card === "delivered" ? "delivered" : "expired") : (o.server?.state ?? o.card);
  if (o.done || server === "delivered" || o.card === "delivered") return "delivered";
  if (server === "expired" || o.card === "expired" || o.now > o.opened.expires) return "expired";
  if (o.sending || server === "submitted") return "submitting";
  return "open";
}
