// @vitest-environment jsdom
/**
 * Model-based test of the Toast stack (fake timers): pushes of each kind,
 * dismissals (the `useToast().dismiss` API) and time passing (auto-dismiss
 * after 4s). The model predicts which toasts are shown (the newest 3, newest
 * first; older ones wait, limited), their roles (errors are alert dialogs,
 * the rest dialogs in a polite live region) and when each leaves. The
 * Dismiss button, pausing on hover and the assertive announcement of errors
 * depend on real pointer and focus-visible events, which jsdom lacks: the
 * browser suite (tests/overlays.mbt.spec.ts) checks those.
 */
import { act, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, finish, mount, timeoutFor, SEED } from "../test/dom";
import { TOAST_LIMIT, TOAST_TIMEOUT_MS, ToastProvider, useToast, type ToastApi, type ToastKind } from "./toast";

/** Every step ends with this much time for transitions (in the model too). */
const FLUSH_MS = 50;
type T = { n: number; kind: ToastKind; left: number };
type Model = { toasts: T[]; next: number };
type Real = { api: { current?: ToastApi }; ids: Map<number, string> };

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("Toast", {
  states: ["empty", "some", "full", "overflow"],
  transitions: ["push", "dismiss", "time"],
  guards: ["push:over_limit", "time:expires"],
  invariants: ["shown_newest_first", "limited_count", "roles_by_kind", "polite_region", "kind_attr"],
});
const stateOf = (m: Model) => {
  const n = m.toasts.length;
  return n === 0 ? "empty" : n < TOAST_LIMIT ? "some" : n === TOAST_LIMIT ? "full" : "overflow";
};

/** Time passes for the model: toasts count down and leave at 0. */
function tick(m: Model, ms: number) {
  m.toasts.forEach((t) => (t.left -= ms));
  m.toasts = m.toasts.filter((t) => t.left > 0);
}
/** Fake time passes in 10ms slices (whole ones past the first 50ms), so
 * React commits and Base UI's transition frames run between timers. */
async function advance(ms: number) {
  let left = ms;
  while (left > 0) {
    const slice = left > FLUSH_MS ? left - FLUSH_MS : Math.min(10, left);
    await act(async () => void vi.advanceTimersByTime(slice));
    left -= slice;
  }
}

function check(m: Model) {
  const roots = [...document.querySelectorAll<HTMLElement>("[data-kind]")];
  const shown = roots.filter((r) => !r.hasAttribute("data-limited"));
  const expected = [...m.toasts].reverse();
  expect(shown.map((r) => r.textContent)).toEqual(expected.slice(0, TOAST_LIMIT).map((t) => `T${t.n}`));
  cov.invariant("shown_newest_first");
  expect(roots.length - shown.length).toBe(Math.max(0, m.toasts.length - TOAST_LIMIT));
  cov.invariant("limited_count");
  roots.forEach((r) => {
    const t = m.toasts.find((x) => `T${x.n}` === r.textContent)!;
    expect(r.getAttribute("data-kind")).toBe(t.kind);
    expect(r.getAttribute("role")).toBe(t.kind === "error" ? "alertdialog" : "dialog");
  });
  cov.invariant("kind_attr");
  cov.invariant("roles_by_kind");
  if (m.toasts.length) {
    expect(screen.getByRole("region").getAttribute("aria-live")).toBe("polite");
    cov.invariant("polite_region");
  }
}

type Cmd = fc.AsyncCommand<Model, Real>;
const cmd = (name: string, label: string, when: (m: Readonly<Model>) => boolean, run: (m: Model, r: Real) => Promise<void>): Cmd => ({
  check: when,
  async run(m, r) {
    const from = stateOf(m);
    await run(m, r);
    tick(m, FLUSH_MS);
    await advance(FLUSH_MS);
    cov.transition(from, name, stateOf(m));
    check(m);
  },
  toString: () => label,
});
const cmds = [
  fc.constantFrom<ToastKind>("info", "success", "error").map((kind) =>
    cmd("push", `push(${kind})`, () => true, async (m, r) => {
      cov.guard("push:over_limit", m.toasts.length >= TOAST_LIMIT);
      const n = m.next++;
      m.toasts.push({ n, kind, left: TOAST_TIMEOUT_MS });
      act(() => void r.ids.set(n, r.api.current![kind](`T${n}`)));
    }),
  ),
  fc.nat({ max: TOAST_LIMIT - 1 }).map((i) =>
    cmd("dismiss", `dismiss(#${i + 1})`, (m) => m.toasts.length > i, async (m, r) => {
      const shown = [...m.toasts].reverse().slice(0, TOAST_LIMIT);
      m.toasts = m.toasts.filter((t) => t !== shown[i]);
      act(() => r.api.current!.dismiss(r.ids.get(shown[i].n)!));
    }),
  ),
  fc.constantFrom(1000, 2500, 4500).map((ms) =>
    cmd("time", `wait(${ms}ms)`, () => true, async (m) => {
      const before = m.toasts.length;
      tick(m, ms);
      cov.guard("time:expires", m.toasts.length < before);
      await advance(ms);
    }),
  ),
];

function Bind({ api }: { api: { current?: ToastApi } }) {
  api.current = useToast();
  return <button type="button">Elsewhere</button>;
}

beforeAll(() => vi.useFakeTimers());
afterAll(() => vi.useRealTimers());

describe("Toast model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, cmds, { maxCommands: 20 }), async (seq) => {
          cov.sequence();
          const api: { current?: ToastApi } = {};
          mount(
            <ToastProvider>
              <Bind api={api} />
            </ToastProvider>,
          );
          const m: Model = { toasts: [], next: 1 };
          cov.state(stateOf(m));
          await fc.asyncModelRun(() => ({ model: m, real: { api, ids: new Map() } }), seq);
        }),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config, 800),
  );
});
