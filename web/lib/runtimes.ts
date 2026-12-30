// The portal's own part of runtimes: a web login and its sealed reply, and
// addressing a node. What a runtime's state and actions are is shared by
// every client (`@axe-os/client-core/runtimes`).

/** A login started from the portal (`"via": "web"`). */
export type WebLogin = {
  runtime: string;
  text: string;
  /** The sealed form to open (`link`) and send the reply back to (`form`). */
  form?: { form: string; link: string; purpose: string; fingerprint?: string; expires?: string } | null;
  /** A device login: the sign-in link and one-time code the CLI printed. */
  device?: { url?: string | null; code?: string | null; output: string } | null;
};

/** A sealed reply as the form page makes it: `sealed.v1.<form>.<ciphertext>`. */
export function sealedFor(text: string, form: string): string | null {
  const t = text.trim();
  return t.startsWith(`sealed.v1.${form}.`) && !/\s/.test(t) ? t : null;
}

/** An enrolled node as `GET /api/nodes` lists it (the fields the portal reads). */
export type NodeRow = { name: string; state: string; connected?: boolean; host?: string | null };

/**
 * `path` addressed to node `node` (`?node=`, task 3574): runtimes are a
 * node's own, so with several nodes a read or change names the node. No
 * node: the server's default (the only one).
 */
export function onNode(path: string, node?: string | null): string {
  if (!node) return path;
  return `${path}${path.includes("?") ? "&" : "?"}node=${encodeURIComponent(node)}`;
}
