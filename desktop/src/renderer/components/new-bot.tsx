/**
 * The one form that makes a bot: Settings → Bots → New bot and the first run
 * show it, each with its own button and its own way to a login when no
 * runtime is ready.
 */
import { pickOf, works, type NewBotDraft } from "@axe-os/client-core/bot-manage";
import { Input, Select } from "@axe-os/ui";
import { useId, type ReactNode, type RefObject } from "react";
import { botNameProblem, ROLE_CAP } from "../../shared/api-types";
import type { RuntimeNode, RuntimeRow } from "../runtimes-data";
import styles from "./new-bot.module.css";

export function NewBotForm({ id, draft, onChange, nodes, rows, problem, busy, nameRef, placed = false, onSubmit, children }: { id: string; draft: NewBotDraft; onChange: (d: NewBotDraft) => void; nodes: readonly RuntimeNode[]; rows: readonly RuntimeRow[]; /** What the server said about this name. */ problem: string | null; busy: boolean; nameRef?: RefObject<HTMLInputElement | null>; /** Where it runs is settled: not asked. */ placed?: boolean; onSubmit: () => void; /** The way to a login, when no runtime is ready. */ children?: ReactNode }) {
  const uid = useId();
  const { online, node, runtimes, runtime } = pickOf(draft, nodes, rows);
  const typed = draft.name.trim();
  const wrong = problem ?? (typed ? botNameProblem(typed) : null);
  const long = draft.purpose.length > ROLE_CAP;
  const usable = runtimes.filter(works);
  return (
    <form
      id={id}
      className={styles.form}
      aria-label="New bot"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <div className={styles.field}>
        <label className={styles.label} htmlFor={`${uid}-n`}>
          Name
        </label>
        <Input id={`${uid}-n`} ref={nameRef} value={draft.name} placeholder="scout" disabled={busy} autoComplete="off" spellCheck={false} aria-invalid={wrong ? true : undefined} aria-describedby={wrong ? `${uid}-name` : undefined} onChange={(e) => onChange({ ...draft, name: e.target.value.toLowerCase() })} />
        {wrong && (
          <span id={`${uid}-name`} className={styles.problem} role="alert">
            {wrong}
          </span>
        )}
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor={`${uid}-p`}>
          What is it for?
        </label>
        <textarea id={`${uid}-p`} aria-describedby={long ? `${uid}-long` : undefined} className={styles.text} rows={3} value={draft.purpose} placeholder="Runs the web shop: orders, stock and questions from customers" disabled={busy} aria-invalid={long || undefined} onChange={(e) => onChange({ ...draft, purpose: e.target.value })} />
        {long && (
          <span id={`${uid}-long`} className={styles.problem} role="alert">
            {`At most ${ROLE_CAP} characters here. The rest can go on its Identity page.`}
          </span>
        )}
      </div>
      {!placed && <div className={styles.pair}>
        <div className={styles.field}>
          <span className={styles.label}>Runtime</span>
          <Select ariaLabel="Runtime" value={runtime && works(runtime) ? runtime.r.name : ""} disabled={busy || usable.length === 0} options={[...(runtime && works(runtime) ? [] : [{ value: "", label: usable.length > 0 ? "Choose a runtime" : "None is ready" }]), ...usable.map((r) => ({ value: r.r.name, label: r.title }))]} onChange={(agent) => agent && onChange({ ...draft, node: node?.name ?? null, agent })} />
        </div>
        <div className={styles.field}>
          <span className={styles.label}>Node</span>
          <Select ariaLabel="Node" value={node?.name ?? ""} disabled={busy || online.length < 2} options={(online.length > 0 ? online : node ? [node] : []).map((n) => ({ value: n.name, label: n.title || n.name || "This server" }))} onChange={(n) => onChange({ ...draft, node: n, agent: null })} />
        </div>
      </div>}
      {children}
    </form>
  );
}
