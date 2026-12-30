/**
 * Live text that stays put. Parakeet hears a growing sentence anew each time
 * and now and then changes its mind about a word already on screen, often to
 * change it back. A shown word is replaced only when two results in a row
 * agree, and keeps its capitals and punctuation until the sentence is fixed.
 */
const same = (a?: string, b?: string) => a !== undefined && b !== undefined && key(a) === key(b);
const key = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "") || word;

export class Steady {
  private shown: string[] = [];
  private doubt: string[] | null = null;
  private fixed = "";

  /** What to show for the sentence `text`, after the `fixed` ones. */
  next(fixed: string, text: string): string {
    if (fixed !== this.fixed) {
      this.fixed = fixed;
      this.shown = [];
      this.doubt = null;
    }
    const now = text.split(/\s+/).filter(Boolean);
    let n = 0;
    while (n < this.shown.length && same(this.shown[n], now[n])) n++;
    const agreed = this.doubt && (same(this.doubt[n], now[n]) || (this.doubt.length <= n && now.length <= n));
    if (n === this.shown.length || agreed) {
      this.shown = [...this.shown.slice(0, n), ...now.slice(n)];
      this.doubt = null;
    } else this.doubt = now;
    return this.shown.join(" ");
  }
}
