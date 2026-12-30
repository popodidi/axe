/**
 * What can be done to a bot from anywhere in the window, once: the ··· menu
 * and the right-click menu of the side panel, the menu under the bot's name
 * and Settings → Bots offer the same actions and ask the same before one that
 * stops work or cannot be undone. Resume and bringing back do not ask.
 */
import { archiveEffect, ownedWork, ownsWork, pauseAsk, refusedForWork, resetAsk, stopAsk, type OwnedWork } from "@axe-os/client-core/bots";
import { actionIcons, type Icon } from "@axe-os/tokens";
import { Alert, AlertDialog, Select, useToast, type ActionItem } from "@axe-os/ui";
import { useState, type ReactNode } from "react";
import type { BotSummary } from "../../shared/api-types";
import type { BotsPage } from "../../shared/settings-sections";
import { useLiveRuns, useView } from "../bots-data";
import { moveDrafts } from "../bot-drafts";
import { aboutBot, Refusal, useBotWrites, type BotWrites } from "../bot-writes";
import { useHubBots } from "../hub-client";
import type { ItemActions } from "../link-menu";
import { RenameBot } from "./rename-bot";
import { pic } from "./settings-page";
import styles from "./bots-settings.module.css";

export const botIcons = {
  settings: [["circle", { cx: 8, cy: 8, r: 2 }], ["path", { d: "M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" }]],
  pause: [["path", { d: "M5.75 3.5v9M10.25 3.5v9" }]],
  resume: [["path", { d: "M5.25 3.25v9.5L12.5 8z" }]],
  stop: [["rect", { x: 4.25, y: 4.25, width: 7.5, height: 7.5, rx: 1 }]],
  reset: [["path", { d: "M13 8a5 5 0 1 1-1.5-3.55M13 2.5V5h-2.5" }]],
  rename: actionIcons.rename,
  archive: actionIcons.archive,
} as const satisfies Record<string, Icon>;

type AskKind = "pause" | "stop" | "reset" | "archive" | "rename";
type Asked = { profile: string; k: AskKind; bot: string; open: boolean };

/** One action as a menu shows it. */
export type BotItem = { id: "settings" | "pause" | "resume" | "stop" | "reset" | "rename" | "archive"; label: string; icon: Icon; note?: string; danger?: true; disabled?: boolean; group: number; act: () => void };

export type BotActions = {
  writes: BotWrites;
  /** What a menu of `bot` offers, in order; without Settings on its own page, with Reset session only there. */
  items: (bot: BotSummary, where: "menu" | "page") => BotItem[];
  /** The same for the system's right-click menu, which shows only what can be done now. */
  native: (bot: BotSummary) => ItemActions;
  ask: (k: AskKind, bot: string) => void;
  resume: (bot: string) => Promise<boolean>;
  dialogs: ReactNode;
};

export function useBotActions({ profile, active = true, says = false, onSettings, onRenamed, onArchived }: { profile: string; /** The profile is in use. */ active?: boolean; /** The page says what the key may not do. */ says?: boolean; onSettings?: (page: BotsPage) => void; onRenamed?: (from: string, to: string) => void; onArchived?: (bot: string) => void }): BotActions {
  const writes = useBotWrites(profile, says);
  const [asked, setAsked] = useState<Asked | null>(null);
  // Another profile is in use now: nothing asked for on this one goes to it.
  if (asked && (asked.profile !== profile || !active)) setAsked(null);
  const ask: BotActions["ask"] = (k, bot) => setAsked({ profile, k, bot, open: true });
  const resume = (bot: string) => writes.run(`resume ${bot}`, { type: "resumeBot", bot }, () => `${bot} is back at work`);
  const has = (right: Parameters<BotWrites["can"]>[0]) => !writes.gone.has(right);

  const items: BotActions["items"] = (b, where) => {
    const out: (BotItem | false)[] = [
      where === "menu" && !!onSettings && { id: "settings", label: "Settings", icon: botIcons.settings, group: 0, act: () => onSettings({ k: "detail", name: b.name }) },
      where === "menu" &&
        (b.state === "paused"
          ? has("resumeBot") && { id: "resume", label: "Resume", icon: botIcons.resume, group: 1, disabled: !writes.can("resumeBot") || writes.busy(`resume ${b.name}`), act: () => void resume(b.name) }
          : has("pauseBot") && { id: "pause", label: "Pause…", icon: botIcons.pause, group: 1, disabled: !writes.can("pauseBot"), act: () => ask("pause", b.name) }),
      where === "menu" && has("stopBot") && { id: "stop", label: "Stop run…", icon: botIcons.stop, group: 1, note: b.live_run !== null ? "live" : undefined, disabled: !writes.can("stopBot") || b.live_run === null, act: () => ask("stop", b.name) },
      has("renameBot") && { id: "rename", label: "Rename…", icon: botIcons.rename, group: 2, disabled: !writes.can("renameBot"), act: () => ask("rename", b.name) },
      where === "page" && has("resetBot") && { id: "reset", label: "Reset session…", icon: botIcons.reset, group: 2, disabled: !writes.can("resetBot"), act: () => ask("reset", b.name) },
      has("archiveBot") && { id: "archive", label: "Archive…", icon: botIcons.archive, group: where === "page" ? 3 : 2, danger: true, disabled: !writes.can("archiveBot"), act: () => ask("archive", b.name) },
    ];
    // An archived one can only be brought back, on its page.
    return out.filter((i): i is BotItem => i !== false && (!b.archived || i.id === "settings"));
  };
  const native: BotActions["native"] = (b) => {
    const by = new Map(items(b, "menu").filter((i) => !i.disabled).map((i) => [i.id, i.act]));
    const add = (name: keyof ItemActions, id: BotItem["id"]) => (by.has(id) ? { [name]: by.get(id)! } : {});
    return { ...add("botSettings", "settings"), ...add("pauseBot", "pause"), ...add("resumeBot", "resume"), ...add("stopBot", "stop"), ...add("renameBot", "rename"), ...add("archiveBot", "archive") };
  };
  const close = () => setAsked((a) => a && { ...a, open: false });
  const renamed = (from: string, to: string) => {
    moveDrafts(profile, from, to);
    onRenamed?.(from, to);
  };
  const dialogs = asked && <BotDialog key={`${asked.k} ${asked.bot}`} {...asked} writes={writes} onClose={close} onRenamed={renamed} onArchived={onArchived} />;
  return { writes, items, native, ask, resume, dialogs };
}

/** Items for an `ActionMenu`. */
export function menuItems(items: readonly BotItem[]): ActionItem[] {
  return items.flatMap((i, n): ActionItem[] => [
    ...(n > 0 && items[n - 1]!.group !== i.group ? (["separator"] as const) : []),
    { label: i.note ? <span className={styles.noted}>{pic(i.icon, i.label)}<span className={styles.note}>{i.note}</span></span> : pic(i.icon, i.label), onSelect: i.act, disabled: i.disabled, danger: i.danger },
  ]);
}

// ---- what is asked first -------------------------------------------------------

type DialogProps = Asked & { writes: BotWrites; onClose: () => void; onRenamed?: (from: string, to: string) => void; onArchived?: (bot: string) => void };

function BotDialog(p: DialogProps) {
  if (p.k === "rename") return p.open ? <RenameBot bot={p.bot} send={p.writes.send} onRenamed={(to) => p.onRenamed?.(p.bot, to)} onClose={p.onClose} /> : null;
  if (p.k === "archive") return <ArchiveDialog {...p} />;
  return <StopDialog {...p} k={p.k} />;
}

const change = (close: () => void) => (o: boolean) => !o && close();

function StopDialog({ k, bot, open, writes, onClose }: DialogProps & { k: "pause" | "stop" | "reset" }) {
  const toast = useToast();
  const b = useHubBots().data?.find((x) => x.name === bot);
  const { runs, ready } = useLiveRuns(open ? bot : null);
  const right = ({ pause: "pauseBot", stop: "stopBot", reset: "resetBot" } as const)[k];
  if (!b) return null;
  const says = k === "pause" ? pauseAsk(b, runs) : k === "stop" ? stopAsk(b, runs) : resetAsk(bot);
  // The server refuses to reset a bot at work.
  const working = k === "reset" && b.live_run !== null;
  return (
    <AlertDialog
      data-command="bot.manage"
      open={open}
      onOpenChange={change(onClose)}
      title={says.title}
      description={writes.offline ? "The server is offline. Nothing is sent, now or later." : working ? `${bot} is working right now. Stop its run first, or wait until it is done.` : says.description}
      confirmLabel={says.confirm}
      // What it stops is known before it can be pressed.
      confirmDisabled={!writes.can(right) || working || (k !== "reset" && !ready) || (k === "stop" && b.live_run === null)}
      onConfirm={async () => {
        await writes.send({ type: right, bot });
        toast.success(k === "pause" ? `${bot} is paused` : k === "stop" ? `Stopped what ${bot} was doing` : `${bot} starts fresh`, undefined, aboutBot(bot));
      }}
    />
  );
}

/** Open work of `bot`, as far as the views tell; the server has the last word. */
function useOwnedWork(bot: string): { work: OwnedWork; ready: boolean } {
  const owner = `bot:${bot}`;
  const tasks = useView({ kind: "tasks.list", owner, state: "active" });
  const goals = useView({ kind: "goals.list", bot });
  const routines = useView({ kind: "routines.list", owner });
  const services = useView({ kind: "services.list", owner });
  const tunnels = useView({ kind: "tunnels.list" });
  const theirs = tunnels?.tunnels.filter((t) => t.owner === owner && t.state === "open").length ?? 0;
  const mine = (services?.services ?? []).filter((s) => s.bot === bot || s.owner === owner);
  return {
    work: {
      tasks: (tasks?.tasks ?? []).filter((t) => t.state !== "done").map((t) => t.id),
      goals: (goals?.goals ?? []).filter((g) => g.owner === owner && g.state !== "done" && g.state !== "dropped").map((g) => g.name),
      routines: (routines?.routines ?? []).filter((r) => !r.archived).map((r) => r.name || r.title),
      services: mine.map((s) => s.name),
      // A service's tunnel goes with the service.
      tunnels: Math.max(0, theirs - mine.filter((s) => s.tunnel).length),
    },
    ready: [tasks, goals, routines, services, tunnels].every((s) => s?.status === "ready" || s?.status === "error"),
  };
}

function ArchiveDialog({ bot, open, writes, onClose, onArchived }: DialogProps) {
  const toast = useToast();
  const bots = useHubBots().data ?? [];
  const b = bots.find((x) => x.name === bot);
  const { runs, ready } = useLiveRuns(open ? bot : null);
  const detail = useView(open ? { kind: "bot.detail", bot } : null);
  const { work, ready: known } = useOwnedWork(bot);
  const [to, setTo] = useState("");
  /** The server found open work the views did not show. */
  const [more, setMore] = useState<string | null>(null);
  if (!b) return null;
  const others = bots.filter((x) => !x.archived && x.name !== bot);
  const owns = ownsWork(work) || more !== null;
  const target = owns && others.some((x) => x.name === to) ? to : undefined;
  const channel = detail?.detail?.channels.find((c) => c.kind === "telegram" && c.state !== "disabled");
  // What it turns off is known before it can be pressed.
  const settled = ready && known && detail?.status === "ready";
  return (
    <AlertDialog
      data-command="bot.manage"
      open={open}
      onOpenChange={change(onClose)}
      title={`Archive ${bot}?`}
      description={writes.offline ? "The server is offline. Nothing is sent, now or later." : archiveEffect(b, runs, channel ? (channel.username ? `@${channel.username}` : "its bot") : null)}
      confirmLabel={target ? `Give to ${target} and archive` : `Archive ${bot}`}
      confirmDisabled={!writes.can("archiveBot") || !settled || (owns && !target)}
      onConfirm={async () => {
        try {
          await writes.send({ type: "archiveBot", bot, ...(target ? { transferTo: target } : {}) });
        } catch (e) {
          if (!(e instanceof Refusal) || !refusedForWork(e.said) || target) throw e;
          setMore(/\bowns (.*?)(?:;|$)/i.exec(e.said)?.[1] ?? "open work");
          throw new Error("It owns open work. Choose who gets it.");
        }
        toast.success(`${bot} is archived`, target ? `Its open work is now ${target}'s.` : undefined, aboutBot(bot));
        onArchived?.(bot);
      }}
    >
      {detail?.status === "error" && <Alert>{`${bot} could not be read, so what this would turn off is not known. Try again in a moment.`}</Alert>}
      {owns && (
        <div className={styles.handover}>
          <p className={styles.effect}>
            It owns {ownsWork(work) ? ownedWork(work) : more}. {others.length > 0 ? "Another bot has to take that over." : "Another bot has to take that over, and there is none yet. Make one first."}
            {(work.services.length > 0 || more !== null) && " Services restart when they change hands."} What you give away stays there, also if {bot} comes back.
          </p>
          {others.length > 0 && <Select data-command="bot.manage" ariaLabel="Give its open work to" value={target ?? ""} options={[...(target ? [] : [{ value: "", label: "Give it to…" }]), ...others.map((x) => ({ value: x.name, label: x.name }))]} onChange={setTo} />}
        </div>
      )}
    </AlertDialog>
  );
}
