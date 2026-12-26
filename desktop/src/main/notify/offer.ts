/**
 * The notifications opt-in (store doc
 * harvis/docs/decisions/axe-desktop-notifications-design.md §3 step 1): a
 * calm card once a bot has answered or a task exists, and the owner has no
 * subscriptions yet;
 * Enable writes the quiet defaults (escalations, bot replies and
 * mentions, service and routine failures; no task new/done, no bot-to-bot
 * chats) through `/api/subscriptions`, where every Mac and the CLI see them.
 */
import type { Subscription } from "../../shared/api-types";
import type { ConnState, Result } from "../../shared/ipc";
export { muteUntil } from "../../shared/notify-rules";

export const DEFAULT_RULES: Record<string, unknown>[] = [
  { all: true, wake: ["escalated"] },
  { chat: "*", wake: ["message", "mention"] },
  { service: "*", wake: ["failed", "crash_loop"] },
  { routine: "*", wake: ["failed"] },
];

export type OfferDeps = {
  state(): Pick<ConnState, "status" | "principal">;
  dismissed(): boolean;
  /** Whether a bot has answered in a chat, or there is a task: only then
   * is there something to be notified of. */
  started(): Promise<boolean>;
  listSubscriptions(): Promise<Result<Subscription[]>>;
  setSubscription(body: Record<string, unknown>): Promise<Result<unknown>>;
};

export async function notificationOffer(d: OfferDeps): Promise<Result<{ offer: boolean; later?: boolean }>> {
  const s = d.state();
  const no = { ok: true as const, value: { offer: false } };
  if (d.dismissed() || s.status !== "connected" || s.principal !== "owner") return no;
  const r = await d.listSubscriptions();
  if (!r.ok) return r;
  if (r.value.length > 0) return no;
  return (await d.started()) ? { ok: true, value: { offer: true } } : { ok: true, value: { offer: false, later: true } };
}

/** Writes the default rules; the first refusal stops and answers. */
export async function enableDefaults(d: Pick<OfferDeps, "setSubscription">): Promise<Result<null>> {
  for (const rule of DEFAULT_RULES) {
    const r = await d.setSubscription(rule);
    if (!r.ok) return r;
  }
  return { ok: true, value: null };
}

