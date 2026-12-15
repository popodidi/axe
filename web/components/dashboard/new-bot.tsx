"use client";
import { useEffect, useId, useState } from "react";
import { getJson } from "../../lib/store";
import { errorText, portalWrite } from "../../lib/portal-write";
import { botNameProblem } from "../../lib/channels";
import { display, type RuntimesView } from "../../lib/runtimes";
import { Alert, Button, Dialog, Input, Select } from "../ui";
import { Runtimes } from "./runtimes";
import styles from "./bot-settings.module.css";

/** A runtime the dialog offers, and whether it can run now. */
type Choice = { name: string; ready: boolean };

/**
 * The New Bot dialog (design §3.4.1, task 2995) over `POST /api/bots`: name,
 * an optional label, runtime and an optional identity, in the shared modal
 * Dialog (@axe-os/ui; Esc or Close cancels, focus returns to New bot). With
 * no runtime ready, the runtime step is inline (add, install, log in; design
 * §3.6, task 2996), and the dialog picks the runtime up once it is ready.
 */
export function NewBot({
  base,
  labels,
  onClose,
  onCreated,
  onOpenRuntimes,
}: {
  base: string;
  labels: string[];
  onClose: () => void;
  onCreated: (name: string) => void;
  onOpenRuntimes: () => void;
}) {
  const [name, setName] = useState("");
  const [label, setLabel] = useState(labels[0] ?? "");
  const [agent, setAgent] = useState("");
  const [identity, setIdentity] = useState("");
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<RuntimesView>(`${base}/api/runtimes`, { signal: c.signal })
        .then((v) => {
          const list = (v.runtimes ?? [])
            .filter((r) => !r.pending)
            .map((r) => ({ name: r.name, ready: r.healthy ?? r.state === "ok" }));
          setChoices(list);
          // The first ready runtime, until the owner picks one.
          setAgent((a) => {
            const picked = list.find((r) => r.name === a);
            if (picked?.ready) return a;
            return (list.find((r) => r.ready) ?? picked ?? list[0])?.name || "";
          });
        })
        .catch(() => setChoices((x) => x ?? []));
    void load();
    // The inline runtime step finishes on the node: read again until ready.
    const timer = setInterval(load, 5000);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base]);
  const problem = name ? botNameProblem(name) : null;
  const ready = !!choices?.some((r) => r.ready);
  const canCreate = !busy && !!name && !problem && !!agent;
  const formId = useId();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="New bot"
      description="It wakes once now; connect Telegram in its Settings tab."
      busy={busy}
      wide={!!choices && !ready}
      footer={
        <>
          <Button size="md" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="md" type="submit" form={formId} variant="primary" busy={busy} disabled={!canCreate && !busy}>
            Create bot
          </Button>
        </>
      }
    >
      {choices && !ready && (
        <section aria-label="Connect a runtime" className={styles.form}>
          <Alert>
            {choices.length
              ? "No runtime is ready yet: log one in here, or create the bot now and it waits until one is."
              : "No runtime yet: a bot needs one to run. Add one here."}{" "}
            <Button variant="link" onClick={onOpenRuntimes}>
              Open Runtimes
            </Button>
          </Alert>
          <Runtimes base={base} inline />
        </section>
      )}
      <form
        id={formId}
        aria-label="New bot"
        className={styles.form}
        onSubmit={async (e) => {
          e.preventDefault();
          if (!canCreate) return;
          setBusy(true);
          setError(null);
          try {
            const bot = { name, labels: label.trim() ? [label.trim()] : [], agent, identity };
            const b = await portalWrite<{ name: string }>(base, "POST", "/api/bots", { bot });
            onCreated(b.name);
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className={styles.row}>
          <label className={styles.field}>
            <span>Name</span>
            <Input
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder="cos"
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
            />
          </label>
          <label className={styles.field}>
            <span>Label</span>
            <Input list="new-bot-labels" value={label} onChange={(e) => setLabel(e.target.value)} />
            <datalist id="new-bot-labels">
              {labels.map((l) => (
                <option key={l} value={l} />
              ))}
            </datalist>
          </label>
          <div className={styles.field}>
            <span>Runtime</span>
            <Select
              ariaLabel="Runtime"
              value={agent}
              options={(choices ?? []).map((r) => ({
                value: r.name,
                label: `${display(r.name)}${r.ready ? "" : " (not ready)"}`,
              }))}
              onChange={setAgent}
            />
          </div>
        </div>
        {problem && <p className={styles.note}>{problem}</p>}
        <label className={styles.field}>
          <span>Identity (optional)</span>
          <textarea
            className={styles.text}
            rows={3}
            placeholder="Who the bot is and what it is for. You can edit it later in Settings."
            value={identity}
            onChange={(e) => setIdentity(e.target.value)}
          />
        </label>
        {error && <Alert>{error}</Alert>}
      </form>
    </Dialog>
  );
}
