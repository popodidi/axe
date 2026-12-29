/**
 * Any picture as a PNG of its full size, drawn by Chromium in a sandboxed
 * page of its own: it has no preload, no network and only the picture's bytes.
 */
import { WebContentsView } from "electron";
import { WEB_PREFERENCES } from "./security";

const PAGE = `data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:">`;

const draw = async (src: string) => {
  const img = new Image();
  await new Promise((done, failed) => {
    img.onload = done;
    img.onerror = () => failed(new Error("not a picture"));
    img.src = src;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext("2d")!.drawImage(img, 0, 0);
  return canvas.toDataURL("image/png");
};

export async function pictureToPng(bytes: Uint8Array, type: string, timeoutMs = 20_000): Promise<Uint8Array> {
  const { webContents: wc } = new WebContentsView({ webPreferences: { ...WEB_PREFERENCES, partition: "axe-picture" } });
  let timer: NodeJS.Timeout | undefined;
  try {
    const src = `data:${/^image\/[a-z0-9.+-]+$/.test(type) ? type : "image/png"};base64,${Buffer.from(bytes).toString("base64")}`;
    const drawn = (async () => {
      await wc.loadURL(PAGE);
      return (await wc.executeJavaScript(`(${draw.toString()})(${JSON.stringify(src)})`)) as string;
    })();
    const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("took too long")), timeoutMs)));
    const url = await Promise.race([drawn, late]);
    // Too large for a canvas: "data:,".
    if (!url.startsWith("data:image/png;base64,")) throw new Error("too large");
    return Buffer.from(url.slice("data:image/png;base64,".length), "base64");
  } finally {
    clearTimeout(timer);
    wc.close();
  }
}
