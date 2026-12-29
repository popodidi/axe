/**
 * What a run's records say in words (Desktop's `run-view.tsx`, the phone's run sheet):
 * what started it, what one step did, and why its log is not there. Pure.
 */
import type { BotRun, TaskEvent, TaskRun } from "@axe-os/api-types";
import { duration, type RunMeta } from "./run-meta";
import { runFailed, type RunKey, type RunSource, type RunsListItem } from "./runs";
import type { TranscriptEntry } from "./transcript";

/** A bot run's context in words: `background`, `axe_chat:12` -> `Chat 12`, `telegram:…` -> `Telegram`. */
export function contextLabel(context: string | undefined): string {
  if (!context) return "";
  if (context === "background") return "Background";
  if (context.startsWith("axe_chat:")) return `Chat ${context.slice("axe_chat:".length)}`;
  if (context.startsWith("telegram:")) return "Telegram";
  return context;
}

/** The chat a bot run answers in, or null. */
export function runChatId(context: string | undefined): number | null {
  const m = /^axe_chat:(\d+)$/.exec(context ?? "");
  return m ? Number(m[1]) : null;
}

export type RunOutcome = "running" | "failed" | "interrupted" | "done";

/** A run's outcome for its text tone: running, failed, interrupted (the node stopped or reconciled it) or done. */
export function runOutcome(run: RunsListItem): RunOutcome {
  if (run.live) return "running";
  if (runFailed(run)) return "failed";
  const reason = run.source === "task" ? run.end_reason : run.stop_reason;
  if (reason && reason !== "exit") return "interrupted";
  return "done";
}

export const OUTCOME_LABEL = { running: "Running", failed: "Failed", interrupted: "Interrupted", done: "Done" } as const;

/** `run` as an item of the runs list. */
export const asItem = (source: RunSource, run: TaskRun | BotRun): RunsListItem => ({ ...run, live: !run.ended_at, source }) as RunsListItem;

/** A step's time: one decimal under ten seconds. */
export function stepTime(ms: number): string {
  return ms < 9950 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : duration(ms);
}

/* ---- What started it ---- */

export type RunStart = {
  /** `Started by your message`. */
  label: string;
  /** The same for the details' "Started by" row: `Your message`. */
  by: string;
  /** What the message or wake said; empty when not known. */
  text: string;
};

/** Where a bot's prompt goes on after its wakes (`render_prompt` in crates/axe-core/src/bot.rs). */
const AFTER_WAKES =
  /\n(?:- (?:\[|\(none\)|chat \d+: |telegram: )|Arrived while you were working|Your open cards|The owner's Axe window|Untitled thread \d|Fresh session\. |This session holds about|Node switch: |Execution node: |\[other contexts: )/;

/** The wake's own text: without the mark on its further lines, its quote, files and refs. */
function clean(text: string): string {
  return text
    .replace(/\n {2}\| /g, "\n")
    .replace(/ \(refs: [^()\n]*\)\s*$/, "")
    .replace(/ \(attachments: [^\n]*\)\s*$/, "")
    .replace(/^\(replying to: "[\s\S]*?"\) /, "")
    .trim();
}

const started = (by: string, text = ""): RunStart => ({
  label: `Started by ${by.charAt(0).toLowerCase()}${by.slice(1)}`,
  by,
  text,
});

/** What started a bot run: the first wake its prompt lists. */
function wakeStart(prompt: string): RunStart | null {
  const at = prompt.indexOf("Wakes:\n- ");
  if (at < 0) return null;
  const rest = prompt.slice(at + "Wakes:\n- ".length);
  const end = rest.search(AFTER_WAKES);
  const wake = end < 0 ? rest : rest.slice(0, end);
  const m = /^\[(message|button|reaction|edit|wake)\b([^\]]*)\] ?/.exec(wake);
  if (!m) return null;
  const said = wake.slice(m[0].length);
  if (m[1] === "wake") {
    const actor = /^ by (\S+)/.exec(m[2]!)?.[1] ?? "";
    if (actor === "scheduler") return started("A schedule", clean(said));
    if (actor.startsWith("bot:")) return { label: `Started by ${actor.slice(4)}`, by: actor.slice(4), text: clean(said) };
    if (actor === "human" || actor === "owner") return started("You", clean(said));
    return started("An event", clean(said));
  }
  const from = /^\(from bot:([^,\s]+), not the owner\) /.exec(clean(said));
  if (from) return { label: `Started by a message from ${from[1]}`, by: `Message from ${from[1]}`, text: clean(clean(said).slice(from[0].length)) };
  const by = { button: "Your button press", reaction: "Your reaction", edit: "Your edited message" }[m[1]!] ?? "Your message";
  return started(by, clean(said));
}

/** What started the run, or null while that is not known yet. */
export function runStart(source: RunSource, run: TaskRun | BotRun | null, meta: RunMeta | null): RunStart | null {
  if (source === "task") {
    const id = meta?.task?.id ?? (run && "task_id" in run ? run.task_id : undefined);
    return id === undefined ? null : { label: `Started for task #${id}`, by: `Task #${id}`, text: meta?.task?.title ?? "" };
  }
  const prompt = meta?.files?.prompt?.text;
  const wake = prompt ? wakeStart(prompt) : null;
  if (wake) return wake;
  if (!meta) return null;
  const kinds = Object.keys(meta.wakes ?? {});
  if (!kinds.length) return null;
  if (kinds.includes("message")) return started("A message");
  if (kinds.some((k) => k.includes("schedule"))) return started("A schedule");
  return started("An event");
}

/* ---- One step ---- */

export type StepIcon = "shell" | "file" | "search" | "send" | "thinking" | "tool";

export type Step = {
  icon: StepIcon;
  label: string;
  /** Shown in the code font after the label: a file's name, a command. */
  code: string;
  /** What it was asked, for the open step; a command starts with `$`. */
  input: string;
};

const base = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
const oneLine = (s: string) => s.split("\n", 1)[0]!.trim();

const FILE_VERBS: Record<string, string> = { read: "Read", write: "Write", edit: "Edit", multiedit: "Edit", notebookedit: "Edit", apply_patch: "Edit" };
const SEARCH = new Set(["grep", "glob", "search", "websearch", "webfetch", "find", "ls", "list"]);
const SHELL = new Set(["bash", "command", "shell", "exec", "run_command", "bashoutput"]);

/** A tool call as one line. */
export function stepOf(e: Pick<TranscriptEntry, "label" | "input">): Step {
  const cut = e.label.indexOf(" · ");
  const name = cut < 0 ? e.label : e.label.slice(0, cut);
  const args = cut < 0 ? "" : e.label.slice(cut + 3);
  const kind = name.toLowerCase();
  const raw = e.input ?? "";
  let input: Record<string, unknown> = {};
  if (raw.startsWith("{")) {
    try {
      input = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* Input still being written, or not JSON. */
    }
  }
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const description = oneLine(str("description"));
  if (SHELL.has(kind)) {
    const command = str("command") || str("cmd") || (raw.startsWith("{") ? args : raw);
    const sends = /\baxe (?:chat|tg) send\b/.test(command);
    return {
      icon: sends ? "send" : "shell",
      label: description || (sends ? "Reply in chat" : command ? "" : "Run a command"),
      code: description || sends ? "" : oneLine(command),
      input: command ? `$ ${command}` : raw,
    };
  }
  const verb = FILE_VERBS[kind];
  if (verb) {
    const path = str("file_path") || str("path") || str("filePath") || str("notebook_path") || args;
    // A read's path is all there is to see; an edit's text matters.
    return { icon: "file", label: path ? verb : name, code: path ? base(path) : "", input: verb === "Read" && path ? path : raw };
  }
  return {
    icon: SEARCH.has(kind) ? "search" : "tool",
    label: description || name,
    code: description ? "" : oneLine(args || str("pattern") || str("query") || str("url")),
    input: raw,
  };
}

/* ---- Which steps ---- */

export type RunFilter = "all" | "messages" | "tools" | "errors";

export const RUN_FILTERS: { id: RunFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "messages", label: "Messages" },
  { id: "tools", label: "Tools" },
  { id: "errors", label: "Errors" },
];

export const RUN_KEEPS: Record<RunFilter, (e: TranscriptEntry) => boolean> = {
  all: () => true,
  messages: (e) => e.kind === "message",
  tools: (e) => e.kind === "tool",
  errors: (e) => !!e.error,
};

/** The steps of a live run with no result yet, after its last words: they are running now. */
export function runningSteps(entries: TranscriptEntry[]): Set<string> {
  const keys = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.kind === "message") break;
    if (e.kind === "tool" && e.endAt === undefined && !e.error) keys.add(e.key);
  }
  return keys;
}

/** A run with nothing to show under a filter; `empty` is one with no log at all. */
export const nothingText = (filter: RunFilter, empty: boolean) =>
  empty ? "This run wrote no log." : filter === "errors" ? "No errors." : filter === "tools" ? "No tools used." : "No messages.";

/* ---- Why there is no log ---- */

export type RunNotice = {
  kind: "pruned" | "offline" | "busy" | "denied" | "missing" | "starting" | "unavailable" | "error";
  title: string;
  text: string;
  /** Asking again by hand can help; the other states clear by themselves or not at all. */
  retry: boolean;
};

/** The part of the hub's `run.log` view that says so. */
export type RunLogState = RunKey & {
  run: TaskRun | BotRun | null;
  pruned: boolean;
  unavailable: string | null;
  error: string | null;
  errorStatus: number | null;
};

/** Why the log is not shown, or null when it is. `machine` names the run's node. */
export function runNotice(s: RunLogState | null, machine: string): RunNotice | null {
  if (!s) return null;
  const where = machine || "its machine";
  if (s.error !== null) {
    if (s.errorStatus === 401 || s.errorStatus === 403) {
      return { kind: "denied", title: "No access to this run", text: "Your sign-in does not allow reading it.", retry: false };
    }
    if (s.errorStatus === 404) {
      return { kind: "missing", title: "Run not found", text: `This server has no ${s.source} run #${s.runId}.`, retry: false };
    }
    return { kind: "error", title: "The run did not load", text: s.error, retry: true };
  }
  if (s.pruned) {
    return { kind: "pruned", title: "Log deleted", text: "Old logs are cleaned up to free space. Details still show what is known about the run.", retry: false };
  }
  if (!s.unavailable) return null;
  if (/busy/i.test(s.unavailable)) return { kind: "busy", title: "Machine busy", text: `Asking ${where} for the log again.`, retry: false };
  if (/^node unavailable/i.test(s.unavailable)) {
    return { kind: "offline", title: "Machine offline", text: `The log is on ${where}. It shows here when the machine is back.`, retry: false };
  }
  if (s.run && !s.run.ended_at) return { kind: "starting", title: "Still starting", text: "The first steps show here in a moment.", retry: false };
  return { kind: "unavailable", title: "No log for this run", text: s.unavailable, retry: true };
}

/* ---- A task's runs ---- */

export type RunStateTone = "running" | "completed" | "unknown" | "failed";

export function classifyRunState(run: Pick<TaskRun, "ended_at" | "exit_code" | "end_reason"> | null | undefined): {
  tone: RunStateTone;
  label: string;
} {
  if (!run) return { tone: "unknown", label: "Loading run" };
  if (!run.ended_at) return { tone: "running", label: "Running" };
  if (run.exit_code === 0) return { tone: "completed", label: "Completed" };
  if (run.exit_code === null) {
    return {
      tone: "unknown",
      label: `Ended · ${run.end_reason || "exit unknown"}`,
    };
  }
  return {
    tone: "failed",
    label:
      run.end_reason && run.end_reason !== "exit"
        ? `Failed · ${run.end_reason} (exit ${run.exit_code})`
        : `Failed · exit ${run.exit_code}`,
  };
}

/** Extracts optional runtime/model hint from `run_start` lifecycle events without inventing values. */
export function runHintsFromEvents(events: TaskEvent[]): Map<string, { model?: string; harness?: string }> {
  const byClaimOrLog = new Map<string, { model?: string; harness?: string }>();
  for (const ev of events) {
    if (ev.kind !== "run_start" || !ev.body) continue;
    try {
      const parsed = JSON.parse(ev.body) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") continue;
      const useStr = typeof parsed.use === "string" ? parsed.use : "";
      const [useHarness = "", useModel = ""] = useStr.split(":");
      const cmd = Array.isArray(parsed.cmd) ? parsed.cmd.map(String) : [];
      let cmdModel = "";
      for (let i = 0; i < cmd.length; i++) {
        const arg = cmd[i]!;
        if ((arg === "--model" || arg === "-m") && i + 1 < cmd.length) {
          cmdModel = cmd[i + 1]!;
          break;
        }
        if (arg.startsWith("--model=")) {
          cmdModel = arg.slice("--model=".length);
          break;
        }
      }
      const hint = {
        harness: (typeof parsed.harness === "string" && parsed.harness) || useHarness || undefined,
        model: useModel || cmdModel || undefined,
      };
      if (typeof parsed.log === "string" && parsed.log) {
        byClaimOrLog.set(parsed.log, hint);
      }
    } catch {
      /* Ignore malformed event JSON. */
    }
  }
  return byClaimOrLog;
}
