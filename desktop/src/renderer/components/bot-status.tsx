/**
 * A bot's activity in one chat, from one source: the chat's derived
 * `status` (`working`, `queued`, `idle`, `archived`; GET /api/chats). The
 * status line above the composer, the Collapsed Pill and the ⌘K rows all
 * read `botState` and draw `WorkingGlyph` while the bot works: eight dots
 * orbiting a core, a light running round once per cycle. Under reduced
 * motion the glyph stands still as a fading trail, still clearly "busy".
 */
import type { ReactNode } from "react";
import type { Chat } from "../../shared/api-types";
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

/** The orbit, clockwise from the top left (a 12-unit box). */
const ORBIT = [
  [2, 2],
  [6, 2],
  [10, 2],
  [10, 6],
  [10, 10],
  [6, 10],
  [2, 10],
  [2, 6],
] as const;

export function WorkingGlyph({ className }: { className?: string }) {
  return (
    <svg className={`${styles.glyph} ${className ?? ""}`} viewBox="0 0 12 12" aria-hidden="true" data-working-glyph="">
      {ORBIT.map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r={1.15} className={styles.orbit} />
      ))}
      <circle cx={6} cy={6} r={1.15} className={styles.core} />
    </svg>
  );
}

/** A dot for the state: filled while busy or waiting, hollow when idle. */
export function StateDot({ state }: { state: BotState }) {
  return <span className={styles.dot} data-state={state} aria-hidden="true" />;
}

/** The state's mark: the glyph while working, a dot otherwise. */
export function StateMark({ state }: { state: BotState }) {
  return state === "working" ? <WorkingGlyph /> : <StateDot state={state} />;
}

/** The line just above the composer: what the bot is doing now, and (a
 * bot on several nodes) the nodes its next wake tries. */
export function StatusLine({ chat, bot, placement }: { chat: Chat; bot: string; placement?: ReactNode }) {
  const state = botState(chat.status);
  return (
    <p className={styles.line} role="status" data-state={state} data-testid="bot-status">
      <StateMark state={state} />
      <span className={styles.bot}>{bot}</span>
      <span className={styles.label}>{STATE_LABEL[state]}</span>
      {placement}
    </p>
  );
}
