"use client";
import {
  goalReady,
  goals,
  step,
  stepLabel,
  stepView,
  type Setup,
  type SetupStep,
} from "../../lib/setup";
import { Alert, Button } from "../ui";
import styles from "./start-panel.module.css";

const marks: Record<SetupStep["state"], string> = { done: "✓", todo: "○", blocked: "–", attention: "!" };

/** One step's line: its mark, its name and its state in words. */
function StepLine({ s, optional, onOpen }: { s: SetupStep; optional: boolean; onOpen: (view: string) => void }) {
  const state =
    s.state === "done"
      ? "done"
      : s.state === "blocked"
        ? `after ${(s.needs ?? []).map((n) => stepLabel[n].toLowerCase()).join(", ")}`
        : s.state === "attention"
          ? "needs attention"
          : optional
            ? "optional"
            : "to do";
  return (
    <li className={styles.step} data-step={s.id} data-state={s.state}>
      <span aria-hidden className={styles.mark}>
        {marks[s.state]}
      </span>
      <span>
        {stepLabel[s.id]}: {state}
        {s.detail && s.state !== "blocked" ? ` (${s.detail})` : ""}
      </span>
      {(s.state === "todo" || s.state === "attention") && (
        <Button variant="link" onClick={() => onOpen(stepView[s.id])}>
          {s.state === "attention" ? "Fix" : "Set up"}
        </Button>
      )}
    </li>
  );
}

/**
 * The get-started checklist (design §3.6 item 3, task 2996): choose by goal,
 * not by component. Each goal lists only the steps it needs, with live
 * checkmarks from `/api/setup`. A section of Settings (task 3031, owner
 * #8431); the dashboard only hints at it on first onboarding
 * (`SettingsHint`). No wizard: every goal is a link, nothing must be done in
 * order.
 */
export function Checklist({ setup, onOpen }: { setup: Setup; onOpen: (view: string) => void }) {
  return (
    <ul className={styles.goals}>
      {goals.map((g) => {
        const ready = goalReady(setup, g);
        return (
          <li key={g.id} className={styles.goal} data-goal={g.id} data-ready={ready}>
            <span className={styles.goalTitle}>{g.title}</span>
            {g.steps.length === 0 ? (
              <span className={styles.steps}>Nothing to set up.</span>
            ) : (
              <ul className={styles.steps}>
                {g.steps.map((id) => {
                  const s = step(setup, id);
                  return s ? (
                    <StepLine key={id} s={s} optional={!!g.optional?.includes(id)} onOpen={onOpen} />
                  ) : null;
                })}
              </ul>
            )}
            <span>
              <Button variant="link" onClick={() => onOpen(g.view)}>
                {g.action}
              </Button>
            </span>
          </li>
        );
      })}
    </ul>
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
