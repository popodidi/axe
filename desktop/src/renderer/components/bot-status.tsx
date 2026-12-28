/**
 * A bot's activity in one chat, from one source: the chat's derived
 * `status` (`working`, `queued`, `idle`, `archived`; GET /api/chats). The
 * status line above the composer, the chat rail and the ⌘K rows all read
 * `botState` and draw `WorkingGlyph` while the bot works: the Axe mark
 * winding back and swinging half a turn, after which it looks the same.
 * The status line keeps the mark in every state, still unless the bot works.
 * Under reduced motion it always stands still.
 *
 * The status line is a button that opens the bot's run in this chat: the
 * live one, else the last. It reads the chat's runs only, never a log.
 */
import { duration, epochMs } from "@axe-os/ui";
import type { BotRun } from "@axe-os/api-types";
import type { ViewSpec } from "@axe-os/data-hub";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { botsOf, type Chat } from "../../shared/api-types";
import { useLinkDispatch } from "../canvas/link-context";
import { useHubView } from "../hub-client";
import { linkOptions } from "../link-router";
import styles from "./bot-status.module.css";

export type BotState = "working" | "waiting" | "idle" | "archived";

export const STATE_LABEL: Record<BotState, string> = {
  working: "Working…",
  waiting: "Waiting to start",
  idle: "Idle",
  archived: "Archived",
};

/** `queued` (a wake not yet delivered) reads as waiting. */
export function botState(status: string | null | undefined): BotState {
  if (status === "working") return "working";
  if (status === "queued") return "waiting";
  if (status === "archived") return "archived";
  return "idle";
}

/** The two blades of `web/app/icon.svg`. */
const MARK =
  "M296.39 188.203 Q303.602 180.99 296.39 172.335 Q266.819 136.994 274.752 84.343 Q276.916 64.869 253.836 69.197 Q95.161 95.161 69.197 253.836 Q64.869 276.916 84.343 274.752 Q136.994 266.819 172.335 296.39 Q180.99 303.602 188.203 296.39 L209.84 274.752 Q214.889 269.704 214.889 261.049 L214.889 229.314 Q214.889 214.889 229.314 214.889 L261.049 214.889 Q269.704 214.889 274.752 209.84 Z M215.61 323.797 Q208.398 331.01 215.61 339.665 Q245.181 375.006 237.248 427.657 Q235.084 447.131 258.164 442.803 Q416.839 416.839 442.803 258.164 Q447.131 235.084 427.657 237.248 Q375.006 245.181 339.665 215.61 Q331.01 208.398 323.797 215.61 L302.16 237.248 Q297.111 242.296 297.111 250.951 L297.111 282.686 Q297.111 297.111 282.686 297.111 L250.951 297.111 Q242.296 297.111 237.248 302.16 Z";

/** The mark swings while `working`; when work ends it finishes the swing it is in. */
export function WorkingGlyph({ working = true }: { working?: boolean }) {
  const [swinging, setSwinging] = useState(working);
  if (working && !swinging) setSwinging(true);
  return (
    <svg
      className={styles.glyph}
      viewBox="58 58 396 396"
      aria-hidden="true"
      data-working-glyph=""
      data-swinging={swinging || undefined}
      onAnimationIteration={() => setSwinging(working)}
    >
      <path d={MARK} />
    </svg>
  );
}

/** Time since `from`, each second. Its own component, so only this text redraws. */
export function Elapsed({ from, words = duration }: { from: number; words?: (ms: number) => string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{words(Math.max(0, now - from))}</>;
}

/** The least time one step stays in the line. */
const STEP_MS = 1500;

/** `text`, changed at most once every `STEP_MS`: steps shorter than that do not flicker by. */
function useCalm(text: string): string {
  const [shown, setShown] = useState(text);
  const since = useRef(0);
  useEffect(() => {
    if (text === shown) return;
    const t = setTimeout(() => {
      since.current = Date.now();
      setShown(text);
    }, Math.max(0, since.current + STEP_MS - Date.now()));
    return () => clearTimeout(t);
  }, [text, shown]);
  return shown;
}

function Step({ run }: { run: BotRun }) {
  const step = useCalm(run.current_activity?.trim() ?? "");
  const from = epochMs(run.started_at);
  return (
    <>
      {step && (
        <span className={styles.step} title={step}>
          {step}
        </span>
      )}
      {from !== undefined && (
        <span className={styles.time}>
          <Elapsed from={from} />
        </span>
      )}
    </>
  );
}

/** One bot's line. `run`: its live or last run in the chat, once known. */
function Line({ state, name, run, placement }: { state: BotState; name: string; run?: BotRun; placement?: ReactNode }) {
  const links = useLinkDispatch();
  const working = state === "working";
  // The chat's status can come before its new run: the last one is not what the bot does now.
  const ready = !!run && run.live === working;
  const from = epochMs(run?.started_at);
  const to = epochMs(run?.ended_at);
  const took = from !== undefined && to !== undefined ? duration(Math.max(0, to - from)) : "";
  const content = (
    <>
      <WorkingGlyph working={working} />
      <span className={styles.bot}>{name}</span>
      <span className={styles.label}>{STATE_LABEL[state]}</span>
      {ready && working && <Step key={run.id} run={run} />}
      {ready && !working && <span className={styles.last}>Last run{took && `, ${took}`}</span>}
      {run && (
        <svg className={styles.chevron} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6.2 4 4 4-4 4" />
        </svg>
      )}
    </>
  );
  return (
    <div className={styles.line} data-state={state} data-testid="bot-status">
      {/* Only the state is announced, not every step. */}
      <span role="status" className={styles.srOnly}>
        {name} {STATE_LABEL[state]}
      </span>
      {run ? (
        <button
          data-command="link.open"
          data-control="bot-run"
          data-link={`run:bot/${run.id}`}
          type="button"
          className={styles.open}
          aria-disabled={!ready || undefined}
          aria-label={`${name} ${STATE_LABEL[state]}, open ${working ? "this run" : `the last run${took && `, ${took}`}`}`}
          onClick={(e) => {
            if (ready) void links?.openLink(`run:bot/${run.id}`, { ...linkOptions(e), view: { config: { follow: true } } });
          }}
        >
          {content}
        </button>
      ) : (
        <span className={styles.open} aria-hidden="true">
          {content}
        </span>
      )}
      {placement}
    </div>
  );
}

/** The line just above the composer: what the bot is doing now, and (a
 * bot on several nodes) the nodes its next wake tries. In a chat with several
 * bots, one line for each that works. */
export function StatusLine({ chat, bot, placement }: { chat: Chat; bot: string; placement?: ReactNode }) {
  const state = botState(chat.status);
  const bots = botsOf(chat);
  const only = bots.length === 1 ? bots[0] : undefined;
  const several = bots.length > 1;
  const snap = useHubView(
    useMemo<Extract<ViewSpec, { kind: "runs.list" }>>(
      () => ({ kind: "runs.list", source: "bot", ...(only ? { bot: only } : {}), context: `axe_chat:${chat.id}`, limit: several ? 20 : 1 }),
      [chat.id, only, several],
    ),
  );
  const runs = (snap?.runs ?? []) as BotRun[];
  const live = several && state === "working" ? runs.filter((r, i) => r.live && runs.findIndex((o) => o.live && o.bot === r.bot) === i) : [];
  if (live.length) return live.map((r) => <Line key={`${chat.id}:${r.bot}`} state={state} name={r.bot} run={r} />);
  return <Line key={chat.id} state={state} name={bot} run={runs[0]} placement={placement} />;
}
