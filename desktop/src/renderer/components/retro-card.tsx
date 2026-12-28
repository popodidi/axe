import { Button } from "@axe-os/ui";
import { useState } from "react";
import type { RetroCard as Card } from "../../shared/api-types";
import { newKey, unwrap, useAxe } from "../api";
import styles from "./retro-card.module.css";

const choices = [
  ["n", "needed", "Needed", "The bot was right to ask"],
  ["c", "could_decide", "Decide", "The bot could have decided"],
  ["x", "should_not_exist", "Drop", "This ask should not exist"],
] as const;

/** Each action returns the same message, also pushed to other windows.
 * The server owns the page, ratings and closure across both channels. */
export function RetroCard({ card, chatId, msgId, readOnly }: { card: Card; chatId: number; msgId: number; readOnly: boolean }) {
  const api = useAxe();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const { items, page, page_size: size, ratings, dismissed, more } = card;
  const rated = items.filter((i) => ratings[i.ask]).length;
  const pages = Math.ceil(items.length / size);
  const visible = items.slice(page * size, (page + 1) * size);
  const title = card.every === 604800 ? "Weekly retro" : `Retro · ${card.every / 86400} days`;
  async function press(data: string) {
    if (readOnly || pending || dismissed) return;
    setPending(data);
    setError("");
    try {
      await unwrap(api.hubAction({ type: "pressButton", chatId, msgId, data, idempotencyKey: newKey() }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not update the retro");
    } finally {
      setPending("");
    }
  }
  const action = (data: string) => ({
    "data-control": "message-button",
    "data-command": "message.press",
    disabled: readOnly || !!pending,
    busy: pending === data,
    onClick: () => void press(data),
  });
  return (
    <section className={styles.card} aria-label={title}>
      <div className={styles.header}>
        <strong>{title}</strong>
        <span className={styles.meta} aria-live="polite">
          {dismissed ? "Dismissed · " : ""}{rated} of {items.length} rated
        </span>
      </div>
      {!dismissed && <>
        {visible.map((item) => {
          const rec = choices.find(([, rating]) => rating === item.rec);
          return (
            <div key={item.ask} className={styles.item}>
              <strong>{item.line}</strong>
              {item.detail && <div className={styles.detail}>{item.detail}</div>}
              {rec && <div className={styles.meta}>Suggested {rec[2]}{item.why && ` · ${item.why}`}</div>}
              <div role="group" aria-label={item.line} className={styles.choices}>
                {choices.map(([code, rating, label, hint]) => {
                  const selected = ratings[item.ask] === rating;
                  return <Button key={code} title={hint} aria-pressed={selected} variant={selected ? "primary" : "secondary"} {...action(`rate:${item.ask}:${code}`)}>{label}</Button>;
                })}
              </div>
            </div>
          );
        })}
        {more > 0 && <span className={styles.meta}>{more} more outside this card stay unrated.</span>}
        {visible.some((i) => i.rec && !ratings[i.ask]) &&
          <Button {...action(`ra:${page}`)}>Accept suggestions on this page</Button>}
        <div className={styles.footer}>
          {pages > 1 && <>
            {page > 0 && <Button variant="ghost" {...action(`rp:${page - 1}`)}>Previous</Button>}
            <span className={styles.meta}>{page + 1} / {pages}</span>
            {page + 1 < pages && <Button variant="ghost" {...action(`rp:${page + 1}`)}>Next</Button>}
          </>}
          <Button variant="ghost" className={styles.dismiss} {...action("rd")}>{rated === items.length ? "Done" : "Dismiss"}</Button>
        </div>
      </>}
      {error && <span role="alert">{error}</span>}
    </section>
  );
}
