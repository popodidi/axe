/**
 * Axe for someone who chose Edge (task 4307): since edge builds ship as
 * Axe Edge, the `edge` release carries only Axe Edge's files, so Axe sees
 * nothing newer there. It says "Edge builds now ship as Axe Edge" and
 * offers Axe Edge's `.dmg`, never "Up to date"; Axe on releases and Axe
 * Edge itself behave as before. The real `ReleaseFeed` over a fake GitHub.
 */
import { describe, expect, it } from "vitest";
import type { UpdateChannel } from "../../shared/profiles";
import { API, DL, FakeGithub } from "../../test/fake-github";
import { ReleaseFeed } from "./release-feed";
import { UpdateError, UpdateService, type Clock } from "./update-service";

const clock: Clock = { now: () => Date.UTC(2026, 11, 21, 12), setTimeout: () => 0, clearTimeout: () => {} };
const EDGE_BUILD = "0.17.0-edge.383.ab12cd3";

function setup(o: { app: "stable" | "edge"; channel: UpdateChannel; current: string; toAxeEdge?: () => boolean }) {
  const gh = new FakeGithub();
  const opened: string[] = [];
  const svc = new UpdateService({
    mode: "unsigned",
    current: o.current,
    channel: o.channel,
    feed: new ReleaseFeed({ app: o.app, fetch: (u, i) => gh.fetch(u, i), now: clock.now, api: API }),
    localSchema: () => 60,
    toAxeEdge: o.toAxeEdge,
    clock,
    openExternal: (u) => void opened.push(u),
  });
  return { gh, svc, opened };
}

describe("Axe for someone who chose Edge", () => {
  it("Axe on edge with an Axe Edge-only edge release: moved, Download Axe Edge opens its DMG", async () => {
    const { gh, svc, opened } = setup({ app: "stable", channel: "edge", current: "0.16.0-edge.361.62b2996", toAxeEdge: () => true });
    gh.publish({ version: "0.15.0", channel: "beta", schema: 58 });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    const s = await svc.check();
    expect(s.phase).toBe("moved");
    expect(s.release).toMatchObject({ version: EDGE_BUILD, channel: "edge" });
    await svc.download();
    expect(opened).toEqual([`${DL}/edge/Axe-Edge-${EDGE_BUILD}-arm64.dmg`]);
  });

  it("Axe on releases that chose Edge: a newer release is still offered first; then moved", async () => {
    const { gh, svc } = setup({ app: "stable", channel: "beta", current: "0.16.0", toAxeEdge: () => true });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    gh.publish({ version: "0.16.1", channel: "beta", schema: 60 });
    expect(await svc.check()).toMatchObject({ phase: "available", release: { version: "0.16.1", channel: "beta" } });
    gh.unpublish("0.16.1");
    expect(await svc.check()).toMatchObject({ phase: "moved", release: { version: EDGE_BUILD } });
  });

  it("once Axe Edge has run (or the user never chose Edge), Axe is up to date as before", async () => {
    const ran = { v: false };
    const { gh, svc } = setup({ app: "stable", channel: "beta", current: "0.16.0", toAxeEdge: () => !ran.v });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await svc.check()).phase).toBe("moved");
    ran.v = true;
    const s = await svc.check();
    expect(s).toMatchObject({ phase: "up_to_date", release: null });
    await expect(svc.download()).rejects.toBeInstanceOf(UpdateError);
    const plain = setup({ app: "stable", channel: "beta", current: "0.16.0" });
    plain.gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await plain.svc.check()).phase).toBe("up_to_date");
  });

  it("Axe on beta is unchanged: releases only, an older Axe Edge build points nowhere", async () => {
    const { gh, svc } = setup({ app: "stable", channel: "beta", current: "0.15.0", toAxeEdge: () => true });
    gh.publish({ version: "0.16.0", channel: "beta", schema: 60 });
    expect(await svc.check()).toMatchObject({ phase: "available", release: { version: "0.16.0", channel: "beta" } });
    // An Axe Edge build not above the running Axe is no reason to move.
    const old = setup({ app: "stable", channel: "beta", current: "0.18.0", toAxeEdge: () => true });
    old.gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await old.svc.check()).phase).toBe("up_to_date");
  });

  it("Axe Edge is unchanged: it updates to the next Axe Edge build", async () => {
    const { gh, svc } = setup({ app: "edge", channel: "edge", current: "0.17.0-edge.380.0f00ba4" });
    gh.publish({ version: EDGE_BUILD, channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect(await svc.check()).toMatchObject({ phase: "available", release: { version: EDGE_BUILD, channel: "edge" } });
    gh.publish({ version: "0.17.0-edge.384.c0ffee1", channel: "edge", schema: 60, asset: "Axe-Edge" });
    const up = setup({ app: "edge", channel: "edge", current: "0.17.0-edge.384.c0ffee1", toAxeEdge: () => true });
    up.gh.publish({ version: "0.17.0-edge.384.c0ffee1", channel: "edge", schema: 60, asset: "Axe-Edge" });
    expect((await up.svc.check()).phase).toBe("up_to_date");
  });
});
