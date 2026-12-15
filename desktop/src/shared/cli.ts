/**
 * The `axe` command on this Mac as the renderer sees it (axe-desktop-app.md
 * §3.4): every `axe` the user's shell finds (`which -a axe`, in PATH order)
 * plus the two places Desktop links its bundled CLI, each classified, and
 * what that means (installed, shadowed, stale). Paths only: no keys.
 */
import { InvalidPayload } from "./ipc";

/** `ours`: a symlink to this app's bundled `axe`. `stale`: a symlink to an
 * Axe Desktop bundle that is not this app (moved, deleted or another copy).
 * `manual`: anything else (a file, or a symlink elsewhere): never replaced
 * without the user's explicit confirmation, and then backed up. */
export type CliEntryKind = "ours" | "stale" | "manual";

export type CliEntry = {
  path: string;
  kind: CliEntryKind;
  /** The user's shell finds it (`which -a axe`). */
  onPath: boolean;
  /** Its directory is writable without admin rights. */
  writable: boolean;
  /** A symlink's target. */
  link?: string;
};

export type CliStatus = {
  /** This app's `axe` (`Contents/Resources/bin/axe`); null when it has none (development). */
  bundled: string | null;
  /** Why the bundled CLI cannot be linked from here (no bundle, run from the disk image or a translocated copy). */
  blocked: string | null;
  /** `/usr/local/bin/axe` (admin-owned on a fresh Mac) and `~/.local/bin/axe`, the fallback. */
  targets: { system: string; user: string };
  /** In PATH order, then the targets that are not on PATH. */
  entries: CliEntry[];
  /** What `axe` runs in the user's shell. */
  active: string | null;
  /** Where the bundled CLI is linked (the first `ours` entry). */
  installed: string | null;
  /** A manually installed `axe` exists: install needs an explicit switch. */
  manual: boolean;
  stale: boolean;
  /** The bundled CLI is linked, but another `axe` comes first on PATH. */
  shadowedBy: string | null;
  /** The bundled CLI is linked only in a directory not on PATH. */
  notOnPath: boolean;
  /** Commands for what needs admin rights (a stale link in a root-owned directory). */
  sudo: string[];
};

export type CliResult = { status: CliStatus; changed: string[]; backups: string[] };

export const validateCli = {
  install(v: unknown) {
    if (v === undefined) return [{ replace: false }] as const;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new InvalidPayload("install: an object");
    const r = v as Record<string, unknown>;
    for (const k of Object.keys(r)) if (k !== "replace") throw new InvalidPayload(`install: unknown field ${k}`);
    if (r.replace !== undefined && typeof r.replace !== "boolean") throw new InvalidPayload("replace: a boolean");
    return [{ replace: r.replace === true }] as const;
  },
  refresh(v: unknown) {
    return [v === true] as const;
  },
};
