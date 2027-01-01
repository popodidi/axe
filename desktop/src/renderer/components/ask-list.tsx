/** What a question says before an action with several effects: the risk in a block of its own, then the effects as a list. */
import type { ListedAsk } from "@axe-os/client-core/node-manage";
import styles from "./ask-list.module.css";

export function AskList({ risk, effects }: Pick<ListedAsk, "risk" | "effects">) {
  return (
    <div className={styles.ask}>
      {risk && (
        <div className={styles.risk} role="note">
          <p>
            {risk.what} If so, <strong>{risk.then}</strong>
          </p>
          <p>{risk.safe}</p>
        </div>
      )}
      <ul className={styles.effects}>
        {effects.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </div>
  );
}
