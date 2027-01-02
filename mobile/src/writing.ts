/**
 * What the person writes, per chat: the draft in the message box, with its files
 * (src/attachments.ts), and the messages that are on their way or were not sent. Both are saved on the
 * phone. A message keeps one key from its first try, also over a restart, so
 * trying again never posts it twice.
 */
import type { Attachment, Chat, ChatMessage, Result, ThreadStartResult } from "@axe-os/api-types";
import { flagsOf } from "@axe-os/api-types";
import { DraftBook, draftKey, heldBack, sendKeyFor, type SendKey } from "@axe-os/client-core";
import { discard, keepSent, type Attached, type Attachments } from "./attachments";

/** The message a reply is to, as its quote shows it: kept with the reply, so it does not need the chat's history. */
export type Quoted = { id: number; sender: string; text: string };

/** A message box: a chat's, by its id, or that of a chat not made yet, by a name of its own. */
export type Box = number | string;

export type Unsent = { key: string; text: string; state: "sending" | "failed"; error?: string; reply?: Quoted; files?: Attached[] };

export type Store = { read(name: string): string | null; write(name: string, value: string): void };

const DRAFTS = "axe.drafts";
const UNSENT = "axe.unsent";
const none: Unsent[] = [];
export const newKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

type Saved = { unsent: Record<string, Unsent[]>; again: Record<string, SendKey>; replies: Record<string, Quoted>; threads: Record<string, true> };

/** What the server knows the files by. */
const sentAs = (files: readonly Attached[]): Attachment[] => files.map((a) => ({ ...a.att!, name: a.name }));
const shas = (files: readonly Attached[]) => files.map((a) => a.att!.sha256).join(",");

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
  /** The boxes that are sent once their files are uploaded, and how. */
  private waiting = new Map<string, () => void>();
  private listeners = new Set<() => void>();

  constructor(
    private readonly store: Store,
    /** The server and who is signed in there. */
    private readonly place: () => { server: string; principal: string },
    private readonly post: (chat: number, text: string, attachments: Attachment[], key: string, replyTo: number | undefined) => Promise<Result<ChatMessage>>,
    private readonly start: (chat: number, text: string, attachments: Attachment[], key: string, replyTo: number | undefined) => Promise<Result<ThreadStartResult>>,
    private readonly attachments: Attachments,
  ) {
    this.book = new DraftBook(store.read(DRAFTS), (book) => store.write(DRAFTS, book), {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    ({ unsent: this.unsent, again: this.again, replies: this.replies, threads: this.threads } = readUnsent(store.read(UNSENT)));
    attachments.subscribe(() => {
      for (const [at, go] of this.waiting) {
        const files = attachments.in(at);
        if (files.some((f) => f.status === "uploading" || f.cut)) continue;
        this.stopWaiting(at);
        // Where one failed for good, its own line says so.
        if (!heldBack(files)) go();
      }
    });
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

  files = (chat: Box) => this.attachments.in(this.at(chat));
  addFiles(chat: Box, picked: Parameters<Attachments["add"]>[1]) {
    this.stopWaiting(this.at(chat));
    return this.attachments.add(this.at(chat), picked);
  }
  addText(chat: Box, text: string) {
    this.stopWaiting(this.at(chat));
    return this.attachments.addText(this.at(chat), text);
  }
  retryFile = (chat: Box, id: string) => this.attachments.retry(this.at(chat), id);
  removeFile(chat: Box, id: string) {
    this.stopWaiting(this.at(chat));
    this.attachments.remove(this.at(chat), id);
  }

  /** Puts a long pasted text into the box itself, after what is there. */
  async asText(chat: Box, id: string) {
    const at = this.at(chat);
    const text = await this.attachments.asText(at, id);
    if (text === null) return;
    const now = this.book.get(at);
    this.stopWaiting(at);
    this.book.set(at, now.trim() ? `${now}\n${text}` : text);
    this.tell();
  }

  waitingIn = (chat: Box): boolean => this.waiting.has(this.at(chat));

  /** Calls `go` once the box's files are uploaded, also when the person is elsewhere by then. A change of the box calls it off. */
  sendWhenReady(chat: Box, go: () => void) {
    this.waiting.set(this.at(chat), go);
    this.tell();
    this.resume();
  }

  /** The box is not sent by itself after all. */
  hold = (chat: Box) => this.stopWaiting(this.at(chat));

  private stopWaiting(at: string) {
    if (this.waiting.delete(at)) this.tell();
  }

  /** Whether there is anything in the box. */
  has = (chat: Box) => !!this.draft(chat).trim() || this.files(chat).length > 0;

  /** The box's files, or null while they hold its message back. */
  private readyFiles(at: string): Attached[] | null {
    const files = this.attachments.in(at);
    return heldBack(files) ? null : files;
  }

  setDraft(chat: Box, text: string) {
    this.waiting.delete(this.at(chat));
    this.book.set(this.at(chat), text);
    this.tell();
  }

  replyIn = (chat: Box): Quoted | undefined => this.replies[this.at(chat)];

  /** Makes the box's next message a reply; null: no longer. */
  setReply(chat: Box, to: Quoted | null) {
    this.waiting.delete(this.at(chat));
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
    this.waiting.delete(this.at(chat));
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
    this.waiting.delete(this.at(from));
    this.book.set(this.at(to), this.book.get(this.at(from)));
    this.book.set(this.at(from), "");
    this.book.flush();
    this.attachments.move(this.at(from), this.at(to));
    this.tell();
  }

  /** Sends the box's text and files, and empties the box. One at a time per chat, so they arrive in order. */
  send(chat: number) {
    const at = this.at(chat);
    const text = this.book.get(at);
    const list = this.unsent[at] ?? none;
    const files = this.readyFiles(at);
    if (!files || (!text.trim() && !files.length) || list.some((u) => u.state === "sending")) return;
    const reply = this.replies[at];
    const { key } = sendKeyFor(this.again[at] ?? null, text, reply?.id, shas(files), newKey);
    delete this.again[at];
    // The message is saved before the box is emptied: an app that ends here loses neither.
    this.quote(at, undefined);
    this.put(at, [...list, { key, text, state: "sending", reply, files }]);
    this.attachments.handOver(at, files);
    this.book.set(at, "");
    this.book.flush();
    this.tell();
    void keepSent(files);
    void this.attempt(at, chat, { key, text, reply, files });
  }

  /**
   * Starts a thread with the box's text and files. They stay until the thread is
   * there. Its key is saved first: asking again, also after a restart, finds
   * the same thread. Null: nothing to send.
   */
  async startThread(chat: number): Promise<Result<Chat> | null> {
    const at = this.at(chat);
    const text = this.book.get(at);
    const files = this.readyFiles(at);
    if (!files || (!text.trim() && !files.length) || this.starting.has(at)) return null;
    // The server takes no message's key for a thread, so the two never share one.
    const send = sendKeyFor(this.again[at] ?? null, text, this.replies[at]?.id, `thread ${shas(files)}`, newKey);
    this.again[at] = send;
    this.starting.add(at);
    this.save();
    this.book.flush();
    this.tell();
    const r = await this.start(chat, text, sentAs(files), send.key, send.reply).catch((e: unknown): Result<ThreadStartResult> => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    this.starting.delete(at);
    // Not there any more: the server was forgotten meanwhile.
    if (r.ok && this.again[at] === send) {
      delete this.again[at];
      this.quote(at, undefined);
      this.mark(at, false);
      this.save();
      this.attachments.handOver(at, files);
      await keepSent(files);
      discard(files);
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
    this.put(at, this.unsent[at].map((x) => (x.key === key ? { key, text: u.text, state: "sending", reply: u.reply, files: u.files } : x)));
    void this.attempt(at, chat, u);
  }

  /** Takes a message that was not sent back into the box, before what is there. */
  edit(chat: number, key: string) {
    const at = this.at(chat);
    this.stopWaiting(at);
    const u = this.unsent[at]?.find((x) => x.key === key);
    if (!u || u.state === "sending" || this.starting.has(at)) return;
    const now = this.book.get(at);
    this.again[at] = { key, text: u.text, reply: u.reply?.id, atts: shas(u.files ?? []) };
    if (u.reply) this.quote(at, u.reply);
    this.book.set(at, now.trim() && u.text ? `${u.text}\n${now}` : u.text || now);
    this.attachments.putBack(at, u.files ?? []);
    this.book.flush();
    this.put(at, this.unsent[at].filter((x) => x.key !== key));
  }

  private async attempt(at: string, chat: number, { key, text, reply, files }: Pick<Unsent, "key" | "text" | "reply" | "files">) {
    const r = await this.post(chat, text, sentAs(files ?? []), key, reply?.id).catch((e: unknown): Result<ChatMessage> => ({ ok: false, status: 0, error: e instanceof Error ? e.message : String(e) }));
    if (r.ok) await keepSent(files ?? []);
    const list = this.unsent[at];
    if (!list?.some((u) => u.key === key)) return;
    this.put(at, r.ok ? list.filter((u) => u.key !== key) : list.map((u) => (u.key === key ? { key, text, state: "failed", error: r.error, reply, files } : u)));
    if (r.ok) discard(files ?? []);
  }

  /** These messages are on the server: one of them whose answer was lost was sent after all. */
  arrived(chat: number, messages: ChatMessage[]) {
    const at = this.at(chat);
    const list = this.unsent[at];
    if (!list) return;
    const left = notIn(list, messages, this.place().principal);
    if (left.length === list.length) return;
    this.put(at, left);
    for (const u of list) if (!left.includes(u)) void keepSent(u.files ?? []).finally(() => discard(u.files ?? []));
  }

  /** Saves a draft still waiting to be: the app may end any time after it leaves the screen. */
  flush() {
    this.book.flush();
  }

  /** Deletes the copies of files no message needs any more. */
  sweep() {
    this.attachments.sweep(Object.values(this.unsent).flatMap((list) => list.flatMap((u) => u.files ?? [])));
  }

  /** The server is there: uploads that broke off go on. */
  resume() {
    this.attachments.resume(this.at(""));
  }

  /** Forgets all that was written for a server. */
  forget(server: string) {
    for (const at of this.waiting.keys()) if (at.startsWith(`${server}\u0000`)) this.waiting.delete(at);
    for (const [at, list] of Object.entries(this.unsent)) if (at.startsWith(`${server}\u0000`)) for (const u of list) discard(u.files ?? []);
    this.attachments.drop(`${server}\u0000`);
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
