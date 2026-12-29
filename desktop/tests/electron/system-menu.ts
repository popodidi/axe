/**
 * The system's right-click menu in a check: it is stood in for, so a test
 * reads its items and picks one. With AXE_RC_GALLERY_DIR the real menu shows
 * too, for pictures (it is the system's, drawn over the window).
 */
import { expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const pictures = process.env.AXE_RC_GALLERY_DIR;
export const MAC = process.platform === "darwin";
/** What selected text offers; macOS also has its dictionary. */
export const WORDS = ["Copy", ...(MAC ? ["Look up"] : [])];
/** What a text field offers with nothing selected before the click; macOS selects the word there. */
export const FIELD = [...(MAC ? ["Cut", "Copy"] : ["(Cut)", "(Copy)"]), "Paste", "Select all"];
export type Point = [x: number, y: number];
type Stand = { __menu?: Electron.Menu; __asked?: Point | null; __at?: Point; __outside: string[]; __saves: string[]; __savePath: string | null };

export class SystemMenu {
  constructor(
    private readonly app: ElectronApplication,
    private readonly page: Page,
  ) {}

  /** Stands in for the menu, the system browser and the save dialog. */
  async standIn() {
    await this.app.evaluate(({ Menu, dialog, shell }, real) => {
      const g = globalThis as unknown as Stand;
      g.__outside = [];
      g.__saves = [];
      g.__savePath = null;
      shell.openExternal = async (url) => void g.__outside.push(url);
      dialog.showSaveDialog = (async (...args: unknown[]) => {
        g.__saves.push((args.at(-1) as Electron.SaveDialogOptions).defaultPath ?? "");
        return { canceled: g.__savePath === null, filePath: g.__savePath ?? "" };
      }) as typeof dialog.showSaveDialog;
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function (this: Electron.Menu, options) {
        g.__menu = this;
        g.__asked = options?.x === undefined ? null : [options.x, options.y!];
        if (real) popup.call(this, { ...options, x: g.__at?.[0], y: g.__at?.[1] });
      };
    }, !!pictures);
  }

  labels = () => this.app.evaluate(() => (globalThis as unknown as Stand).__menu?.items.map((i) => (i.type === "separator" ? "-" : i.enabled ? i.label : `(${i.label})`)) ?? null);

  /** Where the last menu was told to open; null: at the pointer. */
  asked = () => this.app.evaluate(() => (globalThis as unknown as Stand).__asked ?? null);

  forget = () => this.app.evaluate(() => void delete (globalThis as unknown as Stand).__menu);

  /** The items of the menu that `open` brings up. */
  async labelsAfter(open: () => Promise<unknown>): Promise<string[]> {
    await this.forget();
    await open();
    await expect.poll(this.labels).not.toBeNull();
    const labels = (await this.labels())!;
    await this.app.evaluate(() => (globalThis as unknown as Stand).__menu!.closePopup());
    return labels;
  }

  /** The menu that `open` brings up; `pick` presses one of its items. */
  async menu(open: () => Promise<unknown>, want: string[], pick?: string) {
    await this.forget();
    await open();
    await expect.poll(this.labels).toEqual(want);
    await this.app.evaluate((_e, label) => {
      const m = (globalThis as unknown as Stand).__menu!;
      m.closePopup();
      if (label) m.items.find((i) => i.label === label)!.click();
    }, pick);
  }

  /** What was handed to the system browser. */
  outside = () => this.app.evaluate(() => (globalThis as unknown as Stand).__outside);

  /** The names the save dialog offered so far. */
  saves = () => this.app.evaluate(() => (globalThis as unknown as Stand).__saves);

  /** Where the person saves next; null: they cancel. */
  saveTo = (path: string | null) => this.app.evaluate((_e, p) => void ((globalThis as unknown as Stand).__savePath = p), path);

  text = () => this.app.evaluate(({ clipboard }) => clipboard.readText());

  /** A picture of the screen, with the system's menu at the item. A test's click does not move the real pointer, where the menu would open. */
  async screenshot(name: string, open: () => Promise<unknown>, at: Point) {
    if (!pictures) return;
    await this.app.evaluate((_e, p) => void ((globalThis as unknown as Stand).__at = p), at.map(Math.round) as Point);
    for (const theme of ["light", "dark"] as const) {
      await this.page.evaluate((t) => (window as unknown as { axe: { setAppSettings(s: unknown): Promise<unknown> } }).axe.setAppSettings({ theme: t }), theme);
      await this.page.waitForTimeout(800);
      await open();
      await this.page.waitForTimeout(800);
      const png = await this.app.evaluate(async ({ desktopCapturer, screen }) => {
        const { size, scaleFactor: k } = screen.getPrimaryDisplay();
        const [shot] = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: size.width * k, height: size.height * k } });
        return shot!.thumbnail.toDataURL();
      });
      writeFileSync(join(pictures, `${name}-${theme}.png`), Buffer.from(png.split(",")[1]!, "base64"));
      await this.app.evaluate(() => (globalThis as unknown as Stand).__menu?.closePopup());
      await this.page.waitForTimeout(300);
    }
  }

  /** Runs `code` in the web page a pane or the preview shows, as that page's own script. */
  inPage = (code: string) =>
    this.app.evaluate(async ({ BrowserWindow }, js) => {
      const view = (BrowserWindow.getAllWindows()[0]!.contentView.children as Electron.WebContentsView[]).find((v) => /^https:/.test(v.webContents?.getURL() ?? ""));
      return view ? ((await view.webContents.executeJavaScript(js)) as unknown) : null;
    }, code);

  /** The middle of the page's first element matching `selector`, in the page. */
  middleInPage = async (selector: string) =>
    (await this.inPage(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`)) as Point;

  /** A right-click as the system delivers it, on the page's first element matching `selector`. */
  async rightClickInPage(selector: string) {
    const at = await this.middleInPage(selector);
    await this.app.evaluate(({ BrowserWindow }, [x, y]) => {
      const view = (BrowserWindow.getAllWindows()[0]!.contentView.children as Electron.WebContentsView[]).find((v) => /^https:/.test(v.webContents?.getURL() ?? ""))!;
      for (const type of ["mouseDown", "mouseUp"] as const) view.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: "right", clickCount: 1 });
    }, at);
  }

  /** The middle of an element of the page, in the window. */
  async inWindow(selector: string): Promise<Point> {
    const [x, y] = await this.middleInPage(selector);
    const pane = await this.app.evaluate(({ BrowserWindow }) => (BrowserWindow.getAllWindows()[0]!.contentView.children as Electron.WebContentsView[]).find((v) => /^https:/.test(v.webContents?.getURL() ?? ""))!.getBounds());
    return [pane.x + x, pane.y + y];
  }
}

/** The middle of an element of the app window. */
export async function middle(at: Locator): Promise<Point> {
  const box = (await at.boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2];
}
