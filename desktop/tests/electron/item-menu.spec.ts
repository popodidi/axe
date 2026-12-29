/**
 * Right-click on pictures and files in the built app: in a chat, the preview,
 * a pane, an HTML doc and a web page. The menus' items, the full-size copy on
 * the real clipboard, the saved bytes, a cancelled save, a picture that is
 * gone, and pages that try to start any of it by script.
 *
 * Synthetic local fixtures only: `https://github.com` is answered by the test.
 * Headless Linux: `xvfb-run -a`. The menu and the save dialog are stood in for
 * (system-menu.ts).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";
import { SystemMenu, middle } from "./system-menu";

/** A PNG of coloured blocks. */
function png(width: number, height: number, blue: number): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) rows.set([(x >> 6) * 9, (y >> 6) * 9, blue], y * (width * 3 + 1) + 1 + x * 3);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
const LARGE = png(2400, 1600, 160);
const SMALL = png(320, 200, 90);
/** Two frames for ever: a red one, then a blue one. */
const GIF = Buffer.from("47494638396101000100800000ff00000000ff" + "21ff0b4e45545343415045322e300301000000" + "21f9040414000000" + "2c00000000010001000002024401003b".slice(0, -2) + "21f9040414000000" + "2c0000000001000100000202" + "4c0100" + "3b", "hex");
const ZIP = Buffer.from("PK\u0005\u0006".padEnd(22, "\0"), "latin1");

const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="teal"/></svg>\n';

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const PICTURE = ["Open", "Open in canvas", "-", "Copy image", "Save image as…", "Copy link"];
const FILE = ["Open", "Open in canvas", "-", "Save as…", "Copy link"];
const PAGE = "https://github.com/popodidi/axe/pictures";

const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;
let sys: SystemMenu;
let site: Server;
let out = "";
const asked: string[] = [];

test.beforeAll(async () => {
  site = createServer((req, reply) => {
    asked.push(req.url ?? "");
    reply.writeHead(200, { "content-type": "image/png" });
    reply.end(SMALL);
  });
  await new Promise<void>((ok) => site.listen(0, "127.0.0.1", ok));
  const siteUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  await axe.start();
  out = join(axe.dir, "saved");
  mkdirSync(out);
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  const file = (name: string, data: Buffer | string) => (writeFileSync(join(axe.dir, name), data), join(axe.dir, name));
  axe.cli(
    "doc",
    "set",
    "guides/pictures.html",
    file(
      "pictures.html",
      `<!doctype html><title>Pictures</title><style>body{font:16px system-ui;margin:32px}img{display:block;width:240px;margin:12px 0}</style><h1>Pictures</h1>
<img id="web" src="${siteUrl}/chart.png" alt="Chart"><img id="inline" src="data:image/png;base64,${SMALL.toString("base64")}" alt="Inline">
<a href="https://github.com/popodidi/axe"><img id="linked" src="${siteUrl}/linked.png" alt="Linked"></a>`,
    ),
  );
  axe.cli("doc", "set", "art/logo.svg", file("logo.svg", LOGO));
  const send = (text: string, ...files: string[]) => axe.cliAs({ AXE_ACTOR: "bot:cos" }, "chat", "send", ...files.flatMap((f) => ["--file", f]), String(chat.id), text);
  send(`The pictures are in [the guide](doc:guides/pictures.html), [the logo](doc:art/logo.svg) and on [this page](${PAGE}).`);
  send("A loop, and one that will be gone.", file("loop.gif", GIF), file("gone.png", png(64, 64, 10)));
  send("The export and a clip.", file("export.zip", ZIP), file("clip.mp4", Buffer.from("not really a clip")));
  send("The map at full size.", file("City map.png", LARGE));
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-item-menu-userdata-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await dismissOffer(app);
  sys = new SystemMenu(app, page);
  await sys.standIn();
  await app.evaluate(({ app: a }, large) => {
    const g = globalThis as unknown as { __gone?: boolean };
    a.on("session-created", (ses) =>
      ses.protocol.handle("https", (req) => {
        if (req.url.endsWith(".png")) return g.__gone ? new Response("gone", { status: 404 }) : new Response(Buffer.from(large, "base64"), { headers: { "content-type": "image/png" } });
        const words = `<!doctype html><title>Pictures</title><body style="font:16px system-ui;margin:32px"><h1>Pictures</h1>
          <img id="map" src="/maps/world.png" style="display:block;width:300px"><p><a href="/popodidi/axe"><img id="linked" src="/maps/world.png" style="width:120px"></a></p>`;
        return new Response(words, { headers: { "content-type": "text/html; charset=utf-8" } });
      }),
    );
  }, LARGE.toString("base64"));
});

test.afterAll(async () => {
  await app?.close();
  site?.close();
  axe.stop();
});

const image = (name: string) => page.getByRole("button", { name: `Open image ${name}` });
const right = (at: ReturnType<typeof image>) => () => at.click({ button: "right" });
const clearClipboard = () => app.evaluate(({ clipboard }) => clipboard.clear());
/** A picture's size, first pixel and a digest of all of them. */
const look = (data: string | null) =>
  app.evaluate(async ({ clipboard, nativeImage }, given) => {
    const item = given === null && (await clipboard.read()).find((i) => i.types.includes("image/png"));
    if (given === null && !item) return null;
    const bytes = item ? Buffer.from(await ((await item.getType("image/png")) as Blob).arrayBuffer()) : Buffer.from(given!, "base64");
    const picture = nativeImage.createFromBuffer(bytes);
    const pixels = picture.toBitmap();
    return { ...picture.getSize(), first: [...pixels.subarray(0, 4)], digest: process.getBuiltinModule("node:crypto").createHash("sha256").update(pixels).digest("hex") };
  }, data);
const copied = () => look(null);
const pixelsOf = (b: Buffer) => look(b.toString("base64"));
const preview = () => page.getByTestId("preview-modal");
const closePreview = async () => {
  await page.getByTestId("preview-close").click();
  await expect(preview()).toHaveCount(0);
};
const toast = (words: string) => page.locator('[data-kind="error"]', { hasText: words });
/** Nothing of the menu, the clipboard or the save dialog has moved. */
async function nothing(before: number) {
  await page.waitForTimeout(900);
  expect(await sys.labels()).toBeNull();
  expect(await copied()).toBeNull();
  expect(await sys.saves()).toHaveLength(before);
}

test("a chat's picture copies at its full size and saves its own bytes", async () => {
  const map = image("City map.png");
  await expect(map.locator("img")).toBeVisible();
  expect((await map.boundingBox())!.width).toBeLessThan(800);
  await clearClipboard();
  await sys.menu(right(map), PICTURE, "Copy image");
  await expect.poll(copied, { timeout: 15_000 }).toEqual(await pixelsOf(LARGE));
  expect(await copied()).toMatchObject({ width: 2400, height: 1600 });

  await sys.saveTo(null);
  await sys.menu(right(map), PICTURE, "Save image as…");
  await expect.poll(sys.saves).toEqual(["City map.png"]);
  expect(readdirSync(out)).toEqual([]);
  await sys.saveTo(join(out, "map.png"));
  await sys.menu(right(map), PICTURE, "Save image as…");
  await expect.poll(() => readdirSync(out)).toEqual(["map.png"]);
  expect(sha256(readFileSync(join(out, "map.png")))).toBe(sha256(LARGE));
  await sys.menu(right(map), PICTURE, "Copy link");
  await expect.poll(sys.text).toMatch(new RegExp(`^${axe.url}/b/${sha256(LARGE)}\\?`));
  await sys.screenshot("menu-picture-chat", right(map), await middle(map));
});

test("the preview and a pane have the picture's menu without what they already do", async () => {
  await sys.menu(right(image("City map.png")), PICTURE, "Open");
  const shown = preview().locator("img");
  await expect(shown).toBeVisible();
  await sys.screenshot("menu-picture-preview", right(shown), await middle(shown));
  await sys.menu(right(shown), PICTURE.slice(1), "Open in canvas");
  await expect(preview()).toHaveCount(0);
  const pane = page.locator('[data-widget-id="axe.blob"]');
  await expect(pane.locator("img")).toBeVisible();
  await clearClipboard();
  await sys.menu(right(pane.locator("img")), PICTURE.slice(3), "Copy image");
  await expect.poll(copied, { timeout: 15_000 }).toMatchObject({ width: 2400, height: 1600 });
  await sys.screenshot("menu-picture-pane", right(pane.locator("img")), await middle(pane.locator("img")));
  await pane.getByRole("button", { name: /^Close/ }).first().click();
  await expect(pane).toHaveCount(0);
});

test("a doc that is a picture has the menu, and saves as it is stored", async () => {
  await page.getByRole("link", { name: "the logo" }).click();
  const logo = preview().getByRole("img", { name: "art/logo.svg" });
  await expect(logo).toBeVisible({ timeout: 15_000 });
  await clearClipboard();
  await sys.menu(right(logo), PICTURE.slice(1), "Copy image");
  await expect.poll(copied, { timeout: 15_000 }).toMatchObject({ width: 400, height: 300 });
  await sys.saveTo(join(out, "logo.svg"));
  await sys.menu(right(logo), PICTURE.slice(1), "Save image as…");
  await expect.poll(() => readdirSync(out)).toContain("logo.svg");
  expect(readFileSync(join(out, "logo.svg"), "utf8")).toBe(LOGO);
  await sys.menu(right(logo), PICTURE.slice(1), "Copy link");
  await expect.poll(sys.text).toBe(`${axe.url}/d/art/logo.svg`);
  await closePreview();
});

test("a file and a video save, and open in the canvas", async () => {
  const zip = page.getByRole("button", { name: "Open file export.zip" });
  await sys.saveTo(join(out, "export.zip"));
  await sys.menu(right(zip), FILE, "Save as…");
  await expect.poll(() => readdirSync(out)).toContain("export.zip");
  expect(sha256(readFileSync(join(out, "export.zip")))).toBe(sha256(ZIP));
  expect((await sys.saves()).at(-1)).toBe("export.zip");
  await sys.menu(right(page.locator("video").first()), FILE);
  await sys.screenshot("menu-file-chat", right(zip), await middle(zip));
  await sys.menu(right(zip), FILE, "Open in canvas");
  const pane = page.locator('[data-widget-id="axe.blob"]');
  await expect(pane).toContainText("Binary file");
  await sys.menu(right(pane.getByText("Binary file")), FILE.slice(3));
  await pane.getByRole("button", { name: /^Close/ }).first().click();
});

test("an animated picture copies its first frame and saves whole", async () => {
  await clearClipboard();
  await sys.menu(right(image("loop.gif")), PICTURE, "Copy image");
  await expect.poll(copied).toMatchObject({ width: 1, height: 1, first: [0, 0, 255, 255] });
  await sys.saveTo(join(out, "loop.gif"));
  await sys.menu(right(image("loop.gif")), PICTURE, "Save image as…");
  await expect.poll(() => readdirSync(out)).toContain("loop.gif");
  expect(sha256(readFileSync(join(out, "loop.gif")))).toBe(sha256(GIF));
});

test("a picture that is gone says so, and nothing is written", async () => {
  const sha = sha256(png(64, 64, 10));
  const stored = (readdirSync(axe.dir, { recursive: true, encoding: "utf8" }) as string[]).filter((f) => f.endsWith(sha));
  expect(stored).toHaveLength(1);
  rmSync(join(axe.dir, stored[0]!));
  const before = [readdirSync(out), (await sys.saves()).length];
  await sys.menu(right(image("gone.png")), PICTURE, "Save image as…");
  await expect(toast("Could not save the image")).toContainText("It is no longer on the server.");
  await sys.menu(right(image("gone.png")), PICTURE, "Copy image");
  await expect(toast("Could not copy the image")).toContainText("It is no longer on the server.");
  await gallery(app, page, "gone-toast");
  expect([readdirSync(out), (await sys.saves()).length]).toEqual(before);
  for (const t of await page.locator('[data-kind="error"]').getByRole("button", { name: /Dismiss|Close/ }).all()) await t.click().catch(() => {});
});

test("an HTML doc's pictures have the menu, and its frame cannot start one", async () => {
  await page.getByRole("link", { name: "the guide" }).click();
  const doc = preview().frameLocator("iframe");
  await expect(doc.locator("#linked")).toBeVisible({ timeout: 15_000 });
  await clearClipboard();
  const saves = (await sys.saves()).length;
  await sys.forget();
  asked.length = 0;
  // The frame's own script is all that runs there; were a page's let in, this is all it could say.
  await doc.locator("html").evaluate((_e, url) => {
    for (const more of [{}, { src: url }, { href: undefined, item: { kind: "image", source: url } }]) parent.postMessage({ axeFrame: "menu", media: true, ...more }, "*");
    document.querySelector("#web")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  }, "http://127.0.0.1:9/secret.png");
  await nothing(saves);
  expect(asked).toEqual([]);

  const web = doc.locator("#web");
  await sys.menu(() => web.click({ button: "right" }), PICTURE, "Copy image");
  await expect.poll(copied, { timeout: 15_000 }).toEqual(await pixelsOf(SMALL));
  await sys.menu(() => doc.locator("#inline").click({ button: "right" }), PICTURE.slice(3, 5), "Save image as…");
  await expect.poll(async () => (await sys.saves()).at(-1)).toBe("image.png");
  await sys.menu(() => doc.locator("#linked").click({ button: "right" }), PICTURE, "Copy link");
  await expect.poll(sys.text).toBe("https://github.com/popodidi/axe");
  await sys.screenshot("menu-picture-doc", () => web.click({ button: "right" }), await middle(web));
  await closePreview();
});

test("a web page's picture copies and saves, and its script cannot start either", async () => {
  await page.getByRole("link", { name: "this page" }).click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
  await expect.poll(() => sys.inPage(`document.querySelector("#map")?.naturalWidth`), { timeout: 15_000 }).toBe(2400);
  await clearClipboard();
  const saves = (await sys.saves()).length;
  await sys.forget();
  await sys.inPage(`(() => {
    const map = document.querySelector("#map");
    for (const type of ["contextmenu", "mousedown", "mouseup"]) map.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 2, clientX: 60, clientY: 120 }));
    for (const m of [{ axeFrame: "menu", media: true }, { act: "save" }]) { postMessage(m, "*"); parent.postMessage(m, "*"); }
    return [typeof window.axe, typeof window.require];
  })()`).then((has) => expect(has).toEqual(["undefined", "undefined"]));
  await nothing(saves);

  const map = () => sys.rightClickInPage("#map");
  await sys.menu(map, PICTURE, "Copy image");
  await expect.poll(copied, { timeout: 15_000 }).toMatchObject({ width: 2400, height: 1600 });
  await sys.saveTo(join(out, "world.png"));
  await sys.menu(map, PICTURE, "Save image as…");
  await expect.poll(() => readdirSync(out)).toContain("world.png");
  expect((await sys.saves()).at(-1)).toBe("world.png");
  expect(sha256(readFileSync(join(out, "world.png")))).toBe(sha256(LARGE));
  await sys.menu(() => sys.rightClickInPage("#linked"), PICTURE, "Copy link");
  await expect.poll(sys.text).toBe("https://github.com/popodidi/axe");
  await sys.screenshot("menu-picture-web", map, await sys.inWindow("#map"));

  await app.evaluate(() => void ((globalThis as unknown as { __gone?: boolean }).__gone = true));
  await sys.menu(map, PICTURE, "Copy image");
  const bar = page.getByTestId(/^browser-blocked-/);
  await expect(bar).toContainText("Could not copy the image. It is no longer on the site.");
  await gallery(app, page, "gone-pane");
  await sys.menu(map, PICTURE, "Open");
  await expect(preview()).toBeVisible();
  await closePreview();
  await sys.menu(map, PICTURE, "Open in canvas");
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(2);
});
