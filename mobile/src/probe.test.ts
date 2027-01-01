import { parseAddress } from "./address";
import { probe, type Fetch } from "./probe";

type Answer = (path: string, headers: Record<string, string>) => [number, unknown] | null;

const VERSION = { version: "0.18.0", protocol: 6, min_protocol: 0 };
const axe: Answer = (path, h) =>
  path === "/healthz" ? [200, "ok"] : h.authorization !== "Bearer good" ? [401, { error: "no" }] : path === "/api/version" ? [200, VERSION] : [200, { chats: [], next: null }];

function net(servers: Record<string, Answer>) {
  const seen: { url: string; key: boolean }[] = [];
  const fetch: Fetch = async (url, init) => {
    seen.push({ url, key: "authorization" in init.headers });
    const [, origin, path] = /^(https?:\/\/[^/]+)([^?]*)/.exec(url)!;
    const a = servers[origin]?.(path, init.headers);
    if (!a) throw new TypeError("Network request failed");
    return { ok: a[0] < 400, status: a[0], text: async () => (typeof a[1] === "string" ? a[1] : JSON.stringify(a[1])) };
  };
  return { fetch, seen };
}
const run = (typed: string, key: string, allow: boolean, fetch: Fetch) => probe(parseAddress(typed)!, key, allow, fetch, async () => {});

test("HTTPS is tried first, even when http:// was typed and allowed", async () => {
  const n = net({ "https://axe.local": axe, "http://axe.local": axe });
  expect(await run("http://axe.local", "good", true, n.fetch)).toEqual({ ok: true, key: "good", url: "https://axe.local" });
  expect(n.seen.every((r) => r.url.startsWith("https:"))).toBe(true);
});

test("plain HTTP is never touched before it is allowed", async () => {
  const n = net({ "http://axe.local": axe });
  expect(await run("http://axe.local", "good", false, n.fetch)).toMatchObject({ ok: false, reason: "insecure" });
  expect(n.seen).toEqual([{ url: "https://axe.local/healthz", key: false }]);
});

test("allowed, the key goes out only after the address answered", async () => {
  const n = net({ "http://axe.local:7878": axe });
  expect(await run("axe.local:7878", "good", true, n.fetch)).toEqual({ ok: true, key: "good", url: "http://axe.local:7878" });
  expect(n.seen.map((r) => [r.url, r.key])).toEqual([
    ["https://axe.local:7878/healthz", false],
    ["http://axe.local:7878/healthz", false],
    ["http://axe.local:7878/api/version", true],
    ["http://axe.local:7878/api/chats?limit=1", true],
  ]);
});

test("a public name never gets plain HTTP", async () => {
  const n = net({ "http://axe.example.com": axe });
  expect(await run("http://axe.example.com", "good", true, n.fetch)).toMatchObject({ ok: false, reason: "unreachable" });
  expect(n.seen.some((r) => r.url.startsWith("http:"))).toBe(false);
});

test("a server that answers over HTTPS, even badly, is not tried over HTTP", async () => {
  const n = net({ "https://axe.local": () => [502, "bad gateway"], "http://axe.local": axe });
  expect(await run("axe.local", "good", true, n.fetch)).toMatchObject({ ok: false, reason: "refused" });
  expect(n.seen).toHaveLength(1);
});

test("a wrong key, another web site, an old server", async () => {
  expect(await run("a.example", "bad", false, net({ "https://a.example": axe }).fetch)).toMatchObject({ reason: "key", message: "The server rejected this API key." });
  expect(await run("a.example", "good", false, net({ "https://a.example": () => [200, "<html>"] }).fetch)).toMatchObject({ reason: "refused", message: "a.example is not an Axe server." });
  const old: Answer = (p, h) => (p === "/api/version" ? [200, { version: "0.1.0", protocol: 1 }] : axe(p, h));
  expect(await run("a.example", "good", false, net({ "https://a.example": old }).fetch)).toMatchObject({ reason: "version" });
});

test("a lost answer to the pairing request never sends the code again or falls back to HTTP", async () => {
  const n = net({ "https://axe.local": (path) => path === "/healthz" ? [200, "ok"] : null, "http://axe.local": axe });
  const take = jest.fn(() => "one-time");
  const r = await probe(parseAddress("http://axe.local")!, take, true, n.fetch);
  expect(r).toMatchObject({ ok: false, reason: "pair" });
  expect(take).toHaveBeenCalledTimes(1);
  expect(n.seen.map((r) => r.url)).toEqual(["https://axe.local/healthz", "https://axe.local/api/tokens/pairing/redeem"]);
});

test("a public HTTP link cannot send its code without HTTPS", async () => {
  const n = net({ "http://axe.example.com": axe });
  const take = jest.fn(() => "one-time");
  expect(await probe(parseAddress("http://axe.example.com")!, take, true, n.fetch)).toMatchObject({ reason: "unreachable" });
  expect(take).not.toHaveBeenCalled();
  expect(n.seen).toEqual([{ url: "https://axe.example.com/healthz", key: false }]);
});
