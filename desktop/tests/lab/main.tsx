// The browser lab: the real renderer (canvas + HUD + ChatSurface) on a
// mock `window.axe` (src/test/mock-api.ts), for the Playwright checks of
// what needs a real browser (container queries, focus, reduced motion).
// `?state=d`: onboarding State (d), bots on the server but no chat yet.
// `?state=setup`: no bot and no node online yet (a remote server; the
// spec connects one through `window.lab.api`), then the first run in the
// chat card, with a mock node that signs forms and opens sealed replies.
// `?state=first`: the first run over the window, "This Mac" as Main starts
// it, with ChatGPT's program not installed yet.
// `?state=many`: 240 more chats (direct, threads, bot-to-bot) with long
// titles and bot names, by staggered activity, and bots with no chat: the
// ⌘K switcher's paging and one-line rows.
// `?state=forms`: sealed form cards in chat (see below).
// `?state=history`: cos's greeting has a thread, and 240 newer messages
// put it far past the latest page (Show in chat loads older history).
// `?state=replies`: quote replies (task 3821) in cos's chat: the owner and
// cos discuss several things, cos answers earlier messages with `reply_to`
// (one long, one a file, one deleted since), and the owner replies too.
// `?state=multinode`: the multi-node contract's screens: a local profile
// whose node has no signed-in runtime (the HUD's banner), and a remote
// profile whose node enrolled as `macbook-pro-2`.
import "@axe-os/ui/styles/brand-tokens.css";
import "@axe-os/ui/styles/accent-tokens.css";
import "@axe-os/ui/styles/app-tokens.css";
import "../../src/renderer/styles/desktop-tokens.css";
import "./button-variants.css";
import { createRoot } from "react-dom/client";
import { App } from "../../src/renderer/app";
import { createHud } from "../../src/renderer/hud-store";
import { createWorkspaceStore } from "../../src/renderer/workspace-store";
import type { Field } from "@axe/sealed-form";
import { MockApi, botOf, chatOf, fakeRecorder, runtimeOf } from "../../src/test/mock-api";
import { seedRuns } from "./runs";

const state = new URLSearchParams(location.search).get("state");
const api = new MockApi(new Map(), state !== "d" && state !== "setup" && state !== "first");
if (state === "d") api.bots = [botOf("cos"), botOf("axe-os", { agent: "codex-1" }), botOf("ops", { state: "paused" }), botOf("old", { archived: true })];
if (state === "setup") {
  api.setProfiles({
    profiles: [{ id: "remote", name: "axe.example.com", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} }],
    activation: { activeId: "remote", phase: "ready", server: "remote", node: "off" },
  });
  api.setConn({ host: "axe.example.com" });
  api.nodes = [];
  api.runtimes = [];
  api.notInstalled = new Set(["opencode"]);
}
if (state === "many") {
  const at = (i: number) => new Date(Date.parse("2026-12-14T00:00:00Z") + i * 60_000).toISOString().replace(".000Z", "Z");
  const name = (i: number) => (i % 3 === 0 ? `research-assistant-for-quarterly-planning-and-hiring-${i}` : `bot-${i}`);
  for (let i = 4; i < 244; i++) {
    const kind = i % 5;
    const id = i;
    if (kind === 0 && i > 4)
      api.chats.push(chatOf(id, ["owner", `bot:${name(i - 2)}`], { kind: "thread", parent_chat_id: i - 2, root_message_id: 1, last_message: 1, title: `Follow-up on the deploy plan for the staging cluster, the database migration window and the rollback checklist #${i}`, updated_at: at(i) }));
    else if (kind === 4) api.chats.push(chatOf(id, [`bot:${name(i)}`, `bot:${name(i + 7)}`], { updated_at: at(i) }));
    else api.chats.push(chatOf(id, ["owner", `bot:${name(i)}`], { updated_at: at(i) }));
    api.messages.set(id, []);
  }
  api.bots.push(botOf("night-shift-incident-responder-with-a-very-long-name"), botOf("tn"));
}
if (state === "first") {
  api.runtimes = [];
  api.notInstalled = new Set(["codex"]);
  void api.noProfiles().startSetup();
}
if (state === "multinode") {
  api.runtimes = [runtimeOf("claude-code", "claude-1", false)];
  const cloud = api.enroll("https://changhao.axe-os.app");
  api.setProfiles({
    profiles: [
      ...api.profiles.profiles,
      { id: "axe-cloud", name: "Axe Cloud", server: { mode: "remote", url: "https://changhao.axe-os.app", hasKey: true }, node: { enabled: true, dir: "/Users/me/Library/Application Support/Axe Desktop/profiles/axe-cloud/node", hasKey: false, enrollment: cloud }, client: {} },
    ],
    activation: { ...api.profiles.activation, node: "running" },
  });
}
// `?state=forms`: sealed form cards in cos's chat, one per state (open,
// many fields behind Fill form, delivered, expired, forged), and one in the
// read-only bot-to-bot chat; `&only=<state>` keeps one of them.
if (state === "forms") {
  const only = new URLSearchParams(location.search).get("only");
  api.messages.set(1, []);
  api.messages.set(3, []);
  const fields: Field[] = [
    { name: "token", label: "API token", type: "secret", required: true, check: { chars: "nospace" } },
    { name: "cert", label: "Signing certificate", type: "file", required: true, max: 64 * 1024 },
    { name: "note", type: "text" },
  ];
  const many: Field[] = ["key_id", "issuer_id", "team_id", "bundle_id", "profile", "p8_key"].map((name, i) => ({ name, type: i === 5 ? "file" : "code", required: true }));
  const want = (s: string) => !only || only === s;
  if (want("delivered")) await api.askForm(1, "bot:cos", fields.slice(0, 1), { purpose: "Staging DB password", state: "delivered" });
  if (want("expired")) await api.askForm(1, "bot:cos", fields.slice(0, 1), { purpose: "Deploy token", expiresIn: -5 * 60_000, state: "expired" });
  if (want("invalid")) await api.askForm(1, "bot:cos", fields.slice(0, 1), { purpose: "Forged form", forge: true });
  if (want("many")) await api.askForm(1, "bot:cos", many, { purpose: "App Store Connect API" });
  if (want("open")) await api.askForm(1, "bot:cos", fields, { purpose: "Apple signing certificate" });
  if (want("readonly")) await api.askForm(3, "bot:cos", fields.slice(0, 2), { purpose: "Token for ops" });
}
if (state === "history") {
  const hello = api.messages.get(1)![0]!;
  await api.openThread(1, hello.id);
  const t = api.chats.find((c) => c.kind === "thread")!;
  t.title = "Hello, I am cos";
  api.say(t.id, "owner", "What is task:42 waiting on?");
  api.say(t.id, "bot:cos", "Review of the chat refs build.");
  api.chats.find((c) => c.id === 1)!.thread_summary = { total: 1, unread: 0, working: 0 };
  for (let i = 0; i < 240; i++) api.say(1, i % 3 ? "bot:cos" : "owner", `Status note ${i}: the nightly build and its checks.`);
}
// `?state=buttons`: bot buttons (task 3755) in cos's chat: the owner's
// example (text, OK/Changes, a task card and a doc card), 3 and 5 buttons
// with long labels, a message whose press the server already recorded
// (decided), and buttons in the read-only bot-to-bot chat. `&variant=b|c`
// shows a proposal that did not ship (button-variants.css).
if (state === "buttons") {
  const variant = new URLSearchParams(location.search).get("variant");
  if (variant) document.documentElement.dataset.buttons = variant;
  api.messages.set(1, []);
  api.messages.set(3, []);
  const DOC = "doc:team/design/data-hub.md";
  api.refs.set("task:3730", { ref: "task:3730", kind: "task", id: "3730", found: true, title: "Design: axe data hub for Desktop presence and portal", state: "escalated", owner: "bot:axe-os" });
  api.refs.set(DOC, { ref: DOC, kind: "doc", id: DOC.slice(4), found: true, title: "Axe Data Hub for Desktop (and Web Portal)", version: "0e0f9b6", description: "Rev 2: centralized client-side store for chats, presence and refs" });
  api.say(1, "bot:cos", "The design is ready: two options, A keeps the hub in Main, B moves it to the renderer.\n\nOK means A, and I queue the build PRs (chats first).", {
    refs: ["task:3730", DOC],
    buttons: [["OK", "ok:3730"], ["Changes", "changes:3730"]],
  });
  api.say(1, "bot:cos", "Deploy window for the staging cluster tonight?", {
    buttons: [["Ship tonight at 22:00", "ship"], ["Wait for the database migration review and the rollback checklist", "wait"], ["Skip", "skip"]],
  });
  api.say(1, "bot:cos", "Pick the release channel for this Mac.", {
    buttons: [["Edge", "edge"], ["Beta", "beta"], ["Stable", "stable"], ["Pin current", "pin"], ["Ask me later", "later"]],
  });
  const asked = api.say(1, "bot:cos", "Merge PR 512 now that CI is green? See task:42.", { refs: ["task:42"], buttons: [["Merge", "merge"], ["Hold", "hold"]] });
  api.say(1, "owner", "hold", { kind: "button", flags: { press: { message: asked.id, data: "hold", label: "Hold" } } });
  api.say(3, "bot:cos", "ops, restart the runner?", { buttons: [["Restart", "restart"], ["Leave it", "leave"]] });
}
if (state === "replies") {
  api.messages.set(1, []);
  const say = (sender: string, text: string, o: Parameters<typeof api.say>[3] = {}) => api.say(1, sender, text, o);
  const deploy = say("owner", "Three things today: the staging deploy, the flaky metrics test, and the release notes for 0.13.");
  const shot = say("owner", "", { attachments: [{ sha256: "a".repeat(64), name: "release-notes-0.13.md", mime: "text/markdown", size: 4200 }] });
  const flaky = say("owner", "The metrics test failed twice on main this morning; the healthz probe timed out after the server restarted under load, which looks like the same race we saw last week in server.rs.");
  const gone = say("owner", "Also, can you rename the runner?");
  say("bot:cos", "Staging deploy is green: 4fadc8b is live and the node followed in about three minutes.", { replyTo: deploy.id });
  say("bot:cos", "Same race: the probe starts before the listener binds. I will add a readiness wait and rerun it ten times.", { replyTo: flaky.id });
  say("bot:cos", "The notes read well; I would move the Desktop section first.", { replyTo: shot.id });
  say("bot:cos", "Which runner did you mean?", { replyTo: gone.id });
  gone.flags = { deleted: true };
  gone.text = "";
  say("owner", "Great, thanks.", { replyTo: deploy.id + 4 });
}
if (state === "long") {
  api.messages.set(1, []);
  api.say(1, "owner", "Can you summarize the synthetic canary handoff and rollback checks?");
  const sections = Array.from(
    { length: 12 },
    (_, i) =>
      `### Step ${i + 1}: Canary verification\nChecked synthetic region ${i + 1} latency, error budget and rollout hooks. See [runbook](https://example.com/runbook/${i + 1}) for details.`,
  ).join("\n\n");
  const code = [
    "```ts",
    "export function rolloutGate(errorRate: number, p99Ms: number) {",
    "  return errorRate < 0.005 && p99Ms < 250;",
    "}",
    "```",
  ].join("\n");
  api.say(1, "bot:cos", `Here is the full synthetic release handoff:\n\n${sections}\n\n${code}\n\nAll gates are green for promotion.`, {
    refs: ["task:42"],
    buttons: [
      ["Promote", "promote"],
      ["Hold", "hold"],
    ],
    attachments: [{ sha256: "c".repeat(64), name: "canary-metrics.json", mime: "application/json", size: 4096 }],
  });
  api.say(
    1,
    "owner",
    Array.from(
      { length: 16 },
      (_, i) => `Owner checklist item ${i + 1}: confirmed dashboard metrics, alert silence window, and post-deploy smoke test.`,
    ).join("\n\n"),
  );
}
if (state === "canvas") {
  api.workspaceStorageKey = "axe-lab-workspace-v1";
  const BLOB_A = "a".repeat(64);
  const BLOB_B = "b".repeat(64);
  api.messages.set(1, []);
  api.refs.set("doc:guides/release-checklist.md", {
    ref: "doc:guides/release-checklist.md",
    kind: "doc",
    id: "guides/release-checklist.md",
    found: true,
    title: "Release Checklist",
    version: "a1b2c3d4e5f6",
    description: "Synthetic release checklist for canvas verification",
  });
  api.refs.set("doc:guides/architecture.md", {
    ref: "doc:guides/architecture.md",
    kind: "doc",
    id: "guides/architecture.md",
    found: true,
    title: "Architecture Overview",
    version: "f6e5d4c3b2a1",
    description: "Synthetic architecture notes",
  });
  api.refs.set("task:4101", {
    ref: "task:4101",
    kind: "task",
    id: "4101",
    found: true,
    title: "Verify canary rollout pipeline",
    state: "in_progress",
    owner: "bot:cos",
  });
  api.refs.set("task:4102", {
    ref: "task:4102",
    kind: "task",
    id: "4102",
    found: true,
    title: "Review staging alert thresholds",
    state: "escalated",
    owner: "bot:ops",
  });
  api.refs.set(`blob:${BLOB_A}`, {
    ref: `blob:${BLOB_A}`,
    kind: "blob",
    id: BLOB_A,
    found: true,
    title: "canary-summary.txt",
    mime: "text/plain",
    size: 512,
  });

  api.docs.set("guides/release-checklist.md", {
    path: "guides/release-checklist.md",
    version: "a1b2c3d4e5f60000000000000000000000000000",
    kind: "file",
    updated_at: "2026-12-18T08:00:00Z",
    content: [
      "---",
      "title: Release Checklist",
      "owner: bot:cos",
      "---",
      "",
      "# Release Checklist",
      "",
      "Synthetic release guide for testing Canvas v1. Jump to [Rollback Steps](#rollback-steps) or inspect [Architecture](/d/guides/architecture.md) and [Task #4102](/tasks/4102).",
      "",
      "## Pre-Flight Checks",
      "Confirm all unit and browser checks pass on the candidate commit. Verify build reproducibility, artifact digests, and zero unexpected schema drift before opening the staging gate.",
      "",
      "| Stage | Region | Target p99 (ms) | Error Budget | Owner | Status |",
      "| --- | --- | ---: | ---: | --- | --- |",
      "| Build & Lint | ci-linux-x64 | 180 | 0.00% | bot:cos | Verified |",
      "| Canary 10% | synthetic-us-west | 42 | 0.01% | bot:ops | Active |",
      "| Canary 50% | synthetic-eu-central | 48 | 0.02% | bot:ops | Queued |",
      "| Production 100% | global-edge | 55 | 0.05% | bot:cos | Pending |",
      "",
      "> [!WARNING]",
      "> Hold the rollout if p99 stays above 250 ms for two windows in a row.",
      "",
      "## Canary Verification",
      "Inspect [canary-summary.txt](/b/" + BLOB_A + "/canary-summary.txt) before promoting. Compare latency histograms and saturation curves against the prior baseline.",
      "",
      "```ts",
      "export function evaluateCanaryGate(samples: ReadonlyArray<{ p99Ms: number; errorRate: number }>): boolean {",
      "  return samples.every((sample) => sample.p99Ms <= 250 && sample.errorRate <= 0.005);",
      "}",
      "```",
      "",
      "![Synthetic rollout chart](/b/" + BLOB_B + "/synthetic-chart.svg)",
      "",
      "## Traffic Shift",
      "Move synthetic staging traffic gradually from 10% to 100%. Hold each weight step for at least fifteen minutes while watching p95/p99 tail latency, memory headroom, and background worker queue depth.",
      "",
      "Additional operational notes for long-document scroll verification: confirm that every pane retains its scroll offset across layout mode transitions, split resizes, and theme switches without losing active selections or inspector state.",
      "",
      "## Post-Deploy Audit",
      "Record the exact merge SHA, green workflow run IDs, and verified edge update manifest checksums in the release log. Archive synthetic verification captures for review.",
      "",
      "## Rollback Steps",
      "Revert to the prior verified tag if synthetic latency crosses budget. Restore the last known-good manifest and verify health checks return green across all regions.",
    ].join("\n"),
  });
  api.docLogs.set("guides/release-checklist.md", [
    { version: "a1b2c3d4e5f60000000000000000000000000000", at: "2026-12-18T08:00:00Z", author: "bot:cos", message: "Add rollback section" },
    { version: "00112233445566778899aabbccddeeff00112233", at: "2026-12-17T18:00:00Z", author: "owner", message: "Initial checklist" },
  ]);
  api.docComments.set("guides/release-checklist.md", {
    comments: [
      {
        id: 1,
        path: "guides/release-checklist.md",
        version: "a1b2c3d4e5f60000000000000000000000000000",
        kind: "general",
        anchor: {},
        replies: [],
        state: "open",
        author: "bot:ops",
        body: "Canary latency threshold looks good.",
        updated_at: "2026-12-18T08:15:00Z",
        created_at: "2026-12-18T08:15:00Z",
      },
    ],
  });
  api.docs.set("guides/architecture.md", {
    path: "guides/architecture.md",
    version: "f6e5d4c3b2a10000000000000000000000000000",
    kind: "file",
    updated_at: "2026-12-18T07:30:00Z",
    content: [
      "# Architecture Overview",
      "",
      "## Data Hub",
      "Single normalized store with view deduplication.",
      "",
      "## Canvas Contract",
      "Unified `canvas.widget.v1` schema for all bundled presets.",
      "",
      "## Link Routing",
      "See [Task #4101](/tasks/4101) or [Release Checklist](/d/guides/release-checklist.md).",
      "",
      "## Security",
      "Unsafe protocols are denied at the central router.",
    ].join("\n"),
  });
  api.blobMetas.set(BLOB_A, { sha256: BLOB_A, name: "canary-summary.txt", content_type: "text/plain", size: 128 });
  api.blobMetas.set(BLOB_B, { sha256: BLOB_B, name: "synthetic-chart.svg", content_type: "image/svg+xml", size: 256 });
  api.blobs.set(BLOB_A, new TextEncoder().encode("synthetic canary status: PASS\np99_ms: 42\nerror_rate: 0.0001\n"));
  api.blobs.set(
    BLOB_B,
    new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#2a2a2a"/><text x="20" y="65" fill="#e5e5e5" font-size="16">Synthetic Blob Preview</text></svg>'),
  );
  api.tasks.set(4101, {
    id: 4101,
    title: "Verify canary rollout pipeline",
    detail: "Check [Release Checklist](/d/guides/release-checklist.md) and [Architecture](/d/guides/architecture.md).",
    state: "in_progress",
    agent: "antigravity-1",
    claimed_by: "node-1",
    runs: 2,
    created_at: "2026-12-18T07:00:00Z",
    updated_at: "2026-12-18T08:10:00Z",
    not_before: null,
    status: "running",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
    owner: "bot:cos",
    repos: ["axe"],
    labels: ["axe-desktop", "canary"],
  });
  api.taskEvents.set(4101, [
    { id: 1, task_id: 4101, at: "2026-12-18T08:05:00Z", actor: "bot:cos", session: null, kind: "note", from_value: null, to_value: null, body: "Started synthetic verification." },
    { id: 2, task_id: 4101, at: "2026-12-18T08:08:00Z", actor: "bot:cos", session: null, kind: "artifact", from_value: null, to_value: null, body: `doc:guides/release-checklist.md` },
    {
      id: 4,
      task_id: 4101,
      at: "2026-12-18T08:06:00Z",
      actor: "dispatcher",
      session: null,
      kind: "run_start",
      from_value: null,
      to_value: null,
      body: JSON.stringify({ agent: "claude-1", harness: "claude-code", use: "claude-code:claude-sonnet-4-6:medium", log: "/tmp/synthetic/4101-2.log" }),
    },
  ]);
  const run4101Done = {
    id: 501,
    task_id: 4101,
    agent: "claude-1",
    mode: "fresh",
    session_id: "sess-syn-501",
    claim: "dispatch:syn-501",
    started_at: "2026-12-18T08:01:00Z",
    ended_at: "2026-12-18T08:03:20Z",
    exit_code: null,
    end_reason: "drain",
    log_path: "/tmp/synthetic/4101-1.log",
    last_activity_at: "2026-12-18T08:03:18Z",
    current_activity: "Interrupted by rollout drain",
    live: false,
  };
  const run4101Latest = {
    id: 502,
    task_id: 4101,
    agent: "claude-1",
    mode: "resume",
    session_id: "sess-syn-501",
    claim: "dispatch:syn-502",
    started_at: "2026-12-18T08:06:00Z",
    ended_at: "2026-12-18T08:09:42Z",
    exit_code: 0,
    end_reason: "exit",
    log_path: "/tmp/synthetic/4101-2.log",
    last_activity_at: "2026-12-18T08:09:40Z",
    current_activity: "Verified synthetic release checklist",
    live: false,
  };
  api.taskRuns.set(4101, [run4101Latest, run4101Done]);
  const traceInit = JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-6", claude_code_version: "1.0.5" });
  const traceOlder = [
    { start: 0, end: 120, text: traceInit, fragment: false, at: Date.parse("2026-12-18T08:06:01Z") },
    {
      start: 120,
      end: 260,
      text: JSON.stringify({ type: "user", message: { content: "Verify the synthetic release checklist and confirm all gates pass." } }),
      fragment: false,
      at: Date.parse("2026-12-18T08:06:02Z"),
    },
  ];
  const traceTail = [
    {
      start: 260,
      end: 520,
      text: JSON.stringify({
        type: "assistant",
        message: {
          id: "syn-msg-1",
          content: [
            { type: "thinking", thinking: "Reviewing the synthetic checklist before running tests.", signature: "SYNTHETIC_REDACTED_SIGNATURE" },
            { type: "text", text: "Running the synthetic verification suite for task **#4101**." },
            { type: "tool_use", id: "syn-tool-1", name: "Bash", input: { command: "npm test -w desktop" } },
          ],
        },
      }),
      fragment: false,
      at: Date.parse("2026-12-18T08:06:15Z"),
    },
    {
      start: 520,
      end: 700,
      text: JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "syn-tool-1", content: "All 42 synthetic checks passed.", is_error: false }] },
      }),
      fragment: false,
      at: Date.parse("2026-12-18T08:06:42Z"),
    },
    {
      start: 700,
      end: 900,
      text: JSON.stringify({
        type: "assistant",
        message: { id: "syn-msg-2", content: [{ type: "text", text: "All verification checks are green and ready for merge." }] },
      }),
      fragment: false,
      at: Date.parse("2026-12-18T08:09:38Z"),
    },
  ];
  api.runLogs.set("task:502", (q) => {
    if (q?.before === 260) {
      return {
        ok: true,
        value: {
          run: run4101Latest,
          page: { generation: "g-syn", start: 0, end: 260, size: 900, lines: traceOlder },
          log_complete: true,
        },
      };
    }
    return {
      ok: true,
      value: {
        run: run4101Latest,
        page: { generation: "g-syn", start: 260, end: 900, size: 900, lines: traceTail },
        log_complete: true,
      },
    };
  });
  api.runMetas.set("task:502", {
    run: { id: 502, dispatcher: "node-synthetic-1" },
    start: { runtime: "claude-1", harness: "claude-code", use: "claude-code:claude-sonnet-4-6:medium", rule: "rule:synthetic", worktree: "/tmp/synthetic/task-4101" },
    usage: { status: "ok", turns: 3, models: [{ model: "claude-sonnet-4-6", input: 1450, output: 420, cache_read: 800, cache_write: 0, cost: 0.05 }] },
    files: {
      first_line: traceInit,
      times: true,
      prompt: { text: "Verify the synthetic release checklist.", bytes: 39 },
      system_prompt: { text: "# Synthetic Run Instructions\nVerify carefully.", bytes: 46 },
    },
  });
  api.runLogs.set("task:501", {
    run: run4101Done,
    pruned: true,
    unavailable: "Log pruned by retention",
  });
  api.tasks.set(4102, {
    id: 4102,
    title: "Review staging alert thresholds",
    detail: "Synthetic escalated task. Inspect [Blob](/b/" + BLOB_B + "/synthetic-chart.svg).",
    state: "escalated",
    agent: null,
    claimed_by: null,
    runs: 1,
    created_at: "2026-12-18T06:00:00Z",
    updated_at: "2026-12-18T08:20:00Z",
    not_before: null,
    status: "escalated",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
    owner: "bot:ops",
    repos: ["axe"],
    labels: ["staging"],
  });
  api.taskEvents.set(4102, [
    { id: 3, task_id: 4102, at: "2026-12-18T08:20:00Z", actor: "bot:ops", session: null, kind: "escalate", from_value: "in_progress", to_value: "escalated", body: "Needs threshold sign-off." },
  ]);
  api.tunnels.set("demo-poc", {
    id: "demo-poc",
    name: "Staging Preview POC",
    owner: "bot:cos",
    node: "node-1",
    target: "http://127.0.0.1:4173",
    host_header: "target",
    expires_at: new Date(Date.now() + 45 * 60_000).toISOString(),
    created_by: "bot:cos",
    created_at: "2026-12-18T08:00:00Z",
    closed_at: null,
    state: "open",
    bytes_in: 1024,
    bytes_out: 8192,
    visibility: "private",
  });
  api.tunnels.set("expired-poc", {
    id: "expired-poc",
    name: "Expired Preview POC",
    owner: "bot:cos",
    node: "node-1",
    target: "http://127.0.0.1:4174",
    host_header: "target",
    expires_at: "2026-12-18T07:00:00Z",
    created_by: "bot:cos",
    created_at: "2026-12-18T06:00:00Z",
    closed_at: "2026-12-18T07:00:00Z",
    state: "expired",
    bytes_in: 512,
    bytes_out: 2048,
    visibility: "private",
  });
  api.refs.set("tunnel:demo-poc", {
    ref: "tunnel:demo-poc",
    kind: "tunnel",
    id: "demo-poc",
    found: true,
    title: "Staging Preview POC",
    state: "open",
    owner: "bot:cos",
  });
  api.refs.set("tunnel:expired-poc", {
    ref: "tunnel:expired-poc",
    kind: "tunnel",
    id: "expired-poc",
    found: true,
    title: "Expired Preview POC",
    state: "expired",
    owner: "bot:cos",
  });

  api.say(
    1,
    "bot:cos",
    [
      "Open the synthetic resources to test default right-hand canvas splits:",
      "- [Release Checklist](/d/guides/release-checklist.md)",
      "- [Architecture](/d/guides/architecture.md)",
      "- [Task 4101](/tasks/4101)",
      "- [Task 4102](/tasks/4102)",
      "- [Canary Blob](/b/" + BLOB_A + "/canary-summary.txt)",
      "- [External Docs](https://example.com/docs)",
      "- [Live POC](tunnel:demo-poc) and [Expired POC](tunnel:expired-poc)",
    ].join("\n"),
    {
      refs: ["doc:guides/release-checklist.md", "task:4101", `blob:${BLOB_A}`, "tunnel:demo-poc", "tunnel:expired-poc"],
    },
  );
}
{
  // Synthetic `/api/stats/cost` reply for the `axe.cost` overview (same for every range).
  const DAY = 86_400;
  const since = Math.floor(Date.now() / 1000) - 7 * DAY;
  api.stats.set("cost", {
    since,
    total: { cost: 412.5, runs: 120, known_runs: 118, unknown_runs: 2 },
    finished: { tasks: 30, cost: 300, cost_per_task: 10 },
    breakdowns: {
      model: [
        { key: "claude-opus-5-5", cost: 300, runs: 60 },
        { key: "claude-sonnet-5-5", cost: 100, runs: 40 },
        { key: "gpt-5.5", cost: 12.5, runs: 20 },
      ],
      agent: [{ key: "claude-1", cost: 412.5, runs: 120 }],
      owner: [{ key: "bot:cos", cost: 400, runs: 100 }],
    },
    series: {
      step_days: 1,
      buckets: Array.from({ length: 7 }, (_, i) => ({ start: since + i * DAY, end: since + (i + 1) * DAY, cost: 10 * (i + 1), runs: i + 1 })),
    },
  });
}
{
  // Runs and asks for the `axe.runs` and `axe.attention` overviews.
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const taskRun = (id: number, task_id: number, started: number, over: Record<string, unknown> = {}) => ({
    id,
    task_id,
    agent: "claude-1",
    mode: "fresh",
    session_id: null,
    claim: "dispatch:lab",
    started_at: ago(started),
    ended_at: ago(started - 12),
    exit_code: 0,
    end_reason: "exit",
    log_path: "/lab.log",
    current_activity: null,
    last_activity_at: null,
    live: false,
    ...over,
  });
  const botRun = (id: number, bot: string, context: string, started: number, over: Record<string, unknown> = {}) => ({
    id,
    bot,
    agent: "codex-1",
    mode: "resume",
    session_id: null,
    claim: "bot:lab",
    started_at: ago(started),
    ended_at: ago(started - 1),
    exit_code: 0,
    stop_reason: "exit",
    log_path: "/lab.log",
    current_activity: null,
    last_activity_at: null,
    live: false,
    dispatcher: "node-lab",
    context,
    ...over,
  });
  api.runs = [
    taskRun(7701, 4101, 6, { ended_at: null, exit_code: null, end_reason: null, live: true, current_activity: "Bash: npm test -w desktop" }),
    taskRun(7698, 4102, 95, { exit_code: 1 }),
    taskRun(7690, 4101, 240, { exit_code: null, end_reason: "reconciled" }),
    taskRun(7680, 4101, 600),
  ];
  api.botRuns = [
    botRun(9601, "cos", "axe_chat:12", 2, { ended_at: null, exit_code: null, stop_reason: null, live: true, current_activity: "says: Drafting the weekly summary" }),
    botRun(9590, "axe-os", "background", 40),
    botRun(9580, "tn-cos", "telegram:-1001", 180),
  ];
  api.asks = [
    {
      id: "t4102.1",
      kind: "escalation",
      category: "decision",
      bot: "axe-os",
      labels: ["axe-os"],
      task: 4102,
      at: ago(300),
      summary: "Canvas run trace",
      question: "Ship the trace with the log tail collapsed by default, or expanded?",
      rating: null,
      rated_by: null,
      rated_at: null,
    },
    {
      id: "m501",
      kind: "card",
      category: "choice",
      bot: "cos",
      labels: [],
      task: null,
      at: ago(50),
      summary: "Weekly review slot",
      question: "Weekly review: Friday 10:00 or Monday 09:00?",
      rating: null,
      rated_by: null,
      rated_at: null,
    },
    {
      id: "m502",
      kind: "card",
      category: "digest",
      bot: "axe-os",
      labels: ["axe-os"],
      task: null,
      at: ago(1300),
      summary: "Morning digest",
      question: "Three PRs are ready for review; pick the ones to merge today",
      rating: null,
      rated_by: null,
      rated_at: null,
    },
  ];
}
{
  // Services, node samples, goals and routines for the `axe.services`,
  // `axe.fleet` and `axe.goals` overviews; `&ops=1` adds a second and a
  // third node and more runtimes for the fleet.
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const ahead = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
  const svc = (name: string, bot: string, node: string, status: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    ({
      bot,
      home: bot,
      name,
      command: "./run.sh",
      env: { LAB_ONLY: "1" },
      restart: "on-failure",
      enabled: true,
      status: { restarts: 0, failures: 0, ...status },
      created_at: ago(60 * 24 * 9),
      updated_at: ago(60 * 3),
      node,
      ...over,
    }) as unknown as (typeof api.services)[number];
  api.services = [
    svc("docs-preview", "axe-os", "mac", { state: "running", started_at: ago(60 * 26) }, { tunnel: 4173 }),
    svc("tg-gateway", "cos", "mac", { state: "running", started_at: ago(60 * 5 + 12) }),
    svc("ingest-worker", "tn-cos", "vm", {
      state: "backoff",
      restarts: 6,
      failures: 6,
      crash_loop_since: ago(18),
      next_start_at: ahead(1),
      last_exit: "exit 1",
    }),
    svc(
      "morning-digest",
      "cos",
      "mac",
      { state: "scheduled", last_exit: "exit 0", started_at: ago(60 * 2), next_run_at: ahead(60 * 22) },
      { restart: "never", schedule: { cron: "0 8 * * *", timezone: "Asia/Taipei", timeout_seconds: 600, catch_up: true } },
    ),
    svc("old-scraper", "axe-os", "vm", { state: "stopped" }, { enabled: false }),
  ];
  api.serviceLogs.set(
    "docs-preview",
    [
      "vite v6.0.0 ready in 412 ms",
      "  ➜  Local:   http://127.0.0.1:4173/",
      "[hmr] docs/user/guides/desktop.md changed",
      "GET /guides/desktop 200 18ms",
      "GET /assets/index.css 200 2ms",
    ].join("\n") + "\n",
  );
  api.serviceLogs.set("ingest-worker", "starting ingest worker\nError: connect ECONNREFUSED 127.0.0.1:5432\nexited with code 1\n");
  const GIB = 2 ** 30;
  const sample = (cpu: number, cores: number, memUsed: number, memTotal: number, diskFree: number, diskTotal: number, runs: Record<string, Record<string, number>>) => ({
    at: Math.floor(Date.now() / 1000) - 5,
    cpu_percent: cpu,
    cpu_cores: cores,
    cpu_used_cores: (cpu / 100) * cores,
    mem_used_bytes: memUsed * GIB,
    mem_total_bytes: memTotal * GIB,
    load1: 1.4,
    load5: 1.1,
    load15: 0.9,
    disk_free_bytes: diskFree * GIB,
    disk_total_bytes: diskTotal * GIB,
    disk_path: "/",
    runs: { task: {}, bot: {}, service: {}, scheduled: {}, ...runs },
    node_version: "0.21.0 (abcdef123456)",
    cli_version: "0.21.0 (abcdef123456)",
    net_rx_bytes_per_second: null,
    net_tx_bytes_per_second: null,
  });
  const series = (node: string, current: ReturnType<typeof sample> | null) =>
    ({ node, range: "1h", source: "raw", step_seconds: 60, from: 0, to: 0, now: Math.floor(Date.now() / 1000), sample_seconds: 10, points: [], current, server_version: "0.21.0" }) as unknown as NonNullable<
      ReturnType<typeof api.nodeMetrics.get>
    >;
  api.nodeMetrics.set("mac", series("mac", sample(23, 10, 21, 32, 310, 994, { task: { "bot:axe-os": 1 }, bot: { cos: 1 }, service: { cos: 2, "axe-os": 1 } })));
  api.nodeMetrics.set("vm", series("vm", sample(71, 4, 13.5, 16, 12, 98, { task: { "bot:axe-os": 2 }, bot: {}, service: { "tn-cos": 0 } })));
  if (new URLSearchParams(location.search).get("ops")) {
    api.nodes = [
      { name: "mac", state: "active", connected: true, host: "mac" },
      { name: "vm", state: "draining", connected: true, host: "vm" },
      { name: "pi-lab", state: "active", connected: false },
    ];
    api.runtimes = [
      runtimeOf("claude-code", "claude-1", true),
      { ...runtimeOf("codex", "codex-1", true), state: "limited" },
      { ...runtimeOf("claude-code", "claude-2", true), state: "needs_login", never_logged_in: false, last_failure: { class: "auth", message: "OAuth token expired", at: Math.floor(Date.now() / 1000) - 3600 } },
    ];
    api.nodeRuntimes.set("vm", [{ ...runtimeOf("claude-code", "claude-1", true), in_use: 2 }, runtimeOf("antigravity", "antigravity-1", true)]);
  }
  const week = { since: ago(60 * 24 * 6), until: ahead(60 * 24), days: 7 };
  const budget = (spent: number, cap: number | null) => ({
    cost_week: cap,
    cost_spent: spent,
    attention_week: null,
    attention_spent: 2,
    unattributed_runs: 0,
    unknown_runs: 0,
    cost_tasks: 3,
    cost_bots: {},
    window: week,
  });
  const goal = (id: number, name: string, state: string, intent: string, over: Record<string, unknown> = {}) =>
    ({
      id,
      name,
      state,
      owner: "bot:axe-os",
      intent,
      deadline: null,
      budget_cost_week: null,
      budget_attention_week: null,
      created_at: ago(60 * 24 * 20),
      updated_at: ago(60 * 5),
      labels: ["axe-os"],
      bots: ["axe-os"],
      ...over,
    }) as unknown as (typeof api.goals)[number];
  api.goals = [
    goal(1, "canvas-widgets", "active", "Ship the seven read-only canvas overviews and the Tier-2 live dev loop so the owner rarely opens the web Control Plane.", {
      budget: budget(18.4, 60),
      budget_cost_week: 60,
      deadline: ahead(60 * 24 * 10),
    }),
    goal(2, "faster-ci", "active", "Keep the full CI under ten minutes on every PR.", { idle_since: ago(60 * 50), budget: budget(46.2, 40), budget_cost_week: 40, bots: ["axe-os", "cos"] }),
    goal(3, "voice-notes", "proposed", "Transcribe voice notes on the node and file them as docs.", { bots: ["cos"], labels: [] }),
    goal(4, "weekly-review", "paused", "A Friday review of what shipped, what stalled and what to drop.", { bots: ["cos"] }),
    goal(5, "q4-hiring", "done", "Close the two open roles.", { bots: ["tn-cos"] }),
  ];
  const routine = (id: number, name: string, cron: string, title: string, over: Record<string, unknown> = {}) => ({
    id,
    name,
    cron,
    timezone: "Asia/Taipei",
    title,
    detail: "## Outcome\nLab routine spec",
    owner: "bot:cos",
    labels: [],
    enabled: true,
    archived: false,
    next_at: Math.floor(Date.now() / 1000) + 3 * 3600,
    created_at: ago(60 * 24 * 30),
    updated_at: ago(60 * 24),
    latest_task: 4101,
    ...over,
  });
  api.routines = [
    routine(14, "inbox-sweep", "*/30 * * * *", "Sweep the inbox and file what needs an answer", { next_at: Math.floor(Date.now() / 1000) + 12 * 60, latest_task: 4102 }),
    routine(12, "nightly-deps", "0 3 * * *", "Bump patch dependencies and open a PR", { owner: "bot:axe-os" }),
    routine(9, "weekly-review", "0 17 * * 5", "Draft the Friday review", { enabled: false, latest_task: null }),
    routine(3, "old-backup", "0 1 * * *", "Back up the old store", { enabled: false, archived: true }),
  ];
}
// A voice-like level, so the recording meter moves as it does on a Mac.
setInterval(() => (fakeRecorder.level = 0.15 + 0.7 * Math.abs(Math.sin(Date.now() / 170)) * (0.5 + Math.random() / 2)), 50);
const hud = createHud();
const workspace = createWorkspaceStore();
// `&placement=1` (tasks 4143, 4275, 4334): two nodes (`mac` offline, `vm` live
// under a generated id), cos allowed on both with its next wake's tuple on vm
// in a chain of four, and task
// 4101 (the canvas state's) pending, pinned to the offline mac.
if (new URLSearchParams(location.search).get("placement")) {
  const VM = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  api.nodes = [
    { name: "mac", state: "active", connected: false, host: "mac" },
    { name: VM, state: "active", connected: true, host: "vm" },
  ];
  api.bots = api.bots.map((b) => (b.name === "cos" ? { ...b, allowed_nodes: ["node:mac", `node:${VM}`] } : { ...b, allowed_nodes: ["node:mac"] }));
  api.placements.set("bot:cos", {
    layers: [],
    plan: { allowed: ["node:mac", `node:${VM}`], held: false, source: "rule:3 (bot=cos)" },
    tuples: [
      { tuple: "mac/claude-1", node: "node:mac", runtime: "claude-1", entry: "claude-code", status: "offline", chosen: false },
      { tuple: `${VM}/claude-1`, node: `node:${VM}`, runtime: "claude-1", entry: "claude-code", status: "live", chosen: true },
      { tuple: `${VM}/codex-1`, node: `node:${VM}`, runtime: "codex-1", entry: "codex", status: "out", why: "limited", chosen: false },
      { tuple: "mac/codex-1", node: "node:mac", runtime: "codex-1", entry: "codex", status: "offline", draining: true, chosen: false },
    ],
    chosen: `${VM}/claude-1`,
  });
  const t = api.tasks.get(4101);
  if (t) Object.assign(t, { state: "pending", status: "pending", pinned_node: "node:mac" });
}
// `&privacy=1`: a version with an address to send to, whose user has not been
// asked (&privacy=basic: the server's admin allows only Basic). Nothing runs,
// which the question waits for.
const privacy = new URLSearchParams(location.search).get("privacy");
if (privacy) {
  api.runs = api.runs.filter((r) => !r.live);
  api.botRuns = api.botRuns.filter((r) => !r.live);
}
if (privacy) api.privacyState = { ...api.privacyState, blocked: null, canSend: true, notice: true, ...(privacy === "basic" ? { serverMax: "basic" as const } : { question: { wording: 1 as const, again: false } }) };
// `&runs=1`: synthetic bot runs with logs (runs.ts), for the run view.
const runs = new URLSearchParams(location.search).get("runs") ? seedRuns(api) : undefined;
Object.assign(window, { lab: { api, hud, workspace, mic: fakeRecorder, runs } });
createRoot(document.getElementById("root")!).render(<App api={api} hud={hud} workspace={workspace} recorder={fakeRecorder} />);
