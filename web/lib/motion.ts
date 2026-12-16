import { useEffect } from "react";
// Quiet motion helpers. Durations come from the shared tokens, so reduced
// motion (which zeroes them) also zeroes every JS timer derived from them.
export { motionMs } from "@axe-os/ui";
// A jump the reader asked for (a contents entry) scrolls smoothly; with
// reduced motion it lands at once. Restored positions (a shared link's
// hash, Back/Forward) never animate and do not use this.
export function scrollBehavior(): ScrollBehavior {
  if (typeof window === "undefined") return "instant";
  return matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
}
// Restored geometry (stored nav width, theme, Back/Forward) paints without
// animation; user-initiated layout transitions start only after hydration.
export function useMotionReady() {
  useEffect(() => {
    const root = document.documentElement;
    const frame = requestAnimationFrame(() => (root.dataset.motion = "ready"));
    return () => {
      cancelAnimationFrame(frame);
      delete root.dataset.motion;
    };
  }, []);
}
