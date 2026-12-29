/**
 * Restrained two-letter typographic monogram tile (Option I1) replacing the
 * robot-face bot glyph in sidebar, ⌘K search, and local chat switcher rows.
 * Deterministic from the bot/chat name, handling hyphens/underscores/spaces,
 * short names, collisions (name always stays visible beside the tile), and
 * non-Latin / surrogate-pair Unicode safely.
 */
import { botInitials } from "@axe-os/client-core";
import styles from "./bot-monogram.module.css";

export function BotMonogram({
  name,
  size = "rail",
  working = false,
  selected = false,
}: {
  name: string;
  size?: "rail" | "cmdk";
  working?: boolean;
  selected?: boolean;
}) {
  const initials = botInitials(name);
  return (
    <span
      className={styles.tile}
      data-size={size}
      data-selected={selected || undefined}
      data-working={working || undefined}
      data-testid="bot-monogram"
      aria-hidden="true"
    >
      <span className={styles.letters} data-initials={initials} />
      {working && <span className={styles.pip} />}
    </span>
  );
}
