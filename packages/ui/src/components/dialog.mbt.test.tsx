// @vitest-environment jsdom
/**
 * Model-based tests of Dialog (plain and `frame`) and AlertDialog. Dialog:
 * open, Esc, the close button, an outside press, a footer action, Tab and
 * Shift+Tab, busy on and off, and an ActionMenu nested inside (Esc closes
 * only the topmost layer). AlertDialog: the confirm write is the mocked
 * boundary (in flight until the sequence settles it ok or with an error).
 * The models predict open/closed/busy/error, focus inside while open and
 * back on the opener after a close, layerOpen(), and every write call.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, deferred, eventually, finish, mount, settle, timeoutFor, SEED } from "../test/dom";
import { ActionMenu } from "./action-menu";
import { AlertDialog, Dialog, DialogClose, layerOpen } from "./dialog";
import styles from "./dialog.module.css";

type User = ReturnType<typeof mount>["user"];
const opener = (name: string) => screen.getByRole("button", { name });
const inside = (sel: string) => !!document.activeElement?.closest(sel);
const backdrop = () => document.querySelector(`.${styles.backdrop}`) as HTMLElement | null;

// ---- Dialog -----------------------------------------------------------

/** `pressed`: an outside press refused while busy moved focus to the page;
 * jsdom (no hit testing, no inert) neither tabs back in nor returns focus on
 * the next close, so focus checks pause until a reopen. The browser suite
 * (tests/overlays.mbt.spec.ts) checks focus there for real. */
type DModel = {
  frame: boolean;
  open: boolean;
  busy: boolean;
  menu: boolean;
  closes: number;
  returned: boolean;
  pressed: boolean;
};
type DReal = { user: User; set: { busy: (b: boolean) => void }; closed: () => number };

const config = mbtConfig({ seed: SEED });
const dcov = new Coverage("Dialog", {
  states: ["closed", "open", "busy", "menu", "closed:frame", "open:frame", "busy:frame", "menu:frame"],
  transitions: ["open", "escape", "close_button", "outside", "footer", "tab", "shift_tab", "busy", "menu_open", "menu_escape"],
  guards: ["dismiss:not_busy", "escape:menu_on_top"],
  invariants: ["open_iff_model", "aria_busy", "focus_inside", "focus_returns", "layer_open", "close_disabled_when_busy", "on_closed_once"],
});
const dstate = (m: DModel) =>
  `${!m.open ? "closed" : m.menu ? "menu" : m.busy ? "busy" : "open"}${m.frame ? ":frame" : ""}`;

async function dcheck(m: DModel, r: DReal) {
  await eventually(() => {
    const d = screen.queryByRole("dialog", { name: "Rename bot" });
    expect(!!d).toBe(m.open);
    dcov.invariant("open_iff_model");
    expect(layerOpen()).toBe(m.open);
    dcov.invariant("layer_open");
    expect(r.closed()).toBe(m.closes);
    dcov.invariant("on_closed_once");
    if (m.open) {
      expect(d!.getAttribute("aria-busy")).toBe(m.busy ? "true" : null);
      dcov.invariant("aria_busy");
      if (!m.pressed) {
        expect(inside('[role="dialog"]') || (m.menu && inside('[role="menu"]'))).toBe(true);
        dcov.invariant("focus_inside");
      }
      expect(!!screen.queryByRole("menu")).toBe(m.menu);
      // The plain dialog's X and a frame's own DialogClose alike.
      const x = screen.getAllByRole("button", { name: "Close" }).find((b) => b.closest('[role="dialog"]'))!;
      expect(x.getAttribute("aria-disabled")).toBe(m.busy ? "true" : null);
      dcov.invariant("close_disabled_when_busy");
    } else if (m.returned) {
      expect(document.activeElement).toBe(opener("Rename…"));
      dcov.invariant("focus_returns");
    }
  });
}

type DCmd = fc.AsyncCommand<DModel, DReal>;
const dcmd = (name: string, when: (m: Readonly<DModel>) => boolean, run: (m: DModel, r: DReal) => Promise<void>): DCmd => ({
  check: when,
  async run(m, r) {
    const from = dstate(m);
    await run(m, r);
    await settle();
    dcov.transition(from, name, dstate(m));
    await dcheck(m, r);
  },
  toString: () => name,
});
/** A dismissal (Esc, close button, outside press): refused while busy. */
const dismiss = (m: DModel, returned = true) => {
  dcov.guard("dismiss:not_busy", !m.busy);
  if (!m.busy) Object.assign(m, { open: false, closes: m.closes + 1, returned: returned && !m.pressed });
};
const open = (m: Readonly<DModel>) => m.open && !m.menu;
const dcmds = [
  fc.constant(
    dcmd("open", (m) => !m.open, async (m, r) => {
      Object.assign(m, { open: true, returned: false, pressed: false });
      await r.user.click(opener("Rename…"));
    }),
  ),
  fc.constant(
    dcmd("escape", open, async (m, r) => {
      dcov.guard("escape:menu_on_top", false);
      dismiss(m);
      await r.user.keyboard("{Escape}");
    }),
  ),
  fc.constant(
    dcmd("close_button", open, async (m, r) => {
      const x = screen.getAllByRole("button", { name: "Close" }).find((b) => b.closest('[role="dialog"]'))!;
      // While busy the X is aria-disabled (still focusable) and the dialog
      // refuses the close; a frame's own DialogClose likewise.
      dismiss(m);
      await r.user.click(x);
    }),
  ),
  fc.constant(
    dcmd("outside", open, async (m, r) => {
      // The press itself moves focus (to the page), so it is not returned.
      dismiss(m, false);
      if (m.open) m.pressed = true;
      await r.user.click(backdrop()!);
    }),
  ),
  fc.constant(
    dcmd("footer", open, async (m, r) => {
      // The consumer closes it itself (a finished write): not a dismissal.
      Object.assign(m, { open: false, closes: m.closes + 1, returned: !m.pressed, busy: false });
      await r.user.click(screen.getByRole("button", { name: "Done" }));
    }),
  ),
  fc.constant(dcmd("tab", open, async (_m, r) => void (await r.user.tab()))),
  fc.constant(dcmd("shift_tab", open, async (_m, r) => void (await r.user.tab({ shift: true })))),
  fc.boolean().map((b) => ({
    ...dcmd("busy", () => true, async (m, r) => {
      m.busy = b;
      act(() => r.set.busy(b));
    }),
    toString: () => `busy=${b}`,
  })),
  fc.constant(
    dcmd("menu_open", open, async (m, r) => {
      m.menu = true;
      await r.user.click(screen.getByRole("button", { name: "Bot actions" }));
    }),
  ),
  fc.constant(
    dcmd("menu_escape", (m) => m.open && m.menu, async (m, r) => {
      dcov.guard("escape:menu_on_top", true);
      m.menu = false;
      await r.user.keyboard("{Escape}");
    }),
  ),
];

function DHarness({ frame, real }: { frame: boolean; real: { busy?: (b: boolean) => void; closed: number } }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  real.busy = setBusy;
  const body = (
    <>
      <input aria-label="Name" />
      <ActionMenu label="Bot actions" items={[{ label: "Copy name", onSelect: () => {} }]} />
    </>
  );
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Rename…
      </button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Rename bot"
        busy={busy}
        frame={frame}
        onClosed={() => real.closed++}
        footer={
          <button type="button" onClick={() => (setBusy(false), setOpen(false))}>
            Done
          </button>
        }
      >
        {frame ? (
          <div>
            <DialogClose />
            {body}
            <button type="button" onClick={() => (setBusy(false), setOpen(false))}>
              Done
            </button>
          </div>
        ) : (
          body
        )}
      </Dialog>
    </>
  );
}

describe("Dialog model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(fc.boolean(), mbtCommands(config, dcmds, { maxCommands: 20 }), async (frame, seq) => {
          dcov.sequence();
          const real = { closed: 0 } as { busy?: (b: boolean) => void; closed: number };
          const { user } = mount(<DHarness frame={frame} real={real} />);
          const r: DReal = { user, set: { busy: (b) => real.busy!(b) }, closed: () => real.closed };
          const m: DModel = { frame, open: false, busy: false, menu: false, closes: 0, returned: false, pressed: false };
          dcov.state(dstate(m));
          await fc.asyncModelRun(() => ({ model: m, real: r }), seq);
          // The next sequence starts from a closed dialog: let this one finish.
          await settle();
        }),
        config,
        COMMAND,
      );
      finish(dcov, config);
    },
    timeoutFor(config, 800),
  );
});

// ---- AlertDialog --------------------------------------------------------

/** `pressed`: as Dialog's, after a refused outside press (jsdom moves focus to the page). */
type AModel = { open: boolean; busy: boolean; error: boolean; disabled: boolean; calls: number; returned: boolean; pressed: boolean };
type AReal = { user: User; calls: () => number; settle: (ok: boolean) => void; setDisabled: (d: boolean) => void };

const acov = new Coverage("AlertDialog", {
  states: ["closed", "open", "busy", "error"],
  transitions: ["open", "confirm", "settle", "cancel", "escape", "outside", "confirm_disabled"],
  guards: ["confirm:allowed", "dismiss:not_busy"],
  invariants: ["open_iff_model", "role_alertdialog", "error_alert", "cancel_disabled_when_busy", "confirm_busy", "confirm_disabled", "write_calls", "focus_inside", "focus_returns", "layer_open"],
  faults: ["write_error"],
});
const astate = (m: AModel) => (!m.open ? "closed" : m.busy ? "busy" : m.error ? "error" : "open");

async function acheck(m: AModel, r: AReal) {
  await eventually(() => {
    const d = screen.queryByRole("alertdialog", { name: "Revoke key?" });
    expect(!!d).toBe(m.open);
    acov.invariant("open_iff_model");
    expect(layerOpen()).toBe(m.open);
    acov.invariant("layer_open");
    expect(r.calls()).toBe(m.calls);
    acov.invariant("write_calls");
    if (m.open) {
      expect(screen.queryByRole("dialog")).toBeNull();
      acov.invariant("role_alertdialog");
      expect(d!.querySelector('[role="alert"]')?.textContent ?? null).toBe(m.error ? "key is in use" : null);
      acov.invariant("error_alert");
      const cancel = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
      const confirm = screen.getByRole("button", { name: "Revoke" }) as HTMLButtonElement;
      expect(cancel.disabled).toBe(m.busy);
      acov.invariant("cancel_disabled_when_busy");
      expect(confirm.getAttribute("aria-busy")).toBe(m.busy ? "true" : null);
      acov.invariant("confirm_busy");
      expect(confirm.getAttribute("aria-disabled")).toBe(m.disabled ? "true" : null);
      acov.invariant("confirm_disabled");
      // Steps click and press keys as a user does (focus follows), and
      // nothing puts focus back: a write going busy, failing or a disabled
      // confirm must not drop focus out of the dialog.
      if (!m.pressed) {
        expect(inside('[role="alertdialog"]')).toBe(true);
        acov.invariant("focus_inside");
      }
    } else if (m.returned) {
      expect(document.activeElement).toBe(opener("Revoke…"));
      acov.invariant("focus_returns");
    }
  });
}

type ACmd = fc.AsyncCommand<AModel, AReal>;
const acmd = (name: string, when: (m: Readonly<AModel>) => boolean, run: (m: AModel, r: AReal) => Promise<void>): ACmd => ({
  check: when,
  async run(m, r) {
    const from = astate(m);
    await run(m, r);
    await settle();
    acov.transition(from, name, astate(m));
    await acheck(m, r);
  },
  toString: () => name,
});
const adismiss = (m: AModel) => {
  acov.guard("dismiss:not_busy", !m.busy);
  if (!m.busy) Object.assign(m, { open: false, error: false, returned: true });
};
const acmds = [
  fc.constant(
    acmd("open", (m) => !m.open, async (m, r) => {
      Object.assign(m, { open: true, returned: false, pressed: false });
      await r.user.click(opener("Revoke…"));
    }),
  ),
  fc.constant(
    acmd("confirm", (m) => m.open, async (m, r) => {
      const allowed = !m.busy && !m.disabled;
      acov.guard("confirm:allowed", allowed);
      if (allowed) Object.assign(m, { busy: true, error: false, calls: m.calls + 1 });
      // A press on the confirm focuses it (aria-disabled: focus, no write).
      m.pressed = false;
      await r.user.click(screen.getByRole("button", { name: "Revoke" }));
    }),
  ),
  fc.boolean().map((ok) => ({
    ...acmd("settle", (m) => m.busy, async (m, r) => {
      m.busy = false;
      if (ok) Object.assign(m, { open: false, returned: true });
      else m.error = true;
      await act(async () => r.settle(ok));
      if (!ok) acov.fault("write_error", true);
    }),
    toString: () => `settle(${ok ? "ok" : "error"})`,
  })),
  fc.constant(
    acmd("cancel", (m) => m.open, async (m, r) => {
      if (!m.busy) m.pressed = false;
      adismiss(m);
      await r.user.click(screen.getByRole("button", { name: "Cancel" }));
    }),
  ),
  fc.constant(
    acmd("escape", (m) => m.open, async (m, r) => {
      adismiss(m);
      await r.user.keyboard("{Escape}");
    }),
  ),
  fc.constant(
    // An alert dialog never closes on an outside press.
    acmd("outside", (m) => m.open, async (m, r) => {
      m.pressed = true;
      await r.user.click(backdrop()!);
    }),
  ),
  fc.boolean().map((d) => ({
    ...acmd("confirm_disabled", () => true, async (m, r) => {
      m.disabled = d;
      act(() => r.setDisabled(d));
    }),
    toString: () => `confirmDisabled=${d}`,
  })),
];

function AHarness({ real }: { real: { calls: number; settle?: (ok: boolean) => void; setDisabled?: (d: boolean) => void } }) {
  const [open, setOpen] = useState(false);
  const [disabled, setDisabled] = useState(false);
  real.setDisabled = setDisabled;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Revoke…
      </button>
      <AlertDialog
        open={open}
        onOpenChange={setOpen}
        title="Revoke key?"
        description="Clients using it stop working."
        confirmLabel="Revoke"
        confirmDisabled={disabled}
        onConfirm={async () => {
          real.calls++;
          const d = deferred<boolean>();
          real.settle = d.resolve;
          if (!(await d.promise)) throw new Error("key is in use");
        }}
      />
    </>
  );
}

describe("AlertDialog model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, acmds, { maxCommands: 20 }), async (seq) => {
          acov.sequence();
          const real = { calls: 0 } as { calls: number; settle?: (ok: boolean) => void; setDisabled?: (d: boolean) => void };
          const { user } = mount(<AHarness real={real} />);
          const r: AReal = {
            user,
            calls: () => real.calls,
            settle: (ok) => real.settle!(ok),
            setDisabled: (d) => real.setDisabled!(d),
          };
          const m: AModel = { open: false, busy: false, error: false, disabled: false, calls: 0, returned: false, pressed: false };
          acov.state(astate(m));
          await fc.asyncModelRun(() => ({ model: m, real: r }), seq);
          await settle();
        }),
        config,
        COMMAND,
      );
      finish(acov, config);
    },
    timeoutFor(config, 800),
  );
});
