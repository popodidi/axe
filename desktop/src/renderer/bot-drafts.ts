/** What the owner wrote for a bot in Settings → Bots and has not saved: it stays until saved or discarded, through leaving the page and renaming the bot from anywhere. */
import type { NewBotDraft } from "@axe-os/client-core/bot-manage";

/** `base`: the text the edit was made from. */
export type Draft = { base: string; text: string };
export const drafts = new Map<string, Draft>();
/** The form of a new bot, by profile. */
export const newBots = new Map<string, NewBotDraft>();
export const draftKey = (profile: string, name: string, part: string) => `${profile} ${name} ${part}`;

/** A bot's new name keeps what was written for it. */
export function moveDrafts(profile: string, from: string, to: string) {
  for (const part of ["identity", "conduct"]) {
    const d = drafts.get(draftKey(profile, from, part));
    if (!d) continue;
    drafts.delete(draftKey(profile, from, part));
    drafts.set(draftKey(profile, to, part), d);
  }
}
/** Forgets what was written (tests). */
export function forgetBotDrafts() {
  drafts.clear();
  newBots.clear();
}
