/**
 * Notifications in Settings (store doc
 * harvis/docs/decisions/axe-desktop-notifications-design.md §3 step 2):
 *
 * - Profile → Notification Rules (`NotificationRules`): the owner's
 *   subscriptions on the active profile's server, shared by every Mac and
 *   the CLI (`axe subscription`): chats (all, per bot, bot-to-bot), work
 *   (escalations, done tasks, new tasks, service and routine failures), and
 *   the delivery subscribers (Axe Desktop, the Telegram fallback). Each
 *   change applies at once, also one made with `axe rc`
 *   (`notification-rules.ts`).
 * - Axe Desktop → Notifications (`NotificationPrefsPanel`): how this Mac
 *   shows them (sound, quiet while viewing, preview, the unread count,
 *   mute), from `settings.json`.
 */
import { Alert, Button, Panel, PanelHead, Select } from "@axe-os/ui";
import { useEffect, useState } from "react";
import { DELAYS, muteUntil, rulesOf, ruleSettings, ruleText, type ChatLevel, type RuleData } from "../../shared/notify-rules";
import type { NotificationPrefs } from "../../shared/profiles";
import { useAxe } from "../api";
import { changeRules, loadRules, onRulesChanged, type RulePatch } from "../notification-rules";
import { Row, Segmented, SwitchRow } from "./settings-parts";
import styles from "./settings-dialog.module.css";

export function NotificationRules({ active }: { active: boolean }) {
  const api = useAxe();
  const [data, setData] = useState<RuleData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!active) return;
    let live = true;
    const off = onRulesChanged(api, setData);
    void loadRules(api).then((r) => {
      if (!live) return;
      if (r.ok) setData(r.value);
      else setError(r.error);
    });
    return () => {
      live = false;
      off();
    };
  }, [api, active]);
  if (!active) return <p className={styles.hint}>Notification rules live on the server: switch to this profile to change them.</p>;
  if (!data) return error ? <Alert>{error}</Alert> : <p className={styles.hint}>Loading…</p>;

  const set = async (patch: RulePatch) => {
    setBusy(true);
    const r = await changeRules(api, patch);
    setError(r.ok ? null : r.error);
    setBusy(false);
  };
  const now = ruleSettings(data);
  const { other } = rulesOf(data.subscriptions);

  return (
    <>
      {error && <Alert>{error}</Alert>}
      <Panel aria-label="Chats">
        <PanelHead label="Chats" meta="Bot messages to you" />
        <Row label="Every chat" hint="A bot's reply, or only when it mentions you">
          <Segmented<ChatLevel>
            name="Every chat"
            value={now.chats}
            options={[
              ["all", "All"],
              ["mentions", "@ Mentions"],
              ["mute", "Off"],
            ]}
            onChange={(chats) => void set({ chats })}
            disabled={busy}
          />
        </Row>
        <SwitchRow
          label="Bot-to-bot chats"
          hint="Chats between bots that you only read"
          checked={now.botChats}
          onChange={(botChats) => void set({ botChats })}
        />
        {data.bots.map((bot) => (
          <Row key={bot} label={bot} hint={now.bots[bot] === "default" ? "As every chat" : undefined}>
            <Segmented<ChatLevel | "default">
              name={`Bot ${bot}`}
              value={now.bots[bot]}
              options={[
                ["default", "Default"],
                ["all", "All"],
                ["mentions", "@"],
                ["mute", "Mute"],
              ]}
              onChange={(l) => void set({ bots: { [bot]: l } })}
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
          checked={now.escalations}
          onChange={(escalations) => void set({ escalations })}
        />
        <SwitchRow label="Done tasks" hint="Every task, as it finishes" checked={now.doneTasks} onChange={(doneTasks) => void set({ doneTasks })} />
        <SwitchRow label="New tasks" hint="Every task, as it is created" checked={now.newTasks} onChange={(newTasks) => void set({ newTasks })} />
        <SwitchRow label="Service failures" hint="A service failed or is crash looping" checked={now.serviceFailures} onChange={(serviceFailures) => void set({ serviceFailures })} />
        <SwitchRow label="Routine failures" hint="A task a routine created was escalated" checked={now.routineFailures} onChange={(routineFailures) => void set({ routineFailures })} />
        {other.length > 0 && (
          <Row label="Other rules" hint="Change these with axe subscription" wide>
            <ul className={styles.ruleList}>
              {other.map((s) => (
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
          checked={now.axe}
          onChange={(axe) => void set({ axe })}
        />
        <SwitchRow
          label="Telegram fallback"
          hint="Sent to your private chat when still unread"
          checked={now.telegram}
          onChange={(telegram) => void set({ telegram })}
        />
        {now.telegram && (
          <>
            <Row label="Send through">
              <Select
                ariaLabel="Telegram bot"
                value={now.telegramBot ?? ""}
                options={data.bots.map((b) => ({ value: b, label: b }))}
                onChange={(telegramBot) => void set({ telegramBot })}
              />
            </Row>
            <Row label="When">
              <Select
                ariaLabel="Telegram delay"
                value={String(now.telegramDelay)}
                options={DELAYS.map(([v, label]) => ({ value: String(v), label }))}
                onChange={(v) => void set({ telegramDelay: Number(v) })}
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
