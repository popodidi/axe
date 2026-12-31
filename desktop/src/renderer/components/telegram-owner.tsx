/** Settings → Connection: whose Telegram account the server's bots take orders from can be cleared, for another to pair. */
import { resetOwnerAsk } from "@axe-os/client-core/bots";
import { AlertDialog, Button, Panel, PanelHead, useToast } from "@axe-os/ui";
import { useState } from "react";
import { mayNot, useBotWrites } from "../bot-writes";
import { Row } from "./settings-parts";
import styles from "./settings-dialog.module.css";

export function TelegramOwner({ profile }: { profile: string }) {
  const writes = useBotWrites(profile);
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  if (writes.gone.has("telegramOwner")) return null;
  return (
    <Panel aria-label="Telegram owner">
      <PanelHead label="Telegram owner" />
      <Row label="Reset the paired account" hint={writes.denied.has("telegramOwner") ? mayNot(["telegramOwner"]) : "For another phone or account: whoever pairs next is the owner."}>
        <Button data-command="bot.manage" data-control="telegram-reset-owner" className={styles.dangerAction} disabled={!writes.can("telegramOwner")} onClick={() => setAsking(true)}>
          Reset…
        </Button>
      </Row>
      <AlertDialog
        data-command="bot.manage"
        open={asking}
        onOpenChange={(o) => !o && setAsking(false)}
        title={resetOwnerAsk.title}
        description={resetOwnerAsk.description}
        confirmLabel={resetOwnerAsk.confirm}
        confirmDisabled={!writes.can("telegramOwner")}
        onConfirm={async () => {
          const r = await writes.send<{ removed?: boolean } | undefined>({ type: "resetTelegramOwner" });
          toast.success(r?.removed === false ? "No account was paired" : "The Telegram owner is reset");
        }}
      />
    </Panel>
  );
}
