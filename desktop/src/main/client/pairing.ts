/**
 * One-step pairing (task 3715): trades an `axe-desktop://connect` link's
 * pairing code for this Mac's own API key (`POST
 * /api/tokens/pairing/redeem`, no credential: the code is one). The key
 * comes back to Main only; the renderer never sees it. A refusal says what
 * to do next: every pairing failure falls back to typing an API key.
 */
import { DESKTOP_PROTOCOL, PROTOCOL_HEADER } from "../../shared/protocol";
import { networkReason } from "./probe";
import { withLocalNetworkHint } from "../local-network";

export class PairingError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function redeemPairing(serverUrl: string, code: string, label: string, fetch: typeof globalThis.fetch, timeoutMs = 10_000): Promise<string> {
  const host = new URL(serverUrl).host;
  let res: Response;
  try {
    res = await fetch(`${serverUrl}/api/tokens/pairing/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", [PROTOCOL_HEADER]: String(DESKTOP_PROTOCOL) },
      body: JSON.stringify({ code, label }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new PairingError(502, withLocalNetworkHint(`Can't reach ${host} (${networkReason(e)})`));
  }
  if (res.status === 201) {
    const v = (await res.json().catch(() => null)) as { secret?: unknown } | null;
    if (typeof v?.secret === "string" && v.secret) return v.secret;
    throw new PairingError(502, `${host} answered without a key`);
  }
  if (res.status === 404) throw new PairingError(404, `${host} cannot pair Desktop by link yet (an older axe)`);
  if (res.status === 429) {
    const after = Number(res.headers.get("retry-after"));
    throw new PairingError(429, `Too many pairing attempts on ${host}${after > 0 ? `: try again in ${after} s` : ""}`);
  }
  if (res.status === 400) throw new PairingError(400, "This pairing link was already used or has expired");
  throw new PairingError(502, `${host} answered HTTP ${res.status}`);
}
