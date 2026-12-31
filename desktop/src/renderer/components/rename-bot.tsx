/** Renames a bot from any of its menus: its chats, tasks and routines keep it. */
import { Button, Dialog, Input } from "@axe-os/ui";
import { useRef, useState } from "react";
import { botNameProblem } from "../../shared/api-types";
import { Refusal, type BotWrites } from "../bot-writes";
import styles from "./rename-bot.module.css";

/** Why the server refused, without its command hints. */
export function renameProblem(error: string, bot: string, to: string): string {
  if (/is running/i.test(error)) return `${bot} is working right now. Try again once it is done.`;
  if (/already exists|stays reserved/i.test(error)) return `${to} is taken. Pick another name.`;
  return `Could not rename ${bot}: ${error}`;
}

export function RenameBot({ bot, send, onRenamed, onClose }: { bot: string; send: BotWrites["send"]; onRenamed?: (to: string) => void; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(bot);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ name: string; text: string } | null>(null);
  const typed = name.trim();
  const problem = typed === bot ? null : (botNameProblem(typed) ?? (refused?.name === typed ? refused.text : null));
  const save = async () => {
    if (busy || !typed || typed === bot || botNameProblem(typed)) return;
    setBusy(true);
    try {
      await send({ type: "renameBot", bot, to: typed });
      onRenamed?.(typed);
      onClose();
    } catch (e) {
      setRefused({ name: typed, text: e instanceof Refusal && (e.status === 0 || e.status === 403) ? e.message : renameProblem(e instanceof Refusal ? e.said || e.message : String(e), bot, typed) });
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={`Rename ${bot}`} description="Its chats and work stay as they are." initialFocus={input}>
      <form
        className={styles.form}
        data-testid="rename-bot"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Input ref={input} aria-label="Name" aria-invalid={problem ? true : undefined} aria-describedby={problem ? "rename-bot-problem" : undefined} value={name} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.target.select()} autoComplete="off" spellCheck={false} />
        {problem && (
          <p id="rename-bot-problem" className={styles.problem} role="alert">
            {problem}
          </p>
        )}
        <div className={styles.foot}>
          <Button size="md" onClick={onClose}>
            Cancel
          </Button>
          <Button data-control="rename-bot-save" type="submit" variant="primary" size="md" busy={busy} disabled={!typed || typed === bot || !!botNameProblem(typed)}>
            Rename
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
