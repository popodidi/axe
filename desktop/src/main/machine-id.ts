/** This computer's machine id, as its node reports it (`crates/axe-core/src/node_identity.rs` `machine_id`); null when unknown. */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

export async function machineId(): Promise<string | null> {
  if (process.platform === "darwin") {
    const out = await new Promise<string>((done) =>
      execFile("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { timeout: 5000 }, (_e, stdout) => done(stdout)),
    );
    const uuid = /"IOPlatformUUID" = "([\w-]+)"/.exec(out)?.[1];
    return uuid ? `macos:${uuid.toUpperCase()}` : null;
  }
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    const id = (await readFile(path, "utf8").catch(() => "")).trim();
    if (id) return id;
  }
  return null;
}
