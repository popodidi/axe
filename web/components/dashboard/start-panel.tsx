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

/** Where a step's own quiet link goes, as it reads (`Nodes →`). */
const stepPlace: Record<SetupStep["id"], string> = {
  node: "Nodes",
  runtime: "Runtimes",
  bot: "Bots",
  channel: "Bots",
  owners: "Tasks",
};

/**
 * One step on one line (task 3724): its symbol, its name, a few muted
 * words, then its action at the end. The next step says what it unlocks
 * in the same line and carries the one primary action; another open step
 * a quiet Set up or Fix; a done step a quiet link to its place, shown on
 * hover or focus (always on touch).
 */
function StepRow({
  s,
  next,
  fleet,
  onAct,
  onOpen,
}: {
  s: SetupStep;
  next: boolean;
  fleet?: { enrolled: number; active: number };
  onAct: (s: SetupStep) => void;
  onOpen: (s: SetupStep) => void;
}) {
  const detail = stepDetail(s, fleet);
  const unlocks = next ? unlocksText(s) : null;
  const open = s.state === "todo" || s.state === "attention";
  const words = [detail, unlocks].filter(Boolean).join(" · ");
  return (
    <li className={styles.step} data-step={s.id} data-state={s.state} data-next={next || undefined}>
      <span className={styles.mark} data-state={s.state}>
        <StatusIcon state={icon[s.state]} />
      </span>
      <span className={styles.name}>
        {stepLabel[s.id]}
        <span className={styles.srOnly}>: {stateWord[s.state]}</span>
        {next && <Tag className={styles.nextTag}>Next step</Tag>}
      </span>
      <span className={styles.detail} title={words || undefined}>
        {words}
      </span>
      <span className={styles.act} data-quiet={!open || undefined}>
        {open ? (
          next ? (
            <Button variant="primary" size="sm" onClick={() => onAct(s)}>
              {s.state === "attention" && s.id === "runtime" ? "Fix runtime" : stepAction[s.id]}
            </Button>
          ) : (
            <Button variant="link" onClick={() => onAct(s)}>
              {s.state === "attention" ? "Fix" : "Set up"}
            </Button>
          )
        ) : (
          <Button variant="link" aria-label={`Open ${stepPlace[s.id]}`} onClick={() => onOpen(s)}>
            {stepPlace[s.id]} →
          </Button>
        )}
      </span>
    </li>
  );
}

/**
 * Get started (task 3495, store doc axe-settings-ux.md option A; compact
 * since task 3724): each step on one line with its own action, a thin
 * progress bar while steps remain, and one next step with what it unlocks.
 * Once every step is done it is one quiet line, "All set", that opens the
 * steps again. No wizard: any open step can be done first. `onAddRuntime`
 * opens the Add runtime dialog (the runtime step's action); the other
 * steps open their view.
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
  onOpen: (to: { view: string; section?: string }) => void;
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
    <Panel aria-label="Get started" data-all-set={all || undefined}>
      <PanelHead label={<ChecklistTitle />}>
        <span className={styles.headEnd}>
          <span className={styles.count} data-testid="setup-count">
            {all ? `All set · ${steps.length} of ${steps.length} done` : `${done} of ${steps.length} done`}
          </span>
          {all && (
            <Button variant="ghost" size="sm" aria-expanded={shown} aria-controls="setup-steps" onClick={() => setShown((v) => !v)}>
              {shown ? "Hide steps" : "Show steps"}
            </Button>
          )}
        </span>
      </PanelHead>
      {!all && (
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
      )}
      {(!all || shown) && (
        <ol className={styles.steps} id="setup-steps">
          {steps.map((s) => (
            <StepRow
              key={s.id}
              s={s}
              next={next?.id === s.id}
              fleet={fleet}
              onAct={act}
              onOpen={(x) => onOpen(stepView[x.id])}
            />
          ))}
        </ol>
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
