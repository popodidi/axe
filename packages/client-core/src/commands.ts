/** Starting a thread from the message box, in every client: where one can start, and what a leading `/command` says. */
import { isThread, type Chat } from "@axe-os/api-types";
import { CAP } from "./protocol";

/** Whether `chat` can have threads: they have one level. */
export const takesThreads = (chat: Chat, capabilities: readonly string[]) => capabilities.includes(CAP.threads) && !isThread(chat);

export const THREAD_COMMAND = "thread";
export const THREAD_PLACEHOLDER = "Start a thread…";

const LEADING_COMMAND_RE = /^\/([a-z][a-z0-9_-]*)(?:([\t \r\n]+)([\s\S]*))?$/i;

export interface ParsedLeadingSlashCommand {
  name: string;
  args: string;
  hasSeparator: boolean;
}

/**
 * Parses a leading `/command` token at the start of serialized composer text.
 * Returns `null` for ordinary text, code (`// ...`), file paths (`/usr/bin`),
 * URLs, or mid-message `/thread`.
 */
export function parseLeadingSlashCommand(text: string): ParsedLeadingSlashCommand | null {
  if (!text.startsWith("/")) return null;
  const m = LEADING_COMMAND_RE.exec(text);
  if (!m) return null;
  return {
    name: m[1]!.toLowerCase(),
    hasSeparator: m[2] !== undefined,
    args: m[3] ?? "",
  };
}
