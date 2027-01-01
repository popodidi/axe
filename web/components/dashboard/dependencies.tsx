import type { DepRef, Task, TaskRow } from "../../lib/model";
import { timedWaitReason, waitReason, taskStatus, taskStatusTitle } from "../../lib/model";
import { SectionLabel, StatusIcon, StatusPill } from "../ui";
import styles from "./dependencies.module.css";
// Task detail: prerequisites (blocked_by) and dependents (blocks) as aligned
// rows (state, title, id; the whole row opens the task), plus why the task
// cannot be claimed yet. An empty side reads "None" beside its label.
function DepList({
  label,
  refs,
  tasks,
  onOpen,
}: {
  label: string;
  refs: DepRef[];
  tasks: TaskRow[];
  onOpen: (id: number) => void;
}) {
  return (
    <div className={styles.group}>
      <div className={styles.head}>
        <SectionLabel>{label}</SectionLabel>
        <span className={styles.count}>{refs.length ? refs.length : "None"}</span>
      </div>
      {refs.length > 0 && (
        <div className={styles.list} aria-label={label} role="list">
          {refs.map((d) => {
            const t = tasks.find((x) => x.id === d.id);
            return (
              <div className={styles.item} key={d.id} role="listitem">
                <button type="button" className={styles.row} onClick={() => onOpen(d.id)}>
                  <span className={styles.state}>
                    <StatusPill task={t || d} />
                  </span>
                  <span className={styles.title} title={d.title}>
                    {d.title}
                  </span>
                  <span className={styles.id}>#{d.id}</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
export function Dependencies({
  task,
  tasks,
  onOpen,
}: {
  task: Task;
  tasks: TaskRow[];
  onOpen: (id: number) => void;
}) {
  const reason = waitReason(task);
  const why = timedWaitReason(task);
  const deps = task.deps || { blocked_by: [], blocks: [] };
  if (!reason && !deps.blocked_by.length && !deps.blocks.length) return null;
  return (
    <section className={styles.deps} aria-label="Dependencies">
      {reason && (
        <p className={styles.reason} title={taskStatusTitle(task)}>
          <StatusIcon state={taskStatus(task)} />
          <span>{reason}</span>
        </p>
      )}
      {why && <p className={styles.why}>Reason: {why}</p>}
      {deps.blocked_by.length || deps.blocks.length ? (
        <>
          <DepList label="Blocked by" tasks={tasks} refs={deps.blocked_by} onOpen={onOpen} />
          <DepList label="Blocks" tasks={tasks} refs={deps.blocks} onOpen={onOpen} />
        </>
      ) : null}
    </section>
  );
}
