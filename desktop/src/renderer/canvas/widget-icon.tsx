/** A widget's icon from the shared `WIDGETS` list, as an SVG in the style of `className`. */
import type { IconShape } from "@axe-os/client-core";

export function WidgetIcon({ icon, className, strokeWidth }: { icon: readonly IconShape[]; className?: string; strokeWidth?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={strokeWidth} aria-hidden="true">
      {icon.map((s, i) => {
        if ("circle" in s) return <circle key={i} cx={s.circle[0]} cy={s.circle[1]} r={s.circle[2]} />;
        if ("box" in s) return <rect key={i} x={s.box[0]} y={s.box[1]} width={s.box[2]} height={s.box[3]} rx={s.box[4]} />;
        return <path key={i} d={s.path} {...(s.round ? { strokeLinecap: "round", strokeLinejoin: "round" } : {})} />;
      })}
    </svg>
  );
}
