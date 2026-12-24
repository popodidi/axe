/**
 * Draws the `axe.pulse` graph on a canvas over its two label columns: one
 * strand with a moving dot per live run, one bead per task around it. React
 * renders the labels (`pulse-graph.tsx`); this reads where they are, eases the
 * beads to their places and names what the pointer is on. It draws nothing
 * while the pane is hidden or scrolled away, and holds still under reduced
 * motion.
 */
import type { TaskSummary } from "@axe-os/api-types";
import type { RefTone } from "@axe-os/ui";
import {
  age,
  DONE_MS,
  FOLD,
  foldRows,
  FORK,
  nodeId,
  openDeps,
  ownerKey,
  since,
  zones,
  type Finished,
  type Flow,
  type Strand,
  type Zones,
} from "./pulse-model";

export type Scene = { flow: Flow; strands: Strand[]; nodeName: (id: string) => string };
export type Palette = { tones: Record<RefTone, string>; line: string; card: string };
type BeadState = "queued" | "blocked" | "escalated" | "done";
export type PulseCanvasOptions = {
  flow: HTMLElement;
  canvas: HTMLCanvasElement;
  tip: HTMLElement;
  palette: () => Palette;
  reduced: () => boolean;
  visible: () => boolean;
  onOpen: (taskId: number, e: MouseEvent) => void;
};

type Curve = [number, number, number, number, number, number, number, number];
type Anchor = { x: number; y: number; r: number; left: number; width: number };
type Line = { x: number; y: number; x2: number; y2: number; side: -1 | 0 | 1 };
type DrawnStrand = Strand & { curve: Curve; points: [number, number][]; seed: number; duration: number };
type Bead = {
  task: TaskSummary;
  state: BeadState;
  /** The bot it belongs to, and the node that holds it (`""`: none). */
  agent: string;
  node: string | null;
  home: Anchor | undefined;
  x: number;
  y: number;
  alpha: number;
  toX: number;
  toY: number;
  toAlpha: number;
  gone: boolean;
  seed: number;
  /** Done tasks: when, and the clock when it was seen to finish. */
  at?: number;
  landed?: number;
};

const TONE: Record<BeadState, RefTone> = { queued: "muted", blocked: "warning", escalated: "danger", done: "success" };
const FULL = Math.PI * 2;
const hash = (s: string) => {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
};
const seedOf = (id: number) => (hash(`b${id}`) % 1000) / 1000;
const bezier = (p: Curve, t: number): [number, number] => {
  const u = 1 - t;
  const at = (a: number, b: number, c: number, d: number) => u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
  return [at(p[0], p[2], p[4], p[6]), at(p[1], p[3], p[5], p[7])];
};

export class PulseCanvas {
  private ctx: CanvasRenderingContext2D | null;
  private scene: Scene | null = null;
  private colors: Palette;
  private strands: DrawnStrand[] = [];
  private beads = new Map<number, Bead>();
  private threads: Line[] = [];
  private agents = new Map<string, Anchor>();
  private hoverStrand = -1;
  private hoverBead: number | null = null;
  private labelWidth = 0;
  private raf = 0;
  /** Motion's own clock skips hidden time and long gaps, so dots carry on from where they were. */
  private clock = 0;
  private drawnAt = 0;
  private snap = false;
  private flown = new Set<number>();
  private inView = true;
  private stops: (() => void)[] = [];

  constructor(private o: PulseCanvasOptions) {
    this.ctx = o.canvas.getContext?.("2d") ?? null;
    this.colors = o.palette();
    const listen = <T extends EventTarget>(t: T, type: string, fn: (e: never) => void) => {
      t.addEventListener(type, fn as EventListener);
      this.stops.push(() => t.removeEventListener(type, fn as EventListener));
    };
    listen(o.canvas, "mousemove", this.onMove);
    listen(o.canvas, "mouseleave", () => this.clearHover(true));
    listen(o.canvas, "click", this.onClick);
    listen(document, "visibilitychange", () => this.wake());
    if (typeof matchMedia === "function") listen(matchMedia("(prefers-reduced-motion: reduce)"), "change", () => this.wake());
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => this.layout());
      ro.observe(o.flow);
      this.stops.push(() => ro.disconnect());
    }
    if (typeof IntersectionObserver === "function") {
      const io = new IntersectionObserver((entries) => {
        this.inView = entries[entries.length - 1]?.isIntersecting ?? true;
        this.schedule();
      });
      io.observe(o.flow);
      this.stops.push(() => io.disconnect());
    }
    const theme = new MutationObserver(() => {
      this.colors = o.palette();
      this.redraw();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    this.stops.push(() => theme.disconnect());
  }

  update(scene: Scene): void {
    this.scene = scene;
    this.layout();
  }

  /** Shown again: beads go straight to their places. */
  wake(): void {
    if (!this.o.visible()) return;
    this.snap = true;
    this.layout();
  }

  clearHover(redraw = false): void {
    this.hoverStrand = -1;
    this.hoverBead = null;
    this.o.tip.style.opacity = "0";
    if (redraw) this.redraw();
  }

  destroy(): void {
    if (this.raf) cancelAnimationFrame(this.raf);
    for (const stop of this.stops) stop();
  }

  // ---- Layout ----------------------------------------------------------------

  private layout(): void {
    const { flow: el, canvas } = this.o;
    if (!this.scene || !this.ctx || !this.o.visible()) return;
    const box = el.getBoundingClientRect();
    if (box.width < 160) return; // a hidden pane shrinks to nothing: keep the last layout
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(box.width * dpr);
    const text = (label: Element) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      return range.getBoundingClientRect().width;
    };
    for (const label of el.querySelectorAll('[data-part="node-label"]')) this.labelWidth = Math.max(this.labelWidth, Math.ceil(text(label)) + 1);
    const z = zones(this.scene.flow, box.width, this.labelWidth);
    el.style.gridTemplateColumns = `${z.left}px minmax(0, 1fr) ${z.right}px`;
    el.style.setProperty("--pulse-node-label", `${z.nodeLabel}px`);
    el.style.setProperty("--pulse-flow-left", `${z.left}px`);
    el.style.setProperty("--pulse-flow-right", `${z.right}px`);

    const now = el.getBoundingClientRect();
    const h = Math.round(now.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const anchors = (part: string) => {
      const out = new Map<string, Anchor>();
      for (const a of el.querySelectorAll<HTMLElement>(`[data-part="${part}"]`)) {
        const r = a.getBoundingClientRect();
        out.set(a.dataset.key ?? "", {
          x: r.left - now.left + r.width / 2,
          y: r.top - now.top + r.height / 2,
          r: r.width / 2,
          left: r.left - now.left,
          width: r.width,
        });
      }
      return out;
    };
    this.agents = anchors("agent");
    const nodes = anchors("node");
    this.placeStrands(this.scene.strands, nodes);
    this.placeBeads(this.scene.flow, z, { agents: anchors("agent-lane"), nodes: anchors("node-lane") }, nodes);
    this.redraw();
    this.schedule();
  }

  private placeStrands(strands: Strand[], nodes: Map<string, Anchor>): void {
    const bundles = new Map<string, Strand[]>();
    for (const s of strands) {
      const key = `${s.node}\n${s.agent}`;
      const b = bundles.get(key);
      if (b) b.push(s);
      else bundles.set(key, [s]);
    }
    this.strands = [];
    for (const bundle of bundles.values()) {
      const node = nodes.get(bundle[0]!.node);
      const agent = this.agents.get(bundle[0]!.agent);
      if (!node || !agent) continue;
      const x1 = agent.x + agent.r + 3;
      const x2 = node.x - node.r - 3;
      const dx = (x2 - x1) / 2;
      const gap = Math.min(7, 44 / Math.max(1, bundle.length - 1));
      bundle.forEach((s, i) => {
        const bend = (i - (bundle.length - 1) / 2) * gap;
        const h = hash(s.node + s.agent + i);
        const curve: Curve = [x1, agent.y, x1 + dx, agent.y + bend, x2 - dx, node.y + bend * 0.9, x2, node.y];
        const points = Array.from({ length: 25 }, (_, k) => bezier(curve, k / 24));
        this.strands.push({ ...s, curve, points, seed: (h % 1000) / 1000, duration: 3400 + ((h >>> 10) % 1400) });
      });
    }
    if (this.hoverStrand >= this.strands.length) this.clearHover();
  }

  private placeBeads(flow: Flow, z: Zones, lanes: { agents: Map<string, Anchor>; nodes: Map<string, Anchor> }, nodes: Map<string, Anchor>): void {
    this.threads = [];
    const seen = new Set<number>();
    const first = this.beads.size === 0;
    const rowY = (y: number, i: number, rows: number, gap: number) => y + (i - (rows - 1) / 2) * gap;

    // Queued work beside its bot, then the block of what waits.
    for (const a of flow.agents) {
      const lane = lanes.agents.get(a.key);
      if (!lane || lane.width < 16) continue;
      const end = lane.left + lane.width;
      const place = (tasks: TaskSummary[], state: BeadState, from: number, rows: number, step: number, gap: number) => {
        const ends: { x: number; y: number }[] = [];
        tasks.forEach((task, i) => {
          const x = from - Math.floor(i / rows) * step;
          const y = rowY(lane.y, i % rows, rows, gap);
          seen.add(task.id);
          ends[i % rows] = { x, y };
          this.beads.set(task.id, {
            ...(this.beads.get(task.id) ?? { x: first ? x : x - 14, y, alpha: first ? 1 : 0 }),
            task,
            state,
            agent: a.key,
            node: null,
            home: this.agents.get(a.key),
            toX: x,
            toY: y,
            toAlpha: 1,
            gone: false,
            seed: seedOf(task.id),
          });
        });
        return ends;
      };
      const queued = place(a.queued, "queued", end - 8, z.rows(a.queued.length), z.step, 12);
      for (const e of queued) this.threads.push({ x: end + 4, y: lane.y, x2: e.x, y2: e.y, side: -1 });
      if (a.blocked.length > 0) {
        const rows = foldRows(a.blocked.length);
        const cols = Math.ceil(a.blocked.length / rows);
        const fork = end - z.queued - 2;
        const from = fork - FORK + 4;
        const step = Math.min(FOLD, (from - lane.left - 4) / Math.max(1, cols - 1));
        this.threads.push({ x: queued.length ? Math.min(...queued.map((e) => e.x)) : end + 4, y: lane.y, x2: fork, y2: lane.y, side: 0 });
        for (const e of place(a.blocked, "blocked", from, rows, step, FOLD)) this.threads.push({ x: fork, y: lane.y, x2: e.x, y2: e.y, side: -1 });
      }
    }

    // Escalated work sits past the node that holds it.
    const tails = new Map<string, number>();
    for (const [key, tasks] of flow.escalated) {
      const lane = lanes.nodes.get(key);
      if (!lane || lane.width < 16) continue;
      const from = lane.left + 8;
      const rows = z.rows(tasks.length);
      const cols = Math.ceil(tasks.length / rows);
      const step = Math.min(z.step, (lane.width - 14) / Math.max(1, cols - 1));
      const ends: { x: number; y: number }[] = [];
      tasks.forEach((task, i) => {
        const x = from + Math.floor(i / rows) * step;
        const y = rowY(lane.y, i % rows, rows, 13);
        seen.add(task.id);
        ends[i % rows] = { x, y };
        this.beads.set(task.id, {
          ...(this.beads.get(task.id) ?? { x: first ? x : x + 14, y, alpha: first ? 1 : 0 }),
          task,
          state: "escalated",
          agent: ownerKey(task.owner),
          node: key,
          home: nodes.get(key),
          toX: x,
          toY: y,
          toAlpha: 1,
          gone: false,
          seed: seedOf(task.id),
        });
      });
      tails.set(key, from + (cols - 1) * step + (rows > 1 ? 7 : 0));
      for (const e of ends) this.threads.push({ x: lane.left - 6, y: lane.y, x2: e.x, y2: e.y, side: 1 });
    }

    // Finished work folds up at the far end, newest first; what no longer fits drops off.
    for (const [key, list] of flow.done) {
      const lane = lanes.nodes.get(key);
      if (!lane) continue;
      const fork = lane.left + z.escalated + 2;
      const from = fork + FORK - 4;
      const room = lane.left + lane.width - from - 3;
      if (room < 0) continue;
      const rows = foldRows(list.length);
      const fits = (Math.floor(room / FOLD) + 1) * rows;
      this.threads.push({ x: tails.get(key) ?? lane.left - 6, y: lane.y, x2: fork, y2: lane.y, side: 0 });
      const ends: { x: number; y: number }[] = [];
      list.slice(0, fits).forEach((d, i) => {
        const x = from + Math.floor(i / rows) * FOLD;
        const y = rowY(lane.y, i % rows, rows, FOLD);
        seen.add(d.task.id);
        ends[i % rows] = { x, y };
        this.placeDone(d, { x, y, node: key, home: nodes.get(key), first });
      });
      for (const e of ends) this.threads.push({ x: fork, y: lane.y, x2: e.x, y2: e.y, side: 1 });
    }

    // Work that started (or finished) slides into its bot and fades.
    const reduced = this.o.reduced();
    for (const [id, b] of this.beads) {
      if (seen.has(id)) continue;
      const home = this.agents.get(b.agent);
      if (reduced || !home) this.beads.delete(id);
      else Object.assign(b, { toAlpha: 0, gone: true, toX: home.x, toY: home.y });
    }
    if (this.hoverBead !== null && !seen.has(this.hoverBead)) this.clearHover();
    if (reduced || this.snap) for (const b of this.beads.values()) Object.assign(b, { x: b.toX, y: b.toY, alpha: b.toAlpha });
    this.snap = false;
  }

  /** A task seen to finish flies from its node to its place and lands with one ring. */
  private placeDone(d: Finished, to: { x: number; y: number; node: string; home: Anchor | undefined; first: boolean }): void {
    const old = this.beads.get(d.task.id);
    const kept = old && !old.gone ? old : null;
    // Once: a pane made wider later only finds it in place.
    const from = d.fresh && !to.first && !kept && !this.flown.has(d.task.id) ? to.home : undefined;
    if (d.fresh) this.flown.add(d.task.id);
    const start = kept ?? { x: from?.x ?? to.x, y: from?.y ?? to.y, alpha: to.first ? 1 : 0 };
    this.beads.set(d.task.id, {
      ...start,
      ...(from ? { landed: this.clock } : {}),
      task: d.task,
      state: "done",
      at: d.at,
      agent: ownerKey(d.task.owner),
      node: to.node,
      home: to.home,
      toX: to.x,
      toY: to.y,
      toAlpha: 1 - 0.6 * Math.min(1, (Date.now() - d.at) / DONE_MS),
      gone: false,
      seed: 0,
    });
  }

  // ---- Drawing ---------------------------------------------------------------

  private moving(): boolean {
    if (this.strands.length > 0) return true;
    for (const b of this.beads.values()) {
      if (b.state === "queued" || b.state === "escalated" || b.gone) return true;
      if (b.landed !== undefined && this.clock - b.landed < 2000) return true;
      if (Math.abs(b.toX - b.x) + Math.abs(b.toY - b.y) > 0.3 || Math.abs(b.toAlpha - b.alpha) > 0.02) return true;
    }
    return false;
  }

  private runs(): boolean {
    return this.inView && this.moving() && !this.o.reduced() && this.o.visible();
  }

  private schedule(): void {
    if (!this.raf && this.ctx && this.runs()) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    this.raf = 0;
    if (!this.runs()) return;
    this.draw(now);
    this.raf = requestAnimationFrame(this.frame);
  };

  private redraw(): void {
    if (this.o.visible()) this.draw(performance.now());
  }

  /** Where a strand's dot is now, 0 to 1. */
  private along(s: DrawnStrand): number {
    return this.o.reduced() ? 0.5 : (this.clock / s.duration + s.seed) % 1;
  }

  /** The hovered task and its open dependencies, both ways. */
  private related(): { id: number; ids: Set<number> } | null {
    const task = this.hoverBead !== null ? this.beads.get(this.hoverBead)?.task : this.strands[this.hoverStrand]?.task;
    return task ? { id: task.id, ids: new Set([...openDeps(task.deps?.blocked_by), ...openDeps(task.deps?.blocks)].map((d) => d.id)) } : null;
  }

  private draw(at: number): void {
    const { ctx } = this;
    if (!ctx) return;
    const dt = Math.min(34, Math.max(0, at - this.drawnAt));
    this.drawnAt = Math.max(at, this.drawnAt);
    this.clock += dt;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.o.canvas.width / dpr, this.o.canvas.height / dpr);
    ctx.lineCap = "round";
    const related = this.related();
    const positions = new Map<number, [number, number]>();
    this.drawStrands(ctx, related, positions);
    this.drawBeads(ctx, dt, related, positions);
    ctx.globalAlpha = 1;
  }

  private drawStrands(ctx: CanvasRenderingContext2D, related: { ids: Set<number> } | null, positions: Map<number, [number, number]>): void {
    const quiet = this.hoverStrand >= 0 || this.hoverBead !== null;
    const disc = (x: number, y: number, r: number, alpha: number) => {
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, FULL);
      ctx.fill();
    };
    ctx.strokeStyle = ctx.fillStyle = this.colors.tones.info;
    this.strands.forEach((s, i) => {
      const p = s.curve;
      const on = i === this.hoverStrand || (this.hoverBead !== null && !!s.task && !!related?.ids.has(s.task.id));
      ctx.beginPath();
      ctx.moveTo(p[0], p[1]);
      ctx.bezierCurveTo(p[2], p[3], p[4], p[5], p[6], p[7]);
      ctx.lineWidth = on ? 2 : 1.25;
      ctx.globalAlpha = on ? 0.7 : quiet ? 0.12 : 0.24;
      ctx.stroke();
      const t = this.along(s);
      const fade = this.o.reduced() ? 1 : Math.min(1, Math.sin(Math.PI * t) * 1.8);
      for (let k = 4; k >= 1; k--) {
        const tail = t - k * 0.012; // a short comet tail behind each dot
        if (tail > 0) disc(...bezier(p, tail), 2, 0.16 * fade * (1 - k / 5));
      }
      const [x, y] = bezier(p, t);
      disc(x, y, on ? 6.5 : 5, 0.16 * fade);
      disc(x, y, on ? 3 : 2.3, (quiet && !on ? 0.4 : 1) * fade);
      if (s.task) positions.set(s.task.id, [x, y]);
    });
  }

  private drawBeads(ctx: CanvasRenderingContext2D, dt: number, related: { id: number; ids: Set<number> } | null, positions: Map<number, [number, number]>): void {
    const still = this.o.reduced();
    const ease = still ? 1 : 1 - Math.exp(-dt / 170);
    const dimmed = this.hoverBead !== null || this.hoverStrand >= 0;
    ctx.strokeStyle = this.colors.line;
    ctx.lineWidth = 1;
    ctx.globalAlpha = dimmed ? 0.14 : 0.26;
    for (const l of this.threads) {
      ctx.beginPath();
      ctx.moveTo(l.x, l.y);
      if (l.side === 0) ctx.lineTo(l.x2, l.y2);
      else {
        const x = l.x + 12 * l.side;
        ctx.bezierCurveTo(l.x + 7 * l.side, l.y, l.x + 4 * l.side, l.y2, x, l.y2);
        ctx.lineTo(l.side < 0 ? Math.min(x, l.x2) : Math.max(x, l.x2), l.y2);
      }
      ctx.stroke();
    }

    // An escalated or finished task past its node: show whose it is.
    const held = this.hoverBead !== null ? this.beads.get(this.hoverBead) : undefined;
    const owner = held && this.agents.get(held.agent);
    if (held && owner && held.home && (held.state === "escalated" || held.state === "done")) {
      const from = owner.x + owner.r + 3;
      const to = held.home.x - held.home.r - 3;
      const dx = (to - from) / 2;
      ctx.strokeStyle = this.colors.tones[TONE[held.state]];
      ctx.lineWidth = 1.25;
      ctx.globalAlpha = 0.65;
      ctx.beginPath();
      ctx.moveTo(from, owner.y);
      ctx.bezierCurveTo(from + dx, owner.y, to - dx, held.home.y, to, held.home.y);
      ctx.stroke();
    }

    for (const [id, b] of this.beads) {
      b.x += (b.toX - b.x) * ease;
      b.y += (b.toY - b.y) * ease;
      b.alpha += (b.toAlpha - b.alpha) * ease;
      if (b.gone && b.alpha < 0.03) this.beads.delete(id);
      else if (!b.gone) positions.set(id, [b.x, b.y]);
    }

    // Threads from the hovered task to what it waits on or unblocks.
    const from = related && positions.get(related.id);
    if (related && from) {
      const [x, y] = from;
      ctx.strokeStyle = this.colors.line;
      ctx.lineWidth = 1.25;
      ctx.globalAlpha = 0.8;
      for (const id of related.ids) {
        const to = positions.get(id);
        if (!to) continue;
        const lift = Math.min(46, 12 + Math.abs(to[0] - x) * 0.18, Math.max(0, Math.min(y, to[1]) - 3) / 0.75);
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.bezierCurveTo(x, y - lift, to[0], to[1] - lift, to[0], to[1]);
        ctx.stroke();
      }
    }
    for (const [id, b] of this.beads) this.drawBead(ctx, b, id === this.hoverBead || !!related?.ids.has(id), dimmed, still);
  }

  private drawBead(ctx: CanvasRenderingContext2D, b: Bead, near: boolean, dimmed: boolean, still: boolean): void {
    const alpha = b.alpha * (dimmed && !near ? 0.35 : 1);
    const r = near ? 3.6 : 2.8;
    const circle = (radius: number, a: number, fill: boolean) => {
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(b.x, b.y, radius, 0, FULL);
      if (fill) ctx.fill();
      else ctx.stroke();
    };
    // Lift the bead off its thread.
    ctx.fillStyle = this.colors.card;
    circle(r + 1.6, b.state === "done" ? Math.min(1, b.alpha * 3) : b.alpha, true);
    // A pending task that waits on another one is hollow, in the pending tone.
    const hollow = b.state === "blocked" && b.task.state === "pending";
    ctx.fillStyle = ctx.strokeStyle = this.colors.tones[hollow ? "muted" : TONE[b.state]];
    if (hollow) {
      ctx.lineWidth = 1.4;
      circle(r, alpha, false);
      if (near) circle(1.3, alpha, true);
    } else if (b.state === "blocked") circle(r, alpha, true);
    else if (b.state === "done") {
      // Still, except one ring as it lands.
      const t = still || b.landed === undefined ? 1 : (this.clock - b.landed - 500) / 1400;
      if (t > 0 && t < 1) {
        ctx.lineWidth = 1.25;
        circle(r + 1 + t * 9, 0.8 * (1 - t), false);
      }
      circle(r, near ? 1 : alpha, true);
    } else if (b.state === "queued") {
      // A soft glow runs along the queue toward the bot.
      const glow = still ? 0 : Math.max(0, Math.sin(this.clock / 620 - b.toX / 16)) ** 3;
      circle(r + 2.6, 0.2 * glow * alpha, true);
      circle(r, (0.7 + 0.3 * glow) * alpha, true);
    } else {
      // Escalated: a slow ring, it needs a person.
      const t = still ? 0.35 : (this.clock / 2600 + b.seed * 0.25) % 1;
      ctx.lineWidth = 1;
      circle(r + 1 + t * 5, 0.6 * (1 - t) * alpha, false);
      circle(r, alpha, true);
    }
  }

  // ---- Pointer ---------------------------------------------------------------

  private beadAt(x: number, y: number): number | null {
    let best: number | null = null;
    let reach = 64; // within 8 px
    for (const [id, b] of this.beads) {
      const d = (b.x - x) ** 2 + (b.y - y) ** 2;
      if (!b.gone && d < reach) [reach, best] = [d, id];
    }
    return best;
  }

  private strandAt(x: number, y: number): number {
    let best = -1;
    let reach = 100; // within 10 px
    this.strands.forEach((s, i) => {
      for (const [px, py] of s.points) {
        const d = (px - x) ** 2 + (py - y) ** 2;
        if (d < reach) [reach, best] = [d, i];
      }
    });
    return best;
  }

  private onMove = (e: MouseEvent) => {
    const { flow, canvas, tip } = this.o;
    const r = flow.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const bead = this.beadAt(x, y);
    const strand = bead === null ? this.strandAt(x, y) : -1;
    if (strand !== this.hoverStrand || bead !== this.hoverBead) {
      this.hoverStrand = strand;
      this.hoverBead = bead;
      this.redraw();
      this.schedule();
    }
    const text = bead !== null ? this.describe(this.beads.get(bead)!) : this.strands[strand];
    canvas.style.cursor = bead !== null || this.strands[strand]?.task ? "pointer" : "default";
    if (!text) {
      tip.style.opacity = "0";
      return;
    }
    tip.children[0]!.textContent = text.title;
    tip.children[1]!.textContent = text.detail;
    tip.style.left = `${Math.max(0, Math.min(r.width - tip.offsetWidth, x - tip.offsetWidth / 2))}px`;
    const above = y - tip.offsetHeight - 12;
    tip.style.top = `${above >= 0 ? above : y + 14}px`; // below the pointer when there is no room above
    tip.style.opacity = "1";
  };

  private onClick = (e: MouseEvent) => {
    const id = this.hoverBead ?? this.strands[this.hoverStrand]?.task?.id;
    if (id !== undefined) this.o.onOpen(id, e);
  };

  private describe(b: Bead): { title: string; detail: string } {
    const word = b.state === "blocked" && b.task.state === "waiting" ? "waiting" : b.state;
    const ids = (verb: string, list: { id: number }[]) =>
      list.length > 0 ? `${verb} ${list.slice(0, 3).map((d) => `#${d.id}`).join(" ")}${list.length > 3 ? ` +${list.length - 3}` : ""}` : "";
    const node = b.node ? ` on ${this.scene?.nodeName(nodeId(b.node)) ?? b.node}` : "";
    const when = b.state === "done" ? `${age((Date.now() - (b.at ?? 0)) / 1000)} ago` : since(b.task.updated_at, Date.now());
    const deps = ids("waits on", openDeps(b.task.deps?.blocked_by)) || ids("unblocks", openDeps(b.task.deps?.blocks));
    return { title: `#${b.task.id} ${b.task.title}`, detail: [b.agent, word + node, when, deps].filter(Boolean).join(" · ") };
  }
}
