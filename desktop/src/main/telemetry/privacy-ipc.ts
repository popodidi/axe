/** `window.axe.privacy`: the calls of the window, checked, to `privacy.ts`. */
import { CH, type Result } from "../../shared/ipc";
import type { PrivacyState, ReportFrom, ReportPart, ReportSend } from "../../shared/privacy";
import type { InvokeEvent } from "../ipc";
import type { Privacy } from "./privacy";
import { isCode, MAX } from "./reports";

type Handler = (e: InvokeEvent, ...args: unknown[]) => Promise<unknown>;
type Register = {
  handle: (channel: string, fn: Handler) => void;
  on: (channel: string, fn: (e: InvokeEvent, ...args: unknown[]) => void) => void;
  guard: (fn: (...args: unknown[]) => unknown) => Handler;
  valid: (e: InvokeEvent) => boolean;
};

const bad = (error: string): Result<never> => ({ ok: false, status: 400, error });
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const of = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const PARTS: ReportPart[] = ["system", "activity", "errors", "screenshot"];

function fromOf(v: unknown): ReportFrom | undefined {
  if (v === null || v === undefined) return null;
  const d = of(v);
  if (isCode(d.code)) return { code: d.code };
  return typeof d.blob === "string" && /^[0-9a-f]{64}$/.test(d.blob) && text(d.by, 200) ? { blob: d.blob, by: d.by } : undefined;
}

export function registerPrivacy({ handle, on, guard, valid }: Register, p: Privacy) {
  /** Its error is one the user may read. */
  const tried = async <T>(run: Promise<T>): Promise<Result<T>> => {
    try {
      return { ok: true, value: await run };
    } catch (e) {
      return { ok: false, status: 409, error: e instanceof Error ? e.message : "failed" };
    }
  };
  handle(CH.privacyState, guard(() => p.state()));
  handle(CH.privacySet, guard((which, on) => (which === "basic" || which === "usage" || which === "reports" ? tried(p.set(which, on === true)) : bad("not a switch"))));
  handle(
    CH.privacyTold,
    guard((what, question) => {
      const q = of(question);
      const asked: PrivacyState["question"] = q.wording === 1 || q.wording === 2 ? { wording: q.wording, again: q.again === true } : null;
      if (what === "notice") return tried(p.told(what, null));
      return asked && (what === "shown" || what === "yes" || what === "no" || what === "closed") ? tried(p.told(what, asked)) : bad("not an answer");
    }),
  );
  handle(CH.privacySample, guard(() => p.sample()));
  handle(CH.privacyRecorded, guard(() => tried(p.recorded())));
  handle(
    CH.openReport,
    guard((from) => {
      const d = fromOf(from);
      return d === undefined ? bad("not a report") : tried(p.openReport(d));
    }),
  );
  handle(
    CH.finishReport,
    guard((report, send) => {
      const { id, text: words, parts } = of(report);
      if (!text(id, 32) || !text(words, MAX.text) || !Array.isArray(parts)) return bad("not a report");
      const r: ReportSend = { id, text: words, parts: PARTS.filter((x) => parts.includes(x)) };
      return tried(p.finishReport(r, send === true));
    }),
  );
  handle(CH.retryReport, guard((code) => (isCode(code) ? tried(p.retryReport(code)) : bad("not a report"))));
  handle(CH.listReports, guard(() => tried(p.listReports())));
  handle(
    CH.getReport,
    guard(async (code) => {
      const r = isCode(code) ? await p.report(code) : null;
      return r ? { ok: true, value: r } : { ok: false, status: 404, error: "there is no such report" };
    }),
  );
  handle(CH.removeReport, guard((code) => (isCode(code) ? tried(p.removeReport(code).then(() => null)) : bad("not a report"))));
  on(CH.reportError, (e, message) => {
    if (valid(e) && typeof message === "string") p.errors.add(message);
  });
}
