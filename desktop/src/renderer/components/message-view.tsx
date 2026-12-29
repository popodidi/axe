/**
 * One message, Telegram parity: Markdown text, images (Quiet lightbox),
 * files, voice notes with their transcript, audio, video (never
 * autoplays), bot buttons at the bubble's foot, after the refs (locked on
 * the first press: no double submit; see `Buttons`),
 * reactions, edits and deletes of one's own messages (a tombstone keeps
 * the place), typed refs (Direction A, `@axe-os/ui` RefChip/RefDock: a ref
 * the text names is an inline chip with a hover preview; the others dock
 * under the text, 1-2 as compact cards, more as chips with "+N more"; a
 * click opens the Portal, a blob by a fresh signed link, `chat:N` switches
 * view) and the thread pill. A reply (`reply_to`, from Reply or a bot's
 * `axe chat send --reply-to`) shows a smaller, subdued quote bubble just
 * above its main bubble (reply-quote.tsx); a click on it scrolls to the
 * original.
 *
 * Every message sits in a solid bubble that leaves at least a small gap
 * (`--bubble-gap`) on its empty side and stops at a reading width
 * (`--bubble-max`). A message from the sender of the one before it sits
 * closer to it (`follows`). Hovered or focused, a small bar floats on the
 * bubble's top edge, at its right corner, overlapping the bubble so the
 * pointer never crosses a gap on its way to it: icon buttons with tooltips
 * for React, Reply (quote it in this chat's composer), Reply in thread (in
 * a thread's root: Show in chat; a thread's own messages: none) and Copy,
 * and an overflow menu for Edit and Delete (Delete asks first). The bar
 * stays while its menu is open. A right-click has the same actions
 * (`actions`, link-menu.ts).
 */
import { ActionMenu, AlertDialog, RefChip, RefDock, refView, Tooltip, type ActionItem, type RefView } from "@axe-os/ui";
import { useLinkDispatch } from "../canvas/link-context";
import type { LinkModifiers } from "../../shared/canvas/contract";
import { itemMenu, type ItemActions } from "../link-menu";
import { linkOptions, showInMainChat } from "../link-router";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  attachmentsOf,
  flagsOf,
  formLinksIn,
  isVoice,
  refsOf,
  type Attachment,
  type ChatMessage,
} from "../../shared/api-types";
import { parseRef, refWords } from "../../shared/refs";
import { newKey, unwrap, useAxe } from "../api";
import { useHubRefs as useRefs } from "../hub-client";
import { useHud, useHudStore } from "../hud-store";
import { isResizeDragging, onResizeDragEnd } from "../resize-drag";
import { Markdown as MarkdownText } from "./markdown";
import { ReplyQuote, who } from "./reply-quote";
import { DRAFT_TYPE } from "../../shared/privacy";
import { ReportCard } from "./report-card";
import { RetroCard } from "./retro-card";
import { SealedFormCard } from "./sealed-form-card";
import styles from "./message-view.module.css";

export const QUICK_REACTIONS = ["👍", "👀", "✅", "❤️"];

const TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

const time = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : TIME_FMT.format(d);
};

export { who };

const size = (n?: number | null) =>
  n == null ? "" : n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`;

function Attachments({ list, by, at }: { list: Attachment[]; by: string; at: string }) {
  const api = useAxe();
  const links = useLinkDispatch();
  const setPreview = useHud((s) => s.setPreview);
  if (!list.length) return null;
  const images = list.filter((a) => a.mime?.startsWith("image/"));
  const openBlob = (a: Attachment, e: LinkModifiers) => {
    if (links) {
      void links.openLink(`blob:${a.sha256}`, { name: a.name, ...linkOptions(e) });
    } else if (a.mime?.startsWith("image/")) {
      setPreview({ kind: "local_image", src: api.blobUrl(a.sha256), name: a.name });
    } else {
      void api.openPortal(`blob:${a.sha256}`);
    }
  };
  return (
    <>
      {images.length > 0 && (
        <div className={styles.images} data-count={Math.min(images.length, 4)}>
          {images.map((a) => (
            <button data-command="link.open"
              data-control="attachment-image"
              data-link={`blob:${a.sha256}`}
              data-item="image"
              data-name={a.name}
              key={a.sha256}
              type="button"
              className={styles.thumb}
              aria-label={`Open image ${a.name}`}
              onClick={(e) => {
                e.preventDefault();
                openBlob(a, e);
              }}
            >
              <img src={api.blobUrl(a.sha256)} alt={a.name} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {list
        .filter((a) => !a.mime?.startsWith("image/"))
        .map((a) =>
          a.mime === DRAFT_TYPE && by.startsWith("bot:") ? (
            <ReportCard key={a.sha256} blob={a.sha256} by={by.slice(4)} at={at} />
          ) : a.mime?.startsWith("video/") ? (
            <video key={a.sha256} data-item="file" data-link={`blob:${a.sha256}`} data-name={a.name} className={styles.video} src={api.blobUrl(a.sha256)} controls preload="metadata" />
          ) : a.mime?.startsWith("audio/") ? (
            <div key={a.sha256} data-item="file" data-link={`blob:${a.sha256}`} data-name={a.name} className={styles.audio} data-voice={isVoice(a) || undefined}>
              {!isVoice(a) && <span className={styles.fileName}>{a.name}</span>}
              <audio src={api.blobUrl(a.sha256)} controls preload="metadata" aria-label={isVoice(a) ? "Voice message" : a.name} />
            </div>
          ) : (
            <div key={a.sha256} data-item="file" data-link={`blob:${a.sha256}`} data-name={a.name} className={styles.file}>
              <button data-command="link.open"
                data-control="attachment-file"
                type="button"
                className={styles.fileOpen}
                aria-label={`Open file ${a.name}`}
                onClick={(e) => {
                  e.preventDefault();
                  openBlob(a, e);
                }}
              >
                <span className={styles.fileName}>{a.name}</span>
                <span className={styles.fileMeta}>
                  {[a.mime, size(a.size)].filter(Boolean).join(" · ")}
                </span>
              </button>
              <a data-control="attachment-download" className={styles.fileAction} href={api.blobUrl(a.sha256)} download={a.name}>
                Download
              </a>
            </div>
          ),
        )}
    </>
  );
}

/** The press a message's buttons got: from this view, or the server's record of it (a `button` message). */
export type Decision = { data: string };

/**
 * A bot's buttons, the message's actions (option A of task 3755): a row of
 * control-height buttons at the bubble's foot, after any ref cards and apart from
 * them, the first one solid (the action color), the rest outlined with the
 * control edge, so they read as actions and never as the pill-shaped ref
 * chips. One press per message: the pressed button spins, then shows a check
 * and the others turn disabled ("decided"); a press the server already
 * recorded (`decided`) shows the same after a reload.
 */
function Buttons({ chatId, m, readOnly, decided }: { chatId: number; m: ChatMessage; readOnly: boolean; decided?: Decision }) {
  const api = useAxe();
  const buttons = flagsOf(m).buttons ?? [];
  const [state, setState] = useState<{ data: string; status: "pending" | "done" } | null>(null);
  const [error, setError] = useState("");
  if (!buttons.length) return null;
  const chosen = state ?? (decided && buttons.some(([, d]) => d === decided.data) ? { data: decided.data, status: "done" as const } : null);
  const press = async (data: string) => {
    // One press per message: a second click while one is in flight or done
    // sends nothing.
    if (chosen || readOnly) return;
    setState({ data, status: "pending" });
    setError("");
    try {
      await unwrap(api.hubAction({ type: "pressButton", chatId, msgId: m.id, data, idempotencyKey: newKey() }));
      setState({ data, status: "done" });
    } catch (e) {
      setState(null);
      setError(e instanceof Error ? e.message : "The press failed");
    }
  };
  return (
    <div className={styles.buttons} role="group" aria-label="Bot actions" data-bot-actions data-decided={chosen?.status === "done" || undefined}>
      {buttons.map(([label, data], i) => {
        const mine = chosen?.data === data;
        return (
          <button data-command="message.press"
            data-control="message-button"
            key={data}
            type="button"
            className={styles.botButton}
            disabled={!!chosen || readOnly}
            aria-pressed={mine}
            aria-busy={(mine && chosen.status === "pending") || undefined}
            data-primary={(i === 0 && !chosen) || undefined}
            data-status={mine ? chosen.status : undefined}
            onClick={() => void press(data)}
          >
            {mine && (chosen.status === "done" ? <Icon name="check" /> : <span className={styles.spinner} aria-hidden="true" />)}
            <span className={styles.botLabel}>{label}</span>
          </button>
        );
      })}
      {error && (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </div>
  );
}

function Reactions({ chatId, m, me, readOnly }: { chatId: number; m: ChatMessage; me: string; readOnly: boolean }) {
  const api = useAxe();
  const reactions = flagsOf(m).reactions ?? {};
  const counts = new Map<string, number>();
  for (const e of Object.values(reactions)) counts.set(e, (counts.get(e) ?? 0) + 1);
  if (!counts.size) return null;
  const mine = reactions[me];
  return (
    <div className={styles.reactions}>
      {[...counts].map(([emoji, n]) => (
        <button data-command="message.press"
          data-control="message-reaction"
          key={emoji}
          type="button"
          className={styles.reaction}
          aria-pressed={mine === emoji}
          disabled={readOnly}
          onClick={() => void api.hubAction({ type: "editMessage", chatId, msgId: m.id, body: { react: mine === emoji ? "" : emoji } })}
        >
          {emoji} <span className={styles.count}>{n}</span>
        </button>
      ))}
    </div>
  );
}

const PREVIEW_REF_KINDS = new Set(["doc", "task", "run", "blob", "tunnel", "widget"]);
const CHAT_REF_KINDS = new Set(["chat", "bot"]);

/** The words a ref's open action shows: preview for supported primitives
 * (doc/task/run/blob/tunnel), chat navigation for chat/bot, Portal for the rest. */
const refAction = (v: RefView) => (PREVIEW_REF_KINDS.has(v.kind) || CHAT_REF_KINDS.has(v.kind) ? "Open" : "↗");
const refHint = (v: RefView) =>
  CHAT_REF_KINDS.has(v.kind)
    ? "Click to open chat · ⌘-click pane"
    : v.kind === "tunnel"
      ? "Click to preview · ⌘-click pane · ⌥-click browser"
      : "Click to preview · ⌘-click pane";

/** A message's refs as views, and how to open one. */
function useRefViews(m: ChatMessage) {
  const api = useAxe();
  const hud = useHudStore();
  const links = useLinkDispatch();
  const refs = refsOf(m);
  const got = useRefs(refs);
  const views = new Map<string, RefView>();
  for (const r of refs) {
    const e = got.get(r);
    // A failed request shows the plain ref, clickable, never "loading" forever.
    views.set(r, e === null ? { ...refView(r, undefined), status: "found" } : refView(r, e));
  }
  const open = (ref: string, modifiers: LinkModifiers = {}) => {
    if (links) {
      void links.openLink(ref, linkOptions(modifiers));
    } else {
      const p = parseRef(ref);
      if (p?.kind === "chat") showInMainChat(hud, Number(p.id));
      else void api.openPortal(ref);
    }
  };
  return { refs, views, open };
}

/** Message text without code and link text, where a `kind:id` word stays
 * text (markdown.tsx): a ref named only there still docks. */
const proseOf = (text: string) =>
  text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, " ");

/** The refs the text names inline (`known`), and the dock of the rest. */
function useRefParts(m: ChatMessage, text: string) {
  const { refs, views, open } = useRefViews(m);
  const key = JSON.stringify(refs);
  const known = useMemo(() => new Set<string>(JSON.parse(key)), [key]);
  const inline = useMemo(() => new Set(refWords(proseOf(text), known).map((w) => w.ref)), [text, known]);
  return {
    known,
    renderRef: (ref: string) => {
      const v = views.get(ref);
      return v ? <RefChip view={v} onOpen={open} openHint={refHint} className={styles.inlineRef} /> : ref;
    },
    dock: (
      <div className={styles.refs}>
        <RefDock views={refs.filter((r) => !inline.has(r)).map((r) => views.get(r)!)} onOpen={open} openHint={refHint} action={refAction} />
      </div>
    ),
    hasDock: refs.some((r) => !inline.has(r)),
  };
}

/** 16px stroke icons for the action bar. */
const ICONS = {
  react: (
    <>
      <circle cx="7.5" cy="8.5" r="5.5" />
      <path d="M5.5 10.2c.5.7 1.2 1 2 1s1.5-.3 2-1M5.7 6.8h.01M9.3 6.8h.01M13 1.5v4M11 3.5h4" />
    </>
  ),
  reply: <path d="M6 4 2.5 7.5 6 11M2.5 7.5H9a4.5 4.5 0 0 1 4.5 4.5v1" />,
  thread: (
    <>
      <path d="M2.5 3.5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H7l-3 2.5v-2.5h-.5a1 1 0 0 1-1-1z" />
      <path d="M5.5 5.5h5M5.5 8h3" />
    </>
  ),
  show: <path d="M8 2.5v8.5M4 7.5 8 11.5l4-4M3 13.5h10" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 3.5V3A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5" />
    </>
  ),
  check: <path d="m3 8.5 3.2 3L13 4.5" />,
  chevronDown: <path d="m4 6 4 4 4-4" />,
  more: (
    <>
      <circle cx="3.5" cy="8" r=".6" />
      <circle cx="8" cy="8" r=".6" />
      <circle cx="12.5" cy="8" r=".6" />
    </>
  ),
};

function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={styles.icon}>
      {ICONS[name]}
    </svg>
  );
}

/** An icon button with its name as a tooltip (and as its accessible name). */
function BarButton({ label, tip, children, ...rest }: { label: string; tip?: string; children: ReactNode } & Omit<ComponentProps<"button">, "children">) {
  const button: ReactElement = (
    <button type="button" className={styles.barButton} aria-label={label} {...rest}>
      {children}
    </button>
  );
  return <Tooltip content={tip ?? label}>{button}</Tooltip>;
}

/** Extra height beyond the cap before a message collapses, so a 1-2 line
 * overflow does not trade two lines of prose for a Show more button. */
export const COLLAPSE_HYSTERESIS = 48;
/** Fallback cap (matching 36vh at 900px) when CSS layout is absent (jsdom). */
export const FALLBACK_COLLAPSE_CAP = 324;

const FOCUSABLE_SELECTOR = 'a[href], button, input, select, textarea, [tabindex], [data-collapse-inert]';

/** One shared window resize listener for all CollapsibleText instances. */
const resizeListeners = new Set<() => void>();
const onWindowResize = () => {
  for (const fn of resizeListeners) fn();
};
function subscribeResize(fn: () => void) {
  if (resizeListeners.size === 0) window.addEventListener("resize", onWindowResize);
  resizeListeners.add(fn);
  return () => {
    resizeListeners.delete(fn);
    if (resizeListeners.size === 0) window.removeEventListener("resize", onWindowResize);
  };
}

/** Make interactive descendants clipped below the preview boundary non-focusable
 * (inert + tabindex=-1) while collapsed, and restore them when expanded. */
type ClippedFocusPlan = {
  el: HTMLElement;
  clipped: boolean;
};

function measureClippedFocus(container: HTMLElement): ClippedFocusPlan[] {
  const nodes = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  if (nodes.length === 0) return [];
  if (container.scrollTop !== 0) container.scrollTop = 0;
  const clip = container.getBoundingClientRect();
  // Mid-collapse the box is still taller than its cap: what ends up clipped
  // goes inert now, not when the fold finishes.
  const cap = container.parentElement?.querySelector<HTMLElement>(":scope > [data-collapse-cap]")?.offsetHeight ?? 0;
  const bottom = cap > 0 ? Math.min(clip.bottom, clip.top + cap) : clip.bottom;
  if (bottom <= 0) return [];
  const plan: ClippedFocusPlan[] = [];
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    plan.push({ el, clipped: r.bottom > bottom + 1 || r.top >= bottom - 2 });
  }
  return plan;
}

function applyClippedFocus(plan: ClippedFocusPlan[]) {
  for (const { el, clipped } of plan) {
    if (clipped) {
      if (!el.hasAttribute("data-collapse-inert")) {
        const prev = el.getAttribute("tabindex");
        el.setAttribute("data-collapse-prev-tabindex", prev ?? "");
        el.setAttribute("data-collapse-inert", "true");
        el.setAttribute("inert", "");
        el.setAttribute("tabindex", "-1");
      }
    } else if (el.hasAttribute("data-collapse-inert")) {
      el.removeAttribute("inert");
      el.removeAttribute("data-collapse-inert");
      const prev = el.getAttribute("data-collapse-prev-tabindex");
      el.removeAttribute("data-collapse-prev-tabindex");
      if (prev === null || prev === "") el.removeAttribute("tabindex");
      else el.setAttribute("tabindex", prev);
    }
  }
}

function syncClippedFocus(container: HTMLElement, collapsed: boolean) {
  if (!collapsed) {
    const nodes = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    for (const el of nodes) {
      if (!el.hasAttribute("data-collapse-inert")) continue;
      el.removeAttribute("inert");
      el.removeAttribute("data-collapse-inert");
      const prev = el.getAttribute("data-collapse-prev-tabindex");
      el.removeAttribute("data-collapse-prev-tabindex");
      if (prev === null || prev === "") el.removeAttribute("tabindex");
      else el.setAttribute("tabindex", prev);
    }
    return;
  }
  applyClippedFocus(measureClippedFocus(container));
}

/** Shared batch queue so many collapsed messages resizing at once perform one
 * read pass followed by one write pass instead of N forced synchronous layouts. */
const pendingClippedSync = new Set<HTMLElement>();
let clippedSyncScheduled = false;

function scheduleClippedFocusSync(container: HTMLElement) {
  pendingClippedSync.add(container);
  if (clippedSyncScheduled) return;
  clippedSyncScheduled = true;
  queueMicrotask(() => {
    clippedSyncScheduled = false;
    const containers = [...pendingClippedSync];
    pendingClippedSync.clear();
    const plans: ClippedFocusPlan[][] = [];
    for (const c of containers) {
      if (c.isConnected) plans.push(measureClippedFocus(c));
    }
    for (const plan of plans) {
      applyClippedFocus(plan);
    }
  });
}

/** A running expand/collapse height animation and how much it changes the box
 * (negative when folding), read by the message list to hold its scroll. */
export type ToggleMotion = { anim: Animation; delta: number };
const toggleMotions = new WeakMap<HTMLElement, ToggleMotion>();

/** The expand/collapse animation running inside message element `root`, if any. */
export function toggleMotion(root: Element): ToggleMotion | null {
  const el = root.querySelector<HTMLElement>('[data-testid="message-text-content"]');
  const motion = el ? toggleMotions.get(el) : undefined;
  return motion && motion.anim.playState !== "finished" && motion.anim.playState !== "idle" ? motion : null;
}

/** The shared disclosure timing (an ease-out over --duration-disclosure), or null
 * for an instant change: reduced motion zeroes the token, jsdom lacks animate(). */
function disclosureTiming(el: HTMLElement): KeyframeAnimationOptions | null {
  if (typeof el.animate !== "function") return null;
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const css = getComputedStyle(el);
  const duration = parseFloat(css.getPropertyValue("--duration-disclosure"));
  if (!(duration > 0)) return null;
  return { duration, easing: css.getPropertyValue("--ease-layout").trim() || "ease-out" };
}

/** Wraps long rendered message content (prose, transcript, and attachments/image
 * galleries) behind a viewport-responsive height cap with a soft fade and
 * accessible Show more / Show less toggle. Sealed forms, ref cards and bot
 * decision buttons stay outside so they remain visible and reachable. */
function CollapsibleContent({
  expanded,
  onToggle,
  contentKey,
  children,
}: {
  expanded: boolean;
  onToggle: (next: boolean) => void;
  contentKey: string;
  children: ReactNode;
}) {
  const contentId = useId();
  const capRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const guardedRef = useRef(false);
  const collapsedRef = useRef(false);
  /** The box height when the toggle was pressed: the next commit animates from it. */
  const fromRef = useRef<number | null>(null);
  const animRef = useRef<Animation | null>(null);
  const [fit, setFit] = useState<"measure" | "short" | "long">("measure");

  const measure = useCallback(() => {
    const el = contentRef.current;
    if (!el) return;
    const innerHeight = innerRef.current?.scrollHeight ?? 0;
    const naturalHeight = Math.max(el.scrollHeight, innerHeight);
    // Without layout (jsdom), scrollHeight is 0: skip redundant re-renders.
    if (naturalHeight === 0) return;
    const cap = capRef.current?.offsetHeight || FALLBACK_COLLAPSE_CAP;
    const next = naturalHeight > cap + COLLAPSE_HYSTERESIS ? "long" : "short";
    setFit((prev) => (prev === next ? prev : next));
  }, []);

  const collapsible = fit === "long";
  const collapsed = collapsible && !expanded;
  const measuring = fit === "measure" && !expanded;

  const onMediaSettled = useCallback(() => {
    measure();
    const el = contentRef.current;
    if (el && collapsedRef.current) syncClippedFocus(el, true);
  }, [measure]);

  useLayoutEffect(() => {
    measure();
    const el = contentRef.current;
    const inner = innerRef.current;
    if (!el) return;
    let dirty = false;
    const onResize = () => {
      if (isResizeDragging()) {
        dirty = true;
        return;
      }
      measure();
    };
    // Observe the unclipped inner wrapper so async image loads and layout
    // reflows re-evaluate overflow even while the outer clip is capped.
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
    ro?.observe(inner ?? el);
    const unsub = subscribeResize(onResize);
    const unsubDragEnd = onResizeDragEnd(() => {
      if (!dirty) return;
      dirty = false;
      measure();
    });
    return () => {
      ro?.disconnect();
      unsub();
      unsubDragEnd();
    };
  }, [contentKey, measure]);

  // Expand/collapse: the box's max-height runs from where it was (the cap, its
  // full height, or mid-way when interrupted) to its new layout, while the
  // content keeps its width, so nothing inside reflows. Runs before paint.
  useLayoutEffect(() => {
    const from = fromRef.current;
    fromRef.current = null;
    const el = contentRef.current;
    if (from === null || !el) return;
    animRef.current?.cancel();
    animRef.current = null;
    const timing = disclosureTiming(el);
    if (!timing) return;
    const to = el.getBoundingClientRect().height;
    if (Math.abs(to - from) < 1) return;
    const anim = el.animate(
      [
        { maxHeight: `${from}px`, overflow: "hidden" },
        { maxHeight: `${to}px`, overflow: "hidden" },
      ],
      timing,
    );
    animRef.current = anim;
    toggleMotions.set(el, { anim, delta: to - from });
    const settle = () => {
      if (toggleMotions.get(el)?.anim === anim) toggleMotions.delete(el);
      if (animRef.current !== anim) return;
      animRef.current = null;
      if (collapsedRef.current) scheduleClippedFocusSync(el);
    };
    anim.addEventListener("finish", settle);
    anim.addEventListener("cancel", settle);
  }, [collapsed]);
  useEffect(() => () => animRef.current?.cancel(), []);

  useLayoutEffect(() => {
    collapsedRef.current = collapsed;
    const el = contentRef.current;
    const inner = innerRef.current;
    if (!el) return;
    if (!collapsed) {
      if (guardedRef.current) {
        syncClippedFocus(el, false);
        guardedRef.current = false;
      }
      return;
    }
    guardedRef.current = true;
    scheduleClippedFocusSync(el);
    let dirty = false;
    const resync = () => scheduleClippedFocusSync(el);
    const onResize = () => {
      if (isResizeDragging()) {
        dirty = true;
        return;
      }
      resync();
    };
    const mo = typeof MutationObserver === "function" ? new MutationObserver(resync) : null;
    mo?.observe(el, { childList: true, subtree: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
    ro?.observe(el);
    if (inner) ro?.observe(inner);
    const unsub = subscribeResize(onResize);
    const unsubDragEnd = onResizeDragEnd(() => {
      if (!dirty) return;
      dirty = false;
      resync();
    });
    return () => {
      pendingClippedSync.delete(el);
      mo?.disconnect();
      ro?.disconnect();
      unsub();
      unsubDragEnd();
    };
  }, [collapsed, contentKey]);

  return (
    <>
      <div
        className={styles.textClip}
        data-collapsible={collapsible || undefined}
        data-collapsed={collapsed || undefined}
        data-measuring={measuring || undefined}
        data-testid="message-text-clip"
      >
        <span ref={capRef} className={styles.collapseCap} aria-hidden="true" data-collapse-cap="" />
        <div
          ref={contentRef}
          id={contentId}
          className={styles.textContent}
          data-testid="message-text-content"
          onLoadCapture={onMediaSettled}
          onErrorCapture={onMediaSettled}
        >
          <div ref={innerRef} className={styles.textInner}>
            {children}
          </div>
        </div>
        {collapsible && <div className={styles.textFade} data-shown={collapsed || undefined} aria-hidden="true" data-testid="message-text-fade" />}
      </div>
      {collapsible && (
        <button data-command="chat.expand"
          type="button"
          className={styles.expandToggle}
          aria-expanded={expanded}
          aria-controls={contentId}
          data-testid="message-expand-toggle"
          onClick={() => {
            fromRef.current = contentRef.current?.getBoundingClientRect().height ?? null;
            onToggle(!expanded);
          }}
        >
          <span className={styles.chevron} data-open={expanded || undefined}>
            <Icon name="chevronDown" />
          </span>
          {/* Sized to the wider of both labels, so the button keeps its width. */}
          <span className={styles.toggleLabel} data-alt={expanded ? "Show more" : "Show less"}>
            <span>{expanded ? "Show less" : "Show more"}</span>
          </span>
        </button>
      )}
    </>
  );
}

export type MessageViewProps = {
  chatId: number;
  m: ChatMessage;
  me: string;
  inThread: boolean;
  readOnly: boolean;
  canThread: boolean;
  /** Just arrived: it fades and rises into place (one's own send from the composer, further). */
  entering?: "sent" | "received";
  /** The message before it has the same sender: it sits closer. */
  follows?: boolean;
  /** Briefly marked: a jump from its thread landed here. */
  flash?: boolean;
  /** Whether a very long message is expanded beyond its collapsed preview. */
  expanded?: boolean;
  /** Toggle long-message expansion (coordinated with the list's scroll stability). */
  onToggleExpand?: (id: number, expanded: boolean) => void;
  /** The press its buttons already got (chat-surface.tsx reads it from the `button` messages). */
  decided?: Decision;
  /** The message this one replies to, when it is in the loaded list. */
  quoted?: ChatMessage;
  /** Its quote's click: scroll to the original (loading history until it is there). */
  onShowQuoted?: (id: number) => void;
  /** A thread's root in the thread pane: Show in chat scrolls the main chat to it. */
  onShowInChat?: () => void;
  onOpenThread: (m: ChatMessage, opener: HTMLElement) => void;
};

export const MessageView = memo(function MessageView({
  chatId,
  m,
  me,
  inThread,
  readOnly,
  canThread,
  entering,
  follows = false,
  flash = false,
  expanded,
  onToggleExpand,
  decided,
  quoted,
  onShowQuoted,
  onShowInChat,
  onOpenThread,
}: MessageViewProps) {
  const api = useAxe();
  const replyTo = useHud((s) => s.replyTo);
  const links = useLinkDispatch();
  const f = flagsOf(m);
  const own = m.sender === me;
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [picker, setPicker] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [localExpanded, setLocalExpanded] = useState(false);
  const isExpanded = expanded ?? localExpanded;
  const handleToggleExpand = (next: boolean) => (onToggleExpand ? onToggleExpand(m.id, next) : setLocalExpanded(next));
  const atts = attachmentsOf(m);
  const voice = atts.find(isVoice);
  const refs = useRefParts(m, m.text);

  const act = async (p: Promise<unknown>) => {
    setError("");
    try {
      await p;
    } catch (e) {
      setError(e instanceof Error ? e.message : "That failed");
    }
  };
  const saveEdit = () => {
    if (editing === null || !editing.trim()) return;
    void act(unwrap(api.hubAction({ type: "editMessage", chatId, msgId: m.id, body: { text: editing } }))).then(() => setEditing(null));
  };
  const onEditKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setEditing(null);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      saveEdit();
    }
  };

  let body: ReactNode;
  if (f.deleted) body = <p className={styles.tombstone}>Message deleted</p>;
  else if (m.kind === "button")
    body = (
      <p className={styles.press}>
        Pressed <strong>{f.press?.label ?? m.text}</strong>
      </p>
    );
  else if (editing !== null)
    body = (
      <textarea data-command="message.press"
        data-control="message-edit"
        className={styles.editor}
        aria-label="Edit message"
        spellCheck
        value={editing}
        autoFocus
        onChange={(e) => setEditing(e.target.value)}
        onKeyDown={onEditKey}
      />
    );
  else if (f.retro) body = <RetroCard card={f.retro} chatId={chatId} msgId={m.id} readOnly={readOnly} />;
  else if (f.form) body = <SealedFormCard card={f.form} readOnly={readOnly} />;
  else {
    const transcript = voice && f.transcript;
    // A form link pasted as text (before `--channel chat`): a card in its place.
    const links = formLinksIn(m.text);
    const prose = links.reduce((t, l) => t.replace(l, ""), m.text);
    const hasProse = !!prose.trim();
    const transcriptText = voice ? (transcript ? (transcript.text?.trim() || transcript.error || "empty") : "pending") : "";
    const attachmentKey = atts.map((a) => `${a.sha256}:${a.mime ?? ""}:${a.name}`).join("\0");
    const hasCollapsible = hasProse || voice || atts.length > 0;
    body = (
      <>
        {hasCollapsible && (
          <CollapsibleContent
            expanded={isExpanded}
            onToggle={handleToggleExpand}
            contentKey={`${prose}\0${transcriptText}\0${attachmentKey}`}
          >
            {hasProse && <MarkdownText text={prose} refs={refs.known} renderRef={refs.renderRef} />}
            {voice && (
              <p className={styles.transcript} aria-live="polite">
                {transcript
                  ? transcript.text?.trim()
                    ? transcript.text
                    : `Transcription failed${transcript.error ? `: ${transcript.error}` : ": no speech recognized"}`
                  : "Transcribing…"}
              </p>
            )}
            {atts.length > 0 && <Attachments list={atts} by={m.sender} at={m.at} />}
          </CollapsibleContent>
        )}
        {links.map((l) => (
          <SealedFormCard key={l} card={{ id: "", link: l, purpose: "", expires: "", state: "open" }} readOnly={readOnly} />
        ))}
      </>
    );
  }

  const showThreadAction = !inThread && !readOnly && !f.deleted && m.kind !== "button";
  // A thread's root belongs to the main chat: its pane offers Show in chat instead.
  const showReplyAction = !readOnly && !f.deleted && m.kind !== "button" && !onShowInChat;
  const more: ActionItem[] = [];
  if (f.run && links) more.push({ label: "View run", onSelect: (e) => void links.openLink(`run:bot/${f.run}`, linkOptions(e)) });
  const copy = () =>
    void api
      .copyText(m.text)
      .then((r) => {
        if (!r.ok) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  // What this person may do with the message here: the buttons and the right-click menu both read it.
  const actions: ItemActions = {};
  if (!f.deleted && editing === null) {
    if (showReplyAction) actions.reply = () => replyTo(chatId, m);
    // Closing the thread gives the focus back to its button.
    if (showThreadAction && canThread) actions.thread = (at) => onOpenThread(m, at!.querySelector<HTMLElement>('[data-control="message-reply-in-thread"]') ?? at!);
    if (m.text) actions.text = copy;
    if (own && !readOnly && m.kind === "text" && !f.form) actions.edit = () => setEditing(m.text);
    if (own && !readOnly) actions.delete = () => setConfirmDelete(true);
  }
  if (actions.edit) more.push({ label: "Edit", onSelect: () => actions.edit?.() });
  if (actions.delete) more.push({ label: "Delete…", danger: true, onSelect: () => actions.delete?.() });
  const hasReply = m.reply_to != null && !f.deleted;
  return (
    <article
      ref={itemMenu(actions)}
      className={styles.message}
      data-own={own || undefined}
      data-reply={hasReply || undefined}
      data-entering={entering}
      data-follows={follows || undefined}
      data-flash={flash || undefined}
      data-bar={picker || undefined}
      data-message-id={m.id}
      aria-label={`${who(m.sender, me)} ${time(m.at)}`}
    >
      {hasReply && <ReplyQuote original={quoted} me={me} onShow={() => onShowQuoted?.(m.reply_to!)} />}
      <div className={styles.bubble} data-testid="message-bubble">
        <header className={styles.meta}>
          <span className={styles.sender}>{who(m.sender, me)}</span>
          <time className={styles.time} dateTime={m.at}>
            {time(m.at)}
          </time>
          {f.edited_at && !f.deleted && <span className={styles.edited}>edited</span>}
          {f.hop_capped && <span className={styles.guard}>hop capped</span>}
          {f.throttled && <span className={styles.guard}>{f.throttled.replace(/_/g, " ")}</span>}
        </header>
        <div className={styles.body}>{body}</div>
        {!f.deleted && refs.hasDock && refs.dock}
        {!f.deleted && <Buttons chatId={chatId} m={m} readOnly={readOnly} decided={decided} />}
        {!f.deleted && <Reactions chatId={chatId} m={m} me={me} readOnly={readOnly} />}
        {!inThread && m.thread && m.thread.reply_count > 0 && (
          <button data-command="chat.open" data-control="message-open-thread" type="button" className={styles.threadPill} onClick={(e) => onOpenThread(m, e.currentTarget)}>
            ↳ {m.thread.reply_count} {m.thread.reply_count === 1 ? "reply" : "replies"}
          </button>
        )}
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
        {!f.deleted && editing === null && (
          <div className={styles.actions} role="toolbar" aria-label="Message actions">
            {picker ? (
              <>
                {QUICK_REACTIONS.map((e) => (
                  <button data-command="message.press"
                    data-control="message-react"
                    key={e}
                    type="button"
                    className={styles.barButton}
                    aria-label={`React ${e}`}
                    onClick={() => {
                      setPicker(false);
                      void act(unwrap(api.hubAction({ type: "editMessage", chatId, msgId: m.id, body: { react: e } })));
                    }}
                  >
                    {e}
                  </button>
                ))}
                <button data-command="message.press" data-control="message-react-close" type="button" className={styles.barButton} aria-label="Close reactions" onClick={() => setPicker(false)}>
                  ×
                </button>
              </>
            ) : (
              <>
                {!readOnly && (
                  <BarButton data-command="message.press" data-control="message-react" label="React" onClick={() => setPicker(true)}>
                    <Icon name="react" />
                  </BarButton>
                )}
                {onShowInChat && (
                  <BarButton data-command="chat.jump" data-control="message-show-in-chat" label="Show in chat" onClick={onShowInChat}>
                    <Icon name="show" />
                  </BarButton>
                )}
                {actions.reply && (
                  <BarButton data-command="message.send" data-control="message-reply" label="Reply" onClick={() => actions.reply?.()}>
                    <Icon name="reply" />
                  </BarButton>
                )}
                {showThreadAction && (
                  <BarButton data-command="thread.start"
                    data-control="message-reply-in-thread"
                    label="Reply in thread"
                    tip={canThread ? "Reply in thread" : "This server does not support threads"}
                    disabled={!actions.thread}
                    onClick={(e) => actions.thread?.(e.currentTarget)}
                  >
                    <Icon name="thread" />
                  </BarButton>
                )}
                {actions.text && (
                  <BarButton data-command="clipboard.copy" data-control="message-copy" label={copied ? "Copied" : "Copy"} onClick={() => actions.text?.()}>
                    <Icon name={copied ? "check" : "copy"} />
                  </BarButton>
                )}
                {more.length > 0 && (
                  <ActionMenu
                    data-command="message.press"
                    label="More actions"
                    items={more}
                    trigger={
                      <button data-control="message-more" type="button" className={styles.barButton}>
                        <Icon name="more" />
                      </button>
                    }
                  />
                )}
              </>
            )}
          </div>
        )}
      </div>
      <AlertDialog data-command="message.delete"
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this message?"
        description="It is replaced by “Message deleted” for everyone in the chat."
        confirmLabel="Delete"
        onConfirm={() => unwrap(api.hubAction({ type: "editMessage", chatId, msgId: m.id, body: { delete: true } }))}
      />
    </article>
  );
});

