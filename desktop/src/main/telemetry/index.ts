/**
 * Axe Desktop's local activity log: what the app did, in files on this Mac,
 * read with `axe telemetry inspect`. shared/telemetry.ts lists every event;
 * recorder.ts counts them and store.ts writes them. What of it may be sent,
 * and only when the user was asked, is the list in `telemetry/` at the top of
 * the repository; send/ does it.
 *
 * It is recorded at the few places everything passes through, so a new
 * channel, action or button needs no code of its own: the IPC boundary
 * (`ipc`), one listener in the window (renderer/telemetry.ts, `note`), the
 * saved canvas layout (`layout`), and the app's own window, input and crash
 * events (`watchApp`).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App, BrowserWindow, WebContents } from "electron";
import type { RcLeaseView } from "../../shared/rc";
import type { ShortcutName, TelemetryNote } from "../../shared/telemetry-note";
import { codePlace } from "../../shared/telemetry-note";
import { address, destination, doNotTrack, logPlace, type LogPlace, type SendPlace } from "./config";
import type { UpdateHost } from "../updater/newest-version";
import { Panes } from "./panes";
import { Privacy, type PrivacyDeps } from "./privacy";
import { Presses, type PressView } from "./presses";
import { Recorder, type ProcessInfo } from "./recorder";
import type { Relay } from "./send";
import { TelemetryStore, asFirst, prune } from "./store";

export type TelemetryDeps = {
  info: ProcessInfo;
  env: NodeJS.ProcessEnv;
  home: string;
  /** Where this build sends to; empty: nowhere. */
  destination?: string;
  /** `DO_NOT_TRACK` of the login shell: an app started from the Finder has only the system's environment. null: the shell did not say. */
  shellDoNotTrack?: () => Promise<string | undefined | null>;
  /** Hands Usage to the connected axe server. */
  relay?: Relay;
  /** What the Privacy page and reports need of the rest of the app. */
  privacy: Pick<PrivacyDeps, "server" | "profiles" | "names" | "blob" | "screenshot" | "openUrl" | "openFolder"> & { osVersion: () => string };
};

/** What an earlier run was allowed to send is not any more. Most apps never sent: they load nothing for it. */
async function dropWaiting(dir: string) {
  if (!existsSync(join(dir, "send", "desktop"))) return;
  const { turnedOff } = await import("./send");
  await turnedOff(dir, Math.floor(Date.now() / 1000));
}

/** The public list as it was in this build, on GitHub: a release's tag, else the whole commit. Never a branch, which moves on. */
export function specUrl(i: ProcessInfo): string {
  const ref = i.released || !i.commit ? `v${i.version.split(/[-+]/)[0]}` : i.commit;
  return `https://github.com/popodidi/axe/tree/${ref}/telemetry`;
}

/** What an IPC reply says about how it went; nothing else of it is looked at. */
function outcomeOf(reply: unknown): { outcome: string; status: number; error: boolean } {
  const r = reply as { ok?: unknown; status?: unknown } | null | undefined;
  if (!r || typeof r !== "object" || r.ok !== false) return { outcome: "ok", status: 0, error: false };
  const status = typeof r.status === "number" ? r.status : 0;
  const outcome = status === 0 ? "unreachable" : status < 500 ? "refused" : "failed";
  return { outcome, status, error: true };
}

export class Telemetry {
  private readonly recorder: Recorder;
  private readonly presses: Presses;
  private readonly panes: Panes;
  private readonly leases = new Set<number>();
  readonly privacy: Privacy;

  constructor(private readonly d: TelemetryDeps) {
    this.recorder = new Recorder(d.info, async () => {
      const now = Math.floor(Date.now() / 1000);
      const place = await this.place();
      if (!place.enabled || place.doNotTrack) {
        // What an earlier run recorded still goes after its seven days.
        await prune(place.dir, now);
        // Axe and Axe Edge share the folder: what waits may be the other's, which runs.
        await asFirst(place.dir, now, () => dropWaiting(place.dir));
        return null;
      }
      const opened = await TelemetryStore.open(place.dir, now);
      if (opened.store.first) void this.send(place, opened.store).catch(() => {});
      return opened;
    });
    this.privacy = new Privacy({
      ...d.privacy,
      place: () => this.place(),
      specUrl: specUrl(d.info),
      servers: `servers-${d.info.edge ? "edge" : "axe"}.json`,
      system: () => {
        const { version, ...from } = this.from();
        const [major, minor, patch] = version.split(/[.\-+]/).map((p) => (/^\d+$/.test(p) ? Number(p) : 0));
        const os = d.privacy.osVersion();
        return { ...from, version: [major, minor ?? 0, patch ?? 0], os_version: /^[\d.]{1,20}$/.test(os) ? os : "" };
      },
      settle: () => this.recorder.write(),
      crashed: () => this.recorder.crashed,
    });
    this.presses = new Presses(this.recorder);
    this.panes = new Panes(this.recorder);
  }

  /** What the login shell said. It takes seconds, so it is asked once; again only if it did not say. */
  private shell: Promise<string | undefined | null> | undefined;
  private async place(): Promise<LogPlace & { doNotTrack: boolean | null }> {
    const { env, home, destination: own, shellDoNotTrack } = this.d;
    this.shell ??= shellDoNotTrack?.() ?? Promise.resolve(undefined);
    const said = await this.shell;
    if (said === null) this.shell = undefined;
    return { ...(await logPlace(env, home, own)), doNotTrack: doNotTrack(env.DO_NOT_TRACK) || (said === null ? null : doNotTrack(said)) };
  }

  /** Where to ask for the newest version, and all a request says about this install. The same whatever the switches say: Axe asks to update itself. Null: this build has no destination. */
  async updateHost(): Promise<UpdateHost | null> {
    const to = address(await logPlace(this.d.env, this.d.home, this.d.destination));
    const { version, release: channel, os, arch } = this.from();
    return to ? { to, install: { version, channel, os, arch } } : null;
  }

  private from() {
    const { version, edge } = this.d.info;
    return {
      app: "desktop",
      version,
      release: edge ? "edge" : "release",
      os: process.platform === "darwin" ? "macos" : process.platform,
      arch: process.arch === "x64" ? "x86_64" : process.arch,
    };
  }

  private async send(place: SendPlace, store: TelemetryStore) {
    // Recorded is not sent: while the shell does not say, nothing goes out.
    let { doNotTrack: no } = await this.place();
    for (let i = 0; no === null && i < 3; i++) no = (await this.place()).doNotTrack;
    if (no !== false) return;
    const to = destination(place);
    if (!to) return dropWaiting(place.dir);
    const { start } = await import("./send");
    start({ place, destination: to, store, from: this.from(), settle: () => this.recorder.write(), relay: this.d.relay, serverMax: () => this.privacy.serverMax(place.dir) });
  }

  /** An update could not be downloaded. */
  upgradeFailed(version: string) {
    const [major, minor, patch] = version.split(/[.\-+]/).map(Number);
    this.recorder.see("critical", { problem: "upgrade_failed", to_version: major * 1_000_000 + minor * 1000 + patch }, {}, { error: true });
  }

  /** One call from the window: the channel, how it went and how long it took. */
  ipc(channel: string, startedAt: number, reply: unknown, action?: unknown) {
    const { outcome, status, error } = outcomeOf(reply);
    const seen = { ms: performance.now() - startedAt, error };
    this.recorder.see("ipc", { channel: channel.replace(/^axe:/, ""), outcome }, { status }, seen);
    if (action !== undefined) this.recorder.see("hub_action", { action: (action as { type?: unknown } | null)?.type ?? "other", outcome }, { status }, seen);
  }

  /** What the window saw. It comes from the app's own page, and is still taken as untrusted. */
  note(v: unknown) {
    if (!v || typeof v !== "object") return;
    const n = v as TelemetryNote;
    if (n.k === "press") {
      const at = typeof n.at === "number" && Math.abs(Date.now() - n.at) < 60_000 ? n.at : Date.now();
      if (Number.isSafeInteger(n.n)) this.presses.reported({ ...n, at });
    } else if (n.k === "shortcut") this.shortcut(n.shortcut, "app");
    else if (n.k === "freeze") this.recorder.see("freeze", { freeze: "busy" }, {}, { ms: n.ms });
    else if (n.k === "slow_input") this.recorder.see("slow_input", { input: n.input }, {}, { ms: n.ms });
    else if (n.k === "error") this.recorder.see("error", { part: "window", error: n.error, script: n.script, line: n.line, column: n.column }, {}, { error: true });
  }

  shortcut(shortcut: ShortcutName, view: PressView) {
    this.recorder.see("shortcut", { shortcut, view });
  }

  layout(state: unknown, loaded: boolean) {
    this.panes.layout(state, loaded);
  }

  /** A remote-control lease changed: only its start and end are kept, never the bot or what it said. */
  lease(l: RcLeaseView) {
    if (l.state === "ended") {
      if (this.leases.delete(l.run)) this.recorder.see("remote_control", { change: "end", reason: l.end_reason });
    } else if (l.state !== "pending" && !this.leases.has(l.run)) {
      this.leases.add(l.run);
      this.recorder.see("remote_control", { change: "start" });
    }
  }

  /** An error nothing handled in this process. */
  mainError(error: "error" | "rejection", e: unknown) {
    this.privacy.errors.add(e);
    this.recorder.see("error", { part: "main", error, ...codePlace(e instanceof Error ? e.stack : undefined) }, {}, { error: true });
  }

  /** Every press, crash and activation of the app. `viewOf` says which of the window's views some web contents are. */
  watchApp(app: App, viewOf: (contents: WebContents) => PressView, focused: () => BrowserWindow | null) {
    app.on("web-contents-created", (_e, contents) => {
      contents.on("input-event", (_ev, input) => {
        if (input.type !== "mouseDown") return;
        const view = viewOf(contents);
        const win = focused();
        this.presses.received({
          view,
          app_active: process.platform === "darwin" ? app.isActive() : win !== null,
          window_focused: win !== null,
          button: (input as { button?: string }).button ?? "left",
        });
      });
      contents.on("render-process-gone", (_ev, d) => {
        if (viewOf(contents) === "app") this.crash("window", d.reason);
      });
    });
    app.on("child-process-gone", (_e, d) => this.crash(d.type === "GPU" ? "gpu" : d.type === "Utility" ? "utility" : "other", d.reason));
    app.on("did-become-active", () => this.windowChange("app_active"));
    app.on("did-resign-active", () => this.windowChange("app_inactive"));
    process.on("uncaughtExceptionMonitor", (e) => this.mainError("error", e));
    // With a listener Electron no longer prints it, so this does.
    process.on("unhandledRejection", (e) => {
      console.error("axe-desktop: unhandled rejection:", e);
      this.mainError("rejection", e);
    });
    app.on("quit", () => this.recorder.stop());
  }

  private crash(part: string, reason: string) {
    if (reason !== "clean-exit") this.recorder.see("crash", { part, reason }, {}, { error: true });
  }

  watchWindow(win: BrowserWindow) {
    win.on("focus", () => this.windowChange("focus"));
    win.on("blur", () => this.windowChange("blur"));
    for (const [event, shown] of [["show", true], ["hide", false], ["minimize", false], ["restore", true]] as const)
      win.on(event as "show", () => {
        this.windowChange(event);
        this.panes.window(shown);
      });
    win.on("closed", () => {
      this.windowChange("closed");
      this.panes.layout(null, true);
    });
    let since = 0;
    win.on("unresponsive", () => (since = Date.now()));
    win.on("responsive", () => {
      if (since) this.recorder.see("freeze", { freeze: "unresponsive" }, {}, { ms: Date.now() - since });
      since = 0;
    });
  }

  private windowChange(change: string) {
    this.recorder.see("window", { change });
  }
}
