/**
 * The menu bar icon: the Axe mark as a macOS Template image (black with
 * alpha only, so macOS tints it for a light or dark menu bar), 16 px for
 * 1x and 32 px for 2x. The solid mark when connected, the mark dimmed when
 * not, and the dimmed mark with a dot when something failed. The PNGs are
 * drawn from web/app/icon.svg by scripts/make_icons.mjs (checked in,
 * tests: src/main/app-icon.test.ts) and inlined into Main's bundle.
 */
import failed1x from "./icons/failed.png?inline";
import failed2x from "./icons/failed@2x.png?inline";
import offline1x from "./icons/offline.png?inline";
import offline2x from "./icons/offline@2x.png?inline";
import ok1x from "./icons/ok.png?inline";
import ok2x from "./icons/ok@2x.png?inline";
import type { TrayLook } from "./tray-menu";

const URLS: Record<TrayLook, { x1: string; x2: string }> = {
  ok: { x1: ok1x, x2: ok2x },
  offline: { x1: offline1x, x2: offline2x },
  failed: { x1: failed1x, x2: failed2x },
};

const bytes = (url: string) => Buffer.from(url.slice(url.indexOf(",") + 1), "base64");

/** The PNGs for the 1x (16 px) and 2x (32 px) representations. */
export function trayPngs(look: TrayLook) {
  return { x1: bytes(URLS[look].x1), x2: bytes(URLS[look].x2) };
}
