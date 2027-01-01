/** The link printed by `axe token pair`. Each app checks the server exactly
 * as it does a typed address, before a URL parser can rewrite the host. */
import { CLIENT_PROTOCOL, PROTOCOL_HEADER } from "./protocol";

export const PAIRING_SCHEMES = ["axe-desktop", "axe-desktop-edge"];

export function pairingFields(link: string) {
  if (link.length > 4096) return null;
  const [, scheme, query] = /^([a-z-]+):\/\/connect\/?\?([^#\s]+)$/i.exec(link) ?? [];
  if (!scheme || !query || !PAIRING_SCHEMES.includes(scheme.toLowerCase())) return null;
  const fields = new Map<string, string>();
  try {
    for (const field of query.split("&")) {
      const [name = "", ...value] = field.replace(/\+/g, " ").split("=");
      const key = decodeURIComponent(name);
      if (fields.has(key)) return null;
      fields.set(key, decodeURIComponent(value.join("=")).trim());
    }
  } catch {
    return null;
  }
  const server = fields.get("server");
  const pair = fields.get("pair");
  // Older Desktop links carry a node join code instead, or both.
  const code = fields.get("code");
  if (!server || server.length > 2048 || (!pair && !code)) return null;
  if (pair !== undefined && !/^axe_p_[A-Za-z0-9_-]{43}$/.test(pair)) return null;
  return { server, pair, code };
}

/** No API key on this request. The code itself is the credential. */
export function pairingRequest(server: string, code: string, label: string) {
  return {
    url: `${server}/api/tokens/pairing/redeem`,
    method: "POST",
    headers: { "content-type": "application/json", [PROTOCOL_HEADER]: String(CLIENT_PROTOCOL) },
    body: JSON.stringify({ code, label }),
  };
}
