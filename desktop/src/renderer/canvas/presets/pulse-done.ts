/**
 * Work finished in the last hours, for the `axe.pulse` overview: a task that
 * leaves the active list is read once more and counts as done only when the
 * server says so; earlier ones come from the done list, timed by their last
 * move to done.
 */
import type { TaskSummary } from "@axe-os/api-types";
import type { TasksListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";
import { DONE_MS, type Finished } from "@axe-os/client-core";

/** A task done this recently is seen to land. */
const FRESH_MS = 120_000;
const CHECK_TIMEOUT_MS = 30_000;
/** More tasks than this gone at once (a long time out of sight) are left to the done list. */
export const MAX_CHECKS = 12;

export class DoneTracker {
  private finished = new Map<number, Finished>();
  private checks = new Map<number, () => void>();
  private active: Map<number, TaskSummary> | null = null;

  constructor(
    private hub: CanvasBoxHost["hub"],
    private onChange: (done: Finished[]) => void,
    private onMany: () => void,
  ) {}

  /** The active tasks as the server lists them now. */
  onActive(snap: TasksListSnapshot): void {
    if (snap.status !== "ready") return;
    const before = this.active;
    this.active = new Map(snap.tasks.map((t) => [t.id, t]));
    let changed = false;
    for (const id of this.active.keys()) changed = this.finished.delete(id) || changed;
    const gone = [...(before?.values() ?? [])].filter((t) => !this.active!.has(t.id));
    if (gone.length > MAX_CHECKS) this.onMany();
    else for (const t of gone) this.check(t);
    if (changed) this.emit();
  }

  /** Done tasks from the server's list; `doneAt` (from the history) times them, else their last update. */
  backfill(tasks: readonly TaskSummary[], doneAt: ReadonlyMap<number, number> | null): void {
    for (const task of tasks) {
      const at = doneAt ? doneAt.get(task.id) : Date.parse(task.updated_at);
      if (at === undefined || !(at >= Date.now() - DONE_MS)) continue;
      if (!this.finished.has(task.id) && !this.active?.has(task.id)) this.finished.set(task.id, { task, at, fresh: false });
    }
    this.emit();
  }

  dispose(): void {
    for (const end of [...this.checks.values()]) end();
  }

  private check(was: TaskSummary): void {
    if (this.checks.has(was.id)) return;
    let off: (() => void) | null = null;
    let over = false;
    const end = () => {
      over = true;
      clearTimeout(timer);
      this.checks.delete(was.id);
      off?.();
    };
    const timer = setTimeout(end, CHECK_TIMEOUT_MS);
    this.checks.set(was.id, end);
    off = this.hub.subscribe({ kind: "task.detail", taskId: was.id }, ({ task }) => {
      if (over || task?.state !== "done") return;
      const at = Date.parse(task.updated_at) || Date.now();
      this.finished.set(was.id, { task: { ...was, state: task.state, status: task.status, title: task.title, updated_at: task.updated_at }, at, fresh: Date.now() - at < FRESH_MS });
      end();
      this.emit();
    });
    // Answered from the cache, before `off` was known.
    if (over) off();
  }

  private emit(): void {
    const from = Date.now() - DONE_MS;
    for (const [id, d] of this.finished) if (d.at < from) this.finished.delete(id);
    this.onChange([...this.finished.values()].sort((a, b) => b.at - a.at || b.task.id - a.task.id));
  }
}
