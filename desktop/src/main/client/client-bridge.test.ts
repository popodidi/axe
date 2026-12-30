/**
 * ClientBridge's bot list (`GET /api/bots`) for onboarding State (d): the
 * request carries the token and the protocol header, and only well-formed
 * bots reach the renderer.
 */
import { describe, expect, it, vi } from "vitest";
import { BLOB_LINK_TTL } from "@axe-os/client-core";
import { ClientBridge } from "./client-bridge";
import { NO_KEY } from "./probe";

function bridge(reply: () => Response) {
  const seen: { url: string; method?: string; headers: Record<string, string> }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: init.method, headers: init.headers as Record<string, string> });
    return reply();
  }) as unknown as typeof globalThis.fetch;
  const b = new ClientBridge({ serverUrl: "https://axe.example.com", bearerToken: "t" }, { fetch, openWs: () => { throw new Error("no socket"); } });
  return { b, seen };
}

describe("ClientBridge.listBots", () => {
  it("reads GET /api/bots", async () => {
    const { b, seen } = bridge(() => Response.json([{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }, { bad: 1 }]));
    expect(await b.listBots()).toEqual({ ok: true, value: [{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "https://axe.example.com/api/bots", method: "GET" });
    expect(seen[0].headers.authorization).toBe("Bearer t");
    expect(seen[0].headers["x-axe-protocol"]).toBe("2");
  });

  it("keeps the server's error", async () => {
    const { b } = bridge(() => Response.json({ error: "forbidden" }, { status: 403 }));
    expect(await b.listBots()).toEqual({ ok: false, status: 403, error: "forbidden" });
  });
});

/** A bridge recording each request's method, path and JSON body. */
function recorder(reply: (path: string) => Response, clientVersion?: string) {
  const seen: { method?: string; path: string; body: unknown }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const path = url.slice("https://axe.example.com".length);
    seen.push({ method: init.method, path, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    return reply(path);
  }) as unknown as typeof globalThis.fetch;
  const b = new ClientBridge({ serverUrl: "https://axe.example.com", bearerToken: "t" }, { fetch, openWs: () => { throw new Error("no socket"); }, clientVersion });
  return { b, seen };
}

describe("ClientBridge client fingerprint", () => {
  const msg = { id: 5, chat_id: 1, sender: "owner", kind: "text", text: "hi", at: "t", refs: [], attachments: [], flags: {}, hops: 0, client: "axe_desktop_app" };
  it("sends its build version beside its client on a post", async () => {
    const { b, seen } = recorder(() => Response.json(msg, { status: 201 }), "0.13.0-edge.166.d06044f");
    await b.sendMessage({ chatId: 1, text: "hi", attachments: [], idempotencyKey: "k" });
    expect(seen[0].body).toMatchObject({ client: "axe_desktop_app", client_version: "0.13.0-edge.166.d06044f" });
  });

  it("sends no version without one, and none on a press to a server without the capability", async () => {
    const none = recorder(() => Response.json(msg, { status: 201 }));
    await none.b.sendMessage({ chatId: 1, text: "hi", attachments: [], idempotencyKey: "k" });
    expect(none.seen[0].body).not.toHaveProperty("client_version");
    const { b, seen } = recorder(() => Response.json(msg, { status: 201 }), "0.13.0");
    await b.pressButton(1, 4, "ok", "k1");
    expect(seen[0].body).toEqual({ data: "ok", client: "axe_desktop_app", idempotency_key: "k1" });
    b.state = { ...b.state, capabilities: ["client_version"] };
    await b.pressButton(1, 4, "ok", "k2");
    expect(seen[1].body).toEqual({ data: "ok", client: "axe_desktop_app", client_version: "0.13.0", idempotency_key: "k2" });
  });
});

describe("ClientBridge.createBot", () => {
  it("posts the bot with no node and reads the created one", async () => {
    const { b, seen } = recorder(() => Response.json({ name: "cos", agent: "claude-1", state: "active", archived: false, identity: "x", node: "node:mac" }, { status: 201 }));
    expect(await b.createBot({ name: "cos", agent: "claude-1", identity: "  Chief of staff  " })).toEqual({
      ok: true,
      value: { name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null },
    });
    expect(seen).toEqual([{ method: "POST", path: "/api/bots", body: { bot: { name: "cos", agent: "claude-1", identity: "Chief of staff" } } }]);
  });

  it("sends no empty role, keeps a refusal's status, refuses a malformed reply", async () => {
    const { b, seen } = recorder(() => Response.json({ error: "bot cos already exists" }, { status: 409 }));
    expect(await b.createBot({ name: "cos", agent: "claude-1", identity: " " })).toEqual({ ok: false, status: 409, error: "bot cos already exists" });
    expect(seen[0].body).toEqual({ bot: { name: "cos", agent: "claude-1" } });
    const bad = recorder(() => Response.json({ ok: true }, { status: 201 }));
    expect(await bad.b.createBot({ name: "cos", agent: "claude-1", identity: "" })).toMatchObject({ ok: false, status: 502 });
  });
});

describe("ClientBridge.blobLink", () => {
  const sha = "d".repeat(64);
  it("asks the server to sign a short-lived link and returns its path", async () => {
    const path = `/b/${sha}?exp=123&sig=ff`;
    const { b, seen } = recorder(() => Response.json({ path, url: `https://b.axe.example.com${path}`, expires_at: "x" }, { status: 201 }));
    expect(await b.blobLink(sha)).toEqual({ ok: true, value: path });
    expect(seen).toEqual([{ method: "POST", path: `/api/blobs/${sha}/link`, body: { ttl: BLOB_LINK_TTL } }]);
  });

  it("keeps a refusal and rejects a path that is not this blob's signed link", async () => {
    expect(await recorder(() => Response.json({ error: "blob not found" }, { status: 404 })).b.blobLink(sha)).toEqual({ ok: false, status: 404, error: "blob not found" });
    for (const path of [undefined, `/b/${sha}`, `/b/${"e".repeat(64)}?exp=1&sig=2`, `//evil.example/b/${sha}?x`]) {
      expect(await recorder(() => Response.json({ path }, { status: 201 })).b.blobLink(sha), String(path)).toMatchObject({ ok: false, status: 502 });
    }
  });
});

describe("ClientBridge.listDocs", () => {
  it("reads GET /api/docs?prefix= and keeps only well-formed entries", async () => {
    const entry = { path: "widgets/ops-pulse/manifest.json", size: 812, version: "abc123", updated_at: "2026-12-21T00:00:00Z" };
    const { b, seen } = bridge(() => Response.json([entry, { path: 4 }, null]));
    expect(await b.listDocs("widgets")).toEqual({ ok: true, value: [entry] });
    expect(seen[0]).toMatchObject({ url: "https://axe.example.com/api/docs?prefix=widgets", method: "GET" });
  });

  it("reads a non-array reply as no docs and keeps a refusal", async () => {
    expect(await bridge(() => Response.json({})).b.listDocs("widgets")).toEqual({ ok: true, value: [] });
    expect(await bridge(() => Response.json({ error: "forbidden" }, { status: 403 })).b.listDocs("widgets")).toEqual({
      ok: false,
      status: 403,
      error: "forbidden",
    });
  });
});

describe("ClientBridge.resolveRefs", () => {
  it("reads GET /api/refs in one batch and drops the server's links", async () => {
    const { b, seen } = recorder(() =>
      Response.json({
        refs: [
          { ref: "task:1", kind: "task", id: "1", found: true, title: "T", url: "https://axe.example.com/tasks/1" },
          { ref: "doc:a b.md", found: false, error: "not found" },
          { nope: 1 },
        ],
      }),
    );
    expect(await b.resolveRefs(["task:1", "doc:a b.md"])).toEqual({
      ok: true,
      value: [
        { ref: "task:1", kind: "task", id: "1", found: true, title: "T" },
        { ref: "doc:a b.md", found: false, error: "not found" },
      ],
    });
    expect(seen).toEqual([{ method: "GET", path: "/api/refs?ids=task%3A1,doc%3Aa%20b.md", body: undefined }]);
  });

  it("keeps a refusal", async () => {
    expect(await recorder(() => Response.json({ error: "no ids" }, { status: 400 })).b.resolveRefs(["x"])).toEqual({ ok: false, status: 400, error: "no ids" });
  });
});

describe("ClientBridge onboarding calls", () => {
  it("reads nodes, dropping removed and malformed ones", async () => {
    const { b, seen } = recorder(() =>
      Response.json([{ name: "mac", state: "active", connected: true }, { name: "old", state: "removed", connected: false }, { name: "vm", state: "active" }, { nope: 1 }]),
    );
    expect(await b.listNodes()).toEqual({
      ok: true,
      value: [
        { name: "mac", state: "active", connected: true },
        { name: "vm", state: "active", connected: false },
      ],
    });
    expect(seen).toEqual([{ method: "GET", path: "/api/nodes", body: undefined }]);
  });

  it("reads the runtimes view defensively", async () => {
    const { b } = recorder(() =>
      Response.json({
        managed: true,
        runtimes: [
          { name: "claude-1", harness: "claude", state: "needs_login", pending: true, healthy: false, never_logged_in: true, logins: [{ method: "device", label: "web sign-in" }, { bad: 1 }], login_providers: [] },
          {
            name: "agy-1",
            harness: "antigravity",
            state: "limited",
            healthy: false,
            in_use: 2,
            until: 1800000000,
            model_limits: [{ model: "Fable", utilization: 1, resets_at: 1800000000, held: true, extra: 1 }],
            quota: { window: "seven_day", utilization: 0.92, resets_at: 1800000000, status: "allowed_warning", group: "Gemini Models", extra: 1 },
          },
          { harness: "codex" },
        ],
        harnesses: [{ harness: "claude", display: "Claude" }],
        not_installed: ["codex", 3],
        clis: { codex: { state: "missing", last: { error: "no network" } } },
        failed_logins: { "claude-2": { class: "login_failed", message: "HTTP 401", at: 1800000000 }, bad: { message: "no time" } },
      }),
    );
    const r = await b.getRuntimes();
    expect(r.ok && r.value).toEqual({
      managed: true,
      runtimes: [
        {
          name: "claude-1",
          harness: "claude",
          state: "needs_login",
          pending: true,
          healthy: false,
          never_logged_in: true,
          last_failure: null,
          logins: [{ method: "device", label: "web sign-in" }],
          login_providers: [],
          quota: null,
          in_use: 0,
          until: null,
        },
        {
          name: "agy-1",
          harness: "antigravity",
          state: "limited",
          pending: false,
          healthy: false,
          never_logged_in: false,
          last_failure: null,
          logins: [],
          login_providers: [],
          model_limits: [{ model: "Fable", utilization: 1, resets_at: 1800000000, held: true }],
          quota: { window: "seven_day", utilization: 0.92, resets_at: 1800000000, status: "allowed_warning", group: "Gemini Models" },
          in_use: 2,
          until: 1800000000,
        },
      ],
      harnesses: [{ harness: "claude", display: "Claude" }],
      not_installed: ["codex"],
      clis: { codex: { state: "missing", error: "no network" } },
      failed_logins: { "claude-2": { message: "HTTP 401", at: 1800000000 } },
    });
  });

  it("asks for one node's runtimes when named", async () => {
    const { b, seen } = recorder(() => Response.json({ runtimes: [] }));
    await b.getRuntimes();
    await b.getRuntimes({ node: "node a&b" });
    expect(seen.map((s) => s.path)).toEqual(["/api/runtimes", "/api/runtimes?node=node+a%26b"]);
  });

  it("forwards the attention heatmap params to the request", async () => {
    const { b, seen } = recorder(() => Response.json({ heatmap: { days: [], owner: [], runs: [] } }));
    await b.getStats("attention", { since: "14d", stepDays: 1, tz: "Europe/Berlin", bot: "cos", heatmapDays: 14 });
    expect(seen).toEqual([
      { method: "GET", path: "/api/stats/attention?since=14d&step_days=1&tz=Europe%2FBerlin&bot=cos&heatmap_days=14", body: undefined },
    ]);
  });

  it("adds, installs, logs in via the web and submits a sealed reply", async () => {
    const form = "f".repeat(32);
    const { b, seen } = recorder((path) => {
      if (path === "/api/runtimes") return Response.json({ runtime: "claude-1", primary_of: null }, { status: 201 });
      if (path.endsWith("/install")) return Response.json({ ok: true });
      if (path === `/api/forms/${"0".repeat(32)}`) return Response.json({ error: "no form" }, { status: 404 });
      if (path.endsWith("/login"))
        return Response.json({ runtime: "claude-1", text: "…", via: "web", form: { form, link: `https://x/form/#f=a.b`, state: "open" }, device: { url: "https://claude.ai/oauth/authorize", code: null, output: "o" } });
      return Response.json({ form, state: "submitted", error: null });
    });
    expect(await b.addRuntime("claude")).toEqual({ ok: true, value: { runtime: "claude-1" } });
    expect(await b.installRuntime("codex")).toEqual({ ok: true, value: null });
    expect(await b.loginRuntime("claude-1", { method: "device" })).toEqual({
      ok: true,
      value: { runtime: "claude-1", form: { form, link: "https://x/form/#f=a.b", expires: undefined }, device: { url: "https://claude.ai/oauth/authorize", code: null, output: "o" } },
    });
    expect(await b.loginRuntime("opencode-1", { method: "api_key", provider: "openrouter" })).toMatchObject({ ok: true });
    expect(await b.submitForm(form, `sealed.v1.${form}.abc`)).toEqual({ ok: true, value: { state: "submitted", error: null } });
    expect(await b.getForm(form)).toEqual({ ok: true, value: { state: "submitted", error: null } });
    // Finished over an hour ago: the server forgot it.
    expect(await b.getForm("0".repeat(32))).toEqual({ ok: true, value: null });
    expect(seen).toEqual([
      { method: "POST", path: "/api/runtimes", body: { harness: "claude" } },
      { method: "POST", path: "/api/runtimes/codex/install", body: {} },
      { method: "POST", path: "/api/runtimes/claude-1/login", body: { method: "device", via: "web" } },
      { method: "POST", path: "/api/runtimes/opencode-1/login", body: { method: "api_key", provider: "openrouter", via: "web" } },
      { method: "POST", path: `/api/forms/${form}/submit`, body: { sealed: `sealed.v1.${form}.abc` } },
      { method: "GET", path: `/api/forms/${form}`, body: undefined },
      { method: "GET", path: `/api/forms/${"0".repeat(32)}`, body: undefined },
    ]);
  });

  it("names the node a runtime change or a new bot is for", async () => {
    const { b, seen } = recorder((path) => (path.startsWith("/api/bots") ? Response.json({ name: "cos", agent: "claude-1" }) : Response.json({ runtime: "claude-1" })));
    await b.addRuntime("claude", "cloud");
    await b.installRuntime("codex", "cloud");
    await b.loginRuntime("claude-1", { method: "device" }, "cloud");
    await b.createBot({ name: "cos", agent: "claude-1", identity: "", node: "cloud" });
    await b.createBot({ name: "cos", agent: "claude-1", identity: "" });
    expect(seen).toEqual([
      { method: "POST", path: "/api/runtimes?node=cloud", body: { harness: "claude" } },
      { method: "POST", path: "/api/runtimes/codex/install?node=cloud", body: {} },
      { method: "POST", path: "/api/runtimes/claude-1/login?node=cloud", body: { method: "device", via: "web" } },
      { method: "POST", path: "/api/bots", body: { bot: { name: "cos", agent: "claude-1" }, node: "cloud" } },
      { method: "POST", path: "/api/bots", body: { bot: { name: "cos", agent: "claude-1" } } },
    ]);
  });

  it("keeps a refused login's error", async () => {
    const { b } = recorder(() => Response.json({ error: "no runtime claude-9" }, { status: 404 }));
    expect(await b.loginRuntime("claude-9", { method: "device" })).toEqual({ ok: false, status: 404, error: "no runtime claude-9" });
  });
});

describe("ClientBridge.pageChats", () => {
  it("asks for one page with the trimmed query and cursor, and reads next", async () => {
    const chat = { id: 7, title: "ops", kind: "direct", members: [] };
    const { b, seen } = recorder(() => Response.json({ chats: [chat], next: "7@2026-12-16T09:00:00Z" }));
    expect(await b.pageChats({ q: "  deploy plan ", cursor: "9@2026-12-16T10:00:00Z", limit: 50 })).toEqual({
      ok: true,
      value: { chats: [chat], next: "7@2026-12-16T09:00:00Z" },
    });
    expect(seen[0]).toMatchObject({ method: "GET", path: "/api/chats?q=deploy+plan&cursor=9%402026-12-16T10%3A00%3A00Z&limit=50" });
  });

  it("always sends a limit (a page, never the full list) and reads a last page", async () => {
    const { b, seen } = recorder(() => Response.json({ chats: [], next: null }));
    expect(await b.pageChats({ q: "  " })).toEqual({ ok: true, value: { chats: [], next: null } });
    expect(seen[0].path).toBe("/api/chats?limit=50");
  });

  it("serializes kind=direct and kind=thread when filtering search scope", async () => {
    const { b, seen } = recorder(() => Response.json({ chats: [], next: null }));
    await b.pageChats({ kind: "direct", q: "alex", limit: 50 });
    await b.pageChats({ kind: "thread", limit: 50 });
    expect(seen.map((s) => s.path)).toEqual(["/api/chats?q=alex&kind=direct&limit=50", "/api/chats?kind=thread&limit=50"]);
  });

  it("serializes parent_chat_id and archived for scoped thread discovery", async () => {
    const { b, seen } = recorder(() => Response.json({ chats: [], next: null }));
    await b.pageChats({ parent_chat_id: 3, kind: "thread", q: "polar", limit: 50 });
    await b.pageChats({ parent_chat_id: 3, kind: "thread", archived: true, limit: 50 });
    expect(seen.map((s) => s.path)).toEqual([
      "/api/chats?q=polar&kind=thread&parent_chat_id=3&limit=50",
      "/api/chats?kind=thread&parent_chat_id=3&archived=true&limit=50",
    ]);
  });
});

describe("ClientBridge.sendMessage", () => {
  it("names the quoted message as reply_to, and sends none without a reply", async () => {
    const { b, seen } = recorder(() => Response.json({ id: 9 }, { status: 201 }));
    await b.sendMessage({ chatId: 3, text: "yes", attachments: [], idempotencyKey: "k1", replyTo: 7 });
    await b.sendMessage({ chatId: 3, text: "plain", attachments: [], idempotencyKey: "k2" });
    expect(seen.map((s) => [s.method, s.path])).toEqual([
      ["POST", "/api/chats/3/messages"],
      ["POST", "/api/chats/3/messages"],
    ]);
    expect(seen[0].body).toMatchObject({ text: "yes", reply_to: 7, idempotency_key: "k1" });
    expect(seen[1].body).not.toHaveProperty("reply_to");
  });
});

describe("ClientBridge.stopRun", () => {
  const chat = (...members: string[]) => ({ id: 7, members: members.map((principal) => ({ principal })) });
  /** A server with chat 7 of `bots`, each answering a stop as given. */
  const server = (bots: Record<string, Response>) =>
    recorder((path) => (path === "/api/chats/7" ? Response.json(chat("owner", ...Object.keys(bots).map((b) => `bot:${b}`))) : bots[path.split("/")[3]]));
  const idle = (bot: string) => Response.json({ error: `bot ${bot} has no live run in context axe_chat:7` }, { status: 400 });

  it("stops each bot of the chat in that chat's own context, and sends no message", async () => {
    const { b, seen } = server({ cos: Response.json({}), ops: idle("ops") });
    expect(await b.stopRun(7)).toEqual({ ok: true, value: { stopped: true } });
    expect(seen).toEqual([
      { method: "GET", path: "/api/chats/7", body: undefined },
      { method: "POST", path: "/api/bots/cos/stop", body: { context: "axe_chat:7" } },
      { method: "POST", path: "/api/bots/ops/stop", body: { context: "axe_chat:7" } },
    ]);
  });

  it("finds nothing running without falling back to the bot's other runs", async () => {
    const never = Response.json({ error: "bot ops has no context axe_chat:7" }, { status: 400 });
    const { b, seen } = server({ cos: idle("cos"), ops: never });
    expect(await b.stopRun(7)).toEqual({ ok: true, value: { stopped: false } });
    expect(seen.filter((r) => r.method === "POST").map((r) => r.body)).toEqual([{ context: "axe_chat:7" }, { context: "axe_chat:7" }]);
  });

  it("keeps the server's error, also when another bot's run stopped", async () => {
    const { b } = server({ cos: Response.json({}), ops: Response.json({ error: "forbidden" }, { status: 403 }) });
    expect(await b.stopRun(7)).toEqual({ ok: false, status: 403, error: "forbidden" });
    const gone = recorder(() => Response.json({ error: "chat 7 not found" }, { status: 404 }));
    expect(await gone.b.stopRun(7)).toEqual({ ok: false, status: 404, error: "chat 7 not found" });
    expect(gone.seen).toHaveLength(1);
  });
});

describe("ClientBridge topic frames opt-in", () => {
  function connectWithCaps(capabilities: string[]) {
    const urls: string[] = [];
    const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
    const ws = {
      on(ev: string, cb: (...args: unknown[]) => void) {
        (handlers[ev] ??= []).push(cb);
      },
      close() {},
      terminate() {},
      send() {},
    };
    const fetch = (async (url: string) => {
      if (url.endsWith("/healthz")) return new Response("ok", { status: 200 });
      if (url.endsWith("/api/version")) {
        return Response.json({ version: "0.14.0", protocol: 2, min_protocol: 2, capabilities });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof globalThis.fetch;
    const b = new ClientBridge(
      { serverUrl: "https://axe.example.com", bearerToken: "t" },
      {
        fetch,
        openWs: (url) => {
          urls.push(url);
          return ws as never;
        },
      },
    );
    const events: unknown[] = [];
    b.onEvent((e) => events.push(e));
    b.start();
    const emitMsg = (payload: unknown) => {
      for (const cb of handlers.message ?? []) cb(JSON.stringify(payload));
    };
    return { b, urls, events, emitMsg };
  }

  it("omits ?topics=1 against older servers without chat_ws_topics", async () => {
    const { b, urls } = connectWithCaps(["chat_ws_user", "chat_threads"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(urls).toEqual(["wss://axe.example.com/api/chat/ws"]);
    b.stop();
  });

  it("requests ?topics=1 against supported servers and emits topics_changed events", async () => {
    const { b, urls, events, emitMsg } = connectWithCaps(["chat_ws_user", "chat_ws_topics", "chat_threads"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(urls).toEqual(["wss://axe.example.com/api/chat/ws?topics=1"]);
    emitMsg({
      type: "hello",
      protocol: 2,
      min_protocol: 2,
      capabilities: ["chat_ws_user", "chat_ws_topics"],
      server_version: "0.14.0",
      principal: "owner",
      last: 0,
    });
    emitMsg({ type: "topics_changed", seq: 7, topics: ["bots", "node"] });
    expect(events).toEqual([{ type: "topics_changed", seq: 7, topics: ["bots", "node"] }]);
    b.stop();
  });

  it("asks for samples on their own topic only from a server that offers it", async () => {
    const { b, urls } = connectWithCaps(["chat_ws_user", "chat_ws_topics", "node_samples_topic"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(urls).toEqual(["wss://axe.example.com/api/chat/ws?topics=1&node_samples=1"]);
    b.stop();
  });
});

describe("ClientBridge.listTasks", () => {
  const list = { cursor: 1, full: true, tasks: [{ id: 1, state: "done" }, { id: 2, state: "escalated" }] };
  it("sends the server filters: active is the server's default list, any other state or none adds all=1", async () => {
    const { b, seen } = recorder(() => Response.json(list));
    await b.listTasks({ state: "active", owner: "bot:cos", label: "axe-os", node: "mac", repo: "axe" });
    await b.listTasks();
    const r = await b.listTasks({ state: "escalated" });
    expect(seen.map((s) => s.path)).toEqual([
      "/api/tasks?fields=list&owner=bot%3Acos&label=axe-os&node=mac&repo=axe",
      "/api/tasks?fields=list&all=1",
      "/api/tasks?fields=list&all=1&state=escalated",
    ]);
    // Rows the server did not filter (an older server) are dropped by state.
    expect(r).toEqual({ ok: true, value: [{ id: 2, state: "escalated" }] });
  });

  it("keeps a refusal", async () => {
    const { b } = recorder(() => Response.json({ error: "forbidden" }, { status: 403 }));
    expect(await b.listTasks()).toEqual({ ok: false, status: 403, error: "forbidden" });
  });
});

describe("ClientBridge runs and asks", () => {
  it("lists task and bot runs with live and limit, and asks with the window and filters", async () => {
    const { b, seen } = recorder((path) =>
      Response.json(path.startsWith("/api/asks") ? [{ id: "t1.1", kind: "escalation" }] : [{ id: 1, live: true }]),
    );
    expect(await b.listRuns({ live: true, limit: 100 })).toEqual({ ok: true, value: [{ id: 1, live: true }] });
    await b.listRuns();
    await b.listBotRuns({ limit: 50 });
    const asks = await b.listAsks({ since: "7d", unrated: true, bot: "cos", label: "axe-os" });
    await b.listAsks();
    expect(seen.map((s) => s.path)).toEqual([
      "/api/runs?live=1&limit=100",
      "/api/runs",
      "/api/bot-runs?limit=50",
      "/api/asks?since=7d&unrated=1&bot=cos&label=axe-os",
      "/api/asks",
    ]);
    expect(asks).toEqual({ ok: true, value: [{ id: "t1.1", kind: "escalation" }] });
  });

  it("reads a non-list reply as empty and keeps a refusal", async () => {
    const odd = recorder(() => Response.json({ runs: [] }));
    expect(await odd.b.listBotRuns()).toEqual({ ok: true, value: [] });
    const { b } = recorder(() => Response.json({ error: "forbidden" }, { status: 403 }));
    expect(await b.listAsks()).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(await b.listRuns()).toEqual({ ok: false, status: 403, error: "forbidden" });
  });
});

describe("ClientBridge services, node metrics, goals and routines", () => {
  it("asks each endpoint with its filters", async () => {
    const { b, seen } = recorder((path) =>
      Response.json(path.startsWith("/api/node/metrics") ? { node: "n1", current: null, points: [] } : [{ name: "x", id: 1 }]),
    );
    expect(await b.listServices({ owner: "bot:cos", label: "ops" })).toEqual({ ok: true, value: [{ name: "x", id: 1 }] });
    await b.listServices();
    expect(await b.getNodeMetrics({ node: "node a", range: "6h" })).toMatchObject({ ok: true, value: { node: "n1" } });
    await b.getNodeMetrics();
    await b.listGoals({ state: "active", bot: "cos", label: "ops" });
    await b.listGoals();
    expect(await b.listRoutines({ owner: "bot:cos", label: "ops" })).toEqual({ ok: true, value: [{ name: "x", id: 1 }] });
    await b.listRoutines();
    expect(seen.map((s) => s.path)).toEqual([
      "/api/services?owner=bot%3Acos&label=ops",
      "/api/services",
      "/api/node/metrics?range=6h&node=node+a",
      "/api/node/metrics?range=1h",
      "/api/goals?state=active&bot=cos&label=ops",
      "/api/goals",
      "/api/routines?owner=bot%3Acos&label=ops",
      "/api/routines",
    ]);
  });

  it("keeps only a service log's text, never the embedded declaration", async () => {
    const { b, seen } = recorder((path) =>
      path.includes("gone")
        ? Response.json({ unavailable: "Log not registered on this node", service: { env: { KEY: "sk" } } })
        : Response.json({ text: "up\n", service: { env: { KEY: "sk" } } }),
    );
    expect(await b.getServiceLog("web/1", 100)).toEqual({ ok: true, value: { text: "up\n", unavailable: null } });
    expect(await b.getServiceLog("gone")).toEqual({ ok: true, value: { text: null, unavailable: "Log not registered on this node" } });
    expect(seen.map((s) => s.path)).toEqual(["/api/services/web%2F1/logs?lines=100", "/api/services/gone/logs"]);
  });

  it("reads a non-list reply as empty and keeps a refusal", async () => {
    const odd = recorder(() => Response.json({ services: [] }));
    expect(await odd.b.listServices()).toEqual({ ok: true, value: [] });
    expect(await odd.b.listRoutines()).toEqual({ ok: true, value: [] });
    const { b } = recorder(() => Response.json({ error: "forbidden" }, { status: 403 }));
    expect(await b.listGoals()).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(await b.getServiceLog("web")).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(await b.getNodeMetrics()).toEqual({ ok: false, status: 403, error: "forbidden" });
  });
});

describe("ClientBridge with no API key (an imported profile)", () => {
  const unauthorized = (async () => Response.json({ error: "missing bearer token" }, { status: 401 })) as unknown as typeof globalThis.fetch;
  const openWs = () => {
    throw new Error("no socket");
  };

  it("a 401 says to sign in again, not that a key was rejected", async () => {
    const keyless = new ClientBridge({ serverUrl: "https://axe.example.com" }, { fetch: unauthorized, openWs });
    await keyless.listBots();
    expect(keyless.state).toMatchObject({ status: "unauthorized", keyless: true, detail: NO_KEY });
    const keyed = new ClientBridge({ serverUrl: "https://axe.example.com", bearerToken: "t" }, { fetch: unauthorized, openWs });
    await keyed.listBots();
    expect(keyed.state).toMatchObject({ status: "unauthorized", detail: "missing bearer token" });
    expect(keyed.state.keyless).toBeUndefined();
  });
});

describe("ClientBridge.relayTelemetry", () => {
  it("hands over a batch and reads a short answer only, for a limited time", async () => {
    const { b, seen } = bridge(() => new Response("kept", { status: 503, headers: { "retry-after": "300" } }));
    expect(await b.relayTelemetry(new Uint8Array(3))).toEqual({ status: 503, retryAfter: "300", body: new Uint8Array(Buffer.from("kept")) });
    expect(seen[0]).toMatchObject({ url: "https://axe.example.com/api/telemetry", method: "POST" });

    const endless = bridge(() => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(3000)) })));
    expect((await endless.b.relayTelemetry(new Uint8Array(3)))?.body.length).toBe(6000);

    const soon = AbortSignal.timeout(50);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(soon);
    const silent = bridge(() => new Response(new ReadableStream({})));
    expect((await silent.b.relayTelemetry(new Uint8Array(3)))?.body.length).toBe(0);
    timeout.mockRestore();
  });
});
