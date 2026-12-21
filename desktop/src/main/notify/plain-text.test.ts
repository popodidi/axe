/**
 * Banner bodies read as plain text: the same cases as the server's
 * `notification::tests::previews_are_plain_text`, so a row stored before
 * the server cleaned bodies shows the way a new one does.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFICATIONS } from "../../shared/profiles";
import type { AxeNotification } from "../../shared/api-types";
import { bannerOf } from "./notification-center";
import { plainText } from "./plain-text";

const CASES: [string, string][] = [
  [
    'Queued: <a href="https://example.com/tasks/7">thread focus button</a> (full-screen ...)',
    "Queued: thread focus button (full-screen ...)",
  ],
  ["<b>Done <i>with <code>x</code></i></b><br/>next<br>line", "Done with x next line"],
  ["<blockquote>quoted</blockquote>after", "quoted after"],
  [
    "a &lt;b&gt; &amp; &quot;c&quot; &#39;d&#39; &#x2014; &#8212; &amp;lt;",
    "a <b> & \"c\" 'd' \u2014 \u2014 &lt;",
  ],
  ["AT&T &unknown; & 5 &#0;", "AT&T &unknown; & 5 &#0;"],
  ["a < b > c", "a < b > c"],
  ["Vec<String> and x<y", "Vec<String> and x<y"],
  ['<a href="x" unclosed', '<a href="x" unclosed'],
  ["see [the docs](https://example.com/a_(b)) now", "see the docs now"],
  ["![alt text](https://example.com/i.png)", "alt text"],
  ["<https://example.com/x>", "https://example.com/x"],
  ["**bold** __strong__ *it* _em_ ~~gone~~ `code_x` ``a`b``", "bold strong it em gone code_x a`b"],
  ["**bold _and it_**", "bold and it"],
  ["# Title\n## Sub\n> quoted\n>> deeper", "Title Sub quoted deeper"],
  ["```rust\nlet *a* = 1;\n```\nafter", "let *a* = 1; after"],
  ["- item one\n* item two\n1. three", "- item one * item two 1. three"],
  ["Done\\. See task\\-7\\!", "Done. See task-7!"],
  ["snake_case_name 2 * 3 * 4 a*b ** x", "snake_case_name 2 * 3 * 4 a*b ** x"],
  ["#hashtag and C#", "#hashtag and C#"],
  ["~/a and ~/b", "~/a and ~/b"],
  ["&#42;not it&#42; &lt;b&gt;", "*not it* <b>"],
];

describe("plainText", () => {
  it.each(CASES)("%j", (input, want) => expect(plainText(input)).toBe(want));

  it("keeps whole multibyte chars", () => {
    expect(plainText(`<b>${"é漢🙂".repeat(3)}</b>`)).toBe("é漢🙂é漢🙂é漢🙂");
  });
});

describe("bannerOf", () => {
  const n = (kind: string, body: string): AxeNotification => ({
    id: 1,
    kind,
    origin_channel: "",
    source_ref: "",
    title: "cos",
    body,
    severity: "normal",
    data: { chat_id: 7 },
    created_at: "2026-12-21T00:00:00Z",
    read_at: null,
  });

  it("shows a stored HTML body as plain text", () => {
    const body = 'Queued: <a href="https://example.com/t/1">focus</a> **now**';
    expect(bannerOf([n("chat.message", body)], DEFAULT_NOTIFICATIONS).body).toBe("Queued: focus now");
    expect(bannerOf([n("chat.message", "x"), n("chat.message", body)], DEFAULT_NOTIFICATIONS).body).toBe(
      "2 new messages · Queued: focus now",
    );
    expect(bannerOf([n("task.escalated", "<b>Pick</b> a plan")], DEFAULT_NOTIFICATIONS).body).toBe("Pick a plan");
  });
});
