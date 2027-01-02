import { _electron as electron, expect, test } from "@playwright/test";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocketServer } from "ws";
import { LocalAxe } from "./axe-server";

test.describe("Desktop Inbox (I-3)", () => {
  test("switch with draft & thread open, open kinds, keys, live event, and CLI sync", async () => {
    const axe = new LocalAxe();
    await axe.start();
    try {
      axe.cli("bot", "add", "atlas");
      axe.cli("bot", "add", "scout");
      // Subscribe owner to tasks & chats so events land in the Inbox
      axe.cli("subscription", "set", "--all");
      axe.cli("subscription", "set", "--all-chats");
      axe.cli("task", "add", "--title", "January price list", "--owner", "bot:atlas");
      axe.cliAs(
        { AXE_ACTOR: "bot:atlas" },
        "task",
        "escalate",
        "1",
        "--blocked",
        "Should schools keep the old rate?",
        "--resolver",
        "owner: decide",
        "--resume",
        "decided",
        "--class",
        "decision",
      );

      // Pair atlas chat and post a message + thread
      const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "bot:atlas" });
      const rootMsg = await axe.api<{ id: number }>("POST", `/api/chats/${chat.id}/messages`, {
        text: "Ready for release 4.2?",
        client: "headless_cli",
      });
      const thread = await axe.api<{ id: number }>("POST", `/api/chats/${chat.id}/messages/${rootMsg.id}/thread`, {});
      axe.cliAs({ AXE_ACTOR: "bot:atlas" }, "chat", "send", String(thread.id), "Staging checks are green.");

      const app = await electron.launch({
        args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: join(axe.dir, "desktop-home"),
          DISPLAY: process.env.DISPLAY ?? "",
          XAUTHORITY: process.env.XAUTHORITY ?? "",
          AXE_SERVER: axe.url,
          AXE_TOKEN_FILE: join(axe.dir, "no-token"),
          AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"),
          DO_NOT_TRACK: "1",
        },
      });
      try {
        const page = await app.firstWindow();
        await expect(page.getByTestId("hud")).toBeVisible({ timeout: 30_000 });
        const offer = page.getByTestId("notify-offer").getByRole("button", { name: /Not now|Dismiss/i });
        if (await offer.isVisible().catch(() => false)) await offer.click();
        if ((await page.getByTestId("hud").getAttribute("data-form")) !== "full") {
          await page.getByTestId("chrome-chat-layout").click();
        }

        // Wait for Inbox switch to appear
        const inboxTab = page.getByTestId("rail-tab-inbox");
        await expect(inboxTab).toBeVisible({ timeout: 20_000 });

        // Type a draft in the main chat composer
        const composer = page.locator('[data-pane="primary"] [data-composer-input]').first();
        await expect(composer).toBeVisible();
        await composer.click();
        await page.keyboard.type("draft stays safe");

        // Switch to Inbox and verify panel widens and draft is intact
        await inboxTab.click();
        await expect(page.getByTestId("inbox-rail")).toBeVisible();
        await expect(composer).toContainText("draft stays safe");

        // Typing j/k in the composer does NOT trigger Inbox navigation
        await composer.click();
        await page.keyboard.type(" jk");
        await expect(composer).toContainText("draft stays safe jk");

        // Click outside composer, then use J/Enter to open escalated task:1
        await page.getByTestId("inbox-rail").click({ position: { x: 8, y: 8 } });
        const taskRow = page.getByTestId("inbox-row-task:1");
        await expect(taskRow).toBeVisible({ timeout: 15_000 });
        await taskRow.click();

        // Task preview modal opens with the escalation question on top
        const escalationCallout = page.locator('[data-testid^="task-escalation-"]').first();
        await expect(escalationCallout).toBeVisible({ timeout: 15_000 });
        await expect(escalationCallout).toContainText("Should schools keep the old rate?");
        await page.keyboard.press("Escape");
        await expect(escalationCallout).toBeHidden();

        // Click the thread row -> opens the thread beside its bot's chat
        const threadRow = page.getByTestId(`inbox-row-chat:${thread.id}`);
        await expect(threadRow).toBeVisible({ timeout: 15_000 });
        await threadRow.click();
        await expect(page.locator('[data-pane="thread"]')).toBeVisible({ timeout: 10_000 });

        // New event arrives while Inbox is open -> list updates live
        axe.cli("task", "add", "--title", "Checkout timeout", "--owner", "bot:scout");
        axe.cliAs(
          { AXE_ACTOR: "bot:scout" },
          "task",
          "escalate",
          "2",
          "--blocked",
          "Should we raise the gateway timeout?",
          "--resolver",
          "owner: decide",
          "--resume",
          "decided",
          "--class",
          "decision",
        );
        const task2Row = page.getByTestId("inbox-row-task:2");
        await expect(task2Row).toBeVisible({ timeout: 15_000 });

        // Another device (CLI) marks task:2 read -> Desktop Inbox stays in step
        axe.cli("inbox", "read", "task:2");
        await expect(task2Row).not.toHaveAttribute("data-unread", "true", { timeout: 15_000 });

        // Esc returns to Bots, draft is still intact
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("chat-rail-scroll")).toBeVisible();
        await expect(composer).toContainText("draft stays safe jk");
      } finally {
        await app.close();
      }
    } finally {
      axe.stop();
    }
  });

  test("older server without inbox capability shows no Inbox switch", async () => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (obj: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (url.pathname === "/healthz") return json({ ok: true });
      if (url.pathname === "/api/version") {
        return json({
          version: "0.19.0",
          protocol: 2,
          min_protocol: 2,
          capabilities: ["chat_ws_user", "chat_ws_topics", "chat_threads"],
        });
      }
      if (url.pathname === "/api/chats") {
        return json({
          chats: [
            {
              id: 1,
              kind: "direct",
              title: "atlas",
              members: [{ principal: "owner" }, { principal: "bot:atlas" }],
              unread: 0,
              last_message_at: new Date().toISOString(),
            },
          ],
        });
      }
      if (url.pathname === "/api/bots") return json([{ name: "atlas", state: "idle", archived: false }]);
      if (url.pathname === "/api/inbox") return json({ error: "not found" }, 404);
      return json({});
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(
          JSON.stringify({
            type: "hello",
            protocol: 2,
            min_protocol: 2,
            capabilities: ["chat_ws_user", "chat_ws_topics", "chat_threads"],
            server_version: "0.19.0",
            principal: "owner",
            last: 0,
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), "axe-old-srv-"));
    const app = await electron.launch({
      args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(dir, "home"),
        DISPLAY: process.env.DISPLAY ?? "",
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        AXE_SERVER: `http://127.0.0.1:${port}`,
        AXE_TOKEN_FILE: join(dir, "no-token"),
        AXE_DESKTOP_USER_DATA: join(dir, "user-data"),
        DO_NOT_TRACK: "1",
      },
    });
    try {
      const page = await app.firstWindow();
      await expect(page.getByTestId("hud")).toBeVisible({ timeout: 30_000 });
      if ((await page.getByTestId("hud").getAttribute("data-form")) !== "full") {
        await page.getByTestId("chrome-chat-layout").click();
      }
      await expect(page.getByTestId("chat-rail")).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("rail-tab-switch")).toHaveCount(0);
    } finally {
      await app.close();
      server.close();
    }
  });
});

test.describe("Desktop Inbox (I-4)", () => {
  test("clear five without opening, undo several steps, read five with E, U unread, new event while archiving, and E in message box", async () => {
    const axe = new LocalAxe();
    await axe.start();
    try {
      axe.cli("bot", "add", "atlas");
      axe.cli("subscription", "set", "--all");
      axe.cli("subscription", "set", "--all-chats");

      // Create 5 escalated tasks so we can test clearing 5 without opening, undoing, and reading 5 with E.
      const titles = [
        "Price list update",
        "Invoice retry rule",
        "Staging deploy gate",
        "Backup schedule check",
        "Weekly digest copy",
      ];
      for (let i = 0; i < titles.length; i++) {
        axe.cli("task", "add", "--title", titles[i]!, "--owner", "bot:atlas");
        axe.cliAs(
          { AXE_ACTOR: "bot:atlas" },
          "task",
          "escalate",
          String(i + 1),
          "--blocked",
          `Question for item ${i + 1}?`,
          "--resolver",
          "owner: decide",
          "--resume",
          "decided",
          "--class",
          "decision",
        );
      }

      // Pair atlas chat so the main area has a writable composer.
      const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "bot:atlas" });

      const app = await electron.launch({
        args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: join(axe.dir, "desktop-home"),
          DISPLAY: process.env.DISPLAY ?? "",
          XAUTHORITY: process.env.XAUTHORITY ?? "",
          AXE_SERVER: axe.url,
          AXE_TOKEN_FILE: join(axe.dir, "no-token"),
          AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"),
          DO_NOT_TRACK: "1",
        },
      });
      try {
        const page = await app.firstWindow();
        await expect(page.getByTestId("hud")).toBeVisible({ timeout: 30_000 });
        const offer = page.getByTestId("notify-offer").getByRole("button", { name: /Not now|Dismiss/i });
        if (await offer.isVisible().catch(() => false)) await offer.click();
        if ((await page.getByTestId("hud").getAttribute("data-form")) !== "full") {
          await page.getByTestId("chrome-chat-layout").click();
        }

        const inboxTab = page.getByTestId("rail-tab-inbox");
        await expect(inboxTab).toBeVisible({ timeout: 20_000 });
        await inboxTab.click();
        await expect(page.getByTestId("inbox-row-task:5")).toBeVisible({ timeout: 15_000 });

        // 1. E in a message box is a letter, never archives.
        const composer = page.locator('[data-pane="primary"] [data-composer-input]').first();
        await page.getByTestId("inbox-rail").click({ position: { x: 8, y: 8 } });
        await page.keyboard.press("j");
        await expect(page.getByTestId("inbox-row-task:5")).toHaveAttribute("data-selected", "true");
        await composer.click();
        await page.keyboard.type("keep e and E");
        await expect(composer).toContainText("keep e and E");
        await expect(page.getByTestId("inbox-row-task:5")).toBeVisible();

        // 2. Clear five without opening: move focus out of composer, press E five times.
        await page.getByTestId("inbox-rail").click({ position: { x: 8, y: 8 } });
        for (let step = 0; step < 5; step++) {
          await page.keyboard.press("e");
          // No preview modal opens when clearing without opening.
          await expect(page.locator("[data-preview-modal]")).toHaveCount(0);
        }
        await expect(page.getByTestId("inbox-empty")).toBeVisible({ timeout: 15_000 });

        // 3. Undo several steps: click Undo on the toast, then Cmd/Ctrl+Z for the rest.
        const undoBtn = page.getByRole("button", { name: "Undo" });
        if (await undoBtn.isVisible().catch(() => false)) {
          await undoBtn.click();
        } else {
          await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
        }
        await expect(page.getByTestId("inbox-row-task:1")).toBeVisible({ timeout: 15_000 });

        const undoKey = process.platform === "darwin" ? "Meta+z" : "Control+z";
        for (let step = 0; step < 4; step++) {
          await page.keyboard.press(undoKey);
        }
        await expect(page.getByTestId("inbox-row-task:5")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("inbox-row-task:4")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("inbox-row-task:3")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("inbox-row-task:2")).toBeVisible({ timeout: 15_000 });

        // 4. Read five with E: 1 click on the first item, then E five times (even while preview has focus).
        await page.getByTestId("inbox-row-task:5").click();
        await expect(page.locator('[data-testid^="task-escalation-"]').first()).toContainText("Question for item 5?", {
          timeout: 15_000,
        });
        for (const expectedNum of [4, 3, 2, 1]) {
          await page.keyboard.press("e");
          await expect(page.locator('[data-testid^="task-escalation-"]').first()).toContainText(
            `Question for item ${expectedNum}?`,
            { timeout: 15_000 },
          );
        }
        // 5th E clears the last item and closes the preview.
        await page.keyboard.press("e");
        await expect(page.locator("[data-preview-modal]")).toHaveCount(0, { timeout: 10_000 });
        await expect(page.getByTestId("inbox-empty")).toBeVisible({ timeout: 15_000 });

        // 5. Archived view: open Archived, bring task:5 back to Inbox.
        await page.getByTestId("inbox-archived-toggle").click();
        await expect(page.getByTestId("inbox-archived-list")).toBeVisible({ timeout: 15_000 });
        const archRow = page.getByTestId("inbox-row-task:5");
        await expect(archRow).toBeVisible();
        await archRow.hover();
        await page.getByTestId("inbox-unarchive-task:5").click();
        await expect(page.getByTestId("inbox-row-task:5")).toHaveCount(0, { timeout: 10_000 });
        await page.getByTestId("inbox-archived-back").click();
        await expect(page.getByTestId("inbox-row-task:5")).toBeVisible({ timeout: 15_000 });

        // 6. U marks unread and closes the preview.
        await page.getByTestId("inbox-row-task:5").click();
        await expect(page.locator("[data-preview-modal]")).toBeVisible({ timeout: 15_000 });
        await page.keyboard.press("u");
        await expect(page.locator("[data-preview-modal]")).toHaveCount(0, { timeout: 10_000 });
        await expect(page.getByTestId("inbox-row-task:5")).toHaveAttribute("data-unread", "true", { timeout: 10_000 });

        // 7. Archive while a new event arrives on the same group: the group comes back with the new event.
        axe.cliAs({ AXE_ACTOR: "bot:atlas" }, "chat", "send", String(chat.id), "First update from atlas");
        const chatRow = page.getByTestId(`inbox-row-chat:${chat.id}`);
        await expect(chatRow).toBeVisible({ timeout: 15_000 });
        await chatRow.hover();
        await page.getByTestId(`inbox-archive-chat:${chat.id}`).click();
        axe.cliAs({ AXE_ACTOR: "bot:atlas" }, "chat", "send", String(chat.id), "Second update right after archive");
        await expect(chatRow).toBeVisible({ timeout: 15_000 });
        await expect(chatRow).toContainText("Second update right after archive", { timeout: 15_000 });
      } finally {
        await app.close();
      }
    } finally {
      axe.stop();
    }
  });

  test("refused archive action rolls back optimistically and shows an error", async () => {
    const now = new Date().toISOString();
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const json = (obj: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (url.pathname === "/healthz") return json({ ok: true });
      if (url.pathname === "/api/version") {
        return json({
          version: "0.20.0",
          protocol: 2,
          min_protocol: 2,
          capabilities: ["chat_ws_user", "chat_ws_topics", "chat_threads", "inbox"],
        });
      }
      if (url.pathname === "/api/chats") {
        return json({
          chats: [
            {
              id: 1,
              kind: "direct",
              title: "atlas",
              members: [{ principal: "owner" }, { principal: "bot:atlas" }],
              unread: 0,
              last_message_at: now,
            },
          ],
        });
      }
      if (url.pathname === "/api/bots") return json([{ name: "atlas", state: "idle", archived: false }]);
      if (url.pathname === "/api/inbox" && req.method === "GET") {
        return json({
          count: 1,
          next: null,
          groups: [
            {
              group: "task:99",
              kind: "task",
              name: "Refused archive task",
              new: 1,
              state: "escalated",
              waiting: true,
              more: false,
              events: [
                {
                  id: 501,
                  principal: "owner",
                  kind: "task.escalated",
                  origin_channel: "",
                  source_ref: "task:99",
                  title: "Refused archive task",
                  body: "Should this retry?",
                  severity: "high",
                  data: { task_id: 99, question: "Should this retry?" },
                  created_at: now,
                  read_at: null,
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === "/api/inbox/archive" && req.method === "POST") {
        return json({ error: "server unavailable" }, 503);
      }
      return json({});
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(
          JSON.stringify({
            type: "hello",
            protocol: 2,
            min_protocol: 2,
            capabilities: ["chat_ws_user", "chat_ws_topics", "chat_threads", "inbox"],
            server_version: "0.20.0",
            principal: "owner",
            last: 0,
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), "axe-refuse-srv-"));
    const app = await electron.launch({
      args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(dir, "home"),
        DISPLAY: process.env.DISPLAY ?? "",
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        AXE_SERVER: `http://127.0.0.1:${port}`,
        AXE_TOKEN_FILE: join(dir, "no-token"),
        AXE_DESKTOP_USER_DATA: join(dir, "user-data"),
        DO_NOT_TRACK: "1",
      },
    });
    try {
      const page = await app.firstWindow();
      await expect(page.getByTestId("hud")).toBeVisible({ timeout: 30_000 });
      if ((await page.getByTestId("hud").getAttribute("data-form")) !== "full") {
        await page.getByTestId("chrome-chat-layout").click();
      }
      await page.getByTestId("rail-tab-inbox").click();
      const row = page.getByTestId("inbox-row-task:99");
      await expect(row).toBeVisible({ timeout: 15_000 });

      await row.hover();
      await page.getByTestId("inbox-archive-task:99").click();

      // Error toast appears and the row is put back after server refusal.
      await expect(page.getByText(/Could not archive Refused archive task/i).first()).toBeVisible({ timeout: 10_000 });
      await expect(row).toBeVisible({ timeout: 10_000 });
    } finally {
      await app.close();
      server.close();
    }
  });
});

test.describe("Desktop Inbox stacks (I-5)", () => {
  test("unfold, fold in mid-motion, 40 events, live event while unfolded, task Events tab, and jump to unloaded old chat message", async () => {
    const axe = new LocalAxe();
    await axe.start();
    try {
      axe.cli("bot", "add", "atlas");
      axe.cli("bot", "add", "scout");
      axe.cli("bot", "add", "harbor");
      axe.cli("subscription", "set", "--all", "--events", "blocked,escalated,done");
      axe.cli("subscription", "set", "--all-chats");

      // Pair atlas chat so the window can focus it last, leaving scout & harbor unread
      const atlasChat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "bot:atlas" });

      // 1. Task with 2 events (escalated + blocked) -> depth 1 stack, clicking an event opens Events tab
      axe.cli("task", "add", "--title", "January price list", "--owner", "bot:scout");
      axe.cliAs({ AXE_ACTOR: "bot:scout" }, "task", "set", "1", "--state", "blocked", "--note", "Waiting on ledger numbers");
      axe.cliAs(
        { AXE_ACTOR: "bot:scout" },
        "task",
        "escalate",
        "1",
        "--blocked",
        "Should schools keep the old rate?",
        "--resolver",
        "owner: decide",
        "--resume",
        "decided",
        "--class",
        "decision",
      );

      // 2. Chat with 40 unread events from bot:scout -> newest 5 + "35 more", 20 at a time
      const scoutChat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "bot:scout" });
      for (let i = 1; i <= 40; i++) {
        axe.cliAs({ AXE_ACTOR: "bot:scout" }, "chat", "send", String(scoutChat.id), `Ticket update #${i}`);
      }

      // 3. Chat with an old unread message beyond DEFAULT_HISTORY_LIMIT (100) so it is not loaded yet
      const harborChat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "bot:harbor" });
      axe.cliAs({ AXE_ACTOR: "bot:harbor" }, "chat", "send", String(harborChat.id), "Old unloaded milestone message");
      const harborMsgs = await axe.api<{ messages: { id: number; text: string }[] }>("GET", `/api/chats/${harborChat.id}/messages?limit=10`);
      const oldMsg = harborMsgs.messages.find((m) => m.text.includes("Old unloaded milestone message"))!;
      // Post 110 owner messages so oldMsg falls past the initial 100-message page without adding owner inbox rows
      for (let i = 1; i <= 110; i++) {
        await axe.api("POST", `/api/chats/${harborChat.id}/messages`, {
          text: `Spacer note ${i}`,
          client: "headless_cli",
        });
      }
      axe.cliAs({ AXE_ACTOR: "bot:harbor" }, "chat", "send", String(harborChat.id), "Latest harbor check-in");
      // Make atlas the most recently active chat so Electron opens on atlas, keeping task:1, scout & harbor unread
      await axe.api("POST", `/api/chats/${atlasChat.id}/messages`, { text: "Starting here", client: "headless_cli" });

      const app = await electron.launch({
        args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: join(axe.dir, "desktop-home"),
          DISPLAY: process.env.DISPLAY ?? "",
          XAUTHORITY: process.env.XAUTHORITY ?? "",
          AXE_SERVER: axe.url,
          AXE_TOKEN_FILE: join(axe.dir, "no-token"),
          AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"),
          DO_NOT_TRACK: "1",
        },
      });
      try {
        const page = await app.firstWindow();
        await expect(page.getByTestId("hud")).toBeVisible({ timeout: 30_000 });
        const offer = page.getByTestId("notify-offer").getByRole("button", { name: /Not now|Dismiss/i });
        if (await offer.isVisible().catch(() => false)) await offer.click();
        if ((await page.getByTestId("hud").getAttribute("data-form")) !== "full") {
          await page.getByTestId("chrome-chat-layout").click();
        }

        const inboxTab = page.getByTestId("rail-tab-inbox");
        await expect(inboxTab).toBeVisible({ timeout: 20_000 });
        await inboxTab.click();
        await expect(page.getByTestId("inbox-rail")).toBeVisible();

        const scoutGroup = `chat:${scoutChat.id}`;
        const harborGroup = `chat:${harborChat.id}`;
        const scoutToggle = page.getByTestId(`inbox-stack-toggle-${scoutGroup}`);
        const scoutPill = page.getByTestId(`inbox-stack-pill-${scoutGroup}`);
        await expect(scoutToggle).toBeVisible({ timeout: 15_000 });
        await expect(scoutToggle).toHaveAttribute("data-stack-depth", "2");
        await expect(scoutPill).toContainText("40");

        // Unfold then immediately fold in mid-motion (~40ms) -> cleanly folds without getting stuck
        await scoutPill.click();
        await expect(page.getByTestId(`inbox-stack-drawer-${scoutGroup}`)).toBeVisible();
        await page.waitForTimeout(40);
        await scoutPill.click();
        await expect(page.getByTestId(`inbox-stack-drawer-${scoutGroup}`)).toBeHidden({ timeout: 5_000 });
        // Unfolding/folding marks nothing read
        await expect(page.getByTestId("rail-inbox-count")).toHaveText("3");

        // Unfold again via icon stack trigger -> newest 5 + "35 more"
        await scoutToggle.click();
        const scoutEvents = page.getByTestId(`inbox-stack-events-${scoutGroup}`);
        await expect(scoutEvents.locator("li")).toHaveCount(5);
        await expect(scoutEvents.locator("li").first()).toContainText("Ticket update #40");
        const moreBtn = page.getByTestId(`inbox-stack-more-${scoutGroup}`);
        await expect(moreBtn).toHaveText("35 more");

        // Load 20 more -> 25 shown + "15 more"
        await moreBtn.click();
        await expect(scoutEvents.locator("li")).toHaveCount(25, { timeout: 10_000 });
        await expect(moreBtn).toHaveText("15 more");

        // Load remaining 15 -> 40 shown, "more" gone
        await moreBtn.click();
        await expect(scoutEvents.locator("li")).toHaveCount(40, { timeout: 10_000 });
        await expect(moreBtn).toBeHidden();

        // New event arrives while unfolded -> appears at the top without collapsing or losing loaded events
        axe.cliAs({ AXE_ACTOR: "bot:scout" }, "chat", "send", String(scoutChat.id), "Live update #41 while unfolded");
        await expect(scoutEvents.locator("li").first()).toContainText("Live update #41 while unfolded", { timeout: 15_000 });
        await expect(scoutEvents.locator("li")).toHaveCount(41);

        // Left arrow folds the highlighted stack; Right arrow unfolds it again
        await page.keyboard.press("ArrowLeft");
        await expect(page.getByTestId(`inbox-stack-drawer-${scoutGroup}`)).toBeHidden({ timeout: 5_000 });
        await page.keyboard.press("ArrowRight");
        await expect(page.getByTestId(`inbox-stack-events-${scoutGroup}`)).toBeVisible({ timeout: 5_000 });

        // Unfold task:1 and click an event -> opens task preview directly on its Events tab
        await page.getByTestId("inbox-stack-pill-task:1").click();
        const taskEventsList = page.getByTestId("inbox-stack-events-task:1");
        await expect(taskEventsList).toBeVisible();
        await taskEventsList.locator("button").first().click();
        await expect(page.getByRole("tab", { name: /^Events/i })).toHaveAttribute("aria-selected", "true", { timeout: 10_000 });
        await page.keyboard.press("Escape");

        // Unfold harbor chat stack and click the old unloaded message -> loads history, scrolls to it, and flashes it
        await page.getByTestId(`inbox-stack-pill-${harborGroup}`).click();
        const harborEvents = page.getByTestId(`inbox-stack-events-${harborGroup}`);
        await expect(harborEvents).toBeVisible();
        await harborEvents.getByRole("button", { name: /Old unloaded milestone message/i }).click();
        const jumpedMsg = page.locator(`[data-message-id="${oldMsg.id}"]`);
        await expect(jumpedMsg).toBeVisible({ timeout: 15_000 });
        await expect(jumpedMsg).toContainText("Old unloaded milestone message");
      } finally {
        await app.close();
      }
    } finally {
      await axe.stop();
    }
  });
});


test.describe("Desktop Inbox (I-7)", () => {
  test("side chat switch with scroll & draft, unified switch/menu bar/Dock numbers, Cmd+K, RC, and banners", async () => {
    const axe = new LocalAxe();
    await axe.start();
    try {
      axe.cli("bot", "add", "atlas");
      axe.cli("bot", "add", "harbor");
      axe.cli("subscription", "set", "--all");
      axe.cli("subscription", "set", "--all-chats");

      // Create an escalated task (1 thing)
      axe.cli("task", "add", "--title", "January price list", "--owner", "bot:atlas");
      axe.cliAs(
        { AXE_ACTOR: "bot:atlas" },
        "task",
        "escalate",
        "1",
        "--blocked",
        "Should schools keep the old rate?",
        "--resolver",
        "owner: decide",
        "--resume",
        "decided",
        "--class",
        "decision",
      );

      // Pair harbor first (3 unread bot messages = 1 thing!), then atlas (25 owner messages so atlas opens by default and is scrollable)
      const harborChat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "bot:harbor" });
      axe.cliAs({ AXE_ACTOR: "bot:harbor" }, "chat", "send", String(harborChat.id), "First message from harbor");
      axe.cliAs({ AXE_ACTOR: "bot:harbor" }, "chat", "send", String(harborChat.id), "Second message from harbor");
      axe.cliAs({ AXE_ACTOR: "bot:harbor" }, "chat", "send", String(harborChat.id), "Third message from harbor");

      const atlasChat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "bot:atlas" });
      for (let i = 1; i <= 25; i++) {
        await axe.api("POST", `/api/chats/${atlasChat.id}/messages`, {
          text: `History line ${i} — keeping the chat scrollable for side-chat spot check.`,
          client: "headless_cli",
        });
      }

      const app = await electron.launch({
        args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: join(axe.dir, "desktop-home"),
          DISPLAY: process.env.DISPLAY ?? "",
          XAUTHORITY: process.env.XAUTHORITY ?? "",
          AXE_SERVER: axe.url,
          AXE_TOKEN_FILE: join(axe.dir, "no-token"),
          AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"),
          AXE_DESKTOP_TRAY: "1",
          AXE_DESKTOP_TEST_HOOKS: "1",
          DO_NOT_TRACK: "1",
        },
      });
      try {
        const page = await app.firstWindow();
        await expect(page.getByTestId("hud")).toBeVisible({ timeout: 30_000 });
        const offer = page.getByTestId("notify-offer").getByRole("button", { name: /Not now|Dismiss/i });
        if (await offer.isVisible().catch(() => false)) await offer.click();

        // Ensure Side chat mode
        if ((await page.getByTestId("hud").getAttribute("data-form")) !== "side") {
          await page.getByTestId("chrome-chat-layout").click();
        }
        await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");

        // 1. Compare all three numbers in one test: switch, menu bar, Dock
        // 3 messages from harbor (1 thing) + 1 escalated task (1 thing) = 2 things (NOT 4 messages!)
        await expect(page.getByTestId("rail-inbox-count")).toHaveText("2", { timeout: 20_000 });
        await expect
          .poll(
            () =>
              app.evaluate(() => {
                const h = (globalThis as { __axeDesktop?: { tray?: { currentTitle: string; items(): { id: string; label: string }[] }; badgeCount?: number } }).__axeDesktop;
                const unreadItem = h?.tray?.items().find((i) => i.id === "unread")?.label ?? "";
                return { trayTitle: h?.tray?.currentTitle ?? "", unreadItem, dockBadge: h?.badgeCount ?? -1 };
              }),
            { timeout: 15_000 },
          )
          .toEqual({ trayTitle: "2", unreadItem: "Inbox · 2 new", dockBadge: 2 });

        // 2. Side chat: scroll to a specific spot & type a draft -> switch to Inbox -> back to Bots preserves both
        const composer = page.locator('[data-pane="primary"] [data-composer-input]').first();
        await expect(composer).toBeVisible({ timeout: 15_000 });
        await composer.click();
        await page.keyboard.type("side draft stays intact");

        // Wait for history messages to render so the message lane is scrollable
        await expect(page.locator('[data-pane="primary"] [role="log"]')).toContainText("History line 25", { timeout: 10_000 });
        const scrollBefore = await page.evaluate(() => {
          const lane = document.querySelector<HTMLElement>('[data-pane="primary"] [role="log"]');
          if (!lane) return -1;
          lane.scrollTop = 120;
          return lane.scrollTop;
        });
        expect(scrollBefore).toBeGreaterThan(0);

        // Switch to Inbox via Side chat header switch
        await page.getByTestId("rail-tab-inbox").click();
        await expect(page.getByTestId("inbox-rail")).toBeVisible({ timeout: 10_000 });
        await expect(page.getByTestId("inbox-row-task:1")).toBeVisible();

        // Switch back to Bots -> exact same chat, scroll spot, and draft
        await page.getByTestId("rail-tab-bots").click();
        await expect(page.getByTestId("inbox-rail")).toBeHidden();
        await expect(composer).toContainText("side draft stays intact");
        const scrollAfter = await page.evaluate(() => {
          const lane = document.querySelector<HTMLElement>('[data-pane="primary"] [role="log"]');
          return lane ? lane.scrollTop : -1;
        });
        expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThanOrEqual(4);

        // 3. Cmd+K "Inbox" works from Side chat AND with chat hidden
        const mod = process.platform === "darwin" ? "Meta" : "Control";
        await page.keyboard.press(`${mod}+k`);
        const cmdkInput = page.getByPlaceholder(/Search/i);
        await expect(cmdkInput).toBeVisible();
        await cmdkInput.fill("inbox");
        await page.getByRole("option", { name: /Inbox/i }).click();
        await expect(page.getByTestId("inbox-rail")).toBeVisible({ timeout: 10_000 });

        // Return to Bots, then hide chat (Cmd+B / Ctrl+B), then open Inbox via Cmd+K
        await page.getByTestId("rail-tab-bots").click();
        await page.keyboard.press(`${mod}+b`);
        await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "hidden");
        await page.keyboard.press(`${mod}+k`);
        await expect(cmdkInput).toBeVisible();
        await cmdkInput.fill("inbox");
        await page.getByRole("option", { name: /Inbox/i }).click();
        await expect(page.getByTestId("hud")).not.toHaveAttribute("data-form", "hidden");
        await expect(page.getByTestId("inbox-rail")).toBeVisible({ timeout: 10_000 });

        // 4. Remote control: inbox.state, inbox.open (unread until owner uses window), inbox.close
        await expect.poll(() => axe.cli("rc", "list"), { timeout: 15_000 }).toContain("connected");
        const stateOut = axe.cli("rc", "show", "inbox.state", "--json");
        const stateJson = JSON.parse(stateOut) as { state: { "inbox.state": { open: boolean; count: number } } };
        expect(stateJson.state["inbox.state"].open).toBe(true);
        expect(stateJson.state["inbox.state"].count).toBe(2);

        // Close via RC
        axe.cli("rc", "do", "inbox.close");
        await expect(page.getByTestId("inbox-rail")).toBeHidden({ timeout: 10_000 });

        // Open task:1 via RC -> preview opens, but task:1 stays UNREAD until the owner interacts with the window!
        axe.cli("rc", "do", "inbox.open", "group=task:1");
        const escCallout = page.locator('[data-testid^="task-escalation-"]').first();
        await expect(escCallout).toBeVisible({ timeout: 15_000 });
        await page.waitForTimeout(400);
        // Count is STILL 2 across switch, menu bar, and Dock
        await expect(page.getByTestId("rail-inbox-count")).toHaveText("2");

        // Owner uses the window (clicks the preview) -> task:1 turns read, all 3 numbers drop to 1!
        await escCallout.click();
        await expect(page.getByTestId("rail-inbox-count")).toHaveText("1", { timeout: 15_000 });
        await expect
          .poll(
            () =>
              app.evaluate(() => {
                const h = (globalThis as { __axeDesktop?: { tray?: { currentTitle: string }; badgeCount?: number } }).__axeDesktop;
                return { trayTitle: h?.tray?.currentTitle ?? "", dockBadge: h?.badgeCount ?? -1 };
              }),
            { timeout: 15_000 },
          )
          .toEqual({ trayTitle: "1", dockBadge: 1 });
        await page.keyboard.press("Escape");

        // 5. Banner click: opens target as today without hijacking panel AND marks the Inbox row read
        await page.getByTestId("rail-tab-bots").click();
        await expect(page.getByTestId("inbox-rail")).toBeHidden();
        const unreadNotifs = await axe.api<{ notifications: { id: number; source_ref: string }[] }>("GET", "/api/notifications?unread=1");
        const harborNotif = unreadNotifs.notifications.find((n) => n.source_ref.startsWith(`chat:${harborChat.id}:`));
        expect(harborNotif).toBeTruthy();
        await app.evaluate((_, id) => {
          const h = (globalThis as { __axeDesktop?: { notifications?: { open(n: number): void } } }).__axeDesktop;
          h?.notifications?.open(id);
        }, harborNotif!.id);

        // Panel stays on Bots (banner does not switch to Inbox), harbor chat opens, and Inbox count drops to 0!
        await expect(page.getByTestId("inbox-rail")).toBeHidden();
        await expect(page.getByTestId("rail-inbox-count")).toBeHidden({ timeout: 15_000 });
        await expect
          .poll(
            () =>
              app.evaluate(() => {
                const h = (globalThis as { __axeDesktop?: { tray?: { currentTitle: string }; badgeCount?: number } }).__axeDesktop;
                return { trayTitle: h?.tray?.currentTitle ?? "", dockBadge: h?.badgeCount ?? -1 };
              }),
            { timeout: 15_000 },
          )
          .toEqual({ trayTitle: "", dockBadge: 0 });
      } finally {
        await app.close();
      }
    } finally {
      axe.stop();
    }
  });
});
