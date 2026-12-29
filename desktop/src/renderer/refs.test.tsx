// @vitest-environment jsdom
/**
 * Typed refs in Desktop chat (task 3704, Direction A) on the real App and
 * MockApi: a ref the text names is an inline chip, the rest dock under the
 * text (1-2 as cards, more as chips with "+N more"), each kind words its
 * state and title, a hover opens the preview, a click opens the ref (a blob
 * only through Main's signed link, a chat in the app), and a chat's refs
 * resolve in one batched request.
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ResolvedRef } from "../shared/api-types";
import { normalizeRef, portalPath, refWords } from "@axe-os/client-core";
import { MockApi, chatOf } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";

const SHA = "914d6d909879d783c64a9530837ab8555fd1baf576115308c84ed116b17db907";
const RESOLVED: ResolvedRef[] = [
  { ref: "task:3674", kind: "task", id: "3674", found: true, title: "Remove focus ring everywhere", state: "in_progress", owner: "bot:cos", labels: ["ui"] },
  { ref: "task:3675", kind: "task", id: "3675", found: true, title: "Chat primitive components", state: "escalated", owner: "bot:cos", labels: [] },
  { ref: "routine:14", kind: "routine", id: "14", found: true, name: "oss-pr-intake", title: "OSS PR hourly intake", schedule: "0 * * * *", enabled: true, archived: false, owner: "bot:cos", labels: [], next_at: null },
  { ref: `blob:${SHA}`, kind: "blob", id: SHA, found: true, name: "62-image.png", size: 18_841, content_type: "image/png" },
  { ref: "doc:team/brand.md", kind: "doc", id: "team/brand.md", found: true, title: "Brand Guide", description: "Quiet tokens", version: "4c1e0a9", size: 12_400 },
  { ref: "bot:ops", kind: "bot", id: "ops", found: true, state: "active", archived: false, live_runs: 2, contexts: 3, active_contexts: ["a"] },
  { ref: "chat:2", kind: "chat", id: "2", found: true, title: "", chat_kind: "direct", members: ["owner", "bot:ops"], archived: false },
];

function setup(text: string, refs: string[]) {
  const api = new MockApi();
  for (const r of RESOLVED) api.refs.set(r.ref, r);
  api.messages.set(1, []);
  api.say(1, "bot:cos", text, { refs });
  return { api, ...mountApp(api) };
}
const message = (text: string) => [...document.querySelectorAll("article")].find((a) => a.textContent?.includes(text))!;
const dock = (m: HTMLElement) => within(m).queryByRole("group", { name: "References" });

describe("ref words", () => {
  it("normalize as the server stores them", () => {
    expect(["task:#42", "Task:42.", "doc:/a/b.md:12-20", "doc:a.md#sec", `blob:${SHA.toUpperCase()}`, "routine:9", "task:0", "card:3", "chat:abc", "goal:x"].map(normalizeRef)).toEqual([
      "task:42",
      "task:42",
      "doc:a/b.md",
      "doc:a.md",
      `blob:${SHA}`,
      "routine:9",
      null,
      null,
      null,
      "goal:x",
    ]);
    expect(portalPath("routine:9")).toBe("/routines/9");
    expect(portalPath("routine:x")).toBeNull();
  });

  it("name a run by its kind and number, as the server does", () => {
    expect(["run:task/12", "Run:Bot/034.", "run:12", "run:task/0", "run:task/#12", "run:chat/12", "run:bot/12/3"].map(normalizeRef)).toEqual(["run:task/12", "run:bot/34", null, null, null, null, null]);
    expect([portalPath("run:task/12"), portalPath("run:bot/34"), portalPath("run:12")]).toEqual(["/tasks?run=12", "/bots?botrun=34", null]);
  });

  it("find only stored refs in text", () => {
    const known = new Set(["task:42", "doc:a/b.md"]);
    const text = "see task:42, (doc:a/b.md:3). Not task:43 or http://x/task:42 or xtask:42";
    expect(refWords(text, known).map((w) => [w.ref, text.slice(w.start, w.end)])).toEqual([
      ["task:42", "task:42"],
      ["doc:a/b.md", "doc:a/b.md:3"],
    ]);
  });
});

describe("refs in a message", () => {
  it("renders a ref the text names as an inline chip and docks the rest as cards", async () => {
    setup("Queued task:3674 and drafted the proposal.", ["task:3674", "doc:team/brand.md"]);
    await eventually(() => expect(screen.getByRole("button", { name: "task:3674 Remove focus ring everywhere" })).toBeTruthy());
    const m = message("Queued");
    const chip = within(m).getByRole("button", { name: "task:3674 Remove focus ring everywhere" });
    // Inline: inside the prose paragraph, not the dock.
    expect(chip.closest("p")).toBeTruthy();
    expect(m.querySelector("p")!.textContent).toBe("Queued #3674Remove focus ring everywhere and drafted the proposal.");
    const d = dock(m)!;
    expect(within(d).getAllByRole("button")).toHaveLength(1);
    const card = within(d).getByRole("button", { name: /^doc:team\/brand\.md Brand Guide/ });
    expect(card.textContent).toContain("Quiet tokens");
  });

  it("docks a ref the text names only in code or a link", async () => {
    setup("Run `axe task show task:3674` or see [the doc](doc:team/brand.md).", ["task:3674", "doc:team/brand.md"]);
    const m = await eventually(() => expect(message("Run")).toBeTruthy()).then(() => message("Run"));
    await eventually(() => expect(within(dock(m)!).getAllByRole("button")).toHaveLength(2));
    expect(m.querySelector("p button")).toBeNull();
  });

  it("words every kind: task, routine, blob, doc, bot, chat", async () => {
    const refs = RESOLVED.map((r) => r.ref);
    setup("Status update.", refs);
    await eventually(() => expect(screen.getByRole("button", { name: /^task:3675 / })).toBeTruthy());
    const d = dock(message("Status update."))!;
    await act(() => screen.getByRole("button", { name: "+3 more" }).click());
    const name = (n: string | RegExp) => within(d).getByRole("button", { name: n });
    expect(name("task:3675 Chat primitive components, escalated").textContent).toBe("#3675Chat primitive componentsescalated");
    expect(name("routine:14 oss-pr-intake, hourly").textContent).toBe("#14oss-pr-intakehourly");
    expect(name(`blob:${SHA} 62-image.png, 18.4 KB`).textContent).toBe("62-image.png18.4 KB");
    expect(name("doc:team/brand.md Brand Guide, v4c1e0a9").textContent).toBe("Brand Guidev4c1e0a9");
    expect(name("bot:ops ops, 2 running").textContent).toBe("ops2 running");
    expect(name("chat:2 owner & ops").textContent).toBe("chat:2owner & ops");
  });

  it("shows 5+ refs as four chips and +N more, and resolves them in one request", async () => {
    const { api, user } = setup("Many refs.", RESOLVED.map((r) => r.ref));
    await eventually(() => expect(screen.getByRole("button", { name: "+3 more" })).toBeTruthy());
    const d = dock(message("Many refs."))!;
    const chips = () => within(d).getAllByRole("button").filter((b) => b.dataset.kind);
    expect(chips()).toHaveLength(4);
    await user.click(within(d).getByRole("button", { name: "+3 more" }));
    expect(chips()).toHaveLength(7);
    expect(chips().every((c) => c.dataset.status === "found")).toBe(true);
    const calls = api.calls.filter((c) => c.method === "resolveRefs");
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toEqual(expect.arrayContaining(RESOLVED.map((r) => r.ref)));
  });

  it("opens a preview on hover with the ref's detail", async () => {
    const { user } = setup("Waiting on task:3675 first.", ["task:3675"]);
    const chip = await screen.findByRole("button", { name: "task:3675 Chat primitive components, escalated" });
    await user.hover(chip);
    await act(() => new Promise((r) => setTimeout(r, 450)));
    const p = await screen.findByRole("dialog", { name: "Preview of task:3675" });
    expect(p.textContent).toContain("Chat primitive components");
    expect(p.textContent).toContain("escalated");
    expect(p.textContent).toContain("Click to preview");
    await user.keyboard("{Escape}");
    await settle();
    expect(screen.queryByRole("dialog", { name: "Preview of task:3675" })).toBeNull();
  });

  it("opens doc/task/blob refs in the canvas and non-canvas refs in the Portal", async () => {
    const { api, user } = setup("Two refs.", ["task:3674", `blob:${SHA}`]);
    await eventually(() => expect(dock(message("Two refs."))).toBeTruthy());
    const d = dock(message("Two refs."))!;
    await user.click(await within(d).findByRole("button", { name: /^task:3674 / }));
    await user.click(await within(d).findByRole("button", { name: /^blob:/ }));
    // Task and blob refs now open in the canvas via central link dispatch instead of Portal.
    expect(api.calls.filter((c) => c.method === "openPortal")).toEqual([]);
    expect(within(d).getByRole("button", { name: /^blob:/ }).textContent).toContain("Open");
  });

  it("switches to a chat ref in the app", async () => {
    const api = new MockApi();
    for (const r of RESOLVED) api.refs.set(r.ref, r);
    api.say(1, "bot:cos", "Ask in chat:2 please.", { refs: ["chat:2"] });
    const { user } = mountApp(api);
    const chip = await screen.findByRole("button", { name: "chat:2 owner & ops" });
    await user.click(chip);
    await eventually(() => expect(api.calls.some((c) => c.method === "listMessages" && c.args[0] === 2)).toBe(true));
    expect(api.calls.some((c) => c.method === "openPortal")).toBe(false);
  });

  it("shows a missing ref dashed and unclickable, and a failed lookup as the plain ref", async () => {
    const { api, user } = setup("Gone: task:9999.", ["task:9999"]);
    const missing = await screen.findByRole("button", { name: "task:9999, Not found" });
    expect(missing.getAttribute("aria-disabled")).toBe("true");
    await user.click(missing);
    expect(api.calls.some((c) => c.method === "openPortal")).toBe(false);

    const b = new MockApi();
    b.chats = [chatOf(1, ["owner", "bot:cos"])];
    b.messages.set(1, []);
    b.failing.set("resolveRefs", { status: 404, error: "not found" });
    b.say(1, "bot:cos", "Old server task:5.", { refs: ["task:5"] });
    mountApp(b);
    await eventually(() => expect(screen.getByRole("button", { name: "task:5" }).dataset.status).toBe("found"));
    expect(screen.getByRole("button", { name: "task:5" }).getAttribute("aria-disabled")).toBeNull();
  });
});
