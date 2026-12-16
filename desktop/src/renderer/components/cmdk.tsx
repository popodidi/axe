/**
 * The global ⌘K hot search: bots' primary chats, bots with no chat yet
 * (picking one opens it), threads and read-only bot-to-bot chats, filtered
 * as typed; ↑/↓ and Enter jump, Esc closes (the
 * HUD's layer stack). Focus returns to where it was. Each row shows the
 * bot's activity there: the working glyph while it runs, unread messages
 * and the time of the last activity (the chat's `updated_at`).
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { botsOf, isReadOnly, isThread, type BotSummary, type Chat } from "../../shared/api-types";
import { botState, WorkingGlyph, type BotState } from "./bot-status";
import { chatTitle } from "./chat-surface";
import styles from "./cmdk.module.css";

/** A chat (and thread) to show, or a bot (`bot`) whose chat to open first. */
export type CmdkItem = {
  id: string;
  label: string;
  hint: string;
  chat: number;
  thread: number | null;
  bot: string | null;
  /** The bot's activity here, unread messages, the last activity. */
  state: BotState;
  unread: number;
  at: string | null;
};

/** "now", "5m", "3h", "2d": how long ago, short. */
export function ago(at: string | null, now = Date.now()): string {
  const t = at ? Date.parse(at) : NaN;
  if (Number.isNaN(t)) return "";
  const m = Math.floor(Math.max(0, now - t) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** `fresh`: bots without a primary chat (`unchatted`). */
const activity = (c: Chat) => ({ state: botState(c.status), unread: c.unread, at: c.updated_at });

export function cmdkItems(chats: Chat[], me: string, fresh: BotSummary[] = []): CmdkItem[] {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const out: CmdkItem[] = [];
  for (const c of chats) {
    if (c.archived_at) continue;
    if (isThread(c)) {
      const parent = c.parent_chat_id ? byId.get(c.parent_chat_id) : undefined;
      if (!parent) continue;
      out.push({ id: `t${c.id}`, label: c.title || `Thread ${c.id}`, hint: `Thread · ${chatTitle(parent, me)}`, chat: parent.id, thread: c.id, bot: null, ...activity(c) });
    } else if (isReadOnly(c, me)) {
      if (botsOf(c).length < 2) continue;
      out.push({ id: `c${c.id}`, label: chatTitle(c, me), hint: "Read-only", chat: c.id, thread: null, bot: null, ...activity(c), unread: 0 });
    } else if (c.kind === "direct") {
      out.push({ id: `c${c.id}`, label: chatTitle(c, me), hint: "Bot", chat: c.id, thread: null, bot: null, ...activity(c) });
    }
  }
  for (const b of fresh)
    out.push({ id: `b${b.name}`, label: b.name, hint: "Start a chat", chat: 0, thread: null, bot: b.name, state: b.live_run !== null ? "working" : "idle", unread: 0, at: null });
  const rank = (i: CmdkItem) => (i.hint === "Read-only" ? 3 : i.thread ? 2 : i.bot ? 1 : 0);
  return out.sort((a, b) => rank(a) - rank(b));
}

export function Cmdk({ items, onPick }: { items: CmdkItem[]; onPick: (i: CmdkItem) => void }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? items.filter((i) => `${i.label} ${i.hint}`.toLowerCase().includes(s)) : items;
  }, [items, q]);
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  }, []);
  const pick = (i: CmdkItem | undefined) => i && onPick(i);
  return (
    <div className={styles.scrim} data-axe-layer="" data-hud-layer="" data-testid="cmdk">
      <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Go to chat">
        <input
          ref={input}
          className={styles.input}
          role="combobox"
          aria-expanded="true"
          aria-controls="cmdk-list"
          aria-activedescendant={shown[sel] ? `cmdk-${shown[sel].id}` : undefined}
          placeholder="Search bots, threads and chats…"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => Math.min(s + 1, shown.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(s - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(shown[sel]);
            }
          }}
        />
        <ul id="cmdk-list" role="listbox" className={styles.list} aria-label="Results">
          {shown.length === 0 && <li className={styles.empty}>No matches</li>}
          {shown.map((i, n) => (
            <li
              key={i.id}
              id={`cmdk-${i.id}`}
              role="option"
              aria-selected={n === sel}
              className={styles.item}
              onMouseEnter={() => setSel(n)}
              onClick={() => pick(i)}
            >
              <span className={styles.label}>{i.label}</span>
              <span className={styles.side}>
                {i.state === "working" && (
                  <span className={styles.working} aria-label="Working">
                    <WorkingGlyph />
                  </span>
                )}
                {i.unread > 0 && (
                  <span className={styles.unread} aria-label={`${i.unread} unread`}>
                    {i.unread}
                  </span>
                )}
                <span className={styles.hint}>{i.hint}</span>
                {ago(i.at) && (
                  <time className={styles.ago} dateTime={i.at ?? undefined}>
                    {ago(i.at)}
                  </time>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
