/**
 * The `axe` command's state (shared/cli.ts), read from Main once on launch
 * and again after every install, repair or recheck; and the words the
 * Settings row and the launch banner use for it.
 */
import { useCallback, useEffect, useState } from "react";
import type { CliStatus } from "../shared/cli";
import { useAxe } from "./api";

export function useCliStatus(): [CliStatus | null, (s: CliStatus | null, refresh?: boolean) => void] {
  const api = useAxe();
  const [status, setStatus] = useState<CliStatus | null>(null);
  useEffect(() => {
    let live = true;
    void api.getCliStatus().then((r) => live && r.ok && setStatus(r.value));
    return () => {
      live = false;
    };
  }, [api]);
  // A new status from an action, or null to read it again.
  const update = useCallback(
    (s: CliStatus | null, refresh = false) => {
      if (s) setStatus(s);
      else void api.getCliStatus(refresh).then((r) => r.ok && setStatus(r.value));
    },
    [api],
  );
  return [status, update];
}

/** Stale links Desktop can fix itself (no admin rights). */
export const repairable = (s: CliStatus) => s.entries.some((e) => e.kind === "stale" && e.writable && (e.path === s.targets.system || e.path === s.targets.user));

/** One line on where `axe` stands. */
export function cliSummary(s: CliStatus): string {
  const mine = s.entries.filter((e) => e.kind === "manual").map((e) => e.path);
  if (s.installed) {
    if (s.shadowedBy) return `Linked at ${s.installed}, but your shell runs ${s.shadowedBy} first: it shadows Axe Desktop's axe`;
    if (s.notOnPath) return `Linked at ${s.installed}, which is not on your PATH; add its folder to PATH in your shell profile`;
    return `Installed: ${s.installed} runs Axe Desktop's axe`;
  }
  if (mine.length) return `Your shell runs your own axe (${s.active ?? mine[0]}); Axe Desktop keeps using its bundled copy for itself`;
  if (s.blocked) return s.blocked;
  return "Not installed: Axe Desktop's axe is not on your PATH";
}
