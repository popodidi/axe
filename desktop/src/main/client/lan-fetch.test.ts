/**
 * lanFetch: a LAN server the network service cannot reach (macOS Local
 * Network privacy on the helper: net::ERR_ADDRESS_UNREACHABLE) is reached
 * from Main, and the probe then connects; nothing that may have been sent
 * runs twice.
 */
import { describe, expect, it } from "vitest";
import { isConnectFailure, lanFetch } from "./lan-fetch";
import { probeServer } from "./probe";
import { CAP } from "../../shared/protocol";

type Call = { who: "net" | "main"; url: string };

function rig(netFails: (url: string) => Error | null) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const server = (path: string) =>
    path === "/api/version"
      ? Response.json({ version: "0.12.0", protocol: 2, min_protocol: 0, capabilities: [CAP.chatWs, CAP.threads, CAP.press, CAP.voiceWebm] })
      : path === "/api/chats"
        ? Response.json({ chats: [] })
        : new Response("ok");
  const net = (async (url: string) => {
    calls.push({ who: "net", url });
    const e = netFails(url);
    if (e) throw e;
    return server(new URL(url).pathname);
  }) as unknown as typeof fetch;
  const main = (async (url: string) => {
    calls.push({ who: "main", url });
    return server(new URL(url).pathname);
  }) as unknown as typeof fetch;
  return { fetch: lanFetch(net, main, (m) => logs.push(m)), calls, logs };
}

const unreachable = () => new Error("net::ERR_ADDRESS_UNREACHABLE");

describe("lanFetch", () => {
  it("reaches a LAN server from Main when the network service is blocked, then stays on Main", async () => {
    const r = rig((url) => (url.startsWith("http://box.lan") ? unreachable() : null));
    const res = await probeServer({ serverUrl: "http://box.lan", bearerToken: "k" }, r.fetch);
    expect(res).toMatchObject({ status: "connected", host: "box.lan" });
    expect(r.calls.map((c) => `${c.who} ${new URL(c.url).pathname}`)).toEqual(["net /healthz", "main /healthz", "main /api/version", "main /api/chats"]);
    expect(r.logs).toEqual(["http://box.lan: net::ERR_ADDRESS_UNREACHABLE from the network service; Main reaches it and serves it from now on"]);
    // Other origins keep Chromium's stack.
    await r.fetch("https://axe.example.com/healthz");
    expect(r.calls.at(-1)?.who).toBe("net");
  });

  it("never retries what may have been sent, timeouts or streamed bodies", async () => {
    for (const e of [new Error("net::ERR_CONNECTION_RESET"), new Error("net::ERR_EMPTY_RESPONSE"), Object.assign(new Error("net::ERR_ADDRESS_UNREACHABLE"), { name: "TimeoutError" })]) {
      const r = rig(() => e);
      await expect(r.fetch("http://box.lan/api/chats", { method: "POST", body: "{}" })).rejects.toBe(e);
      expect(r.calls.map((c) => c.who)).toEqual(["net"]);
    }
    const r = rig(unreachable);
    const body = new ReadableStream();
    await expect(r.fetch("http://box.lan/api/blobs", { method: "POST", body, duplex: "half" } as RequestInit)).rejects.toThrow("ERR_ADDRESS_UNREACHABLE");
    const aborted = AbortSignal.abort();
    await expect(r.fetch("http://box.lan/healthz", { signal: aborted })).rejects.toThrow("ERR_ADDRESS_UNREACHABLE");
    expect(r.calls.map((c) => c.who)).toEqual(["net", "net"]);
  });

  it("when both fail, the probe names both reasons", async () => {
    const main = (async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect EHOSTUNREACH 192.168.1.20:80"), { code: "EHOSTUNREACH" }) });
    }) as unknown as typeof fetch;
    const f = lanFetch(async () => Promise.reject(unreachable()), main);
    expect(await probeServer({ serverUrl: "http://box.lan" }, f)).toMatchObject({
      status: "offline",
      detail: "Can't reach box.lan (net::ERR_ADDRESS_UNREACHABLE: EHOSTUNREACH: connect EHOSTUNREACH 192.168.1.20:80). macOS refused a local network connection: allow Axe in System Settings → Privacy & Security → Local Network",
    });
  });

  it("a timeout while Main tries stays a timeout", async () => {
    const t = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const f = lanFetch(async () => Promise.reject(unreachable()), (async () => Promise.reject(t)) as unknown as typeof fetch);
    expect(await probeServer({ serverUrl: "http://box.lan" }, f)).toMatchObject({ status: "offline", detail: "box.lan did not answer in time" });
  });

  it("classifies connect-stage failures only", () => {
    expect(isConnectFailure(new Error("net::ERR_NAME_NOT_RESOLVED"))).toBe(true);
    expect(isConnectFailure(new Error("net::ERR_CONNECTION_REFUSED"))).toBe(true);
    expect(isConnectFailure(new Error("net::ERR_CONNECTION_CLOSED"))).toBe(false);
    expect(isConnectFailure(new Error("net::ERR_CERT_AUTHORITY_INVALID"))).toBe(false);
    expect(isConnectFailure("net::ERR_ADDRESS_UNREACHABLE")).toBe(false);
  });
});
