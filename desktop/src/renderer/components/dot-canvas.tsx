/**
 * The full-screen canvas: a calm dot grid that breathes (a ~12 s period,
 * under 1.5% opacity) and brightens faintly near the pointer. The loop
 * pauses while the window is hidden or unfocused; under
 * `prefers-reduced-motion: reduce` the grid is drawn once, static, with no
 * animation loop at all. Dot values come from the desktop tokens.
 */
import { useEffect, useRef } from "react";
import styles from "./dot-canvas.module.css";

type Dots = { gap: number; r: number; color: string; alpha: number; hover: number; radius: number; breath: number };

function readDots(el: Element): Dots {
  const cs = getComputedStyle(el);
  const n = (name: string, d: number) => {
    const v = parseFloat(cs.getPropertyValue(name));
    return Number.isFinite(v) ? v : d;
  };
  return {
    gap: n("--dot-gap", 24),
    r: n("--dot-radius", 1),
    color: cs.getPropertyValue("--dot-color").trim() || "white",
    alpha: n("--dot-alpha", 0.065),
    hover: n("--dot-hover-alpha", 0.3),
    radius: n("--dot-hover-radius", 120),
    breath: n("--dot-breath-ms", 12000),
  };
}

export function reducedMotion() {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function DotCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext?.("2d");
    if (!canvas || !ctx) return;
    let raf = 0;
    let pointer: { x: number; y: number } | null = null;
    let dots = readDots(document.documentElement);
    const still = reducedMotion();
    canvas.dataset.motion = still ? "static" : "animated";

    const size = () => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(innerWidth * dpr);
      canvas.height = Math.round(innerHeight * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const draw = (t: number) => {
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      ctx.fillStyle = dots.color;
      // Breathing: at most 12% of the dot alpha (under 1% absolute opacity).
      const breath = still ? 1 : 1 + 0.12 * Math.sin((t / dots.breath) * Math.PI * 2);
      for (let y = dots.gap / 2; y < innerHeight; y += dots.gap) {
        for (let x = dots.gap / 2; x < innerWidth; x += dots.gap) {
          let a = dots.alpha * breath;
          if (pointer) {
            const d = Math.hypot(x - pointer.x, y - pointer.y);
            if (d < dots.radius) a += (dots.hover - dots.alpha) * (1 - d / dots.radius) * 0.4;
          }
          ctx.globalAlpha = Math.max(0, a);
          ctx.beginPath();
          ctx.arc(x, y, dots.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    };
    const running = () => !still && document.visibilityState === "visible" && document.hasFocus();
    const loop = (t: number) => {
      draw(t);
      raf = running() ? requestAnimationFrame(loop) : 0;
    };
    const wake = () => {
      if (still) return draw(0);
      if (!raf && running()) raf = requestAnimationFrame(loop);
    };
    const onMove = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
      wake();
    };
    const onLeave = () => {
      pointer = null;
      wake();
    };
    const onResize = () => {
      size();
      draw(performance.now());
    };
    const theme = new MutationObserver(() => {
      dots = readDots(document.documentElement);
      draw(performance.now());
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    size();
    draw(0);
    wake();
    addEventListener("resize", onResize);
    addEventListener("pointermove", onMove);
    document.addEventListener("pointerleave", onLeave);
    addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      cancelAnimationFrame(raf);
      theme.disconnect();
      removeEventListener("resize", onResize);
      removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerleave", onLeave);
      removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, []);
  return <canvas ref={ref} className={styles.canvas} aria-hidden="true" data-testid="dot-canvas" />;
}
