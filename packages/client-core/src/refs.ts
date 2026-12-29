/**
 * Typed refs (`task:42`, `doc:PATH`, ...; crates/axe-core/src/refs.rs) and
 * where each opens in the Portal. `chat:N` is not a Portal link: Desktop
 * switches to that chat itself.
 */
import { isStoreWidgetId, storeWidgetManifestPath } from "./store-widgets";

export const REF_KINDS = ["task", "doc", "blob", "service", "tunnel", "goal", "bot", "chat", "routine", "widget", "run"] as const;
export type RefKind = (typeof REF_KINDS)[number];

export function parseRef(ref: string): { kind: RefKind; id: string } | null {
  const i = ref.indexOf(":");
  if (i <= 0) return null;
  const kind = ref.slice(0, i) as RefKind;
  const id = ref.slice(i + 1).replace(/^#/, "");
  if (!REF_KINDS.includes(kind) || !id || /[\s]/.test(id)) return null;
  return { kind, id };
}

/** A `run:` ref's id: `task/12` or `bot/34`. Task runs and bot runs are
 * numbered separately, so a number alone names no run. */
export function parseRunId(id: string): { source: "task" | "bot"; runId: number } | null {
  const m = /^(task|bot)\/(\d{1,18})$/.exec(id);
  const runId = Number(m?.[2]);
  return m && Number.isSafeInteger(runId) && runId > 0 ? { source: m[1] as "task" | "bot", runId } : null;
}

/** Portal pages Desktop links to by name (`page:runtimes`). */
export const PORTAL_PAGES: Record<string, string> = { runtimes: "/settings?section=runtimes", nodes: "/nodes", bots: "/bots" };

/** The Portal path of a ref (no origin), or null for `chat:`, `blob:` and
 * unknown refs. A `widget:` opens its manifest doc page (the Portal is read
 * only and never runs a widget). `page:<name>` names a Portal page ([`PORTAL_PAGES`]). A
 * blob has no unsigned page: Main asks the server to sign a link for it
 * (`ClientBridge.blobLink`). */
export function portalPath(ref: string): string | null {
  if (ref.startsWith("page:")) return Object.hasOwn(PORTAL_PAGES, ref.slice(5)) ? PORTAL_PAGES[ref.slice(5)]! : null;
  const r = parseRef(ref);
  if (!r) return null;
  const seg = (s: string) => s.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  switch (r.kind) {
    case "task":
      return /^\d+$/.test(r.id) ? `/tasks/${r.id}` : null;
    case "routine":
      return /^\d+$/.test(r.id) ? `/routines/${r.id}` : null;
    case "doc":
      return `/d/${seg(r.id)}`;
    case "goal":
      return `/goals/${encodeURIComponent(r.id)}`;
    case "bot":
      return `/bots/${encodeURIComponent(r.id)}`;
    case "service":
      return `/services/${encodeURIComponent(r.id)}`;
    case "tunnel":
      return `/tunnels/${encodeURIComponent(r.id)}`;
    case "widget":
      return isStoreWidgetId(r.id) ? `/d/${storeWidgetManifestPath(r.id)}` : null;
    case "run": {
      const run = parseRunId(r.id);
      return run && (run.source === "bot" ? `/bots?botrun=${run.runId}` : `/tasks?run=${run.runId}`);
    }
    case "blob":
    case "chat":
      return null;
  }
}

/**
 * The stored ref a `kind:id` word in message text names, as the server
 * stores it (crates/axe-core/src/refs.rs `parse`): kind lower case, no `#`
 * before a number, a doc without `#anchor`, `?query` or `:line`, a blob in
 * lower case. Trailing punctuation is the sentence's. Null when it is not
 * a ref word.
 */
export function normalizeRef(word: string): string | null {
  const w = word.replace(/[.,;:!?)\]}'"’”]+$/, "");
  const i = w.indexOf(":");
  if (i <= 0) return null;
  const kind = w.slice(0, i).toLowerCase();
  let id = w.slice(i + 1);
  if (!(REF_KINDS as readonly string[]).includes(kind) || !id || id.startsWith("//")) return null;
  if (kind === "task" || kind === "chat" || kind === "routine") {
    id = id.replace(/^#/, "");
    if (!/^\d{1,18}$/.test(id) || /^0+$/.test(id)) return null;
    id = String(BigInt(id));
  } else if (kind === "doc") {
    id = (id.split(/[#?]/)[0] ?? "").replace(/:[\d-]+$/, "").replace(/^\/+/, "");
  } else if (kind === "run") {
    const run = parseRunId(id.toLowerCase());
    if (!run) return null;
    id = `${run.source}/${run.runId}`;
  } else if (kind === "blob") id = id.toLowerCase();
  return id ? `${kind}:${id}` : null;
}

/** The `kind:id` words of `text` that name a ref in `known` (stored refs),
 * each with where it starts and ends: the parts inline chips replace. */
export function refWords(text: string, known: ReadonlySet<string>): { start: number; end: number; ref: string }[] {
  const out: { start: number; end: number; ref: string }[] = [];
  const re = new RegExp(`(?<![\\w/:.-])(?:${REF_KINDS.join("|")}):[^\\s<>()\\[\\]{}"'\`]+`, "gi");
  for (const m of text.matchAll(re)) {
    const word = m[0].replace(/[.,;:!?'"’”]+$/, "");
    const ref = normalizeRef(word);
    if (ref && known.has(ref)) out.push({ start: m.index, end: m.index + word.length, ref });
  }
  return out;
}

/** Message text without code and link text, where a `kind:id` word stays text. */
const proseOf = (text: string) =>
  text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, " ");

/** The refs a message's text names inline; one named only in code or a link shows under the text. */
export const inlineRefs = (text: string, known: ReadonlySet<string>) => new Set(refWords(proseOf(text), known).map((w) => w.ref));
