/**
 * A notification body as plain text, for banners. The server already
 * sends plain bodies (`axe_core::board::plain_text`); this is the same
 * cleanup for rows it stored before it did: recognized HTML tags dropped
 * (a link keeps its text), Markdown links as their text, emphasis, code,
 * heading, blockquote and fence markers removed, MarkdownV2 escapes undone,
 * entities decoded once, whitespace flattened. Plain text passes unchanged
 * (`a < b > c`, `snake_case`, `2 * 3`).
 */

const TAGS = new Set(
  (
    "a abbr b blockquote br code del details div em h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s " +
    "small span strike strong sub summary sup table tbody td tg-emoji tg-spoiler th thead tr u ul"
  ).split(" "),
);
const BLOCK = new Set("blockquote br details div h1 h2 h3 h4 h5 h6 hr li ol p pre summary table tr ul".split(" "));
// `<b>`, `</a>`, `<br/>`, `<a href="x">`: a known name, then `>`, `/>` or
// attributes (quoted values may hold `>`) up to `>` with no `<` or line break.
const TAG = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\/?>|\s(?:"[^"]*"|'[^']*'|[^"'<>\n])*>)/g;
const ENTITY = /&(lt|gt|amp|quot|apos|nbsp|#\d{1,7}|#[xX][0-9a-fA-F]{1,6});/g;
const NAMED: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };

function decode(s: string): string {
  return s.replace(ENTITY, (m, e: string) => {
    if (!e.startsWith("#")) return NAMED[e];
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : m;
  });
}

const ws = (c: string | undefined) => c !== undefined && /\s/.test(c);
const alnum = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Where emphasis `m` opened at `c[i]` closes (see the Rust `emphasis`). */
function emphasis(c: string[], i: number, m: string): number | null {
  const n = m.length;
  const is = (j: number) => c.slice(j, j + n).join("") === m;
  const single = n === 1;
  const opens =
    is(i) &&
    c[i + n] !== undefined &&
    !ws(c[i + n]) &&
    (!single || (!alnum(c[i - 1]) && c[i - 1] !== m && c[i + 1] !== m));
  if (!opens) return null;
  for (let j = i + n + 1; j < c.length; j++) {
    if (is(j) && !ws(c[j - 1]) && (!single || (c[j - 1] !== m && !alnum(c[j + 1]) && c[j + 1] !== m))) return j;
  }
  return null;
}

/** `[text](url)` at `c[i]`: its text and the index after it. */
function link(c: string[], i: number): [string[], number] | null {
  const close = matching(c, i, "[", "]");
  if (close === null || c[close + 1] !== "(") return null;
  const end = matching(c, close + 1, "(", ")");
  return end === null ? null : [c.slice(i + 1, close), end + 1];
}

function matching(c: string[], i: number, open: string, close: string): number | null {
  let depth = 0;
  for (let j = i; j < c.length; j++) {
    if (c[j] === open) depth++;
    else if (c[j] === close) depth--;
    if (depth === 0) return j;
  }
  return null;
}

function inline(c: string[]): string {
  let out = "";
  let i = 0;
  while (i < c.length) {
    if (c[i] === "\\" && c[i + 1] !== undefined && /^[!-/:-@[-`{-~]$/.test(c[i + 1])) {
      out += c[i + 1];
      i += 2;
      continue;
    }
    if (c[i] === "`") {
      let n = 0;
      while (c[i + n] === "`") n++;
      let close = -1;
      for (let j = i + n; j < c.length; j++) {
        let r = 0;
        while (c[j + r] === "`") r++;
        if (r === n && c[j - 1] !== "`") {
          close = j;
          break;
        }
      }
      if (close < 0) {
        out += c.slice(i, i + n).join("");
        i += n;
      } else {
        out += c.slice(i + n, close).join("");
        i = close + n;
      }
      continue;
    }
    const at = c[i] === "!" && c[i + 1] === "[" ? i + 1 : i;
    if (c[at] === "[") {
      const l = link(c, at);
      if (l) {
        out += inline(l[0]);
        i = l[1];
        continue;
      }
    }
    if (c[i] === "<" && /^https?:\/\//.test(c.slice(i + 1, i + 9).join(""))) {
      let j = i + 1;
      while (j < c.length && !ws(c[j]) && c[j] !== ">") j++;
      if (c[j] === ">") {
        out += c.slice(i + 1, j).join("");
        i = j + 1;
        continue;
      }
    }
    let done = false;
    for (const m of ["**", "__", "~~", "*", "_", "~"]) {
      const j = emphasis(c, i, m);
      if (j !== null) {
        out += inline(c.slice(i + m.length, j));
        i = j + m.length;
        done = true;
        break;
      }
    }
    if (done) continue;
    out += c[i];
    i++;
  }
  return out;
}

/** `text` as one line of plain text. */
export function plainText(text: string): string {
  const html = Array.from(text).slice(0, 8192).join("").replace(TAG, (m, name: string) => {
    const t = name.toLowerCase();
    return TAGS.has(t) ? (BLOCK.has(t) ? "\n" : "") : m;
  });
  const lines: string[] = [];
  let fenced = false;
  for (const line of html.split("\n")) {
    let t = line.trimStart();
    if (t.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      lines.push(line);
      continue;
    }
    for (;;) {
      const h = /^#{1,6}(?:\s+|$)/.exec(t);
      if (h) t = t.slice(h[0].length);
      else if (t.startsWith(">")) t = t.slice(1).trimStart();
      else break;
    }
    lines.push(inline(Array.from(t)));
  }
  return decode(lines.join("\n")).split(/\s+/).filter(Boolean).join(" ");
}
