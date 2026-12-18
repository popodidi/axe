/**
 * Restrained two-letter typographic monogram tile (Option I1) replacing the
 * robot-face bot glyph in sidebar, ⌘K search, and local chat switcher rows.
 * Deterministic from the bot/chat name, handling hyphens/underscores/spaces,
 * short names, collisions (name always stays visible beside the tile), and
 * non-Latin / surrogate-pair Unicode safely.
 */
import styles from "./bot-monogram.module.css";

/** Derives 1–2 uppercase initials deterministically from a bot or chat name. */
export function botInitials(raw: string): string {
  const cleaned = raw.trim().replace(/^bot:/i, "").trim();
  if (!cleaned) return "?";
  const parts = cleaned
    .split(/[-_\s./:]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    const a = Array.from(parts[0])[0] ?? "";
    const b = Array.from(parts[1])[0] ?? "";
    return (a + b).toLocaleUpperCase();
  }
  const token = parts[0] ?? cleaned;
  // Split camelCase if a single token has internal uppercase boundaries (e.g. "axeOs" -> "AO").
  const camel = token.match(/[A-Z][a-z0-9]*|[a-z0-9]+|[^\x00-\x7F]+/g);
  if (camel && camel.length >= 2) {
    const a = Array.from(camel[0])[0] ?? "";
    const b = Array.from(camel[1])[0] ?? "";
    return (a + b).toLocaleUpperCase();
  }
  const chars = Array.from(token);
  return chars.slice(0, 2).join("").toLocaleUpperCase() || "?";
}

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
