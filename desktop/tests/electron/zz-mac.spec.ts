import { _electron as electron, expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BotRig } from "./bot-rig";
test("window corners", async () => {
  const rig = new BotRig(); await rig.start();
  const out = process.env.SHOTS!;
  const own = (...a: string[]) => { const r = rig.cliWith(rig.ownerToken, null, ...a); expect(r.ok, r.err).toBe(true); return r.out; };
  const app = await electron.launch({ args: [resolve(import.meta.dirname, "../..")], env: { ...(process.env as Record<string, string>), HOME: join(rig.dir, "dh"), AXE_SERVER: rig.url, AXE_TOKEN: rig.ownerToken, AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "zz-")) } });
  const page = await app.firstWindow();
  await expect.poll(() => rig.cliWith(rig.ownerToken, null, "rc", "list").out, { timeout: 60000 }).toContain("axe_desktop_app");
  const notNow = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
  if (await notNow.waitFor({ timeout: 6000 }).then(() => true, () => false)) await notNow.click();
  await app.evaluate(({ BrowserWindow, app }) => { const w = BrowserWindow.getAllWindows()[0]; w.setBounds({ x: 40, y: 60, width: 940, height: 620 }); w.show(); app.focus({ steal: true }); });
  own("rc", "set", "companion.form=side"); own("rc", "do", "workspace.pane.open", "widget=axe.tasks");
  const run = await rig.mintBotRun("m1");
  const first = rig.spawnCliWith(run.token, "bot:cos", "rc", "show", "companion.form");
  await page.getByTestId("rc-consent-run").click(); await first.done;
  rig.spawnCliWith(run.token, "bot:cos", "rc", "watch", "companion.form", "--json");
  const facts: unknown[] = [];
  const shot = async (n: string) => { await page.waitForTimeout(1200); execFileSync("screencapture", ["-x", join(out, `${n}.png`)]); facts.push([n, await page.evaluate(() => { const r = document.querySelector<HTMLElement>("[data-testid=rc-ring]")!; const b = r.getBoundingClientRect(); return [r.dataset.state, b.x, b.y, b.width, b.height, innerWidth, innerHeight, devicePixelRatio, document.querySelector("[data-fullscreen]")?.getAttribute("data-fullscreen")]; })]); };
  for (const th of ["dark", "light"]) { own("rc", "set", `settings.theme=${th}`); await shot(`window-${th}`); }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(true)); await page.waitForTimeout(4000);
  for (const th of ["dark", "light"]) { own("rc", "set", `settings.theme=${th}`); await shot(`full-${th}`); }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(false)); await page.waitForTimeout(3000);
  expect(rig.cliWith(run.token, "bot:cos", "rc", "set", "companion.side=left").ok).toBe(true); await shot("window-driving");
  writeFileSync(join(out, "facts.json"), JSON.stringify(facts)); console.log(JSON.stringify(facts));
  await app.close(); rig.stop();
});
