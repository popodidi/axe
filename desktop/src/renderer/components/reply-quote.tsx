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
import { attachmentsOf, flagsOf, isVoice, type ChatMessage } from "../../shared/api-types";
import styles from "./reply-quote.module.css";

/** A sender as a chat shows it: "You", a bot by its name. */
export const who = (p: string, me: string) => (p === me ? "You" : p.startsWith("bot:") ? p.slice(4) : p);

/** At most this many characters of the original show in a quote. */
const SNIPPET_CAP = 140;

/** A message as one line of plain text: Markdown marks dropped, an attachment by its kind. */
export function snippetOf(m: ChatMessage): string {
  const f = flagsOf(m);
  if (f.deleted) return "Message deleted";
  if (m.kind === "button") return `Pressed ${f.press?.label ?? m.text}`;
  if (f.form) return `Sealed form: ${f.form.purpose}`;
  const text = m.text
    .replace(/```[\s\S]*?(```|$)/g, " code ")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/[`*_~>#|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text) return text.length > SNIPPET_CAP ? `${text.slice(0, SNIPPET_CAP - 1)}…` : text;
  const atts = attachmentsOf(m);
  const a = atts[0];
  if (!a) return "Message";
  if (isVoice(a)) return f.transcript?.text?.trim() || "Voice message";
  const kind = a.mime?.startsWith("image/") ? "Photo" : a.mime?.startsWith("video/") ? "Video" : a.mime?.startsWith("audio/") ? "Audio" : a.name;
  return atts.length > 1 ? `${kind} and ${atts.length - 1} more` : kind;
}

/** What a quote shows for the original: found, deleted or not loaded. */
function parts(original: ChatMessage | undefined, me: string) {
  if (!original) return { name: "", text: "Earlier message", missing: true };
  const deleted = !!flagsOf(original).deleted;
  return { name: who(original.sender, me), text: snippetOf(original), missing: deleted };
}

/** The compact subdued reply bubble above a message: a click shows the original. */
export function ReplyQuote({ original, me, onShow }: { original: ChatMessage | undefined; me: string; onShow: () => void }) {
  const p = parts(original, me);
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
  const p = parts(original, me);
  const name = original.sender === me ? "yourself" : p.name;
  return (
    <div className={styles.chip} data-axe-layer="" data-hud-layer="" data-testid="reply-chip" role="status">
      <div className={styles.chipBody}>
        <span className={styles.label}>
          Replying to <span className={styles.name}>{name}</span>
        </span>
        <span className={styles.text}>{p.text}</span>
      </div>
      <button data-command="message.send" data-control="reply-cancel" type="button" className={styles.cancel} aria-label="Cancel reply" onClick={onCancel}>
        ×
      </button>
    </div>
  );
}
