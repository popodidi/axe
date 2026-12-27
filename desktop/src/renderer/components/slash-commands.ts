/**
 * General, typed slash-command registry and parser for the chat composer.
 *
 * Keeps command discovery, filtering, availability, and execution decoupled
 * from both the dropdown picker UI and individual command semantics so future
 * commands can be registered without adding branches to `Composer`.
 */
import type { EditorState } from "prosemirror-state";
import type { Attachment, Chat } from "../../shared/api-types";
import type { AxeApi } from "../../shared/ipc";
import { unwrap } from "../api";

/** Concise one-line capability hint shared across chat composer surfaces. */
export const COMPOSER_PLACEHOLDER = "/ for commands · @ to reference";

/** Composer context evaluated when checking command availability. */
export interface SlashCommandContext {
  /** Surface variant: primary chat vs thread pane. */
  variant: "primary" | "thread";
  /** Loaded chat kind (`"direct"`, `"thread"`, etc.) when known. */
  chatKind?: string | null;
  /** Whether starting a thread is allowed in this chat. */
  canThread: boolean;
  /** Whether the composer is inside an existing or draft thread. */
  inThread: boolean;
  /** Whether the tour can run from here (the main chat with a bot). */
  canTour?: boolean;
}

export type SlashCommandAvailability =
  | { available: true }
  | { available: false; reason: string };

export interface SlashCommandPayload {
  /** Message body after the leading `/command` token (leading whitespace trimmed). */
  args: string;
  /** Canonical typed references (`task:1`, `bot:cos`, ...) collected from inline pills/text. */
  refs: string[];
  /** Ready attachments (uploaded files and pasted-text cards). */
  attachments: Attachment[];
  /** Optional reply target message id in the current chat. */
  replyTo?: number;
  /** Idempotency key reused across retries of the same payload. */
  idempotencyKey: string;
}

export interface SlashCommandRuntime {
  chatId: number | null;
  api: AxeApi;
  onThreadStarted?: (thread: Chat) => void;
  startTour?: (() => void) | null;
  showNote: (message: string) => void;
  focusEditor: () => void;
  ensureCommandPrefix: (name: string) => void;
}

export type SlashCommandExecutionResult =
  /** `note`: one line of feedback once the composer is cleared. */
  | { outcome: "sent"; note?: string }
  | { outcome: "needs_input"; note: string }
  | { outcome: "unavailable"; error: string };

/** Supported icon identifiers for active slash-command pills in the composer. */
export type SlashCommandIcon = "thread" | "command";

/** Descriptor for one slash command in the composer registry. */
export interface SlashCommandDescriptor {
  /** Lowercase command token without leading `/` (e.g. `"thread"`). */
  readonly name: string;
  /** Other names that run it when typed in full; the picker does not list them. */
  readonly aliases?: readonly string[];
  /** Optional icon rendered inside the active leading command pill. */
  readonly icon?: SlashCommandIcon;
  /** Optional subtle inline placeholder shown after the pill while args are empty. */
  readonly placeholder?: string;
  /** Short usage hint shown in the dropdown (e.g. `"/thread <message>"`). */
  readonly usage: string;
  /** Concise description shown in the dropdown. */
  readonly description: string;
  /** Optional extra keywords matched during filtering. */
  readonly keywords?: readonly string[];
  /** Dynamic availability check for the current composer context. */
  availability(ctx: SlashCommandContext): SlashCommandAvailability;
  /** Executes the command on composer submit. */
  execute(
    payload: SlashCommandPayload,
    runtime: SlashCommandRuntime,
  ): Promise<SlashCommandExecutionResult>;
}

export interface SlashCommandMatch {
  descriptor: SlashCommandDescriptor;
  availability: SlashCommandAvailability;
}

export interface SlashCommandRegistry {
  readonly commands: readonly SlashCommandDescriptor[];
  get(name: string): SlashCommandDescriptor | undefined;
}

export function createSlashCommandRegistry(
  commands: readonly SlashCommandDescriptor[],
): SlashCommandRegistry {
  const byName = new Map<string, SlashCommandDescriptor>();
  for (const cmd of commands) {
    for (const name of [cmd.name, ...(cmd.aliases ?? [])]) byName.set(name.toLowerCase(), cmd);
  }
  return {
    commands,
    get(name: string) {
      return byName.get(name.toLowerCase());
    },
  };
}

/** Active `/` trigger at the very start of the first paragraph while typing a command token. */
export interface ActiveSlashTrigger {
  /** ProseMirror document offset of the leading `/` (always `1` in paragraph 0). */
  from: number;
  /** ProseMirror document offset of the caret. */
  to: number;
  /** Lowercase query typed after `/` (empty string right after typing `/`). */
  query: string;
  /** Raw text from `/` to caret (e.g. `"/th"`). */
  raw: string;
}

const SLASH_TRIGGER_RE = /^\/([a-z0-9_-]*)$/i;
const LEADING_COMMAND_RE = /^\/([a-z][a-z0-9_-]*)(?:([\t \r\n]+)([\s\S]*))?$/i;

/**
 * Detects an active leading `/` command token being typed at the start of the
 * composer (first paragraph only, before any whitespace or mention nodes).
 * Normal text, paths like `/usr/bin`, URLs, `// comments`, and mid-line `/`
 * never trigger the picker.
 */
export function detectSlashTrigger(state: EditorState): ActiveSlashTrigger | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return null;
  // Must be in the very first block of the document.
  if ($from.index(0) !== 0) return null;

  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\u0000", "\u0000");
  if (!textBefore.startsWith("/") || textBefore.includes("\u0000")) return null;
  // If there is already non-whitespace text immediately after the caret in the
  // same token (e.g., editing `/usr/bin` at `/u|sr`), do not open the picker.
  const textAfter = $from.parent.textBetween(
    $from.parentOffset,
    $from.parent.content.size,
    "\u0000",
    "\u0000",
  );
  if (textAfter.length > 0 && !/^[\s]/.test(textAfter)) return null;

  const match = SLASH_TRIGGER_RE.exec(textBefore);
  if (!match) return null;

  const from = $from.start();
  const to = selection.from;
  return {
    from,
    to,
    query: match[1].toLowerCase(),
    raw: textBefore,
  };
}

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
    name: m[1].toLowerCase(),
    hasSeparator: m[2] !== undefined,
    args: m[3] ?? "",
  };
}

/**
 * Filters and ranks registered commands for `query` in `ctx`.
 * Prefix matches on `name` rank ahead of substring/keyword matches; equals keep
 * the registry's order.
 */
export function matchSlashCommands(
  registry: SlashCommandRegistry,
  query: string,
  ctx: SlashCommandContext,
): SlashCommandMatch[] {
  const q = query.trim().toLowerCase();
  const ranked: Array<{ score: number; item: SlashCommandMatch }> = [];
  for (const descriptor of registry.commands) {
    let score = 0;
    if (!q) {
      score = 1;
    } else if (descriptor.name.startsWith(q)) {
      score = 3;
    } else if (descriptor.name.includes(q)) {
      score = 2;
    } else if (
      descriptor.description.toLowerCase().includes(q) ||
      descriptor.keywords?.some((kw) => kw.toLowerCase().includes(q))
    ) {
      score = 1;
    }
    if (score > 0) {
      ranked.push({
        score,
        item: {
          descriptor,
          availability: descriptor.availability(ctx),
        },
      });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.map((r) => r.item);
}

/**
 * Resolves a leading `/command` against `registry`. Unknown commands return
 * `null` so they are treated as safe literal message text.
 */
export function resolveSlashCommand(
  registry: SlashCommandRegistry,
  text: string,
): { descriptor: SlashCommandDescriptor; parsed: ParsedLeadingSlashCommand } | null {
  const parsed = parseLeadingSlashCommand(text);
  if (!parsed) return null;
  const descriptor = registry.get(parsed.name);
  if (!descriptor) return null;
  return { descriptor, parsed };
}

/**
 * Returns the registered descriptor if `name` is both registered and currently
 * available in `ctx`, or `null` otherwise.
 */
export function getAvailableSlashCommand(
  registry: SlashCommandRegistry,
  ctx: SlashCommandContext,
  name: string,
): SlashCommandDescriptor | null {
  const descriptor = registry.get(name);
  if (!descriptor) return null;
  return descriptor.availability(ctx).available ? descriptor : null;
}

/** Built-in `/thread` command: atomically posts root message, opens thread, wakes bot only in thread. */
export const THREAD_SLASH_COMMAND: SlashCommandDescriptor = {
  name: "thread",
  icon: "thread",
  placeholder: "Start a thread…",
  usage: "/thread <message>",
  description: "Send message and open a thread",
  keywords: ["new", "start", "topic"],
  availability(ctx) {
    if (ctx.inThread || ctx.variant === "thread" || ctx.chatKind === "thread") {
      return {
        available: false,
        reason: "Already in a thread — threads are single-level",
      };
    }
    if (!ctx.canThread) {
      return {
        available: false,
        reason: "Threads are only available in direct chats",
      };
    }
    return { available: true };
  },
  async execute(payload, runtime) {
    if (!payload.args.trim() && payload.attachments.length === 0) {
      runtime.ensureCommandPrefix("thread");
      runtime.focusEditor();
      return {
        outcome: "needs_input",
        note: "Type a message after /thread to start the thread",
      };
    }
    if (runtime.chatId === null) {
      return {
        outcome: "unavailable",
        error: "Cannot start a thread here",
      };
    }
    const res = await unwrap(
      runtime.api.hubAction({
        type: "startThread",
        chatId: runtime.chatId,
        text: payload.args,
        ...(payload.refs.length ? { refs: payload.refs } : {}),
        attachments: payload.attachments,
        idempotencyKey: payload.idempotencyKey,
        ...(payload.replyTo !== undefined ? { replyTo: payload.replyTo } : {}),
      }),
    );
    runtime.onThreadStarted?.(res.thread);
    return { outcome: "sent" };
  },
};

/** Built-in `/onboard` command: the tour (tour.ts), as Show me around starts it. */
export const ONBOARD_SLASH_COMMAND: SlashCommandDescriptor = {
  name: "onboard",
  usage: "/onboard",
  description: "A short tour; the bot can control this window until it ends",
  keywords: ["tour", "help", "start", "around"],
  availability: (ctx) => (ctx.canTour ? { available: true } : { available: false, reason: "The tour starts from your chat with a bot" }),
  async execute(_payload, runtime) {
    if (!runtime.startTour) return { outcome: "unavailable", error: "The tour starts from your chat with a bot" };
    runtime.startTour();
    return { outcome: "sent" };
  },
};

/** Built-in `/cancel` command: stops the live run of this chat (or thread) only; posts nothing. */
export const CANCEL_SLASH_COMMAND: SlashCommandDescriptor = {
  name: "cancel",
  aliases: ["stop"],
  usage: "/cancel",
  description: "Stop the bot's current run in this chat",
  keywords: ["abort"],
  availability: () => ({ available: true }),
  async execute(payload, runtime) {
    if (payload.args.trim() || payload.attachments.length > 0) {
      return { outcome: "needs_input", note: "Send /cancel on its own, without text or files" };
    }
    // A draft thread has no chat yet, so nothing runs in it.
    const stopped = runtime.chatId !== null && (await unwrap(runtime.api.hubAction({ type: "stopRun", chatId: runtime.chatId }))).stopped;
    return { outcome: "sent", note: stopped ? "Run cancelled" : "Nothing is running here" };
  },
};

/** The commands every composer offers, the everyday one first: `/` and Enter picks it. */
export const DEFAULT_SLASH_COMMANDS: SlashCommandRegistry = createSlashCommandRegistry([
  THREAD_SLASH_COMMAND,
  CANCEL_SLASH_COMMAND,
  ONBOARD_SLASH_COMMAND,
]);
