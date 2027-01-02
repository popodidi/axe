/**
 * The stored files opened on this phone, in the system's cache folder: kept
 * across restarts up to 50 MB each, tracked in the local store's `files` table
 * for size limits (1 GB / 10% free space, oldest use first), and removed on
 * Clear, Disconnect, or revoked key. Oversized blobs (> 50 MB) go to a
 * separate temporary folder cleared on start.
 */
import { MAX_PICTURE_BYTES, tilePicture } from "@axe-os/client-core";
import { STORE_MAX_BLOB_BYTES, type HubStore } from "@axe-os/data-hub";
import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { pictureKind } from "./photo";

const folder = () => new Directory(Paths.cache, "axe-files");
const tempFolder = () => new Directory(Paths.cache, "axe-files-tmp");

let fileStore: HubStore | null = null;

/** Connects the file cache to the active local store for LRU tracking and limits. */
export function setFileStore(store: HubStore | null) {
  fileStore = store;
}

/** Removes temporary oversized (> 50 MB) files left over from a previous run. */
export function sweepTempFiles() {
  try {
    const dir = tempFolder();
    if (dir.exists) dir.delete();
  } catch {
    // Cache folder may already be cleared by the system.
  }
}

function recordFile(sha256: string, bytes: number) {
  if (!fileStore || bytes > STORE_MAX_BLOB_BYTES) return;
  try {
    fileStore.putFile({ sha256, bytes, usedAt: Date.now() });
    const evicted = fileStore.prune();
    for (const gone of evicted) dropKeptFile(gone);
  } catch {
    // Non-fatal: file is still usable on disk.
  }
}

export function forgetFiles() {
  pictures.clear();
  smallEnough.clear();
  for (const dir of [folder(), tempFolder()]) {
    try {
      if (dir.exists) dir.delete();
    } catch {
      // The system clears its cache folder by itself, too.
    }
  }
}

/** The file on this phone already, if kept. */
export function existingKeptFile(sha256: string, name: string): File | null {
  const file = new File(new Directory(folder(), sha256), fileName(name, sha256));
  if (file.exists) {
    try {
      fileStore?.touchFileUsed(sha256, Date.now());
    } catch {
      // Non-fatal.
    }
    return file;
  }
  return null;
}

/** Keeps a copy of a file the phone already has (e.g. a photo just sent), so showing it needs no download. */
export async function keepCopy(sha256: string, name: string, source: File): Promise<void> {
  try {
    if (!source.exists || source.size > STORE_MAX_BLOB_BYTES) return;
    const dir = new Directory(folder(), sha256);
    const file = new File(dir, fileName(name, sha256));
    if (file.exists) {
      fileStore?.touchFileUsed(sha256, Date.now());
      return;
    }
    dir.create({ intermediates: true, idempotent: true });
    await source.copy(file);
    recordFile(sha256, file.size || source.size);
  } catch {
    // A miss only means it will be fetched from the server.
  }
}

/** Removes a kept file and its thumbnails (e.g. before retrying a corrupt image or on eviction). */
export function dropKeptFile(sha256: string) {
  pictures.delete(sha256);
  for (const k of smallEnough) if (k.startsWith(`${sha256}:`)) smallEnough.delete(k);
  try {
    const dir = new Directory(folder(), sha256);
    if (dir.exists) dir.delete();
  } catch {
    // Next fetch overwrites or fails cleanly.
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
  if (file.exists) {
    try {
      fileStore?.touchFileUsed(sha256, Date.now());
    } catch {
      // Non-fatal.
    }
    return file;
  }
  // If the system evicted the cached file from Paths.cache, remove its stale record and download again.
  try {
    if (fileStore?.getFile(sha256)) fileStore.deleteFile(sha256);
  } catch {
    // Non-fatal.
  }
  const r = await get();
  if (!r.ok || !r.body) {
    if (r.status === 404 || r.status === 403) {
      try {
        fileStore?.deleteFile(sha256);
      } catch {
        // Non-fatal.
      }
      dropKeptFile(sha256);
    }
    throw new Error(r.status === 404 ? "Not found" : r.status === 401 || r.status === 403 ? "Your sign-in does not allow reading it." : `HTTP ${r.status}`);
  }
  const tooBig = size !== undefined && size > STORE_MAX_BLOB_BYTES;
  const targetDir = tooBig ? new Directory(tempFolder(), `${sha256}-${++parts}`) : dir;
  const targetFile = new File(targetDir, fileName(name, sha256));
  let got = 0;
  const from = r.body.getReader();
  await write(targetDir, targetFile, async (put) => {
    for (let next = await from.read(); !next.done; next = await from.read()) {
      await put(next.value);
      got += next.value.length;
      if (size) onShare?.(Math.min(got / size, 1));
    }
  });
  if (!tooBig && got > STORE_MAX_BLOB_BYTES) {
    // Larger than 50 MB without a known size header: move to temp folder so it is not kept.
    const tmpDir = new Directory(tempFolder(), `${sha256}-${++parts}`);
    const tmpFile = new File(tmpDir, fileName(name, sha256));
    tmpDir.create({ intermediates: true, idempotent: true });
    await targetFile.move(tmpFile);
    dropKeptFile(sha256);
    return tmpFile;
  }
  if (!tooBig) {
    recordFile(sha256, got);
  }
  return new File(targetDir, fileName(name, sha256));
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
  if (known && file.exists) {
    try {
      fileStore?.touchFileUsed(sha256, Date.now());
    } catch {
      // Non-fatal.
    }
    return known;
  }
  if (file.exists) {
    try {
      const saved = await file.bytes();
      const size = tilePicture(saved);
      if (size) {
        const picture = { uri: file.uri, ...size };
        pictures.set(sha256, picture);
        fileStore?.touchFileUsed(sha256, Date.now());
        return picture;
      }
    } catch {
      // Corrupt or unreadable: fall through to re-download.
    }
  }
  const r = await get();
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
  const bytes = await bytesOf(r, MAX_PICTURE_BYTES);
  const size = bytes && tilePicture(bytes);
  if (!size) throw new Error("No picture for a tile");
  if (!file.exists) await write(dir, file, (put) => put(bytes));
  recordFile(sha256, bytes.byteLength);
  const picture = { uri: new File(dir, "tile").uri, ...size };
  pictures.set(sha256, picture);
  return picture;
}

const smallEnough = new Set<string>();
const thumbing = new Map<string, Promise<File>>();
/** One photo at a time is decoded for thumbnailing. */
let thumbTurn: Promise<unknown> = Promise.resolve();

/** The downsampled chat picture already on this phone, if any. */
export function existingKeptThumb(sha256: string, name: string, maxSide: number): File | null {
  const dir = new Directory(folder(), sha256);
  const thumb = new File(dir, `thumb-${maxSide}.jpg`);
  if (thumb.exists) return thumb;
  if (smallEnough.has(`${sha256}:${maxSide}`)) {
    const full = new File(dir, fileName(name, sha256));
    if (full.exists) return full;
  }
  return null;
}

/** Pixel dimensions from the first bytes of a PNG, JPEG or WebP; null if unknown. */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  const u16 = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const u32 = (i: number) => u16(i) * 65536 + u16(i + 2);
  // PNG: IHDR starts at byte 8 (length 4, "IHDR" 4, width 4, height 4).
  if (b.length >= 24 && u32(0) === 0x89504e47 && u32(4) === 0x0d0a1a0a && u32(12) === 0x49484452) {
    const width = u32(16);
    const height = u32(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // JPEG: scan for SOF0..SOF15 (except C4, C8, CC).
  if (b.length >= 4 && u16(0) === 0xffd8) {
    for (let i = 2; i + 9 <= b.length && b[i] === 0xff; ) {
      const m = b[i + 1]!;
      if (m === 0xff) {
        i++;
        continue;
      }
      if (m === 0xd9 || m === 0xda) break;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        const height = u16(i + 5);
        const width = u16(i + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      const len = u16(i + 2);
      if (len < 2) break;
      i += 2 + len;
    }
  }
  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X.
  if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const tag = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (tag === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      const width = (b[26]! | (b[27]! << 8)) & 0x3fff;
      const height = (b[28]! | (b[29]! << 8)) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (tag === "VP8L" && b[20] === 0x2f) {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height };
    }
    if (tag === "VP8X") {
      const width = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16));
      const height = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16));
      return { width, height };
    }
  }
  return null;
}

const RESIZE_ABOVE_PX = 1280;
const RESIZE_UNKNOWN_BYTES = 256 * 1024;
const THUMB_TIMEOUT_MS = 4000;

/** A chat picture sized for its tile (`maxSide` px on its longer side), keeping the original for the sheet. */
export async function keptThumb(sha256: string, name: string, maxSide: number, get: () => Promise<Response>): Promise<File> {
  const ready = existingKeptThumb(sha256, name, maxSide);
  if (ready) return ready;
  const key = `${sha256}:${maxSide}`;
  const inFlight = thumbing.get(key);
  if (inFlight) return inFlight;
  const work = (async () => {
    const file = await keptFile(sha256, name, get);
    const dir = new Directory(folder(), sha256);
    const thumb = new File(dir, `thumb-${maxSide}.jpg`);
    if (thumb.exists) return thumb;
    let head = new Uint8Array();
    try {
      const h = file.open();
      try {
        head = file.size ? await h.readBytes(Math.min(65536, file.size)) : head;
      } finally {
        h.close();
      }
    } catch {
      return file;
    }
    const kind = pictureKind(head);
    // Keep animated GIFs and non-raster SVGs as-is.
    if (kind === "gif" || /\.svg$/i.test(name)) {
      smallEnough.add(key);
      return file;
    }
    const dims = imageSize(head);
    if (dims && Math.max(dims.width, dims.height) <= Math.max(maxSide, RESIZE_ABOVE_PX)) {
      smallEnough.add(key);
      return file;
    }
    if (!dims && file.size <= RESIZE_UNKNOWN_BYTES) {
      smallEnough.add(key);
      return file;
    }
    const resize = dims && dims.height > dims.width ? { height: maxSide } : { width: maxSide };
    const next = thumbTurn.then(async () => {
      if (thumb.exists) return thumb;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const job = (async () => {
          const rendered = await ImageManipulator.manipulate(file.uri).resize(resize).renderAsync();
          let saved: { uri: string };
          try {
            saved = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.85 });
          } finally {
            (rendered as { release?: () => void }).release?.();
          }
          const out = new File(saved.uri);
          try {
            dir.create({ intermediates: true, idempotent: true });
            if (!thumb.exists) await out.move(thumb);
            else out.delete();
          } catch {
            try {
              if (out.exists) out.delete();
            } catch {}
          }
          return thumb.exists ? thumb : file;
        })();
        const timeout = new Promise<File>((resolve) => {
          timer = setTimeout(() => resolve(file), THUMB_TIMEOUT_MS);
        });
        return await Promise.race([job, timeout]);
      } catch {
        return file;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    });
    thumbTurn = next.catch(() => {});
    return next;
  })();
  thumbing.set(key, work);
  try {
    return await work;
  } finally {
    thumbing.delete(key);
  }
}
