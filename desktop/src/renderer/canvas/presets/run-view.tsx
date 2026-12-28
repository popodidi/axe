/**
 * The run view: any run of a task or a bot, live or finished, read only. The
 * `axe.run` widget and the task widget's Runs tab both show it.
 *
 * What started the run comes first, then its words and steps in order, one
 * line per step. While the run is live the newest step stays at the bottom,
 * unless the reader scrolled up. The log and details load from the data hub
 * only while the view is open; the hub keeps a bounded window of the log.
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  buildTranscript,
  Button,
  clock,
  count,
  duration,
  epochMs,
  fullTime,
  Markdown,
  runtimeOf,
  size,
  Skeleton,
  usageTotals,
  type RunFile,
  type RunMeta,
  type TranscriptEntry,
} from "@axe-os/ui";
import type { BotRun, NodeSummary, TaskRun } from "@axe-os/api-types";
import type { NodesListSnapshot, RunKey, RunLogSnapshot, RunMetaSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";
import { WorkingGlyph } from "../../components/bot-status";
import { nodeTitleOf } from "../../node-title";
import { useCanvasMarkdown } from "../canvas-markdown";
import { CANVAS_MARKDOWN_ALLOW, canvasMarkdownUrlTransform } from "../markdown-media";
import { asItem, OUTCOME_LABEL, runNotice, runOutcome, runStart, stepOf, stepTime, type RunNotice, type StepIcon } from "./run-text";
import styles from "./run-view.module.css";

export type RunFilter = "all" | "messages" | "tools" | "errors";
type PromptKind = "system_prompt" | "prompt";

/** From this width the details show beside the steps, and are open at first. */
const WIDE = 680;
/** How near the end still counts as at the end. */
const END_SLACK = 40;

/* ---- Data ---- */

export type RunData = {
  key: RunKey;
  log: RunLogSnapshot | null;
  meta: RunMeta | null;
  metaError: string | null;
  run: TaskRun | BotRun | null;
  nodes: NodeSummary[] | undefined;
  /** The machine it ran on, by name; empty when not known. */
  machine: string;
};

/** One run's log and details, for as long as the caller is mounted. `known` is shown until the log answers. */
export function useRun(host: CanvasBoxHost, { source, runId }: RunKey, known: TaskRun | BotRun | null = null): RunData {
  const [log, setLog] = useState<RunLogSnapshot | null>(null);
  const [metaSnap, setMeta] = useState<RunMetaSnapshot | null>(null);
  const [nodesSnap, setNodes] = useState<NodesListSnapshot | null>(null);
  useEffect(() => {
    const unsubs = [
      host.hub.subscribe({ kind: "run.log", source, runId }, (s) => setLog(s)),
      host.hub.subscribe({ kind: "run.meta", source, runId }, (s) => setMeta(s)),
      host.hub.subscribe({ kind: "nodes.list" }, (s) => setNodes(s)),
    ];
    return () => unsubs.forEach((u) => u());
  }, [host, source, runId]);
  // A view given another run shows nothing of the one before.
  const mine = <T extends RunKey>(s: T | null) => (s && s.source === source && s.runId === runId ? s : null);
  const own = mine(log);
  const meta = mine(metaSnap)?.meta ?? null;
  const run = own?.run ?? known;
  const nodes = nodesSnap?.nodes;
  const recorded = run && "dispatcher" in run ? run.dispatcher : meta?.run?.dispatcher;
  const node = typeof recorded === "string" ? recorded.replace(/^node:/, "") : "";
  return {
    key: { source, runId },
    log: own,
    meta,
    metaError: mine(metaSnap)?.error ?? null,
    run,
    nodes,
    machine: node && nodeTitleOf(node, nodes),
  };
}

/* ---- Small parts ---- */

/** Time since `from`, each second. Its own component, so only this text redraws. */
function Elapsed({ from, words = duration }: { from: number; words?: (ms: number) => string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{words(Math.max(0, now - from))}</>;
}

/** `Running 2m 14s`, `Done 4m 02s`. */
export function RunStatus({ data }: { data: RunData }) {
  const { run, key } = data;
  if (!run) return null;
  const outcome = runOutcome(asItem(key.source, run));
  const from = epochMs(run.started_at);
  const to = epochMs(run.ended_at);
  return (
    <span className={styles.status} data-tone={outcome} data-testid="run-status">
      {outcome === "running" && <WorkingGlyph />}
      <span>{OUTCOME_LABEL[outcome]}</span>
      {from !== undefined && <span className={styles.num}>{to === undefined ? <Elapsed from={from} /> : duration(Math.max(0, to - from))}</span>}
    </span>
  );
}

const ICONS: Record<StepIcon, ReactNode> = {
  shell: <path d="M2.75 5 5.5 7.75 2.75 10.5M8 11h5" />,
  file: <path d="M4.25 2.5h5l3 3v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1ZM9.25 2.5v3h3" />,
  search: <path d="M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9ZM10.25 10.25l3.25 3.25" />,
  send: <path d="M13.5 2.5 2.75 6.75l4.5 2 2 4.5L13.5 2.5ZM7.25 8.75l2.5-2.5" />,
  thinking: <path d="M4 8h.01M8 8h.01M12 8h.01" strokeWidth="2.2" />,
  tool: <path d="M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3M4.1 4.1l1.4 1.4M10.5 10.5l1.4 1.4M4.1 11.9l1.4-1.4M10.5 5.5l1.4-1.4" />,
};

function Icon({ kind }: { kind: StepIcon }) {
  return (
    <svg className={styles.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[kind]}
    </svg>
  );
}

/** The working glyph in the place of a step's icon. */
const LiveIcon = () => (
  <span className={styles.live}>
    <WorkingGlyph />
  </span>
);

function Chevron() {
  return (
    <svg className={styles.chevron} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 4 4 4-4 4" />
    </svg>
  );
}

function Text({ body, className }: { body: string; className?: string }) {
  const { mdComponents } = useCanvasMarkdown();
  return (
    <Markdown
      body={body}
      compact
      className={className ? `${styles.text} ${className}` : styles.text}
      skipHtml
      urlTransform={canvasMarkdownUrlTransform}
      allow={CANVAS_MARKDOWN_ALLOW}
      components={mdComponents}
    />
  );
}

function Stamp({ at }: { at?: number }) {
  if (at === undefined) return <span className={styles.time} />;
  return (
    <time className={styles.time} dateTime={new Date(at).toISOString()} title={fullTime(at)}>
      {clock(at)}
    </time>
  );
}

/* ---- One row ---- */

type RowProps = {
  entry: TranscriptEntry;
  /** This step is running now. */
  live: boolean;
  /** Called before a step opens or closes, which moves what is below it. */
  onToggle: () => void;
};

const sameRow = (a: RowProps, b: RowProps) =>
  a.live === b.live &&
  a.onToggle === b.onToggle &&
  (["key", "kind", "label", "body", "input", "status", "error", "at", "endAt"] as const).every((k) => a.entry[k] === b.entry[k]);

/** A line that opens: a step, thinking, or an event with something to read. */
function Line({
  icon,
  label,
  code,
  time,
  quiet,
  live,
  onToggle,
  children,
}: {
  icon: StepIcon;
  label: string;
  code?: string;
  time?: ReactNode;
  quiet?: boolean;
  live?: boolean;
  onToggle: () => void;
  children?: () => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        data-command="pane.press"
        data-control="run-step"
        type="button"
        className={styles.line}
        data-quiet={quiet || undefined}
        data-live={live || undefined}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          onToggle();
          setOpen((v) => !v);
        }}
      >
        {live ? <LiveIcon /> : <Icon kind={icon} />}
        <span className={styles.label}>
          {label}
          {label && code && " "}
          {code && <code className={styles.code}>{code}</code>}
        </span>
        <span className={styles.took}>{time}</span>
        <Chevron />
      </button>
      {open && (
        <div id={id} className={styles.open}>
          {children?.()}
        </div>
      )}
    </>
  );
}

const Row = memo(function Row({ entry: e, live, onToggle }: RowProps) {
  // Steps seen in one read have the same time: how long they took is not known.
  const time = e.at !== undefined && e.endAt !== undefined && e.endAt > e.at ? stepTime(e.endAt - e.at) : null;
  let content: ReactNode;
  if (e.kind === "message") {
    content =
      e.label === "User" ? (
        <div className={styles.card}>
          <small>Sent to the agent</small>
          <Text body={e.body} />
        </div>
      ) : (
        <Text body={e.body} className={styles.say} />
      );
  } else if (e.kind === "tool") {
    const step = stepOf(e);
    content = (
      <Line {...step} live={live} onToggle={onToggle} time={live && e.at !== undefined ? <Elapsed from={e.at} words={stepTime} /> : e.error ? `Failed${time ? ` · ${time}` : ""}` : time}>
        {() =>
          step.input.startsWith("$ ") ? (
            <pre className={styles.block}>
              {step.input}
              {e.body && `\n${e.body}`}
            </pre>
          ) : (
            <>
              {step.input && <pre className={styles.block} aria-label="Input">{step.input}</pre>}
              {e.body ? (
                <pre className={styles.block} aria-label="Output">{e.body}</pre>
              ) : (
                <p className={styles.note}>{live ? "No output yet." : "No output recorded."}</p>
              )}
            </>
          )
        }
      </Line>
    );
  } else if (e.kind === "thinking") {
    content = (
      <Line icon="thinking" label="Thinking" quiet time={time} onToggle={onToggle}>
        {() => <Text body={e.body} className={styles.thought} />}
      </Line>
    );
  } else if (e.kind === "system") {
    content = (
      <p className={styles.system}>
        {e.label}
        {e.body && <span> · {e.body}</span>}
      </p>
    );
  } else if (e.error) {
    content = (
      <div className={styles.problem}>
        <strong>{e.label}</strong>
        <p>{e.body}</p>
      </div>
    );
  } else {
    content = (
      <Line icon="tool" label={e.label} quiet onToggle={onToggle}>
        {() => <pre className={styles.block}>{e.body}</pre>}
      </Line>
    );
  }
  return (
    <li className={styles.row} data-kind={e.kind} data-error={e.error || undefined}>
      <Stamp at={e.at} />
      <div className={styles.content}>{content}</div>
    </li>
  );
}, sameRow);

/* ---- Details ---- */

type Fact = [name: string, value: ReactNode, title?: string];

function Facts({ title, facts }: { title: string; facts: Fact[] }) {
  const shown = facts.filter(([, v]) => v !== "" && v !== null && v !== undefined);
  if (!shown.length) return null;
  return (
    <section>
      <h4>{title}</h4>
      <dl>
        {shown.map(([k, v, tip]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd title={tip ?? (typeof v === "string" ? v : undefined)}>{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** The start's time, with its day unless that is today. */
const startedAt = (ms: number) => clock(ms, Date.now());

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function PromptRow({ title, file, onOpen }: { title: string; file: RunFile | undefined; onOpen: () => void }) {
  if (typeof file?.text !== "string") {
    return (
      <p className={styles.prompt}>
        {title}
        <span>{file?.unavailable ? capital(file.unavailable) : "Not available"}</span>
      </p>
    );
  }
  return (
    <button data-command="pane.press" data-control="run-prompt" type="button" className={styles.prompt} onClick={onOpen}>
      {title}
      <span>{size(file.bytes ?? file.text.length)}</span>
    </button>
  );
}

function Details({ data, onPrompt }: { data: RunData; onPrompt: (p: PromptKind) => void }) {
  const { run, meta, key } = data;
  const rt = runtimeOf(meta ?? undefined, run?.agent);
  const from = epochMs(run?.started_at);
  const to = epochMs(run?.ended_at);
  const reason = run ? ("end_reason" in run ? run.end_reason : "stop_reason" in run ? run.stop_reason : null) : null;
  const usage = usageTotals(meta ?? undefined);
  const start = runStart(key.source, run, meta);
  const files = meta?.files;
  // Usage is only recorded at the end.
  const none = !run || !meta ? "" : run.ended_at ? "Not recorded" : "When it ends";
  return (
    <>
      <Facts
        title="Run"
        facts={[
          ["Started", from === undefined ? "" : startedAt(from), from === undefined ? undefined : fullTime(from)],
          ["Started by", start?.by ?? ""],
          ["Context", run?.mode ? (run.mode === "fresh" ? "Fresh session" : "Resumed session") : ""],
          ["Took", from !== undefined && to !== undefined ? duration(to - from) : ""],
          ["Ended", run?.ended_at && reason && reason !== "exit" ? capital(reason.replace(/_/g, " ")) : ""],
          ["Exit code", run?.ended_at && run.exit_code !== null && run.exit_code !== 0 ? String(run.exit_code) : ""],
          ["Number", `#${key.runId}`],
        ]}
      />
      <Facts
        title="Runtime"
        facts={[
          ["Runtime", rt.runtime],
          ["Model", rt.model],
          ["Effort", rt.effort],
          ["Machine", data.machine],
        ]}
      />
      <Facts
        title="Usage"
        facts={
          usage
            ? [
                ["Cost", `$${usage.cost.toFixed(2)}`],
                ["Tokens in", count(usage.input)],
                ["Tokens out", count(usage.output)],
                ["Cache read", count(usage.cache_read)],
                ["Cache written", count(usage.cache_write)],
              ]
            : [
                ["Cost", none],
                ["Tokens", none],
              ]
        }
      />
      {files && (files.prompt || files.system_prompt || files.unavailable) && (
        <section>
          <h4>Prompts</h4>
          {files.unavailable ? (
            <p className={styles.note}>{data.log?.pruned ? "Deleted with the log" : capital(files.unavailable)}</p>
          ) : (
            <>
              <PromptRow title="System prompt" file={files.system_prompt} onOpen={() => onPrompt("system_prompt")} />
              <PromptRow title="User prompt" file={files.prompt} onOpen={() => onPrompt("prompt")} />
            </>
          )}
        </section>
      )}
      {data.metaError && !meta && <p className={styles.note}>The details did not load.</p>}
    </>
  );
}

/* ---- The view ---- */

const FILTERS: { id: RunFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "messages", label: "Messages" },
  { id: "tools", label: "Tools" },
  { id: "errors", label: "Errors" },
];

const KEEP: Record<RunFilter, (e: TranscriptEntry) => boolean> = {
  all: () => true,
  messages: (e) => e.kind === "message",
  tools: (e) => e.kind === "tool",
  errors: (e) => !!e.error,
};

function Notice({ notice, onRetry }: { notice: RunNotice; onRetry: () => void }) {
  return (
    <div className={styles.notice} role={notice.kind === "error" ? "alert" : "status"} data-state={notice.kind} data-testid="run-notice">
      {(notice.kind === "starting" || notice.kind === "busy") && <WorkingGlyph />}
      <strong>{notice.title}</strong>
      <p>{notice.text}</p>
      {notice.retry && (
        <Button data-command="pane.press" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** `lead`: what the toolbar starts with (the task widget's way back and the run's status). */
export function RunView({ data, host, lead }: { data: RunData; host: CanvasBoxHost; lead?: ReactNode }) {
  const { key, log, meta, run } = data;
  const { source, runId } = key;
  const [filter, setFilter] = useState<RunFilter>("all");
  const [detailsChoice, setDetailsChoice] = useState<boolean | null>(null);
  const [prompt, setPrompt] = useState<PromptKind | null>(null);
  const [wide, setWide] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  const detailsId = useId();

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const followRef = useRef(true);
  const toggledRef = useRef(false);
  const topRef = useRef(0);

  const lines = log?.lines;
  const harness = runtimeOf(meta ?? undefined, run?.agent).harness;
  const entries = useMemo(() => buildTranscript(lines ?? [], harness), [lines, harness]);
  const shown = useMemo(() => (filter === "all" ? entries : entries.filter(KEEP[filter])), [entries, filter]);
  const errors = useMemo(() => entries.reduce((n, e) => n + (e.error ? 1 : 0), 0), [entries]);
  const live = !!run && !run.ended_at;
  // Steps with no result yet, after the last words: they are running now.
  const running = useMemo(() => {
    const keys = new Set<string>();
    if (!live || log?.detached) return keys;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (e.kind === "message") break;
      if (e.kind === "tool" && e.endAt === undefined && !e.error) keys.add(e.key);
    }
    return keys;
  }, [entries, live, log?.detached]);

  const loading = !log || log.status === "idle" || (log.status === "loading" && !log.lines.length);
  const notice = runNotice(log, data.machine);
  const start = runStart(source, run, meta);
  const startMs = epochMs(run?.started_at);
  const details = detailsChoice ?? wide;
  const empty = entries.length === 0;
  // An old log may have no times: no empty column for them.
  const timed = useMemo(() => empty || entries.some((e) => e.at !== undefined), [entries, empty]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setWide(el.clientWidth >= WIDE);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isAtEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < END_SLACK;
  const settle = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (toggledRef.current) {
      // The reader opened or closed a step: leave the page where it is.
      toggledRef.current = false;
      followRef.current = isAtEnd(el);
    } else if (followRef.current) el.scrollTop = el.scrollHeight;
    topRef.current = el.scrollTop;
    setAtEnd(isAtEnd(el));
  }, []);
  useLayoutEffect(settle, [settle, shown, notice?.kind, prompt]);
  // Rows change height after they are drawn (an open step, an image, a resize).
  useEffect(() => {
    const el = listRef.current;
    const box = scrollRef.current;
    if (!el || !box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(settle);
    ro.observe(el);
    ro.observe(box);
    return () => ro.disconnect();
  }, [settle, prompt]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const end = isAtEnd(el);
    // Only the reader scrolls up; rows growing or going away do not end following.
    if (end) followRef.current = true;
    else if (el.scrollTop < topRef.current - 1) followRef.current = false;
    topRef.current = el.scrollTop;
    setAtEnd(end);
  };
  const onToggle = useCallback(() => {
    toggledRef.current = true;
  }, []);

  // Kept as they are while only the scroll place, the details or the clock change.
  const rows = useMemo(() => shown.map((e) => <Row key={e.key} entry={e} live={running.has(e.key)} onToggle={onToggle} />), [shown, running, onToggle]);

  const reload = () => {
    void host.hub.action?.({ type: "resetRunLog", source, runId });
    host.hub.touch({ kind: "run.meta", source, runId }, { force: true });
  };
  const toLatest = () => {
    followRef.current = true;
    if (log?.detached) void host.hub.action?.({ type: "resetRunLog", source, runId });
    settle();
  };
  const loadEarlier = () => {
    const el = scrollRef.current;
    followRef.current = false;
    // The browser keeps the row being read in place, but not from the very top.
    if (el && el.scrollTop < 1) el.scrollTop = 1;
    void host.hub.action?.({ type: "loadOlderRunLog", source, runId });
  };

  const gone = notice?.kind === "missing" || notice?.kind === "denied";
  const file = prompt ? meta?.files?.[prompt] : undefined;
  const showStart = !!start && !gone && (filter === "all" || filter === "messages");
  const working = live && !running.size && !notice && !log?.detached && filter === "all" && !loading;
  const lastAt = entries.at(-1)?.endAt ?? entries.at(-1)?.at ?? startMs;

  return (
    <div ref={rootRef} className={styles.root} data-testid={`run-view-${source}-${runId}`} data-details={(details && !gone) || undefined} data-wide={wide || undefined}>
      <div className={styles.toolbar}>
        {lead && <div className={styles.lead}>{lead}</div>}
        <div className={styles.filters} role="group" aria-label="Show">
          {FILTERS.map((f) => (
            <button
              data-command="pane.press"
              data-control="run-filter"
              key={f.id}
              type="button"
              className={styles.tab}
              aria-pressed={!prompt && filter === f.id}
              disabled={gone}
              onClick={() => {
                setPrompt(null);
                setFilter(f.id);
              }}
            >
              {f.label}
              {f.id === "errors" && errors > 0 && <span className={styles.num}>{errors}</span>}
            </button>
          ))}
        </div>
        <button
          data-command="pane.press"
          data-control="run-details"
          type="button"
          className={`${styles.tab} ${styles.detailsTab}`}
          aria-expanded={details && !gone}
          aria-controls={detailsId}
          aria-label="Details"
          disabled={gone}
          onClick={() => setDetailsChoice(!details)}
        >
          <svg className={styles.icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
            <circle cx="8" cy="8" r="5.75" />
            <path d="M8 7.5v3M8 5.25h.01" />
          </svg>
          <span>Details</span>
        </button>
      </div>

      <div className={styles.body}>
        <div className={styles.main}>
          {prompt && typeof file?.text === "string" ? (
            <div className={styles.scroll} tabIndex={0} role="region" aria-label={prompt === "prompt" ? "User prompt" : "System prompt"}>
              <div className={styles.promptHead}>
                <strong>{prompt === "prompt" ? "User prompt" : "System prompt"}</strong>
                <Button data-command="pane.press" data-control="run-prompt-close" size="sm" variant="ghost" onClick={() => setPrompt(null)}>
                  Back to the run
                </Button>
              </div>
              <Text body={file.text} />
              {file.truncated && (
                <p className={styles.note}>
                  The first {size(file.text.length)} of {size(file.bytes ?? 0)}.
                </p>
              )}
            </div>
          ) : (
            <div ref={scrollRef} className={styles.scroll} tabIndex={0} role="region" aria-label="Steps" onScroll={onScroll} data-testid="run-scroll">
              <ol ref={listRef} className={styles.list} data-untimed={!timed || undefined}>
                {showStart && (
                  <li className={`${styles.row} ${styles.fixed}`} data-kind="start">
                    <Stamp at={startMs} />
                    <div className={styles.content}>
                      <div className={styles.card} data-testid="run-start">
                        <small>{start.label}</small>
                        {start.text && <p className={styles.startText}>{start.text}</p>}
                      </div>
                    </div>
                  </li>
                )}
                {!empty && log && !log.beginning && (
                  <li className={`${styles.row} ${styles.fixed}`}>
                    <span />
                    <Button data-command="pane.press" data-control="run-earlier" size="sm" variant="ghost" className={styles.earlier} busy={log.loadingMore} onClick={loadEarlier}>
                      Load earlier steps
                    </Button>
                  </li>
                )}
                {rows}
                {working && (
                  <li className={`${styles.row} ${styles.fixed}`} data-kind="working">
                    <span />
                    <div className={styles.line} data-live="" data-static="">
                      <LiveIcon />
                      <span className={styles.label}>Working…</span>
                      <span className={styles.took}>{lastAt !== undefined && <Elapsed key={lastAt} from={lastAt} words={stepTime} />}</span>
                    </div>
                  </li>
                )}
              </ol>
              {loading && !notice && <Skeleton label="Loading the run…" lines={4} />}
              {notice && <Notice notice={notice} onRetry={reload} />}
              {!loading && !notice && !shown.length && !working && (
                <p className={styles.nothing}>{empty ? "This run wrote no log." : filter === "errors" ? "No errors." : filter === "tools" ? "No tools used." : "No messages."}</p>
              )}
            </div>
          )}
          {!prompt && !empty && (!atEnd || log?.detached) && (
            <Button data-command="pane.press" data-control="run-latest" size="sm" className={styles.latest} onClick={toLatest}>
              Jump to latest
            </Button>
          )}
        </div>
        {details && !gone && (
          <aside id={detailsId} className={styles.details} aria-label="Run details">
            <Details
              data={data}
              onPrompt={(p) => {
                setPrompt(p);
                if (!wide) setDetailsChoice(false);
              }}
            />
          </aside>
        )}
      </div>
    </div>
  );
}
