/**
 * How the window changes a rule (Settings → Routing): what of it a key may be
 * refused, and why, in plain words. What a bot runs on is changed as the bot
 * (`bot-writes.ts`), here too.
 */
import type { HubAction } from "@axe-os/data-hub";
import { withoutHints } from "@axe-os/client-core/node-manage";
import { sentence, serverWrites, type Writes } from "./server-writes";

/** What a key may be allowed apart from the rest, in words. */
const MAY = { add: "add rules", remove: "remove rules" } as const;
export type RuleRight = keyof typeof MAY;

/** Why the server refused, without its command hints. */
export function plainRuleRefusal(error: string): string {
  const differs = /runtime (\S+) has different harnesses/.exec(error);
  if (differs) return `${differs[1]} is a different tool on each node, so one rule cannot name it for all of them.`;
  const unknown = /unknown harness or runtime:? *["'`]?([^\s"'`(;]+)/i.exec(error);
  if (unknown) return `${unknown[1]} is not on a node this rule is for.`;
  if (/^no rule |^rule \S+ not found/i.test(error)) return "This rule is not there any more.";
  return sentence(withoutHints(error));
}

export type RuleWrites = Writes<RuleRight>;
/** What a notice about the rules is filed under: a newer one takes the last one's place. */
export const ABOUT_RULES = "rules";

export const {
  useWrites: useRuleWrites,
  mayNot: mayNotRule,
  forget: forgetRuleRefusals,
} = serverWrites<RuleRight>({
  may: MAY,
  rightOf: (a: HubAction) => (a.type === "removeRule" ? "remove" : "add"),
  plain: plainRuleRefusal,
  // Refused for these nodes, not for every rule.
  once: (error) => (/allowed nodes/.test(error) ? "A bot named here may not run on a node this rule names." : null),
  about: () => ABOUT_RULES,
});
