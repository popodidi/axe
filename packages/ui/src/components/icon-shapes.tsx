import type { Icon } from "@axe-os/tokens";
import { createElement } from "react";

/** The shapes of a shared icon, for the caller's own `<svg viewBox="0 0 16 16">`, which sets size, color and stroke. */
export function IconShapes({ icon }: { icon: Icon }) {
  return icon.map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs }));
}
