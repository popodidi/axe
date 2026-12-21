/**
 * The one-shot connection test against a fake server: each outcome the
 * first-run Connect and Settings' Test Connection must tell apart, the
 * protocol header on every request, and no key in any result.
 */
import { describe, expect, it } from "vitest";
import { CAP, NODE_PROTOCOL } from "../../shared/protocol";
import { NO_KEY, networkReason, probeServer } from "./probe";

const KEY = "axe_live_SECRET_probe";

function server(opts: { down?: unknown; version?: Response; chats?: number; slow?: boolean }) {
  const seen: { path: string; headers: Record<string, string> }[] = [];
  const fetch = (async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    seen.push({ path, headers: init.headers as Record<string, string> });
    if (opts.slow) await new Promise((_, rej) => init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" }))));
    if (opts.down) throw opts.down === true ? new TypeError("fetch failed") : opts.down;
    const auth = (init.headers as Record<string, string>).authorization === `Bearer ${KEY}`;
    if (path === "/healthz") return new Response("ok");
    if (!auth) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (path === "/api/version") return opts.version?.clone() ?? Response.json({ version: "0.12.0", protocol: 2, min_protocol: 0, capabilities: [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm] });
    if (path === "/api/chats") return Response.json({ chats: [] }, { status: opts.chats ?? 200 });
    return new Response("", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, seen };
}

const probe = (s: ReturnType<typeof server>, key: string | undefined = KEY, timeout?: number) =>
  probeServer({ serverUrl: "https://axe.example.com", bearerToken: key }, s.fetch, timeout);

describe("probeServer", () => {
  it("tells every outcome apart", async () => {
    const ok = server({});
    expect(await probe(ok)).toMatchObject({ status: "connected", host: "axe.example.com", serverVersion: "0.12.0", serverProtocol: 2, missing: [] });
    for (const q of ok.seen) expect(q.headers["x-axe-protocol"]).toBe("2");
    expect(ok.seen.map((q) => q.path)).toEqual(["/healthz", "/api/version", "/api/chats"]);

    expect(await probe(server({}), "wrong")).toMatchObject({ status: "unauthorized" });
    // No key at all (an imported profile): sign in again.
    expect(await probe(server({}), "")).toMatchObject({ status: "unauthorized", detail: NO_KEY });
    expect(await probe(server({ down: true }))).toMatchObject({ status: "offline", detail: "Can't reach axe.example.com (fetch failed)" });
    expect(await probe(server({ slow: true }), KEY, 5)).toMatchObject({ status: "offline", detail: "axe.example.com did not answer in time" });
    expect(await probe(server({ version: Response.json({ code: "upgrade_required", error: "upgrade required" }, { status: 426 }) }))).toMatchObject({ status: "client_too_old" });
    expect(await probe(server({ version: Response.json({ version: "0.13.0", protocol: 4, min_protocol: 3 }) }))).toMatchObject({ status: "client_too_old", detail: expect.stringContaining("requires protocol 3 or newer") });
    expect(await probe(server({ version: Response.json({ version: "0.10.0", protocol: 1, min_protocol: 0 }) }))).toMatchObject({ status: "server_too_old", detail: expect.stringContaining("Update the server or switch profiles") });
    expect(await probe(server({ chats: 426 }))).toMatchObject({ status: "client_too_old" });
  });

  it("checks Axe against the server's desktop_compat and Axe Edge against a stable server's protocol", async () => {
    const stable = (v: string, protocol = 3) =>
      server({ version: Response.json({ version: v, protocol, min_protocol: 0, build: { version: v, commit: null, artifact: `v${v}` }, desktop_compat: { min: "0.15.0", max: "0.17.0", recommended: "0.16.2" } }) });
    const as = (kind: "stable" | "edge", version: string | null, s: ReturnType<typeof server>) => probeServer({ serverUrl: "https://axe.example.com", bearerToken: KEY }, s.fetch, 8000, { kind, version });
    // Axe: inside [min, max) connects; below and at or past it does not.
    expect(await as("stable", "0.16.0", stable("0.16.2"))).toMatchObject({ status: "connected" });
    expect(await as("stable", "0.15.0", stable("0.16.2"))).toMatchObject({ status: "connected" });
    expect(await as("stable", "0.14.9", stable("0.16.2"))).toMatchObject({ status: "client_too_old", detail: "axe.example.com requires Axe 0.15.0 or newer (you have 0.14.9)." });
    expect(await as("stable", "0.17.0", stable("0.16.2"))).toMatchObject({
      status: "server_too_old",
      detail: "Axe 0.17.0 is newer than axe.example.com supports (up to 0.17.0). Update the server or switch profiles.",
    });
    // A development run (no version) and an edge server (no range) are not bounded.
    expect(await as("stable", null, stable("0.16.2"))).toMatchObject({ status: "connected" });
    expect(await as("stable", "0.30.0", server({ version: Response.json({ version: "0.17.0", protocol: 3, min_protocol: 0, build: { version: "0.17.0", commit: null, artifact: "sha-abc" } }) }))).toMatchObject({ status: "connected" });
    // Axe Edge: a stable server on its own protocol connects, on another it is Axe's.
    expect(await as("edge", "0.17.0-edge.4.abc1234", stable("0.16.2", NODE_PROTOCOL))).toMatchObject({ status: "connected" });
    expect(await as("edge", "0.17.0-edge.4.abc1234", stable("0.16.2", NODE_PROTOCOL - 1))).toMatchObject({
      status: "use_stable",
      detail: `axe.example.com runs stable 0.16.2 (protocol ${NODE_PROTOCOL - 1}); Axe Edge speaks protocol ${NODE_PROTOCOL}. Open this server in Axe, or upgrade axe.example.com to edge.`,
    });
    // ... and an edge server on any protocol it overlaps.
    expect(await as("edge", "0.17.0-edge.4.abc1234", server({ version: Response.json({ version: "0.17.0", protocol: 2, min_protocol: 0, build: { version: "0.17.0", commit: null, artifact: "sha-abc" } }) }))).toMatchObject({ status: "connected" });
  });

  it("names why a request failed instead of a bare can't reach", async () => {
    // Electron's net.fetch (Chromium): the net error is the message.
    const chromium = new Error("net::ERR_ADDRESS_UNREACHABLE");
    expect(await probe(server({ down: chromium }))).toMatchObject({ status: "offline", detail: "Can't reach axe.example.com (net::ERR_ADDRESS_UNREACHABLE). macOS refused a local network connection: allow Axe in System Settings → Privacy & Security → Local Network" });
    // Node's fetch (undici): "fetch failed" with the socket error as its cause.
    const node = new TypeError("fetch failed", { cause: Object.assign(new Error("connect EHOSTUNREACH 192.168.1.20:80"), { code: "EHOSTUNREACH" }) });
    expect(await probe(server({ down: node }))).toMatchObject({ detail: "Can't reach axe.example.com (EHOSTUNREACH: connect EHOSTUNREACH 192.168.1.20:80). macOS refused a local network connection: allow Axe in System Settings → Privacy & Security → Local Network" });
    const dns = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND axe.lan"), { code: "ENOTFOUND" }) });
    expect(networkReason(dns)).toBe("ENOTFOUND: getaddrinfo ENOTFOUND axe.lan");
    const both = new TypeError("fetch failed", { cause: Object.assign(new AggregateError([Object.assign(new Error("a"), { code: "ECONNREFUSED" }), Object.assign(new Error("b"), { code: "ENETUNREACH" })], ""), { code: "ECONNREFUSED" }) });
    expect(networkReason(both)).toBe("ECONNREFUSED: ENETUNREACH");
    expect(networkReason("boom")).toBe("boom");
    expect(networkReason(undefined)).toBe("unknown error");
    // A failure after /healthz answered says why too.
    let n = 0;
    const flaky = (async () => {
      if (n++ === 0) return new Response("ok");
      throw new Error("net::ERR_CONNECTION_RESET");
    }) as unknown as typeof globalThis.fetch;
    expect(await probeServer({ serverUrl: "http://axe.example.com", bearerToken: KEY }, flaky)).toMatchObject({ detail: "axe.example.com stopped answering (net::ERR_CONNECTION_RESET)" });
  });

  it("connects a compatible server with fewer capabilities, listing what degrades", async () => {
    const partial = server({ version: Response.json({ version: "0.12.0", protocol: 2, min_protocol: 0, capabilities: [CAP.chatWs] }) });
    const r = await probe(partial);
    expect(r.status).toBe("connected");
    expect(r.missing).toEqual([CAP.threads, CAP.press, CAP.voiceWebm]);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});
