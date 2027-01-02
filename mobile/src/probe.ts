/**
 * The first contact with a server, before anything is saved: HTTPS first,
 * then plain HTTP if the person allowed it for this address. The key goes out
 * only once the address answered in the way it will be saved with.
 */
import { compat, CLIENT_PROTOCOL, mobileCompatRefusal, pairingRequest, PROTOCOL_HEADER } from "@axe-os/client-core";
import type { ServerVersion } from "@axe-os/api-types";
import { version as appVersion } from "../package.json";
import { validKey, type Address } from "./address";

export type Reply = { ok: boolean; status: number; text(): Promise<string> };
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<Reply>;

export type Probe =
  | { ok: true; url: string; key: string }
  | {
      ok: false;
      /** `insecure`: HTTPS does not answer, and plain HTTP may be allowed. `key`: the server refused the key. */
      reason: "unreachable" | "insecure" | "key" | "version" | "refused" | "pair";
      message: string;
    };

export const HTTPS_MS = 4_000;
export const ANSWER_MS = 15_000;
/** iOS asks for the local network on the first request, which fails meanwhile. */
const RETRY_MS = 1_500;

const no = (reason: Extract<Probe, { ok: false }>["reason"], message: string): Probe => ({ ok: false, reason, message });

export async function probe(
  address: Address,
  credential: string | (() => string | undefined),
  allowHttp: boolean,
  fetch: Fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<Probe> {
  const { host, local } = address;
  const get = async (url: string, headers: Record<string, string>, ms: number) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try {
      return await fetch(url, { method: "GET", headers: { [PROTOCOL_HEADER]: String(CLIENT_PROTOCOL), ...headers }, signal: ac.signal });
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  const http = local && allowHttp;
  let url = `https://${host}`;
  let health = await get(`${url}/healthz`, {}, http ? HTTPS_MS : ANSWER_MS);
  if (!health && http) {
    url = `http://${host}`;
    health = await get(`${url}/healthz`, {}, ANSWER_MS);
    if (!health) {
      await sleep(RETRY_MS);
      health = await get(`${url}/healthz`, {}, ANSWER_MS);
    }
  }
  if (!health) {
    if (local && !allowHttp) return no("insecure", `${host} did not answer over an encrypted connection.`);
    return no("unreachable", address.typedHttp && !local ? `Can't reach ${host} over https, which this address needs.` : `Can't reach ${host}. Check the address and your network.`);
  }
  if (!health.ok) return no("refused", `${host} answered, but not as an Axe server (HTTP ${health.status}).`);

  // Only health checks may be retried or change scheme. Even a lost
  // answer to the POST can mean the code was spent.
  let key: string;
  if (typeof credential === "string") key = credential;
  else {
    const code = credential();
    if (!code) return no("pair", "This link has already been used.");
    const { url: endpoint, ...init } = pairingRequest(url, code, "Axe on phone");
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ANSWER_MS);
    try {
      const res = await fetch(endpoint, { ...init, signal: ac.signal });
      if (res.status === 400) return no("pair", "This pairing link has expired or was already used. Get a new link.");
      if (res.status === 404) return no("pair", "This server does not support pairing links. Use an API key instead.");
      if (res.status === 429) return no("pair", "Too many pairing attempts. Wait a minute and try again.");
      if (res.status !== 201) return no("pair", `${host} could not pair this phone (HTTP ${res.status}).`);
      const secret = JSON.parse(await res.text())?.secret;
      if (typeof secret !== "string" || !validKey(secret)) return no("pair", `${host} did not send a valid API key.`);
      key = secret;
    } catch {
      return no("pair", `Could not get a key from ${host}. Get a new link and try again.`);
    } finally {
      clearTimeout(timer);
    }
  }

  const auth = { authorization: `Bearer ${key}` };
  const version = await get(`${url}/api/version`, auth, ANSWER_MS);
  if (!version) return no("unreachable", `${host} stopped answering. Try again.`);
  if (version.status === 401) return no("key", "The server rejected this API key.");
  if (version.status === 426) return no("version", `${host} needs a newer Axe. Update the app.`);
  let ver: ServerVersion | null = null;
  try {
    ver = JSON.parse(await version.text()) as ServerVersion;
  } catch {
    // Not a version: handled below.
  }
  if (!version.ok || !ver || typeof ver !== "object" || typeof ver.version !== "string") return no("refused", `${host} is not an Axe server.`);
  const fits = compat(ver);
  if (!fits.ok)
    return no("version", fits.reason === "client_too_old" ? `${host} needs a newer Axe. Update the app.` : `${host} runs Axe ${ver.version}, which is too old for this app. Update the server.`);
  const rangeNo = mobileCompatRefusal(ver, host, appVersion);
  if (rangeNo) return no("version", rangeNo.detail);

  const chats = await get(`${url}/api/chats?limit=1`, auth, ANSWER_MS);
  if (!chats) return no("unreachable", `${host} stopped answering. Try again.`);
  if (chats.status === 401) return no("key", "The server rejected this API key.");
  if (chats.status === 403) return no("key", "This API key may not read chats.");
  if (!chats.ok) return no("refused", `${host} answered with an error (HTTP ${chats.status}).`);
  return { ok: true, url, key };
}
