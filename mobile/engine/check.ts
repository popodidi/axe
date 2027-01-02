/**
 * The shared packages in the phone's JavaScript engine: engine/run.mjs bundles
 * this file as the app is bundled, compiles it and runs it in bare Hermes. A
 * connect, a chat list, a live message, a drop and the catch-up, on fakes.
 */
import { flagsOf, refsOf, type Chat, type ChatMessage } from "@axe-os/api-types";
import { buildTranscript, chatRailItems, chatSubtitle, cmdkAsks, cmdkResults, displayThreadTitle, DraftBook, draftKey, parseAppLink, refWords, ServerLink, type LinkSocket } from "@axe-os/client-core";
import { AxeDataHub, type HubEvent } from "@axe-os/data-hub";
import { colors, MARK } from "@axe-os/tokens";
import { sealCrypto } from "../src/seal-crypto";
import { lexer } from "marked";

declare const print: (s: string) => void;
declare const HermesInternal: { getRuntimeProperties(): Record<string, unknown> } | undefined;

// React Native has it; the bare engine does not.
class Signal {
  aborted = false;
  addEventListener() {}
  removeEventListener() {}
}
globalThis.AbortController ??= class {
  signal = new Signal();
  abort() {
    this.signal.aborted = true;
  }
} as unknown as typeof AbortController;

function same(got: unknown, want: unknown, what: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}
const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

const at = (min: number) => new Date(Date.UTC(2026, 11, 28, 9, 41 - min)).toISOString();
const member = (principal: string) => ({ principal, role: "member", joined_at: at(0) });
const chat = (id: number, bot: string, min: number, more = {}) =>
  ({ id, kind: "direct", title: null, archived_at: null, updated_at: at(min), members: [member("owner"), member(`bot:${bot}`)], unread: 0, status: "idle", last_message: null, ...more }) as unknown as Chat;
const message = (id: number, text: string) =>
  ({ id, chat_id: 1, sender: "bot:ledger", kind: "text", text, refs: [{ kind: "task", id: 418 }], attachments: [], reply_to: null, flags: { reactions: { owner: "ok" } }, at: at(0) }) as unknown as ChatMessage;

async function main() {
  const messages = [message(10, "One")];
  const chats = [chat(1, "ledger", 30, { unread: 1 }), chat(2, "scout", 5)];
  const timers = new Map<number, () => void>();
  let n = 0;
  const clock = {
    now: () => Date.UTC(2026, 11, 28, 9, 41),
    setTimeout: (fn: () => void) => (timers.set(++n, fn), n),
    clearTimeout: (h: unknown) => void timers.delete(h as number),
  };
  const sockets: { url: string; tell: (ev: string, ...a: unknown[]) => void }[] = [];
  const link = new ServerLink(
    { serverUrl: "https://axe.example.com", bearerToken: "key" },
    {
      client: "engine_check",
      timers: clock,
      fetch: async (url) => {
        const path = url.slice("https://axe.example.com".length).split("?")[0];
        const body: Record<string, unknown> = {
          "/healthz": "ok",
          "/api/version": { version: "0.18.0", protocol: 6, min_protocol: 0, capabilities: ["chat_ws_user"] },
          "/api/chats": { chats },
          "/api/chats/1/messages": { messages },
        };
        const known = path in body;
        return { ok: known, status: known ? 200 : 404, text: async () => JSON.stringify(body[path] ?? null) };
      },
      openWs: (url) => {
        const on: Record<string, ((...a: unknown[]) => void)[]> = {};
        sockets.push({ url, tell: (ev, ...a) => on[ev]?.forEach((cb) => cb(...a)) });
        return { on: (ev: string, cb: (...a: unknown[]) => void) => void (on[ev] ??= []).push(cb), close() {}, ping() {} } as unknown as LinkSocket;
      },
    },
  );
  const hub = new AxeDataHub({ transport: link, clock, connected: false });
  link.onState((s) => hub.setConnected(s.status === "connected" || s.status === "reconnecting"));
  link.onEvent((e) => hub.applyEvent(e as HubEvent));
  const hello = (last: number) => JSON.stringify({ type: "hello", protocol: 2, min_protocol: 0, capabilities: [], server_version: "0.18.0", principal: "owner", last });

  void link.start();
  await settle();
  sockets[0].tell("message", hello(10));
  same(link.state.status, "connected", "connect");

  let live: ChatMessage[] = [];
  const sub = hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 50 }, (v) => (live = v.messages));
  let list: Chat[] = [];
  hub.subscribe({ kind: "chats.summary" }, (v) => (list = v.chats));
  await settle();
  same(chatRailItems(list, "owner").map((i) => [i.label, chatSubtitle(i)]), [["ledger", "Idle"], ["scout", "Idle"]], "order: unread first");

  sockets[0].tell("message", JSON.stringify({ type: "message", chat_id: 1, message: message(11, "Two") }));
  await settle();
  same(live.map((m) => m.text), ["One", "Two"], "live message");
  sockets[0].tell("close", 1006, "");
  for (const [h, fn] of [...timers]) if (timers.delete(h)) fn();
  await settle();
  same(sockets.at(-1)!.url.includes("after=11"), true, "catches up from the last message");
  sub.unsubscribe();

  same(refsOf(live[0]), ["task:418"], "refs");
  same(flagsOf(live[0]).reactions, { owner: "ok" }, "flags");
  same(refWords("see task:418.", new Set(["task:418"])), [{ start: 4, end: 12, ref: "task:418" }], "refs in text");
  const noUrl = () => {
    throw new Error("not an address");
  };
  same(parseAppLink("/d/plans/launch%20day.md?version=abc", { parseUrl: noUrl }), { kind: "preset", widgetId: "axe.doc", bindings: { path: "plans/launch day.md", version: "abc" } }, "links");
  const said = { start: 0, end: 1, fragment: false, text: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Reading the plan" }] } }) };
  same(buildTranscript([said], "claude-code").map((e) => e.body), ["Reading the plan"], "a run's transcript");
  let disk = "";
  const book = () => new DraftBook(disk, (s) => (disk = s), clock);
  const mine = draftKey("https://axe.example.com", "owner", 1);
  const writing = book();
  writing.set(mine, "Half a thought");
  writing.flush();
  same(book().get(mine), "Half a thought", "drafts");
  same(displayThreadTitle({ id: 3, title: "**Release** `4.2`" }), "Release 4.2", "titles");
  const none = { q: "", kindsKey: "", items: [], facets: {}, loaded: false, error: null };
  const rows = cmdkResults({ filter: null, asks: cmdkAsks("", null), me: "owner", fresh: [], chats: { q: "", chatKind: null, chats, next: null, loaded: true, error: null }, resources: none });
  same(rows.map((r) => r.label), ["ledger", "scout"], "search");
  same(cmdkAsks("#418", null).resources, { q: "418", kinds: ["task"], exactPrefix: "task" }, "what a search asks");
  same([Object.keys(colors), typeof MARK.d], [["dark", "light"], "string"], "tokens");
  same(lexer("# A\n\n- b **c**\n\n|x|y|\n|-|-|\n|1|2|").map((t) => t.type).filter((t) => t !== "space"), ["heading", "list", "table"], "Markdown");
  // A deterministic source only in this engine test. Exercise BigInt and
  // the uncompressed ECDH point convention without any browser globals.
  const { subtle } = sealCrypto((out) => out.fill(7));
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const pair = await subtle.generateKey(curve, false, ["deriveBits"]);
  const point = await subtle.exportKey("raw", pair.publicKey);
  const peer = await subtle.importKey("raw", new Uint8Array(point), curve, false, []);
  const shared = await subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256);
  same([point.byteLength, shared.byteLength], [65, 32], "sealed form ECDH");
  const engine = typeof HermesInternal === "undefined" ? "?" : HermesInternal.getRuntimeProperties()["OSS Release Version"];
  print(`ENGINE_OK Hermes ${String(engine)}`);
}

main().catch((e: Error) => print(`ENGINE_FAILED ${e.message}\n${e.stack}`));
