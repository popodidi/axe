/**
 * The steps of `axe rc run` (shared/rc.ts `RcStep`): reading the list, and
 * filling `@N.field` with a field of step N's result. RcHost carries them out.
 */
import { RC_RUN_MAX_STEPS, RC_WAIT_MAX_MS, rcError, type RcError } from "../../shared/rc";

export type ParsedStep = { verb: "set" | "do" | "show" | "wait"; path?: string; body: unknown; timeoutMs?: number };

type Bad = { ok: false; error: RcError };
const bad = (message: string, hint?: string): Bad => ({ ok: false, error: rcError(400, "rc_invalid", message, hint) });
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const REF = /^@([1-9]\d?)\.([A-Za-z0-9_.]+)$/;
const FORMS = 'a step is {"set": {path: value}}, {"do": action, "args": {}}, {"show": [path]} or {"wait": paneId, "timeout_ms": 5000}';

function parseStep(raw: unknown): ParsedStep | string {
  if (!object(raw)) return "not an object";
  const allowed: Record<string, string[]> = { set: ["set"], do: ["do", "args"], show: ["show"], wait: ["wait", "timeout_ms"] };
  const verb = Object.keys(allowed).filter((k) => k in raw);
  if (verb.length !== 1) return "name one of set, do, show and wait";
  const extra = Object.keys(raw).find((k) => !allowed[verb[0]].includes(k));
  if (extra) return `${verb[0]} takes no ${extra}`;
  switch (verb[0]) {
    case "set":
      return object(raw.set) && Object.keys(raw.set).length ? { verb: "set", body: raw.set } : "set takes an object of path -> value";
    case "do":
      if (typeof raw.do !== "string") return "do takes an action's name";
      if (raw.args !== undefined && !object(raw.args)) return "args is an object";
      return { verb: "do", path: raw.do, body: raw.args ?? {} };
    case "show":
      return Array.isArray(raw.show) && raw.show.length && raw.show.every((p) => typeof p === "string") ? { verb: "show", body: { paths: raw.show } } : "show takes a list of paths";
    default: {
      if (typeof raw.wait !== "string" || !raw.wait) return "wait takes a paneId";
      const ms = raw.timeout_ms;
      if (ms !== undefined && (typeof ms !== "number" || !Number.isFinite(ms) || ms < 100 || ms > RC_WAIT_MAX_MS)) return `timeout_ms is 100 to ${RC_WAIT_MAX_MS}`;
      return { verb: "wait", path: raw.wait, body: null, ...(ms !== undefined ? { timeoutMs: ms as number } : {}) };
    }
  }
}

/** The `steps` of a run, or what is wrong with them. */
export function parseSteps(body: unknown): { ok: true; steps: ParsedStep[] } | Bad {
  const raw = object(body) ? body.steps : null;
  if (!Array.isArray(raw) || !raw.length) return bad("run takes steps: a list of at least one", FORMS);
  if (raw.length > RC_RUN_MAX_STEPS) return bad(`a run takes at most ${RC_RUN_MAX_STEPS} steps, not ${raw.length}; nothing was changed`);
  const steps: ParsedStep[] = [];
  for (const [i, r] of raw.entries()) {
    const s = parseStep(r);
    if (typeof s === "string") return bad(`step ${i + 1}: ${s}; nothing was changed`, FORMS);
    const later = stepRefs(s).find(([, n]) => n > i);
    if (later) return bad(`step ${i + 1} (${stepText(s)}): ${later[0]} is not an earlier step; nothing was changed`);
    steps.push(s);
  }
  return { ok: true, steps };
}

/** Every reference in a step: its text and the step it names. */
export function stepRefs(s: ParsedStep): [string, number][] {
  const out: [string, number][] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      const m = REF.exec(v);
      if (m) out.push([v, Number(m[1])]);
    } else if (typeof v === "object" && v !== null) Object.values(v).forEach(walk);
  };
  if (s.verb === "wait") walk(s.path);
  walk(s.body);
  return out;
}

/** `path` in `value`; a key may itself hold dots (`state.companion.form`). */
function field(value: unknown, path: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const o = value as Record<string, unknown>;
  if (Object.hasOwn(o, path)) return o[path];
  const dot = path.indexOf(".");
  return dot > 0 && Object.hasOwn(o, path.slice(0, dot)) ? field(o[path.slice(0, dot)], path.slice(dot + 1)) : undefined;
}

/** `s` with its references filled from the results so far (`results[0]` is step 1's). */
export function fillRefs(s: ParsedStep, results: unknown[]): { ok: true; step: ParsedStep } | Bad {
  let missing: Bad | null = null;
  const fill = (v: unknown): unknown => {
    if (typeof v === "string") {
      const m = REF.exec(v);
      if (!m) return v;
      const from = results[Number(m[1]) - 1];
      const got = field(from, m[2]);
      if (got === undefined) missing ??= bad(`${v}: step ${m[1]} returned no ${m[2]}`, object(from) ? `it returned ${Object.keys(from).join(", ") || "nothing"}` : undefined);
      return got;
    }
    if (Array.isArray(v)) return v.map(fill);
    return object(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
  };
  const path = s.verb === "wait" ? fill(s.path) : s.path;
  const body = fill(s.body);
  if (missing) return missing;
  if (s.verb === "wait" && typeof path !== "string") return bad(`wait takes a paneId, and ${s.path} is not one`);
  return { ok: true, step: { ...s, path: path as string | undefined, body } };
}

/** A step in a few words, for errors and the answer: `do workspace.pane.open`. */
export function stepText(s: ParsedStep): string {
  if (s.verb === "set") return `set ${Object.keys(s.body as object).join(", ")}`;
  if (s.verb === "show") return `show ${(s.body as { paths: string[] }).paths.join(", ")}`;
  return `${s.verb} ${s.path}`;
}
