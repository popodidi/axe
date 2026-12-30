/**
 * LaunchctlSupervisor against a fake `launchctl` that keeps a gui/501
 * domain: the plist it writes, the commands it runs (bootstrap, bootout,
 * kickstart, kill), drain and its timeout, and `status` read back from
 * `launchctl print` and the plist.
 */
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DrainTimeout, StatusUnknown, type DaemonSpec } from "./daemon-supervisor";
import { LaunchctlSupervisor, parsePrint, plist, plistEnv, type Exec } from "./launchctl-supervisor";

const PRINT_RUNNING = `gui/501/io.axe-os.server = {
	active count = 1
	path = /Users/me/Library/LaunchAgents/io.axe-os.server.plist
	type = LaunchAgent
	state = running

	program = /Applications/Axe Desktop.app/Contents/Resources/bin/axe
	environment = {
		AXE_DESKTOP_PROFILE => this-mac
	}

	runs = 1
	pid = 4242
	immediate reason = speculative
	last exit code = (never exited)
}
`;
const PRINT_EXITED = `gui/501/io.axe-os.server = {
	state = not running
	runs = 3
	last exit code = 1
}
`;

/** launchd's gui/501 domain, as far as the supervisor uses it. */
function fakeLaunchd(o: { drainTicks?: number } = {}) {
  const jobs = new Map<string, { running: boolean; draining: number; lastExit?: number; file: string }>();
  const calls: string[] = [];
  const exec: Exec = async (args) => {
    calls.push(args.join(" "));
    const [cmd, ...rest] = args;
    const label = (rest.at(-1) ?? "").split("/").pop()!;
    const none = { code: 113, stdout: "", stderr: `Could not find service "${label}" in domain for user gui: 501` };
    switch (cmd) {
      case "bootstrap": {
        const file = rest[1];
        const l = /<key>Label<\/key><string>([^<]+)<\/string>/.exec(readFileSync(file, "utf8"))![1];
        if (jobs.has(l)) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        jobs.set(l, { running: true, draining: 0, file });
        return { code: 0, stdout: "", stderr: "" };
      }
      case "bootout":
        if (!jobs.delete(label)) return { code: 3, stdout: "", stderr: "Boot-out failed: 3: No such process" };
        return { code: 0, stdout: "", stderr: "" };
      case "kickstart": {
        const j = jobs.get(label);
        if (!j) return none;
        j.running = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      case "kill": {
        const j = jobs.get(label);
        if (!j) return none;
        if (rest[0] === "SIGUSR1") j.draining = o.drainTicks ?? 2;
        return { code: 0, stdout: "", stderr: "" };
      }
      case "print": {
        const j = jobs.get(label);
        if (!j) return none;
        // A drain ends after a few looks: the node exits cleanly.
        if (j.draining && --j.draining === 0) {
          j.running = false;
          j.lastExit = 0;
        }
        return { code: 0, stdout: j.running ? PRINT_RUNNING : PRINT_EXITED.replace("= 1", `= ${j.lastExit ?? 1}`), stderr: "" };
      }
    }
    return { code: 64, stdout: "", stderr: "usage" };
  };
  return { jobs, calls, exec };
}

const AXE = { prefix: "io.axe-os", bundleId: "io.axe-os.desktop" };

function setup(o: { drainTicks?: number; app?: { prefix: string; bundleId: string } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "axe-launchctl-"));
  const d = fakeLaunchd(o);
  // `prints`: how many of the next `print`s fail.
  const broken = { prints: 0, after: (_cmd: string) => {} };
  const exec: Exec = async (args) => {
    if (args[0] === "print" && broken.prints > 0) {
      broken.prints--;
      return { code: 125, stdout: "", stderr: "Domain does not support specified action\n" };
    }
    const r = await d.exec(args);
    broken.after(args[0]);
    return r;
  };
  let t = 0;
  const sup = new LaunchctlSupervisor({ uid: 501, agentsDir: join(dir, "LaunchAgents"), ...(o.app ?? AXE), exec, now: () => t, wait: async (ms) => void (t += ms), pollMs: 1000 });
  return { dir, sup, broken, ...d };
}

const spec = (dir: string, over: Partial<DaemonSpec> = {}): DaemonSpec => ({
  name: "server",
  profile: "this-mac",
  core: "axe 0.11.0 (abc)",
  program: "/Applications/Axe Desktop.app/Contents/Resources/bin/axe",
  args: ["server", "--listen", "127.0.0.1:8790", "--no-auth"],
  env: { HOME: "/Users/me", PATH: "/usr/bin:/bin", AXE_CONFIG: join(dir, "a&b <c>", "config.toml") },
  cwd: dir,
  log: join(dir, "log", "launchd.log"),
  ...over,
});

describe("LaunchctlSupervisor", () => {
  it("says a failed print is not known, with its exit code, and never absent", async () => {
    const { dir, sup, jobs, broken } = setup();
    await sup.start(spec(dir));
    broken.prints = 1;
    const e = await sup.status("server").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StatusUnknown);
    expect((e as Error).message).toBe("launchctl print gui/501/io.axe-os.server: exit 125: Domain does not support specified action");
    expect(await sup.status("server")).toMatchObject({ state: "running" });
    // For good: a stop gives up and leaves the daemon and its plist.
    broken.prints = Infinity;
    await expect(sup.stop("server")).rejects.toBeInstanceOf(StatusUnknown);
    expect(jobs.has("io.axe-os.server")).toBe(true);
    expect(existsSync(join(dir, "LaunchAgents", "io.axe-os.server.plist"))).toBe(true);
  });

  it("goes on with a replacement and a drain when a print fails on the way", async () => {
    const { dir, sup, calls, jobs, broken } = setup();
    await sup.start(spec(dir));
    broken.after = (cmd) => void (cmd === "bootout" && (broken.prints = 2));
    await sup.start(spec(dir));
    expect(calls.at(-1)).toContain("bootstrap");
    expect(jobs.has("io.axe-os.server")).toBe(true);
    broken.after = (cmd) => void (cmd === "kill" && (broken.prints = 2));
    await sup.stop("server", { drain: { signal: "SIGUSR1", timeoutMs: 60_000 } });
    expect(jobs.has("io.axe-os.server")).toBe(false);
  });

  it("writes the LaunchAgent and bootstraps it in the user's GUI domain", async () => {
    const { dir, sup, calls, jobs } = setup();
    await sup.start(spec(dir));
    const file = join(dir, "LaunchAgents", "io.axe-os.server.plist");
    expect(calls).toEqual(["print gui/501/io.axe-os.server", `bootstrap gui/501 ${file}`]);
    expect(jobs.has("io.axe-os.server")).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(text).toContain("<key>Label</key><string>io.axe-os.server</string>");
    expect(text).toContain("<string>/Applications/Axe Desktop.app/Contents/Resources/bin/axe</string>\n    <string>server</string>");
    // Restarted after a crash, not after a clean exit, at most every 10 s.
    expect(text).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key><false\/>/);
    expect(text).toContain("<key>ThrottleInterval</key><integer>10</integer>");
    expect(text).toContain("<key>RunAtLoad</key><true/>");
    // Paths are escaped, and the spec's profile and build read back.
    expect(text).toContain("a&amp;b &lt;c&gt;");
    expect(plistEnv(text, "AXE_CONFIG")).toBe(join(dir, "a&b <c>", "config.toml"));
    expect(await sup.status("server")).toEqual({ state: "running", pid: 4242, lastExit: undefined, profile: "this-mac", core: "axe 0.11.0 (abc)", program: "/Applications/Axe Desktop.app/Contents/Resources/bin/axe" });
  });

  it("replaces a loaded daemon: bootout, wait until launchd lets go, bootstrap", async () => {
    const { dir, sup, calls } = setup();
    await sup.start(spec(dir));
    calls.length = 0;
    await sup.start(spec(dir, { profile: "other" }));
    expect(calls.map((c) => c.split(" ")[0])).toEqual(["print", "bootout", "print", "bootstrap"]);
    expect((await sup.status("server")).profile).toBe("other");
  });

  it("stops: bootout and the plist goes, so it does not start at the next login", async () => {
    const { dir, sup, jobs } = setup();
    await sup.start(spec(dir));
    await sup.stop("server");
    expect(jobs.size).toBe(0);
    expect(existsSync(join(dir, "LaunchAgents", "io.axe-os.server.plist"))).toBe(false);
    expect(await sup.status("server")).toEqual({ state: "absent" });
    // Nothing loaded: a no-op.
    await sup.stop("server");
  });

  it("drains: SIGUSR1, waits for the clean exit, then unloads", async () => {
    const { dir, sup, calls, jobs } = setup({ drainTicks: 3 });
    await sup.start(spec(dir, { name: "node", args: ["node"] }));
    calls.length = 0;
    await sup.stop("node", { drain: { signal: "SIGUSR1", timeoutMs: 60_000 } });
    expect(calls[1]).toBe("kill SIGUSR1 gui/501/io.axe-os.node");
    expect(calls.filter((c) => c.startsWith("bootout"))).toEqual(["bootout gui/501/io.axe-os.node"]);
    expect(jobs.size).toBe(0);
  });

  it("a drain past its timeout throws and leaves the node loaded and draining", async () => {
    const { dir, sup, calls, jobs } = setup({ drainTicks: 1000 });
    await sup.start(spec(dir, { name: "node", args: ["node"] }));
    await expect(sup.stop("node", { drain: { signal: "SIGUSR1", timeoutMs: 5000 } })).rejects.toBeInstanceOf(DrainTimeout);
    expect(calls.some((c) => c.startsWith("bootout"))).toBe(false);
    expect(jobs.has("io.axe-os.node")).toBe(true);
    expect(existsSync(join(dir, "LaunchAgents", "io.axe-os.node.plist"))).toBe(true);
  });

  it("restarts with kickstart -k", async () => {
    const { dir, sup, calls } = setup();
    await sup.start(spec(dir));
    await sup.restart("server");
    expect(calls.at(-1)).toBe("kickstart -k gui/501/io.axe-os.server");
  });

  it("reads launchctl print", () => {
    expect(parsePrint(PRINT_RUNNING)).toEqual({ running: true, pid: 4242, lastExit: undefined });
    expect(parsePrint(PRINT_EXITED)).toEqual({ running: false, pid: undefined, lastExit: 1 });
  });

  it("refuses a failing launchctl with its message", async () => {
    const { dir } = setup();
    const sup = new LaunchctlSupervisor({
      uid: 501,
      agentsDir: join(dir, "LaunchAgents"),
      ...AXE,
      exec: async (a) => (a[0] === "print" ? { code: 113, stdout: "", stderr: "" } : { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" }),
    });
    await expect(sup.start(spec(dir))).rejects.toThrow("launchctl bootstrap");
    expect(plist("io.axe-os.server", spec(dir), AXE.bundleId)).toContain("<key>AXE_DESKTOP_CORE</key><string>axe 0.11.0 (abc)</string>");
    // The app answers for it under Local Network privacy (task 4199).
    expect(plist("io.axe-os.node", spec(dir), AXE.bundleId)).toMatch(/<key>AssociatedBundleIdentifiers<\/key>\s*<array>\s*<string>io\.axe-os\.desktop<\/string>\s*<\/array>/);
  });

  // Axe Edge's daemons live beside Axe's: their own labels and plists, its own bundle id.
  it("Axe Edge runs its own LaunchAgents beside Axe's", async () => {
    const { dir, sup, calls } = setup({ app: { prefix: "io.axe-os.edge", bundleId: "io.axe-os.desktop.edge" } });
    expect(sup.label("node")).toBe("io.axe-os.edge.node");
    expect(sup.plistPath("server")).toBe(join(dir, "LaunchAgents", "io.axe-os.edge.server.plist"));
    await sup.start(spec(dir));
    expect(calls).toContain(`bootstrap gui/501 ${join(dir, "LaunchAgents", "io.axe-os.edge.server.plist")}`);
    expect(readFileSync(sup.plistPath("server"), "utf8")).toMatch(/<string>io\.axe-os\.desktop\.edge<\/string>/);
  });
});
