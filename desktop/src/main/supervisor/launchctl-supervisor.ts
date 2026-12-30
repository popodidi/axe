/**
 * LaunchctlSupervisor: the v1 `DaemonSupervisor` (axe-desktop-app.md §3.5).
 * Each daemon is a per-user LaunchAgent, `~/Library/LaunchAgents/
 * io.axe-os.{server,node}.plist` (Axe Edge's: `io.axe-os.edge.…`), loaded with `launchctl bootstrap
 * gui/<uid>` and unloaded with `launchctl bootout`. launchd keeps it
 * running after Desktop quits, restarts it after a crash (`KeepAlive` on
 * an unsuccessful exit, at most every `ThrottleInterval` seconds) but not
 * after a clean exit (a finished drain), and starts it again at login
 * while its plist is there; stopping removes the plist. Inspect one with
 * `launchctl print gui/$(id -u)/io.axe-os.server`.
 *
 * The plist records the spec's profile and build as the environment
 * variables `AXE_DESKTOP_PROFILE` and `AXE_DESKTOP_CORE`; `status` reads
 * them back from the file.
 *
 * `AssociatedBundleIdentifiers` names the app as the agent's responsible
 * code: macOS (15+) Local Network privacy, which does not exempt launchd
 * agents, then applies the app's own Local Network permission to the
 * daemon. Without it a node on a LAN server (`http://axe.hlab`) gets
 * "No route to host" and no prompt (Apple TN3179; task 4199).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DrainTimeout, StatusUnknown, readStatus, type DaemonName, type DaemonSpec, type DaemonStatus, type DaemonSupervisor, type StopOptions } from "./daemon-supervisor";

/** launchd's exit status for "Could not find service". */
const NOT_FOUND = 113;
/** Seconds launchd waits after SIGTERM before SIGKILL. */
const EXIT_TIMEOUT = 30;

export type Exec = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Runs `/bin/launchctl`. */
export const launchctl: Exec = (args) =>
  new Promise((res) => {
    execFile("/bin/launchctl", args, { timeout: 60_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      res({ code, stdout: String(stdout), stderr: err?.killed ? "no answer in 60 s" : String(stderr) });
    });
  });

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const str = (s: string) => `<string>${xml(s)}</string>`;
const unxml = (s: string) => s.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");

/** The LaunchAgent property list for a spec; `bundleId`: the app's (its responsible code). */
export function plist(label: string, s: DaemonSpec, bundleId: string): string {
  const env = { ...s.env, AXE_DESKTOP_PROFILE: s.profile, AXE_DESKTOP_CORE: s.core };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  <key>AssociatedBundleIdentifiers</key>
  <array>
    ${str(bundleId)}
  </array>
  <key>ProgramArguments</key>
  <array>
${[s.program, ...s.args].map((a) => `    ${str(a)}`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${xml(k)}</key>${str(v)}`)
  .join("\n")}
  </dict>
  <key>WorkingDirectory</key>${str(s.cwd)}
  <key>StandardOutPath</key>${str(s.log)}
  <key>StandardErrorPath</key>${str(s.log)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>${EXIT_TIMEOUT}</integer>
</dict>
</plist>
`;
}

/** An environment variable a plist written by `plist` sets. */
export function plistEnv(text: string, key: string): string | undefined {
  const m = new RegExp(`<key>${key}</key><string>([^<]*)</string>`).exec(text);
  return m ? unxml(m[1]) : undefined;
}

/** The program a plist written by `plist` runs. */
export function plistProgram(text: string): string | undefined {
  const m = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(text);
  return m ? unxml(m[1]) : undefined;
}

/** The fields `status` needs from `launchctl print`. */
export function parsePrint(out: string): { running: boolean; pid?: number; lastExit?: number } {
  const pid = /^\s*pid = (\d+)$/m.exec(out);
  const exit = /^\s*last exit code = (-?\d+)/m.exec(out);
  const state = /^\s*state = (.+)$/m.exec(out)?.[1]?.trim();
  return {
    running: !!pid || state === "running",
    pid: pid ? Number(pid[1]) : undefined,
    lastExit: exit ? Number(exit[1]) : undefined,
  };
}

export type LaunchctlOptions = {
  uid: number;
  /** The labels' prefix (`<prefix>.server`, `<prefix>.node`): `io.axe-os` for Axe, `io.axe-os.edge` for Axe Edge. */
  prefix: string;
  /** The app's bundle id (electron-builder `appId`), named in each plist. */
  bundleId: string;
  /** `~/Library/LaunchAgents`. */
  agentsDir: string;
  exec?: Exec;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** How often a drain or an unload is polled. */
  pollMs?: number;
};

export class LaunchctlSupervisor implements DaemonSupervisor {
  private readonly exec: Exec;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly pollMs: number;
  private readonly now: () => number;

  constructor(private readonly o: LaunchctlOptions) {
    this.exec = o.exec ?? launchctl;
    this.wait = o.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.pollMs = o.pollMs ?? 500;
    this.now = o.now ?? Date.now;
  }

  label(name: DaemonName) {
    return `${this.o.prefix}.${name}`;
  }
  plistPath(name: DaemonName) {
    return join(this.o.agentsDir, `${this.label(name)}.plist`);
  }
  private target(name: DaemonName) {
    return `gui/${this.o.uid}/${this.label(name)}`;
  }

  private async run(args: string[], ok: number[] = [0]) {
    const r = await this.exec(args);
    if (!ok.includes(r.code)) throw new Error(`launchctl ${args[0]} ${args.at(-1)}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
    return r;
  }

  async start(spec: DaemonSpec) {
    await this.unload(spec.name);
    mkdirSync(this.o.agentsDir, { recursive: true });
    const file = this.plistPath(spec.name);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, plist(this.label(spec.name), spec, this.o.bundleId), { mode: 0o644 });
    renameSync(tmp, file);
    await this.run(["bootstrap", `gui/${this.o.uid}`, file]);
  }

  async stop(name: DaemonName, opts: StopOptions = {}) {
    const st = await this.read(name);
    if (st.state === "absent") {
      rmSync(this.plistPath(name), { force: true });
      return;
    }
    if (opts.drain && st.state === "running") {
      await this.run(["kill", opts.drain.signal, this.target(name)]);
      const until = this.now() + opts.drain.timeoutMs;
      for (;;) {
        await this.wait(this.pollMs);
        if ((await this.read(name, until)).state !== "running") break;
        if (this.now() >= until) throw new DrainTimeout(`still draining after ${Math.round(opts.drain.timeoutMs / 1000)} s`);
      }
    }
    await this.unload(name);
    rmSync(this.plistPath(name), { force: true });
  }

  async restart(name: DaemonName) {
    await this.run(["kickstart", "-k", this.target(name)]);
  }

  async status(name: DaemonName): Promise<DaemonStatus> {
    const r = await this.exec(["print", this.target(name)]);
    if (r.code === NOT_FOUND || (r.code !== 0 && /could not find service/i.test(r.stderr + r.stdout))) return { state: "absent" };
    if (r.code !== 0) throw new StatusUnknown([`launchctl print ${this.target(name)}: exit ${r.code}`, (r.stderr || r.stdout).trim()].filter(Boolean).join(": "));
    const p = parsePrint(r.stdout);
    const file = this.plistPath(name);
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    return {
      state: p.running ? "running" : "exited",
      pid: p.pid,
      lastExit: p.lastExit,
      profile: plistEnv(text, "AXE_DESKTOP_PROFILE"),
      core: plistEnv(text, "AXE_DESKTOP_CORE"),
      program: plistProgram(text),
    };
  }

  private read(name: DaemonName, until?: number) {
    return readStatus(this, name, { now: this.now, wait: this.wait }, until);
  }

  /** `bootout` (SIGTERM, SIGKILL past `ExitTimeOut`), then waits until
   * launchd has let go of the label so a `bootstrap` can follow. */
  private async unload(name: DaemonName) {
    if ((await this.read(name)).state === "absent") return;
    await this.run(["bootout", this.target(name)], [0, NOT_FOUND, 3, 36]);
    const until = this.now() + (EXIT_TIMEOUT + 10) * 1000;
    while ((await this.read(name, until)).state !== "absent") {
      if (this.now() >= until) throw new Error(`launchd still has ${this.label(name)} after bootout`);
      await this.wait(this.pollMs);
    }
  }
}
