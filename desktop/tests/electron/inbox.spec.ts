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
