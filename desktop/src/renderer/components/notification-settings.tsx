/**
 * Notifications in Settings (store doc
 * harvis/docs/decisions/axe-desktop-notifications-design.md §3 step 2):
 *
 * - Profile → Notification Rules (`NotificationRules`): the owner's
 *   subscriptions on the active profile's server, shared by every Mac and
 *   the CLI (`axe subscription`): chats (all, per bot, bot-to-bot), work
 *   (escalations, done tasks, new tasks, service and routine failures), and
 *   the delivery subscribers (Axe Desktop, the Telegram fallback). Each
 *   change applies at once.
 * - Axe Desktop → Notifications (`NotificationPrefsPanel`): how this Mac
 *   shows them (sound, quiet while viewing, preview, the unread count,
 *   mute), from `settings.json`.
 */
import { Alert, Button, Panel, PanelHead, Select } from "@axe-os/ui";
import { useEffect, useRef, useState } from "react";
import type { BotSummary, NotificationSink, Subscription } from "../../shared/api-types";
import type { SinkChange } from "../../shared/ipc";
import {
  chatWake,
  DELAYS,
  ROUTINE_FAILURES,
  ruleText,
  rulesOf,
  SERVICE_FAILURES,
  sinkOf,
  workWake,
  muteUntil,
  type ChatLevel,
  type RuleTarget,
} from "../../shared/notify-rules";
import type { NotificationPrefs } from "../../shared/profiles";
import { useAxe } from "../api";
import { Row, Segmented, SwitchRow } from "./settings-parts";
import styles from "./settings-dialog.module.css";

type Loaded = { subscriptions: Subscription[]; sinks: NotificationSink[]; bots: BotSummary[] };

export function NotificationRules({ active }: { active: boolean }) {
  const api = useAxe();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Bumped after each change: the rules load again. */
  const [tick, setTick] = useState(0);
  /** The last change to the `all *` rule: the Work switches share it, so they write in turn. */
  const lastWork = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!active) return;
    let live = true;
    void Promise.all([api.getNotificationRules(), api.listBots()]).then(([r, b]) => {
      if (!live) return;
      if (!r.ok) return setError(r.error);
      setData({ ...r.value, bots: b.ok ? b.value.filter((x) => !x.archived) : [] });
    });
    return () => {
      live = false;
    };
  }, [api, active, tick]);
  if (!active) return <p className={styles.hint}>Notification rules live on the server: switch to this profile to change them.</p>;
  if (!data) return error ? <Alert>{error}</Alert> : <p className={styles.hint}>Loading…</p>;

  const rules = rulesOf(data.subscriptions);
  const run = async (p: Promise<{ ok: boolean; error?: string }>) => {
    setBusy(true);
    const r = await p;
    setError(r.ok ? null : (r.error ?? "failed"));
    setBusy(false);
    setTick((n) => n + 1);
  };
  const put = (target: RuleTarget, wake: string[] | null) =>
    void run(wake && wake.length ? api.setNotificationRule({ ...target, wake }) : api.removeNotificationRule(target));
  /** Switches one event on the rule as the server has it now, not as last loaded. */
  const putWork = (event: Parameters<typeof workWake>[1], on: boolean) => {
    const change = lastWork.current.then(async () => {
      const r = await api.getNotificationRules();
      if (!r.ok) return r;
      const wake = workWake(r.value.subscriptions, event, on);
      return wake ? api.setNotificationRule({ all: true, wake }) : api.removeNotificationRule({ all: true });
    });
    lastWork.current = change.catch(() => undefined);
    void run(change);
  };
  const level = rules.chats ?? "mute";
  const telegram = sinkOf(data.sinks, "telegram");
  const desktop = sinkOf(data.sinks, "desktop");
  const sink = (c: SinkChange) => void run(api.setNotificationSink(c));
  const tgBot = telegram?.config.bot ?? data.bots[0]?.name;
  const delay = telegram?.config.delay_seconds ?? 300;

  return (
    <>
      {error && <Alert>{error}</Alert>}
      <Panel aria-label="Chats">
        <PanelHead label="Chats" meta="Bot messages to you" />
        <Row label="Every chat" hint="A bot's reply, or only when it mentions you">
          <Segmented<ChatLevel>
            name="Every chat"
            value={level}
            options={[
              ["all", "All"],
              ["mentions", "@ Mentions"],
              ["mute", "Off"],
            ]}
            onChange={(l) => put({ chat: "*" }, chatWake(l, rules.observed))}
            disabled={busy}
          />
        </Row>
        <SwitchRow
          label="Bot-to-bot chats"
          hint="Chats between bots that you only read"
          checked={rules.observed}
          onChange={(on) => put({ chat: "*" }, chatWake(level, on))}
        />
        {data.bots.map((b) => (
          <Row key={b.name} label={b.name} hint={rules.bots[b.name] ? undefined : "As every chat"}>
            <Segmented<ChatLevel | "default">
              name={`Bot ${b.name}`}
              value={rules.bots[b.name] ?? "default"}
              options={[
                ["default", "Default"],
                ["all", "All"],
                ["mentions", "@"],
                ["mute", "Mute"],
              ]}
              onChange={(l) =>
                void run(l === "default" ? api.removeNotificationRule({ bot: b.name }) : api.setNotificationRule({ bot: b.name, wake: chatWake(l) }))
              }
              disabled={busy}
            />
          </Row>
        ))}
      </Panel>
      <Panel aria-label="Work">
        <PanelHead label="Work" meta="Tasks, services and routines" />
        <SwitchRow
          label="Escalations and decisions"
          hint="A task escalated to you"
          checked={rules.escalations}
          onChange={(on) => putWork("escalated", on)}
        />
        <SwitchRow label="Done tasks" hint="Every task, as it finishes" checked={rules.doneTasks} onChange={(on) => putWork("done", on)} />
        <SwitchRow label="New tasks" hint="Every task, as it is created" checked={rules.newTasks} onChange={(on) => putWork("new", on)} />
        <SwitchRow label="Service failures" hint="A service failed or is crash looping" checked={rules.services} onChange={(on) => put({ service: "*" }, on ? SERVICE_FAILURES : null)} />
        <SwitchRow label="Routine failures" hint="A task a routine created was escalated" checked={rules.routines} onChange={(on) => put({ routine: "*" }, on ? ROUTINE_FAILURES : null)} />
        {rules.other.length > 0 && (
          <Row label="Other rules" hint="Change these with axe subscription" wide>
            <ul className={styles.ruleList}>
              {rules.other.map((s) => (
                <li key={`${s.target_kind}:${s.target_id}`}>{ruleText(s)}</li>
              ))}
            </ul>
          </Row>
        )}
      </Panel>
      <Panel aria-label="Delivery">
        <PanelHead label="Delivery" meta="Where notifications go" />
        <SwitchRow
          label="Axe"
          hint="Banners, the Dock and the menu bar on every Mac with this profile"
          checked={desktop?.enabled ?? true}
          onChange={(on) => sink({ sink: "desktop", enabled: on })}
        />
        <SwitchRow
          label="Telegram fallback"
          hint="Sent to your private chat when still unread"
          checked={telegram?.enabled ?? false}
          onChange={(on) => sink({ sink: "telegram", enabled: on, config: { ...(tgBot ? { bot: tgBot } : {}), delay_seconds: delay } })}
        />
        {telegram?.enabled && (
          <>
            <Row label="Send through">
              <Select
                ariaLabel="Telegram bot"
                value={tgBot ?? ""}
                options={data.bots.map((b) => ({ value: b.name, label: b.name }))}
                onChange={(bot) => sink({ sink: "telegram", config: { bot, delay_seconds: delay } })}
              />
            </Row>
            <Row label="When">
              <Select
                ariaLabel="Telegram delay"
                value={String(delay)}
                options={DELAYS.map(([v, label]) => ({ value: String(v), label }))}
                onChange={(v) => sink({ sink: "telegram", config: { ...(tgBot ? { bot: tgBot } : {}), delay_seconds: Number(v) } })}
              />
            </Row>
          </>
        )}
      </Panel>
    </>
  );
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });


export function NotificationPrefsPanel({ prefs, now = Date.now }: { prefs: NotificationPrefs; now?: () => number }) {
  const api = useAxe();
  const set = (p: Partial<NotificationPrefs>) => void api.setAppSettings({ notifications: p });
  const muted = prefs.mutedUntil && prefs.mutedUntil > now() ? prefs.mutedUntil : null;
  return (
    <Panel aria-label="This Mac">
      <PanelHead label="This Mac" meta="How notifications show here" />
      <Row label="macOS permission" hint="Allow, banner style and Focus are set in System Settings">
        <Button variant="ghost" onClick={() => void api.openNotificationSettings()}>
          Open System Settings ↗
        </Button>
      </Row>
      <Row label="Sound">
        <Segmented<NotificationPrefs["sound"]>
          name="Sound"
          value={prefs.sound}
          options={[
            ["silent", "Silent"],
            ["subtle", "Subtle"],
          ]}
          onChange={(sound) => set({ sound })}
        />
      </Row>
      <SwitchRow label="Quiet when viewing the chat" hint="No banner for the chat the window shows" checked={prefs.quietWhenViewing} onChange={(quietWhenViewing) => set({ quietWhenViewing })} />
      <SwitchRow label="Show message preview" hint="A chat banner shows the message text" checked={prefs.preview} onChange={(preview) => set({ preview })} />
      <SwitchRow label="Dock and menu bar unread count" checked={prefs.badge} onChange={(badge) => set({ badge })} />
      <Row label="Mute this Mac" hint={muted ? `Muted until ${clock(muted)}` : "Banners pause; the count still updates"}>
        {muted ? (
          <Button variant="ghost" onClick={() => set({ mutedUntil: null })}>
            Unmute
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={() => set({ mutedUntil: muteUntil("hour", now()) })}>
              1 hour
            </Button>
            <Button variant="ghost" onClick={() => set({ mutedUntil: muteUntil("tomorrow", now()) })}>
              Until tomorrow
            </Button>
          </>
        )}
      </Row>
    </Panel>
  );
}
