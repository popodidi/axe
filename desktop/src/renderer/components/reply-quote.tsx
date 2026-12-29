/**
 * A reply's quote of the message it answers (`reply_to`): in a message, a
 * smaller, subdued bubble sitting just above the main message bubble with a
 * reply glyph, the original's sender and a one-line snippet; a click scrolls
 * the list to the original (loading older history until it is there) and
 * marks it. A quoted message that is deleted, or not in the loaded history,
 * shows a placeholder in its place; a click still looks for it. In the
 * composer the chip reads "Replying to <name>" with × (Esc also cancels it,
 * hud-store.ts).
 */
import { actionIcons } from "@axe-os/tokens";
import { IconShapes } from "@axe-os/ui";
import { quoteOf, replyingTo } from "@axe-os/client-core";
import type { ChatMessage } from "../../shared/api-types";
import styles from "./reply-quote.module.css";

/** The compact subdued reply bubble above a message: a click shows the original. */
export function ReplyQuote({ original, me, onShow }: { original: ChatMessage | undefined; me: string; onShow: () => void }) {
  const p = quoteOf(original, me);
  return (
    <button data-command="chat.jump"
      type="button"
      className={styles.quote}
      data-missing={p.missing || undefined}
      data-testid="reply-quote"
      aria-label={p.name ? `Reply to ${p.name}: ${p.text}. Show the original` : `Reply to an earlier message. Show the original`}
      onClick={onShow}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" className={styles.icon}>
        <IconShapes icon={actionIcons.reply} />
      </svg>
      {p.name && <span className={styles.name}>{p.name}</span>}
      <span className={styles.text}>{p.text}</span>
    </button>
  );
}

/** The composer's chip while a reply is being written: × cancels. */
export function ReplyChip({ original, me, onCancel }: { original: ChatMessage; me: string; onCancel: () => void }) {
  const p = quoteOf(original, me);
  return (
    <div className={styles.chip} data-axe-layer="" data-hud-layer="" data-testid="reply-chip" role="status">
      <div className={styles.chipBody}>
        <span className={styles.label}>
          Replying to <span className={styles.name}>{replyingTo(original.sender, me)}</span>
        </span>
        <span className={styles.text}>{p.text}</span>
      </div>
      <button data-command="message.send" data-control="reply-cancel" type="button" className={styles.cancel} aria-label="Cancel reply" onClick={onCancel}>
        ×
      </button>
    </div>
  );
}
