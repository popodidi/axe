/**
 * A problem report as a GitHub issue: a link that opens a new issue with
 * everything filled in, for a person to submit. Axe posts nothing itself.
 * `crates/axe-core/src/telemetry/report.rs` makes the same link for the
 * command line; `issue-cases.json` beside it holds both to that.
 */
const NEW_ISSUE = "https://github.com/popodidi/axe/issues/new";
/** For security problems: private, on GitHub. */
export const SECURITY_URL = "https://github.com/popodidi/axe/security/advisories/new";
/** Somebody who is not signed in is sent through this, with the link encoded once more. */
const LOGIN = "https://github.com/login?return_to=";
/**
 * The longest such address. GitHub fails on more than about 5800 characters
 * (a signed-out Chromium, December 2026), less when the browser has more
 * cookies. Signed in, the link itself may be about 7000.
 */
export const MAX_LINK = 4800;

export type IssueParts = { title: string; text: string; system: string | null; errors: string; log: string };
export type IssueFile = "what-happened.txt" | "error-messages.txt" | "last-hour.log";
export type Issue = { url: string; files: { name: IssueFile; text: string }[] };

/** The first line of what somebody wrote. */
export function titleOf(text: string): string {
  const line = Array.from(text.split("\n").map((l) => l.trim()).find(Boolean) ?? "");
  return line.length > 80 ? `${line.slice(0, 80).join("")}…` : line.join("");
}

/** As a block of code, in which GitHub reads no names, links or numbers. */
function fenced(text: string): string {
  const fence = "`".repeat(Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length)) + 1);
  return `${fence}text\n${text}\n${fence}`;
}

const attach = (name: IssueFile) => `Too long for this text: attached as ${name}.`;

/** The text of the issue, with a file's name in place of a part that is `apart`. */
export function issueBody(p: Omit<IssueParts, "title">, apart: IssueFile[] = []): string {
  const part = (name: IssueFile, text: string) => (apart.includes(name) ? attach(name) : fenced(text));
  return [
    `### What happened?\n\n${p.text}`,
    p.system && `### Version and system\n\n${p.system}`,
    p.errors && `### Error messages\n\n${part("error-messages.txt", p.errors)}`,
    p.log && `### Last hour of the log\n\n${part("last-hour.log", p.log)}`,
  ].filter(Boolean).join("\n\n");
}

const link = (title: string, body: string) => `${NEW_ISSUE}?${new URLSearchParams({ title, body }).toString()}`;
const fits = (url: string) => LOGIN.length + new URLSearchParams({ "": url }).toString().length - 1 <= MAX_LINK;

/** The link, and as files what is too long for it. Nothing is cut without saying so in the issue. */
export function issueOf(p: IssueParts): Issue {
  const long = [
    { name: "error-messages.txt", text: p.errors },
    { name: "last-hour.log", text: p.log },
  ] as const;
  const files: Issue["files"] = [];
  let text = p.text;
  let apart: IssueFile[] = long.map((f) => f.name);
  const url = (words = text, names = apart) => link(p.title, issueBody({ ...p, text: words }, names));
  if (!fits(url())) {
    // As much of the beginning as there is room for.
    const letters = Array.from(p.text);
    const start = (n: number) => {
      const start = letters.slice(0, n).join("").trimEnd();
      // A block of code that is cut ends here, not with the issue.
      const open = start.split("\n").filter((l) => l.startsWith("```")).length % 2 === 1;
      return `${start}…${open ? "\n```" : ""}\n\n${attach("what-happened.txt")}`;
    };
    let [n, most] = [0, letters.length - 1];
    while (n < most) {
      const half = Math.ceil((n + most) / 2);
      if (fits(url(start(half)))) n = half;
      else most = half - 1;
    }
    text = start(n);
    files.push({ name: "what-happened.txt", text: p.text });
  }
  for (const f of long) {
    const inline = apart.filter((name) => name !== f.name);
    // The first part only saves work on a long one.
    if (f.text.length <= MAX_LINK && fits(url(text, inline))) apart = inline;
    else if (f.text) files.push(f);
  }
  return { url: url(), files };
}
