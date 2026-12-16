/**
 * A sealed form in chat, end to end: a bot asks with `axe form ask
 * --channel chat` against a real local axe (`axe mono`: server and node),
 * the built app shows the card in the bot's chat, the owner fills in a
 * secret and a file, and the app seals them; the node writes both into
 * the task's secrets folder, the card turns delivered, and neither the
 * server's database, its log nor anything else outside that folder holds
 * the plaintext.
 *
 * Needs a display: on a headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test } from "@playwright/test";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

const axe = new LocalAxe();
const userData = mkdtempSync(join(tmpdir(), "axe-desktop-userdata-"));
const SECRET = "dummy-secret-5f2a91c3e7";
const CERT = "-----BEGIN CERTIFICATE-----\ndummy-cert-4b8e0d\n-----END CERTIFICATE-----\n";

/** Every file under `dir`. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    const s = statSync(p, { throwIfNoEntry: false });
    return !s ? [] : s.isDirectory() ? files(p) : [p];
  });
}

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
});

test.afterAll(() => axe.stop());

test("a bot's form card is filled in and sealed in the app", async () => {
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  const task = axe.cli("task", "add", "--owner", "bot:cos", "--title", "needs a cert", "--state", "blocked").trim().replace(/^added /, "");
  // The node signs the form once it is connected.
  let asked: { form: string; chat: { chat: number; message: number } } | null = null;
  for (let i = 0; !asked; i++) {
    try {
      const out = axe.cliAs(
        { AXE_ACTOR: "bot:cos" },
        ...["form", "ask", "--json", "--channel", "chat", "--chat", String(chat.id), "--task", task, "--purpose", "Signing certificate"],
        ...["--field", "token:secret:required:label=API token", "--field", "cert:file:required"],
      );
      asked = JSON.parse(out);
    } catch (e) {
      if (i > 100 || !String(e).includes("not connected")) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  expect(asked!.chat.chat).toBe(chat.id);

  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: userData,
    },
  });
  const page = await app.firstWindow();
  const card = page.locator('[aria-label="Sealed form: Signing certificate"]');
  await expect(card).toHaveAttribute("data-state", "open", { timeout: 30_000 });
  await expect(card).toContainText("For task " + task);
  await page.screenshot({ path: test.info().outputPath("form-open.png") });

  await card.getByLabel("API token").fill(SECRET);
  await card.locator('input[type="file"]').setInputFiles({ name: "cert.pem", mimeType: "application/x-pem-file", buffer: Buffer.from(CERT) });
  await expect(card).toContainText("cert.pem");
  await card.getByRole("button", { name: "Seal and send" }).click();
  await expect(card).toHaveAttribute("data-state", "delivered", { timeout: 20_000 });
  await page.screenshot({ path: test.info().outputPath("form-delivered.png") });

  // The values landed in the task's secrets folder, and only there.
  const all = files(axe.dir);
  const token = all.find((p) => p.endsWith(`task-${task}/.secrets/token`));
  const cert = all.find((p) => p.endsWith(`task-${task}/.secrets/cert`));
  expect(token && readFileSync(token, "utf8")).toBe(SECRET);
  expect(cert && readFileSync(cert, "utf8")).toBe(CERT);
  for (const p of all.filter((p) => !p.includes("/.secrets/"))) {
    const b = readFileSync(p);
    expect(b.includes(SECRET), p).toBe(false);
    expect(b.includes("dummy-cert-4b8e0d"), p).toBe(false);
  }
  expect(readFileSync(join(axe.dir, "mono.log"), "utf8")).toContain(`form ${asked!.form}: delivered to task ${task}`);
  // The card's message says delivered (the server's update).
  const msgs = (await axe.api<{ messages: { id: number; flags: { form?: { state: string } } }[] }>("GET", `/api/chats/${chat.id}/messages`)).messages;
  expect(msgs.find((m) => m.id === asked!.chat.message)?.flags.form?.state).toBe("delivered");
  await app.close();
});
