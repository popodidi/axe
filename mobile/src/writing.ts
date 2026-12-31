/**
 * What the person writes, per chat: the draft in the message box, and the
 * messages that are on their way or were not sent. Both are saved on the
 * phone. A message keeps one key from its first try, also over a restart, so
 * trying again never posts it twice.
 */
import type { Chat, ChatMessage, Result, ThreadStartResult } from "@axe-os/api-types";
import { flagsOf } from "@axe-os/api-types";
import { DraftBook, draftKey, sendKeyFor, type SendKey } from "@axe-os/client-core";

/** The message a reply is to, as its quote shows it: kept with the reply, so it does not need the chat's history. */
export type Quoted = { id: number; sender: string; text: string };

/** A message box: a chat's, by its id, or that of a chat not made yet, by a name of its own. */
export type Box = number | string;

export type Unsent = { key: string; text: string; state: "sending" | "failed"; error?: string; reply?: Quoted };

export type Store = { read(name: string): string | null; write(name: string, value: string): void };

const DRAFTS = "axe.drafts";
const UNSENT = "axe.unsent";
const none: Unsent[] = [];
export const newKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

type Saved = { unsent: Record<string, Unsent[]>; again: Record<string, SendKey>; replies: Record<string, Quoted>; threads: Record<string, true> };

/** What was on its way when the app ended may have arrived or not: Retry finds out. */
function readUnsent(text: string | null): Saved {
  try {
    const v = JSON.parse(text ?? "") as Partial<Saved>;
    const unsent = Object.entries(v.unsent ?? {}).map(([at, list]) => [at, list.map((u) => ({ ...u, state: "failed" as const }))]);
    return { unsent: Object.fromEntries(unsent), again: v.again ?? {}, replies: v.replies ?? {}, threads: v.threads ?? {} };
  } catch {
    return { unsent: {}, again: {}, replies: {}, threads: {} };
  }
}

export class Writing {
  private readonly book: DraftBook;
  private unsent: Record<string, Unsent[]>;
  /** A message taken back into the box, or a thread that did not start, sent again unchanged, keeps its key. */
  private again: Record<string, SendKey>;
  /** What the text in a box replies to. */
  private replies: Record<string, Quoted>;
  /** The boxes whose text starts a new thread, and those of them that start one now. */
  private threads: Record<string, true>;
  private starting = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(
    private readonly store: Store,
    /** The server and who is signed in there. */
    private readonly place: () => { server: string; principal: string },
    private readonly post: (chat: number, text: string, key: string, replyTo: number | undefined) => Promise<Result<ChatMessage>>,
    private readonly start: (chat: number, text: string, key: string, replyTo: number | undefined) => Promise<Result<ThreadStartResult>>,
  ) {
    this.book = new DraftBook(store.read(DRAFTS), (book) => store.write(DRAFTS, book), {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    ({ unsent: this.unsent, again: this.again, replies: this.replies, threads: this.threads } = readUnsent(store.read(UNSENT)));
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };

  private at(chat: Box) {
    const { server, principal } = this.place();
    return draftKey(server, principal, chat);
  }

  private tell() {
    for (const cb of this.listeners) cb();
  }

  private put(at: string, list: Unsent[]) {
    const { [at]: _, ...rest } = this.unsent;
    this.unsent = list.length ? { ...rest, [at]: list } : rest;
    this.save();
    this.tell();
  }

  private save() {
    this.store.write(UNSENT, JSON.stringify({ unsent: this.unsent, again: this.again, replies: this.replies, threads: this.threads }));
  }

  draft = (chat: Box) => this.book.get(this.at(chat));
  unsentIn = (chat: Box) => this.unsent[this.at(chat)] ?? none;

  setDraft(chat: Box, text: string) {
    this.book.set(this.at(chat), text);
    this.tell();
  }

  replyIn = (chat: Box): Quoted | undefined => this.replies[this.at(chat)];

  /** Makes the box's next message a reply; null: no longer. */
  setReply(chat: Box, to: Quoted | null) {
    this.quote(this.at(chat), to ?? undefined);
    this.save();
    this.tell();
  }

  private quote(at: string, to: Quoted | undefined) {
    const { [at]: _, ...rest } = this.replies;
    this.replies = to ? { ...rest, [at]: to } : rest;
  }

  threadIn = (chat: Box): boolean => !!this.threads[this.at(chat)];
  startingIn = (chat: Box): boolean => this.starting.has(this.at(chat));

  /** Whether the box's text starts a new thread. */
  setThread(chat: Box, on: boolean) {
    this.mark(this.at(chat), on);
    this.save();
    this.tell();
  }

  private mark(at: string, on: boolean) {
    const { [at]: _, ...rest } = this.threads;
    this.threads = on ? { ...rest, [at]: true } : rest;
  }

  /** What was written before a thread or a bot had a chat goes to the new chat's box. */
  move(from: Box, to: number) {
    this.book.set(this.at(to), this.book.get(this.at(from)));
    this.book.set(this.at(from), "");
    this.book.flush();
    this.tell();
  }

  /** Sends the box's text and empties the box. One at a time per chat, so they arrive in order. */
  send(chat: number) {
    const at = this.at(chat);
    const text = this.book.get(at);
    const list = this.unsent[at] ?? none;
    if (!text.trim() || list.some((u) => u.state === "sending")) return;
    const reply = this.replies[at];
    const { key } = sendKeyFor(this.again[at] ?? null, text, reply?.id, "", newKey);
    delete this.again[at];
    // The message is saved before the box is emptied: an app that ends here loses neither.
    this.quote(at, undefined);
    this.put(at, [...list, { key, text, state: "sending", reply }]);
    this.book.set(at, "");
    this.book.flush();
    this.tell();
    void this.attempt(at, chat, { key, text, reply });
  }

  /**
   * Starts a thread with the box's text. The text stays until the thread is
   * there. Its key is saved first: asking again, also after a restart, finds
   * the same thread. Null: nothing to send.
   */
  async startThread(chat: number): Promise<Result<Chat> | null> {
    const at = this.at(chat);
    const text = this.book.get(at);
    if (!text.trim() || this.starting.has(at)) return null;
    // The server takes no message's key for a thread, so the two never share one.
    const send = sendKeyFor(this.again[at] ?? null, text, this.replies[at]?.id, "thread", newKey);
    this.again[at] = send;
    this.starting.add(at);
    this.save();
    this.book.flush();
    this.tell();
    const r = await this.start(chat, text, send.key, send.reply).catch((e: unknown): Result<ThreadStartResult> => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    this.starting.delete(at);
    // Not there any more: the server was forgotten meanwhile.
    if (r.ok && this.again[at] === send) {
      delete this.again[at];
      this.quote(at, undefined);
      this.mark(at, false);
      this.save();
      // What was typed on after it stays.
      const now = this.book.get(at);
      this.book.set(at, now.startsWith(text) ? now.slice(text.length).trimStart() : now);
      this.book.flush();
    }
    this.tell();
    return r.ok ? { ok: true, value: r.value.thread } : r;
  }

  retry(chat: number, key: string) {
    const at = this.at(chat);
    const u = this.unsent[at]?.find((x) => x.key === key);
    if (!u || u.state === "sending") return;
    this.put(at, this.unsent[at].map((x) => (x.key === key ? { key, text: u.text, state: "sending", reply: u.reply } : x)));
    void this.attempt(at, chat, u);
  }

  /** Takes a message that was not sent back into the box, before what is there. */
  edit(chat: number, key: string) {
    const at = this.at(chat);
    const u = this.unsent[at]?.find((x) => x.key === key);
    if (!u || u.state === "sending" || this.starting.has(at)) return;
    const now = this.book.get(at);
    this.again[at] = { key, text: u.text, reply: u.reply?.id, atts: "" };
    if (u.reply) this.quote(at, u.reply);
    this.book.set(at, now.trim() ? `${u.text}\n${now}` : u.text);
    this.book.flush();
    this.put(at, this.unsent[at].filter((x) => x.key !== key));
  }

  private async attempt(at: string, chat: number, { key, text, reply }: Pick<Unsent, "key" | "text" | "reply">) {
    const r = await this.post(chat, text, key, reply?.id).catch((e: unknown): Result<ChatMessage> => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    const list = this.unsent[at];
    if (!list?.some((u) => u.key === key)) return;
    this.put(at, r.ok ? list.filter((u) => u.key !== key) : list.map((u) => (u.key === key ? { key, text, state: "failed", error: r.error, reply } : u)));
  }

  /** These messages are on the server: one of them whose answer was lost was sent after all. */
  arrived(chat: number, messages: ChatMessage[]) {
    const at = this.at(chat);
    const list = this.unsent[at];
    if (!list) return;
    const left = notIn(list, messages, this.place().principal);
    if (left.length < list.length) this.put(at, left);
  }

  /** Saves a draft still waiting to be: the app may end any time after it leaves the screen. */
  flush() {
    this.book.flush();
  }

  /** Forgets all that was written for a server. */
  forget(server: string) {
    const others = <T>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([at]) => !at.startsWith(`${server}\u0000`)));
    this.unsent = others(this.unsent);
    this.again = others(this.again);
    this.replies = others(this.replies);
    this.threads = others(this.threads);
    this.save();
    this.book.drop(server);
    this.tell();
  }
}

/** Those of `list` that are not among `messages`. */
export function notIn(list: Unsent[], messages: ChatMessage[], me: string): Unsent[] {
  if (!list.length) return list;
  const there = new Set(messages.filter((m) => m.sender === me).map((m) => flagsOf(m).idempotency_key));
  return list.some((u) => there.has(u.key)) ? list.filter((u) => !there.has(u.key)) : list;
}
