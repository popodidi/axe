/**
 * The tour's card (tour.ts has its script): one step at a time, drawn by the
 * app in the bot's voice, in the tour's thread above the message box, or
 * alone in the pane until the first message makes the thread.
 *
 * A step that asked the bot shows how that stands and never holds the owner:
 * slow, failed, signed out or offline, it says so and "Go on without it" moves
 * on. What a step made (the page, the task, the routine) is read from the
 * server, never taken from the bot's words.
 */
import { Button, Input } from "@axe-os/ui";
import { createContext, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import type { ViewSpec } from "@axe-os/data-hub";
import { botNameProblem, runtimeReady, type Chat, type TaskSummary } from "../../shared/api-types";
import type { RcDriveView } from "../../shared/rc";
import { shortcutKeycap, SHORTCUTS, type ShortcutId } from "../../shared/shortcuts";
import type { SettingsSection } from "../../shared/ipc";
import { newKey, unwrap, useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import { useHubBots, useHubDocsList, useHubMessages, useHubRuntimes, useHubView } from "../hub-client";
import { useHudStore } from "../hud-store";
import { linkOptions } from "../link-router";
import { useProfiles } from "../profiles";
import {
  answerOf,
  ASK_AGAIN,
  askRoutine,
  askTask,
  askWork,
  COUNTED,
  docFor,
  DOCS,
  nextStep,
  QUIET_MS,
  SLOW_MS,
  stepNumber,
  TOUR_TITLE,
  tourControls,
  workName,
  type Answer,
  type Tour,
  type WorkKind,
} from "../tour";
import { useConnection } from "../use-connection";
import { useWorkspace } from "../workspace-store";
import { WorkingGlyph } from "./bot-status";
import { CLOUD_CONSOLE } from "./profile-setup";
import { renameProblem } from "./rename-bot";
import styles from "./tour.module.css";

/** Starts the tour in the main chat, or goes on with it; null where it cannot run. */
export const TourContext = createContext<(() => void) | null>(null);

/** What the press allows, in the words of the button that does it. */
export function useTourPromise(bot: string): string {
  return useProfiles()?.app.rc.enabled ? `Lets ${bot} control this window until it ends.` : "";
}

const says = (e: unknown) => (e instanceof Error ? e.message : String(e));
const CONTROL = "tour";
const SHOWN: ShortcutId[] = ["search", "toggleChatVisibility", "toggleChatLayout", "settings"];

const KINDS: { kind: WorkKind; title: string; text: string; ask: string; hint: string }[] = [
  { kind: "code", title: "A code project", text: "I read it and change nothing.", ask: "Where is the project?", hint: "A folder or a repository address" },
  { kind: "research", title: "Research", text: "I look into it for you.", ask: "What do you want to know?", hint: "One question or topic" },
  { kind: "other", title: "Something else", text: "Tell me in a few words.", ask: "What are you working on?", hint: "A trip, a report, a decision…" },
];

export type TourCardProps = {
  tour: Tour;
  chat: Chat;
  thread: Chat | null;
  bot: string;
  local: boolean;
  drive?: RcDriveView;
  /** The first message made the thread: it takes the pane, with `tour` as it is now. */
  onThread: (thread: Chat, tour: Tour) => void;
  onContinue: () => void;
  onSettings?: (section?: SettingsSection) => void;
};

/** How the asked step stands; `asked` null: nothing to wait for. */
function useAnswer(tour: Tour, thread: Chat | null, bot: string): Answer {
  const asked = tour.asked;
  const conn = useConnection();
  const messages = useHubMessages(asked ? tour.thread : null);
  const bots = useHubBots(!!asked);
  const runtimes = useHubRuntimes(!!asked && conn.status === "connected");
  const status = thread?.status;
  const busy = status === "working" || status === "queued";
  /** The asked message that has waited long; the one the bot went quiet on. */
  const [slow, setSlow] = useState<number | null>(null);
  const [quiet, setQuiet] = useState<number | null>(null);
  const message = asked?.message ?? null;
  const sent = asked?.sent ?? 0;
  useEffect(() => {
    if (message === null) return;
    const t = setTimeout(() => setSlow(message), Math.max(0, sent + SLOW_MS - Date.now()));
    return () => clearTimeout(t);
  }, [message, sent]);
  useEffect(() => {
    if (message === null || busy) return;
    const t = setTimeout(() => setQuiet(message), QUIET_MS);
    return () => {
      clearTimeout(t);
      setQuiet(null);
    };
  }, [message, busy]);
  return answerOf({
    connected: conn.status === "connected",
    status,
    replied: message !== null && !!messages.data?.some((m) => m.id > message && m.sender === `bot:${bot}`),
    paused: bots.data?.find((b) => b.name === bot)?.state === "paused",
    signedIn: runtimes.data ? runtimes.data.runtimes.some(runtimeReady) : null,
    slow: message !== null && slow === message,
    quiet: message !== null && quiet === message,
  });
}

/** What the asked step made, by the server's word. */
function useMade(tour: Tour, bot: string) {
  const on = !!tour.asked;
  const docs = useHubDocsList(tour.step === "work" || (on && tour.step === "result") ? DOCS.slice(0, -1) : null);
  const tasks = useHubView(useMemo<Extract<ViewSpec, { kind: "tasks.list" }> | null>(() => (on && tour.step === "task" ? { kind: "tasks.list", owner: `bot:${bot}`, sort: "id", limit: 20 } : null), [on, tour.step, bot]));
  const routines = useHubView(useMemo<Extract<ViewSpec, { kind: "routines.list" }> | null>(() => (on && tour.step === "routine" ? { kind: "routines.list", owner: `bot:${bot}` } : null), [on, tour.step, bot]));
  // The server's own clock on both sides; it may keep whole seconds.
  const since = tour.asked ? Math.floor(Date.parse(tour.asked.at) / 1000) * 1000 : Infinity;
  const isNew = (x: { created_at: string }) => Date.parse(x.created_at) >= since;
  return {
    taken: docs?.docs.map((d) => d.path) ?? [],
    doc: tour.asked && tour.work && docs?.docs.some((d) => d.path === tour.work!.doc) ? tour.work.doc : null,
    task: tasks?.tasks.filter(isNew).at(-1) ?? null,
    routine: routines?.routines.filter((r) => isNew(r) && r.enabled && !r.archived).at(-1) ?? null,
  };
}

/** What became of the task, by its state: only one that runs, or did, has started. */
function taskTitle({ id, state, runs }: TaskSummary): string {
  if (state === "escalated") return `Task #${id} needs you`;
  if ((state === "pending" || state === "blocked") && !runs) return `Task #${id} is waiting to start`;
  return `I started task #${id}`;
}

/** One view of the card: its words, then what the owner can do. */
function Step({ title, busy, text, error, children }: { title: string; busy?: boolean; text?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <>
      <div className={styles.words} role="status">
        <h3 className={styles.title}>
          {busy && <WorkingGlyph />}
          <span>{title}</span>
        </h3>
        {text && <p className={styles.text}>{text}</p>}
      </div>
      {children}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export function TourCard({ tour, chat, thread, bot, local, drive, onThread, onContinue, onSettings }: TourCardProps) {
  const api = useAxe();
  const links = useLinkDispatch();
  const hud = useHudStore();
  const answer = useAnswer(tour, thread, bot);
  const made = useMade(tour, bot);
  const promise = useTourPromise(bot);
  /** The task's pane is open already: the bot has put it there. */
  const panes = useWorkspace((s) => s.panes);
  const onCanvas = (task: number) => Object.values(panes).some((p) => p.widgetId === "axe.task" && Number(p.bindings.taskId) === task);
  const card = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<WorkKind | null>(null);
  const [about, setAbout] = useState("");
  const [name, setName] = useState(bot);
  const [keys, setKeys] = useState(false);
  /** One key per message, so a retry never posts it twice. */
  const sending = useRef<{ text: string; key: string } | null>(null);

  const set = useCallback((t: Tour | null) => hud.getState().setTour(t), [hud]);
  // What was pressed is gone with its step: the keyboard goes on in the card.
  const view = `${tour.on} ${tour.step} ${!!tour.asked} ${tour.pane} ${kind}`;
  useEffect(() => {
    if (document.activeElement === document.body) card.current?.focus({ preventScroll: true });
  }, [view]);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(says(e));
    } finally {
      setBusy(false);
    }
  };
  /** Asks in the tour's thread (its first message makes it), then waits in `then`'s step. */
  const ask = async (text: string, then: Tour) => {
    if (sending.current?.text !== text) sending.current = { text, key: newKey() };
    const m = { text, attachments: [], idempotencyKey: sending.current.key };
    const first = then.thread === null ? await unwrap(api.hubAction({ type: "startThread", chatId: chat.id, title: TOUR_TITLE, ...m })) : null;
    const message = first?.message ?? (await unwrap(api.hubAction({ type: "sendMessage", chatId: then.thread!, ...m })));
    sending.current = null;
    const now = hud.getState().tour;
    if (!now || now.chat !== then.chat) return;
    // Stopped meanwhile: it stays so, at the step it asked for.
    const next: Tour = { ...then, on: now.on, thread: first?.thread.id ?? then.thread, asked: { message: message.id, at: message.at, sent: Date.now() } };
    if (first) onThread(first.thread, next);
    else set(next);
  };
  const next = () => {
    setError(null);
    hud.getState().pointAt(null);
    set(nextStep(tour));
  };
  /** After an answer that did not come: the next steps do not build on it. */
  const without = () => set(nextStep({ ...tour, work: answer === "stopped" || answer === "signed_out" ? null : tour.work }));
  const end = () => {
    const s = hud.getState();
    s.setTour(null);
    s.pointAt(null);
    if (s.threadDraft === "tour") s.closeThread();
  };

  const start = (k: WorkKind, what: string) =>
    run(async () => {
      const work = { kind: k, about: what, doc: docFor(what, made.taken) };
      await ask(askWork(work), { ...nextStep(tour), work });
    });
  const pick = (k: WorkKind) => {
    if (k !== "code" || !local) return setKind(k);
    void run(async () => {
      const { path } = await unwrap(api.pickFolder());
      if (path === null) return;
      const work = { kind: k, about: path, doc: docFor(path, made.taken) };
      await ask(askWork(work), { ...nextStep(tour), work });
    });
  };
  /** Opens `target` beside the chat and points at it. */
  const show = (target: string) =>
    run(async () => {
      const out = target === "pulse" ? links?.openOverview("axe.pulse") : await links?.openLink(target, { pane: true });
      if (!out?.ok || out.action !== "pane") throw new Error(out && !out.ok && "message" in out && out.message ? out.message : "It did not open. Go on, and open it later.");
      set({ ...tour, pane: out.paneId });
      hud.getState().pointAt({ at: `pane:${out.paneId}`, caption: null, seconds: 8, own: true });
    });

  const press = (label: string, go: (e: MouseEvent<HTMLButtonElement>) => void, variant: "primary" | "secondary" | "ghost" = "secondary") => (
    <Button data-command="tour.take" data-control={CONTROL} variant={variant} size="md" disabled={busy} onClick={go}>
      {label}
    </Button>
  );
  const row = (...buttons: ReactNode[]) => <div className={styles.actions}>{buttons.map((b, i) => <span key={i} className={styles.action}>{b}</span>)}</div>;

  /** The asked step while it has made nothing yet. */
  const waiting = (doing: string, text: string) => {
    const on = press("Go on without it", without);
    if (answer === "signed_out")
      return (
        <Step title="No AI account is connected" text="I start by myself as soon as one works." error={error}>
          {row(
            press("Connect an account", (e) => void links?.openControlPlane({ ref: "page:runtimes", ...linkOptions(e) }), "primary"),
            on,
          )}
        </Step>
      );
    if (answer === "stopped")
      return (
        <Step title="I stopped without an answer" text="Often that is a usage limit, or an AI account that needs a new sign-in." error={error}>
          {row(
            press("Try again", () => void run(() => ask(ASK_AGAIN, tour)), "primary"),
            press("Check the account", (e) => void links?.openControlPlane({ ref: "page:runtimes", ...linkOptions(e) })),
            on,
          )}
        </Step>
      );
    if (answer === "offline")
      return (
        <Step title="The connection is gone" text="I go on when it is back." error={error}>
          {row(on)}
        </Step>
      );
    return (
      <Step title={doing} busy text={answer === "slow" ? "This takes longer than usual. It goes on even if you move ahead." : text} error={error}>
        {row(on)}
      </Step>
    );
  };

  const work = tour.work;
  const n = stepNumber(tour);
  const mayControl = tourControls(tour) && drive?.tour === bot;
  let step: ReactNode;
  if (tour.step === "work") {
    const picked = KINDS.find((k) => k.kind === kind);
    step = picked ? (
      <Step title={picked.ask} error={error}>
        <form data-command="tour.take"
          className={styles.form}
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (about.trim()) void start(picked.kind, about.trim());
          }}
        >
          <Input data-command="tour.take" className={styles.input} aria-label={picked.ask} spellCheck placeholder={picked.hint} value={about} maxLength={1000} autoFocus onChange={(e) => setAbout(e.target.value)} />
          <Button data-command="tour.take" data-control={CONTROL} type="submit" variant="primary" size="md" busy={busy} disabled={!about.trim()}>
            Start
          </Button>
          <Button
            data-command="tour.take" data-control={CONTROL}
            variant="ghost"
            size="md"
            disabled={busy}
            onClick={() => {
              setKind(null);
              setError(null);
            }}
          >
            Back
          </Button>
        </form>
      </Step>
    ) : (
      <Step title="What are you working on?" text="Pick one and I write you a first page about it." error={error}>
        <div className={styles.kinds}>
          {KINDS.map((k) => (
            <button key={k.kind} type="button" className={styles.kind} data-command="tour.take" data-control={CONTROL} disabled={busy} onClick={() => pick(k.kind)}>
              <span className={styles.kindTitle}>{k.title}</span>
              <span className={styles.kindText}>{k.text}</span>
            </button>
          ))}
        </div>
        {row(press("Skip", next))}
      </Step>
    );
  } else if (tour.step === "result") {
    if (tour.pane !== null)
      step = (
        <Step title="This space is the canvas" text={`Pages, tasks and websites open here, beside our chat. ${shortcutKeycap("search").startsWith("⌘") ? "⌘" : "Ctrl"}-click a link to put it here.`} error={error}>
          {row(press("Next", next, "primary"))}
        </Step>
      );
    else if (tour.asked && work && made.doc)
      step = (
        <Step title="Your page is ready" text="I can put it next to our chat." error={error}>
          {row(press("Show it", () => void show(`doc:${made.doc}`), "primary"), press("Not now", next, "ghost"))}
        </Step>
      );
    else if (tour.asked && answer !== "done") step = waiting(work ? (work.kind === "code" ? `Reading ${workName(work)}` : "Working on your page") : "Working", "It takes a few minutes. I tell you here when the page is ready.");
    else
      step = (
        <Step title={tour.asked ? "I answered without a page" : "Results open beside our chat"} text={tour.asked ? "My answer is above. Pages open beside our chat; I can show you with Pulse, the live overview." : "I can show you with Pulse, the live overview of what is running."} error={error}>
          {row(press("Show me", () => void show("pulse"), "primary"), press("Not now", next, "ghost"))}
        </Step>
      );
  } else if (tour.step === "task") {
    if (tour.asked && made.task) {
      const task = made.task;
      step = (
        <Step title={taskTitle(task)} text={task.state === "escalated" ? "It is not running. Open it to see why." : task.title} error={error}>
          {row(press("Next", next, "primary"), !onCanvas(task.id) && press("Show it", () => void show(`task:${task.id}`)))}
        </Step>
      );
    } else if (tour.asked && answer !== "done") step = waiting("Starting the task", "You can go on here meanwhile.");
    else if (tour.asked)
      step = (
        <Step title="No task was started" text="My answer is above. You can ask for a task any time." error={error}>
          {row(press("Next", next, "primary"))}
        </Step>
      );
    else if (work)
      step = (
        <Step title="Shall I go further in the background?" text="I start a task for the best next step. We can keep talking while it works." error={error}>
          {row(press("Start it", () => void run(() => ask(askTask(work), tour)), "primary"), press("Not now", next, "ghost"))}
        </Step>
      );
    else
      step = (
        <Step title="Bigger work runs as a task" text="Ask for one, and it works in the background while we keep talking. I tell you when it is done." error={error}>
          {row(press("Next", next, "primary"))}
        </Step>
      );
  } else if (tour.step === "routine") {
    if (tour.asked && made.routine) {
      const at = new Date(made.routine.next_at * 1000).toLocaleString(undefined, { weekday: "long", hour: "2-digit", minute: "2-digit" });
      step = (
        <Step title="Your routine is on" text={`It runs next on ${at}. Ask me to change or stop it any time.`} error={error}>
          {row(press("Next", next, "primary"))}
        </Step>
      );
    } else if (tour.asked && answer !== "done") step = waiting("Setting up the routine", "It takes a moment.");
    else if (tour.asked)
      step = (
        <Step title="No routine is on" text="My answer is above. You can ask for a routine any time." error={error}>
          {row(press("Next", next, "primary"))}
        </Step>
      );
    else if (work)
      step = (
        <Step title="Should I look at this every morning?" text={`At 9:00, and I tell you here what is new.${local ? " This Mac must be awake then." : ""}`} error={error}>
          {row(press("Every morning", () => void run(() => ask(askRoutine(Intl.DateTimeFormat().resolvedOptions().timeZone), tour)), "primary"), press("No, thanks", next, "ghost"))}
        </Step>
      );
    else
      step = (
        <Step title="Repeated work is a routine" text="For example: every morning at 9:00, tell me what changed. Ask for one any time." error={error}>
          {row(press("Next", next, "primary"))}
        </Step>
      );
  } else if (tour.step === "name") {
    const typed = name.trim();
    const problem = typed === bot ? null : typed ? botNameProblem(typed) : null;
    step = (
      <Step title="Want to give me another name?" error={problem ?? error}>
        <form data-command="tour.take"
          className={styles.form}
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (!typed || typed === bot || problem) return;
            void run(async () => {
              const r = await api.hubAction({ type: "renameBot", bot, to: typed });
              if (!r.ok) throw new Error(renameProblem(r.error, bot, typed));
              next();
            });
          }}
        >
          <Input data-command="tour.take"
            className={styles.input}
            aria-label="Name"
            aria-invalid={problem ? true : undefined}
            value={name}
            autoComplete="off"
            spellCheck={false}
            onFocus={(e) => e.target.select()}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
          <Button data-command="tour.take" data-control={CONTROL} type="submit" variant="primary" size="md" busy={busy} disabled={!typed || typed === bot || !!problem}>
            Rename
          </Button>
          <Button data-command="tour.take" data-control={CONTROL} variant="ghost" size="md" disabled={busy} onClick={next}>
            Keep {bot}
          </Button>
        </form>
      </Step>
    );
  } else {
    const portal = (e: MouseEvent, at: { ref: string } | { path: string; preview: true }) => void links?.openControlPlane({ ...at, ...linkOptions(e) });
    step = (
      <Step title="That is the tour" text="More, whenever you want it:" error={error}>
        {row(
          <Button
            data-command="tour.take" data-control={CONTROL}
            size="md"
            aria-expanded={keys}
            onClick={() => {
              setKeys(!keys);
              if (!keys) hud.getState().pointAt({ at: "search", caption: "Search opens chats, docs and tasks", seconds: 6, own: true });
            }}
          >
            {shortcutKeycap("search")} and shortcuts
          </Button>,
          press("Add another bot", (e) => portal(e, { ref: "page:bots" })),
          press("Telegram", (e) => portal(e, { path: `/bots/${encodeURIComponent(bot)}?tab=settings`, preview: true })),
          local && press("Axe Cloud", () => void api.openExternal(CLOUD_CONSOLE)),
          onSettings && press("Settings", () => onSettings()),
        )}
        {keys && (
          <dl className={styles.keys}>
            {SHOWN.map((k) => (
              <div key={k} className={styles.key}>
                <dt>{SHORTCUTS[k].hint}</dt>
                <dd>{shortcutKeycap(k)}</dd>
              </div>
            ))}
          </dl>
        )}
        {row(press("Done", end, "primary"))}
      </Step>
    );
  }

  const stopped = !tour.on;
  if (stopped)
    step = (
      <Step title="The tour is paused" text={n <= COUNTED ? `You are at step ${n} of ${COUNTED}. ${promise && `Continue ${promise.charAt(0).toLowerCase()}${promise.slice(1)}`}` : undefined}>
        {row(press("Continue", onContinue, "primary"), press("End tour", end, "ghost"))}
      </Step>
    );
  return (
    <section ref={card} className={styles.card} data-alone={tour.thread === null || undefined} data-step={stopped ? "stopped" : tour.step} data-testid="tour" aria-label="Tour" tabIndex={-1}>
      {!stopped && tour.step !== "menu" && (
        <header className={styles.head}>
          <span className={styles.count}>{n <= COUNTED ? `Step ${n} of ${COUNTED}${mayControl && n > 1 ? " · I can control this window" : ""}` : "One more thing"}</span>
          <Button data-command="tour.take" data-control={CONTROL} variant="ghost" onClick={() => set({ ...tour, on: false })}>
            Stop tour
          </Button>
        </header>
      )}
      {step}
      {mayControl && n === 1 && <p className={styles.hint}>I can control this window until the tour ends. No screenshots.</p>}
    </section>
  );
}
