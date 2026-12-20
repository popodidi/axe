// @vitest-environment jsdom
/**
 * Model-based test of the Settings sheet (option A, store doc
 * harvis/docs/decisions/axe-desktop-settings-design.md): the real App on a
 * MockApi with an active local profile and an idle remote one. Generated
 * sequences move through the rail, inspect the other profile, rename,
 * save (sometimes failing), discard and close. A reference model predicts
 * after every step:
 *
 * - rail: exactly one item is current, and the pane is titled after it;
 * - scope: a Profile section names the inspected profile (idle or not) and
 *   carries its tools (Copy Shell Env; Open Portal only when active) and the
 *   idle note; an Axe Desktop section has none of them and says app settings
 *   apply at once, with no Save;
 * - save model: the Save bar shows only on a Profile section with unsaved
 *   edits, edits survive moving between sections, and picking another
 *   profile or closing with edits asks to discard them first;
 * - the profile writes are exactly the model's saves.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "@axe-os/ui/testing";
import { MockApi } from "../test/mock-api";
import { COMMAND, SEED, eventually, mountApp, settle } from "../test/render";
import { goTo, inspect, openSettings, rail, type SectionName } from "../test/settings";

const SECTIONS: SectionName[] = ["Connection", "Local Node", "General", "CLI", "Updates"];
const PROFILE: SectionName[] = ["Connection", "Local Node"];
type Id = "this-mac" | "hlab";
const ACTIVE: Id = "this-mac";

type Model = {
  open: boolean;
  section: SectionName;
  inspected: Id;
  /** Saved names, and the name field (an edit when they differ). */
  saved: Record<Id, string>;
  name: string;
  saves: number;
  note: "saved" | "error" | null;
  /** The discard prompt and what it guards. */
  discard: { then: "close" } | { then: "pick"; id: Id } | null;
};
type Real = { api: MockApi; app: ReturnType<typeof mountApp> };

const config = mbtConfig({ cases: 40, seed: SEED });
const cov = new Coverage("desktop-settings", {
  states: ["profile", "app", "dirty", "discard_prompt", "closed"],
  transitions: ["go", "rename", "save", "discard", "pick", "confirm_discard", "keep_editing", "close", "reopen"],
  guards: ["save:needs_edit", "pick:edits_ask_first", "close:edits_ask_first"],
  invariants: ["one_current_item", "scope_header", "profile_tools", "idle_note", "save_bar_scope", "edits_survive_navigation", "writes"],
  faults: ["save_failed"],
});

const isProfile = (m: Model) => PROFILE.includes(m.section);
const dirty = (m: Model) => m.name.trim() !== "" && m.name.trim() !== m.saved[m.inspected];
const stateOf = (m: Model) => (!m.open ? "closed" : m.discard ? "discard_prompt" : dirty(m) && isProfile(m) ? "dirty" : isProfile(m) ? "profile" : "app");
const dialog = () => screen.queryByRole("dialog", { name: "Settings" });

async function check(m: Model, r: Real) {
  await eventually(() => expect(r.api.calls.filter((c) => c.method === "updateProfile").length).toBe(m.saves));
  cov.invariant("writes");
  if (!m.open) {
    await eventually(() => expect(dialog()).toBeNull());
    return;
  }
  // The prompt is modal: the sheet behind it is hidden from assistive tech.
  await eventually(() => expect(!!screen.queryByRole("alertdialog", { name: "Discard unsaved changes?" })).toBe(!!m.discard));
  if (m.discard) {
    expect(screen.queryByRole("dialog", { name: "Settings", hidden: true })).toBeTruthy();
    return;
  }
  const d = dialog()!;
  expect(d).toBeTruthy();
  const current = within(rail(d))
    .getAllByRole("button")
    .filter((b) => b.getAttribute("aria-current") === "page")
    .map((b) => b.textContent);
  expect(current).toEqual([m.section]);
  expect(within(d).getByRole("heading", { level: 2, name: m.section })).toBeTruthy();
  cov.invariant("one_current_item");

  const active = m.inspected === ACTIVE;
  const scope = within(d).getByTestId("settings-scope").textContent;
  expect(scope).toBe(isProfile(m) ? `Profile · ${m.saved[m.inspected]}${active ? "" : " (idle)"}` : "Axe · This Mac");
  expect(within(rail(d)).getByRole("combobox", { name: "Profile" }).dataset.value).toBe(m.inspected);
  cov.invariant("scope_header");

  const portal = within(d).queryByRole("button", { name: "Open Portal ↗" }) as HTMLButtonElement | null;
  expect(!!within(d).queryByRole("button", { name: "Copy Shell Env" })).toBe(isProfile(m));
  expect(!!portal).toBe(isProfile(m));
  if (portal) expect(portal.disabled).toBe(!active);
  cov.invariant("profile_tools");
  expect(!!within(d).queryByRole("button", { name: "Switch to this profile" })).toBe(isProfile(m) && !active);
  cov.invariant("idle_note");

  const save = within(d).queryByRole("button", { name: /^Save/ });
  expect(!!save).toBe(isProfile(m) && dirty(m));
  expect(!!within(d).queryByRole("button", { name: "Discard" })).toBe(isProfile(m) && dirty(m));
  expect(!!within(d).queryByText("App settings apply immediately")).toBe(!isProfile(m));
  expect(!!within(d).queryByRole("alert")).toBe(isProfile(m) && m.note === "error");
  expect(within(d).queryByRole("status")?.textContent === "Saved").toBe(isProfile(m) && m.note === "saved");
  cov.invariant("save_bar_scope");

  if (m.section === "Connection") {
    expect((within(d).getByLabelText("Profile name") as HTMLInputElement).value).toBe(m.name);
    cov.invariant("edits_survive_navigation");
  }
}

abstract class Cmd implements fc.AsyncCommand<Model, Real> {
  abstract name: string;
  abstract check(m: Readonly<Model>): boolean;
  abstract apply(m: Model, r: Real): Promise<void>;
  async run(m: Model, r: Real) {
    const from = stateOf(m);
    await this.apply(m, r);
    await settle();
    cov.transition(from, this.name, stateOf(m));
    cov.state(stateOf(m));
    await check(m, r);
  }
  toString() {
    return this.name;
  }
}

const idle = (m: Readonly<Model>) => m.open && !m.discard;
const reset = (m: Model) => {
  m.name = m.saved[m.inspected];
  m.note = null;
};

class Go extends Cmd {
  name = "go";
  constructor(readonly to: SectionName) {
    super();
  }
  check = idle;
  async apply(m: Model, r: Real) {
    await goTo(r.app.user, dialog()!, this.to);
    m.section = this.to;
  }
  toString = () => `go(${this.to})`;
}

class Rename extends Cmd {
  name = "rename";
  constructor(readonly to: string) {
    super();
  }
  check = idle;
  async apply(m: Model, r: Real) {
    // The name lives on Connection: go there first.
    if (m.section !== "Connection") await goTo(r.app.user, dialog()!, "Connection");
    m.section = "Connection";
    const input = within(dialog()!).getByLabelText("Profile name");
    await r.app.user.clear(input);
    await r.app.user.type(input, this.to);
    m.name = this.to;
  }
  toString = () => `rename(${this.to})`;
}

class Save extends Cmd {
  name = "save";
  /** Main fails the write (profiles.json): the edit stays, an alert says why. */
  constructor(readonly fail: boolean) {
    super();
  }
  check = (m: Readonly<Model>) => {
    const ok = idle(m) && isProfile(m) && dirty(m);
    if (idle(m) && isProfile(m)) cov.guard("save:needs_edit", ok);
    return ok;
  };
  async apply(m: Model, r: Real) {
    if (this.fail) r.api.failing.set("updateProfile", { status: 500, error: "could not write profiles.json" });
    // A rename alone never reconnects: the plain Save.
    await r.app.user.click(within(dialog()!).getByRole("button", { name: "Save" }));
    m.saves++;
    if (this.fail) {
      m.note = "error";
      await eventually(() => expect(within(dialog()!).getByRole("alert")).toBeTruthy());
      r.api.failing.delete("updateProfile");
      cov.fault("save_failed", true);
      return;
    }
    m.saved[m.inspected] = m.name.trim();
    m.note = "saved";
  }
  toString = () => `save(${this.fail ? "fail" : "ok"})`;
}

class Discard extends Cmd {
  name = "discard";
  check = (m: Readonly<Model>) => idle(m) && isProfile(m) && dirty(m);
  async apply(m: Model, r: Real) {
    await r.app.user.click(within(dialog()!).getByRole("button", { name: "Discard" }));
    reset(m);
  }
}

class Pick extends Cmd {
  name = "pick";
  check = idle;
  async apply(m: Model, r: Real) {
    const other: Id = m.inspected === "this-mac" ? "hlab" : "this-mac";
    await inspect(r.app.user, dialog()!, other);
    cov.guard("pick:edits_ask_first", !dirty(m));
    if (dirty(m)) m.discard = { then: "pick", id: other };
    else {
      m.inspected = other;
      reset(m);
    }
  }
}

class Close extends Cmd {
  name = "close";
  check = idle;
  async apply(m: Model) {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    cov.guard("close:edits_ask_first", !dirty(m));
    if (dirty(m)) m.discard = { then: "close" };
    else m.open = false;
  }
}

class Answer extends Cmd {
  name: string;
  constructor(readonly yes: boolean) {
    super();
    this.name = yes ? "confirm_discard" : "keep_editing";
  }
  check = (m: Readonly<Model>) => m.open && !!m.discard;
  async apply(m: Model, r: Real) {
    const ask = screen.getByRole("alertdialog", { name: "Discard unsaved changes?" });
    await r.app.user.click(within(ask).getByRole("button", { name: this.yes ? "Discard" : "Cancel" }));
    const d = m.discard!;
    m.discard = null;
    if (!this.yes) return;
    reset(m);
    if (d.then === "close") m.open = false;
    else {
      m.inspected = d.id;
      reset(m);
    }
  }
}

class Reopen extends Cmd {
  name = "reopen";
  check = (m: Readonly<Model>) => !m.open;
  async apply(m: Model, r: Real) {
    await openSettings(r.app.user);
    m.open = true;
    // Settings reopens on the section shown last (task 4157).
    m.inspected = ACTIVE;
    reset(m);
  }
}

const rename = fc.constantFrom("Studio", "Lab", "This Mac", "Home Lab").map((n) => new Rename(n));
const commands = [
  fc.constantFrom(...SECTIONS).map((s) => new Go(s)),
  rename,
  rename,
  fc.boolean().map((f) => new Save(f)),
  fc.boolean().map((f) => new Save(f)),
  fc.constant(new Discard()),
  fc.constant(new Pick()),
  fc.constant(new Close()),
  fc.boolean().map((y) => new Answer(y)),
  fc.boolean().map((y) => new Answer(y)),
  fc.constant(new Reopen()),
];

function twoProfiles() {
  const api = new MockApi();
  api.setProfiles({
    profiles: [
      ...api.profiles.profiles,
      { id: "hlab", name: "Home Lab", server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: false }, client: {} },
    ],
  });
  return api;
}

describe("Settings sheet: rail, scope and save model (MBT)", () => {
  it(
    "matches the model over generated sequences",
    async () => {
      await runMbt(
        fc.asyncProperty(fc.boolean(), mbtCommands(config, commands, { maxCommands: 16, size: "+2" }), async (edited, cmds) => {
          cov.sequence();
          const api = twoProfiles();
          const app = mountApp(api);
          await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
          const real: Real = { api, app };
          await openSettings(app.user);
          api.calls.length = 0;
          const model: Model = {
            open: true,
            section: "Connection",
            inspected: ACTIVE,
            saved: { "this-mac": "This Mac", hlab: "Home Lab" },
            name: "This Mac",
            saves: 0,
            note: null,
            discard: null,
          };
          cov.transition("start", "open", stateOf(model));
          cov.state(stateOf(model));
          await check(model, real);
          // Half the runs start with an unsaved edit.
          if (edited) await new Rename("Studio").run(model, real);
          await fc.asyncModelRun(() => ({ model, real }), cmds);
          app.unmount();
        }),
        config,
        COMMAND,
      );
      cov.write(config, COMMAND);
      console.log(cov.markdown(config, COMMAND));
      const missing = cov.missing();
      expect(missing.states).toEqual([]);
      expect(missing.transitions).toEqual([]);
      expect(missing.invariants).toEqual([]);
      expect(missing.guards).toEqual([]);
      expect(missing.faults).toEqual([]);
    },
    Math.max(120_000, config.cases * 4000),
  );
});
