/**
 * What went wrong in the first run, in plain words. The reason as the
 * server, the node or macOS gave it stays under them as the small print.
 */
export type Problem = { title: string; text: string; detail?: string };

const NETWORK = /resolve|dns|network|connection|connect error|timed? ?out|timeout|unreachable|offline|tls|certificate|http(?: status)? ?(?:4|5)\d\d|download/i;
const NO_SPACE = /no space|disk full|disk is full|quota exceeded|os error 28|ENOSPC/i;
const DENIED = /permission denied|operation not permitted|not permitted|EACCES|EPERM|os error 13/i;
/** macOS has a `git` that only offers to install Apple's tools, until they are there. */
const NO_TOOLS = /no developer tools were found|xcode-select|xcrun: error/i;
const PORT = /address (?:is )?already in use|EADDRINUSE|port \d+ is (?:taken|in use)|os error 48|os error 98/i;

const known = (raw: string): string | null =>
  NO_SPACE.test(raw) ? "This disk is full. Free some space, then try again." : DENIED.test(raw) ? "macOS did not let Axe write its files. Check your permissions, then try again." : null;

/** Axe on this Mac did not start. */
export function startProblem(raw: string | undefined): Problem {
  const detail = raw?.replace(/^(?:Server|Local node): /, "").trim();
  if (detail && NO_TOOLS.test(detail))
    return { title: "This Mac needs Apple's command line developer tools", text: "Press Install in Apple's window. When it is done, try again here.", detail };
  const text = detail && PORT.test(detail) ? "Another program uses the port Axe needs. Close it, then try again." : ((detail && known(detail)) ?? "Something stopped it. Try again, or look at the log.");
  return { title: "Axe could not start on this Mac", text, ...(detail ? { detail } : {}) };
}

/** An account's program did not install. */
export function installProblem(raw: string, account: string): Problem {
  const disk = known(raw);
  if (disk) return { title: `${account} could not be set up`, text: disk, detail: raw };
  if (NETWORK.test(raw)) return { title: "The download stopped", text: "Check your internet connection, then try again.", detail: raw };
  return { title: `${account} could not be set up`, text: "Try again, or choose another account.", detail: raw };
}

/** The sign-in was refused, or could not start. */
export function signInProblem(raw: string | undefined, account: string, how: "code" | "browser" | "key" | "start"): Problem {
  const text = {
    code: `${account} did not accept the code. Codes expire after a few minutes, so try again with a new one.`,
    browser: `${account} did not confirm the sign-in. Try again with a new code.`,
    key: `${account} did not accept this API key. Check it, then try again.`,
    start: `The sign-in to ${account} could not start. Try again, or use an API key.`,
  }[how];
  return { title: "That did not work", text, ...(raw ? { detail: raw } : {}) };
}
