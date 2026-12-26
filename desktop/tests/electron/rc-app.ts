/**
 * The built app beside a real local axe, with one bot run that may control it
 * always: what the remote-control specs share.
 *
 * With AXE_RC_GALLERY_DIR, `shot` keeps pictures of the whole window, light
 * and dark. Needs a display: on headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BotRig, type BotRun } from "./bot-rig";
import { dismissOffer } from "./dismiss-offer";

const gallery = process.env.AXE_RC_GALLERY_DIR;

export type Found = { native: boolean; onTop: boolean; x: number; y: number; width: number; height: number };

export class RcApp {
  rig = new BotRig();
  app!: ElectronApplication;
  page!: Page;
  run!: BotRun;

  /** `axe rc` as the bot; not `spawnSync`, which would hold the app's new views. */
  start = (...args: string[]) => this.rig.spawnCliWith(this.run.token, "bot:cos", "rc", ...args);
  bot = async (...args: string[]) => {
    const r = await this.start(...args).done;
    expect(r.ok, `axe rc ${args.join(" ")}\n${r.err}`).toBe(true);
    return r.out;
  };
  /** What the app answers a bot it does not obey. */
  refused = async (...args: string[]) => {
    const r = await this.start(...args).done;
    expect(r.ok, `axe rc ${args.join(" ")}\n${r.out}`).toBe(false);
    return r.err;
  };
  owner = async (...args: string[]) => {
    const r = await this.rig.spawnCliWith(this.rig.ownerToken, null, ...args).done;
    expect(r.ok, `axe ${args.join(" ")}\n${r.err}`).toBe(true);
    return r.out;
  };
  resize = (width: number, height: number) => this.app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows()[0].setContentBounds({ x: 0, y: 0, ...b }), { width, height });

  /** `said`: what the owner has written to the bot before. */
  async launch(said: string) {
    await this.rig.start();
    await this.owner("chat", "send", "cos", said);
    this.app = await electron.launch({
      args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox", "--disable-lcd-text"] : []), ...(gallery ? ["--force-device-scale-factor=2"] : [])],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(this.rig.dir, "desktop-home"),
        DISPLAY: process.env.DISPLAY ?? "",
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        AXE_SERVER: this.rig.url,
        AXE_TOKEN: this.rig.ownerToken,
        AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-rc-app-")),
      },
    });
    this.page = await this.app.firstWindow();
    await expect(this.page.locator("[data-form]").first()).toHaveAttribute("data-form", "side", { timeout: 30_000 });
    await this.resize(1280, 800);
    await expect.poll(() => this.rig.cliWith(this.rig.ownerToken, null, "rc", "list").out, { timeout: 30_000 }).toContain(hostname());
    await dismissOffer(this.app);
    this.run = await this.rig.mintBotRun("rc-app-1");
    const first = this.start("set", "companion.side=right");
    await this.page.getByTestId("rc-consent-always").click({ timeout: 10_000 });
    expect((await first.done).ok).toBe(true);
  }

  async close() {
    await this.app?.close();
    this.rig.stop();
  }

  /** An element as the window shows it, in its page or in a native view over the panes. */
  find = (selector: string, text = ""): Promise<Found | null> =>
    this.app.evaluate(
      async ({ BrowserWindow }, q) => {
        const win = BrowserWindow.getAllWindows()[0];
        const views = [{ wc: win.webContents, x: 0, y: 0 }];
        for (const v of win.contentView.children as Electron.WebContentsView[]) if (v.webContents && v.webContents !== win.webContents && v.getVisible()) views.push({ wc: v.webContents, ...v.getBounds() });
        for (const { wc, x, y } of views) {
          const r = (await wc
            .executeJavaScript(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(q.selector)})].find((e) => e.textContent.includes(${JSON.stringify(q.text)})); if (!el || getComputedStyle(el).visibility === "hidden") return null; const r = el.getBoundingClientRect(); return { x: r.x + ${x}, y: r.y + ${y}, width: r.width, height: r.height, onTop: getComputedStyle(el).pointerEvents === "none" || el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }; })()`)
            .catch(() => null)) as Omit<Found, "native"> | null;
          if (r) return { native: wc !== win.webContents, ...r };
        }
        return null;
      },
      { selector, text },
    );

  /** A real click, given to the view that is on top at that place. */
  async click(at: Found) {
    await this.app.evaluate(
      ({ BrowserWindow }, p) => {
        const win = BrowserWindow.getAllWindows()[0];
        let [wc, ox, oy] = [win.webContents, 0, 0];
        for (const v of win.contentView.children as Electron.WebContentsView[]) {
          const b = v.getBounds();
          if (v.webContents && v.webContents !== win.webContents && v.getVisible() && p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height) [wc, ox, oy] = [v.webContents, b.x, b.y];
        }
        const e = { x: Math.round(p.x - ox), y: Math.round(p.y - oy), button: "left" as const, clickCount: 1 };
        wc.focus(); // as the system does for a real click
        wc.sendInputEvent({ type: "mouseDown", ...e });
        wc.sendInputEvent({ type: "mouseUp", ...e });
      },
      { x: at.x + at.width / 2, y: at.y + at.height / 2 },
    );
  }

  /** The whole window with its native views, in both themes. */
  async shot(name: string) {
    if (!gallery) return;
    for (const theme of ["light", "dark"] as const) {
      await this.page.evaluate((t) => (window as unknown as { axe: { setAppSettings(s: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: t }), theme);
      await this.page.waitForTimeout(1200);
      const png = await this.app.evaluate(async ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const one = async (wc: Electron.WebContents) => (await wc.capturePage()).toDataURL();
        const layers = [{ src: await one(win.webContents), x: 0, y: 0, width: win.getContentBounds().width, height: win.getContentBounds().height }];
        for (const v of win.contentView.children as Electron.WebContentsView[]) if (v.webContents && v.webContents !== win.webContents && v.getVisible()) layers.push({ src: await one(v.webContents), ...v.getBounds() });
        const canvas = (await win.webContents.executeJavaScript(`(async () => {
          const layers = ${JSON.stringify(layers)};
          const c = document.createElement("canvas"); const g = c.getContext("2d");
          for (const l of layers) { const i = new Image(); i.src = l.src; await i.decode(); if (l === layers[0]) { c.width = i.width; c.height = i.height; } const k = c.width / layers[0].width; g.drawImage(i, l.x * k, l.y * k, l.width * k, l.height * k); }
          return c.toDataURL("image/png");
        })()`)) as string;
        return canvas;
      });
      writeFileSync(join(gallery, `${name}-${theme}.png`), Buffer.from(png.split(",")[1], "base64"));
    }
  }
}
