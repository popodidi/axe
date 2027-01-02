/**
 * The phone's connection, data and message box beside the models: the real
 * `Session` with its `ServerLink`, `AxeDataHub`, `Writing` and `Presses`,
 * against two servers that are the Chat, Link and Retry models
 * (crates/axe-model/ts/app.ts). The screens are not here: this file does what
 * the chat's screen does with them.
 */
import type { ChatMessage } from "@axe-os/api-types";
import { flagsOf } from "@axe-os/api-types";
import { pressesIn } from "@axe-os/client-core";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { AppState } from "react-native";
import { App, beside, type Done } from "../../crates/axe-model/ts/app";
import { version } from "../package.json";
import { Session } from "./session";
import { notIn } from "./writing";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const sqliteMock = require("expo-sqlite") as { __reset?: () => void };

/** What the test's own waiting uses. */
const real = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout, now: Date.now, fetch: global.fetch, WebSocket: global.WebSocket };

type Chats = { messages?: ChatMessage[] };

class Phone extends App {
  private session!: Session;
  protected hub!: Session["hub"];
  /** The chats whose box somebody wrote in. */
  private boxes = new Set<number>();
  private watched: number | null = null;
  private appState = (_: "active" | "background" | "inactive") => {};

  constructor() {
    super();
    kept.clear();
    saved.clear();
    sqliteMock.__reset?.();
    const me = this;
    Object.assign(global, this.clock);
    Date.now = this.clock.now;
    global.fetch = ((url: string, init: Parameters<App["fetch"]>[1]) => this.fetch(url, init)) as unknown as typeof fetch;
    global.WebSocket = class {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onmessage?: (e: { data: unknown }) => void;
      onclose?: (e: { code: unknown; reason: string }) => void;
      close: () => void;
      constructor(url: string, _: undefined, { headers }: { headers: Record<string, string> }) {
        const { shut } = me.connect(url, headers, (what, a) => {
          if (what === "open") {
            this.readyState = 1;
            this.onopen?.();
          } else if (what === "message") this.onmessage?.({ data: a });
          else if (what === "close") {
            this.readyState = 3;
            this.onclose?.({ code: a, reason: "" });
          }
        });
        this.close = () => {
          this.readyState = 3;
          shut();
        };
      }
      // The system hears the answer to it and tells nobody.
      ping() {}
    } as unknown as typeof WebSocket;
    jest.spyOn(AppState, "addEventListener").mockImplementation(((_: string, cb: Phone["appState"]) => {
      this.appState = cb;
      return { remove() {} };
    }) as never);
    this.launch();
  }

  /** The app from its start. */
  private launch() {
    this.session = new Session();
    this.hub = this.session.hub;
    const link = this.session["link"];
    link.onState((s) => this.note("state", 0, { status: s.status, principal: s.principal, capabilities: s.capabilities }));
    link.onEvent((e) => {
      if (e.type === "message") this.note("heard", e.message.id);
    });
    void this.session.open();
    this.show("chats", { kind: "chats.summary" });
  }

  protected go(url: string, key: string) {
    void this.session.connect({ url, key });
  }

  protected leave() {
    void this.session.disconnect();
  }

  protected retry() {
    this.session.retry();
  }

  private messages(chat: number): ChatMessage[] {
    return (this.views.get(`log ${chat}`)?.view as Chats | undefined)?.messages ?? [];
  }

  protected own(d: Record<string, never>) {
    const { writing, presses } = this.session;
    const { chat, n } = d as unknown as { chat: number; n: number };
    if (chat) this.boxes.add(chat);
    const at = (i: number) => writing.unsentIn(chat)[i]!.key;
    switch (d.do as string) {
      case "hide":
        this.hub.setViewing([]);
        return this.appState("background");
      case "show":
        this.hub.setViewing(this.watched === null ? [] : [this.watched]);
        return this.appState("active");
      case "peek":
        this.appState("inactive");
        return this.appState("active");
      case "kill":
        this.timers.clear();
        this.calls.clear();
        this.sockets.clear();
        this.views.clear();
        return this.launch();
      case "write":
        return writing.setDraft(chat, d.text);
      case "quote": {
        const m = this.messages(chat).find((x) => x.id === d.to);
        return writing.setReply(chat, m ? { id: m.id, sender: m.sender, text: m.text } : null);
      }
      case "mode":
        return writing.setThread(chat, d.on);
      case "send":
        return this.said.run(n, () => writing.send(chat));
      case "start":
        return void this.said.run(n, () => writing.startThread(chat));
      case "again":
        return this.said.run(n, () => writing.retry(chat, at(d.i)));
      case "put back":
        return writing.edit(chat, at(d.i));
      case "press": {
        const all = this.messages(chat);
        const m = all.find((x) => x.id === d.id)!;
        return void this.said.run(n, () => presses.press(m, d.data, pressesIn(all).get(m.id)));
      }
      default:
        throw new Error(`the model asks for ${d.do}`);
    }
  }

  async carryOut(d: Parameters<App["carryOut"]>[0]) {
    if ((d.do as string) === "watch") this.watched = d.chat;
    await super.carryOut(d);
    // As the chat's screen: what it shows was sent.
    const { writing } = this.session;
    const me = this.session.getState().conn.principal;
    for (const { chat } of this.all("log")) {
      const written = writing.unsentIn(chat);
      if (notIn(written, this.messages(chat), me) !== written) writing.arrived(chat, this.messages(chat));
    }
  }

  protected out(): Done {
    const { writing, presses } = this.session;
    const logs = this.all("log");
    const boxes = [...new Set([...this.boxes, ...logs.map((l) => l.chat)])].map((chat) => ({
      chat,
      draft: writing.draft(chat),
      reply: writing.replyIn(chat)?.id ?? null,
      thread: writing.threadIn(chat),
      starting: writing.startingIn(chat),
      unsent: writing.unsentIn(chat).map((u) => ({ key: u.key, text: u.text, state: u.state, reply: u.reply?.id ?? null })),
    }));
    const asked = logs.flatMap((l) => this.messages(l.chat)).filter((m) => flagsOf(m).buttons);
    return {
      me: this.session.getState().conn.principal,
      boxes,
      presses: asked.map((m) => {
        const p = presses.of(m);
        return { id: m.id, state: p?.state ?? null, data: p && p.state !== "failed" ? p.data : null };
      }),
    };
  }

  stop() {
    this.session["link"].stop();
    this.hub.dispose();
    const { now, ...others } = real;
    Date.now = now;
    Object.assign(global, others);
  }
}

test(
  "sends what is written once, whatever becomes of the connection and the app, and shows what is so",
  async () => {
    expect(await beside({ program: "phone", version, pinned: 7, cases: 400, begin: () => new Phone() })).toEqual([]);
  },
  30 * 60_000,
);
