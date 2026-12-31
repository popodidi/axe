/**
 * How the window changes a bot (the side panel's menu, the chat's title menu,
 * Settings → Bots): what of it a key may be refused, and why, in plain words.
 */
import { botWrites, type BotRight } from "@axe-os/client-core/bot-manage";
import { serverWrites, type Writes } from "./server-writes";

export { Refusal } from "./server-writes";
export { aboutBot, type BotRight } from "@axe-os/client-core/bot-manage";

export type BotWrites = Writes<BotRight>;

export const { useWrites: useBotWrites, mayNot, forget: forgetRefusals } = serverWrites<BotRight>(botWrites);
