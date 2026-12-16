/**
 * The fetch Main uses for axe servers: Electron's `net.fetch` (Chromium's
 * network stack: system proxy and certificate trust) first, and on a
 * connect-stage failure the same request from Main itself (Node's fetch).
 *
 * Why: on macOS, `net.fetch` runs in Chromium's network service, a helper
 * process (`Axe Desktop Helper`, its own bundle id) that macOS Local Network
 * privacy judges apart from the app the user allowed. A server on the LAN
 * (`http://<host>.lan`, `192.168.x.x`) then fails with
 * `net::ERR_ADDRESS_UNREACHABLE` while curl reaches it. Main, the process
 * the user allows and the one that already holds the chat socket (`ws`),
 * reaches it. Once Main answered for an origin, it serves that origin.
 *
 * Only failures where nothing was sent fall back (no connection, refused,
 * unresolved), so a request never runs twice; a timeout, an abort, an
 * HTTP answer or a streamed body never retry.
 */
type Fetch = typeof globalThis.fetch;

/** Chromium net errors raised before a request leaves the machine. */
const CONNECT_FAILURES = /net::ERR_(ADDRESS_UNREACHABLE|NETWORK_ACCESS_DENIED|ACCESS_DENIED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|CONNECTION_REFUSED|CONNECTION_FAILED|CONNECTION_TIMED_OUT|ADDRESS_INVALID|INTERNET_DISCONNECTED|NETWORK_CHANGED)\b/;

export const isConnectFailure = (e: unknown) => e instanceof Error && e.name !== "AbortError" && e.name !== "TimeoutError" && CONNECT_FAILURES.test(e.message);

const originOf = (input: string) => {
  try {
    return new URL(input).origin;
  } catch {
    return null;
  }
};

export function lanFetch(primary: Fetch, main: Fetch, log: (msg: string) => void = () => {}): Fetch {
  const viaMain = new Set<string>();
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const origin = originOf(url);
    if (origin && viaMain.has(origin)) return main(url, init);
    try {
      return await primary(url, init);
    } catch (e) {
      const replayable = init?.body == null || typeof init.body === "string" || init.body instanceof Uint8Array || init.body instanceof ArrayBuffer || init.body instanceof Blob;
      if (!origin || !isConnectFailure(e) || !replayable || init?.signal?.aborted) throw e;
      try {
        const res = await main(url, init);
        viaMain.add(origin);
        log(`${origin}: ${(e as Error).message} from the network service; Main reaches it and serves it from now on`);
        return res;
      } catch (e2) {
        // Cancelled or timed out meanwhile: callers tell those apart by name.
        if (e2 instanceof Error && (e2.name === "AbortError" || e2.name === "TimeoutError")) throw e2;
        // Both failed: say why for each (probe.ts networkReason reads causes).
        throw new Error((e as Error).message, { cause: e2 });
      }
    }
  };
}
