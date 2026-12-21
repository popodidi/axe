/**
 * Main's half of the Control Plane's sealing bridge (`shared/pane-seal.ts`,
 * task 4269). A call is answered only for the main frame of a canvas browser
 * pane whose page is on the connected server's Control Plane origin. The
 * form link is verified and the values sealed with Desktop's own sealing
 * code (`shared/sealing.ts`, the shared `@axe/sealed-form` module), exactly
 * as the onboarding runtime sign-in does; only the sealed reply goes back to
 * the page, which sends it to the server itself.
 */
import { isControlPlaneUrl } from "../shared/browser";
import { PANE_SEAL, PANE_SEAL_ALLOWED, type PaneSealReply, type PaneSealRequest } from "../shared/pane-seal";
import { openFormLink, sealForm } from "../shared/sealing";

/** Where a call comes from. */
export type PaneSender = {
  /** The sending frame's URL; null when the frame is gone. */
  frameUrl: string | null;
  /** Whether it is the page's main frame (not an iframe). */
  mainFrame: boolean;
  /** Whether its web contents are a canvas browser pane's. */
  pane: boolean;
};

const FORM = /^[0-9a-f]{32}$/;
const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_LINK = 16 * 1024;
const MAX_VALUE = 8 * 1024;
const MAX_FIELDS = 8;
/** The kinds sealed here: text values only (a runtime login's `secret` and `base_url`). */
const KINDS = new Set(["secret", "text", "code"]);

/** Whether `from` may seal here: a pane's main frame on the server's Control Plane. */
export function sealAllowed(from: PaneSender, serverUrl: string | null | undefined): boolean {
  return from.pane && from.mainFrame && isControlPlaneUrl(from.frameUrl, serverUrl);
}

/** The request's shape; throws a plain reason. */
export function parseSealRequest(req: unknown): PaneSealRequest {
  if (!req || typeof req !== "object" || Array.isArray(req)) throw new Error("expected {link, form, values}");
  const { link, form, values } = req as Record<string, unknown>;
  if (typeof link !== "string" || link.length > MAX_LINK) throw new Error("invalid form link");
  if (typeof form !== "string" || !FORM.test(form)) throw new Error("invalid form id");
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("invalid values");
  const entries = Object.entries(values as Record<string, unknown>);
  if (entries.length > MAX_FIELDS) throw new Error("too many values");
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!NAME.test(k) || typeof v !== "string" || v.length > MAX_VALUE) throw new Error("invalid value");
    out[k] = v;
  }
  return { link, form, values: out };
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Verifies the form link and seals the values to its key; never throws. */
export async function paneSeal(req: unknown, from: PaneSender, serverUrl: string | null | undefined, now = Date.now()): Promise<PaneSealReply> {
  if (!sealAllowed(from, serverUrl)) return { ok: false, error: "only the connected server's Control Plane may seal here" };
  try {
    const { link, form, values } = parseSealRequest(req);
    const opened = await openFormLink(link, form, now, "sign-in form");
    if (!opened.spec.fields.every((f) => KINDS.has(f.type))) throw new Error("this form has a field Desktop does not seal here");
    const sealed = await sealForm(opened, values, now);
    return { ok: true, sealed, fingerprint: opened.fingerprint };
  } catch (e) {
    return { ok: false, error: reason(e) };
  }
}

type SealEvent = { sender?: unknown; senderFrame?: { url: string; parent?: unknown } | null };
type IpcMainLike = { handle(channel: string, fn: (e: SealEvent, ...args: unknown[]) => unknown): void };

/** Registers the bridge's two channels on `ipc`. */
export function registerPaneSeal(
  ipc: IpcMainLike,
  deps: { isPane: (sender: unknown) => boolean; getServerUrl: () => string | null | undefined },
): void {
  const from = (e: SealEvent): PaneSender => ({
    frameUrl: e.senderFrame?.url ?? null,
    mainFrame: !!e.senderFrame && !e.senderFrame.parent,
    pane: deps.isPane(e.sender),
  });
  ipc.handle(PANE_SEAL_ALLOWED, (e) => sealAllowed(from(e), deps.getServerUrl()));
  ipc.handle(PANE_SEAL, (e, req) => paneSeal(req, from(e), deps.getServerUrl()));
}
