import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import { tasks, serverVersion, taskListAnswer } from "./fixtures";

// A browser allows six HTTP/1.1 connections per host, and each change stream
// holds one open. With a stream per tab the seventh axe tab never loaded
// (owner #6011, task 2301): the tabs share one stream now. This API server is
// real (not `page.route`), so the streams really hold connections.
test("seven tabs load and follow changes over one shared stream", async ({ context }) => {
  const streams = new Set<ServerResponse>();
  let maxStreams = 0;
  let taskReads = 0;
  const api = createServer((req, res) => {
    const path = new URL(req.url || "/", "http://x").pathname;
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (path === "/api/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('retry: 3000\n\nevent: change\ndata: {"seq":1}\n\n');
      streams.add(res);
      maxStreams = Math.max(maxStreams, streams.size);
      res.on("close", () => streams.delete(res));
      return;
    }
    if (path === "/api/tasks") taskReads++;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        path === "/api/tasks"
          ? taskListAnswer(new URL(req.url || "/", "http://x"), tasks)
          : path === "/api/version" ? serverVersion : [],
      ),
    );
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const server = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    const pages = [];
    for (let i = 0; i < 7; i++) {
      const page = await context.newPage();
      await page.goto(`/tasks?state=all&server=${encodeURIComponent(server)}`);
      await expect(page.locator("#list-pane tbody tr").first()).toBeVisible({
        timeout: 10_000,
      });
      pages.push(page);
    }
    for (const page of pages)
      await expect(page.getByText("Live · SSE")).toBeVisible({ timeout: 10_000 });
    expect(streams.size).toBe(1);
    expect(maxStreams).toBeLessThanOrEqual(2);
    // One change on the shared stream reloads every tab.
    const before = taskReads;
    for (const s of streams) s.write('event: change\ndata: {"seq":2}\n\n');
    await expect.poll(() => taskReads - before).toBeGreaterThanOrEqual(7);
    // An eighth tab still loads.
    const eighth = await context.newPage();
    await eighth.goto(`/tasks?state=all&server=${encodeURIComponent(server)}`);
    await expect(eighth.locator("#list-pane tbody tr").first()).toBeVisible({
      timeout: 10_000,
    });
  } finally {
    for (const s of streams) s.destroy();
    api.closeAllConnections();
    await new Promise((r) => api.close(r));
  }
});
