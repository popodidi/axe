/**
 * The schema of a real axe-style database (SQLite in WAL mode, as axe-core
 * db.rs opens it), read without opening it: from the main file's header,
 * or from the WAL while a migration is not checkpointed yet.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dbSchema, localSchema } from "./local-schema";

const dir = mkdtempSync(join(tmpdir(), "axe-schema-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("local schema", () => {
  it("reads user_version from the header, and from an open WAL before a checkpoint", () => {
    const file = join(dir, "axe.db");
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x); PRAGMA user_version=51;");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(dbSchema(file)).toBe(51);
    // A migration still in the WAL (the server is running).
    db.exec("BEGIN; INSERT INTO t VALUES (1); PRAGMA user_version=52; COMMIT;");
    expect(dbSchema(file)).toBe(52);
    db.close();
    // Closed: checkpointed into the main file.
    expect(dbSchema(file)).toBe(52);
  });

  it("is null for no file or not SQLite; the highest of the databases and the build wins", () => {
    expect(dbSchema(join(dir, "missing.db"))).toBeNull();
    const junk = join(dir, "junk.db");
    writeFileSync(junk, "not a database at all");
    expect(dbSchema(junk)).toBeNull();
    const other = join(dir, "other.db");
    const db = new DatabaseSync(other);
    db.exec("PRAGMA user_version=55;");
    db.close();
    expect(localSchema([join(dir, "axe.db"), other, junk], 52)).toBe(55);
    expect(localSchema([junk], 52)).toBe(52);
    expect(localSchema([], null)).toBeNull();
  });
});
