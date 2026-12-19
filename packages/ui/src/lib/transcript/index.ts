import type { LogLine } from "../run-log";
import { antigravity } from "./antigravity";
import { claude } from "./claude";
import { codex } from "./codex";
import { opencode } from "./opencode";
import { pi } from "./pi";
import { obj, replay, str, type Parser } from "./shared";
export type { TranscriptEntry } from "./shared";
export { antigravity, claude, codex, opencode, pi };

/** Each harness's reader, by its name in `harness.rs`. */
const PARSERS: Record<string, Parser> = {
  "claude-code": claude,
  codex,
  pi,
  opencode,
  antigravity,
};

/** The harness a log's first JSON record looks like, for runs that did not
 * record one (and before the run's details load). */
function guess(lines: LogLine[]): string {
  for (const line of lines) {
    let v;
    try {
      v = obj(JSON.parse(line.text));
    } catch {
      continue;
    }
    const type = str(v.type);
    if (str(v.event)) return "antigravity";
    if (v.part !== undefined && str(v.sessionID)) return "opencode";
    if (/^(thread|turn|item)\./.test(type)) return "codex";
    if (
      ["session", "agent_start", "turn_start", "message_start"].includes(type)
    )
      return "pi";
    if (type) return "claude-code";
  }
  return "";
}

/** A run's log as readable turns, read by its harness's parser. Unknown
 * harnesses get one inspectable row per record. */
export function buildTranscript(lines: LogLine[], harness = "") {
  const parser = PARSERS[harness || guess(lines)];
  return parser ? parser(lines) : replay(lines, () => false);
}
