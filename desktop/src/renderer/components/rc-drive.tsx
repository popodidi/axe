/**
 * Agent-driving indicator with the last change, consent modal, touched flash
 * and Settings > Remote Control panel (axe-desktop-shell.md §5).
 *
 * All policy and lease state live in Main's RcHost; this renders the pushed
 * `RcDriveView` and forwards the owner's consent, takeover, resume, undo and
 * human-input signals back to Main.
 */
import { Button, Dialog, Panel, PanelHead } from "@axe-os/ui";
import { useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { RcSettings } from "../../shared/profiles";
import { EMPTY_RC_DRIVE, type RcConsentDecision, type RcDriveView } from "../../shared/rc";
import { useAxe } from "../api";
import { Row, SwitchRow } from "./settings-parts";
import styles from "./rc-drive.module.css";

/** Subscribes to Main's drive state, forwards owner pointer/keyboard input
 * while a bot is driving (pausing it for 2 s), and binds global ⌘. takeover. */
export function useRcDrive(): { drive: RcDriveView; flashTarget: "companion" | "window" | null; flashedPaneIds: ReadonlySet<string> } {
  const api = useAxe();
  const [drive, setDrive] = useState<RcDriveView>(EMPTY_RC_DRIVE);
  const [flashTarget, setFlashTarget] = useState<"companion" | "window" | null>(null);
  const [flashedPaneIds, setFlashedPaneIds] = useState<ReadonlySet<string>>(() => new Set());
  const lastChangeId = useRef<number | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastInputAt = useRef(0);

  useEffect(() => {
    let alive = true;
    const applyDrive = (v: RcDriveView) => {
      if (!alive) return;
      setDrive(v);
      const ch = v.lastChange;
      if (ch && !ch.isOwner && ch.id !== lastChangeId.current) {
        lastChangeId.current = ch.id;
        const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!reduced) {
          if (flashTimer.current) clearTimeout(flashTimer.current);
          setFlashTarget(ch.target);
          setFlashedPaneIds(new Set(ch.paneIds ?? []));
          flashTimer.current = setTimeout(() => {
            flashTimer.current = null;
            if (alive) {
              setFlashTarget(null);
              setFlashedPaneIds(new Set());
            }
          }, 900);
        }
      }
    };
    void api.getRcDrive().then((v) => {
      if (v) applyDrive(v);
    });
    // Rendered before Main's next call: an answered consent dialog is gone when the screenshot it allowed is measured.
    const off = api.onRcDrive((v) => flushSync(() => applyDrive(v)));
    return () => {
      alive = false;
      if (flashTimer.current) clearTimeout(flashTimer.current);
      off();
    };
  }, [api]);

  // Global ⌘. takeover: works from any form, even while ⌘K or a dialog is open.
  const active = drive.driver !== null || drive.watcher !== null;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ".") {
        e.preventDefault();
        e.stopPropagation();
        void api.rcTakeOver();
      }
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [api, active]);

  // Owner input pauses an active bot driver until 2 s after last input.
  // Exclude the drive pill ([data-rc-chrome]) and consent dialog ([data-rc-consent]
  // or while a consent prompt is open) so answering a settings/destructive prompt
  // does not immediately pause the driver and fail the approved write with rc_user_active.
  const hasDriver = drive.driver !== null;
  const hasPrompt = drive.prompt !== null;
  useEffect(() => {
    if (!hasDriver || hasPrompt) return;
    const report = (e: Event) => {
      // Clicking Resume / Take over in the drive pill or buttons in the consent
      // modal should act directly, not re-pause.
      const target = e.target as HTMLElement | null;
      if (target?.closest?.("[data-rc-chrome], [data-rc-consent]")) return;
      if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey) && e.key === ".") return;
      const now = Date.now();
      if (now - lastInputAt.current < 200) return;
      lastInputAt.current = now;
      api.rcHumanInput();
    };
    addEventListener("pointerdown", report, true);
    addEventListener("keydown", report, true);
    return () => {
      removeEventListener("pointerdown", report, true);
      removeEventListener("keydown", report, true);
    };
  }, [api, hasDriver, hasPrompt]);

  return { drive, flashTarget, flashedPaneIds };
}

export type RcRingState = "idle" | "resting" | "watching" | "driving" | "paused";

/** `resting`: a bot may look, but has not for a moment. */
export function rcRingState(drive: RcDriveView): RcRingState {
  if (drive.driver) return drive.driver.state === "paused" ? "paused" : "driving";
  if (drive.watcher) return drive.looking ? "watching" : "resting";
  return "idle";
}

/** The one ring around the whole window while a bot looks at it, drives it or
 * is paused. It lies in the thin frame outside every panel, so it covers no
 * content and no web page covers it; in the body, as the dialogs are, so their
 * scrim does not dim it. `flash`: a change to the window as a
 * whole; a change to one panel flashes that panel. */
export function RcRing({ drive, flash }: { drive: RcDriveView; flash: boolean }) {
  return createPortal(
    <div className={styles.ring} data-testid="rc-drive-frame" data-state={rcRingState(drive)} data-flash={flash || undefined} aria-hidden="true" />,
    document.body,
  );
}

/** The last change in the app's words, how far a run of steps is, and one Undo. */
function Change({ drive }: { drive: RcDriveView }) {
  const api = useAxe();
  const ch = drive.lastChange;
  if (!ch) return null;
  const { id, canUndo, step } = ch;
  return (
    <>
      <span className={styles.change} data-testid="rc-attribution">
        {ch.summary}
      </span>
      {step && (
        <span className={styles.step}>
          {step.n} of {step.of}
        </span>
      )}
      {canUndo && (
        <button type="button" className={styles.pillBtn} data-testid="rc-undo-one" onClick={() => void api.rcUndo(id)}>
          Undo
        </button>
      )}
    </>
  );
}

const who = (ch: NonNullable<RcDriveView["lastChange"]>) => (ch.isOwner ? "You (CLI)" : ch.actor);

/**
 * The one status line of remote control, in the chrome strip, where it covers
 * nothing: who watches or drives, the last change with its Undo, or Taken over
 * (10 s). A change nobody drives for, the owner's own `axe rc` and one allowed
 * once, has the line to itself until RcHost ends it.
 */
export function RcDrivePill({ drive }: { drive: RcDriveView }) {
  const api = useAxe();
  const last = drive.lastChange;
  if (drive.driver) {
    const bot = drive.driver.bot;
    const paused = drive.driver.state === "paused";
    const did = last ? ` · ${last.isOwner || last.actor !== bot ? `${who(last)} ` : ""}${last.summary}` : "";
    const detail = paused
      ? `${bot} is paused while you work and goes on 2 s after your last input${did}. Click Take over or press ⌘. to stop.`
      : `${bot} is controlling this window${did}. Click Take over or press ⌘. to stop.`;
    return (
      <div
        className={styles.pill}
        data-testid="rc-drive-pill"
        data-tone={paused ? "paused" : "driving"}
        data-wide={last ? "" : undefined}
        data-rc-chrome=""
        role="status"
        title={detail}
        aria-label={detail}
      >
        <span className={styles.dot} data-paused={paused ? "" : undefined} aria-hidden="true" />
        <span className={styles.pillText}>{paused ? `${bot} · Paused` : last ? (last.isOwner ? who(last) : bot) : `${bot} · Driving`}</span>
        <Change drive={drive} />
        {paused ? (
          <button type="button" className={styles.pillBtn} data-optional="" data-testid="rc-resume" onClick={() => void api.rcResume()}>
            Resume
          </button>
        ) : (
          <kbd className={styles.kbd} aria-hidden="true">
            ⌘.
          </kbd>
        )}
        <button type="button" className={styles.pillBtn} data-primary="" data-testid="rc-take-over" onClick={() => void api.rcTakeOver()}>
          Take over
        </button>
      </div>
    );
  }
  // Newer than what a bot that only watches is doing.
  if (last && (last.isOwner || last.oneShot)) {
    return (
      <div className={styles.pill} data-tone="told" data-rc-chrome="" role="status" title={`${who(last)} ${last.summary}`}>
        <span className={styles.pillText}>{who(last)}</span>
        <Change drive={drive} />
      </div>
    );
  }
  if (drive.watcher) {
    const bot = drive.watcher.bot;
    const detail = `${bot} can see this window (read only). Click Stop or press ⌘. to revoke.`;
    return (
      <div
        className={styles.pill}
        data-testid="rc-drive-pill"
        data-tone="watching"
        data-rc-chrome=""
        role="status"
        title={detail}
        aria-label={detail}
      >
        <span className={styles.dot} data-hollow="" aria-hidden="true" />
        <span className={styles.pillText}>{bot} · Watching</span>
        <button type="button" className={styles.pillBtn} data-testid="rc-stop" onClick={() => void api.rcTakeOver()}>
          Stop
        </button>
      </div>
    );
  }
  if (drive.takenOver) {
    const { bot, changes, canUndoAll } = drive.takenOver;
    return (
      <div className={styles.pill} data-testid="rc-drive-pill" data-tone="taken_over" data-rc-chrome="" role="status">
        <span className={styles.pillText}>
          You took over from {bot}
          {changes > 0 ? ` · ${changes} change${changes === 1 ? "" : "s"}` : ""}
        </span>
        {canUndoAll && (
          <button type="button" className={styles.pillBtn} data-primary="" data-testid="rc-undo-all" onClick={() => void api.rcUndo()}>
            Undo all
          </button>
        )}
      </div>
    );
  }
  return null;
}

/** Layer-4 App Modal for bot consent with three explicit scopes:
 * Allow once (this action only), Allow this run (all supported RC controls
 * until this run ends), and Always allow <bot> (across runs until revoked).
 * Stacks above global search (⌘K). */
export function RcConsentDialog({ drive }: { drive: RcDriveView }) {
  const api = useAxe();
  const [busy, setBusy] = useState(false);
  const onceRef = useRef<HTMLButtonElement>(null);
  const prompt = drive.prompt;
  if (!prompt) return null;

  const decide = async (decision: RcConsentDecision) => {
    setBusy(true);
    try {
      await api.rcRespondConsent(prompt.id, decision);
    } finally {
      setBusy(false);
    }
  };

  const isDestructive = prompt.kind === "destructive";
  const isScreenshot = prompt.kind === "screenshot";
  const title = isDestructive
    ? `${prompt.bot} wants to run a destructive action`
    : isScreenshot
      ? `${prompt.bot} wants to capture a screenshot`
      : `${prompt.bot} wants to control this window`;

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) void decide("deny");
      }}
      title={title}
      busy={busy}
      initialFocus={onceRef}
    >
      <div className={styles.consentBody} data-testid="rc-consent-dialog" data-rc-consent="">
        {(prompt.detail || prompt.reason) && (
          <div className={styles.consentSummary}>
            {prompt.detail && (
              <div className={styles.consentDetail} data-testid="rc-consent-detail">
                <code>{prompt.detail}</code>
              </div>
            )}
            {prompt.reason && (
              <div className={styles.consentReasonText} data-testid="rc-consent-reason">
                {prompt.reason}
              </div>
            )}
          </div>
        )}
        <div className={styles.consentChoices} role="group" aria-label="Permission scope">
          <button
            ref={onceRef}
            type="button"
            className={styles.consentChoice}
            data-primary=""
            disabled={busy}
            onClick={() => void decide("allow_once")}
            data-testid="rc-consent-once"
          >
            <span className={styles.consentChoiceTitle}>Allow once</span>
            <span className={styles.consentChoiceDesc}>
              This action only. Next request asks again.
            </span>
          </button>
          {!isDestructive && (
            <>
              <button
                type="button"
                className={styles.consentChoice}
                disabled={busy}
                onClick={() => void decide("allow_run")}
                data-testid="rc-consent-run"
              >
                <span className={styles.consentChoiceTitle}>
                  {isScreenshot ? "Allow screenshots this run" : "Allow this run"}
                </span>
                <span className={styles.consentChoiceDesc}>
                  {isScreenshot
                    ? "Allow scoped window, canvas, companion, and pane screenshots until this run ends."
                    : "All window and settings controls until this run ends."}
                </span>
              </button>
              <button
                type="button"
                className={styles.consentChoice}
                disabled={busy}
                onClick={() => void decide("always_allow")}
                data-testid="rc-consent-always"
              >
                <span className={styles.consentChoiceTitle}>
                  {isScreenshot ? `Always allow screenshots for ${prompt.bot}` : `Always allow ${prompt.bot}`}
                </span>
                <span className={styles.consentChoiceDesc}>
                  {isScreenshot
                    ? "Allow scoped screenshots across runs, until revoked. Sealed forms stay masked."
                    : "All window and settings controls across runs, until revoked. Each run starts with a short summary of this window."}
                </span>
              </button>
            </>
          )}
        </div>
        <div className={styles.consentFooter}>
          <span className={styles.consentNote}>
            {isDestructive
              ? "Destructive actions always ask once."
              : isScreenshot
                ? "Separate from layout control. Sealed forms are masked automatically."
                : "Take over at any time with ⌘."}
          </span>
          <Button variant="ghost" disabled={busy} onClick={() => void decide("deny")} data-testid="rc-consent-deny">
            Don&apos;t allow
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Settings > Remote Control panel: master On/Off switch, revocable
 * Always-allowed bots list (same permission as Always allow), and muted bots. */
export function RcSettingsPanel({ rc }: { rc: RcSettings }) {
  const api = useAxe();
  const revoke = (bot: string) =>
    void api.setAppSettings({ rc: { allowedBots: rc.allowedBots.filter((b) => b !== bot) } });
  const revokeScreenshot = (bot: string) =>
    void api.setAppSettings({ rc: { screenshotAllowedBots: (rc.screenshotAllowedBots ?? []).filter((b) => b !== bot) } });
  const unmute = (bot: string) =>
    void api.setAppSettings({ rc: { mutedBots: rc.mutedBots.filter((b) => b !== bot) } });
  const shotBots = rc.screenshotAllowedBots ?? [];

  return (
    <>
      <Panel aria-label="Remote control">
        <PanelHead label="Remote control" />
        <SwitchRow
          label="Allow remote control"
          hint="Master on/off switch for CLI and bot remote control. Does not grant bots permission automatically. Turning off ends active control and pending requests."
          checked={rc.enabled}
          onChange={(enabled) => void api.setAppSettings({ rc: { enabled } })}
        />
      </Panel>
      <Panel aria-label="Always-allowed bots">
        <PanelHead label="Always-allowed bots" meta={`${rc.allowedBots.length}`} />
        <Row
          label="Allowed on this Mac"
          hint="All window and settings controls, until revoked. Each run starts with a short summary of this window."
          wide
        >
          {rc.allowedBots.length === 0 ? (
            <span className={styles.emptyHint} data-testid="rc-allowed-empty">
              No bots are always allowed. Bots ask to allow once, for this run, or always.
            </span>
          ) : (
            <div className={styles.botList} data-testid="rc-allowed-list">
              {rc.allowedBots.map((bot) => (
                <div key={bot} className={styles.botRow} data-testid={`rc-allowed-${bot}`}>
                  <span className={styles.botName}>{bot}</span>
                  <Button variant="ghost" onClick={() => revoke(bot)} data-testid={`rc-revoke-${bot}`}>
                    Revoke
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Row>
      </Panel>
      {shotBots.length > 0 && (
        <Panel aria-label="Screenshot-allowed bots">
          <PanelHead label="Screenshot-allowed bots" meta={`${shotBots.length}`} />
          <Row label="Scoped screenshots" hint="Separate from layout control. Sealed forms are always masked." wide>
            <div className={styles.botList} data-testid="rc-screenshot-allowed-list">
              {shotBots.map((bot) => (
                <div key={bot} className={styles.botRow} data-testid={`rc-screenshot-allowed-${bot}`}>
                  <span className={styles.botName}>{bot}</span>
                  <Button variant="ghost" onClick={() => revokeScreenshot(bot)} data-testid={`rc-screenshot-revoke-${bot}`}>
                    Revoke
                  </Button>
                </div>
              ))}
            </div>
          </Row>
        </Panel>
      )}
      {rc.mutedBots.length > 0 && (
        <Panel aria-label="Muted bots">
          <PanelHead label="Muted bots" meta={`${rc.mutedBots.length}`} />
          <Row label="Prompts muted" hint="Muted after 3 consecutive refusals." wide>
            <div className={styles.botList} data-testid="rc-muted-list">
              {rc.mutedBots.map((bot) => (
                <div key={bot} className={styles.botRow} data-testid={`rc-muted-${bot}`}>
                  <span className={styles.botName}>{bot}</span>
                  <Button variant="ghost" onClick={() => unmute(bot)} data-testid={`rc-unmute-${bot}`}>
                    Re-enable
                  </Button>
                </div>
              ))}
            </div>
          </Row>
        </Panel>
      )}
    </>
  );
}
