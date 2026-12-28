/**
 * A bot's activity in one chat, from one source: the chat's derived
 * `status` (`working`, `queued`, `idle`, `archived`; GET /api/chats). The
 * status line above the composer, the chat rail and the ⌘K rows all read
 * `botState` and draw `WorkingGlyph` while the bot works: the Axe mark
 * winding back and swinging half a turn, after which it looks the same.
 * The status line keeps the mark in every state, still unless the bot works.
 * Under reduced motion it always stands still.
 */
import { useState, type ReactNode } from "react";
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

/** The line just above the composer: what the bot is doing now, and (a
 * bot on several nodes) the nodes its next wake tries. */
export function StatusLine({ chat, bot, placement }: { chat: Chat; bot: string; placement?: ReactNode }) {
  const state = botState(chat.status);
  return (
    <p className={styles.line} role="status" data-state={state} data-testid="bot-status">
      <WorkingGlyph key={chat.id} working={state === "working"} />
      <span className={styles.bot}>{bot}</span>
      <span className={styles.label}>{STATE_LABEL[state]}</span>
      {placement}
    </p>
  );
}
