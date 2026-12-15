import { StatusPill as Pill } from "@axe-os/ui";
import { taskStatus, taskStatusLabel, taskStatusTitle, type Task } from "../../lib/model";
// A task's display status (lib/model.ts) as the shared state pill.
export function StatusPill({
  task,
}: {
  task: Pick<Task, "state" | "status" | "waiting_on" | "not_before">;
}) {
  return (
    <Pill state={taskStatus(task)} title={taskStatusTitle(task)}>
      {taskStatusLabel(task)}
    </Pill>
  );
}
