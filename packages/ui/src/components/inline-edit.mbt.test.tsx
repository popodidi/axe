// @vitest-environment jsdom
/**
 * Model-based test of InlineEdit, text and picker (`options`) modes. The
 * write behind onCommit is the mocked boundary: each commit stays in flight
 * until the sequence settles it (ok, or an error); the server's value can
 * move at any time and the field can be disabled. The model predicts rest /
 * editing / saving, the draft, the text shown (the saving value, dimmed),
 * every onCommit call (never for an unchanged value, never twice) and where
 * focus lands after Enter, Esc and blur.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, deferred, eventually, finish, mount, timeoutFor, SEED } from "../test/dom";
import { InlineEdit } from "./inline-edit";
import type { Option } from "./select";

const OPTIONS: Option[] = [
  { value: "claude-1", label: "Claude" },
  { value: "codex-1", label: "Codex" },
  { value: "pi-1", label: "Pi" },
];
const TEXTS = ["", "atlas", "orbit"];

type Mode = "rest" | "editing" | "saving";
type Model = {
  picker: boolean;
  mode: Mode;
  value: string;
  draft: string;
  saving: string | null;
  disabled: boolean;
  calls: string[];
  focus: "rest" | "editor" | "elsewhere" | "any";
};
type Real = {
  user: ReturnType<typeof mount>["user"];
  calls: string[];
  inflight: { settle?: (ok: boolean) => void };
  setValue: (v: string) => void;
  setDisabled: (v: boolean) => void;
};

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("InlineEdit", {
  states: ["rest", "editing", "saving", "rest:picker", "editing:picker", "saving:picker"],
  transitions: ["open", "type", "enter", "escape", "blur", "pick", "settle", "server", "disable"],
  guards: ["open:allowed", "commit:changed", "blur:dirty", "pick:changed"],
  invariants: ["mode", "draft", "shown_text", "commit_calls", "saving_attr", "disabled_attr", "focus"],
  faults: ["write_error"],
});
const stateOf = (m: Model) => `${m.mode}${m.picker ? ":picker" : ""}`;
const label = (m: Model, v: string) => (m.picker ? (OPTIONS.find((o) => o.value === v)?.label ?? v) : v);

/** Where focus lands when the editor closes: back on the text (unless the
 * field was disabled meanwhile: a disabled button cannot take focus), or
 * where the blur sent it. */
const back = (m: Model, refocus: boolean): Model["focus"] => (!refocus ? "elsewhere" : m.disabled ? "any" : "rest");

function commit(m: Model, next: string, refocus: boolean) {
  const changed = next !== m.value;
  cov.guard("commit:changed", changed);
  m.mode = changed ? "saving" : "rest";
  m.focus = back(m, refocus);
  if (changed) {
    m.saving = next;
    m.calls.push(next);
  }
}

const restButton = () => screen.queryByRole("button", { name: /^Instance name: .*\. Edit$/ });
const editor = (m: Model) =>
  m.picker ? screen.queryByRole("combobox", { name: "Instance name" }) : screen.queryByRole("textbox", { name: "Instance name" });

async function check(m: Model, r: Real) {
  await eventually(() => {
    const b = restButton();
    const e = editor(m);
    expect(m.mode === "editing" ? !!e && !b : !!b && !e).toBe(true);
    cov.invariant("mode");
    if (m.mode === "editing") {
      expect(m.picker ? e!.getAttribute("data-value") : (e as HTMLInputElement).value).toBe(m.draft);
      cov.invariant("draft");
    } else {
      const text = label(m, m.saving ?? m.value);
      expect(b!.getAttribute("aria-label")).toBe(`Instance name: ${text || "unnamed"}. Edit`);
      cov.invariant("shown_text");
      expect(b!.hasAttribute("data-saving")).toBe(m.mode === "saving");
      cov.invariant("saving_attr");
      expect((b as HTMLButtonElement).disabled).toBe(m.disabled);
      cov.invariant("disabled_attr");
    }
    expect(r.calls).toEqual(m.calls);
    cov.invariant("commit_calls");
    const a = document.activeElement;
    if (m.focus === "rest" && m.mode !== "editing") expect(a).toBe(b);
    if (m.focus === "editor" && m.mode === "editing") expect(a).toBe(e);
    if (m.focus === "elsewhere") expect(a).toBe(screen.getByRole("button", { name: "Elsewhere" }));
    cov.invariant("focus");
  });
}

type Cmd = fc.AsyncCommand<Model, Real>;
const cmd = (
  name: string,
  text: string,
  when: (m: Readonly<Model>) => boolean,
  run: (m: Model, r: Real) => Promise<void>,
): Cmd => ({
  check: when,
  async run(m, r) {
    const from = stateOf(m);
    await run(m, r);
    cov.transition(from, name, stateOf(m));
    await check(m, r);
  },
  toString: () => text,
});
const editing = (m: Readonly<Model>) => m.mode === "editing";
const focusEditor = (m: Model) => act(() => editor(m)!.focus());

const cmds = [
  fc.constant(
    cmd("open", "open", (m) => m.mode !== "editing", async (m) => {
      const allowed = !m.disabled && m.mode === "rest";
      cov.guard("open:allowed", allowed);
      if (allowed) Object.assign(m, { mode: "editing", draft: m.value, focus: m.picker ? "editor" : "any" });
      // A disabled button takes no click; a saving one ignores it.
      fireEvent.click(restButton()!);
    }),
  ),
  fc.constantFrom(...TEXTS).map((t) =>
    cmd("type", `type(${JSON.stringify(t)})`, (m) => editing(m) && !m.picker, async (m) => {
      m.draft = t;
      m.focus = "editor";
      focusEditor(m);
      fireEvent.change(editor(m)!, { target: { value: t } });
    }),
  ),
  fc.constant(
    cmd("enter", "Enter", (m) => editing(m) && !m.picker, async (m, r) => {
      focusEditor(m);
      commit(m, m.draft, true);
      await r.user.keyboard("{Enter}");
    }),
  ),
  fc.constant(
    cmd("escape", "Esc", editing, async (m, r) => {
      focusEditor(m);
      Object.assign(m, { mode: "rest", focus: back(m, true) });
      await r.user.keyboard("{Escape}");
    }),
  ),
  fc.constant(
    cmd("blur", "blur", editing, async (m, r) => {
      focusEditor(m);
      const dirty = !m.picker && m.draft !== m.value;
      cov.guard("blur:dirty", dirty);
      if (dirty) commit(m, m.draft, false);
      else Object.assign(m, { mode: "rest", focus: "elsewhere" });
      await r.user.click(screen.getByRole("button", { name: "Elsewhere" }));
    }),
  ),
  fc.constantFrom(...OPTIONS).map((o) =>
    cmd("pick", `pick(${o.label})`, (m) => editing(m) && m.picker, async (m, r) => {
      focusEditor(m);
      const changed = o.value !== m.draft;
      cov.guard("pick:changed", changed);
      if (changed) commit(m, o.value, true);
      else m.focus = "editor";
      await r.user.click(editor(m) ?? screen.getByRole("combobox"));
      await r.user.click(screen.getByRole("option", { name: o.label }));
    }),
  ),
  fc.boolean().map((ok) =>
    cmd("settle", ok ? "settle(ok)" : "settle(error)", (m) => m.mode === "saving", async (m, r) => {
      const next = m.saving!;
      m.saving = null;
      if (ok) Object.assign(m, { mode: "rest", value: next });
      else Object.assign(m, { mode: "editing", draft: next, focus: "any" });
      await act(async () => r.inflight.settle!(ok));
      if (!ok) cov.fault("write_error", true);
    }),
  ),
  fc.constantFrom("atlas", "orbit", "claude-1", "pi-1").map((v) =>
    cmd("server", `server(${v})`, () => true, async (m, r) => {
      m.value = v;
      act(() => r.setValue(v));
    }),
  ),
  fc.boolean().map((d) =>
    cmd("disable", `disabled=${d}`, () => true, async (m, r) => {
      m.disabled = d;
      if (d && m.focus === "rest") m.focus = "any";
      act(() => r.setDisabled(d));
    }),
  ),
];

function Harness({ picker, start, real }: { picker: boolean; start: string; real: Real }) {
  const [value, setValue] = useState(start);
  const [disabled, setDisabled] = useState(false);
  real.setValue = setValue;
  real.setDisabled = setDisabled;
  return (
    <div>
      <InlineEdit
        value={value}
        label="Instance name"
        placeholder="unnamed"
        options={picker ? OPTIONS : undefined}
        disabled={disabled}
        onCommit={async (next) => {
          real.calls.push(next);
          const d = deferred<boolean>();
          real.inflight.settle = d.resolve;
          if (!(await d.promise)) throw new Error("write failed");
          setValue(next);
        }}
      />
      <button type="button">Elsewhere</button>
    </div>
  );
}

describe("InlineEdit model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(fc.boolean(), mbtCommands(config, cmds, { maxCommands: 20 }), async (picker, seq) => {
          cov.sequence();
          const start = picker ? "claude-1" : "atlas";
          const real = { calls: [], inflight: {} } as unknown as Real;
          const { user } = mount(<Harness picker={picker} start={start} real={real} />);
          real.user = user;
          const m: Model = { picker, mode: "rest", value: start, draft: start, saving: null, disabled: false, calls: [], focus: "any" };
          cov.state(stateOf(m));
          await check(m, real);
          await fc.asyncModelRun(() => ({ model: m, real }), seq);
        }),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config),
  );
});

describe("InlineEdit refocus", () => {
  it("a reopen drops the pending refocus, so it cannot pull focus back after the user moves on", () => {
    const frames: (FrameRequestCallback | null)[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => void (frames[id - 1] = null));
    try {
      mount(
        <div>
          <InlineEdit value="atlas" label="Instance name" onCommit={async () => {}} />
          <button type="button">Elsewhere</button>
        </div>,
      );
      fireEvent.click(restButton()!);
      // Esc returns focus to the button on the next frame...
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Instance name" }), { key: "Escape" });
      // ...but the user reopens before it and then leaves for another control.
      fireEvent.click(restButton()!);
      act(() => screen.getByRole("textbox", { name: "Instance name" }).focus());
      const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
      act(() => elsewhere.focus());
      expect(restButton()).toBeTruthy();
      act(() => frames.splice(0).forEach((f) => f?.(0)));
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      raf.mockRestore();
      caf.mockRestore();
    }
  });
});
