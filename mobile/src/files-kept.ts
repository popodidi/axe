/**
 * The stored files opened on this phone, in the system's cache folder: there
 * until the app starts again or the server is forgotten.
 */
import { MAX_PICTURE_BYTES, tilePicture } from "@axe-os/client-core";
import { Directory, File, Paths } from "expo-file-system";

const folder = () => new Directory(Paths.cache, "axe-files");

export function forgetFiles() {
  try {
    const dir = folder();
    if (dir.exists) dir.delete();
  } catch {
    // The system clears its cache folder by itself, too.
  }
}

/** A name another app can keep the file under. */
export function fileName(name: string, sha256: string): string {
  const clean = [...name.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").replace(/^[.\s]+/, "").trim()];
  if (!clean.length) return sha256.slice(0, 12);
  if (clean.length <= 100) return clean.join("");
  const ext = /\.[a-z0-9]{1,10}$/i.exec(clean.join(""))?.[0] ?? "";
  return clean.slice(0, 100 - ext.length).join("") + ext;
}

let parts = 0;

/** Export the bytes of the version in sight, including frontmatter. Never overwrite a file another app may still be reading. */
export async function docFile(name: string, content: string): Promise<File> {
  const dir = new Directory(folder(), `doc-${++parts}`);
  const file = new File(dir, fileName(name, "document"));
  await write(dir, file, (put) => put(new TextEncoder().encode(content)));
  return new File(dir, fileName(name, "document"));
}

/** The file on this phone, from `get` the first time; `onShare` hears which part of `size` is here. */
export async function keptFile(sha256: string, name: string, get: () => Promise<Response>, size?: number, onShare?: (part: number) => void): Promise<File> {
  const dir = new Directory(folder(), sha256);
  const file = new File(dir, fileName(name, sha256));
  if (file.exists) return file;
  const r = await get();
  if (!r.ok || !r.body) throw new Error(r.status === 404 ? "Not found" : r.status === 401 || r.status === 403 ? "Your sign-in does not allow reading it." : `HTTP ${r.status}`);
  const from = r.body.getReader();
  await write(dir, file, async (put) => {
    let got = 0;
    for (let next = await from.read(); !next.done; next = await from.read()) {
      await put(next.value);
      got += next.value.length;
      if (size) onShare?.(Math.min(got / size, 1));
    }
  });
  return new File(dir, fileName(name, sha256));
}

/** Writes a file that is there only once it is whole. */
async function write(dir: Directory, file: File, fill: (put: (bytes: Uint8Array) => Promise<void>) => Promise<void>) {
  dir.create({ intermediates: true, idempotent: true });
  const part = new File(dir, `.part-${++parts}`);
  part.create({ overwrite: true });
  const to = part.open();
  try {
    await fill((bytes) => to.writeBytes(bytes));
  } catch (e) {
    to.close();
    part.delete();
    throw e;
  }
  to.close();
  if (file.exists) part.delete();
  else await part.move(file);
}

/** The whole answer, or null when it is over `most` bytes: one byte over is enough, the rest is not read. */
export async function bytesOf(r: Response, most: number): Promise<Uint8Array | null> {
  const reader = r.body!.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength;
    if (size > most) {
      void reader.cancel?.();
      return null;
    }
    parts.push(next.value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.byteLength;
  }
  return all;
}

export type KeptPicture = { uri: string; width: number; height: number };
const pictures = new Map<string, KeptPicture>();

/** A tile's picture on this phone; it throws for one that is not there or that no tile may draw. */
export async function keptPicture(sha256: string, get: () => Promise<Response>): Promise<KeptPicture> {
  const dir = new Directory(folder(), sha256);
  const file = new File(dir, "tile");
  const known = pictures.get(sha256);
  if (known && file.exists) return known;
  const r = await get();
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const bytes = await bytesOf(r, MAX_PICTURE_BYTES);
  const size = bytes && tilePicture(bytes);
  if (!size) throw new Error("No picture for a tile");
  if (!file.exists) await write(dir, file, (put) => put(bytes));
  const picture = { uri: new File(dir, "tile").uri, ...size };
  pictures.set(sha256, picture);
  return picture;
}
