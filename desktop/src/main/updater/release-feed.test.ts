/**
 * The release feed against a fake GitHub: which releases are Desktop's
 * (by tag and assets), what each channel sees, the conditional list
 * request, and what each GitHub fault turns into.
 */
import { describe, expect, it } from "vitest";
import { API, FakeGithub } from "../../test/fake-github";
import { FeedError, ReleaseFeed, classify, ymlScalar } from "./release-feed";

const NOW = Date.UTC(2026, 11, 15, 12);
const feed = (gh: FakeGithub) => new ReleaseFeed({ fetch: (u, i) => gh.fetch(u, i), now: () => NOW, api: API });

async function failure(p: Promise<unknown>): Promise<FeedError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(FeedError);
    return e as FeedError;
  }
  throw new Error("did not fail");
}

describe("release feed", () => {
  it("knows Desktop releases by tag and assets only", () => {
    const asset = (name: string) => ({ name, browser_download_url: `https://x/${name}` });
    const beta = { tag_name: "v0.12.0", html_url: "p", assets: [asset("Axe-Desktop-0.12.0-arm64.dmg"), asset("beta-mac.yml")] };
    expect(classify(beta)).toMatchObject({ version: "0.12.0", channel: "beta", tag: "v0.12.0", yml: "https://x/beta-mac.yml" });
    const edge = { tag_name: "edge", html_url: "e", assets: [asset("axe-edge-macos-aarch64.tar.gz"), asset("Axe-Desktop-0.13.0-edge.42.ab12cd3-arm64.dmg"), asset("edge-mac.yml")] };
    expect(classify(edge)).toMatchObject({ version: "0.13.0-edge.42.ab12cd3", channel: "edge", tag: "edge", yml: "https://x/edge-mac.yml" });
    // Bounded compatibility: also accepts renamed Axe-<version>-arm64.dmg assets on both channels.
    const renamedBeta = { tag_name: "v0.12.0", html_url: "p", assets: [asset("Axe-0.12.0-arm64.dmg"), asset("beta-mac.yml")] };
    expect(classify(renamedBeta)).toMatchObject({ version: "0.12.0", channel: "beta", tag: "v0.12.0", dmg: "https://x/Axe-0.12.0-arm64.dmg" });
    const renamedEdge = { tag_name: "edge", html_url: "e", assets: [asset("Axe-0.13.0-edge.43.cd45ef6-arm64.dmg"), asset("edge-mac.yml")] };
    expect(classify(renamedEdge)).toMatchObject({ version: "0.13.0-edge.43.cd45ef6", channel: "edge", tag: "edge", dmg: "https://x/Axe-0.13.0-edge.43.cd45ef6-arm64.dmg" });
    // An edge with Core only, a CLI-only release, a draft, an old desktop-v edge, a mislabelled feed.
    expect(classify({ tag_name: "edge", assets: [asset("axe-edge-linux-x86_64.tar.gz")] })).toBeNull();
    expect(classify({ tag_name: "edge", assets: [asset("Axe-Desktop-0.13.0-arm64.dmg"), asset("edge-mac.yml")] })).toBeNull();
    expect(classify({ tag_name: "v0.11.0", assets: [asset("axe-v0.11.0-macos-aarch64.tar.gz")] })).toBeNull();
    expect(classify({ ...beta, draft: true })).toBeNull();
    expect(classify({ tag_name: "desktop-v0.12.0", assets: [asset("Axe-Desktop-0.12.0-arm64.dmg"), asset("edge-mac.yml")] })).toBeNull();
    expect(classify({ tag_name: "v0.12.0", assets: [asset("Axe-Desktop-0.12.0-arm64.dmg"), asset("edge-mac.yml")] })).toBeNull();
  });

  // Axe and Axe Edge install side by side: each reads only its own files.
  it("Axe Edge reads only Axe Edge's files on edge; Axe never takes them", () => {
    const asset = (name: string) => ({ name, browser_download_url: `https://x/${name}` });
    const edge = { tag_name: "edge", html_url: "e", assets: [asset("Axe-Edge-0.17.0-edge.9.ab12cd3-arm64.dmg"), asset("Axe-Edge-0.17.0-edge.9.ab12cd3-arm64-mac.zip"), asset("edge-mac.yml")] };
    expect(classify(edge, "edge")).toMatchObject({ version: "0.17.0-edge.9.ab12cd3", channel: "edge", tag: "edge", dmg: "https://x/Axe-Edge-0.17.0-edge.9.ab12cd3-arm64.dmg" });
    expect(classify(edge)).toBeNull();
    expect(classify(edge, "stable")).toBeNull();
    const beta = { tag_name: "v0.17.0", html_url: "p", assets: [asset("Axe-Desktop-0.17.0-arm64.dmg"), asset("beta-mac.yml")] };
    expect(classify(beta, "edge")).toBeNull();
    // An edge build from before the two apps is Axe's, not Axe Edge's.
    const old = { tag_name: "edge", html_url: "e", assets: [asset("Axe-Desktop-0.16.0-edge.42.ab12cd3-arm64.dmg"), asset("edge-mac.yml")] };
    expect(classify(old, "edge")).toBeNull();
  });

  it("Axe Edge sees edge builds only; Axe on its beta channel sees releases only", async () => {
    const gh = new FakeGithub();
    gh.publish({ version: "0.16.0", channel: "beta", schema: 62 });
    gh.publish({ version: "0.17.0-edge.9.ab12cd3", channel: "edge", schema: 63, asset: "Axe-Edge" });
    const edge = new ReleaseFeed({ app: "edge", fetch: (u, i) => gh.fetch(u, i), now: () => NOW, api: API });
    expect(await edge.newest("edge", "0.16.0-edge.400.aaaaaaa")).toMatchObject({ version: "0.17.0-edge.9.ab12cd3", channel: "edge", schema: 63 });
    gh.publish({ version: "0.17.0", channel: "beta", schema: 63 });
    expect(await edge.newest("edge", "0.17.0-edge.9.ab12cd3")).toBeNull();
    const axe = feed(gh);
    expect(await axe.newest("beta", "0.16.0")).toMatchObject({ version: "0.17.0", channel: "beta" });
    expect(await axe.newest("edge", "0.17.0")).toBeNull();
  });

  it("Axe notes Axe Edge's newer build, never as its own update; Axe Edge notes none", async () => {
    const gh = new FakeGithub();
    gh.publish({ version: "0.15.0", channel: "beta", schema: 58 });
    gh.publish({ version: "0.17.0-edge.383.ab12cd3", channel: "edge", schema: 60, asset: "Axe-Edge" });
    const axe = feed(gh);
    // Axe on Edge since the split: the edge release has nothing of Axe's.
    expect(await axe.newest("edge", "0.16.0-edge.361.62b2996")).toBeNull();
    expect(axe.axeEdge("0.16.0-edge.361.62b2996")).toMatchObject({ version: "0.17.0-edge.383.ab12cd3", channel: "edge", dmg: expect.stringContaining("/Axe-Edge-0.17.0-edge.383.ab12cd3-arm64.dmg") });
    expect(axe.axeEdge("0.17.0")).toBeNull();
    const edge = new ReleaseFeed({ app: "edge", fetch: (u, i) => gh.fetch(u, i), now: () => NOW, api: API });
    await edge.releases();
    expect(edge.axeEdge("0.16.0")).toBeNull();
  });

  it("reads top-level scalars of a channel file", () => {
    const yml = "version: 0.12.0\nfiles:\n  - url: a.zip\n    version: nested\nreleaseDate: '2026-12-15T00:00:00.000Z'\naxeSchemaVersion: 52\n";
    expect(ymlScalar(yml, "version")).toBe("0.12.0");
    expect(ymlScalar(yml, "releaseDate")).toBe("2026-12-15T00:00:00.000Z");
    expect(ymlScalar(yml, "axeSchemaVersion")).toBe("52");
    expect(ymlScalar(yml, "missing")).toBeNull();
  });

  it("beta sees releases; edge sees both; never anything not above the running version", async () => {
    const gh = new FakeGithub();
    gh.publish({ version: "0.11.0", channel: "beta", schema: 50 });
    gh.publish({ version: "0.12.0-edge.40.ab12cd3", channel: "edge", schema: 52 });
    gh.publish({ version: "0.12.0-edge.41.0f00ba4", channel: "edge", schema: 52 });
    const f = feed(gh);
    expect(await f.newest("beta", "0.10.0")).toMatchObject({ version: "0.11.0", channel: "beta", schema: 50 });
    expect(await f.newest("beta", "0.11.0")).toBeNull();
    expect(await f.newest("edge", "0.11.0")).toMatchObject({ version: "0.12.0-edge.41.0f00ba4", schema: 52 });
    gh.publish({ version: "0.12.0", channel: "beta", schema: null });
    expect(await f.newest("edge", "0.12.0-edge.41.0f00ba4")).toMatchObject({ version: "0.12.0", channel: "beta", schema: null });
    expect(await f.newest("beta", "0.13.0-edge.1.aaaaaaa")).toBeNull();
  });

  it("asks with If-None-Match: an unchanged list costs a 304", async () => {
    const gh = new FakeGithub();
    gh.publish({ version: "0.12.0", channel: "beta", schema: 52 });
    const f = feed(gh);
    await f.newest("beta", "0.11.0");
    expect(await f.newest("beta", "0.11.0")).toMatchObject({ version: "0.12.0" });
    expect(gh.requests).toMatchObject({ list: 2, notModified: 1 });
    gh.publish({ version: "0.12.1", channel: "beta", schema: 52 });
    expect(await f.newest("beta", "0.11.0")).toMatchObject({ version: "0.12.1" });
    expect(gh.requests.notModified).toBe(1);
  });

  it("turns GitHub's faults into errors that say when to come back", async () => {
    const gh = new FakeGithub();
    gh.publish({ version: "0.12.0", channel: "beta", schema: 52 });
    const f = feed(gh);
    gh.resetAt = NOW / 1000 + 1800;
    gh.fault = "rate_limited_403";
    expect(await failure(f.newest("beta", "0.11.0"))).toMatchObject({ kind: "rate_limited", retryAt: NOW + 1_800_000 });
    gh.fault = "rate_limited_429";
    expect(await failure(f.newest("beta", "0.11.0"))).toMatchObject({ kind: "rate_limited", retryAt: NOW + 120_000 });
    gh.fault = "server_error";
    expect(await failure(f.newest("beta", "0.11.0"))).toMatchObject({ kind: "http", message: "GitHub answered 502" });
    gh.fault = "network";
    expect(await failure(f.newest("beta", "0.11.0"))).toMatchObject({ kind: "network" });
    gh.fault = "malformed";
    expect(await failure(f.newest("beta", "0.11.0"))).toMatchObject({ kind: "malformed" });
    gh.ymlMismatch = true;
    expect(await failure(f.newest("beta", "0.11.0"))).toMatchObject({ kind: "malformed", message: "v0.12.0: beta-mac.yml does not describe 0.12.0" });
  });
});
