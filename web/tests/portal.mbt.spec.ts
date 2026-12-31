import { createHash } from "node:crypto";
import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  Coverage,
  HTTP_FAULTS,
  HTTP_STATUS,
  fc,
  httpFaultArb,
  mbtCommands,
  mbtConfig,
  runMbt,
  type HttpFault,
} from "@axe-os/ui/testing";
import { display } from "@axe-os/client-core/runtimes";
import { notice } from "./fixtures";
import { openView } from "./nav";
import {
  LATE_MS,
  LIVE_TASK,
  MockServer,
  RUNTIMES,
  SSE_FAULTS,
  TOKENS,
  mount,
  titleAt,
  type SseFault,
} from "./portal-mbt-fixture";

// App-level model-based test of the portal (store doc axe-ui-ux-plan.md
// §6.2; method: axe-mbt.md). The real rendered portal (the static build) is
// the system under test; the axe server's API and change stream are the
// mocked boundary (portal-mbt-fixture.ts, on the shared HttpMock and
// EventStreamMock of @axe-os/ui/testing), and the page's clock is paused:
// its timers (the 15 s poll while the stream is down, the 3 s reopen, pane
// motion, toast timeouts) run only when a step moves the Scheduler, so no
// step sleeps and a sequence replays the same. Generated sequences move across
// Tasks, Bots, Access and Settings at desktop and phone widths, open and
// close panes and overlays, run the portal's existing writes (no new ones:
// mint and revoke an API key, remove a runtime, reset the owner, archive and
// unarchive a bot) with a seeded fault on each reply, and change the server
// behind the page with a seeded fault on the change stream (dropped,
// garbled, out of order, the stream down and back). After every step the
// page must match a small model: the URL names the selection, the overlay
// that is open, the rows the server holds, errors stay in their dialog and
// can be retried, success is a toast, Esc closes only the topmost layer and
// focus returns to the opener, a confirm never moves a table column, the
// phone shows the detail instead of the list, and nothing overflows.
//
// AXE_MBT_CASES (default 24), AXE_MBT_SEED (replay), AXE_MBT_PATH (one shrunk
// case), AXE_MBT_REPORT (coverage report directory).

type View = "tasks" | "bots" | "access" | "settings";
type Overlay = "mint" | "mint_secret" | "revoke" | "remove" | "reset" | "archive";
type Model = {
  width: 1440 | 390;
  view: View;
  task: number | null;
  bot: boolean;
  overlay: Overlay | null;
  /** The confirm's last reply failed: its error shows inside the dialog. */
  failed: boolean;
  target: string | null;
  tokens: { id: number; label: string }[];
  runtimes: string[];
  owner: boolean;
  archived: boolean;
  /** The server's revision of the live task, and the oldest the page may show. */
  rev: number;
  minRev: number;
  streamUp: boolean;
  /** Dropped changes not yet followed by a delivered one. */
  dropped: number;
  minted: number;
};
type Real = { page: Page; srv: MockServer };

const COMMAND = "cd web && npx playwright test tests/portal.mbt.spec.ts";
// Pinned for pull requests (axe-mbt.md rollout): this seed and these cases
// reach the whole model in about a minute; AXE_MBT_SEED/AXE_MBT_CASES explore.
const config = mbtConfig({ cases: 24, seed: 3 });
const cov = new Coverage("portal", {
  states: [
    "tasks",
    "tasks:pane",
    "bots",
    "bots:pane",
    "access",
    "settings",
    "dialog:mint",
    "dialog:mint_secret",
    "alert:revoke",
    "alert:remove",
    "alert:reset",
    "alert:archive",
    "stream:down",
    "phone",
  ],
  transitions: [
    "go",
    "select_task",
    "open_bot",
    "esc",
    "open_mint",
    "open_revoke",
    "open_remove",
    "open_reset",
    "open_archive",
    "confirm",
    "mint_done",
    "unarchive",
    "server_change",
    "stream_down",
    "stream_up",
    "width",
  ],
  guards: [
    "esc:layer_open",
    "esc:dismisses_when_idle",
    "revoke:token_exists",
    "remove:runtime_exists",
    "reset:owner_present",
    "archive:not_archived",
    "unarchive:archived",
  ],
  invariants: [
    "url_matches_model",
    "overlay_matches_model",
    "rows_match_server",
    "no_horizontal_overflow",
    "phone_detail_replaces_list",
    "pane_is_shared_slide_pane",
    "esc_closes_topmost_only",
    "focus_returns_to_opener",
    "column_stable_on_confirm",
    "error_stays_in_dialog",
    "error_text_readable",
    "input_kept_on_failure",
    "success_toast",
    "busy_dialog_ignores_esc",
    "live_task_converges",
    "stream_status_honest",
  ],
  faults: [...HTTP_FAULTS, "late", ...SSE_FAULTS.map((f) => `sse_${f}`), "sse_unavailable"],
});

const fingerprint = createHash("sha256");
const viewLabel: Record<View, string> = { tasks: "Tasks", bots: "Bots", access: "Access", settings: "Settings" };
// Toasts are non-modal dialogs (Base UI): not counted as an open overlay.
const dialogOf = (page: Page) =>
  page.locator(':is([role="dialog"], [role="alertdialog"]):not([aria-modal="false"]):visible');
const keysCard = (page: Page) => page.getByRole("region", { name: "API Keys & Sessions" });
const runtimesCard = (page: Page) => page.getByRole("region", { name: "Runtimes", exact: true });
const ownerCard = (page: Page) => page.getByRole("region", { name: "Owner", exact: true });
const botPane = (page: Page) => page.locator("#bot-detail");
const archiveCard = (page: Page) => botPane(page).getByRole("region", { name: "Archive" });
const stateOf = (m: Model) =>
  m.overlay
    ? `${m.overlay === "mint" || m.overlay === "mint_secret" ? "dialog" : "alert"}:${m.overlay}`
    : m.view === "tasks" && m.task
      ? "tasks:pane"
      : m.view === "bots" && m.bot
        ? "bots:pane"
        : m.view;
const paneOpen = (m: Model) => (m.view === "tasks" && m.task !== null) || (m.view === "bots" && m.bot);

/** A table's column widths, to prove a confirm moves none. */
const columns = (table: Locator) =>
  table.locator("thead th").evaluateAll((ths) => ths.map((th) => Math.round(th.getBoundingClientRect().width)));
/** The widths once the layout has settled (a pane that just closed animates): no sleeps, its animations' end. */
async function settledColumns(table: Locator) {
  await table.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => {})),
    ),
  );
  return columns(table);
}

/** The page matches the model (checked after every step). */
async function check(m: Model, { page }: Real) {
  const path =
    m.view === "tasks"
      ? m.task
        ? `/tasks/${m.task}`
        : "/tasks"
      : m.view === "bots"
        ? m.bot
          ? "/bots/ops-bot"
          : "/bots"
        : `/${m.view}`;
  await expect.poll(() => new URL(page.url()).pathname).toBe(path);
  cov.invariant("url_matches_model");

  await expect(dialogOf(page)).toHaveCount(m.overlay ? 1 : 0);
  cov.invariant("overlay_matches_model");
  if (m.failed && m.overlay) {
    await expect(dialogOf(page).getByRole("alert")).toBeVisible();
    cov.invariant("error_stays_in_dialog");
  }

  if (!m.overlay) {
    if (m.view === "access") {
      const card = keysCard(page);
      for (const t of m.tokens) await expect(card.locator(`[data-token='${t.id}']:visible`)).toBeVisible();
      // Rows render as a table and as phone cards (CSS picks one): count the visible.
      await expect(card.locator("[data-token]:visible")).toHaveCount(m.tokens.length);
      if (!m.tokens.length) await expect(card).toContainText("No API keys or browser sessions yet.");
      cov.invariant("rows_match_server");
    } else if (m.view === "settings") {
      // Runtimes refetch after a write and on a change; the owner follows the stream.
      const rt = runtimesCard(page);
      await expect(rt.locator("[data-runtime]:visible")).toHaveCount(m.runtimes.length);
      if (!m.runtimes.length) await expect(rt).toContainText("No runtime yet.");
      const reset = ownerCard(page).getByRole("button", { name: "Reset owner…" });
      await expect(reset).toHaveCount(m.owner ? 1 : 0);
      cov.invariant("rows_match_server");
    } else if (m.view === "tasks") {
      await expectLiveTask(m, page);
    } else if (m.view === "bots" && m.bot) {
      await expect(archiveCard(page).getByRole("button", { name: m.archived ? "Unarchive" : "Archive…" })).toBeVisible();
      cov.invariant("rows_match_server");
    }
  }

  // Every open side pane is the one shared SlidePane, at rest once the
  // step's motion ran out (task 3640).
  if (paneOpen(m) && !m.overlay) {
    const pane = m.view === "tasks" ? page.locator("#task-detail") : botPane(page);
    await expect(pane).toHaveAttribute("data-slide-pane", "inline");
    await expect(pane).not.toHaveAttribute("data-phase", /.+/);
    cov.invariant("pane_is_shared_slide_pane");
  }

  const spill = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(spill).toBeLessThanOrEqual(0);
  cov.invariant("no_horizontal_overflow");

  if (m.width === 390 && paneOpen(m) && !m.overlay) {
    const list = m.view === "tasks" ? page.locator('[aria-label="Task workspace"]') : page.getByRole("region", { name: "Bots", exact: true });
    await expect(list).toBeHidden();
    cov.invariant("phone_detail_replaces_list");
  }
}

/** The live task's title is between the oldest allowed revision and the server's. */
async function expectLiveTask(m: Model, page: Page) {
  const cell = page.locator(`#task-${LIVE_TASK} button`).first();
  await expect
    .poll(
      async () => {
        const text = (await cell.textContent()) ?? "";
        const rev = Number(text.match(/ r(\d+)$/)?.[1] ?? -1);
        return rev >= m.minRev && rev <= m.rev;
      },
    )
    .toBe(true);
  cov.invariant("live_task_converges");
}

const opener = (m: Model, page: Page): Locator => {
  switch (m.overlay) {
    case "mint":
    case "mint_secret":
      return keysCard(page).getByRole("button", { name: "Create API key…" });
    case "revoke":
      return keysCard(page).locator(`[data-token='${m.target}']:visible`).getByRole("button", { name: "Revoke…" });
    case "remove":
      return runtimesCard(page).locator(`[data-runtime='${m.target}']:visible`).getByRole("button", { name: "Remove…" });
    case "reset":
      return ownerCard(page).getByRole("button", { name: "Reset owner…" });
    default:
      return archiveCard(page).getByRole("button", { name: "Archive…" });
  }
};

/**
 * Opens `view` from the navigation first when the step needs it, as a user
 * would: every step is reachable from anywhere, so sequences stay dense.
 */
async function goTo(m: Model, page: Page, view: View) {
  if (m.view === view) return;
  await openView(page, viewLabel[view]);
  await motion(page);
  Object.assign(m, { view, task: null, bot: false });
}

/** The sequence's mocked server (its Scheduler runs the page's clock). */
let running: MockServer | null = null;
/**
 * Lets a pane open or close: the portal ends that motion on its own clock
 * (a frame, then a --duration-layout timer, 275 ms), so the paused clock
 * runs a frame and then past the timer, the page settling in between.
 * React commits each phase, and arms its frame or timer, on the page's own
 * schedule: one that lands after an advance here is armed on a clock that
 * already moved past it. So the clock then runs on, a frame at a time,
 * until no pane is mid-motion (at most 1 s).
 */
async function motion(page: Page) {
  const sched = running!.sched!;
  for (const ms of [20, 300]) await sched.advance(ms);
  const moving = page.locator("[data-slide-pane][data-phase]");
  for (let ran = 0; ran < 1000 && (await moving.count()) > 0; ran += 20) await sched.advance(20);
}

/** The bot pane's Settings tab (where Archive lives), opened from the Bots list. */
async function openBotPane(m: Model, page: Page) {
  await goTo(m, page, "bots");
  if (m.bot) return;
  const list = page.getByRole("region", { name: "Bots", exact: true });
  // An archived bot is listed only behind the Archived toggle.
  // (It must be there: wait for the list, then open it unless it is open.)
  if (m.archived) {
    const toggle = list.getByRole("button", { name: /^(Archived \(\d+\)|Hide archived)$/ });
    await expect(toggle).toBeVisible();
    if ((await toggle.textContent())?.startsWith("Archived")) await toggle.click();
  }
  await list.locator("#bot-ops-bot").click();
  // The pane slides in like the task pane (slide-pane.tsx) on the page's
  // clock: run its motion only once it has mounted, or it stays closed.
  await expect(botPane(page)).toHaveAttribute("data-slide-pane", "inline");
  await motion(page);
  await botPane(page).getByRole("tab", { name: /settings/i }).click();
  await expect(archiveCard(page)).toBeVisible();
  m.bot = true;
}

abstract class Step implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check: (m: Readonly<Model>) => boolean;
  abstract act(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    try {
      await this.step(m, r);
    } catch (e) {
      // The mock's last requests explain most failures.
      if (e instanceof Error) e.message += `\nLast requests: ${r.srv.http.log.slice(-8).join(" | ")}`;
      throw e;
    }
  }
  private async step(m: Model, r: Real) {
    const from = stateOf(m);
    await this.act(m, r);
    // Every step ends with the page's motion run out.
    await motion(r.page);
    cov.transition(from, this.name, stateOf(m));
    if (m.width === 390) cov.state("phone");
    if (!m.streamUp) cov.state("stream:down");
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

class Go extends Step {
  name = "go";
  constructor(readonly view: View) {
    super();
  }
  check = (m: Readonly<Model>) => !m.overlay && m.view !== this.view;
  async act(m: Model, { page }: Real) {
    await openView(page, viewLabel[this.view]);
    Object.assign(m, { view: this.view, task: null, bot: false });
  }
  toString() {
    return `go(${this.view})`;
  }
}

class Width extends Step {
  name = "width";
  constructor(readonly width: 1440 | 390) {
    super();
  }
  check = (m: Readonly<Model>) => m.width !== this.width;
  async act(m: Model, { page }: Real) {
    await page.setViewportSize({ width: this.width, height: this.width === 390 ? 844 : 1000 });
    m.width = this.width;
  }
  toString() {
    return `width(${this.width})`;
  }
}

class SelectTask extends Step {
  name = "select_task";
  constructor(readonly id: number) {
    super();
  }
  // The phone hides the list while a task is open.
  check = (m: Readonly<Model>) =>
    !m.overlay && !(m.view === "tasks" && (m.task === this.id || (m.width === 390 && m.task !== null)));
  async act(m: Model, { page }: Real) {
    await goTo(m, page, "tasks");
    await page.locator(`[aria-label="Task workspace"] #task-${this.id} button`).click();
    await expect(page.locator('[aria-label="Task detail"] h2').first()).toBeVisible();
    m.task = this.id;
  }
  toString() {
    return `select_task(${this.id})`;
  }
}

class OpenBot extends Step {
  name = "open_bot";
  check = (m: Readonly<Model>) => !m.overlay && !(m.view === "bots" && m.bot);
  act = (m: Model, { page }: Real) => openBotPane(m, page);
}

/** Esc: closes the topmost layer only (a dialog, else the pane), never two. */
class Esc extends Step {
  name = "esc";
  check = () => true;
  async act(m: Model, { page }: Real) {
    cov.guard("esc:layer_open", !!m.overlay);
    if (m.overlay) {
      cov.guard("esc:dismisses_when_idle", true);
      const back = opener(m, page);
      await page.keyboard.press("Escape");
      await expect(dialogOf(page)).toHaveCount(0);
      // The pane under it stays: Esc closed one layer.
      if (m.view === "bots") await expect(botPane(page)).toBeVisible();
      cov.invariant("esc_closes_topmost_only");
      await expect(back).toBeFocused();
      cov.invariant("focus_returns_to_opener");
      Object.assign(m, { overlay: null, failed: false, target: null });
    } else {
      await page.keyboard.press("Escape");
      if (m.view === "tasks") m.task = null;
      if (m.view === "bots") m.bot = false;
    }
  }
}

class OpenMint extends Step {
  name = "open_mint";
  check = (m: Readonly<Model>) => !m.overlay;
  async act(m: Model, { page }: Real) {
    await goTo(m, page, "access");
    await keysCard(page).getByRole("button", { name: "Create API key…" }).click();
    const dialog = page.getByRole("dialog", { name: "New API key" });
    const label = dialog.getByRole("textbox", { name: "Label for the new key" });
    await expect(label).toBeFocused();
    await label.fill(`device ${m.minted + 1}`);
    Object.assign(m, { overlay: "mint", failed: false });
  }
}

/** Opens a confirm from a table row; the table's columns must not move. */
abstract class OpenRowConfirm extends Step {
  constructor(readonly index: number) {
    super();
  }
  abstract guard: string;
  abstract overlay: Overlay;
  abstract rows: (m: Readonly<Model>) => string[];
  abstract table: (page: Page) => Locator;
  abstract button: (page: Page, key: string) => Locator;
  abstract title: (m: Readonly<Model>, key: string) => string;
  abstract empty: string;
  abstract region: string;
  abstract view: View;
  async act(m: Model, { page }: Real) {
    await goTo(m, page, this.view);
    const rows = this.rows(m);
    cov.guard(this.guard, rows.length > 0);
    if (!rows.length) {
      await expect(this.table(page)).toContainText(this.empty);
      return;
    }
    const key = rows[this.index % rows.length];
    // A CSS locator: an open modal hides the page from role queries.
    const table = page.locator(`[aria-label="${this.region}"] table`);
    const before = await settledColumns(table);
    await this.button(page, key).click();
    await expect(page.getByRole("alertdialog", { name: this.title(m, key) })).toBeVisible();
    expect(await columns(table)).toEqual(before);
    cov.invariant("column_stable_on_confirm");
    Object.assign(m, { overlay: this.overlay, failed: false, target: key });
  }
}

class OpenRevoke extends OpenRowConfirm {
  name = "open_revoke";
  guard = "revoke:token_exists";
  overlay = "revoke" as const;
  empty = "No API keys or browser sessions yet.";
  region = "API Keys & Sessions";
  view = "access" as const;
  check = (m: Readonly<Model>) => !m.overlay;
  rows = (m: Readonly<Model>) => m.tokens.map((t) => String(t.id));
  table = keysCard;
  button = (page: Page, id: string) =>
    keysCard(page).locator(`[data-token='${id}']:visible`).getByRole("button", { name: "Revoke…" });
  title = (m: Readonly<Model>, id: string) => `Revoke ${m.tokens.find((t) => String(t.id) === id)!.label}?`;
  toString() {
    return `open_revoke(${this.index})`;
  }
}

class OpenRemove extends OpenRowConfirm {
  name = "open_remove";
  guard = "remove:runtime_exists";
  overlay = "remove" as const;
  empty = "No runtime yet.";
  region = "Runtimes";
  view = "settings" as const;
  check = (m: Readonly<Model>) => !m.overlay;
  rows = (m: Readonly<Model>) => m.runtimes;
  table = runtimesCard;
  button = (page: Page, name: string) =>
    runtimesCard(page).locator(`[data-runtime='${name}']:visible`).getByRole("button", { name: "Remove…" });
  title = (_: Readonly<Model>, name: string) => `Remove ${display(name)}?`;
  toString() {
    return `open_remove(${this.index})`;
  }
}

class OpenReset extends Step {
  name = "open_reset";
  check = (m: Readonly<Model>) => !m.overlay;
  async act(m: Model, { page }: Real) {
    await goTo(m, page, "settings");
    cov.guard("reset:owner_present", m.owner);
    if (!m.owner) {
      await expect(ownerCard(page)).toContainText("No owner yet.");
      return;
    }
    await ownerCard(page).getByRole("button", { name: "Reset owner…" }).click();
    await expect(page.getByRole("alertdialog", { name: "Reset owner?" })).toBeVisible();
    Object.assign(m, { overlay: "reset", failed: false });
  }
}

class OpenArchive extends Step {
  name = "open_archive";
  check = (m: Readonly<Model>) => !m.overlay;
  async act(m: Model, { page }: Real) {
    await openBotPane(m, page);
    cov.guard("archive:not_archived", !m.archived);
    if (m.archived) {
      await expect(archiveCard(page).getByRole("button", { name: "Archive…" })).toHaveCount(0);
      return;
    }
    await archiveCard(page).getByRole("button", { name: "Archive…" }).click();
    await expect(page.getByRole("alertdialog", { name: "Archive ops-bot?" })).toBeVisible();
    Object.assign(m, { overlay: "archive", failed: false });
  }
}

/** packages/ui/src/components/toast.tsx `TOAST_TIMEOUT_MS` (that module needs a DOM). */
const TOAST_TIMEOUT_MS = 4000;

/**
 * The toasts time out on the page's clock (paused): run it past their
 * timeout, the pointer off them (hover pauses a toast), so none covers the
 * phone's Views menu at the next step.
 */
async function toastsTimeOut({ page, srv }: Real) {
  await page.mouse.move(0, 0);
  await srv.sched!.advance(TOAST_TIMEOUT_MS);
  await expect(page.getByRole("region", { name: "Notifications" }).locator("[data-kind]")).toHaveCount(0);
}

/** What a failed write says, by fault (web/lib/portal-write.ts `failure`). */
const failText = (f: HttpFault): RegExp =>
  f === "malformed"
    ? /reply could not be read\. Reload/
    : f === "network" || f === "timeout"
      ? /Could not reach the server\. Check the connection/
      : new RegExp(`HTTP ${HTTP_STATUS[f]}`);
/** What a person should never read in an error: a JS exception or parser's words. */
const RAW_ERROR = /TypeError|SyntaxError|Failed to fetch|Unexpected token|JSON|^Error:/;

/** A failed write's text names the cause and the next step, never a raw error. */
async function readableError(el: Locator, fault: HttpFault) {
  await expect(el).toContainText(failText(fault));
  expect(await el.textContent()).not.toMatch(RAW_ERROR);
  cov.invariant("error_text_readable");
}

/**
 * Sends the planned write and runs it out: a late reply is held while the
 * dialog stays busy (Esc does nothing), then released on the page's clock;
 * a timed-out one hangs until its connection fails.
 */
async function answer({ page, srv }: Real, fault: HttpFault, late: boolean, press: () => Promise<void>, busy?: Locator) {
  srv.planWrite(fault, late);
  await press();
  if (!late && fault !== "timeout") return;
  await expect.poll(() => srv.http.pending().length).toBe(1);
  if (busy) {
    await expect(busy).toHaveAttribute("aria-busy", "true");
    cov.guard("esc:dismisses_when_idle", false);
    await page.keyboard.press("Escape");
    await expect(dialogOf(page)).toHaveCount(1);
    cov.invariant("busy_dialog_ignores_esc");
  }
  if (fault === "timeout") await srv.http.abortHung();
  else await srv.sched!.advance(LATE_MS);
}

/** The open dialog's confirm, answered with `fault` (`late`: after LATE_MS). */
class Confirm extends Step {
  name = "confirm";
  constructor(
    readonly fault: HttpFault,
    readonly late: boolean,
  ) {
    super();
  }
  check = (m: Readonly<Model>) => !!m.overlay && m.overlay !== "mint_secret";
  async act(m: Model, r: Real) {
    const { page, srv } = r;
    const dialog = dialogOf(page);
    const label =
      m.overlay === "mint"
        ? "Create API key"
        : m.overlay === "revoke"
          ? "Revoke"
          : m.overlay === "remove"
            ? `Remove ${display(m.target!)}`
            : m.overlay === "reset"
              ? "Reset owner"
              : "Archive ops-bot";
    // The confirm is the footer's last button (by position: busy hides its label).
    const confirm = dialog.locator("footer button").last();
    // While the write is out the dialog is busy: Esc does nothing.
    await answer(r, this.fault, this.late, () => dialog.getByRole("button", { name: label, exact: true }).click(), confirm);
    if (this.late) cov.fault("late", true);
    if (this.fault !== "ok") {
      const alert = dialog.getByRole("alert");
      await expect(alert).toBeVisible();
      await readableError(alert, this.fault);
      // What the user typed survives the failure, ready to retry.
      if (m.overlay === "mint") {
        await expect(dialog.getByRole("textbox", { name: "Label for the new key" })).toHaveValue(
          `device ${m.minted + 1}`,
        );
        cov.invariant("input_kept_on_failure");
      }
      // Nothing changed on the server, and the confirm can be pressed again.
      await expect(confirm).toBeEnabled();
      m.failed = true;
      cov.fault(this.fault, true);
      return;
    }
    const was = m.overlay;
    m.failed = false;
    if (was === "mint") {
      await expect(page.getByRole("dialog", { name: "Copy your new API key" })).toBeVisible();
      await expect(page.locator("[data-secret]")).toContainText("axe_k_");
      m.minted++;
      m.tokens.push({ id: srv.tokens.at(-1)!.id, label: `device ${m.minted}` });
      m.overlay = "mint_secret";
      cov.fault(this.fault, true);
      return;
    }
    await expect(dialog).toHaveCount(0);
    const toast =
      was === "revoke"
        ? `Revoked api key ${m.tokens.find((t) => String(t.id) === m.target)!.label}.`
        : was === "remove"
          ? `Removed ${m.target}.`
          : was === "reset"
            ? "Owner reset."
            : "Archived:";
    await expect(notice(page, toast).first()).toBeVisible();
    cov.invariant("success_toast");
    await toastsTimeOut(r);
    if (was === "revoke") m.tokens = m.tokens.filter((t) => String(t.id) !== m.target);
    if (was === "remove") m.runtimes = m.runtimes.filter((n) => n !== m.target);
    if (was === "reset") m.owner = false;
    if (was === "archive") m.archived = true;
    // A write's own change event reached the page (when the stream is up).
    if (m.streamUp) catchUp(m);
    Object.assign(m, { overlay: null, target: null });
    cov.fault(this.fault, true);
  }
  toString() {
    return `confirm(${this.fault}${this.late ? ", late" : ""})`;
  }
}

class MintDone extends Step {
  name = "mint_done";
  check = (m: Readonly<Model>) => m.overlay === "mint_secret";
  async act(m: Model, { page }: Real) {
    await page.getByRole("dialog", { name: "Copy your new API key" }).getByRole("button", { name: "Done" }).click();
    await expect(keysCard(page).getByRole("button", { name: "Create API key…" })).toBeFocused();
    cov.invariant("focus_returns_to_opener");
    m.overlay = null;
  }
}

/** Unarchive needs no confirm: its outcome, or its error, is a toast. */
class Unarchive extends Step {
  name = "unarchive";
  constructor(
    readonly fault: HttpFault,
    readonly late: boolean,
  ) {
    super();
  }
  check = (m: Readonly<Model>) => !m.overlay;
  async act(m: Model, r: Real) {
    const { page } = r;
    await openBotPane(m, page);
    cov.guard("unarchive:archived", m.archived);
    const button = archiveCard(page).getByRole("button", { name: "Unarchive" });
    if (!m.archived) {
      await expect(button).toHaveCount(0);
      return;
    }
    await answer(r, this.fault, this.late, () => button.click());
    if (this.late) cov.fault("late", true);
    if (this.fault === "ok") {
      await expect(notice(page, /^Unarchived/).first()).toBeVisible();
      cov.invariant("success_toast");
      await toastsTimeOut(r);
      m.archived = false;
      if (m.streamUp) catchUp(m);
    } else {
      const error = page.getByRole("region", { name: "Notifications" }).locator('[data-kind="error"]').first();
      await expect(error).toBeVisible();
      await readableError(error, this.fault);
      await expect(button).toBeEnabled();
      await toastsTimeOut(r);
    }
    cov.fault(this.fault, true);
  }
  toString() {
    return `unarchive(${this.fault}${this.late ? ", late" : ""})`;
  }
}

/** Every change before a delivered event is now on the page. */
function catchUp(m: Model) {
  m.minRev = m.rev;
  if (m.dropped) {
    cov.fault("sse_dropped", true);
    m.dropped = 0;
  }
}

/** The server changes behind the page (the live task's title), told over the stream with `fault`. */
class ServerChange extends Step {
  name = "server_change";
  constructor(readonly fault: SseFault) {
    super();
  }
  check = () => true;
  async act(m: Model, { srv }: Real) {
    srv.rev++;
    m.rev++;
    const told = srv.deliver(this.fault);
    if (!m.streamUp) {
      // No stream: the portal polls every 15 s of its clock meanwhile.
      await srv.sched!.advance(15_000);
      catchUp(m);
      cov.fault(`sse_${this.fault}`, true);
    } else if (told) {
      // A read follows a change at most once a second.
      await srv.sched!.advance(1000);
      catchUp(m);
      cov.fault(`sse_${this.fault}`, true);
    } else {
      m.dropped++;
    }
  }
  toString() {
    return `server_change(${this.fault})`;
  }
}

/** The stream goes down (an HTTP error from a proxy): the status says so and the portal polls. */
class StreamDown extends Step {
  name = "stream_down";
  check = (m: Readonly<Model>) => m.streamUp;
  async act(m: Model, { page, srv }: Real) {
    srv.sse.down();
    await expect(page.locator("#app-nav span[data-live]")).toHaveAttribute("title", "Reconnecting · polling 15s");
    cov.invariant("stream_status_honest");
    m.streamUp = false;
  }
}

/** The stream is back: the portal reconnects by itself and says Live. */
class StreamUp extends Step {
  name = "stream_up";
  check = (m: Readonly<Model>) => !m.streamUp;
  async act(m: Model, { page, srv }: Real) {
    srv.sse.up();
    // The page reopens the stream every 3 s of its clock.
    const opened = srv.sse.opened;
    for (let i = 0; i < 4 && srv.sse.opened === opened; i++) {
      await srv.sched!.advance(3000);
      await expect.poll(() => srv.sse.opened, { timeout: 2000 }).toBeGreaterThan(opened).catch(() => {});
    }
    await expect(page.locator("#app-nav span[data-live]")).toHaveAttribute("title", "Live · SSE");
    cov.invariant("stream_status_honest");
    m.streamUp = true;
    // Reconnecting reloads, and later changes arrive again.
    catchUp(m);
    cov.fault("sse_unavailable", true);
  }
}

const views: View[] = ["tasks", "bots", "access", "settings"];
const go = fc.constantFrom(...views).map((v) => new Go(v));
const late = fc.boolean();
const confirm = fc.tuple(httpFaultArb({ ok: 6 }), late).map(([f, l]) => new Confirm(f, l));
// Confirm (and Esc) apply only while a dialog is open: weighed up so most
// dialogs get answered, with every fault.
const commands = [
  go,
  fc.constantFrom(1440 as const, 390 as const).map((w) => new Width(w)),
  fc.constantFrom(1, 3, 4).map((id) => new SelectTask(id)),
  fc.constant(new OpenBot()),
  fc.constant(new Esc()),
  fc.constant(new OpenMint()),
  // Applies only on the new key's secret: weighed up so Done is pressed, not only Esc.
  fc.constant(new MintDone()),
  fc.constant(new MintDone()),
  fc.constant(new MintDone()),
  fc.nat(5).map((i) => new OpenRevoke(i)),
  fc.nat(3).map((i) => new OpenRemove(i)),
  fc.constant(new OpenReset()),
  fc.constant(new OpenArchive()),
  fc.tuple(httpFaultArb({ ok: 3 }), late).map(([f, l]) => new Unarchive(f, l)),
  confirm,
  confirm,
  confirm,
  fc.constantFrom(...SSE_FAULTS).map((f) => new ServerChange(f)),
  fc.constant(new StreamDown()),
  fc.constant(new StreamUp()),
];

// AXE_MBT_TRACE=1 prints each step as it starts (find a hanging step).
type PortalCmd = fc.AsyncCommand<Model, Real>;
const traced = process.env.AXE_MBT_TRACE
  ? commands.map((a) =>
      (a as fc.Arbitrary<PortalCmd>).map((c) => {
        const run = c.run.bind(c);
        return Object.assign(Object.create(c), {
          run: (m: Model, r: Real) => (console.log(`${new Date().toISOString()} ${String(c)}`), run(m, r)),
        });
      }),
    )
  : commands;

test.describe.configure({ mode: "serial" });
test(`portal matches its model over ${config.cases} seeded sequences (seed ${config.seed})`, async ({ browser }) => {
  test.setTimeout(Math.max(10, config.cases) * 30_000);
  const srv = new MockServer();
  srv.serve();
  await srv.start();
  try {
    await runMbt(
      fc.asyncProperty(
        fc.constantFrom(1440 as const, 390 as const),
        fc.record({
          tokens: fc.integer({ min: 0, max: TOKENS.length }),
          runtimes: fc.integer({ min: 0, max: RUNTIMES.length }),
          owner: fc.boolean(),
          archived: fc.boolean(),
          view: fc.constantFrom(...views),
        }),
        mbtCommands(config, traced, { maxCommands: 30, size: "max" }),
        async (width, start, cmds) => {
          cov.sequence();
          await srv.reset(start);
          const context = await browser.newContext({
            viewport: { width, height: width === 390 ? 844 : 1000 },
            timezoneId: "UTC",
            baseURL: test.info().project.use.baseURL,
          });
          // An action that cannot happen fails the step (a counterexample),
          // never waits out the test.
          context.setDefaultTimeout(10_000);
          try {
            const page = await mount(context, srv);
            running = srv;
            await page.goto(`/${start.view}?server=http://axe.test`);
            // The stream's leader election waits 300 ms of the page's clock.
            await srv.sched!.advance(400);
            await expect(page.locator("#app-nav span[data-live]")).toHaveAttribute("title", "Live · SSE");
            const m: Model = {
              width,
              view: start.view,
              task: null,
              bot: false,
              overlay: null,
              failed: false,
              target: null,
              tokens: srv.tokens.map((t) => ({ ...t })),
              runtimes: [...srv.runtimes],
              owner: start.owner,
              archived: start.archived,
              rev: 0,
              minRev: 0,
              streamUp: true,
              dropped: 0,
              minted: 0,
            };
            cov.state(stateOf(m));
            await check(m, { page, srv });
            await fc.asyncModelRun(() => ({ model: m, real: { page, srv } }), cmds);
            fingerprint.update(`${width} ${JSON.stringify(start)} ${String(cmds)}\n`);
          } finally {
            await context.close();
          }
        },
      ),
      config,
      COMMAND,
    );
  } finally {
    await srv.stop();
  }
  // A titled live task stays checkable (and keeps the fixture honest).
  expect(titleAt(0)).toContain("r0");
  cov.write(config, COMMAND);
  console.log(cov.markdown(config, COMMAND));
  console.log(`MBT portal: seed ${config.seed}, cases ${config.cases}, sequences fingerprint ${fingerprint.digest("hex").slice(0, 16)}`);
  // The pinned run (pull requests) must cover the whole model; a randomized
  // run (AXE_MBT_SEED/AXE_MBT_CASES) fails on behaviour only and reports
  // what it did not reach.
  const none = { states: [], transitions: [], guards: [], invariants: [], faults: [] };
  if (config.pinned) expect(cov.missing()).toEqual(none);
  else console.log(`MBT portal: not reached this run: ${JSON.stringify(cov.missing())}`);
});
