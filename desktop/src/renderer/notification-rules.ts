/**
 * Reads and changes the owner's notification rules on the active profile's
 * server, for Settings → Notification Rules and for remote control
 * (`settings.rules.*`). Everything runs in turn: a change starts from the
 * rules as the server has them then, writes only what differs, and hands the
 * result to whoever listens, so rules set elsewhere stay and an open panel
 * follows a remote change at once.
 */
import type { NotificationSink } from "../shared/api-types";
import type { AxeApi, Result } from "../shared/ipc";
import {
  chatWake,
  ROUTINE_FAILURES,
  ruleSettings,
  SERVICE_FAILURES,
  workWake,
  type RuleData,
  type RuleSettings,
  type RuleTarget,
} from "../shared/notify-rules";

export type RulesApi = Pick<AxeApi, "getNotificationRules" | "listBots" | "setNotificationRule" | "removeNotificationRule" | "setNotificationSink">;
/** The settings to change; `bots` names only the bots that change. */
export type RulePatch = Partial<RuleSettings>;

type Shared = { last: Promise<unknown>; listeners: Set<(data: RuleData) => void> };
const shared = new WeakMap<RulesApi, Shared>();
function sharedOf(api: RulesApi): Shared {
  let s = shared.get(api);
  if (!s) shared.set(api, (s = { last: Promise.resolve(), listeners: new Set() }));
  return s;
}
function inTurn<T>(api: RulesApi, job: () => Promise<T>): Promise<T> {
  const s = sharedOf(api);
  const run = s.last.then(job);
  s.last = run.catch(() => undefined);
  return run;
}

/** Calls back with the rules after each change; returns its unsubscribe. */
export function onRulesChanged(api: RulesApi, cb: (data: RuleData) => void): () => void {
  const { listeners } = sharedOf(api);
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

async function read(api: RulesApi): Promise<Result<RuleData> & { botsError?: string }> {
  const [rules, bots] = await Promise.all([api.getNotificationRules(), api.listBots()]);
  if (!rules.ok) return rules;
  const names = bots.ok ? bots.value.filter((b) => !b.archived).map((b) => b.name) : [];
  return { ok: true, value: { ...rules.value, bots: names }, ...(bots.ok ? {} : { botsError: bots.error }) };
}

export const loadRules = (api: RulesApi): Promise<Result<RuleData>> => inTurn(api, () => read(api));

/** Why `patch` cannot apply, or null. */
function problem(data: RuleData, patch: RulePatch): string | null {
  const named = [...Object.keys(patch.bots ?? {}), ...(patch.telegramBot ? [patch.telegramBot] : [])];
  const unknown = named.find((b) => !data.bots.includes(b));
  if (unknown !== undefined) return `unknown bot ${unknown.slice(0, 64)}`;
  if (patch.telegram && !patch.telegramBot && !ruleSettings(data).telegramBot) return "the Telegram fallback needs a bot to send through";
  return null;
}

/** The requests that take the server from `data` to `patch`, one per rule. */
function writes(api: RulesApi, data: RuleData, patch: RulePatch): (() => Promise<Result<unknown>>)[] {
  const now = ruleSettings(data);
  const differs = (k: Exclude<keyof RuleSettings, "bots">) => patch[k] !== undefined && patch[k] !== null && patch[k] !== now[k];
  const out: (() => Promise<Result<unknown>>)[] = [];
  const put = (target: RuleTarget, wake: string[]) =>
    out.push(() => (wake.length ? api.setNotificationRule({ ...target, wake }) : api.removeNotificationRule(target)));

  if (differs("chats") || differs("botChats")) put({ chat: "*" }, chatWake(patch.chats ?? now.chats, patch.botChats ?? now.botChats));
  for (const [bot, level] of Object.entries(patch.bots ?? {})) {
    if (level === now.bots[bot]) continue;
    if (level === "default") put({ bot }, []);
    else {
      const old = data.subscriptions.find((s) => s.target_kind === "bot" && s.target_id === bot);
      // Muted is a rule without events, not a rule removed.
      const wake = chatWake(level, level !== "mute" && !!old?.wake.includes("observed"));
      out.push(() => api.setNotificationRule({ bot, wake }));
    }
  }
  const events = ([["escalations", "escalated"], ["doneTasks", "done"], ["newTasks", "new"]] as const).filter(([k]) => differs(k));
  if (events.length) {
    const kept = workWake(data.subscriptions, "all", events.map(([, e]) => e), false);
    put({ all: true }, [...kept, ...events.filter(([k]) => patch[k]).map(([, e]) => e)]);
  }
  if (differs("serviceFailures")) put({ service: "*" }, workWake(data.subscriptions, "service", SERVICE_FAILURES, !!patch.serviceFailures));
  if (differs("routineFailures")) put({ routine: "*" }, workWake(data.subscriptions, "routine", ROUTINE_FAILURES, !!patch.routineFailures));
  if (differs("axe")) out.push(() => api.setNotificationSink({ sink: "desktop", enabled: patch.axe }));
  if (differs("telegram") || differs("telegramBot") || differs("telegramDelay")) {
    const bot = patch.telegramBot ?? now.telegramBot;
    const config: NotificationSink["config"] = { ...(bot ? { bot } : {}), delay_seconds: patch.telegramDelay ?? now.telegramDelay };
    out.push(() => api.setNotificationSink({ sink: "telegram", ...(differs("telegram") ? { enabled: patch.telegram } : {}), config }));
  }
  return out;
}

/** Applies `patch` and answers with the rules after it; a refused value changes nothing. */
export function changeRules(api: RulesApi, patch: RulePatch): Promise<Result<RuleData>> {
  return inTurn(api, async () => {
    const before = await read(api);
    if (!before.ok) return before;
    if (before.botsError && (patch.bots || patch.telegramBot || patch.telegram)) return { ok: false, status: 409, error: before.botsError };
    const refused = problem(before.value, patch);
    if (refused) return { ok: false, status: 400, error: refused };
    let failed: Extract<Result<unknown>, { ok: false }> | null = null;
    for (const write of writes(api, before.value, patch)) {
      const r = await write();
      if (!r.ok) {
        failed = r;
        break;
      }
    }
    const after = await read(api);
    if (after.ok) for (const cb of sharedOf(api).listeners) cb(after.value);
    return failed ?? after;
  });
}
