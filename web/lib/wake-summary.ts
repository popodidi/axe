import type { BotContext, Wake } from "./bots";
// One line per bot wake and a name per context for the bot page's Wakes and
// Runs tabs. The wake view is redacted (crates/axe-server/src/server.rs
// `redact`): message text, files and owner notes sent from Telegram stay out
// of the portal (docs/design/bots.md, read privacy), so those rows are
// summarised from their metadata. Every kind gets a summary: no empty rows.

/** "All" in the context filter. */
export const ALL_CONTEXTS = "";

/**
 * Context `key` named for people: the server's label when the bot's context
 * list has it, else the same rule from the key alone
 * (crates/axe-core/src/bot_context.rs `label`).
 */
export function contextName(key: string | undefined, contexts: BotContext[] = []): string {
  if (!key) return "Unknown context";
  const known = contexts.find((c) => c.context_key === key)?.label;
  if (known) return known;
  if (key === "background") return "Background";
  const tg = key.match(/^telegram:(-?\d+)$/);
  if (tg) return Number(tg[1]) > 0 ? "Owner Telegram chat" : `Telegram group ${tg[1]}`;
  const chat = key.match(/^axe_chat:(\d+)$/);
  if (chat) return `Chat ${chat[1]}`;
  return key;
}

/**
 * The context filter's options: All, then each context of the bot (its
 * list's order, home first), then any key only the rows name.
 */
export function contextOptions(
  contexts: BotContext[],
  rows: { context?: string }[] = [],
): { value: string; label: string }[] {
  const keys = contexts.map((c) => c.context_key);
  for (const r of rows) if (r.context && !keys.includes(r.context)) keys.push(r.context);
  return [
    { value: ALL_CONTEXTS, label: "All contexts" },
    ...keys.map((k) => ({ value: k, label: contextName(k, contexts) })),
  ];
}

const MESSAGE_KINDS: Record<string, string> = {
  text: "Text message",
  photo: "Photo",
  voice: "Voice message",
  audio: "Audio",
  video: "Video",
  document: "File",
  reaction: "Reaction",
  edit: "Edit",
  system: "Chat notice",
};

/** Who sent it, for people: `the owner`, `hlab-admin`, `axe`. */
function sender(who: string | undefined): string {
  if (!who || who === "owner") return "the owner";
  return who.replace(/^bot:/, "");
}

/** The kind label a wake row shows (`Message`, `Button`, `Wake`, ...). */
export function wakeKind(w: Wake): string {
  if (w.kind === "message") return w.message?.chat !== undefined ? "Chat" : "Message";
  return w.kind ? w.kind[0].toUpperCase() + w.kind.slice(1) : "Wake";
}

/**
 * The one-line summary of a wake: its note, or what its message was
 * (kind, sender, chat, reply) when the text is private. Never empty.
 */
export function wakeSummary(w: Wake): string {
  const m = w.message;
  if (w.kind === "button" || m?.kind === "button") {
    const data = m?.text?.trim();
    const on = m?.reply_to ? ` on message #${m.reply_to}` : "";
    return data ? `Pressed button ${data}${on}` : `Pressed a button${on}`;
  }
  if (m) {
    const what = MESSAGE_KINDS[m.kind] ?? `${m.kind || "Message"} message`;
    const parts = [
      `${what} from ${sender(m.sender ?? w.actor)}`,
      m.chat !== undefined ? `chat ${m.chat}` : "",
      m.reply_to ? `reply to #${m.reply_to}` : "",
      `message #${m.id}`,
    ];
    return parts.filter(Boolean).join(" · ");
  }
  const body = w.body.trim();
  if (body) return body;
  if (w.actor === "owner") {
    return w.client === "axe_control_plane"
      ? "Wake from the portal"
      : "Note from the owner (its text stays in Telegram)";
  }
  return `Wake from ${sender(w.actor)}, no note`;
}
