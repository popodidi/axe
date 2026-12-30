/**
 * One running bot-made widget, seen from its host: takes each message the
 * widget sends, decides what it may have, and answers. Desktop and the phone
 * run the same one; each brings its web view, the way messages travel, and
 * the clicks and key presses it saw itself.
 *
 * Nothing in a message is trusted. A widget reads only the views its manifest
 * asks for and `TIER2_ALLOWED_VIEW_KINDS` allows, writes nothing, and opens an
 * item or address only right after a press the host saw, one per press.
 */
import { viewKey, type AxeDataHub, type ViewSnapshot } from "@axe-os/data-hub";
import { boundPaneUiState, type LinkModifiers, type PaneBadge, type ReadinessState, type ResourceOpenRef, type WidgetManifest } from "./widget-contract";
import {
  authorizeTier2Capabilities,
  forWidget,
  isTouchScopeAuthorized,
  validateLinkModifiers,
  validateOpenResourceRef,
  validateTier2ViewSpec,
  type HostToSandboxMessage,
  type SandboxToHostMessage,
  type WidgetBlockedEvent,
} from "./widget-sandbox";

/** How long after a click or key press in a widget it may open a link. */
export const LINK_PRESS_MS = 1000;

/** How a widget says it is doing. */
export type WidgetHealth = {
  status: "loading" | "ready" | "error";
  readiness: ReadinessState;
  readinessDetail?: string;
  error: string | null;
};

type Init = Extract<HostToSandboxMessage, { type: "init" }>;

export type WidgetSessionDeps = {
  manifest: WidgetManifest;
  hub: Pick<AxeDataHub, "subscribe" | "touch">;
  post: (message: HostToSandboxMessage) => void;
  /** The widget is out of sight: it gets no data until `setPaused(false)`. */
  paused: boolean;
  now?: () => number;
  /** The most views it may have open at once; without one, any number. */
  maxSubscriptions?: number;
  /** What the first message carries, read when the widget's page is there. */
  init: () => Omit<Init, "type" | "authorizedViews">;
  onHealth: (health: WidgetHealth) => void;
  onTitle: (title: string, badge: PaneBadge | undefined) => void;
  /** `modifiers` are those held with the click or key press; none when the widget asked outside its handler. */
  onOpen: (ref: ResourceOpenRef, modifiers?: LinkModifiers) => void;
  onState: (uiState: Record<string, unknown>) => void;
  onBlocked: (kind: WidgetBlockedEvent["kind"], detail: string) => void;
  /** It asked for an item without a press the host saw; nothing opens. */
  onUnpressed?: (ref: ResourceOpenRef) => void;
  /** It has one more or one less open view. */
  onSubscriptions?: () => void;
};

type Sub = {
  subId: string;
  unsub: () => void;
  setHubPaused: (paused: boolean) => void;
  paused: boolean;
  dirty: boolean;
  snapshot: ViewSnapshot;
  rev: number;
};

export class WidgetSession {
  readonly authorizedViews: ReadonlySet<string>;
  private readonly subs = new Map<string, Sub>();
  private started = false;
  private closed = false;
  private paused: boolean;
  /** When the host last saw a click or key press in the widget; null once a link used it. */
  private pressedAt: number | null = null;

  constructor(private readonly deps: WidgetSessionDeps) {
    this.authorizedViews = new Set(authorizeTier2Capabilities(deps.manifest).map((c) => c.view));
    this.paused = deps.paused;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** The widget got its first message, so later ones reach it. */
  get running(): boolean {
    return this.started && !this.closed;
  }

  /** The keys of its open views, and how many of them are paused. */
  get subscriptions(): { active: number; paused: number } {
    return { active: this.subs.size, paused: [...this.subs.values()].filter((s) => s.paused).length };
  }

  /** A press lets the widget open one link. Its release (when `click` fires) renews an unused one. */
  notePress(down: boolean, at = this.now()): void {
    if (down || this.pressedAt !== null) this.pressedAt = at;
  }

  /** Whether the widget may open a link now; uses up the press. */
  private takePress(at: number): boolean {
    const pressed = this.pressedAt;
    this.pressedAt = null;
    return pressed !== null && at - pressed <= LINK_PRESS_MS;
  }

  /** Pauses its data (no request, no snapshot), or resumes with the last data first. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    for (const sub of this.subs.values()) {
      if (sub.paused === paused) continue;
      sub.paused = paused;
      if (!paused && sub.dirty) {
        sub.dirty = false;
        this.send(sub);
      }
      sub.setHubPaused(paused);
    }
  }

  close(): void {
    this.closed = true;
    for (const sub of this.subs.values()) {
      try {
        sub.unsub();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.subs.clear();
  }

  private send(sub: Sub): void {
    this.deps.post({ type: "hub_snapshot", subId: sub.subId, snapshot: forWidget(sub.snapshot), rev: sub.rev });
  }

  private deny(subId: string, message: string): void {
    this.deps.onBlocked("capability", message);
    this.deps.post({ type: "hub_denied", subId, code: "rc_denied", message });
  }

  /** One message from the widget; `at`: when the host got it, on the clock of `notePress`. */
  receive(raw: unknown, at?: number): void {
    if (this.closed || !raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const msg = raw as SandboxToHostMessage;
    switch (msg.type) {
      case "ready_port": {
        if (this.started) return;
        this.started = true;
        this.deps.post({ type: "init", ...this.deps.init(), authorizedViews: [...this.authorizedViews] });
        return;
      }
      case "hub_subscribe":
        return this.subscribe(msg.subId, msg.spec);
      case "hub_unsubscribe": {
        const sub = typeof msg.subId === "string" ? this.subs.get(msg.subId) : undefined;
        if (!sub) return;
        this.subs.delete(sub.subId);
        sub.unsub();
        this.deps.onSubscriptions?.();
        return;
      }
      case "hub_touch": {
        if (!isTouchScopeAuthorized(msg.scope, this.authorizedViews)) {
          this.deps.onBlocked("capability", `unauthorized touch scope`);
          return;
        }
        this.deps.hub.touch(msg.scope, { force: !!msg.force });
        return;
      }
      case "set_readiness": {
        if (msg.state !== "loading" && msg.state !== "ready" && msg.state !== "error" && msg.state !== "stale") return;
        const detail = typeof msg.detail === "string" ? msg.detail.slice(0, 300) : undefined;
        this.deps.onHealth({
          status: msg.state === "error" ? "error" : msg.state === "loading" ? "loading" : "ready",
          readiness: msg.state,
          readinessDetail: detail,
          error: msg.state === "error" ? (detail ?? "Widget error") : null,
        });
        return;
      }
      case "set_title": {
        if (typeof msg.title !== "string" || !msg.title.trim()) return;
        this.deps.onTitle(msg.title.trim().slice(0, 140), badgeOf(msg.badge));
        return;
      }
      case "open_resource": {
        const ref = validateOpenResourceRef(msg.ref);
        if (!ref) return;
        if (!this.takePress(at ?? this.now())) {
          this.deps.onBlocked("link", `openResource ${ref.kind}: no click or key press in the widget just before`);
          this.deps.onUnpressed?.(ref);
          return;
        }
        this.deps.onOpen(ref, msg.modifiers && typeof msg.modifiers === "object" ? validateLinkModifiers(msg.modifiers) : undefined);
        return;
      }
      case "set_state": {
        const bounded = boundPaneUiState(msg.next);
        if (bounded) this.deps.onState(bounded);
        return;
      }
      case "runtime_error": {
        const error = typeof msg.message === "string" ? msg.message.slice(0, 400) : "Widget runtime error";
        this.deps.onHealth({ status: "error", readiness: "error", error });
        return;
      }
    }
  }

  private subscribe(subId: unknown, raw: unknown): void {
    if (typeof subId !== "string" || !subId || this.subs.has(subId)) return;
    const checked = validateTier2ViewSpec(raw, this.authorizedViews);
    if (!checked.ok) return this.deny(subId, checked.message);
    const { maxSubscriptions: max } = this.deps;
    if (max !== undefined && this.subs.size >= max) return this.deny(subId, `more than ${max} views open at once`);
    let sub: Sub | null = null;
    const { snapshot, rev, unsubscribe, setPaused } = this.deps.hub.subscribe(checked.spec, (next, nextRev) => {
      if (!sub || this.closed) return;
      sub.snapshot = next;
      sub.rev = nextRev;
      sub.dirty = sub.paused;
      if (!sub.paused) this.send(sub);
    });
    sub = { subId, unsub: unsubscribe, setHubPaused: setPaused, paused: this.paused, dirty: this.paused, snapshot, rev };
    this.subs.set(subId, sub);
    this.deps.onSubscriptions?.();
    if (sub.paused) setPaused(true);
    else this.send(sub);
  }
}

function badgeOf(raw: PaneBadge | undefined): PaneBadge | undefined {
  if (!raw || typeof raw !== "object" || typeof raw.text !== "string") return undefined;
  const { tone } = raw;
  return { text: raw.text.slice(0, 64), tone: tone === "info" || tone === "warning" || tone === "danger" || tone === "neutral" ? tone : "neutral" };
}

/** The exact bytes a manifest names, as code, or why they are not. `sha256` is the platform's own hash, in hex. */
export async function checkWidgetBundle(
  blobRef: string,
  fetchBytes: (sha256: string) => Promise<{ ok: true; value: Uint8Array } | { ok: false; status: number; error: string }>,
  platform: { maxBytes: number; sha256: (bytes: Uint8Array) => string | Promise<string>; decode: (bytes: Uint8Array) => string },
): Promise<{ ok: true; value: string } | { ok: false; status: number; error: string }> {
  const m = /^blob:([0-9a-f]{64})$/.exec(blobRef.trim());
  if (!m) return { ok: false, status: 400, error: "entry.ref must match blob:<64-hex>" };
  const expected = m[1]!;
  const res = await fetchBytes(expected);
  if (!res.ok) return res;
  if (res.value.byteLength > platform.maxBytes) return { ok: false, status: 413, error: `widget bundle exceeds ${platform.maxBytes} byte limit` };
  const actual = await platform.sha256(res.value);
  if (actual !== expected) return { ok: false, status: 409, error: `bundle integrity mismatch: expected ${expected}, got ${actual}` };
  return { ok: true, value: platform.decode(res.value) };
}
