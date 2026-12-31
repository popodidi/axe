import type { Chat } from "@axe-os/api-types";
import { expect, test } from "vitest";
import { parseLeadingSlashCommand, takesThreads } from "./commands";
import { CAP } from "./protocol";

test("parses leading /command tokens and leaves paths, URLs, comments, and mid-text literals untouched", () => {
  expect(parseLeadingSlashCommand("/thread")).toEqual({ name: "thread", hasSeparator: false, args: "" });
  expect(parseLeadingSlashCommand("/thread   ")).toEqual({ name: "thread", hasSeparator: true, args: "" });
  expect(parseLeadingSlashCommand("/thread hello world")).toEqual({ name: "thread", hasSeparator: true, args: "hello world" });
  expect(parseLeadingSlashCommand("/thread\nline two")).toEqual({ name: "thread", hasSeparator: true, args: "line two" });
  // Safe literals: never parsed as commands
  expect(parseLeadingSlashCommand("/usr/local/bin")).toBeNull();
  expect(parseLeadingSlashCommand("https://example.com/thread")).toBeNull();
  expect(parseLeadingSlashCommand("// comment")).toBeNull();
  expect(parseLeadingSlashCommand("hello /thread")).toBeNull();
  expect(parseLeadingSlashCommand(" /thread leading space")).toBeNull();
});

test("a direct chat takes threads, a thread takes none, nor does a server without them", () => {
  const chat = (kind: string) => ({ id: 1, kind }) as Chat;
  expect(takesThreads(chat("direct"), [CAP.threads])).toBe(true);
  expect(takesThreads(chat("thread"), [CAP.threads])).toBe(false);
  expect(takesThreads(chat("direct"), [])).toBe(false);
});
