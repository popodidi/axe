/** Where the things a bot can point at (shared/chat-rc.ts `RC_TARGETS`) are on screen. */
import { useEffect, useState } from "react";
import { RC_TARGETS, targetText, type RcTarget } from "../shared/chat-rc";
import { rcError, type RcError } from "../shared/rc";
import { overlayCoversCanvas } from "./native-occlusion";

const CARD = '[data-testid="hud-card"]';
const PANE = '[data-pane="primary"]';
const THREAD = '[data-pane="thread"]';
const SELECTORS: Record<RcTarget, string[]> = {
  search: ['[data-testid="chrome-search"]'],
  chat: [CARD],
  "chat-title": [`${CARD} [data-testid="chat-title-trigger"]`],
  "chat-list": ['[data-testid="chat-rail-slot"][data-open]'],
  // An open thread's comes first: beside or over the chat, it is what the owner writes in.
  "message-box": [`${CARD} ${THREAD} [data-composer-row]`, `${CARD} ${PANE} [data-composer-row]`],
  thread: [`${CARD} ${THREAD}`],
  "chat-layout": ['[data-testid="chrome-chat-layout"]'],
  "chat-hide": ['[data-testid="chrome-chat-hide"]', '[data-testid="chrome-chat-show"]'],
  profile: ['[data-control="profile-menu"]'],
  theme: ['[data-testid="chrome-theme"]'],
  canvas: ['[data-testid="workspace"]'],
};

export type Box = { left: number; top: number; right: number; bottom: number };

const gone = (el: Element) => !!el.closest('[inert], [hidden], [aria-hidden="true"]') || getComputedStyle(el).visibility === "hidden";

/** Whether the owner can get to `el`, by scrolling if need be. */
export function onScreen(el: Element): boolean {
  if (gone(el)) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

const boxOf = (el: Element): Box | null => {
  if (gone(el)) return null;
  const r = el.getBoundingClientRect();
  const box = { left: Math.max(0, r.left), top: Math.max(0, r.top), right: Math.min(innerWidth, r.right), bottom: Math.min(innerHeight, r.bottom) };
  return box.right - box.left >= 1 && box.bottom - box.top >= 1 ? box : null;
};

/** The target's element and place, or null while it is not on screen or a dialog or menu lies over it. */
export function findTarget(at: string): { el: Element; box: Box } | null {
  const selectors = at.startsWith("pane:") ? [`[data-testid="canvas-workspace"] [data-pane-id="${CSS.escape(at.slice(5))}"]`] : (SELECTORS[at as RcTarget] ?? []);
  for (const s of selectors) {
    const el = document.querySelector(s);
    const box = el && boxOf(el);
    if (el && box) return overlayCoversCanvas(document, () => box) ? null : { el, box };
  }
  return null;
}

/** Why `at` cannot be pointed at, for the bot; null: it can. */
export function targetHidden(at: string): RcError | null {
  if (findTarget(at)) return null;
  const what = at.startsWith("pane:") ? `pane ${at.slice(5)}` : targetText(at);
  const open = at in RC_TARGETS && ["chat", "chat-title", "message-box"].includes(at) ? "show the chat first: axe rc set companion.form=side" : "show it first, or name another target";
  return rcError(409, "rc_occluded", `${what} is not on screen`, open);
}

const same = (a: Box | null, b: Box | null) => a === b || (!!a && !!b && a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom);

/** The place of `at`, followed while the window's layout moves; null while it is not on screen. */
export function useTargetBox(at: string | null): Box | null {
  const [box, setBox] = useState<Box | null>(() => (at ? (findTarget(at)?.box ?? null) : null));
  useEffect(() => {
    const look = () => {
      const now = at ? (findTarget(at)?.box ?? null) : null;
      setBox((was) => (same(was, now) ? was : now));
    };
    look();
    if (!at) return;
    const t = setInterval(look, 100);
    addEventListener("resize", look);
    return () => {
      clearInterval(t);
      removeEventListener("resize", look);
    };
  }, [at]);
  return box;
}

/** Puts a fixed element there (its size too, when given). */
export function putAt(el: HTMLElement | null, at: { left: number; top: number; width?: number; height?: number }): void {
  if (!el) return;
  for (const [k, v] of Object.entries(at)) el.style.setProperty(k, `${v}px`);
}

const GAP = 12;
const EDGE = 16;

/** The place for a card of `size` next to `box`, inside the window; null when no side has the room. */
export function beside(box: Box, size: { width: number; height: number }, win = { width: innerWidth, height: innerHeight }): { left: number; top: number } | null {
  const clamp = (v: number, max: number) => Math.round(Math.max(EDGE, Math.min(v, max - EDGE)));
  const left = clamp((box.left + box.right - size.width) / 2, win.width - size.width);
  const top = clamp((box.top + box.bottom - size.height) / 2, win.height - size.height);
  if (box.bottom + GAP + size.height + EDGE <= win.height) return { left, top: Math.round(box.bottom + GAP) };
  if (box.top - GAP - size.height >= EDGE) return { left, top: Math.round(box.top - GAP - size.height) };
  if (box.left - GAP - size.width >= EDGE) return { left: Math.round(box.left - GAP - size.width), top };
  if (box.right + GAP + size.width + EDGE <= win.width) return { left: Math.round(box.right + GAP), top };
  return null;
}
