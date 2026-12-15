/**
 * The axe database schema on this Mac: `PRAGMA user_version` of a local
 * server's `axe.db` (axe-core db.rs `SCHEMA_VERSION`), read from the
 * SQLite header without opening the database (a running `axe server` holds
 * it). The server runs in WAL mode, so a migration may still sit in
 * `axe.db-wal`: the last committed frame for page 1 there wins over the
 * main file's header.
 *
 * Formats: https://www.sqlite.org/fileformat2.html (header offset 60 is
 * the user version; WAL header 32 bytes, frame header 24 bytes, salts at
 * WAL bytes 16..24 repeated in each frame header at 8..16).
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";

const MAGIC = "SQLite format 3\0";

function readAt(fd: number, pos: number, len: number): Buffer {
  const b = Buffer.alloc(len);
  const n = readSync(fd, b, 0, len, pos);
  return b.subarray(0, n);
}

function fromWal(wal: string): number | null {
  if (!existsSync(wal)) return null;
  const size = statSync(wal).size;
  if (size < 32) return null;
  const fd = openSync(wal, "r");
  try {
    const h = readAt(fd, 0, 32);
    const magic = h.readUInt32BE(0);
    if (magic !== 0x377f0682 && magic !== 0x377f0683) return null;
    const pageSize = h.readUInt32BE(8) === 1 ? 65536 : h.readUInt32BE(8);
    if (pageSize < 512) return null;
    const salt = h.subarray(16, 24);
    let found: number | null = null;
    let pending: number | null = null;
    for (let at = 32; at + 24 + pageSize <= size; at += 24 + pageSize) {
      const f = readAt(fd, at, 24);
      // A frame from an earlier WAL generation (other salts) ends the log.
      if (!f.subarray(8, 16).equals(salt)) break;
      if (f.readUInt32BE(0) === 1) pending = readAt(fd, at + 24 + 60, 4).readUInt32BE(0);
      // A commit frame (database size set) makes its transaction's pages count.
      if (f.readUInt32BE(4) !== 0 && pending !== null) {
        found = pending;
        pending = null;
      }
    }
    return found;
  } finally {
    closeSync(fd);
  }
}

/** The schema of one database file, or null when there is none (or it is not SQLite). */
export function dbSchema(file: string): number | null {
  try {
    if (!existsSync(file)) return null;
    const fd = openSync(file, "r");
    let main: number | null = null;
    try {
      const h = readAt(fd, 0, 100);
      if (h.length === 100 && h.subarray(0, 16).toString("latin1") === MAGIC) main = h.readUInt32BE(60);
    } finally {
      closeSync(fd);
    }
    const wal = fromWal(`${file}-wal`);
    return wal ?? main;
  } catch {
    return null;
  }
}

/** The highest schema among these databases and the one this build ships; null when none is known. */
export function localSchema(files: string[], built: number | null): number | null {
  let best = built;
  for (const f of files) {
    const v = dbSchema(f);
    if (v !== null && v > 0 && (best === null || v > best)) best = v;
  }
  return best;
}
