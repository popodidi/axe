/**
 * What every client says about a chat message and lets a person do with it:
 * names, a reply's quote, the actions and their words, and a bot's buttons.
 * Each client draws them its own way.
 */
import { attachmentsOf, flagsOf, isVoice, type ChatMessage } from "@axe-os/api-types";
import { isImageAttachment } from "./attachments";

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
  const kind = isImageAttachment(a) ? "Photo" : a.mime?.startsWith("video/") ? "Video" : a.mime?.startsWith("audio/") ? "Audio" : a.name;
  return atts.length > 1 ? `${kind} and ${atts.length - 1} more` : kind;
}

/** What a quote shows for the original: found, deleted or not loaded. */
export function quoteOf(original: ChatMessage | undefined, me: string) {
  if (!original) return { name: "", text: "Earlier message", missing: true };
  const deleted = !!flagsOf(original).deleted;
  return { name: who(original.sender, me), text: snippetOf(original), missing: deleted };
}

/** Whom the message box says a reply is to: "Replying to <this>". */
export const replyingTo = (sender: string, me: string) => (sender === me ? "yourself" : who(sender, me));

export const pluralReplies = (n: number) => `${n} ${n === 1 ? "reply" : "replies"}`;

/** Whether message `m` has a thread with messages in it. */
export const hasReplies = (m: Pick<ChatMessage, "thread">) => (m.thread?.reply_count ?? 0) > 0;

export const QUICK_REACTIONS = ["👍", "👀", "✅", "❤️"];

/** The words for what a person can do with a message or a thread, in every menu. */
export const ACTION_WORDS = {
  reply: "Reply",
  thread: "Reply in thread",
  text: "Copy text",
  archive: "Archive",
  edit: "Edit",
  delete: "Delete…",
} as const;

export const DELETE_QUESTION = {
  title: "Delete this message?",
  detail: "It is replaced by “Message deleted” for everyone in the chat.",
  confirm: "Delete",
} as const;

export type MessageAction = Exclude<keyof typeof ACTION_WORDS, "archive">;

/** Where a message shows: `root`, a thread's first message at the top of that thread. */
export type MessagePlace = { me: string; readOnly: boolean; inThread: boolean; root: boolean };

/** What a person may do with a message there, in the menus' order. */
export function messageActions(m: ChatMessage, { me, readOnly, inThread, root }: MessagePlace): MessageAction[] {
  const f = flagsOf(m);
  if (f.deleted) return [];
  const writes = !readOnly && m.kind !== "button";
  const own = m.sender === me && !readOnly;
  const may: Record<MessageAction, boolean> = {
    // A thread's root belongs to the chat above.
    reply: writes && !root,
    thread: writes && !inThread,
    text: !!m.text,
    edit: own && m.kind === "text" && !f.form,
    delete: own,
  };
  return (Object.keys(may) as MessageAction[]).filter((a) => may[a]);
}

/** A press a message's buttons got: the button's data, and the `button` message that says so. */
export type Decision = { data: string; id: number };

/** The last press of each message's buttons, by the message's id. */
export function pressesIn(messages: readonly ChatMessage[]): Map<number, Decision> {
  const out = new Map<number, Decision>();
  for (const x of messages) {
    const p = x.kind === "button" ? flagsOf(x).press : undefined;
    if (p) out.set(p.message, { data: p.data, id: x.id });
  }
  return out;
}

/** The recorded press that still decides `m`: none once a bot gave the message other buttons. */
export const decisionOn = (m: ChatMessage, last: Decision | undefined): Decision | undefined =>
  last && flagsOf(m).buttons?.some(([, data]) => data === last.data) ? last : undefined;

/**
 * The idempotency key of a message's press. It stays the same, whichever
 * button is tried next, until the message shows a new press or gets other
 * buttons: when an answer was lost, the server returns the press it has
 * instead of recording a second one.
 */
export class PressKeys {
  private kept = new Map<number, { key: string; of: string }>();

  constructor(private readonly newKey: () => string) {}

  keyFor(m: ChatMessage, last: Decision | undefined): string {
    const of = JSON.stringify([flagsOf(m).buttons, last?.id ?? 0]);
    const kept = this.kept.get(m.id);
    if (kept?.of === of) return kept.key;
    const key = this.newKey();
    this.kept.set(m.id, { key, of });
    return key;
  }
}

/** The button a press was recorded for: another one than was asked for, when an earlier try had arrived. */
export const pressedIn = (answer: ChatMessage, asked: string) => flagsOf(answer).press?.data ?? asked;
