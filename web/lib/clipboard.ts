/**
 * Copies `text`, resolving true only once something took it (task 3354,
 * owner #9352). `navigator.clipboard` exists only in secure contexts
 * (HTTPS, localhost), so on a plain-http portal such as http://axe.hlab the
 * text goes through a hidden textarea and `document.execCommand("copy")`.
 * False when both fail: the caller selects the text for the user instead.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Denied or unavailable: try the selection route below.
    }
  }
  return execCopy(text);
}

function execCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const focused = document.activeElement as HTMLElement | null;
  const el = document.createElement("textarea");
  el.value = text;
  el.setAttribute("readonly", "");
  el.setAttribute("aria-hidden", "true");
  // Off screen, so the page neither scrolls nor flashes.
  el.style.position = "fixed";
  el.style.top = "0";
  el.style.left = "-9999px";
  el.style.opacity = "0";
  document.body.appendChild(el);
  el.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  el.remove();
  focused?.focus?.({ preventScroll: true });
  return ok;
}

/** Selects the text of `el`, so Ctrl/Cmd+C copies it when nothing else could. */
export function selectText(el: Element | null) {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  if (!el || !sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
}
