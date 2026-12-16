/**
 * Typed refs (`task:42`, `doc:PATH`, ...; crates/axe-core/src/refs.rs) and
 * where each opens in the Portal. `chat:N` is not a Portal link: Desktop
 * switches to that chat itself.
 */
export const REF_KINDS = ["task", "doc", "blob", "service", "tunnel", "goal", "bot", "chat"] as const;
export type RefKind = (typeof REF_KINDS)[number];

export function parseRef(ref: string): { kind: RefKind; id: string } | null {
  const i = ref.indexOf(":");
  if (i <= 0) return null;
  const kind = ref.slice(0, i) as RefKind;
  const id = ref.slice(i + 1).replace(/^#/, "");
  if (!REF_KINDS.includes(kind) || !id || /[\s]/.test(id)) return null;
  return { kind, id };
}

/** Portal pages Desktop links to by name (`page:runtimes`). */
export const PORTAL_PAGES: Record<string, string> = { runtimes: "/runtimes", nodes: "/nodes" };

/** The Portal path of a ref (no origin), or null for `chat:` and unknown
 * refs. `page:<name>` names a Portal page ([`PORTAL_PAGES`]). */
export function portalPath(ref: string): string | null {
  if (ref.startsWith("page:")) return Object.hasOwn(PORTAL_PAGES, ref.slice(5)) ? PORTAL_PAGES[ref.slice(5)] : null;
  const r = parseRef(ref);
  if (!r) return null;
  const seg = (s: string) => s.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  switch (r.kind) {
    case "task":
      return /^\d+$/.test(r.id) ? `/tasks/${r.id}` : null;
    case "doc":
      return `/d/${seg(r.id)}`;
    case "blob":
      return /^[0-9a-f]{64}$/.test(r.id) ? `/b/${r.id}` : null;
    case "goal":
      return `/goals/${encodeURIComponent(r.id)}`;
    case "bot":
      return `/bots/${encodeURIComponent(r.id)}`;
    case "service":
      return `/services/${encodeURIComponent(r.id)}`;
    case "tunnel":
      return `/tunnels/${encodeURIComponent(r.id)}`;
    case "chat":
      return null;
  }
}
