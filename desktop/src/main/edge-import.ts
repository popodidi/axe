/**
 * Axe Edge's first launch: bring over the profiles of the edge build used
 * before (task 4217). Until Axe Edge existed, an edge build was the one app
 * on the edge update channel, and its data is Axe's (`Axe Desktop`
 * userData, `settings.json` `updateChannel: "edge"`). When Axe Edge has no
 * `profiles.json` yet and that build's settings say edge, Axe Edge asks
 * once, "Import profiles from Axe?".
 *
 * Importing copies, under the same ids, each remote profile's name, server
 * URL and client settings, the canvas and companion state of those
 * profiles (`workspaces.json`, `ui-state.json`), the active profile, and
 * the app settings (theme, notifications, voice model, remote control).
 * Nothing secret moves: keys are sealed to Axe's Keychain item, so each
 * imported profile signs in again (Settings, or `axe token pair`). A local
 * node stays with Axe (each imported profile has it off), and a local
 * server's data stays with Axe (local profiles are not imported: Axe Edge
 * runs its own on 127.0.0.1:8791). Axe's files are only read.
 *
 * Asked once: the answer is kept in `edge-import.json`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROFILE_ID } from "../shared/profiles";

export const MARK = "edge-import.json";

type Remote = { id: string; name: string; url: string; client: Record<string, unknown> };

export type ImportPlan = {
  /** Axe's userData folder. */
  from: string;
  /** Axe Edge's. */
  to: string;
  profiles: Remote[];
  active: string | null;
};

const read = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function write(file: string, v: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

/** Whether Axe Edge has run on this Mac (`dir`: its userData): it has profiles, or asked about importing. */
export const edgeHasRun = (dir: string) => existsSync(join(dir, "profiles.json")) || existsSync(join(dir, MARK));

/** What to offer: null when Axe Edge already has profiles or was asked, or Axe was not on edge or has no remote profile. */
export function importPlan(o: { from: string; to: string }): ImportPlan | null {
  if (edgeHasRun(o.to)) return null;
  const profiles = obj(read(join(o.from, "profiles.json")));
  const settings = obj(read(join(o.from, "settings.json")));
  const channel = settings.updateChannel ?? obj(profiles.app).updateChannel;
  if (channel !== "edge" || !Array.isArray(profiles.profiles)) return null;
  const remote: Remote[] = [];
  for (const p of profiles.profiles.map(obj)) {
    const server = obj(p.server);
    if (typeof p.id !== "string" || !PROFILE_ID.test(p.id) || server.mode !== "remote" || typeof server.url !== "string") continue;
    const { rcClientId: _rc, lastChatId: _chat, ...client } = obj(p.client);
    remote.push({ id: p.id, name: typeof p.name === "string" ? p.name : p.id, url: server.url, client });
  }
  if (!remote.length) return null;
  const active = typeof profiles.active === "string" && remote.some((p) => p.id === profiles.active) ? profiles.active : null;
  return { from: o.from, to: o.to, profiles: remote, active };
}

/** Writes Axe Edge's profiles, state and settings from the plan, and the mark. */
export function runImport(plan: ImportPlan, now = Date.now()) {
  const ids = new Set(plan.profiles.map((p) => p.id));
  write(join(plan.to, "profiles.json"), {
    version: 1,
    active: plan.active ?? plan.profiles[0].id,
    profiles: plan.profiles.map((p) => ({ id: p.id, name: p.name, server: { mode: "remote", url: p.url }, node: { enabled: false }, client: p.client })),
    secrets: {},
  });
  for (const f of ["workspaces.json", "ui-state.json"]) {
    const v = obj(read(join(plan.from, f)));
    if (v.version !== 1) continue;
    const entries = Object.fromEntries(Object.entries(obj(v.workspaces)).filter(([k]) => ids.has(k)));
    if (Object.keys(entries).length) write(join(plan.to, f), { version: 1, workspaces: entries });
  }
  const settings = obj(read(join(plan.from, "settings.json")));
  if (Object.keys(settings).length) write(join(plan.to, "settings.json"), settings);
  write(join(plan.to, MARK), { at: new Date(now).toISOString(), from: plan.from, imported: [...ids] });
}

/** Keeps "Start fresh": never asked again. */
export function declineImport(plan: ImportPlan, now = Date.now()) {
  write(join(plan.to, MARK), { at: new Date(now).toISOString(), from: plan.from, imported: [] });
}

/** The question's detail line. */
export function importDetail(plan: ImportPlan): string {
  const names = plan.profiles.map((p) => p.name).join(", ");
  return `Axe Edge found ${plan.profiles.length === 1 ? "a profile" : `${plan.profiles.length} profiles`} from the edge build of Axe you used before: ${names}. Importing copies their servers, names and layout; sign in to each again (keys stay with Axe). A local node keeps running in Axe.`;
}
