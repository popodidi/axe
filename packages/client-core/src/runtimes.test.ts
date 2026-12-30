import { describe, expect, it } from "vitest";
import {
  addChoices,
  display,
  displayNameProblem,
  lastError,
  managedRows,
  methodLabel,
  modelBars,
  money,
  nameList,
  providerLabel,
  quotaBar,
  removeRuntimeAsk,
  removeRuntimeEffect,
  resetsIn,
  runtimeActions,
  type RuntimeReport,
  runtimeRows,
  runtimeUses,
  shortFingerprint,
  stateText,
  usesText,
  windowName,
} from "./runtimes";

const at = (t: number) => `t${t}`;
const harnesses = [
  { harness: "claude-code", display: "Claude" },
  { harness: "codex", display: "Codex" },
  { harness: "antigravity", display: "Antigravity" },
  { harness: "opencode", display: "OpenCode" },
  { harness: "pi", display: "Pi" },
];
const rt = (r: Partial<RuntimeReport>): RuntimeReport => ({ name: "claude-1", harness: "claude-code", state: "ok", ...r });

describe("runtimes view", () => {
  it("names runtimes as people read them", () => {
    expect(display("claude-1")).toBe("Claude 1");
    expect(display("opencode-12")).toBe("Opencode 12");
    expect(display("my_box")).toBe("my_box");
    expect(money(1.837)).toBe("$1.84");
    expect(money(0.001)).toBe("$0");
  });

  it("says out of credit with no end time", () => {
    expect(stateText(rt({ state: "limited", until: 5, out_of_credit: false }), at)).toBe("out until t5");
    expect(stateText(rt({ state: "limited", until: null, out_of_credit: true }), at)).toBe("out of credit");
    expect(stateText(rt({ state: "needs_login", never_logged_in: true }), at)).toBe("not logged in");
    expect(
      stateText(rt({ providers: [{ id: "deepseek", state: "out_of_credit" }, { id: "openrouter", state: "ok" }] }), at),
    ).toBe("working · deepseek out of credit");
    expect(stateText(rt({ providers: [{ id: "deepseek", state: "out_of_credit" }] }), at)).toBe("out of credit");
  });

  it("lists runtimes but not one still waiting for its first login", () => {
    const rows = runtimeRows(
      {
        runtimes: [
          rt({ in_use: 2, meter: "window", quota: { window: "seven_day", utilization: 0.2 } }),
          rt({ name: "claude-2", meter: "spend", state: "limited", out_of_credit: true, healthy: false, spend_7d: 12 }),
          rt({ name: "claude-3", pending: true, state: "needs_login" }),
        ],
        harnesses,
      },
      at,
    );
    expect(rows).toEqual([
      {
        id: "claude-1",
        name: "Claude 1",
        tool: "Claude",
        state: "working",
        bar: {
          window: "Week",
          meter: { text: "20%", share: 0.2, over: false },
          suffix: "used",
          reset: null,
          note: null,
          held: false,
        },
        running: 2,
        attention: false,
      },
      {
        id: "claude-2",
        name: "Claude 2",
        tool: "Claude",
        state: "out of credit",
        bar: {
          window: "This week",
          meter: { text: "$12.00", share: null, over: false },
          suffix: null,
          reset: null,
          note: null,
          held: false,
        },
        running: 0,
        attention: true,
      },
    ]);
  });

  it("offers the actions /runtimes offers for each state", () => {
    const logins = [
      { method: "device", label: "web sign-in" },
      { method: "token", label: "setup-token token" },
    ];
    const acts = (r: Partial<RuntimeReport>, managed = true) => runtimeActions(rt({ logins, ...r }), managed);
    expect(acts({ state: "needs_login" })).toEqual({ install: false, login: "Log in", check: false, retry: false, upgrade: false, remove: true });
    expect(acts({ state: "ok" }).login).toBe("Re-login");
    // Only a working CLI is upgraded (the Nodes view's Runtimes tab).
    expect(acts({ state: "ok" }).upgrade).toBe(true);
    expect(acts({ state: "ok", pending: true }).upgrade).toBe(false);
    expect(acts({ state: "not_installed" })).toMatchObject({ install: true, login: null });
    expect(acts({ state: "installing" })).toMatchObject({ install: false, login: null });
    expect(acts({ state: "degraded" }).retry).toBe(true);
    expect(acts({ state: "limited" }).retry).toBe(true);
    // Out of credit: Check, not Retry.
    expect(acts({ state: "limited", out_of_credit: true })).toMatchObject({ check: true, retry: false });
    // A per-provider runtime logs in with a provider's key, then adds more.
    const login_providers = [{ id: "deepseek", label: "DeepSeek" }];
    expect(acts({ state: "needs_login", logins: [], login_providers }).login).toBe("Log in");
    expect(acts({ state: "ok", logins: [], login_providers }).login).toBe("Add provider");
    // No login at all, or an unmanaged node: no actions.
    expect(acts({ state: "needs_login", logins: [] }).login).toBe(null);
    expect(acts({ state: "degraded" }, false)).toEqual({ install: false, login: null, check: false, retry: false, upgrade: false, remove: false });
  });

  it("adds every harness the server lists, noting a missing CLI", () => {
    expect(addChoices({ harnesses, not_installed: ["pi"] })).toEqual([
      { value: "claude-code", display: "Claude", label: "Claude" },
      { value: "codex", display: "Codex", label: "Codex" },
      { value: "antigravity", display: "Antigravity", label: "Antigravity" },
      { value: "opencode", display: "OpenCode", label: "OpenCode" },
      { value: "pi", display: "Pi", label: "Pi (installs the CLI)" },
    ]);
    // An older server lists none: no add control rather than a guess.
    expect(addChoices({})).toEqual([]);
    expect(providerLabel({ id: "openrouter", label: "OpenRouter" })).toBe("OpenRouter");
    expect(providerLabel({ id: "other", label: "Other", custom: true })).toBe("Other…");
  });

  it("labels login methods as the Telegram buttons do", () => {
    expect(methodLabel({ method: "device", label: "web sign-in" })).toBe("Sign in on web");
    expect(methodLabel({ method: "device", label: "device code" })).toBe("Device code");
    expect(methodLabel({ method: "device", label: "Google sign-in" })).toBe("Google sign-in");
    expect(methodLabel({ method: "token", label: "setup-token token" })).toBe("Paste token");
    expect(methodLabel({ method: "api_key", label: "API key" })).toBe("Paste API key");
  });

  it("lists pending runtimes with their last error", () => {
    const rows = managedRows({
      managed: true,
      runtimes: [
        rt({ name: "codex-1", harness: "codex", state: "needs_login", pending: true, never_logged_in: true }),
        rt({ state: "degraded", until: 9, last_failure: { class: "overloaded", at: 7 } }),
        rt({ name: "claude-2", state: "not_installed", install: "claude is not on PATH" }),
        rt({ name: "pi-1", harness: "pi", state: "needs_login", pending: true }),
      ],
      harnesses,
    }, at);
    expect(rows.map((r) => [r.name, r.state, r.error])).toEqual([
      ["Codex 1", "waiting for its first login", null],
      ["Claude 1", "failing until t9", "overloaded (t7)"],
      ["Claude 2", "CLI not installed", "claude is not on PATH"],
      ["Pi 1", "waiting for its first login", null],
    ]);
    expect(rows.map((r) => r.tool)).toEqual(["Codex", "Claude", "Claude", "Pi"]);
    expect(rows.map((r) => r.bar)).toEqual([null, null, null, null]);
    expect(lastError(rt({ state: "ok", last_failure: { class: "overloaded", at: 7 } }), at)).toBe(null);
  });

  it("keeps a model warning, hold and reset separate from the account", () => {
    const limit = { model: "Fable", utilization: 0.99, held: false, resets_at: 200 };
    const report = rt({ model_limits: [limit], quota: { window: "seven_day", utilization: 0.35 } });
    expect(modelBars(report, at, 10)?.[0]).toMatchObject({ held: false, note: "resets t200", meter: { text: "99%" } });
    limit.held = true;
    expect(modelBars(report, at, 10)?.[0]).toMatchObject({ held: true, note: "out until t200" });
    expect(runtimeActions(report, true, 10).retry).toBe(true);
    expect(modelBars(report, at, 201)?.[0].held).toBe(false);
    expect(runtimeActions(report, true, 201).retry).toBe(false);
    expect(quotaBar(report, at)?.meter.text).toBe("35%");
  });

  it("draws the quota as a bar with its reset where the harness reports one", () => {
    const week = { window: "seven_day", utilization: 0.47, resets_at: 9 };
    const bar = (r: Partial<RuntimeReport>, now = 0) => quotaBar(rt(r), at, now);
    expect(bar({ meter: "window", quota: week })).toEqual({
      window: "Week",
      meter: { text: "47%", share: 0.47, over: false },
      suffix: "used",
      reset: 9,
      note: "resets in 1m · t9",
      held: false,
    });
    // The default meter of Claude is its window; a reset already past drops the span.
    expect(bar({ quota: week }, 60)?.note).toBe("resets t9");
    expect(bar({ meter: "window", quota: { ...week, resets_at: null } })?.note).toBe(null);
    // Milliseconds in the stream read as seconds.
    expect(bar({ quota: { ...week, resets_at: 1_800_000_000_000 } })?.reset).toBe(1_800_000_000);
    // The five-hour window is a bar too, named as such.
    expect(bar({ quota: { window: "five_hour", utilization: 0.9, resets_at: 3600 } })).toMatchObject({
      window: "5-hour",
      meter: { text: "90%", share: 0.9 },
      note: "resets in 1h · t3600",
    });
    // Over the limit fills the bar in danger; never past full.
    expect(bar({ quota: { ...week, utilization: 1.2 } })?.meter).toEqual({ text: "120%", share: 1, over: true });
    // Held: the window refused a run, so the bar is full until it resets.
    const held = { window: "seven_day", utilization: 0.97, resets_at: 7200, status: "rejected" };
    expect(bar({ state: "limited", healthy: false, until: 7200, quota: held })).toEqual({
      window: "Week",
      meter: { text: "100%", share: 1, over: true },
      suffix: "used · limit reached",
      reset: 7200,
      note: "resets in 2h · t7200",
      held: true,
    });
    expect(bar({ state: "limited", healthy: false, until: 50, quota: { ...week, resets_at: null } })?.reset).toBe(50);
    // A failing or logged-out runtime's last report is not current: no bar.
    expect(bar({ state: "needs_login", healthy: false, quota: week })).toBe(null);
    expect(bar({ state: "limited", healthy: false, out_of_credit: true, quota: week })).toBe(null);
    // Spend has no limit: the amount alone; none reported: `–`.
    expect(bar({ meter: "spend", spend_7d: 1.2, quota: week })).toMatchObject({
      window: "This week",
      meter: { text: "$1.20", share: null },
    });
    expect(bar({ name: "codex-1", harness: "codex", meter: "none" })).toBe(null);
    // Codex and Antigravity report windows too; a group names its models.
    expect(bar({ name: "codex-1", harness: "codex" })).toBe(null);
    expect(bar({ name: "codex-1", harness: "codex", quota: { ...week, window: "five_hour" } })?.window).toBe("5-hour");
    expect(
      bar({ name: "antigravity-1", harness: "antigravity", quota: { ...week, group: "Gemini Models" } })?.window,
    ).toBe("Week · Gemini Models");
  });

  it("names quota windows and spans to a reset", () => {
    expect(["seven_day", "seven_day_opus", "five_hour", "overage_x"].map(windowName)).toEqual([
      "Week",
      "Week (Opus)",
      "5-hour",
      "overage x",
    ]);
    expect([0, 59, 61, 3600, 3660 + 59, 86400, 86400 * 2 + 3600 * 4 + 5].map(resetsIn)).toEqual([
      "in 0m",
      "in 1m",
      "in 2m",
      "in 1h",
      "in 1h 2m",
      "in 1d",
      "in 2d 4h",
    ]);
  });

  it("checks a display name and asks before a removal", () => {
    expect(displayNameProblem("")).toBeNull();
    expect(displayNameProblem("   ")).toBe("Enter a name or leave the field empty.");
    expect(displayNameProblem("é".repeat(80))).toBeNull();
    expect(displayNameProblem("x".repeat(81))).toBe("Use at most 80 characters.");
    expect(removeRuntimeAsk({ name: "claude-1" })).toMatchObject({ title: "Remove Claude 1?", confirm: "Remove Claude 1" });
    expect(removeRuntimeAsk({ name: "claude-1", display_name: "Main" })).toMatchObject({ title: "Remove Main?", confirm: "Remove" });
    expect(removeRuntimeAsk({ name: "claude-1", display_name: "Main" }).description).toMatch(/^Runtime ID claude-1\. Deletes/);
  });
});

describe("key fingerprints", () => {
  it("shortens a fingerprint for a group heading", () => {
    expect(shortFingerprint("SHA256:171b 9d5f 2429 4445 fba9 0e53 3b44 a331")).toBe("171b 9d5f…a331");
    expect(shortFingerprint("SHA256:ab12cd34")).toBe("ab12cd34");
    expect(shortFingerprint(null)).toBe(null);
  });
});

describe("who a runtime serves", () => {
  it("reads the report's uses", () => {
    expect(runtimeUses({ uses: ["primary of a, b", "backup of c", "fallback of d", "tasks", "something new"] })).toEqual({ primary: ["a", "b"], backup: ["c"], fallback: ["d"], tasks: true });
    expect(runtimeUses({})).toEqual({ primary: [], backup: [], fallback: [], tasks: false });
    expect(usesText({ uses: ["primary of a, b", "backup of c"] })).toBe("2 bots");
    expect(usesText({ uses: ["backup of c"] })).toBe("backup of 1 bot");
    expect(usesText({ uses: ["fallback of c, d"] })).toBe("fallback of 2 bots");
    expect(usesText({ uses: ["tasks"] })).toBeNull();
  });

  it("lists names as a sentence does", () => {
    expect([nameList([]), nameList(["a"]), nameList(["a", "b"]), nameList(["a", "b", "c"]), nameList(["a", "b", "c", "d"])]).toEqual(["", "a", "a and b", "a, b and c", "a, b and 2 more"]);
  });

  it("says what a removal stops, every bot by name", () => {
    const text = removeRuntimeEffect(rt({ uses: ["primary of a, b, c, d", "backup of e", "tasks"] }), "office-mini");
    expect(text).toBe("Its login stored on office-mini is deleted and cannot be brought back. a, b, c and d run on it and stop answering unless a backup takes over. e loses its backup. Tasks no longer run on it. Conversations that ran on it start fresh elsewhere.");
    expect(removeRuntimeEffect(rt({ default_login: true }), "office-mini")).toBe("The keys stored for it on office-mini are deleted and cannot be brought back. The tool's own login on that machine stays. Conversations that ran on it start fresh elsewhere.");
  });
});
