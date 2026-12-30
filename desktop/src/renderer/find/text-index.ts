/**
 * The text of a part of the page as one string, and the way back from a place
 * in it to the page. Read once and searched many times: reading a very large
 * doc takes far longer than searching it.
 */
import { foldAt, type Fold } from "./folds";

/** One piece of the text: a text node, or what a closed fold holds. */
type Piece = { start: number; length: number; node: Text; fold?: undefined } | { start: number; length: number; fold: Fold; at: Element };

/** Between blocks: no search has it, so no match runs from one block into the next. */
const BREAK = "\n";

const SKIP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT", "IFRAME", "CANVAS", "VIDEO", "AUDIO", "svg", "SVG"]);

/** Lower case, the same length: an index in one is an index in the other. The server folds the same way (shown_text.rs). */
export function fold(text: string): string {
  const lower = text.toLowerCase().replace(/ς/g, "σ");
  if (lower.length === text.length) return lower;
  return Array.from({ length: text.length }, (_, i) => {
    const c = text[i].toLowerCase();
    return c.length === 1 ? c : text[i];
  }).join("");
}

/** Typed words as the index has them. */
export const foldQuery = (query: string): string => fold(query).replace(/\s/g, " ");

/** Text for screen readers only: nobody sees a match in it. */
const unseen = (cs: CSSStyleDeclaration) => cs.position === "absolute" && ((cs.clip && cs.clip !== "auto") || (cs.clipPath && cs.clipPath !== "none"));

export class TextIndex {
  readonly text: string;
  private readonly pieces: Piece[] = [];

  /** `skip`: a selector of parts nobody searches for; no match runs across one. */
  constructor(roots: Element | Iterable<Element>, skip?: string) {
    const out: string[] = [];
    let at = 0;
    const put = (s: string) => {
      out.push(s);
      at += s.length;
    };
    const rest = (s: string, pre: boolean) => put(fold(pre ? s.replace(/[^\S\n]/g, " ") : s.replace(/\s/g, " ")));
    const walk = (el: Element, pre: boolean) => {
      for (let n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === Node.TEXT_NODE) {
          const { data } = n as Text;
          if (!data) continue;
          this.pieces.push({ start: at, length: data.length, node: n as Text });
          rest(data, pre);
          continue;
        }
        if (n.nodeType !== Node.ELEMENT_NODE) continue;
        const child = n as HTMLElement;
        if (child.tagName === "BR") {
          put(BREAK);
          continue;
        }
        if (SKIP.has(child.tagName) || child.hasAttribute("data-comment-ui")) continue;
        if (skip && child.matches(skip)) {
          put(BREAK);
          continue;
        }
        const cs = getComputedStyle(child);
        if (cs.display === "none" || cs.visibility === "hidden" || unseen(cs)) continue;
        const block = !cs.display.startsWith("inline") && cs.display !== "contents";
        if (block) put(BREAK);
        walk(child, cs.whiteSpace ? cs.whiteSpace.startsWith("pre") || cs.whiteSpace === "break-spaces" : pre);
        const closed = foldAt(child);
        if (closed) {
          const text = closed.text();
          put(BREAK);
          if (text) this.pieces.push({ start: at, length: text.length, fold: closed, at: child });
          rest(text, true);
        }
        if (block || closed) put(BREAK);
      }
    };
    for (const root of roots instanceof Element ? [roots] : roots) {
      walk(root, false);
      put(BREAK);
    }
    this.text = out.join("");
  }

  /** Where each match of `query` (`foldQuery`) starts, in order. */
  find(query: string): number[] {
    const found: number[] = [];
    if (!query) return found;
    for (let i = this.text.indexOf(query); i >= 0; i = this.text.indexOf(query, i + query.length)) found.push(i);
    return found;
  }

  /** The number of the piece `at` is in. */
  private pieceAt(at: number): number {
    let lo = 0;
    let hi = this.pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pieces[mid].start <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** The closed fold around `at`, and where its text starts; null outside one. */
  foldOf(at: number): { fold: Fold; at: Element; start: number } | null {
    const p = this.pieces[this.pieceAt(at)];
    return p?.fold ? { fold: p.fold, at: p.at, start: p.start } : null;
  }

  /** The place of `length` characters from `at` in the page; null in a closed fold. */
  range(at: number, length: number): StaticRange | null {
    const a = this.pieces[this.pieceAt(at)];
    const b = this.pieces[this.pieceAt(at + length - 1)];
    if (!a || !b || a.fold || b.fold) return null;
    return new StaticRange({ startContainer: a.node, startOffset: at - a.start, endContainer: b.node, endOffset: at + length - b.start });
  }

  /** The text node and offset of `at`, to find the same place again in a newer index. */
  spot(at: number): { node: Node; offset: number } | null {
    const p = this.pieces[this.pieceAt(at)];
    return p ? { node: p.fold ? p.at : p.node, offset: at - p.start } : null;
  }

  /** Where a `spot` is now; null when it left the page. */
  placeOf({ node, offset }: { node: Node; offset: number }): number | null {
    const p = this.pieces.find((x) => (x.fold ? x.at : x.node) === node);
    return p ? p.start + Math.min(offset, p.length) : null;
  }

  /** Where the text of an opened fold starts: after its control, or in what it says shows it. */
  opened({ at, fold: { shown } }: { at: Element; fold: Fold }): number {
    const el = shown?.();
    const p = this.pieces.find((x) => {
      const n = x.fold ? x.at : x.node;
      if (el) return el.contains(n);
      return !at.contains(n) && !!(at.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    return p ? p.start : this.text.length;
  }

  /** Where the first text at or below `top` (viewport px) starts. */
  below(top: number): number {
    const box = document.createRange();
    const above = (p: Piece) => {
      if (p.fold) return p.at.getBoundingClientRect().bottom <= top;
      box.selectNodeContents(p.node);
      const r = box.getBoundingClientRect?.();
      return !!r && (r.width > 0 || r.height > 0) && r.bottom <= top;
    };
    let lo = 0;
    let hi = this.pieces.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (above(this.pieces[mid])) lo = mid + 1;
      else hi = mid;
    }
    return this.pieces[lo]?.start ?? 0;
  }
}
