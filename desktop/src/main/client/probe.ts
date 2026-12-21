/**
 * A one-shot connection test (first-run Connect, Settings' Test
 * connection): the same handshake the bridge runs, without a socket.
 * `GET /healthz` (offline vs alive), `GET /api/version` with
 * `x-axe-protocol` (426, no overlap or outside `desktop_compat`: client or
 * server too old; Axe Edge and a stable server on another protocol:
 * `use_stable`, `desktop-compat.ts`), then
 * `GET /api/chats` with the key (401: the key is wrong). A compatible
 * server that lacks some capabilities is `connected` with them listed as
 * `missing`: those features degrade, nothing blocks. The key is used for
 * the requests and appears in no result. A request that fails names its
 * reason (`networkReason`: Chromium's `net::ERR_*`, Node's `ECONNREFUSED`,
 * ...), so "can't reach" says why.
 */
import type { ServerVersion } from "../../shared/api-types";
import type { ProbeResult } from "../../shared/profiles";
import { CAP, DESKTOP_PROTOCOL, PROTOCOL_HEADER } from "../../shared/protocol";
import { refusal, type AppGate } from "../../shared/desktop-compat";
import type { BridgeConfig } from "./client-bridge";
import { withLocalNetworkHint } from "../local-network";

/** Why a profile with no API key on this Mac cannot connect, and how to sign in. */
export const NO_KEY = "No API key is stored for this profile on this Mac. Sign in again: paste an API key in Settings, or open a pairing link from `axe token pair`.";

/** Features the HUD uses, by capability. */
const WANTED = [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm];

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * Why a request failed, from the error and its causes: a code (Node's
 * `ECONNREFUSED`, `ENOTFOUND`, `EHOSTUNREACH`) and the innermost message
 * (Chromium's `net::ERR_NAME_NOT_RESOLVED`, `net::ERR_ADDRESS_UNREACHABLE`),
 * without repeats. "fetch failed" alone says nothing: it is kept only when
 * there is nothing else.
 */
export function networkReason(e: unknown): string {
  const parts: string[] = [];
  const add = (s: unknown) => {
    if (typeof s === "string" && s && !parts.some((p) => p.includes(s))) parts.push(s);
  };
  let cur: unknown = e;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (typeof cur !== "object") {
      add(String(cur));
      break;
    }
    const x = cur as { code?: unknown; errno?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    add(x.code);
    if (x.message !== "fetch failed" || !x.cause) add(x.message);
    // Node's happy-eyeballs: one AggregateError over each address tried.
    if (Array.isArray(x.errors)) for (const inner of x.errors) add((inner as { code?: unknown }).code);
    cur = x.cause;
  }
  return parts.join(": ") || "unknown error";
}

export async function probeServer(cfg: BridgeConfig, fetch: typeof globalThis.fetch, timeoutMs = 8000, app: AppGate | null = null): Promise<ProbeResult> {
  const host = hostOf(cfg.serverUrl);
  const out: ProbeResult = { status: "offline", host, serverVersion: "", serverProtocol: 0, capabilities: [], missing: [] };
  const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(DESKTOP_PROTOCOL) };
  if (cfg.bearerToken) headers.authorization = `Bearer ${cfg.bearerToken}`;
  const get = (path: string) => fetch(cfg.serverUrl + path, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const errorOf = async (res: Response) => {
    try {
      const v = (await res.json()) as { error?: unknown };
      return typeof v.error === "string" ? v.error : `HTTP ${res.status}`;
    } catch {
      return `HTTP ${res.status}`;
    }
  };
  try {
    const h = await get("/healthz");
    if (!h.ok) return { ...out, detail: `${host} answered HTTP ${h.status}` };
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") return { ...out, detail: `${host} did not answer in time` };
    console.warn(`axe-desktop: GET ${cfg.serverUrl}/healthz failed:`, e);
    return { ...out, detail: withLocalNetworkHint(`Can't reach ${host} (${networkReason(e)})`) };
  }
  try {
    const v = await get("/api/version");
    if (v.status === 401) return { ...out, status: "unauthorized", detail: cfg.bearerToken ? "The server rejected this API key" : NO_KEY };
    if (v.status === 426) return { ...out, status: "client_too_old", detail: `Server ${host} requires a newer Desktop: ${await errorOf(v)}` };
    if (!v.ok) return { ...out, detail: `${host} answered HTTP ${v.status} for its version` };
    const ver = (await v.json()) as ServerVersion;
    if (!ver || typeof ver.version !== "string") return { ...out, detail: "the server sent a malformed version" };
    out.serverVersion = ver.version;
    out.serverProtocol = ver.protocol ?? 0;
    out.capabilities = Array.isArray(ver.capabilities) ? ver.capabilities.filter((c) => typeof c === "string") : [];
    const no = refusal(ver, host, app);
    if (no) return { ...out, status: no.status, detail: no.detail };
    const chats = await get("/api/chats");
    if (chats.status === 401) return { ...out, status: "unauthorized", detail: cfg.bearerToken ? "The server rejected this API key" : NO_KEY };
    if (chats.status === 426) return { ...out, status: "client_too_old", detail: await errorOf(chats) };
    if (!chats.ok) return { ...out, detail: `${host} answered HTTP ${chats.status}` };
  } catch (e) {
    console.warn(`axe-desktop: probing ${cfg.serverUrl} failed:`, e);
    return { ...out, detail: withLocalNetworkHint(`${host} stopped answering (${networkReason(e)})`) };
  }
  return { ...out, status: "connected", missing: WANTED.filter((c) => !out.capabilities.includes(c)) };
}
