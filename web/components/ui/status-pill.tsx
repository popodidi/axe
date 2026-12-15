import { StatusPill as Pill } from "@axe-os/ui";
import {
  relativeTime,
  taskStatus,
  taskStatusLabel,
  taskStatusTitle,
  waitSentence,
  waitWhy,
  type Task,
} from "../../lib/model";
type PillTask = Pick<Task, "state" | "status" | "waiting_on" | "not_before" | "wait">;
// A task's display status (lib/model.ts) as the shared state pill; a waiting
// task's hover text says why it waits.
export function StatusPill({ task }: { task: PillTask }) {
  const why = task.wait ? waitSentence(task) : null;
  return (
    <Pill
      state={taskStatus(task)}
      title={why ? `${why}\n${taskStatusTitle(task)}` : taskStatusTitle(task)}
    >
      {taskStatusLabel(task)}
    </Pill>
  );
}
/**
 * One short line beside a waiting task's pill in lists: `in 12 min · <why>`
 * (the whole sentence on hover); nothing for other tasks.
 */
export function WaitHint({ task, className }: { task: PillTask; className?: string }) {
  const sentence = waitSentence(task);
  if (!sentence) return null;
  const why = waitWhy(task, 80);
  const text = [relativeTime(task.not_before!), why].filter(Boolean).join(" · ");
  return (
    <span className={className} title={sentence} data-testid="wait-hint">
      {text}
    </span>
  );
}
