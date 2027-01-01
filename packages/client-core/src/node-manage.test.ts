import type { NodeDetail } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import { botsOn, changeKeyAsk, drainNodeAsk, fixRunsAsk, moveBotsAsk, removeAsk, removeHeld, runsTwice, withoutHints } from "./node-manage";

const node = (over: Partial<NodeDetail> = {}) =>
  ({ name: "workshop", bots: [], archived_bots: [], live_runs: 0, live_bot_runs: 0, services: [], tunnels: 0, keys: 1, pubkey: null, connected: true, ...over }) as NodeDetail;

describe("what a node's changes say first", () => {
  it("drain: what finishes, who goes on, and which services stop only when asked", () => {
    const n = node({ live_runs: 1, live_bot_runs: 1, bots: ["harbor", "scout"], services: ["site"] });
    expect(drainNodeAsk("workshop", n, false).description).toBe(
      "No new task and no scheduled service run starts on workshop until you undrain it. What runs there now (2 runs) finishes. harbor and scout keep answering. Its service site stays on.",
    );
    expect(drainNodeAsk("workshop", { ...n, services: ["site", "feed"] }, true).description).toContain("Its services site and feed stop once their bots are warned, tunnels to them do not answer meanwhile, and they start again when you undrain it.");
    expect(drainNodeAsk("workshop", { ...n, services: ["site", "backup"] }, false, ["backup"]).description).toMatch(/no scheduled service run \(backup\) starts .* Its service site stays on\.$/);
    expect(drainNodeAsk("workshop", node(), true).description).toBe("No new task and no scheduled service run starts on workshop until you undrain it. Nothing runs there now.");
  });

  it("stuck runs: which end, and whose tasks come back", () => {
    expect(fixRunsAsk("mini", node({ live_runs: 2, live_bot_runs: 1 })).description).toMatch(/^2 task runs end, and their tasks come to you as escalated and 1 bot run ends\. .*cannot be undone/);
    expect(fixRunsAsk("mini", node()).description).toMatch(/^It has no run open\./);
  });

  it("key: when the old ones stop, and whether the node is cut off", () => {
    expect(changeKeyAsk("mini", node({ keys: 2 }), 600).description).toBe("Its 2 keys stop working in 10 minutes. Start mini with the new key before that, or it loses its connection. This cannot be undone.");
    expect(changeKeyAsk("mini", node(), 0).description).toBe("Its key stops working now. mini loses its connection until you start it with the new key. This cannot be undone.");
    expect(changeKeyAsk("mini", node({ pubkey: "abc", keys: 0 }), 3600).description).toMatch(/^It has no other key\. The key it made for itself .* stays/);
  });

  it("remove: refused while something is held, by name; by force it says what that takes", () => {
    const n = node({ bots: ["harbor", "scout"], live_runs: 1, tunnels: 2, services: ["site"] });
    const on = botsOn(n, [
      { name: "harbor", allowed_nodes: ["node:workshop"] },
      { name: "scout", allowed_nodes: ["node:workshop", "node:mini"] },
    ]);
    expect(on).toEqual({ only: ["harbor"], also: ["scout"] });
    expect(removeHeld(n, on.only)).toBe("harbor lives only there and it has 1 run open");
    expect(removeAsk("workshop", n, on, false)).toMatchObject({ confirm: "Remove", description: expect.stringMatching(/^It cannot be removed yet: harbor lives only there/) });
    const forced = removeAsk("workshop", n, on, true);
    expect(forced.confirm).toBe("Remove anyway");
    for (const said of ["Ends 1 open run; its task comes to you as escalated.", "harbor is paused, loses its session and needs another node", "scout keeps working on its other nodes", "Its service site stops there.", "2 tunnels close."]) expect(forced.description).toContain(said);
    expect(removeAsk("mini", node(), { only: [], also: [] }, false).description).toMatch(/^This cannot be undone: mini loses its access/);
    // Held by a task between two runs: only the server knows.
    expect(removeAsk("mini", node(), { only: [], also: [] }, false, true).description).toMatch(/^It cannot be removed yet: it still holds a task\./);
    expect(removeAsk("mini", node(), { only: [], also: [] }, true, true)).toMatchObject({ confirm: "Remove anyway", description: expect.stringContaining("The task it still holds ends and comes to you as escalated.") });
    // A server that does not say where else a bot may run: it lives only there.
    expect(botsOn(n, [{ name: "harbor" }]).only).toEqual(["harbor", "scout"]);
  });

  it("move: whose run ends, and that sessions start over", () => {
    const ask = moveBotsAsk("workshop", "mini", [
      { bot: "harbor", live_run: 4, wide: false, loses: [], services: [{ name: "web-shop", here: false }] },
      { bot: "scout", live_run: null, wide: false, loses: [], services: [] },
    ]);
    expect(ask).toMatchObject({ title: "Move 2 bots to mini?", confirm: "Move 2 bots", risk: null });
    expect(ask.effects).toEqual([
      "Ends what harbor is running now.",
      "harbor and scout start over on mini with a fresh session, which cannot be undone.",
      "Files they only have on workshop stay there.",
      "The service web-shop moves along and restarts on mini.",
      "Their tunnels on workshop close.",
      "Notes, chats and history stay.",
    ]);
    expect(moveBotsAsk("a", "b", [{ bot: "harbor", live_run: null, wide: false, loses: [], services: [] }]).confirm).toBe("Move harbor");
    // One that may work on more nodes loses them, and its services stop.
    const wide = moveBotsAsk("workshop", "mini", [
      { bot: "harbor", live_run: null, wide: true, loses: ["gpu"], services: [{ name: "site", here: false }, { name: "feed", here: true }] },
      { bot: "scout", live_run: null, wide: false, loses: [], services: [{ name: "web-shop", here: false }] },
    ]).effects;
    for (const said of ["harbor may no longer work on gpu.", "The service web-shop moves along and restarts on mini.", "The service site stops until set up again on mini.", "Their tunnels on the nodes they leave close."]) expect(wide).toContain(said);
    expect(wide.join(" ")).not.toContain("feed");
  });

  it("move: a service the node may still run is a risk of its own, apart from the effects", () => {
    const held = { bot: "harbor", live_run: null, wide: false, loses: [], services: [{ name: "web-shop", here: false }], may_still_run: ["web-shop"] };
    const ask = moveBotsAsk("workshop", "mini", [held]);
    expect(ask.confirm).toBe("Move anyway");
    expect(ask.risk).toEqual({ what: "workshop is offline and may still run web-shop.", then: "it runs twice until workshop is back.", safe: "Only go on if you know that it stopped there." });
    expect(ask.effects[0]).toMatch(/^harbor starts over/);
    expect(runsTwice("workshop", ["web-shop", "feed"])).toMatchObject({ what: "workshop is offline and may still run web-shop and feed.", then: "they run twice until workshop is back." });
    expect(runsTwice("workshop", [])).toBeNull();
  });

  it("leaves the server's command hints out", () => {
    const refused = "node studio is not connected and may still run service web, so a second copy could start. Connect studio, remove it (`axe node rm studio`), or confirm that it no longer runs there (--old-node-stopped)";
    expect(withoutHints(refused)).toBe("node studio is not connected and may still run service web, so a second copy could start. Connect studio, remove it, or confirm that it no longer runs there");
    expect(withoutHints("node mini has no runtime for pi (axe runtimes add pi --node mini)")).toBe("node mini has no runtime for pi");
    expect(withoutHints("live run 12 (pass --stop to stop it and move)")).toBe("live run 12");
    expect(withoutHints("bots still live on node mini: harbor; move them (`axe bot set <bot> --node <other>`) or archive them first, or pass --force")).toBe("bots still live on node mini: harbor; move them or archive them first");
    expect(withoutHints('node mini holds open runs or claims; `axe node reconcile mini --note "..."` resolves them first, or pass --force')).toBe("node mini holds open runs or claims");
  });
});
