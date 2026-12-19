/**
 * Runs summary list and Control Plane-style detailed trace viewer for the
 * canvas `axe.task` preset.
 *
 * - Reuses `@axe-os/ui`'s canonical `buildTranscript`, `runtimeOf`,
 *   `usageTotals`, and formatting utilities (shared with Control Plane's
 *   `web/components/dashboard/run-log.tsx`).
 * - Routes all data through the shared Main-hosted `@axe-os/data-hub`
 *   (`task.runs`, lazy `run.log` + `run.meta`, bounded `loadOlderRunLog` and
 *   `resetRunLog` actions). Zero direct renderer `fetch` or polling caches.
 */
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Alert,
  buildTranscript,
  Button,
  clock,
  count,
  duration,
  epochMs,
  fullDate,
  fullTime,
  LiveDot,
  PaneSection,
  runtimeOf,
  size,
  Skeleton,
  Tag,
  usageTotals,
  type LogLine,
  type RunFile,
  type RunMeta,
  type TranscriptEntry,
} from "@axe-os/ui";
import type { TaskEvent, TaskRun } from "@axe-os/api-types";
import type { RunLogSnapshot, RunMetaSnapshot, TaskRunsSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";
import { canvasMarkdownUrlTransform } from "../markdown-media";
import styles from "./task-run-trace.module.css";

type RunStateTone = "running" | "completed" | "unknown" | "failed";
type TraceFilter = "all" | "messages" | "tools" | "errors";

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
function runHintsFromEvents(events: TaskEvent[]): Map<string, { model?: string; harness?: string }> {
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
        if ((cmd[i] === "--model" || cmd[i] === "-m") && i + 1 < cmd.length) {
          cmdModel = cmd[i + 1];
          break;
        }
        if (cmd[i].startsWith("--model=")) {
          cmdModel = cmd[i].slice("--model=".length);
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

function splitLabel(label: string) {
  const n = label.indexOf(" · ");
  return n < 0 ? [label, ""] : [label.slice(0, n), label.slice(n + 3)];
}

const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");

function Stamp({ at, day }: { at?: number; day?: number }) {
  if (at === undefined) return <span className={styles.time} />;
  const since =
    day !== undefined && at >= day ? ` · ${duration(at - day)} into the run` : "";
  return (
    <time
      className={styles.time}
      dateTime={new Date(at).toISOString()}
      title={fullTime(at) + since}
    >
      {clock(at, day)}
    </time>
  );
}

// Raw payloads are mounted only on request; signatures never enter the conversation.
const RawRecord = memo(function RawRecord({ line, day }: { line: LogLine; day?: number }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.record} data-kind="raw">
      <Stamp at={line.at} day={day} />
      <details
        className={styles.content}
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        <summary>Raw event · offset {line.start}</summary>
        {open && <pre className={styles.codeBlock}>{line.text}</pre>}
      </details>
    </div>
  );
});

const ConversationEntry = memo(
  function ConversationEntry({
    entry,
    day,
    mdComponents,
  }: {
    entry: TranscriptEntry;
    day?: number;
    mdComponents: Components;
  }) {
    const [name, args] = splitLabel(entry.label);
    const took =
      entry.at !== undefined &&
      entry.endAt !== undefined &&
      entry.endAt >= entry.at
        ? duration(entry.endAt - entry.at)
        : "";
    return (
      <article
        className={styles.record}
        data-offset={entry.offset}
        data-kind={entry.kind}
        data-role={entry.kind === "message" ? entry.label.toLowerCase() : undefined}
        data-error={entry.error ? "true" : undefined}
      >
        <Stamp at={entry.at} day={day} />
        <div className={styles.content}>
          {entry.kind === "message" ? (
            <>
              <h3 className={styles.role}>{entry.label}</h3>
              <div className={styles.markdown}>
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  skipHtml
                  urlTransform={canvasMarkdownUrlTransform}
                  components={mdComponents}
                >
                  {entry.body}
                </ReactMarkdown>
              </div>
            </>
          ) : entry.kind === "tool" ? (
            <details>
              <summary>
                <span className={styles.toolName}>{name}</span>
                {args && <span className={styles.toolArgs}>{args}</span>}
                <span className={styles.toolStatus}>
                  {entry.status}
                  {took && ` · ${took}`}
                </span>
              </summary>
              {entry.input && (
                <>
                  <h4>Input</h4>
                  <pre className={styles.codeBlock}>{entry.input}</pre>
                </>
              )}
              {entry.body && (
                <>
                  <h4>Output</h4>
                  <pre className={styles.codeBlock}>{entry.body}</pre>
                </>
              )}
              {!entry.body && <p className={styles.note}>No output recorded in this window.</p>}
            </details>
          ) : entry.kind === "thinking" ? (
            <details>
              <summary>Thinking · available text</summary>
              <div className={styles.markdown}>
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  skipHtml
                  urlTransform={canvasMarkdownUrlTransform}
                  components={mdComponents}
                >
                  {entry.body}
                </ReactMarkdown>
              </div>
            </details>
          ) : entry.kind === "system" ? (
            <p className={styles.system}>
              <span className={styles.systemLabel}>{entry.label}</span>
              {entry.body && <span className={styles.systemBody}>{entry.body}</span>}
            </p>
          ) : (
            <>
              <h3 className={styles.role}>{entry.label}</h3>
              {entry.error ? (
                <pre className={styles.codeBlock}>{entry.body}</pre>
              ) : (
                <details>
                  <summary>Inspect event</summary>
                  <pre className={styles.codeBlock}>{entry.body}</pre>
                </details>
              )}
            </>
          )}
        </div>
      </article>
    );
  },
  (before, after) => {
    const a = before.entry;
    const b = after.entry;
    return (
      before.day === after.day &&
      a.key === b.key &&
      a.offset === b.offset &&
      a.kind === b.kind &&
      a.label === b.label &&
      a.body === b.body &&
      a.input === b.input &&
      a.status === b.status &&
      a.error === b.error &&
      a.at === b.at &&
      a.endAt === b.endAt
    );
  },
);

type DetailFact = [string, ReactNode, string?];

function DetailFacts({ title, facts }: { title: string; facts: DetailFact[] }) {
  const shown = facts.filter(([, v]) => v !== "" && v !== null && v !== undefined);
  if (!shown.length) return null;
  return (
    <section className={styles.group}>
      <h4 className={styles.groupLabel}>{title}</h4>
      <dl className={styles.facts}>
        {shown.map(([k, v, tip]) => (
          <div key={k} className={styles.fact}>
            <dt>{k}</dt>
            <dd title={tip ?? (typeof v === "string" ? v : undefined)}>{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const missing = (why: string) => <span className={styles.missing}>{why}</span>;
const mono = (text: string) => <span className={styles.mono}>{text}</span>;

function When({ at }: { at?: string | null }) {
  const ms = epochMs(at);
  if (ms === undefined) return null;
  return (
    <time dateTime={at!} title={fullTime(ms)}>
      {fullTime(ms)}
    </time>
  );
}

function PromptBox({
  title,
  file,
  mdComponents,
}: {
  title: string;
  file?: RunFile;
  mdComponents: Components;
}) {
  const [view, setView] = useState<"rendered" | "raw">("rendered");
  if (!file?.text && file?.text !== "") {
    return (
      <div className={styles.prompt}>
        <span className={styles.promptTitle}>{title}</span>
        {missing(file?.unavailable ? capitalize(file.unavailable) : "Not available")}
      </div>
    );
  }
  return (
    <details className={styles.prompt}>
      <summary>
        <span className={styles.promptTitle}>{title}</span>
        <span className={styles.promptSize}>
          {size(file.bytes ?? file.text.length)}
          {file.source === "current" && " · current, not this run's"}
        </span>
      </summary>
      <div className={styles.promptView} role="group" aria-label={`${title} view`}>
        <Button size="sm" aria-pressed={view === "rendered"} onClick={() => setView("rendered")}>
          Rendered
        </Button>
        <Button size="sm" aria-pressed={view === "raw"} onClick={() => setView("raw")}>
          Raw
        </Button>
      </div>
      {file.source === "current" && (
        <p className={styles.missing}>
          This run predates per-run copies; this is the latest system prompt.
        </p>
      )}
      {view === "raw" ? (
        <pre className={styles.codeBlock}>{file.text}</pre>
      ) : (
        <div className={`${styles.promptRendered} ${styles.markdown}`}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            skipHtml
            urlTransform={canvasMarkdownUrlTransform}
            components={mdComponents}
          >
            {file.text}
          </ReactMarkdown>
        </div>
      )}
      {file.truncated && (
        <p className={styles.missing}>
          Showing the first {size(file.text.length)} of {size(file.bytes ?? 0)}; the whole file is on the node.
        </p>
      )}
    </details>
  );
}

function RunDetailsPanel({
  runId,
  run,
  meta,
  error,
  timed,
  mdComponents,
}: {
  runId: number;
  run?: TaskRun | null;
  meta?: RunMeta | null;
  error: string | null;
  timed: boolean;
  mdComponents: Components;
}) {
  const start = meta?.start ?? {};
  const end = meta?.end ?? {};
  const rt = runtimeOf(meta ?? undefined, run?.agent);
  const startMs = epochMs(run?.started_at);
  const endMs = epochMs(run?.ended_at);

  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (endMs !== undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [endMs]);

  const total = usageTotals(meta ?? undefined);
  const files = meta?.files;
  const filesMissing = files?.unavailable
    ? capitalize(files.unavailable)
    : files && !files.prompt
      ? "Node predates run details"
      : undefined;
  const repos = meta?.task?.repos ?? meta?.bot?.repos;
  const stopReason = run?.end_reason;
  const apiError = (end as { api_error?: { class?: string; message?: string } }).api_error;
  const exit =
    !run || run.ended_at === null
      ? ""
      : run.exit_code === null
        ? "unknown"
        : `code ${run.exit_code}`;
  const reason = [
    stopReason && stopReason !== "exit" ? stopReason : "",
    apiError ? apiError.class || apiError.message || "" : "",
    meta?.outcome?.note ?? "",
  ]
    .filter(Boolean)
    .join(" · ");
  const dispatcher = typeof meta?.run?.dispatcher === "string" ? meta.run.dispatcher : "";

  return (
    <>
      {error && !meta && (
        <p className={styles.missing}>Run details unavailable ({error}). The log still works.</p>
      )}
      <DetailFacts
        title="Run"
        facts={[
          ["Run", mono(`#${runId}`)],
          ["Mode", run?.mode ?? ""],
          ["Started", run?.started_at ? <When key="s" at={run.started_at} /> : "", run?.started_at],
          [
            "Ended",
            run?.ended_at ? <When key="e" at={run.ended_at} /> : run ? missing("Still running") : "",
            run?.ended_at ?? undefined,
          ],
          [
            "Duration",
            startMs !== undefined
              ? duration((endMs ?? now) - startMs) + (endMs ? "" : " so far")
              : "",
          ],
          ["Exit", exit],
          ["Reason", reason],
          ["Task state", meta?.task_state ? meta.task_state.replace("_", " ") : ""],
        ]}
      />
      <DetailFacts
        title="Runtime"
        facts={[
          ["Runtime", rt.runtime],
          ["Harness", rt.harness],
          ["Version", rt.version],
          ["Model", rt.model || (meta ? missing("Not recorded") : "")],
          ["Effort", rt.effort || (meta ? missing("Harness default") : "")],
          ["Rule", rt.rule],
          ["Permission", rt.permission],
          ["Session", run?.session_id ? mono(run.session_id) : "", run?.session_id ?? undefined],
          ["Node", dispatcher ? mono(dispatcher) : "", dispatcher || undefined],
          ["Claim", run?.claim ? mono(String(run.claim)) : "", run?.claim ? String(run.claim) : undefined],
          [
            "Event times",
            timed
              ? files?.times
                ? "Recorded as the node saw each line"
                : "From the harness's records"
              : run
                ? missing("Not recorded for this run")
                : "",
          ],
        ]}
      />
      <DetailFacts
        title="Usage"
        facts={
          total
            ? [
                ["Cost", `$${total.cost.toFixed(2)}`],
                ["Input", `${count(total.input)} tokens`],
                ["Output", `${count(total.output)} tokens`],
                ["Cache read", `${count(total.cache_read)} tokens`],
                ["Cache write", `${count(total.cache_write)} tokens`],
                ["Turns", meta?.usage?.turns != null ? String(meta.usage.turns) : ""],
                ["Models", meta!.usage!.models.map((m) => m.model).join(", ")],
              ]
            : [
                [
                  "Usage",
                  meta
                    ? missing(
                        run?.ended_at
                          ? meta.usage?.reason
                            ? `Not recorded (${meta.usage.reason.replace(/_/g, " ")})`
                            : "Not recorded"
                          : "Recorded when the run ends",
                      )
                    : "",
                ],
              ]
        }
      />
      <DetailFacts
        title="Context"
        facts={[
          ["Labels", meta?.task?.labels?.length ? meta.task.labels.join(", ") : ""],
          ["Repos", repos?.length ? repos.join(", ") : meta ? missing("None") : ""],
          ["Owner", meta?.task?.owner ?? ""],
          [
            "Run folder",
            typeof start.worktree === "string" ? mono(start.worktree) : "",
            typeof start.worktree === "string" ? start.worktree : undefined,
          ],
          ["Log", run?.log_path ? mono(run.log_path) : "", run?.log_path],
        ]}
      />
      {meta && (
        <section className={styles.group}>
          <h4 className={styles.groupLabel}>Prompts</h4>
          {filesMissing ? (
            <p className={styles.missing}>{filesMissing}</p>
          ) : (
            <>
              <PromptBox
                title="System prompt · run instructions"
                file={files?.system_prompt}
                mdComponents={mdComponents}
              />
              <PromptBox title="User prompt" file={files?.prompt} mdComponents={mdComponents} />
            </>
          )}
        </section>
      )}
    </>
  );
}

function TaskRunTrace({
  runId,
  fallbackRun,
  host,
  mdComponents,
  onBack,
}: {
  runId: number;
  fallbackRun: TaskRun | null;
  host: CanvasBoxHost;
  mdComponents: Components;
  onBack: () => void;
}) {
  const [logSnap, setLogSnap] = useState<RunLogSnapshot | null>(null);
  const [metaSnap, setMetaSnap] = useState<RunMetaSnapshot | null>(null);
  const [raw, setRaw] = useState(false);
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [showDetails, setShowDetails] = useState(false);
  const [paused, setPaused] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const anchorRef = useRef<{ height: number; top: number } | null>(null);

  // Lazy subscribe to run.log and run.meta only while this run is open.
  useEffect(() => {
    const unsubLog = host.hub.subscribe({ kind: "run.log", runId }, (s) => setLogSnap(s));
    const unsubMeta = host.hub.subscribe({ kind: "run.meta", runId }, (s) => setMetaSnap(s));
    return () => {
      unsubLog();
      unsubMeta();
    };
  }, [host, runId]);

  const run = logSnap?.run ?? fallbackRun;
  const lines = useMemo(() => logSnap?.lines ?? [], [logSnap?.lines]);
  const meta = metaSnap?.meta ?? null;
  const harness = runtimeOf(meta ?? undefined, run?.agent).harness;

  const transcript = useMemo(() => buildTranscript(lines, harness), [lines, harness]);
  const filteredTranscript = useMemo(() => {
    if (filter === "all") return transcript;
    if (filter === "messages") return transcript.filter((e) => e.kind === "message" || e.kind === "thinking");
    if (filter === "tools") return transcript.filter((e) => e.kind === "tool");
    return transcript.filter((e) => e.error);
  }, [transcript, filter]);

  // Preserve scroll position on prepend ("Load older history") and only auto-follow
  // when scrolled near bottom and not paused. Never jump on unrelated hub updates.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (anchorRef.current) {
      el.scrollTop = anchorRef.current.top + (el.scrollHeight - anchorRef.current.height);
      anchorRef.current = null;
    } else if (followRef.current && !paused) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines, paused]);

  const startMs = epochMs(run?.started_at);
  const timed = useMemo(() => transcript.some((e) => e.at !== undefined), [transcript]);
  const statusInfo = classifyRunState(run);

  const loading = !logSnap || logSnap.status === "idle" || logSnap.status === "loading";
  const ready = !!logSnap && logSnap.pageStart !== null;
  const error = logSnap?.error ?? null;
  const pruned = logSnap?.pruned ?? false;
  const unavailable = logSnap?.unavailable ?? null;
  const beginning = logSnap?.beginning ?? false;
  const full = logSnap?.full ?? false;
  const loadingMore = logSnap?.loadingMore ?? false;

  const connectionLabel = error
    ? "Unavailable"
    : pruned
      ? "Log pruned"
      : unavailable
        ? "Log unavailable"
        : paused
          ? "Paused"
          : full
            ? "Window full · follow paused"
            : run?.ended_at
              ? "History"
              : loading
                ? "Connecting"
                : "Live";

  const handleLoadOlder = () => {
    const el = scrollRef.current;
    if (el) {
      anchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
      followRef.current = false;
    }
    void host.hub.action?.({ type: "loadOlderRunLog", runId });
  };

  const handleJumpLatest = () => {
    followRef.current = true;
    setPaused(false);
    if (full) {
      void host.hub.action?.({ type: "resetRunLog", runId });
    }
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  };

  const handleRetry = () => {
    setPaused(false);
    void host.hub.action?.({ type: "resetRunLog", runId });
    host.hub.touch({ kind: "run.meta", runId }, { force: true });
  };

  const errorCount = useMemo(() => transcript.filter((e) => e.error).length, [transcript]);

  return (
    <div className={styles.traceRoot} data-testid={`task-run-trace-${runId}`}>
      <header className={styles.traceHeader}>
        <Button size="sm" onClick={onBack} aria-label="Back to runs">
          ← Runs
        </Button>
        <h3 className={styles.traceTitle}>
          Run #{runId}
          {run?.agent ? ` · ${run.agent}` : ""}
        </h3>
        <span className={styles.runState} data-run-state={statusInfo.tone}>
          {statusInfo.tone === "running" && <LiveDot live />}
          {statusInfo.label}
        </span>
        <span role="status" className={styles.connection}>
          {connectionLabel}
        </span>
      </header>

      <div className={styles.toolbar}>
        {!raw && (
          <div className={styles.filterGroup} role="group" aria-label="Trace filter">
            {(
              [
                ["all", "All"],
                ["messages", "Messages"],
                ["tools", "Tools"],
                ["errors", errorCount > 0 ? `Errors (${errorCount})` : "Errors"],
              ] as const
            ).map(([k, label]) => (
              <Button
                key={k}
                size="sm"
                aria-pressed={filter === k}
                onClick={() => setFilter(k)}
              >
                {label}
              </Button>
            ))}
          </div>
        )}
        <span className={styles.actions}>
          {(error || unavailable) && !pruned && (
            <Button size="sm" onClick={handleRetry}>
              Retry
            </Button>
          )}
          {run && !run.ended_at && !error && !unavailable && (
            <Button
              size="sm"
              onClick={() => {
                const next = !paused;
                setPaused(next);
                if (!next) {
                  followRef.current = true;
                  host.hub.touch({ kind: "run.log", runId });
                }
              }}
            >
              {paused ? "Resume" : "Pause"}
            </Button>
          )}
          <Button size="sm" onClick={handleJumpLatest}>
            Jump to latest
          </Button>
          <Button size="sm" aria-pressed={raw} onClick={() => setRaw((v) => !v)}>
            {raw ? "Show conversation" : "Inspect raw events"}
          </Button>
          <Button
            size="sm"
            aria-expanded={showDetails}
            aria-controls={`run-details-${runId}`}
            onClick={() => setShowDetails((v) => !v)}
          >
            {showDetails ? "Hide details" : "Details"}
          </Button>
        </span>
      </div>

      <div className={styles.traceBody} data-details={showDetails ? "true" : "false"}>
        <div
          ref={scrollRef}
          className={styles.traceScroll}
          tabIndex={0}
          aria-label="Run trace output"
          onScroll={() => {
            const el = scrollRef.current;
            if (el) {
              followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }
          }}
        >
          {error && <Alert>{error}</Alert>}
          {pruned ? (
            <p className={styles.note}>
              Log pruned: the node&apos;s log retention deleted this run&apos;s log. Its usage and cost stay in the run details.
            </p>
          ) : unavailable ? (
            <Alert>{unavailable}. History unavailable.</Alert>
          ) : (
            <>
              <div className={styles.historyBar}>
                <Button
                  size="sm"
                  busy={loadingMore}
                  disabled={!loadingMore && (beginning || loading || !ready || !!error)}
                  onClick={handleLoadOlder}
                >
                  Load older history
                </Button>
                {beginning && <span className={styles.note}>Beginning of log</span>}
              </div>
              {full && (
                <p className={styles.note}>
                  Bounded window reached. Load older history to move back; Jump to latest to follow again.
                </p>
              )}
              {!raw && transcript.length > 0 && !timed && (
                <p className={styles.note}>
                  Event times were not recorded for this run; runs started after per-event times were added show them.
                </p>
              )}
              {!lines.length && !error && (
                <p className={styles.note}>
                  {loading
                    ? "Loading log…"
                    : run?.ended_at
                      ? "No output recorded"
                      : "Waiting for output"}
                </p>
              )}
              {raw ? (
                lines.map((line) => <RawRecord key={line.start} line={line} day={startMs} />)
              ) : filteredTranscript.length > 0 ? (
                filteredTranscript.map((entry) => (
                  <ConversationEntry
                    key={entry.key}
                    entry={entry}
                    day={startMs}
                    mdComponents={mdComponents}
                  />
                ))
              ) : lines.length > 0 ? (
                <p className={styles.note}>No matching trace entries for this filter.</p>
              ) : null}
            </>
          )}
        </div>

        {showDetails && (
          <aside
            id={`run-details-${runId}`}
            className={styles.detailsPanel}
            aria-label="Run details"
          >
            <RunDetailsPanel
              runId={runId}
              run={run}
              meta={meta}
              error={metaSnap?.error ?? null}
              timed={timed}
              mdComponents={mdComponents}
            />
          </aside>
        )}
      </div>
    </div>
  );
}

export function TaskRunsSection({
  runsSnap,
  events,
  selectedRunId,
  onSelectRun,
  host,
  mdComponents,
}: {
  runsSnap: TaskRunsSnapshot | null;
  events: TaskEvent[];
  selectedRunId: number | null;
  onSelectRun: (runId: number | null) => void;
  host: CanvasBoxHost;
  mdComponents: Components;
}) {
  const runs = useMemo(() => runsSnap?.runs ?? [], [runsSnap?.runs]);
  const hasLiveRun = useMemo(() => runs.some((r) => !r.ended_at), [runs]);
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!hasLiveRun || selectedRunId !== null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLiveRun, selectedRunId]);

  const hints = useMemo(() => runHintsFromEvents(events), [events]);

  if (selectedRunId !== null) {
    const fallbackRun = runs.find((r) => r.id === selectedRunId) ?? null;
    return (
      <TaskRunTrace
        runId={selectedRunId}
        fallbackRun={fallbackRun}
        host={host}
        mdComponents={mdComponents}
        onBack={() => onSelectRun(null)}
      />
    );
  }

  return (
    <div className={styles.runsWrap} data-testid="task-runs-list">
      <PaneSection title={`Runs (${runs.length})`}>
        {!runsSnap || runsSnap.status === "idle" || (runsSnap.status === "loading" && runs.length === 0) ? (
          <Skeleton label="Loading runs…" lines={3} />
        ) : runsSnap.status === "error" ? (
          <Alert>Unable to load runs: {runsSnap.error ?? "Request failed"}</Alert>
        ) : runs.length === 0 ? (
          <p className={styles.empty}>No runs recorded yet.</p>
        ) : (
          <ol className={styles.runList}>
            {runs.map((r) => {
              const info = classifyRunState(r);
              const startMs = epochMs(r.started_at);
              const endMs = epochMs(r.ended_at);
              const elapsed =
                startMs !== undefined ? duration((endMs ?? now) - startMs) : "";
              const hint = r.log_path ? hints.get(r.log_path) : undefined;
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    className={styles.runRow}
                    data-testid={`task-run-row-${r.id}`}
                    onClick={() => onSelectRun(r.id)}
                  >
                    <div className={styles.runTop}>
                      <span className={styles.runId}>Run #{r.id}</span>
                      <span className={styles.runState} data-run-state={info.tone}>
                        {info.tone === "running" && <LiveDot live />}
                        {info.label}
                      </span>
                      {r.mode && <Tag>{r.mode}</Tag>}
                      {elapsed && (
                        <span className={styles.runElapsed} title={`Started ${r.started_at}`}>
                          {elapsed}
                        </span>
                      )}
                    </div>
                    <div className={styles.runMeta}>
                      <span className={styles.runMetaItem}>
                        {r.agent || "Unknown runtime"}
                        {hint?.model ? ` · ${hint.model}` : ""}
                      </span>
                      <span className={`${styles.runMetaItem} ${styles.runMetaMuted}`}>
                        {fullDate(r.started_at)}
                      </span>
                      <span className={styles.openHint}>
                        {r.ended_at ? "Inspect trace →" : "Watch live →"}
                      </span>
                    </div>
                    {r.current_activity && (
                      <p className={styles.runActivity}>{r.current_activity}</p>
                    )}
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </PaneSection>
    </div>
  );
}
