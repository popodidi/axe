"use client";
import { useState } from "react";
import { errorText } from "../../lib/portal-write";
import {
  dismissStartPanel,
  goalReady,
  goals,
  startPanelDismissed,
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
 * The start panel (design §3.6 item 3, task 2996): choose by goal, not by
 * component. Each goal lists only the steps it needs, with live checkmarks
 * from `/api/setup`. Shown on the first visit until dismissed; the nav's
 * "Get started" opens it again. No wizard: every goal is a link, nothing
 * must be done in order.
 */
export function StartPanel({
  base,
  setup,
  onOpen,
  onClose,
  onChanged,
}: {
  base: string;
  setup: Setup;
  onOpen: (view: string) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dismissed = startPanelDismissed(setup);
  const dismiss = async () => {
    setBusy(true);
    setError(null);
    try {
      await dismissStartPanel(base, true);
      onChanged();
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section role="dialog" aria-modal="false" aria-labelledby="start-panel-title" className={styles.panel}>
      <div className={styles.head}>
        <div>
          <h2 id="start-panel-title" className={styles.title}>
            What do you want axe for?
          </h2>
          <p className={styles.lede}>Pick a goal: each needs only its own steps. The rest works as it is.</p>
        </div>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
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
      <div className={styles.foot}>
        {!dismissed && (
          <Button disabled={busy} onClick={dismiss}>
            Don&apos;t show again
          </Button>
        )}
        <span className={styles.lede}>Get started in the nav opens this again.</span>
      </div>
      {error && <Alert>{error}</Alert>}
    </section>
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
