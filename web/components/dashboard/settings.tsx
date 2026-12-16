"use client";
import { useEffect, useRef, useState } from "react";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import { errorText, portalWrite } from "../../lib/portal-write";
import type { Identity } from "../../lib/channels";
import { localDateTime } from "../../lib/local-time";
import type { Setup } from "../../lib/setup";
import { Alert, AlertDialog, Button, EmptyState, Panel, PanelHead, Skeleton, useToast } from "../ui";
import { PageHeader } from "./page-header";
import { Runtimes, type RuntimesControls } from "./runtimes";
import { RuntimesMatrix, Rules } from "./fleet-settings";
import { useBotNodes, useFleet, useNodeRuntimes } from "./nodes";
import { enrolled } from "../../lib/nodes";
import { Checklist, ChecklistTitle } from "./start-panel";
import styles from "./bot-settings.module.css";
import stats from "./stats.module.css";

/**
 * Settings (design §3.4.8, task 2995): the get-started checklist, the
 * node's runtimes (task 3031, owner #8431: both moved here from their own
 * places) and the instance owner (API keys and sessions moved to Access,
 * task 3354). One owner per axe (D3c): the first
 * Telegram pairing sets it; Reset owner (confirmed in an AlertDialog, the
 * outcome a toast) lets the next pairing set a new one.
 * Each bot's channel is in its Settings tab. `section` (`?section=`) scrolls
 * to one section and focuses its title. Each section is a Panel like the
 * other pages (task 3593; hairline sections without cards before, task
 * 3495); Get started's runtime step opens the Runtimes section's Add
 * runtime dialog.
 */
export function Settings({
  base,
  revision,
  setup,
  section,
  onOpen,
  onNavigate,
}: {
  base: string;
  revision: number;
  setup: { value?: Setup | null; error?: string | null };
  section: string | null;
  onOpen: (view: string) => void;
  /** Opens another view with its state (Manage → a node's Runtimes tab). */
  onNavigate: (patch: Record<string, string | null>) => void;
}) {
  useEffect(() => {
    if (!section) return;
    const h = document.getElementById(`settings-${section}`);
    h?.scrollIntoView({ block: "start" });
    h?.focus({ preventScroll: true });
  }, [section]);
  const [tick, setTick] = useState(0);
  const live = useLive<Identity[]>(
    async (signal) =>
      (await getJson<{ identities: Identity[] }>(`${base}/api/owner/identities`, { signal })).identities,
    base,
    revision + tick,
  );
  const [confirm, setConfirm] = useState(false);
  const toast = useToast();
  const runtimes = useRef<RuntimesControls>(null);
  const owner = live.value?.find((i) => i.kind === "telegram");
  // Two nodes or more (task 3644): Runtimes is the cross-node matrix, and
  // Rules checks each rule on its node.
  const fleet = useFleet(base, true, revision);
  const nodes = enrolled(fleet.nodes ?? []);
  const views = useNodeRuntimes(base, nodes.map((n) => n.name));
  const placed = useBotNodes(base, true, revision);
  const matrix = nodes.length > 1;
  const reset = async () => {
    try {
      await portalWrite(base, "DELETE", "/api/owner/identities/telegram");
      toast.success("Owner reset. The next Telegram pairing sets the new owner.");
    } finally {
      setTick((n) => n + 1);
    }
  };
  return (
    <div className={stats.desk}>
      <PageHeader
        title="Settings"
        lede={
          <>
            Getting started, the runtimes each node runs on, the rules that pick them and this axe&apos;s owner. Each
            bot&apos;s Telegram connection is in the bot&apos;s Settings tab.
          </>
        }
      />
      {setup.value ? (
        <Checklist
          setup={setup.value}
          fleet={
            fleet.nodes
              ? { enrolled: nodes.length, active: nodes.filter((n) => n.connected && n.state === "active").length }
              : undefined
          }
          onOpen={onOpen}
          onAddRuntime={() => runtimes.current?.add() || onOpen("runtimes")}
        />
      ) : (
        <Panel aria-label="Get started">
          <PanelHead label={<ChecklistTitle />} />
          {setup.error ? (
            <Alert>Could not load the checklist: {setup.error}</Alert>
          ) : (
            <Skeleton label="Loading the checklist…" lines={3} />
          )}
        </Panel>
      )}
      {matrix ? (
        <RuntimesMatrix
          base={base}
          fleet={fleet}
          views={views}
          controls={runtimes}
          onManage={(node) => onNavigate({ view: "nodes", node, ntab: "runtimes" })}
        />
      ) : (
        <Runtimes base={base} controls={runtimes} />
      )}
      <Rules base={base} revision={revision} fleet={fleet} views={views} botNodes={placed} />
      <Panel aria-label="Owner">
        <PanelHead
          label={
            <span id="settings-owner" tabIndex={-1}>
              Owner
            </span>
          }
        />
        {live.error && !live.value ? (
          <Alert>Could not load the owner: {live.error}</Alert>
        ) : !live.value ? (
          <Skeleton label="Loading owner…" lines={2} />
        ) : !owner ? (
          <EmptyState>
            No owner yet. The first account to pair with a bot&apos;s Telegram link becomes the owner.
          </EmptyState>
        ) : (
          <>
            <dl className={styles.facts}>
              <div className={styles.fact}>
                <dt>Telegram</dt>
                <dd>{owner.display || "Telegram user"}</dd>
              </div>
              <div className={styles.fact}>
                <dt>User id</dt>
                <dd>{owner.external_user_id}</dd>
              </div>
              <div className={styles.fact}>
                <dt>Paired</dt>
                <dd>{localDateTime(Date.parse(owner.verified_at))}</dd>
              </div>
            </dl>
            <div className={styles.actions}>
              <Button variant="ghost" onClick={() => setConfirm(true)}>
                Reset owner…
              </Button>
            </div>
          </>
        )}
        <AlertDialog
          open={confirm}
          onOpenChange={setConfirm}
          title="Reset owner?"
          description="Bots stop taking this account's messages as the owner's until someone pairs again."
          cancelLabel="Keep"
          confirmLabel="Reset owner"
          errorText={errorText}
          onConfirm={reset}
        />
      </Panel>
    </div>
  );
}
