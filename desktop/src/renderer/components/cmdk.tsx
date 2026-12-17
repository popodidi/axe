/**
 * The global ⌘K hot search: one list ranked by a sort key, writable first
 * (bots' primary chats, threads, bots with no chat yet: picking one opens
 * it), read-only bot-to-bot chats after; last activity (newest first)
 * orders within a rank. No sections: the rank is only a key, so other kinds
 * of item can join the list later. The list is the server's
 * (`GET /api/chats?q=&cursor=&limit=`): the first page on open, the next
 * as the list nears its end, and a new search ~200 ms after typing stops
 * (a reply to an older query is dropped). ↑/↓ and Enter jump, Esc closes
 * (the HUD's layer stack), and so does a press outside the panel. Closing gives focus back to where it was; a
 * pick then moves it to the picked chat's composer (hud.tsx). Each row is one
 * line (label and hint end in an ellipsis) and shows the bot's activity
 * there: the working glyph while it runs, unread messages and the time of
 * the last activity (the chat's `updated_at`). The search row keeps one
 * height whether empty or typed in, and the panel is as tall as what it
 * lists (up to its cap), easing to a new height when the list changes.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { botsOf, isReadOnly, isThread, type BotSummary, type Chat, type ChatPage, type ChatQuery } from "../../shared/api-types";
import type { AxeApi, Result } from "../../shared/ipc";
import { useAxe } from "../api";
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
  /** The sort key: 0 writable (yours), 1 read-only (bot-to-bot). */
  rank: number;
  /** The bot's activity here, unread messages, the last activity. */
  state: BotState;
  unread: number;
  at: string | null;
};

/** Chats per page. */
export const CMDK_PAGE = 50;
/** The pause after typing before the server is asked. */
export const CMDK_DEBOUNCE_MS = 200;
/** Within this many px of the list's end, the next page loads. */
const NEAR_END_PX = 120;
/** ↓ within this many rows of the end loads the next page too. */
const NEAR_END_ROWS = 5;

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

const activity = (c: Chat) => ({ state: botState(c.status), unread: c.unread, at: c.updated_at });

/** Writable items first, read-only ones after, each rank in the order
 * given: `chats` in the server's order (it ranks the same way, then last
 * activity), then `fresh`, bots without a primary chat (`unchatted`), last
 * among the writable. A thread's members are its parent chat's, so its hint
 * names the parent's bot. */
export function cmdkItems(chats: Chat[], me: string, fresh: BotSummary[] = []): CmdkItem[] {
  const out: CmdkItem[] = [];
  for (const c of chats) {
    if (c.archived_at) continue;
    if (isThread(c)) {
      // Opened and never written in (task 3826): not a thread yet.
      if (!c.parent_chat_id || c.last_message == null) continue;
      out.push({ id: `t${c.id}`, label: c.title || `Thread ${c.id}`, hint: `Thread · ${chatTitle(c, me)}`, chat: c.parent_chat_id, thread: c.id, bot: null, rank: isReadOnly(c, me) ? 1 : 0, ...activity(c) });
    } else if (isReadOnly(c, me)) {
      if (botsOf(c).length < 2) continue;
      out.push({ id: `c${c.id}`, label: chatTitle(c, me), hint: "Read-only", chat: c.id, thread: null, bot: null, rank: 1, ...activity(c), unread: 0 });
    } else if (c.kind === "direct") {
      out.push({ id: `c${c.id}`, label: chatTitle(c, me), hint: "Bot", chat: c.id, thread: null, bot: null, rank: 0, ...activity(c) });
    }
  }
  for (const b of fresh)
    out.push({ id: `b${b.name}`, label: b.name, hint: "Start a chat", chat: 0, thread: null, bot: b.name, rank: 0, state: b.live_run !== null ? "working" : "idle", unread: 0, at: null });
  // Stable: each rank keeps the order above.
  return out.sort((a, b) => a.rank - b.rank);
}

type Pages = {
  /** The query these chats answer (trimmed). */
  q: string;
  chats: Chat[];
  next: string | null;
  /** The first page for `q` has arrived. */
  loaded: boolean;
  error: string | null;
};

/** One page; a rejected call reads as a failed result. */
const ask = (api: AxeApi, q: ChatQuery): Promise<Result<ChatPage>> =>
  api.pageChats(q).catch((e: unknown) => ({ ok: false as const, status: 0, error: e instanceof Error ? e.message : String(e) }));

/** The server's chats for `query`, page by page: the first page at once
 * for an empty query, else after `CMDK_DEBOUNCE_MS` of no typing; `more()`
 * loads the next. A reply for anything but the latest query is dropped, and
 * the shown list stays until the new one arrives. A page that fails ends
 * the list with its error (no retry loop); reopening ⌘K starts over. */
export function useChatPages(query: string) {
  const api = useAxe();
  const q = query.trim();
  const [s, setS] = useState<Pages>({ q, chats: [], next: null, loaded: false, error: null });
  /** The latest query's ticket; a reply holding an older one is stale. */
  const ticket = useRef(0);
  const busy = useRef(false);
  useEffect(() => {
    const mine = ++ticket.current;
    const run = () => {
      busy.current = true;
      void ask(api, { q: q || undefined, limit: CMDK_PAGE }).then((r) => {
        if (mine !== ticket.current) return;
        busy.current = false;
        setS(r.ok ? { q, chats: r.value.chats, next: r.value.next, loaded: true, error: null } : { q, chats: [], next: null, loaded: true, error: r.error });
      });
    };
    if (!q) {
      run();
      return;
    }
    const t = setTimeout(run, CMDK_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [api, q]);
  const more = useCallback(() => {
    // Not while a page is on its way, nor while a new query waits for its
    // first page: the shown list answers an older query.
    if (busy.current || !s.next || !s.loaded || s.q !== q) return;
    const mine = ticket.current;
    busy.current = true;
    void ask(api, { q: s.q || undefined, cursor: s.next, limit: CMDK_PAGE }).then((r) => {
      if (mine !== ticket.current) return;
      busy.current = false;
      setS((p) => {
        if (!r.ok) return { ...p, next: null, error: r.error };
        const seen = new Set(p.chats.map((c) => c.id));
        return { ...p, chats: [...p.chats, ...r.value.chats.filter((c) => !seen.has(c.id))], next: r.value.next, error: null };
      });
    });
  }, [api, s, q]);
  return { ...s, more };
}

/** The panel follows its content's height: set it in px (so it can ease),
 * from the content's natural height, on every change. The first height is
 * set at once. */
function useFitHeight() {
  const panel = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const p = panel.current;
    const c = content.current;
    if (!p || !c) return;
    // The panel's own border on top (its height is border-box).
    const fit = () => p.style.setProperty("--cmdk-height", `${c.offsetHeight + p.offsetHeight - p.clientHeight}px`);
    fit();
    // Ease only after the first height is on screen.
    const frame = requestAnimationFrame(() => p.setAttribute("data-fit", ""));
    if (typeof ResizeObserver !== "function") return () => cancelAnimationFrame(frame);
    const ro = new ResizeObserver(fit);
    ro.observe(c);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, []);
  return { panel, content };
}

export function Cmdk({ me, fresh = [], onPick, onClose }: { me: string; fresh?: BotSummary[]; onPick: (i: CmdkItem) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const { panel, content } = useFitHeight();
  const pages = useChatPages(q);
  const done = pages.loaded && pages.next === null && pages.error === null;
  const shown = useMemo(() => {
    // Bots with no chat come after the last page, matched as the server
    // matches a bot member.
    const term = pages.q.toLowerCase();
    const bots = done ? fresh.filter((b) => b.name.toLowerCase().includes(term)) : [];
    return cmdkItems(pages.chats, me, bots);
  }, [pages.chats, pages.q, me, fresh, done]);
  const { more } = pages;
  /** Loads the next page when the list's end is in (or near) view: on
   * scroll, and after a page that does not fill the list. */
  const nearEnd = useCallback(() => {
    const el = list.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END_PX) more();
  }, [more]);
  useEffect(nearEnd, [nearEnd, shown.length]);
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  }, []);
  const active = shown[sel];
  useEffect(() => {
    if (active) document.getElementById(`cmdk-${active.id}`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const pick = (i: CmdkItem | undefined) => i && onPick(i);
  return (
    <div
      className={styles.scrim}
      data-axe-layer=""
      data-hud-layer=""
      data-scrim=""
      data-testid="cmdk"
      onMouseDown={(e) => {
        // A press on the scrim, not one that started in the panel: focus
        // stays put until the close gives it back.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
    >
      <div ref={panel} className={styles.modal} role="dialog" aria-modal="true" aria-label="Go to chat" data-testid="cmdk-panel">
        <div ref={content} className={styles.content}>
          <input
            ref={input}
            className={styles.input}
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-list"
            aria-activedescendant={active ? `cmdk-${active.id}` : undefined}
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
                if (sel + 1 >= shown.length - NEAR_END_ROWS) more();
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSel((s) => Math.max(s - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                pick(active);
              }
            }}
          />
          <ul id="cmdk-list" ref={list} role="listbox" className={styles.list} aria-label="Results" aria-busy={!pages.loaded} onScroll={nearEnd}>
            {pages.loaded && pages.error === null && shown.length === 0 && <li className={styles.empty}>No matches</li>}
            {shown.map((i, n) => (
              <li
                key={i.id}
                id={`cmdk-${i.id}`}
                role="option"
                aria-selected={n === sel}
                className={styles.item}
                title={`${i.label} · ${i.hint}`}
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
                  <span className={styles.hint} data-hint="">
                    {i.hint}
                  </span>
                  {ago(i.at) && (
                    <time className={styles.ago} dateTime={i.at ?? undefined}>
                      {ago(i.at)}
                    </time>
                  )}
                </span>
              </li>
            ))}
            {pages.error !== null && <li className={styles.empty}>Could not load chats: {pages.error}</li>}
          </ul>
        </div>
      </div>
    </div>
  );
}
