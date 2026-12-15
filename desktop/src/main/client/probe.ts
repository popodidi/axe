/**
 * A one-shot connection test (first-run Connect, Settings' Test
 * connection): the same handshake the bridge runs, without a socket.
 * `GET /healthz` (offline vs alive), `GET /api/version` with
 * `x-axe-protocol` (426 or no overlap: client or server too old), then
 * `GET /api/chats` with the key (401: the key is wrong). A compatible
 * server that lacks some capabilities is `connected` with them listed as
 * `missing`: those features degrade, nothing blocks. The key is used for
 * the requests and appears in no result.
 */
import type { ServerVersion } from "../../shared/api-types";
import type { ProbeResult } from "../../shared/profiles";
import { CAP, DESKTOP_PROTOCOL, PROTOCOL_HEADER, compat } from "../../shared/protocol";
import type { BridgeConfig } from "./client-bridge";

/** Features the HUD uses, by capability. */
const WANTED = [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm];

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export async function probeServer(cfg: BridgeConfig, fetch: typeof globalThis.fetch, timeoutMs = 8000): Promise<ProbeResult> {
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
    return { ...out, detail: e instanceof Error && e.name === "TimeoutError" ? `${host} did not answer in time` : `Can't reach ${host}` };
  }
  try {
    const v = await get("/api/version");
    if (v.status === 401) return { ...out, status: "unauthorized", detail: "The server rejected this API key" };
    if (v.status === 426) return { ...out, status: "client_too_old", detail: `Server ${host} requires a newer Desktop: ${await errorOf(v)}` };
    if (!v.ok) return { ...out, detail: `${host} answered HTTP ${v.status} for its version` };
    const ver = (await v.json()) as ServerVersion;
    if (!ver || typeof ver.version !== "string") return { ...out, detail: "the server sent a malformed version" };
    out.serverVersion = ver.version;
    out.serverProtocol = ver.protocol ?? 0;
    out.capabilities = Array.isArray(ver.capabilities) ? ver.capabilities.filter((c) => typeof c === "string") : [];
    const c = compat(ver);
    if (!c.ok)
      return c.reason === "client_too_old"
        ? { ...out, status: "client_too_old", detail: `Server ${host} requires protocol ≥ ${c.need} (Desktop speaks ${DESKTOP_PROTOCOL})` }
        : { ...out, status: "server_too_old", detail: `Server ${host} runs older protocol ${c.have} (${ver.version}); Desktop needs ≥ ${DESKTOP_PROTOCOL}. Run axe upgrade on the server.` };
    const chats = await get("/api/chats");
    if (chats.status === 401) return { ...out, status: "unauthorized", detail: "The server rejected this API key" };
    if (chats.status === 426) return { ...out, status: "client_too_old", detail: await errorOf(chats) };
    if (!chats.ok) return { ...out, detail: `${host} answered HTTP ${chats.status}` };
  } catch {
    return { ...out, detail: `${host} stopped answering` };
  }
  return { ...out, status: "connected", missing: WANTED.filter((c) => !out.capabilities.includes(c)) };
}
