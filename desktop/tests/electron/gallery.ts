/** Pictures of the built app, kept only with AXE_RC_GALLERY_DIR. */
import type { ElectronApplication, Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.AXE_RC_GALLERY_DIR;
/** Launch arguments for sharp pictures. */
export const galleryArgs = dir ? ["--force-device-scale-factor=2"] : [];

/** The whole window with its native views, in both themes. */
export async function gallery(app: ElectronApplication, page: Page, name: string) {
  if (!dir) return;
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((t) => (window as unknown as { axe: { setAppSettings(s: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: t }), theme);
    await page.waitForTimeout(1200);
    const png = await app.evaluate(async ({ BrowserWindow }) => {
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
    writeFileSync(join(dir, `${name}-${theme}.png`), Buffer.from(png.split(",")[1], "base64"));
  }
}
