/**
 * State (d) of first-run onboarding: the server has bots but the owner has
 * no chat yet. Shown inside the HUD card: one click on a bot opens (pairs)
 * its primary chat. With one bot the HUD pairs on its own and this view
 * only shows the progress or the failure.
 */
import type { ReactNode } from "react";
import type { BotSummary } from "../../shared/api-types";
import styles from "./bot-picker.module.css";

const plural = (n: number) => `${n} bot${n === 1 ? "" : "s"}`;

export function BotPicker({
  bots,
  host,
  pairing,
  error,
  onPick,
  actions,
}: {
  bots: BotSummary[];
  host: string;
  /** The bot whose chat is being opened. */
  pairing: string | null;
  error: string | null;
  onPick: (bot: string) => void;
  actions?: ReactNode;
}) {
  return (
    <section className={styles.picker} data-testid="bot-picker" aria-label="Start a conversation">
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <h2 className={styles.title}>Start a conversation</h2>
          <span className={styles.meta}>
            {plural(bots.length)}
            {host ? ` on ${host}` : ""}
          </span>
        </div>
        <div className={styles.headerRight}>{actions}</div>
      </header>
      <div className={styles.body}>
        <p className={styles.lead}>Pick a bot to open its chat.</p>
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
        <ul className={styles.list} aria-label="Bots">
          {bots.map((b) => (
            <li key={b.name} className={styles.row}>
              <span className={styles.dot} data-state={b.state} aria-hidden="true" />
              <span className={styles.text}>
                <span className={styles.name}>{b.name}</span>
                <span className={styles.sub}>
                  {[b.state === "paused" ? "Paused" : null, b.agent].filter(Boolean).join(" · ")}
                </span>
              </span>
              <button
                data-control="bot-open-chat"
                type="button"
                className={styles.open}
                aria-label={`Open chat with ${b.name}`}
                disabled={pairing !== null}
                onClick={() => onPick(b.name)}
              >
                {pairing === b.name ? "Opening…" : "Open chat"}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <footer className={styles.footer}>Press ⌘K anytime to switch bots</footer>
    </section>
  );
}
