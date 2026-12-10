import { describe, expect, it } from "vitest";
import {
  addChoices,
  display,
  lastError,
  managedRows,
  meterText,
  quotaText,
  methodLabel,
  money,
  providerLabel,
  runtimeActions,
  runtimeRows,
  sealedFor,
  stateText,
  type RuntimeReport,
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

  it("shows one meter per runtime: week, spend or none", () => {
    const week = { window: "seven_day", utilization: 0.2 };
    // A Claude subscription: its week, as before (also from an older node).
    expect(meterText(rt({ meter: "window", quota: week }))).toBe("20% of week");
    expect(meterText(rt({ quota: week }))).toBe("20% of week");
    // A key runtime: the week's spend, never the window.
    expect(meterText(rt({ meter: "spend", spend_7d: 1.837, quota: week }))).toBe("$1.84 this week");
    expect(meterText(rt({ meter: "spend" }))).toBe("$0 this week");
    // Codex: nothing.
    expect(meterText(rt({ name: "codex-1", harness: "codex", meter: "none" }))).toBe("–");
    expect(meterText(rt({ harness: "codex" }))).toBe("–");
    // A five-hour window or a down runtime shows no week.
    expect(meterText(rt({ meter: "window", quota: { window: "five_hour", utilization: 0.9 } }))).toBe("–");
    expect(meterText(rt({ meter: "window", state: "limited", healthy: false, quota: week }))).toBe("–");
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
      { name: "Claude 1", tool: "Claude", state: "working", meter: "20% of week", running: 2, attention: false },
      { name: "Claude 2", tool: "Claude", state: "out of credit", meter: "$12.00 this week", running: 0, attention: true },
    ]);
  });

  it("offers the actions /runtimes offers for each state", () => {
    const logins = [
      { method: "device", label: "web sign-in" },
      { method: "token", label: "setup-token token" },
    ];
    const acts = (r: Partial<RuntimeReport>, managed = true) => runtimeActions(rt({ logins, ...r }), managed);
    expect(acts({ state: "needs_login" })).toEqual({ install: false, login: "Log in", check: false, retry: false, remove: true });
    expect(acts({ state: "ok" }).login).toBe("Re-login");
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
    expect(acts({ state: "degraded" }, false)).toEqual({ install: false, login: null, check: false, retry: false, remove: false });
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
    expect(rows.map((r) => r.quota)).toEqual(["–", "–", "–", "–"]);
    expect(lastError(rt({ state: "ok", last_failure: { class: "overloaded", at: 7 } }), at)).toBe(null);
  });

  it("shows the quota with its reset where the harness reports one", () => {
    const week = { window: "seven_day", utilization: 0.47, resets_at: 9 };
    expect(quotaText(rt({ meter: "window", quota: week }), at)).toBe("47% of week · resets t9");
    expect(quotaText(rt({ meter: "window", quota: { ...week, resets_at: null } }), at)).toBe("47% of week");
    expect(quotaText(rt({ meter: "spend", spend_7d: 1.2, quota: week }), at)).toBe("$1.20 this week");
    expect(quotaText(rt({ name: "codex-1", harness: "codex", meter: "none" }), at)).toBe("–");
  });

  it("takes only a sealed reply to the open form", () => {
    expect(sealedFor("  sealed.v1.ab12.QUJD\n", "ab12")).toBe("sealed.v1.ab12.QUJD");
    expect(sealedFor("sealed.v1.ff00.QUJD", "ab12")).toBe(null);
    expect(sealedFor("sk-plain-secret", "ab12")).toBe(null);
    expect(sealedFor("sealed.v1.ab12.QU JD", "ab12")).toBe(null);
  });
});
