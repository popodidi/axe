"use client";
import { useEffect, useState } from "react";
import { useLive } from "../../lib/live-load";
import { getJson } from "../../lib/store";
import { errorText, portalWrite } from "../../lib/portal-write";
import type { Identity } from "../../lib/channels";
import { localDateTime } from "../../lib/local-time";
import type { Setup } from "../../lib/setup";
import { Alert, Button, EmptyState, Panel, Skeleton } from "../ui";
import { Runtimes } from "./runtimes";
import { Checklist } from "./start-panel";
import stats from "./stats.module.css";
import styles from "./bot-settings.module.css";

/**
 * Settings (design §3.4.8, task 2995): the get-started checklist, the
 * node's runtimes (task 3031, owner #8431: both moved here from their own
 * places) and the instance owner. One owner per axe (D3c): the first
 * Telegram pairing sets it; Reset owner lets the next pairing set a new one.
 * Each bot's channel is in its Settings tab. `section` (`?section=`) scrolls
 * to one section and focuses its heading.
 */
export function Settings({
  base,
  revision,
  setup,
  section,
  onOpen,
}: {
  base: string;
  revision: number;
  setup: { value?: Setup | null; error?: string | null };
  section: string | null;
  onOpen: (view: string) => void;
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
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const owner = live.value?.find((i) => i.kind === "telegram");
  const reset = async () => {
    setConfirm(false);
    setBusy(true);
    setNote(null);
    try {
      await portalWrite(base, "DELETE", "/api/owner/identities/telegram");
      setNote({ text: "Owner reset. The next Telegram pairing sets the new owner." });
    } catch (e) {
      setNote({ text: errorText(e), error: true });
    } finally {
      setBusy(false);
      setTick((n) => n + 1);
    }
  };
  return (
    <div className={stats.desk}>
      <Panel aria-label="Settings scope" className={stats.header}>
        <div className={stats.titleRow}>
          <div>
            <h1 id="list-heading" tabIndex={-1} className={stats.title}>
              Settings
            </h1>
            <p className={stats.lede}>
              Getting started, the runtimes the node runs on, and this axe&apos;s owner. Each bot&apos;s Telegram
              connection is in the bot&apos;s Settings tab.
            </p>
          </div>
        </div>
      </Panel>
      <Panel aria-label="Get started" className={styles.card}>
        <div>
          <h2 id="settings-start" tabIndex={-1}>
            Get started
          </h2>
          <p className={stats.lede}>What do you want axe for? Each goal needs only its own steps.</p>
        </div>
        {setup.value ? (
          <Checklist setup={setup.value} onOpen={onOpen} />
        ) : setup.error ? (
          <Alert>Could not load the checklist: {setup.error}</Alert>
        ) : (
          <Skeleton label="Loading the checklist…" lines={3} />
        )}
      </Panel>
      <Runtimes base={base} />
      <Panel aria-label="Owner" className={styles.card}>
        <h2 id="settings-owner" tabIndex={-1}>
          Owner
        </h2>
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
            {confirm ? (
              <div className={styles.actions} role="group" aria-label="Reset owner?">
                <span className={styles.note}>
                  Bots stop taking this account&apos;s messages as the owner&apos;s until someone pairs again.
                </span>
                <Button onClick={() => setConfirm(false)}>Keep</Button>
                <Button variant="primary" disabled={busy} onClick={reset}>
                  Reset owner
                </Button>
              </div>
            ) : (
              <div className={styles.actions}>
                <Button disabled={busy} onClick={() => setConfirm(true)}>
                  Reset owner…
                </Button>
              </div>
            )}
          </>
        )}
        {note &&
          (note.error ? <Alert>{note.text}</Alert> : <p role="status" className={styles.note}>{note.text}</p>)}
      </Panel>
    </div>
  );
}
