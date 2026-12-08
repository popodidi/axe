// A bot's channels and the instance owner over the channel API (store doc
// harvis/docs/decisions/axe-channels-and-cloud-login.md §3.4.6, task 2994):
// what the bot pane's Telegram card, the bots list badge and Settings → Owner
// show (§3.4.8, task 2995). Writes are portal writes (`portal_write` in
// server.rs): the session cookie, from this server's own pages.

/** A channel as `GET /api/bots/<name>/channels` shows it (never its token). */
export type Channel = {
  id: number;
  bot: string;
  kind: string;
  external_id: string | null;
  username: string | null;
  /** `pairing`, `active`, `disabled` or `error`. */
  state: string;
  ops: boolean;
  options: { web_links: boolean; thinking_activity: boolean };
  chats: number[];
  owner_paired: boolean;
  has_token: boolean;
  last_ok_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  running?: boolean;
  /** On connect, re-pair or a new bot's token: the one-use owner link. */
  pair_url?: string;
  expires_at?: string;
};

/** The badge the bots list shows (`GET /api/bots` `telegram`). */
export type ChannelBadge = { state: string; username: string | null; ops: boolean } | null;

/** The instance owner on one channel kind (`GET /api/owner/identities`). */
export type Identity = {
  kind: string;
  external_user_id: string;
  display: string | null;
  verified_at: string;
};

/** The Telegram card's state: §3.4.8's not connected, pairing, connected, error, disabled. */
export type CardState = "none" | "pairing" | "active" | "error" | "disabled";

export function cardState(c: Channel | null | undefined): CardState {
  if (!c) return "none";
  return c.state === "pairing" || c.state === "error" || c.state === "disabled" ? c.state : "active";
}

/** The status chip's words and tone. */
export function stateLabel(state: string): { text: string; tone: "ok" | "warn" | "bad" | "pending" | "neutral" } {
  switch (state) {
    case "active":
      return { text: "Active", tone: "ok" };
    case "pairing":
      return { text: "Pairing", tone: "pending" };
    case "disabled":
      return { text: "Disabled", tone: "neutral" };
    case "error":
      return { text: "Error", tone: "bad" };
    default:
      return { text: state, tone: "neutral" };
  }
}

/** The one fix an `error` channel needs, from its message (§3.4.8). */
export function errorFix(message: string | null): "token" | "webhook" | "enable" {
  const m = (message || "").toLowerCase();
  if (m.includes("webhook")) return "webhook";
  if (/token|unauthorized|401|unreadable|missing|not found/.test(m)) return "token";
  return "enable";
}

/** The list badge's text: `@handle` and the state when it is not active. */
export function badgeText(b: ChannelBadge): string | null {
  if (!b) return null;
  const who = b.username ? `@${b.username}` : "Telegram";
  return b.state === "active" ? who : `${who} · ${stateLabel(b.state).text.toLowerCase()}`;
}

/** Time left on a pairing link, as people read it ("9 min", "expired"). */
export function timeLeft(expiresAt: string | undefined, now: number): string | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt) - now;
  if (Number.isNaN(ms)) return null;
  if (ms <= 0) return "expired";
  if (ms < 60000) return "under a minute";
  return `${Math.round(ms / 60000)} min`;
}

/** A Telegram bot token's shape (`channels::check_token`): `123456789:AA…`. */
export function tokenLooksValid(token: string): boolean {
  return /^\d+:[A-Za-z0-9_-]+$/.test(token.trim());
}

/** Bot names the server takes (`bot::check_name`): 1–40 of a-z, 0-9 and `-`, not starting with `-`. */
export function botNameProblem(name: string): string | null {
  if (!name) return "Give the bot a name.";
  if (name.length > 40) return "At most 40 characters.";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return "Lowercase letters, digits and -, not starting with -.";
  return null;
}
