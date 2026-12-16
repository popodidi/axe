/**
 * The one-shot connection test against a fake server: each outcome the
 * first-run Connect and Settings' Test Connection must tell apart, the
 * protocol header on every request, and no key in any result.
 */
import { describe, expect, it } from "vitest";
import { CAP } from "../../shared/protocol";
import { probeServer } from "./probe";

const KEY = "axe_live_SECRET_probe";

function server(opts: { down?: boolean; version?: Response; chats?: number; slow?: boolean }) {
  const seen: { path: string; headers: Record<string, string> }[] = [];
  const fetch = (async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    seen.push({ path, headers: init.headers as Record<string, string> });
    if (opts.slow) await new Promise((_, rej) => init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" }))));
    if (opts.down) throw new TypeError("fetch failed");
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
    expect(await probe(server({ down: true }))).toMatchObject({ status: "offline", detail: "Can't reach axe.example.com" });
    expect(await probe(server({ slow: true }), KEY, 5)).toMatchObject({ status: "offline", detail: "axe.example.com did not answer in time" });
    expect(await probe(server({ version: Response.json({ code: "upgrade_required", error: "upgrade required" }, { status: 426 }) }))).toMatchObject({ status: "client_too_old" });
    expect(await probe(server({ version: Response.json({ version: "0.13.0", protocol: 4, min_protocol: 3 }) }))).toMatchObject({ status: "client_too_old", detail: expect.stringContaining("requires protocol ≥ 3") });
    expect(await probe(server({ version: Response.json({ version: "0.10.0", protocol: 1, min_protocol: 0 }) }))).toMatchObject({ status: "server_too_old", detail: expect.stringContaining("Update the server to continue") });
    expect(await probe(server({ chats: 426 }))).toMatchObject({ status: "client_too_old" });
  });

  it("connects a compatible server with fewer capabilities, listing what degrades", async () => {
    const partial = server({ version: Response.json({ version: "0.12.0", protocol: 2, min_protocol: 0, capabilities: [CAP.chatWs] }) });
    const r = await probe(partial);
    expect(r.status).toBe("connected");
    expect(r.missing).toEqual([CAP.threads, CAP.press, CAP.voiceWebm]);
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});
