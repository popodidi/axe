/**
 * The stored files opened on this phone, in the system's cache folder: there
 * until the app starts again or the server is forgotten.
 */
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

/** The file on this phone, from `get` the first time; `onShare` hears which part of `size` is here. */
export async function keptFile(sha256: string, name: string, get: () => Promise<Response>, size?: number, onShare?: (part: number) => void): Promise<File> {
  const dir = new Directory(folder(), sha256);
  const file = new File(dir, fileName(name, sha256));
  if (file.exists) return file;
  const r = await get();
  if (!r.ok || !r.body) throw new Error(r.status === 404 ? "Not found" : r.status === 401 || r.status === 403 ? "Your sign-in does not allow reading it." : `HTTP ${r.status}`);
  dir.create({ intermediates: true, idempotent: true });
  const part = new File(dir, `.part-${++parts}`);
  part.create({ overwrite: true });
  const to = part.open();
  try {
    const from = r.body.getReader();
    let got = 0;
    for (let next = await from.read(); !next.done; next = await from.read()) {
      await to.writeBytes(next.value);
      got += next.value.length;
      if (size) onShare?.(Math.min(got / size, 1));
    }
  } catch (e) {
    to.close();
    part.delete();
    throw e;
  }
  to.close();
  if (file.exists) part.delete();
  else await part.move(file);
  return new File(dir, fileName(name, sha256));
}
