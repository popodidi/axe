/**
 * How the window changes a bot (the side panel's menu, the chat's title menu,
 * Settings → Bots): what of it a key may be refused, and why, in plain words.
 */
import type { HubAction } from "@axe-os/data-hub";
import { sentence, serverWrites, type Writes } from "./server-writes";

export { Refusal } from "./server-writes";

/** What a key may be allowed apart from the rest, in words. */
const MAY = {
  createBot: "make bots",
  renameBot: "rename bots",
  pauseBot: "pause bots",
  resumeBot: "resume bots",
  stopBot: "stop a run",
  resetBot: "reset a session",
  archiveBot: "archive bots",
  unarchiveBot: "bring bots back",
  runtime: "change a bot's runtime",
  nodes: "move bots",
  about: "change what a bot is",
  names: "change a bot's labels or repos",
  telegram: "change a bot's Telegram",
  telegramOwner: "reset the Telegram owner",
} as const;
export type BotRight = keyof typeof MAY;

/** Which of them an action needs. */
export function rightOf(a: HubAction): BotRight {
  if (a.type === "editBot") {
    const e = a.edit;
    if (e.agent !== undefined || e.backup !== undefined) return "runtime";
    if (e.node !== undefined || e.allow_nodes || e.disallow_nodes) return "nodes";
    return e.add_labels || e.remove_labels || e.repos ? "names" : "about";
  }
  if (a.type === "resetTelegramOwner") return "telegramOwner";
  if (a.type in MAY) return a.type as BotRight;
  return "telegram";
}

/** Why the server refused, without its command hints. */
export function plainRefusal(error: string): string {
  if (/has no live run/i.test(error)) return "It is not running anything any more.";
  if (/live run|is running/i.test(error)) return "It is working right now. Stop it first, or try again when it is done.";
  if (/^webhook set/i.test(error)) return "Something else receives this Telegram bot's messages.";
  if (/different Telegram bot/i.test(error)) return "This token is for a different Telegram bot.";
  if (/^no bot |^bot \S+ not found/i.test(error)) return "This bot is not there any more.";
  return sentence(error);
}

export type BotWrites = Writes<BotRight>;
/** What a notice about `bot` is filed under: a newer one takes the last one's place. */
export const aboutBot = (bot: string) => `bot ${bot}`;

export const {
  useWrites: useBotWrites,
  mayNot,
  forget: forgetRefusals,
} = serverWrites<BotRight>({
  may: MAY,
  rightOf,
  plain: plainRefusal,
  // Refused for this name, not for every rename.
  once: (error) => (/access is by name/.test(error) ? "That name would change who may reach what, so the server refused it. Pick another." : null),
  about: (a) => ("bot" in a && typeof a.bot === "string" ? aboutBot(a.bot) : undefined),
});
