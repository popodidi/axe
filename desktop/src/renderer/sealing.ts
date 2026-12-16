/**
 * Native in-app sealing of a runtime login (onboarding Step 1). The login
 * answers a sealed form whose link carries the spec the node signed; Desktop
 * checks it with the shared `@axe/sealed-form` module (the same file the
 * `/form/` page and its GitHub Pages copy run): the signature against the key
 * it names, the expiry, the fields. The user's code or key is checked
 * (`fieldProblem`), sealed to the node's key in WebCrypto here, and only the
 * sealed reply leaves the renderer (`POST /api/forms/<id>/submit`).
 */
import { checkValues, fieldProblem, openSpec, seal, tokenFrom, type Field, type OpenedSpec } from "@axe/sealed-form";

export type LoginForm = OpenedSpec;

/** Verifies a login's form link; throws with a plain reason when it does not hold. */
export async function openLoginForm(link: string, form: string, now = Date.now()): Promise<LoginForm> {
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    throw new Error("the sign-in form link is malformed");
  }
  const token = tokenFrom(u.hash, u.search);
  if (!token) throw new Error("the sign-in form link carries no form");
  const opened = await openSpec(token, now);
  if (opened.spec.form !== form) throw new Error("the signed form is not the one the server started");
  return opened;
}

/** The first problem with a field's value as typed (none while empty). */
export const typedProblem = (f: Field, v: string) => (v === "" ? null : fieldProblem(f, v));

/** Checks every value and seals them; throws on the first problem or past the expiry. */
export async function sealLogin(f: LoginForm, values: Record<string, string>, now = Date.now()): Promise<string> {
  if (now > f.expires) throw new Error(`this sign-in form expired at ${f.spec.expires}`);
  const problem = checkValues(f.spec, values);
  if (problem) throw new Error(problem);
  return seal(f.spec, f.rawKey, values);
}
