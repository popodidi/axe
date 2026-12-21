/**
 * The `axe` command in the user's shell, as the renderer sees it
 * (axe-desktop-app.md §3.4): every `axe` on the login shell's PATH (what
 * `which -a axe` lists) and at the two places Desktop links it, classified,
 * plus what Desktop may do about it. Main inspects and changes the
 * filesystem (`main/cli/cli-installer.ts`); the renderer only asks.
 */
import { InvalidPayload } from "./ipc";

/**
 * - `bundled`: a symlink to this app's `Contents/Resources/bin/axe`.
 * - `stale`: a symlink an Axe Desktop made into an app bundle that is gone
 *   or is not this one (the app moved or was replaced); Desktop repairs it.
 * - `manual`: anything else (a file, a Homebrew or cargo symlink, a broken
 *   link of someone else's). Desktop never changes it without an explicit
 *   switch, and then keeps a backup.
 * - `app`: in Axe Edge, a symlink to the installed Axe's `axe` (`owner`).
 */
export type CliKind = "bundled" | "stale" | "manual" | "app";

export type CliEntry = {
  path: string;
  kind: CliKind;
  /** A symlink's target as written. */
  target?: string;
  /** Whether its directory is on the shell's PATH (else only a link spot). */
  onPath: boolean;
};

export type CliStatus = {
  /** The binary inside the app (null: not packaged with one, e.g. dev). */
  bundled: string | null;
  /** In PATH order, then the link spots that are not on PATH. */
  entries: CliEntry[];
  /** What `axe` runs in a new shell: the first on PATH. */
  active: CliEntry | null;
  /** Where Desktop's link is (the first one that is current). */
  installed: string | null;
  /** A manual `axe` exists: the first-run checkbox starts unchecked. */
  manual: boolean;
  /** An `axe` earlier on PATH hides Desktop's link. */
  shadow: { by: string; hides: string } | null;
  /** Axe Edge with Axe (stable) installed: Axe's bundled `axe`. The `axe`
   * in the user's shell is Axe's then; Axe Edge never links or repairs one
   * (its agent runs use its own bundled `axe` either way). */
  owner: string | null;
  /** The user link directory (`~/.local/bin`) and whether PATH has it. */
  userDir: string;
  userDirOnPath: boolean;
  /** The line to add to a shell profile when the link landed off PATH
   * (Desktop never edits ~/.zshrc). */
  pathLine: string;
};

export type CliInstallOptions = {
  /** Replace a manual `axe` at the link spot (it is kept as `axe.bak`). */
  replaceManual?: boolean;
  /** Ask for an administrator password to write /usr/local/bin (macOS). */
  admin?: boolean;
};

export type CliInstallResult =
  | { outcome: "installed" | "already" | "repaired"; path: string; backup?: string; offPath: boolean; status: CliStatus }
  /** A manual `axe` sits where the link would go: nothing changed. */
  | { outcome: "manual_present"; path: string; status: CliStatus }
  /** Axe Edge with Axe installed: `axe` is Axe's (`path`, its bundled one); nothing changed. */
  | { outcome: "owned"; path: string; status: CliStatus };

export function validateInstall(v: unknown): [CliInstallOptions] {
  if (v === undefined) return [{}];
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new InvalidPayload("options: an object");
  const r = v as Record<string, unknown>;
  const out: CliInstallOptions = {};
  for (const [k, x] of Object.entries(r)) {
    if (k !== "replaceManual" && k !== "admin") throw new InvalidPayload(`options: unknown field ${k}`);
    if (x === undefined) continue;
    if (typeof x !== "boolean") throw new InvalidPayload(`${k}: a boolean`);
    out[k] = x;
  }
  return [out];
}
