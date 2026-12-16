"use client";
import { useState } from "react";
import {
  checklistSteps,
  nextStep,
  stepAction,
  stepDetail,
  stepLabel,
  stepView,
  unlocksText,
  type Setup,
  type SetupStep,
} from "../../lib/setup";
import { Alert, Button, Panel, PanelHead, StatusIcon, Tag } from "../ui";
import styles from "./start-panel.module.css";

/** A step state as the shared state symbol (Quiet: done and to-do neutral,
 * attention in danger). */
const icon: Record<SetupStep["state"], string> = {
  done: "done",
  todo: "pending",
  blocked: "blocked",
  attention: "escalated",
};
const stateWord: Record<SetupStep["state"], string> = {
  done: "Done",
  todo: "To do",
  blocked: "Waiting",
  attention: "Needs attention",
};

/** One step's row: its symbol, its name and a few words; the next step
 * also says what it unlocks and carries the one primary action. */
function StepRow({
  s,
  next,
  fleet,
  onAct,
}: {
  s: SetupStep;
  next: boolean;
  fleet?: { enrolled: number; active: number };
  onAct: (s: SetupStep) => void;
}) {
  const detail = stepDetail(s, fleet);
  const unlocks = next ? unlocksText(s) : null;
  const open = s.state === "todo" || s.state === "attention";
  return (
    <li className={styles.step} data-step={s.id} data-state={s.state} data-next={next || undefined}>
      <span className={styles.mark} data-state={s.state}>
        <StatusIcon state={icon[s.state]} />
      </span>
      <span className={styles.text}>
        <span className={styles.name}>
          {stepLabel[s.id]}
          <span className={styles.srOnly}>: {stateWord[s.state]}</span>
          {next && <Tag className={styles.nextTag}>Next step</Tag>}
        </span>
        {detail && <span className={styles.detail}>{detail}</span>}
        {unlocks && <span className={styles.unlocks}>{unlocks}</span>}
      </span>
      {!open && s.id === "node" && s.state === "done" && (
        <span className={styles.act}>
          <Button variant="link" onClick={() => onAct(s)}>
            Open Nodes →
          </Button>
        </span>
      )}
      {open && (
        <span className={styles.act}>
          {next ? (
            <Button variant="primary" onClick={() => onAct(s)}>
              {s.state === "attention" && s.id === "runtime" ? "Fix runtime" : stepAction[s.id]}
            </Button>
          ) : (
            <Button variant="link" onClick={() => onAct(s)}>
              {s.state === "attention" ? "Fix" : "Set up"}
            </Button>
          )}
        </span>
      )}
    </li>
  );
}

/**
 * Get started (task 3495, store doc axe-settings-ux.md option A; before:
 * goals, task 2996): the setup steps once each, a thin progress bar, one
 * next step with what it unlocks and its action, and a one-line summary
 * once every step is done (Show details opens the list again). No wizard:
 * any open step can be done first. `onAddRuntime` opens the Add runtime
 * dialog (the runtime step's action); the other steps open their view.
 */
export function Checklist({
  setup,
  fleet,
  onOpen,
  onAddRuntime,
}: {
  setup: Setup;
  /** Enrolled and active nodes (task 3644): the node step says how many. */
  fleet?: { enrolled: number; active: number };
  onOpen: (view: string) => void;
  onAddRuntime: () => void;
}) {
  const [shown, setShown] = useState(false);
  const steps = checklistSteps(setup);
  const done = steps.filter((x) => x.state === "done").length;
  const all = done === steps.length;
  const next = nextStep(setup);
  const act = (s: SetupStep) =>
    s.id === "runtime" && s.state === "todo" ? onAddRuntime() : onOpen(stepView[s.id]);
  return (
    <Panel aria-label="Get started">
      <PanelHead label={<ChecklistTitle />}>
        <span className={styles.headEnd}>
          <span className={styles.count} data-testid="setup-count">
            {all ? `All ${steps.length} steps ready` : `${done} of ${steps.length} done`}
          </span>
          {all && (
            <Button variant="ghost" aria-expanded={shown} aria-controls="setup-steps" onClick={() => setShown((v) => !v)}>
              {shown ? "Hide details" : "Show details"}
            </Button>
          )}
        </span>
      </PanelHead>
      <div
        className={styles.bar}
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={steps.length}
        aria-valuenow={done}
        aria-valuetext={`${done} of ${steps.length} steps done`}
      >
        {/* SVG geometry, not an inline style (as BudgetBar). */}
        <svg aria-hidden="true" viewBox="0 0 100 1" preserveAspectRatio="none" className={styles.track}>
          <rect className={styles.fill} width={steps.length ? (done / steps.length) * 100 : 0} height="1" />
        </svg>
      </div>
      {(!all || shown) && (
        <>
          {!all && (
            <p className={styles.lede}>
              The store and docs work now. Each step adds more; do them in any order.
            </p>
          )}
          <ol className={styles.steps} id="setup-steps">
            {steps.map((s) => (
              <StepRow key={s.id} s={s} next={next?.id === s.id} fleet={fleet} onAct={act} />
            ))}
          </ol>
        </>
      )}
    </Panel>
  );
}

/** Get started's title, the `?section=start` focus target (Settings shows
 * it alone while the checklist loads). */
export function ChecklistTitle() {
  return (
    <span id="settings-start" tabIndex={-1}>
      Get started
    </span>
  );
}

/**
 * First onboarding only (task 3031): one quiet line pointing to Settings,
 * where the checklist is. Gone once Settings was opened or the hint closed
 * (`settingsHintShown`).
 */
export function SettingsHint({ onOpen, onDismiss }: { onOpen: () => void; onDismiss: () => void }) {
  return (
    <p className={styles.hint} role="note" aria-label="Getting started">
      <span>New here? The get-started checklist is in</span>
      <Button variant="link" onClick={onOpen}>
        Settings
      </Button>
      <Button variant="ghost" size="sm" icon aria-label="Hide this hint" title="Hide this hint" onClick={onDismiss}>
        <svg aria-hidden="true" viewBox="0 0 16 16" className={styles.close}>
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </Button>
    </p>
  );
}

/** A point-of-use prompt (design §3.6 item 2): what is missing here and the one action. */
export function SetupPrompt({
  children,
  action,
  onAction,
}: {
  children: React.ReactNode;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <Alert>
      <span className={styles.prompt} data-testid="setup-prompt">
        <span>{children}</span>
        {action && onAction && (
          <Button variant="link" onClick={onAction}>
            {action}
          </Button>
        )}
      </span>
    </Alert>
  );
}
