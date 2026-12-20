import { expect, test, type Locator, type Page } from "@playwright/test";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../src/testing";

/**
 * Rendered model-based test of the floating layers in a real browser (the
 * lab page, tests/lab): what jsdom cannot show. Generated sequences open
 * and close a Dialog, an AlertDialog whose write the test settles, menus,
 * popovers and a select (inside the dialog and on the page), push toasts
 * over the dialog, press Tab, Shift+Tab, Esc and the backdrop, copy, and
 * switch width (1440/390), theme and reduced motion. After every step the
 * model's layer stack is checked against the page: the topmost layer is on
 * top at its own center (toast > dialog > popover > sticky), focus is in
 * the topmost modal layer or back on its opener, every popup fits the
 * viewport (collision flip), nothing scrolls sideways, overlays are opaque,
 * motion follows prefers-reduced-motion, the phone dialog docks with 44px
 * actions, and Copy / busy confirm buttons keep their width.
 */

const CMD = "npm -w @axe-os/ui run test:browser";
// Pinned for pull requests (full coverage at this seed); AXE_MBT_SEED explores.
const config = mbtConfig({ cases: 20, seed: 658249562 });

type Inner = null | "menu" | "popover";
type Outer = null | "menu" | "popover" | "select" | "corner";
type Model = {
  dialog: boolean;
  inner: Inner;
  outer: Outer;
  alert: "closed" | "open" | "busy" | "error";
  toastAt: number;
  width: 1440 | 390;
  reduced: boolean;
  theme: "dark" | "light";
  focus: null | "Rename…" | "Revoke…" | "Row actions" | "Cron" | "Owner" | "Corner actions";
  copied: boolean;
};

const cov = new Coverage("Floating layers (browser)", {
  states: ["page", "outer", "dialog", "dialog+inner", "alert", "alert:busy", "alert:error"],
  transitions: [
    "open_dialog",
    "open_inner",
    "open_outer",
    "toast",
    "escape",
    "tab",
    "backdrop",
    "open_alert",
    "confirm",
    "settle",
    "resize",
    "motion",
    "theme",
    "copy",
  ],
  guards: ["escape:alert_busy", "copy:clipboard_ok", "resize:phone"],
  invariants: [
    "topmost_on_top",
    "z_tokens",
    "focus_in_top_layer",
    "focus_returns",
    "fits_viewport",
    "no_horizontal_overflow",
    "opaque_overlay",
    "reduced_motion",
    "phone_dialog_docks",
    "stable_widths",
  ],
  faults: ["write_error"],
});
const stateOf = (m: Model) =>
  m.alert !== "closed"
    ? m.alert === "open"
      ? "alert"
      : `alert:${m.alert}`
    : m.dialog
      ? m.inner
        ? "dialog+inner"
        : "dialog"
      : m.outer
        ? "outer"
        : "page";

const layers = (page: Page) => ({
  dialog: page.getByRole("dialog", { name: "Rename bot" }),
  alert: page.getByRole("alertdialog", { name: "Revoke key?" }),
  menu: page.getByRole("menu"),
  popover: page.getByRole("dialog", { name: "Next runs" }),
  select: page.getByRole("listbox"),
});

/** The element on top at a locator's center is inside it. */
async function onTop(loc: Locator) {
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 12));
    return !!hit && el.contains(hit);
  });
}
async function fits(loc: Locator) {
  return loc.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
  });
}
/** The z-index of a layer's stacking root on the page (its outermost
 * positioned ancestor with a z-index). */
const zOf = (loc: Locator) =>
  loc.evaluate((el) => {
    let z = 0;
    for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
      const v = getComputedStyle(e).zIndex;
      if (v !== "auto") z = Number(v);
    }
    return z;
  });
const width = (loc: Locator) => loc.evaluate((el) => el.getBoundingClientRect().width);

async function check(page: Page, m: Model) {
  const L = layers(page);
  // Settle transitions first (zero under reduced motion, <=275ms otherwise).
  await expect(L.dialog).toHaveCount(m.dialog ? 1 : 0);
  await expect(L.alert).toHaveCount(m.alert !== "closed" ? 1 : 0);
  const innerOpen = m.dialog ? m.inner : m.outer;
  await expect(L.menu).toHaveCount(innerOpen === "menu" || innerOpen === "corner" ? 1 : 0);
  await expect(L.popover).toHaveCount(innerOpen === "popover" ? 1 : 0);
  await expect(L.select).toHaveCount(!m.dialog && m.outer === "select" ? 1 : 0);
  await page.waitForTimeout(m.reduced ? 20 : 320);

  const top =
    innerOpen === "menu" || innerOpen === "corner"
      ? L.menu
      : innerOpen === "popover"
        ? L.popover
        : !m.dialog && m.outer === "select"
          ? L.select
          : m.alert !== "closed"
            ? L.alert
            : m.dialog
              ? L.dialog
              : null;
  if (top) {
    expect(await onTop(top)).toBe(true);
    expect(await fits(top)).toBe(true);
    cov.invariant("topmost_on_top");
    cov.invariant("fits_viewport");
  }
  if (m.dialog) {
    // A modal covers the sticky header.
    const sticky = page.getByTestId("sticky");
    expect(await onTop(sticky)).toBe(false);
    // A layer opened inside the dialog stacks in the dialog's layer (or
    // above it), never under it at --z-popover.
    if (innerOpen) expect(await zOf(top!)).toBeGreaterThanOrEqual(await zOf(L.dialog));
    cov.invariant("z_tokens");
    const bg = await L.dialog.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).not.toMatch(/rgba\(.*,\s*0(\.\d+)?\)$/);
    cov.invariant("opaque_overlay");
    if (m.width === 390) {
      // Docked to the bottom (inside the viewport's padding), full width.
      const box = (await L.dialog.boundingBox())!;
      const gap = 900 - (box.y + box.height);
      expect(gap).toBeLessThanOrEqual(16);
      expect(box.y).toBeGreaterThan(gap);
      expect(box.width).toBeGreaterThanOrEqual(390 - 2 * 16);
      for (const b of await L.dialog.locator("footer button").all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      cov.invariant("phone_dialog_docks");
    }
    const dur = await L.dialog.evaluate((el) => getComputedStyle(el).transitionDuration);
    expect(dur.split(",").every((d) => parseFloat(d) === 0)).toBe(m.reduced);
    cov.invariant("reduced_motion");
  }
  const toast = page.locator("[data-kind]").first();
  if (Date.now() - m.toastAt < 2500 && (await toast.count())) {
    expect(await onTop(toast)).toBe(true);
    if (m.dialog) expect(await zOf(toast)).toBeGreaterThan(await zOf(L.dialog));
    cov.invariant("topmost_on_top");
  }

  // Focus: inside the topmost modal layer, or back on the opener.
  const focusIn = (loc: Locator) => loc.evaluate((el) => el.contains(document.activeElement));
  if (innerOpen === "menu" || innerOpen === "corner") expect(await focusIn(L.menu)).toBe(true);
  else if (innerOpen === "popover") expect(await focusIn(L.popover)).toBe(true);
  else if (m.alert !== "closed") expect(await focusIn(L.alert)).toBe(true);
  else if (m.dialog) expect(await focusIn(L.dialog)).toBe(true);
  if (innerOpen || m.dialog || m.alert !== "closed") cov.invariant("focus_in_top_layer");
  else if (m.focus) {
    await expect(page.getByRole(m.focus === "Owner" ? "combobox" : "button", { name: m.focus, exact: true }).first()).toBeFocused();
    cov.invariant("focus_returns");
  }

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  cov.invariant("no_horizontal_overflow");
}

type Cmd = fc.AsyncCommand<Model, Page>;
const cmd = (name: string, label: string, when: (m: Readonly<Model>) => boolean, run: (m: Model, p: Page) => Promise<void>): Cmd => ({
  check: when,
  async run(m, page) {
    const from = stateOf(m);
    await run(m, page);
    cov.transition(from, name, stateOf(m));
    await check(page, m);
  },
  toString: () => label,
});
const idle = (m: Readonly<Model>) => !m.dialog && m.alert === "closed" && !m.outer;
const btn = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
// A toast sits above every layer (topmost_on_top) and on a phone can cover the
// next control; a person waits for it to go. A click aimed at a covered
// control would hover the toast, which pauses it (the hover test below) and
// never lands, so wait with the pointer off it until the control is clear.
async function press(page: Page, target: Locator) {
  const covered = () =>
    target.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest("[data-kind]");
    });
  await target.scrollIntoViewIfNeeded();
  if (await covered()) {
    await page.mouse.move(0, 0);
    await expect.poll(covered, { timeout: 10_000 }).toBe(false);
  }
  await target.click();
}

const cmds = [
  fc.constant(
    cmd("open_dialog", "open dialog", idle, async (m, page) => {
      Object.assign(m, { dialog: true, inner: null, focus: "Rename…" });
      await press(page, btn(page, "Rename…"));
    }),
  ),
  fc.constantFrom<"menu" | "popover">("menu", "popover").map((which) =>
    cmd("open_inner", `open ${which} in dialog`, (m) => m.dialog && !m.inner, async (m, page) => {
      m.inner = which;
      const d = layers(page).dialog;
      await press(page, which === "menu" ? d.getByRole("button", { name: "Row actions" }) : d.getByRole("button", { name: "Cron" }));
    }),
  ),
  fc.constantFrom<"menu" | "popover" | "select" | "corner">("menu", "popover", "select", "corner").map((which) =>
    cmd("open_outer", `open ${which} on the page`, idle, async (m, page) => {
      m.outer = which;
      const name = { menu: "Row actions", popover: "Cron", select: "Owner", corner: "Corner actions" }[which];
      m.focus = name as Model["focus"];
      await press(page, which === "select" ? page.getByRole("combobox", { name }) : btn(page, name));
    }),
  ),
  fc.constant(
    cmd("toast", "toast over the dialog", (m) => m.dialog && !m.inner, async (m, page) => {
      m.toastAt = Date.now();
      await press(page, layers(page).dialog.getByRole("button", { name: "Toast" }));
    }),
  ),
  fc.constant(
    cmd("escape", "Esc", (m) => m.dialog || m.alert !== "closed" || !!m.outer, async (m, page) => {
      if (m.dialog && m.inner) m.inner = null;
      else if (m.dialog) m.dialog = false;
      else if (m.alert !== "closed") {
        cov.guard("escape:alert_busy", m.alert === "busy");
        if (m.alert !== "busy") Object.assign(m, { alert: "closed", focus: "Revoke…" });
      } else m.outer = null;
      await page.keyboard.press("Escape");
    }),
  ),
  fc.boolean().map((shift) =>
    cmd("tab", shift ? "Shift+Tab" : "Tab", (m) => (m.dialog && !m.inner) || m.alert === "open" || m.alert === "error", async (_m, page) => {
      await page.keyboard.press(shift ? "Shift+Tab" : "Tab");
    }),
  ),
  fc.constant(
    cmd("backdrop", "press the backdrop", (m) => m.dialog && !m.inner && m.alert === "closed", async (m, page) => {
      m.dialog = false;
      await page.mouse.click(4, 4);
    }),
  ),
  fc.constant(
    cmd("open_alert", "open alert dialog", idle, async (m, page) => {
      Object.assign(m, { alert: "open", focus: "Revoke…" });
      await press(page, btn(page, "Revoke…"));
    }),
  ),
  fc.constant(
    cmd("confirm", "confirm (write in flight)", (m) => m.alert === "open" || m.alert === "error", async (m, page) => {
      m.alert = "busy";
      const b = layers(page).alert.getByRole("button", { name: "Revoke" });
      const before = await width(b);
      await press(page, b);
      await expect(b).toHaveAttribute("aria-busy", "true");
      expect(await width(b)).toBe(before);
      cov.invariant("stable_widths");
    }),
  ),
  fc.boolean().map((ok) =>
    cmd("settle", ok ? "write ok" : "write error", (m) => m.alert === "busy", async (m, page) => {
      m.alert = ok ? "closed" : "error";
      await page.evaluate((v) => window.lab.settle!(v), ok);
      if (!ok) {
        await expect(layers(page).alert.getByRole("alert")).toHaveText("key is in use");
        cov.fault("write_error", true);
      }
    }),
  ),
  fc.constantFrom<1440 | 390>(1440, 390).map((w) =>
    cmd("resize", `width ${w}`, () => true, async (m, page) => {
      cov.guard("resize:phone", w === 390);
      m.width = w;
      // A resize closes page-anchored menus? It must not: the model keeps them.
      await page.setViewportSize({ width: w, height: 900 });
    }),
  ),
  fc.boolean().map((reduced) =>
    cmd("motion", reduced ? "reduced motion" : "full motion", () => true, async (m, page) => {
      m.reduced = reduced;
      await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    }),
  ),
  fc.constantFrom<"dark" | "light">("dark", "light").map((theme) =>
    cmd("theme", theme, () => true, async (m, page) => {
      m.theme = theme;
      await page.evaluate((t) => (t === "light" ? (document.documentElement.dataset.theme = "light") : delete document.documentElement.dataset.theme), theme);
    }),
  ),
  fc.boolean().map((ok) =>
    cmd("copy", ok ? "copy" : "copy (clipboard refuses)", idle, async (m, page) => {
      cov.guard("copy:clipboard_ok", ok);
      m.focus = null;
      await page.evaluate((v) => (window.lab.copyOk = v), ok);
      const b = page.getByRole("button", { name: "Copy task link" });
      const before = await width(b);
      await b.click();
      if (ok) await expect(b).toContainText("Copied");
      await page.waitForTimeout(50);
      expect(await width(b)).toBe(before);
      expect(await b.locator('[data-hidden="false"]').textContent()).toBe(ok ? "Copied" : "Copy");
      cov.invariant("stable_widths");
      // Let "Copied" reset so the next copy starts from Copy.
      if (ok) await expect(b.locator('[data-hidden="false"]')).toHaveText("Copy", { timeout: 2500 });
    }),
  ),
];

// Opening a modal and settling a write lead to the deep states: weight them
// up so a few long sequences reach every layer combination.
const weighted = [...cmds, cmds[0], cmds[0], cmds[1], cmds[2], cmds[3], cmds[6], cmds[7], cmds[7], cmds[8], cmds[9], cmds[9], cmds[13]];
const start = fc.record({
  width: fc.constantFrom<1440 | 390>(1440, 390),
  reduced: fc.boolean(),
  theme: fc.constantFrom<"dark" | "light">("dark", "light"),
});

test("floating layers match the model in a real browser", async ({ page }) => {
  test.setTimeout(Math.max(180_000, config.cases * 40_000));
  await runMbt(
    fc.asyncProperty(start, mbtCommands(config, weighted, { maxCommands: 30, size: "max" }), async (s0, seq) => {
      cov.sequence();
      await page.setViewportSize({ width: s0.width, height: 900 });
      await page.emulateMedia({ reducedMotion: s0.reduced ? "reduce" : "no-preference" });
      await page.goto("/");
      await expect(btn(page, "Rename…")).toBeVisible();
      if (s0.theme === "light") await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
      const m: Model = {
        dialog: false,
        inner: null,
        outer: null,
        alert: "closed",
        toastAt: 0,
        ...s0,
        focus: null,
        copied: false,
      };
      cov.state(stateOf(m));
      await fc.asyncModelRun(() => ({ model: m, real: page }), seq);
    }),
    config,
    CMD,
  );
  cov.write(config, CMD);
  console.log(cov.markdown(config, CMD));
  expect(cov.missing()).toEqual({ states: [], transitions: [], guards: [], invariants: [], faults: [] });
});

test("toasts pause while hovered, errors are announced assertively, Dismiss closes", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => window.lab.toast!("error", "Revoke failed"));
  // The error is announced in an assertive live region (role=alert).
  await expect(page.getByRole("alert").filter({ hasText: "Revoke failed" })).toHaveCount(1);
  const t = page.locator("[data-kind='error']");
  await expect(t).toHaveAttribute("role", "alertdialog");
  await page.evaluate(() => window.lab.toast!("info", "Copied"));
  await expect(page.getByRole("region")).toHaveAttribute("aria-live", "polite");
  // Hovered: neither leaves after the 4s timeout.
  await page.locator("[data-kind='info']").hover();
  await page.waitForTimeout(4600);
  await expect(page.locator("[data-kind]")).toHaveCount(2);
  // Dismiss closes one at once; leaving lets the other time out.
  await page.locator("[data-kind='info']").getByRole("button", { name: "Dismiss" }).click();
  await expect(page.locator("[data-kind]")).toHaveCount(1);
  await page.mouse.move(10, 450);
  await expect(page.locator("[data-kind]")).toHaveCount(0, { timeout: 6000 });
});
