// @vitest-environment jsdom
/**
 * Typed ref views and their chips, cards and dock (Direction A): every
 * kind's `/api/refs` entry words the same title, id, note and tone; loading
 * and missing refs stay honest; a click opens the ref, a missing one never.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mount, pass, useFakeClock } from "../test/dom";
import { RefCard, RefChip, RefDock } from "./ref-chip";
import { RESOLVED, SHA } from "../test/refs";
import { refView, relTime, schedule, type ResolvedRef } from "@axe-os/client-core";

const NOW = Date.parse("2026-12-16T10:00:00Z");
const view = (ref: string) => refView(ref, RESOLVED[ref], NOW);

describe("refView per kind", () => {
  it.each([
    ["task:3674", { title: "Remove focus ring everywhere", idText: `#${3674}`, note: "", tone: "info", description: "in progress", tags: ["ui", "desktop"], meta: ["task:3674", "bot:cos"] }],
    ["task:3675", { note: "escalated", tone: "danger" }],
    ["routine:14", { title: "oss-pr-intake", idText: "#14", note: "hourly", tone: "success", description: "OSS PR hourly intake", meta: ["routine:14", "bot:cos", "next in 18m"], tags: ["oss"] }],
    [`blob:${SHA}`, { title: "62-image.png", note: "18.4 KB", meta: ["image/png", "18.4 KB", "914d6d90…b907"] }],
    ["doc:team/brand.md", { title: "Brand Guide", note: "v4c1e0a9", description: "Quiet design language and tokens", meta: ["team/brand.md", "12.1 KB"] }],
    ["doc:team/decisions", { title: "team/decisions", note: "24 files", meta: ["Folder", "team/decisions"] }],
    ["bot:cos", { title: "cos", note: "2 running", tone: "success", meta: ["bot:cos", "active", "4 contexts (2 working)"] }],
    ["chat:3", { title: "owner & cos", idText: "chat:3", meta: ["direct", "owner, cos"] }],
    ["goal:grow", { title: "grow", note: "active", tone: "success", description: "Reach ten users.", meta: ["goal:7", "due 2026-12-20"] }],
    ["service:feed", { title: "feed", note: "failed", tone: "danger", description: "exit 1", meta: ["failed", "long-running", "bot:cos"] }],
    ["tunnel:k3x9", { title: "preview-ui", idText: "t-k3x9", tone: "success", meta: ["https://t-k3x9.example.com", "expires in 3h"] }],
  ])("%s", (ref, want) => {
    expect(view(ref)).toMatchObject({ ref, status: "found", ...want });
  });

  it("words other bot, routine and service states", () => {
    const bot = (r: Partial<ResolvedRef>) => refView("bot:x", { ref: "bot:x", found: true, ...r }, NOW);
    expect(bot({ state: "active", live_runs: 0 })).toMatchObject({ note: "idle", tone: "muted" });
    expect(bot({ state: "paused", live_runs: 0 })).toMatchObject({ note: "paused", tone: "warning" });
    expect(bot({ state: "active", archived: true, live_runs: 3 })).toMatchObject({ note: "archived", tone: "muted" });
    const routine = (r: Partial<ResolvedRef>) => refView("routine:2", { ref: "routine:2", found: true, name: "r", schedule: "30 9 * * *", ...r }, NOW);
    expect(routine({ enabled: true })).toMatchObject({ note: "daily 09:30", tone: "success" });
    expect(routine({ enabled: false })).toMatchObject({ note: "paused", tone: "muted", meta: ["routine:2"] });
    expect(routine({ enabled: true, archived: true })).toMatchObject({ note: "archived" });
    expect(refView("service:s", { ref: "service:s", found: true, state: "running", kind: "long-running" })).toMatchObject({ note: "long-running", tone: "success" });
  });

  it("words a run by its bot or its task, and says when it is live or failed", () => {
    const run = (ref: string, r: Partial<ResolvedRef>) => refView(ref, { ref, found: true, agent: "claude-1", started_at: "2026-12-16T09:00:00Z", ...r }, NOW);
    expect(run("run:bot/34", { bot: "cos", live: true, exit_code: null })).toMatchObject({ title: "cos", idText: "run #34", note: "running", tone: "info", meta: ["cos", "claude-1"], description: "Started 1h ago" });
    expect(run("run:task/12", { title: "Fix the list", task: 7, live: false, exit_code: 1 })).toMatchObject({ title: "Fix the list", idText: "run #12", note: "failed", tone: "danger", meta: ["#7", "claude-1"] });
    expect(run("run:task/12", { title: "Fix the list", task: 7, live: false, exit_code: 0 })).toMatchObject({ note: "", tone: "muted" });
  });

  it("words a widget by its title and version, the id when untitled", () => {
    const w = (r: Partial<ResolvedRef>) => refView("widget:ops-pulse", { ref: "widget:ops-pulse", found: true, ...r }, NOW);
    expect(w({ title: "Ops Pulse", version: "2.1.0", description: "Live" })).toMatchObject({
      title: "Ops Pulse",
      idText: "widget:ops-pulse",
      note: "v2.1.0",
      tone: null,
      meta: ["widget:ops-pulse", "v2.1.0"],
      description: "Live",
    });
    expect(w({})).toMatchObject({ title: "ops-pulse", idText: "", note: "" });
  });

  it("keeps a loading ref's raw id and words a missing one", () => {
    expect(refView("task:42", undefined)).toMatchObject({ status: "loading", title: "task:42", tone: null });
    expect(view("task:9999")).toMatchObject({ status: "missing", note: "Not found", description: "Deleted or not found on this server" });
    expect(view("chat:91")).toMatchObject({ status: "missing", note: "No access" });
  });

  it("words schedules and times", () => {
    expect([schedule("0 * * * *"), schedule("5 * * * *"), schedule("0 0 * * *"), schedule("0 9 * * 1")]).toEqual(["hourly", "hourly :05", "daily", "0 9 * * 1"]);
    expect([relTime("2026-12-16T10:18:00Z", NOW), relTime("2026-12-16T07:00:00Z", NOW), relTime("bad", NOW)]).toEqual(["in 18m", "3h ago", ""]);
  });
});

describe("RefChip", () => {
  it("shows the state, short id and title, and opens on click", async () => {
    const onOpen = vi.fn();
    const { user } = mount(<RefChip view={view("task:3675")} onOpen={onOpen} />);
    const chip = screen.getByRole("button", { name: "task:3675 Chat primitive components, escalated" });
    expect(chip.textContent).toBe("#3675Chat primitive componentsescalated");
    expect(chip.dataset.kind).toBe("task");
    await user.click(chip);
    expect(onOpen).toHaveBeenCalledWith("task:3675");
  });

  it("never opens a missing ref", async () => {
    const onOpen = vi.fn();
    const { user } = mount(<RefChip view={view("task:9999")} onOpen={onOpen} />);
    const chip = screen.getByRole("button", { name: "task:9999, Not found" });
    expect(chip.getAttribute("aria-disabled")).toBe("true");
    await user.click(chip);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("shows a loading ref's raw id with a static bar", () => {
    mount(<RefChip view={refView("doc:a.md", undefined)} />);
    const chip = screen.getByRole("button", { name: "doc:a.md" });
    expect(chip.dataset.status).toBe("loading");
    expect(chip.textContent).toBe("doc:a.md");
  });

  it("splits a long raw path so its tail (the file name) can stay in view, the full ref as the tooltip", () => {
    const ref = "doc:team/research/20261216-desktop-chat-polish-gallery.md";
    mount(<RefChip view={refView(ref, undefined)} />);
    const chip = screen.getByRole("button", { name: ref });
    expect(chip.getAttribute("title")).toBe(ref);
    expect(chip.textContent).toBe(ref);
    const parts = [...chip.querySelectorAll("span > span")].map((s) => s.textContent);
    expect(parts).toEqual(["doc:team/research/", "20261216-desktop-chat-polish-gallery.md"]);
  });

  describe("preview", () => {
    useFakeClock();
    const preview = () => screen.queryByRole("dialog");

    it("opens on hover after 400ms, closes on leave and Esc", async () => {
      const { user } = mount(<RefChip view={view("task:3674")} onOpen={() => {}} openHint={() => "Open in Portal ↗"} />);
      const chip = screen.getByRole("button", { name: /^task:3674/ });
      await user.hover(chip);
      await pass(350);
      expect(preview()).toBeNull();
      await pass(100);
      const p = screen.getByRole("dialog", { name: "Preview of task:3674" });
      expect(within(p).getByText("Remove focus ring everywhere")).toBeTruthy();
      expect(within(p).getByText("in progress")).toBeTruthy();
      expect(within(p).getByText("task:3674 · bot:cos")).toBeTruthy();
      expect(within(p).getByText("desktop")).toBeTruthy();
      expect(within(p).getByText("Open in Portal ↗")).toBeTruthy();
      await user.keyboard("{Escape}");
      await pass(50);
      expect(preview()).toBeNull();
      await user.unhover(chip);
      await user.hover(chip);
      await pass(450);
      expect(preview()).toBeTruthy();
      await user.unhover(chip);
      await pass(300);
      expect(preview()).toBeNull();
    });

    it("never opens when the pointer only passes by", async () => {
      const { user } = mount(<RefChip view={view("task:3674")} />);
      await user.hover(screen.getByRole("button"));
      await pass(200);
      await user.unhover(screen.getByRole("button"));
      await pass(1000);
      expect(preview()).toBeNull();
    });

    it("has none for a missing or loading ref", async () => {
      for (const v of [view("task:9999"), refView("doc:a.md", undefined)]) {
        const { user } = mount(<RefChip view={v} />);
        fireEvent.focus(screen.getByRole("button"));
        await user.hover(screen.getByRole("button"));
        await pass(450);
        expect(preview()).toBeNull();
      }
    });
  });
});

describe("RefCard", () => {
  it.each([
    ["task:3674", "Remove focus ring everywhere", "in progress", "task:3674 · bot:cos", "↗"],
    ["routine:14", "oss-pr-intake", "hourly", "OSS PR hourly intake · routine:14 · bot:cos · next in 18m", "↗"],
    [`blob:${SHA}`, "62-image.png", "18.4 KB", "image/png · 18.4 KB · 914d6d90…b907", "Open"],
    ["doc:team/brand.md", "Brand Guide", "v4c1e0a9", "Quiet design language and tokens · team/brand.md · 12.1 KB", "↗"],
    ["bot:cos", "cos", "2 running", "bot:cos · active · 4 contexts (2 working)", "↗"],
    ["chat:3", "owner & cos", null, "direct · owner, cos", "Switch →"],
  ])("%s", async (ref, title, note, meta, act) => {
    const onOpen = vi.fn();
    const { user } = mount(<RefCard view={view(ref)} onOpen={onOpen} action={(v) => (v.kind === "chat" ? "Switch →" : v.kind === "blob" ? "Open" : "↗")} />);
    const card = screen.getByRole("button");
    expect(within(card).getByText(title)).toBeTruthy();
    if (note) expect(within(card).getByText(note)).toBeTruthy();
    expect(within(card).getByText(meta)).toBeTruthy();
    expect(within(card).getByText(act)).toBeTruthy();
    await user.click(card);
    expect(onOpen).toHaveBeenCalledWith(ref);
  });

  it("a missing card says so and has no action", () => {
    mount(<RefCard view={view("chat:91")} onOpen={() => {}} />);
    const card = screen.getByRole("button");
    expect(card.textContent).toContain("chat:91");
    expect(card.textContent).toContain("Not found, or you don’t have access to this chat");
    expect(card.textContent).not.toContain("↗");
  });
});

describe("RefDock", () => {
  const all = Object.keys(RESOLVED).map(view);

  it("promotes 1-2 refs to cards", () => {
    mount(<RefDock views={all.slice(0, 2)} onOpen={() => {}} />);
    const dock = screen.getByRole("group", { name: "References" });
    expect(dock.querySelectorAll("[data-kind]").length).toBe(2);
    expect(dock.querySelector("button")!.className).toMatch(/card/);
  });

  it("shows more than two as chips, the first four then +N more", async () => {
    const { user } = mount(<RefDock views={all.slice(0, 7)} onOpen={() => {}} />);
    const dock = screen.getByRole("group", { name: "References" });
    const chips = () => within(dock).getAllByRole("button").filter((b) => b.dataset.kind);
    expect(chips().map((c) => c.dataset.kind)).toEqual(["task", "task", "routine", "blob"]);
    const more = within(dock).getByRole("button", { name: "+3 more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await user.click(more);
    expect(chips()).toHaveLength(7);
    const less = within(dock).getByRole("button", { name: "Show less" });
    expect(less.getAttribute("aria-expanded")).toBe("true");
    await user.click(less);
    expect(chips()).toHaveLength(4);
  });

  it("a chip opens its own ref, also one behind +N more", async () => {
    const onOpen = vi.fn();
    const { user } = mount(<RefDock views={all.slice(0, 7)} onOpen={onOpen} />);
    await user.click(screen.getByRole("button", { name: /^routine:14/ }));
    await user.click(screen.getByRole("button", { name: "+3 more" }));
    await user.click(screen.getByRole("button", { name: /^bot:cos/ }));
    expect(onOpen.mock.calls).toEqual([["routine:14"], ["bot:cos"]]);
  });

  it("shows five chips rather than +1 more", () => {
    mount(<RefDock views={all.slice(0, 5)} />);
    expect(screen.getAllByRole("button")).toHaveLength(5);
  });

  it("renders nothing for no refs", () => {
    const { container } = mount(<RefDock views={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
