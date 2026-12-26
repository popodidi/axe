/**
 * A new profile's first chat until the owner has written in it: a greeting
 * the app draws at once (no model), and three ways to start. What the bot
 * says on its own meanwhile shows under it.
 */
import { Button } from "@axe-os/ui";
import { useState } from "react";
import type { Chat } from "../../shared/api-types";
import { newKey, unwrap, useAxe } from "../api";
import { draftContextKey, useDraftStore, useProfileId } from "../draft-store";
import { useHudStore } from "../hud-store";
import { CLOUD_CONSOLE } from "./profile-setup";
import styles from "./first-chat.module.css";

/** What Show me around asks the bot. */
export const TOUR_MESSAGE = "Show me around. In a few short lines, tell me what you can do for me here, then do one small useful thing on this computer that only reads, and show me the result.";

export function FirstChat({ chat, bot, me, local }: { chat: Chat; bot: string; me: string; local: boolean }) {
  const api = useAxe();
  const hud = useHudStore();
  const drafts = useDraftStore();
  const profileId = useProfileId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const write = () => hud.getState().focusComposer(chat.id);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // One key for the message, so a retry never posts it twice.
  const [key] = useState(newKey);
  const tour = () =>
    run(async () => {
      await unwrap(api.hubAction({ type: "sendMessage", chatId: chat.id, text: TOUR_MESSAGE, attachments: [], idempotencyKey: key }));
      write();
    });
  const folder = () =>
    run(async () => {
      const path = local ? (await unwrap(api.pickFolder())).path : "";
      if (path === null) return;
      const draft = draftContextKey(profileId, me, chat.id);
      const written = drafts.getState().entries[draft]?.textWire.trim();
      const text = [path ? `Work in ${path}.` : "Work in the folder", written].filter(Boolean).join(" ");
      drafts.getState().setText(draft, profileId, `${text} `, api, chat.id, newKey());
      write();
    });
  const starters = [
    { id: "tour", title: "Show me around", text: "See what I can do, with a small real result.", go: () => void tour() },
    { id: "folder", title: "Work on a folder", text: local ? "Pick a folder on this Mac, then say what you need." : "Name a folder there, then say what you need.", go: () => void folder() },
    { id: "chat", title: "Just chat", text: "Ask me anything. Start typing below.", go: write },
  ];
  return (
    <section className={styles.greeting} aria-label="Getting started" data-testid="first-chat">
      <header className={styles.head}>
        <h1 className={styles.title}>Hi, I&apos;m {bot}.</h1>
        <p className={styles.lead}>I&apos;m your first bot. Give me a question or a job.</p>
      </header>
      <div className={styles.starters}>
        {starters.map((s) => (
          <button data-command="message.send" key={s.id} type="button" className={styles.starter} data-control="first-chat-starter" data-starter={s.id} disabled={busy} onClick={s.go}>
            <span className={styles.starterTitle}>{s.title}</span>
            <span className={styles.starterText}>{s.text}</span>
          </button>
        ))}
      </div>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {local && (
        <p className={styles.note}>
          I work while this Mac is awake.{" "}
          <Button data-command="app.leave" data-control="first-chat-cloud" variant="link" onClick={() => void api.openExternal(CLOUD_CONSOLE)}>
            Axe Cloud
          </Button>{" "}
          keeps bots working when it sleeps.
        </p>
      )}
    </section>
  );
}
