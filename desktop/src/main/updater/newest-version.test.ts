/** Our host over real HTTP: what a request says about the install, and that only a clear answer counts. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Telemetry, type TelemetryDeps } from "../telemetry";
import { latestOf, NewestVersion } from "./newest-version";

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => (s.closeAllConnections(), s.close())));

const listen = (handler: RequestListener) =>
  new Promise<string>((done) => {
    const s = createServer(handler).listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    servers.push(s);
  });
const install = { version: "0.18.0", channel: "release", os: "macos", arch: "arm64" };
const asker = (to: string, now = () => 0) => new NewestVersion({ host: async () => ({ to, install }), now, answerMs: 300 });

/** The app's telemetry with `config` as its axe config file. */
function app(config: string, env: NodeJS.ProcessEnv = {}, edge = false) {
  const home = mkdtempSync(join(tmpdir(), "axe-newest-"));
  writeFileSync(join(home, "config.toml"), config);
  return new Telemetry({
    info: { version: edge ? "0.19.0-edge.12.ab12cd3" : "0.18.0", commit: "", edge, released: !edge },
    env: { AXE_CONFIG: join(home, "config.toml"), ...env },
    home,
    // Checks do not wait for the login shell.
    shellDoNotTrack: () => new Promise(() => {}),
    privacy: {} as TelemetryDeps["privacy"],
  });
}

describe("asking our host for the newest version", () => {
  it("says version, channel and system and nothing else, the same with telemetry on or off", async () => {
    const seen: IncomingMessage[] = [];
    const url = await listen((req, res) => {
      seen.push(req);
      res.setHeader("Set-Cookie", "id=1").end('{"latest":"0.18.1","update":true}');
    });
    const at = `[telemetry]\nendpoint = "${url}/"\n`;
    const ways: [string, NodeJS.ProcessEnv?][] = [[at], [`${at}send = "off"`], [`${at}enabled = false`], [at, { DO_NOT_TRACK: "1" }]];
    for (const [config, env] of ways) {
      const t = app(config, env);
      const n = new NewestVersion({ host: () => t.updateHost(), now: Date.now });
      expect(await n.ask()).toBe("0.18.1");
      expect(await n.ask()).toBe("0.18.1");
    }
    expect(seen).toHaveLength(8);
    const os = process.platform === "darwin" ? "macos" : process.platform;
    const arch = process.arch === "x64" ? "x86_64" : process.arch;
    for (const r of seen) {
      expect(`${r.method} ${r.url}`).toBe(`GET /v1/updates?version=0.18.0&channel=release&os=${os}&arch=${arch}`);
      expect(r.headers).toEqual({ host: url.slice("http://".length), "user-agent": "axe", connection: "close" });
    }
  });

  it("names Axe Edge's channel and build", async () => {
    const host = await app('[telemetry]\nendpoint = "https://telemetry.example"', {}, true).updateHost();
    expect(host).toMatchObject({ to: "https://telemetry.example", install: { version: "0.19.0-edge.12.ab12cd3", channel: "edge" } });
  });

  it("asks nobody in a build without a destination", async () => {
    const t = app("");
    expect(await t.updateHost()).toBeNull();
    expect(await new NewestVersion({ host: () => t.updateHost(), now: Date.now }).ask()).toBeNull();
  });

  it("has no answer from a host that is down, slow, broken or somewhere else", async () => {
    expect(await asker("http://127.0.0.1:1").ask()).toBeNull();
    expect(await asker("https://telemetry.invalid").ask()).toBeNull();
    const silent = await listen(() => {});
    const started = performance.now();
    expect(await asker(silent).ask()).toBeNull();
    // An answer that starts and never ends.
    expect(await asker(await listen((_req, res) => void res.write('{"latest":'))).ask()).toBeNull();
    expect(performance.now() - started).toBeLessThan(3000);
    const good = await listen((_req, res) => res.end('{"latest":"0.18.1"}'));
    expect(await asker(good).ask()).toBe("0.18.1");
    expect(await asker(await listen((_req, res) => res.writeHead(302, { Location: good }).end())).ask()).toBeNull();
    for (const status of [400, 404, 500, 503]) expect(await asker(await listen((_req, res) => res.writeHead(status).end('{"latest":"0.18.1"}'))).ask()).toBeNull();
  });

  it("takes only a version of its channel for an answer", () => {
    const of = (latest: unknown, channel = "release") => latestOf(JSON.stringify({ latest }), channel);
    expect(of("0.18.1")).toBe("0.18.1");
    expect(of("0.19.0-edge.12.ab12cd3", "edge")).toBe("0.19.0-edge.12.ab12cd3");
    for (const bad of ["", "1.2", "latest", "0.19.0-edge.12.ab12cd3", "0.18.1-rc.1", `0.18.${"1".repeat(80)}`, 18, null, {}, ["0.18.1"]]) expect(of(bad)).toBeNull();
    for (const bad of ["0.18.1", "0.18.1-rc.1", "0.18.1-edge", "0.18.1-edge.x.1"]) expect(of(bad, "edge")).toBeNull();
    for (const body of ["", "null", "[]", "<html>", '"0.18.1"', "{", '{"update":false}']) expect(latestOf(body, "release")).toBeNull();
  });

  it("stays away as long as the host asks, a day at most", async () => {
    let n = 0;
    let after = "60";
    const url = await listen((_req, res) => (n++, res.writeHead(503, { "Retry-After": after }).end()));
    let now = 1_000_000;
    const a = asker(url, () => now);
    await a.ask();
    now += 59_000;
    await a.ask();
    expect(n).toBe(1);
    now += 1000;
    after = "99999999999";
    await a.ask();
    expect(n).toBe(2);
    now += 24 * 60 * 60_000;
    await a.ask();
    expect(n).toBe(3);
  });
});
