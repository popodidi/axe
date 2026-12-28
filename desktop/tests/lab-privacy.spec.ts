/**
 * What Axe sends, in a real browser: the setup's line, the Usage question
 * with its two equal answers, the Privacy page, the report dialog and an
 * agent's report in a chat, in light and dark, wide and narrow.
 * PRIVACY_SHOTS=<folder> writes a picture of each.
 */
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { MockApi } from "../src/test/mock-api";
import { DRAFT_TYPE } from "../src/shared/privacy";

type Lab = { lab: { api: MockApi } };
const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));

/** A picture for the 2D canvas of the page: what the report's screenshot looks like. */
const window1 = () => {
  const c = Object.assign(document.createElement("canvas"), { width: 1280, height: 800 });
  const g = c.getContext("2d")!;
  for (const [fill, x, y, w, h] of [["#1b1b1b", 0, 0, 1280, 800], ["#262626", 16, 48, 850, 736], ["#202020", 882, 48, 382, 736], ["#8a8a8a", 900, 80, 260, 12], ["#6a6a6a", 900, 104, 310, 12]] as const) {
    g.fillStyle = fill;
    g.fillRect(x, y, w, h);
  }
  return c.toDataURL("image/png");
};

for (const scheme of ["light", "dark"] as const) {
  test.describe(scheme, () => {
    test.beforeEach(({ page }) => page.emulateMedia({ colorScheme: scheme }));
    const shot = async (page: Page, name: string) => {
      await settled(page);
      if (process.env.PRIVACY_SHOTS) await page.screenshot({ path: join(process.env.PRIVACY_SHOTS, `${name}-${scheme}.png`) });
    };
    /** Nothing sticks out of the dialog, and it fits the window. */
    const fits = async (page: Page, name: string) => {
      const d = page.getByRole("dialog", { name });
      const box = (await d.boundingBox())!;
      const size = page.viewportSize()!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
      expect(box.y + box.height).toBeLessThanOrEqual(size.height);
      expect(await d.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    };

    test("the setup's line", async ({ page }) => {
      await page.goto("/?state=first&privacy=1");
      await page.getByRole("button", { name: /^Claude/ }).click();
      await page.getByTestId("setup-notice").waitFor();
      await shot(page, "setup");
      await page.getByTestId("setup-notice").getByRole("button", { name: "Change" }).click();
      await expect(page.getByRole("dialog", { name: "Settings" }).getByRole("switch", { name: "Usage" })).toBeVisible();
    });

    test("the question", async ({ page }) => {
      await page.clock.install();
      await page.goto("/?privacy=1");
      await page.getByTestId("hud-card").waitFor();
      const d = page.getByRole("dialog", { name: "Help make Axe better?" });
      await page.clock.runFor(9000);
      await expect(d).toHaveCount(0);
      await page.clock.runFor(4000);
      await d.waitFor();
      await page.clock.runFor(1000);
      const [yes, no] = await Promise.all(["Share usage", "No thanks"].map(async (name) => (await d.getByRole("button", { name }).boundingBox())!));
      expect(yes.width).toBe(no.width);
      expect(yes.height).toBe(no.height);
      expect(yes.y).toBe(no.y);
      await page.keyboard.press("Enter");
      await expect(d).toBeVisible();
      await fits(page, "Help make Axe better?");
      await shot(page, "question");
      await page.setViewportSize({ width: 760, height: 560 });
      await fits(page, "Help make Axe better?");
    });

    test("only the notice", async ({ page }) => {
      await page.goto("/?privacy=basic");
      await page.getByTestId("privacy-notice").waitFor();
      await shot(page, "notice");
    });

    test("the Privacy page", async ({ page }) => {
      await page.goto("/?privacy=1");
      await page.getByTestId("hud-card").waitFor();
      await page.evaluate(() => {
        const { api } = (window as unknown as Lab).lab;
        const at = Math.floor(Date.now() / 1000) - 3600;
        const base = { at, by: null, agent: false, openedAt: null };
        api.privacyState = { ...api.privacyState, notice: false, question: null, usage: true, lastSent: at };
        api.keptReports = [
          { ...base, code: "AX-7K2M", title: "The chat pane stays empty after a restart", openedAt: at },
          { ...base, code: "AX-Q4TD", title: "Chat is slow" },
          { ...base, code: "AX-9HWB", title: "A task never leaves the queue", agent: true, by: "cos" },
          { ...base, code: "AX-L3NG", title: "After I moved the window to the second display, the chat pane stayed empty and n…", openedAt: at },
          { ...base, code: "AX-W2DE", title: "https://example.com/a-very-long-address-without-any-space/that-never-breaks/ind…", agent: true, by: "a-bot-with-a-long-name" },
        ];
        api.reportParts.activity = Array.from({ length: 60 }, (_, i) => `2026-12-24 09:${String(i).padStart(2, "0")}:12 desktop pane count=${i + 1} ms=${i * 31} pane=${["chat", "task", "doc"][i % 3]} change=opened`).reverse();
      });
      await page.getByRole("button", { name: /^Profile: / }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      const d = page.getByRole("dialog", { name: "Settings" });
      await d.getByRole("button", { name: "Privacy", exact: true }).click();
      await d.getByText("AX-9HWB").waitFor();
      await shot(page, "privacy");
      await d.getByRole("button", { name: "Report a problem…" }).scrollIntoViewIfNeeded();
      await shot(page, "privacy-reports");
      // Also at the smallest window: the code whole, the buttons one group, each switch on its title's line.
      for (const size of [{ width: 1440, height: 900 }, { width: 560, height: 480 }]) {
        await page.setViewportSize(size);
        await settled(page);
        await fits(page, "Settings");
        for (const code of ["AX-7K2M", "AX-Q4TD", "AX-9HWB", "AX-L3NG", "AX-W2DE"]) {
          const at = d.getByText(code);
          expect((await at.boundingBox())!.height).toBeLessThan(20);
          const row = d.locator('[class*="row"]').filter({ has: page.getByText(code) });
          const tops = await row.getByRole("button").evaluateAll((all) => all.map((b) => b.getBoundingClientRect().top));
          expect(tops.length).toBeGreaterThan(1);
          expect(new Set(tops).size).toBe(1);
          expect(await row.evaluate((e) => e.firstElementChild!.scrollWidth - e.firstElementChild!.clientWidth)).toBeLessThanOrEqual(1);
        }
        // The words of the buttons, the switches and "Last sent" end on one line, and the buttons stay in the card.
        const edges = await d.getByRole("region", { name: /^(What Axe sends|Problem reports)$/ }).evaluateAll((cards) =>
          cards.flatMap((card) => {
            const inside = card.getBoundingClientRect().right;
            return [...card.querySelectorAll(':scope > [class*="ow"] > :last-child')].map((cell) => {
              const last = cell.lastElementChild ?? cell;
              const words = document.createRange();
              words.selectNodeContents(last);
              const box = last.getBoundingClientRect().right;
              const plain = last.matches("input") || last.getAttribute("data-control") === "report-problem";
              return { end: plain ? box : words.getBoundingClientRect().right, box, inside };
            });
          }),
        );
        expect(edges.length).toBeGreaterThan(9);
        for (const e of edges) {
          expect(Math.abs(e.end - edges[0].end)).toBeLessThanOrEqual(1);
          expect(e.box).toBeLessThan(e.inside);
        }
        for (const name of ["Version check and crash reports", "Usage"]) {
          const [title, control] = await Promise.all([d.getByText(name, { exact: true }), d.getByRole("switch", { name })].map(async (l) => (await l.boundingBox())!));
          expect(Math.abs(title.y + title.height / 2 - control.y - control.height / 2)).toBeLessThanOrEqual(1);
        }
        await shot(page, `privacy-reports-${size.width}`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await d.getByRole("button", { name: "View" }).first().click();
      await page.getByRole("dialog", { name: "Recorded on this Mac" }).waitFor();
      await fits(page, "Recorded on this Mac");
      await shot(page, "recorded");
    });

    test("without an address", async ({ page }) => {
      await page.goto("/");
      await page.getByTestId("hud-card").waitFor();
      await page.getByRole("button", { name: /^Profile: / }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      const d = page.getByRole("dialog", { name: "Settings" });
      await d.getByRole("button", { name: "Privacy", exact: true }).click();
      await d.getByTestId("privacy-blocked").waitFor();
      await shot(page, "privacy-no-address");
    });

    test("the report of a person, up to the issue", async ({ page }) => {
      await page.goto("/");
      await page.getByTestId("hud-card").waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("combobox").fill("report a prob");
      await page.getByText("Report a problem", { exact: true }).waitFor();
      await shot(page, "report-search");
      await page.keyboard.press("Escape");
      const picture = await page.evaluate(window1);
      await page.evaluate((screenshot) => {
        const { api } = (window as unknown as Lab).lab;
        api.reportParts = { ...api.reportParts, screenshot, activity: Array.from({ length: 128 }, (_, i) => `2026-12-24 09:12:${String(i % 60).padStart(2, "0")} desktop pane count=1 pane=chat change=opened`) };
        api.menuReport();
      }, picture);
      const d = page.getByRole("dialog", { name: "Report a problem" });
      await d.waitFor();
      await shot(page, "report-start");
      await d.getByRole("textbox").fill("The chat pane stays empty after a restart. I waited a minute and opened it again.");
      await shot(page, "report-person");
      await d.getByRole("checkbox", { name: /Error messages/ }).check();
      await expect(d.getByTestId("report-apart")).toHaveCount(0);
      for (const part of ["last hour of the log", "error messages", "screenshot of this window"]) await d.getByRole("button", { name: `View ${part}` }).click();
      await shot(page, "report-parts");
      for (const part of ["last hour of the log", "error messages", "screenshot of this window"]) await d.getByRole("button", { name: `Hide ${part}` }).click();
      await d.getByRole("checkbox", { name: /Last hour/ }).check();
      await d.getByRole("checkbox", { name: /Screenshot/ }).check();
      await expect(d.getByTestId("report-apart")).toContainText("the log and the screenshot");
      await shot(page, "report-long");
      // The buttons stay on one line, also in the smallest window.
      for (const size of [{ width: 760, height: 560 }, { width: 560, height: 480 }, { width: 1440, height: 900 }]) {
        await page.setViewportSize(size);
        await settled(page);
        await fits(page, "Report a problem");
        const tops = await Promise.all(["Cancel", "Keep as draft", "Copy", "Open GitHub issue"].map(async (name) => (await d.getByRole("button", { name, exact: true }).boundingBox())!.y));
        expect(new Set(tops).size).toBe(1);
      }
      await page.evaluate(() => void ((window as unknown as Lab).lab.api.issueFiles = ["last-hour.log"]));
      await d.getByRole("button", { name: "Open GitHub issue" }).click();
      const done = page.getByRole("dialog", { name: "Finish on GitHub" });
      await done.waitFor();
      await fits(page, "Finish on GitHub");
      await shot(page, "report-opened-files");
      await done.getByRole("button", { name: "Done" }).click();
      // One with the words and the version only: nothing to drag.
      await page.evaluate(() => {
        const { api } = (window as unknown as Lab).lab;
        api.issueFiles = [];
        api.menuReport();
      });
      await d.getByRole("textbox").fill("Search finds no task by its number.");
      await d.getByRole("button", { name: "Open GitHub issue" }).click();
      await done.waitFor();
      await shot(page, "report-opened");
      await done.getByRole("button", { name: "Done" }).click();
      await page.evaluate(() => (window as unknown as Lab).lab.api.menuReport());
      await d.getByRole("textbox").fill("Search finds no task by its number.");
      await d.getByRole("button", { name: "Keep as draft" }).click();
      await page.getByText("Kept as a draft: AX-7K2M").waitFor();
      await shot(page, "report-draft");
    });

    test("the report of an agent", async ({ page }) => {
      await page.goto("/?privacy=1");
      await page.getByTestId("hud-card").waitFor();
      await page.evaluate((mime) => {
        const { api } = (window as unknown as Lab).lab;
        api.privacyState = { ...api.privacyState, notice: false, question: null };
        api.reportParts = {
          ...api.reportParts,
          agent: true,
          text: "The task list stays empty for about 20 seconds after the server restarts. It happened 3 times in the last hour.",
          errors: ["TypeError: Cannot read properties of undefined (reading 'panes')\n    at restore ([path hidden]:41:9)", "Error: 503 from [name hidden]: the server is starting"],
        };
        api.say(1, "bot:cos", "I prepared a problem report about Axe. Review it, then open it as a GitHub issue. Nothing is public until you submit it there.", { attachments: [{ sha256: "b".repeat(64), name: "problem-report.json", mime, size: 90 }] });
      }, DRAFT_TYPE);
      const card = page.getByTestId("report-card");
      await card.waitFor();
      await shot(page, "agent-card");
      await card.getByRole("button", { name: "Review" }).click();
      const d = page.getByRole("dialog", { name: "Report a problem" });
      await d.getByRole("button", { name: "View error messages" }).click();
      await shot(page, "report-agent");
    });
  });
}
