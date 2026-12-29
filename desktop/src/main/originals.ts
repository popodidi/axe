/**
 * Copy image and Save as: the original bytes of a picture or file, to the
 * clipboard or to the file the person picks. Main reads them itself, from the
 * connected server or from the address the clicked page shows; nothing here
 * runs before an item of the system menu was picked.
 */
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import type { BlobMeta, DocBody } from "@axe-os/api-types";
import { imageSrc, mime } from "@axe-os/ui/image-src";
import type { Result } from "../shared/ipc";
import type { PageMedia } from "./context-menu";

export type Original =
  | { from: "blob"; sha256: string; name?: string }
  | { from: "doc"; path: string; version?: string }
  /** `fetch` asks as the page that shows it does. */
  | { from: "page"; url: string; fetch: (url: string) => Promise<Response> };

export type OriginalsDeps = {
  blob(sha256: string, range?: string): Promise<Response>;
  blobMeta(sha256: string): Promise<Result<BlobMeta>>;
  doc(path: string, version?: string): Promise<Result<DocBody>>;
  /** Any picture Chromium shows, as a PNG of its full size (an animation's first frame); throws when it is none. */
  toPng(bytes: Uint8Array, type: string): Promise<Uint8Array>;
  /** Puts a PNG on the clipboard. */
  writeImage(png: Uint8Array): Promise<void>;
  /** The system's save dialog: the path, or null when cancelled. */
  pickFile(name: string): Promise<string | null>;
};

/** Why it did not work, in words for the person. */
class Refusal extends Error {}

const UNREACHABLE = "The server cannot be reached.";

const TYPES: Record<string, string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg", "jfif"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/avif": ["avif"],
  "image/svg+xml": ["svg"],
  "image/bmp": ["bmp"],
  "image/x-icon": ["ico"],
  "image/vnd.microsoft.icon": ["ico"],
  "image/tiff": ["tif", "tiff"],
  "video/mp4": ["mp4", "m4v"],
  "video/webm": ["webm"],
  "video/quicktime": ["mov"],
  "video/ogg": ["ogv"],
  "audio/mpeg": ["mp3"],
  "audio/mp4": ["m4a"],
  "audio/ogg": ["ogg", "oga", "opus"],
  "audio/wav": ["wav"],
  "audio/x-wav": ["wav"],
  "audio/webm": ["weba", "webm"],
  "application/pdf": ["pdf"],
  "application/zip": ["zip"],
  "application/json": ["json"],
  "text/plain": ["txt"],
  "text/html": ["html", "htm"],
  "text/markdown": ["md"],
  "text/csv": ["csv"],
};

const mimeOf = (type: string | null | undefined) => mime(type ?? "");

/** A file name of `name`, with an ending of its type when it has none; `strict` (a web page named it): when it has another. */
export function fileName(name: string, type: string, strict = false): string {
  const clean = name
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[/\\:*?"<>|]/g, "-")
    .trim()
    .replace(/^\.+/, "")
    .slice(-180);
  const base = clean || "file";
  const ending = /\.([a-z0-9]{1,10})$/i.exec(base)?.[1]?.toLowerCase();
  const known = TYPES[type];
  if (!known || (ending && (!strict || known.includes(ending)))) return base;
  return `${base}.${known[0]}`;
}

/** The last part of an address's path, as a name. */
function urlName(url: string): string {
  if (/^data:/i.test(url)) return "image";
  const last = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "";
  try {
    return decodeURIComponent(last) || "image";
  } catch {
    return last;
  }
}

function writeFailure(e: unknown): Refusal {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === "ENOSPC") return new Refusal("The disk is full.");
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return new Refusal("Axe may not write to that folder.");
  if (code === "ENOENT" || code === "ENOTDIR") return new Refusal("That folder is no longer there.");
  return new Refusal("The connection broke before the whole file was here.");
}

type Opened = { name: string; type: string; body: () => Promise<Uint8Array | Response> };

export class Originals {
  constructor(private readonly deps: OriginalsDeps) {}

  /** The whole picture, at its full size; a scaled view of it does not matter. */
  copyImage(from: Original): Promise<Result<null>> {
    return this.tried(async () => {
      const { type, body } = await this.open(from, "image");
      const got = await body();
      const bytes = got instanceof Uint8Array ? got : new Uint8Array(await got.arrayBuffer());
      let png: Uint8Array;
      try {
        png = await this.deps.toPng(bytes, type);
      } catch {
        throw new Refusal("Axe cannot read it as a picture. You can still save it.");
      }
      await this.deps.writeImage(png);
    });
  }

  /** Writes the original bytes where the person says; a cancelled dialog writes nothing. */
  save(from: Original, kind: PageMedia["kind"]): Promise<Result<null>> {
    return this.tried(async () => {
      const { name, body } = await this.open(from, kind);
      const path = await this.deps.pickFile(name);
      if (path === null) return;
      const got = await body();
      // Beside the file until it is whole: a broken download leaves what was there.
      const part = join(dirname(path), `.${basename(path).slice(0, 100)}.${randomUUID().slice(0, 8)}.part`);
      try {
        await pipeline(got instanceof Uint8Array ? [got] : got.body ? Readable.fromWeb(got.body as ReadableStream) : [], createWriteStream(part, { flags: "wx" }));
        await rename(part, path);
      } catch (e) {
        await rm(part, { force: true }).catch(() => {});
        throw writeFailure(e);
      }
    });
  }

  private async tried(run: () => Promise<void>): Promise<Result<null>> {
    try {
      await run();
      return { ok: true, value: null };
    } catch (e) {
      return { ok: false, status: 0, error: e instanceof Refusal ? e.message : "Something went wrong. Try again." };
    }
  }

  private async open(from: Original, kind: PageMedia["kind"]): Promise<Opened> {
    if (from.from === "blob") return this.openBlob(from);
    if (from.from === "doc") return this.openDoc(from);
    return this.openPage(from, kind);
  }

  private async openBlob({ sha256, name }: Original & { from: "blob" }): Promise<Opened> {
    const get = async (range?: string) => {
      const res = await this.deps.blob(sha256, range).catch(() => {
        throw new Refusal(UNREACHABLE);
      });
      // An empty file has no first byte.
      if (res.ok || (range && res.status === 416)) return res;
      void res.body?.cancel();
      throw new Refusal(
        res.status === 404 || res.status === 410
          ? "It is no longer on the server."
          : res.status === 401 || res.status === 403
            ? "The server does not allow it."
            : `The server answered with an error (${res.status}).`,
      );
    };
    // Whether it is still there, before the person picks a place for it.
    const head = await get("bytes=0-0");
    void head.body?.cancel();
    let type = mimeOf(head.headers.get("content-type"));
    let own = name;
    if (!own) {
      const meta = await this.deps.blobMeta(sha256);
      if (meta.ok) {
        own = meta.value.name;
        type = mimeOf(meta.value.content_type) || type;
      }
    }
    return { name: fileName(own || sha256.slice(0, 12), type), type, body: () => get() };
  }

  private async openDoc({ path, version }: Original & { from: "doc" }): Promise<Opened> {
    const doc = await this.deps.doc(path, version);
    if (!doc.ok) throw new Refusal(doc.status === 404 ? "It is no longer on the server." : doc.status === 0 ? UNREACHABLE : "The server did not send it.");
    const { content, content_type } = doc.value;
    const src = imageSrc(path, content ?? "", content_type);
    if (!src) throw new Refusal("It is no longer a picture.");
    const res = await fetch(src);
    const type = mimeOf(res.headers.get("content-type"));
    // An SVG is stored as its text.
    const text = type === "image/svg+xml" && !/^\s*data:/i.test(content ?? "");
    const bytes = text ? new TextEncoder().encode(content) : new Uint8Array(await res.arrayBuffer());
    return { name: fileName(basename(path), type), type, body: async () => bytes };
  }

  private async openPage({ url, fetch: ask }: Original & { from: "page" }, kind: PageMedia["kind"]): Promise<Opened> {
    const get = async () => {
      const res = await (/^data:/i.test(url) ? fetch(url) : ask(url)).catch(() => {
        throw new Refusal("The site cannot be reached.");
      });
      if (res.ok) return res;
      void res.body?.cancel();
      throw new Refusal(
        res.status === 404 || res.status === 410
          ? "It is no longer on the site."
          : res.status === 401 || res.status === 403
            ? "The site does not give it to Axe."
            : `The site answered with an error (${res.status}).`,
      );
    };
    const res = await get();
    const type = mimeOf(res.headers.get("content-type"));
    const wanted = kind === "image" ? /^image\// : /^(video|audio)\//;
    if (type && type !== "application/octet-stream" && !wanted.test(type)) {
      void res.body?.cancel();
      throw new Refusal(kind === "image" ? "The site sent something else than the picture." : "The site sent something else than the file.");
    }
    const name = fileName(urlName(url), type, true);
    if (kind === "image") {
      const bytes = new Uint8Array(
        await res.arrayBuffer().catch(() => {
          throw new Refusal("The connection broke before the whole picture was here.");
        }),
      );
      return { name, type, body: async () => bytes };
    }
    // Too large to hold while the person picks a place: asked for again.
    void res.body?.cancel();
    return { name, type, body: get };
  }
}
