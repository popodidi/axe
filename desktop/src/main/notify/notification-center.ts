/**
 * The owner's notifications on this Mac (store doc
 * harvis/docs/decisions/axe-desktop-notifications-design.md §3): Main
 * hears them on the chat WebSocket (`notification`, `notification_read`
 * and the hello's cursor), keeps the unread ones for the Dock badge and
 * the menu bar's jump rows, and shows macOS banners.
 *
 * - Banners coalesce for `COALESCE_MS`: a burst in one chat is one banner.
 * - None while muted (`mutedUntil`), nor for a chat the focused, visible
 *   window shows (`quietWhenViewing`; the collapsed pill shows none).
 * - A click shows the window, opens the chat, server page or source
 *   preview (`open-target.ts`), and marks it read on the
 *   server: every surface hears it (`notification_read`), which closes its
 *   banners here too.
 *
 * Which notifications exist is the server's (the owner's subscriptions);
 * this only presents them. The Electron glue is injected (`NotifyDeps`).
 */
import type { AxeNotification, NotifCursor } from "../../shared/api-types";
import { type BridgeEvent, inboxGroupOfNotification, parseRef } from "@axe-os/client-core";
import type { ChatTarget, OpenTarget, Result } from "../../shared/ipc";
import type { NotificationPrefs } from "../../shared/profiles";
import { plainText } from "./plain-text";

export const COALESCE_MS = 2500;
/** How many jump rows the menu bar lists. */
export const TOP_ROWS = 5;

export type Banner = { close(): void };
export type BannerSpec = { title: string; body: string; silent: boolean };
/** One menu bar row: a chat's unread (grouped) or one other notification. */
export type JumpRow = { id: number; label: string };
/** For the menu bar: `badge`, whether counts show (Dock & menu bar unread count). */
export type NotifyView = { unread: number; rows: JumpRow[]; mutedUntil: number | null; badge: boolean };

export type NotifyDeps = {
  prefs(): NotificationPrefs;
  now(): number;
  /** Shows a banner (null: notifications are not supported here). */
  show(b: BannerSpec, onClick: () => void): Banner | null;
  /** The chats the window shows while focused and visible (none collapsed). */
  viewing(): number[];
  unread(): Promise<Result<AxeNotification[]>>;
  read(id: number): Promise<unknown>;
  /** Marks an Inbox group read up to `upto` when the server supports `inbox`. */
  readGroup?(group: string, upto: number): Promise<unknown>;
  /** Shows the window and opens the target there; null: just the window. */
  open(t: OpenTarget | null): void;
  /** The unread count or rows changed. */
  changed(): void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
};

const CHAT = "chat.";
const isChat = (n: AxeNotification) => n.kind.startsWith(CHAT);
const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
const chatOf = (n: AxeNotification) => (isChat(n) ? num(n.data?.chat_id) : null);

/** Where a chat notification opens: its thread over the parent chat. */
export function chatTarget(n: AxeNotification): ChatTarget | null {
  const chat = chatOf(n);
  if (chat === null) return null;
  const parent = num(n.data?.parent_chat_id);
  return parent === null ? { chatId: chat, threadId: null } : { chatId: parent, threadId: chat };
}

/** What a click on `n` opens: its chat, a server notice, or its source by ref; null when it names nothing the app knows. */
export function openTarget(n: AxeNotification): OpenTarget | null {
  if (n.kind === "server.node") return { kind: "ref", ref: "page:nodes" };
  if (n.kind === "server.runtime" || n.kind === "server.runtime_result" || n.kind === "server.nearly_out") return { kind: "ref", ref: "page:runtimes" };
  const chat = chatTarget(n);
  if (chat) return { kind: "chat", ...chat };
  if (parseRef(n.source_ref ?? "")) return { kind: "ref", ref: n.source_ref };
  if (n.kind.startsWith("server.") || n.source_ref === "server") {
    return {
      kind: "notice",
      notice: {
        id: n.id,
        kind: n.kind,
        source_ref: n.source_ref,
        title: n.title,
        body: n.body,
        severity: n.severity,
        data: n.data,
        created_at: n.created_at,
      },
    };
  }
  return null;
}

/**
 * One banner for a group: one notification as written, a chat burst as a
 * count. Bodies show as plain text (`plainText`): rows stored before the
 * server sent plain bodies may hold HTML or Markdown.
 */
export function bannerOf(group: AxeNotification[], prefs: Pick<NotificationPrefs, "preview" | "sound">): BannerSpec {
  const last = group[group.length - 1];
  const silent = prefs.sound === "silent";
  if (!isChat(last)) return { title: last.title, body: plainText(last.body), silent };
  const preview = prefs.preview ? plainText(last.body) : "";
  if (group.length === 1) return { title: last.title, body: preview || (last.kind === "chat.mention" ? "Mentioned you" : "New message"), silent };
  const count = `${group.length} new messages`;
  return { title: last.title, body: preview ? `${count} · ${preview}` : count, silent };
}

type Shown = { ids: Set<number>; banner: Banner };

export class NotificationCenter {
  /** Unread, by id; the count comes from the server's cursor. */
  private readonly unread = new Map<number, AxeNotification>();
  private count = 0;
  private pending: AxeNotification[] = [];
  private timer: unknown = null;
  private shown: Shown[] = [];
  private sync = 0;
  /** Bumped when the connection's profile changes: older banners name another server's items. */
  private session = 0;

  constructor(private readonly d: NotifyDeps) {}

  /** Every event the bridge emits; only the notification ones matter. */
  onEvent(e: BridgeEvent) {
    switch (e.type) {
      case "notifications_sync":
        return void this.resync(e.cursor);
      case "notification":
        return this.add(e.notification);
      case "notification_read":
        return this.gone(e.ids);
    }
  }

  /** The active profile changed (or disconnected): nothing carries over. */
  reset() {
    this.unread.clear();
    this.count = 0;
    this.pending = [];
    this.stopTimer();
    for (const s of this.shown) s.banner.close();
    this.shown = [];
    this.sync++;
    this.session++;
    this.d.changed();
  }

  view(): NotifyView {
    const rows: JumpRow[] = [];
    const chats = new Map<number, JumpRow & { n: number }>();
    for (const n of [...this.unread.values()].sort((a, b) => b.id - a.id)) {
      const chat = chatOf(n);
      if (chat === null) {
        rows.push({ id: n.id, label: n.title });
        continue;
      }
      const row = chats.get(chat);
      if (row) row.n++;
      else {
        const r = { id: n.id, label: `Unread · ${n.title}`, n: 1 };
        chats.set(chat, r);
        rows.push(r);
      }
    }
    const top = rows.slice(0, TOP_ROWS).map((r) => {
      const n = (r as { n?: number }).n;
      return { id: r.id, label: n && n > 1 ? `${r.label} (${n})` : r.label };
    });
    const p = this.d.prefs();
    const muted = p.mutedUntil;
    return { unread: this.count, rows: top, mutedUntil: muted && muted > this.d.now() ? muted : null, badge: p.badge };
  }

  /** A jump row (or banner) picked: open it and mark it read. */
  open(id: number) {
    const n = this.unread.get(id);
    if (n) this.click([n]);
  }

  private async resync(cursor: NotifCursor) {
    const at = ++this.sync;
    this.count = cursor.unread;
    this.d.changed();
    const r = await this.d.unread();
    if (at !== this.sync || !r.ok) return;
    const live = new Set(r.value.map((n) => n.id));
    // Read elsewhere while this Mac was away: drop them, close their banners.
    const stale = [...this.unread.keys()].filter((id) => !live.has(id) && id <= cursor.last);
    for (const n of r.value) if (!n.read_at) this.unread.set(n.id, n);
    if (stale.length) this.drop(stale);
    this.d.changed();
  }

  private add(n: AxeNotification) {
    if (n.read_at || this.unread.has(n.id)) return;
    this.unread.set(n.id, n);
    this.count++;
    this.d.changed();
    const p = this.d.prefs();
    if (p.mutedUntil && p.mutedUntil > this.d.now()) return;
    const chat = chatOf(n);
    if (chat !== null && p.quietWhenViewing && this.d.viewing().includes(chat)) return;
    this.pending.push(n);
    if (this.timer === null) this.timer = (this.d.setTimeout ?? setTimeout)(() => this.flush(), COALESCE_MS);
  }

  private gone(ids: number[]) {
    // Each was unread on the server, listed here or not (past the unread page).
    this.count = Math.max(0, this.count - ids.length);
    this.drop(ids);
    this.d.changed();
  }

  private drop(ids: number[]) {
    const read = new Set(ids);
    for (const id of ids) this.unread.delete(id);
    this.pending = this.pending.filter((n) => !read.has(n.id));
    if (!this.pending.length) this.stopTimer();
    this.shown = this.shown.filter((s) => {
      for (const id of read) s.ids.delete(id);
      if (s.ids.size) return true;
      s.banner.close();
      return false;
    });
  }

  private stopTimer() {
    if (this.timer !== null) (this.d.clearTimeout ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  /** The burst so far: one banner per chat, one per anything else. */
  flush() {
    this.timer = null;
    const batch = this.pending;
    this.pending = [];
    const groups = new Map<string, AxeNotification[]>();
    for (const n of batch) {
      const chat = chatOf(n);
      const k = chat === null ? `n${n.id}` : `c${chat}`;
      groups.set(k, [...(groups.get(k) ?? []), n]);
    }
    const p = this.d.prefs();
    const session = this.session;
    for (const g of groups.values()) {
      const banner = this.d.show(bannerOf(g, p), () => (session === this.session ? this.click(g) : this.d.open(null)));
      if (banner) this.shown.push({ ids: new Set(g.map((n) => n.id)), banner });
    }
  }

  private click(group: AxeNotification[]) {
    const last = group[group.length - 1];
    this.d.open(openTarget(last));
    if (this.d.readGroup) {
      const inboxGroup = inboxGroupOfNotification(last);
      const upto = Math.max(...group.map((n) => n.id));
      if (inboxGroup && upto > 0) {
        void this.d.readGroup(inboxGroup, upto);
        return;
      }
    }
    for (const n of group) void this.d.read(n.id);
  }
}
