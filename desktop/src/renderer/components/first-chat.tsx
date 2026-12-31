/**
 * A new profile's first chat until the owner has written in it: a hint the
 * app draws at once (no model), two example messages, the tour and a folder
 * picker. An example and a folder only fill the message box. What the bot
 * says on its own meanwhile shows under it.
 */
import { Button } from "@axe-os/ui";
import { useContext, useState } from "react";
import type { Chat } from "../../shared/api-types";
import { newKey, unwrap, useAxe } from "../api";
import { draftKey } from "@axe-os/client-core";
import { useDraftStore, useProfileId } from "../draft-store";
import { useHudStore } from "../hud-store";
import { CLOUD_CONSOLE } from "./profile-setup";
import { TourContext, useTourPromise } from "./tour";
import styles from "./first-chat.module.css";

/** Stands for a folder in an example until **Work on a folder** puts the real one there. */
const FOLDER = "[project folder]";
const EXAMPLES = [
  { id: "product", title: "Product", text: `Fix [bug] in ${FOLDER} and open the preview.` },
  { id: "launch", title: "Launch", text: `Draft the launch post from this week's changes in ${FOLDER} and open the draft.` },
];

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
  const tour = useContext(TourContext);
  const promise = useTourPromise(bot);
  const draft = draftKey(profileId, me, chat.id);
  const written = () => drafts.getState().entries[draft]?.textWire.trim() ?? "";
  const fill = (text: string) => {
    drafts.getState().setText(draft, profileId, `${text} `, api, chat.id, newKey());
    write();
  };
  /** Takes the place of another example, and goes under the owner's own words. */
  const example = (text: string) => {
    const now = written();
    fill(!now || EXAMPLES.some((e) => e.text === now) ? text : `${now}\n${text}`);
  };
  const folder = () =>
    run(async () => {
      const path = local ? (await unwrap(api.pickFolder())).path : "";
      if (path === null) return;
      const now = written();
      fill(path && now.includes(FOLDER) ? now.replace(FOLDER, () => path) : [path ? `Work in ${path}.` : "Work in the folder", now].filter(Boolean).join(" "));
    });
  const starters = [
    ...EXAMPLES.map((e) => ({ id: e.id, title: e.title, text: `“${e.text}”`, go: () => example(e.text) })),
    { id: "tour", title: "Show me around", text: `A short tour with a real result. ${promise}`.trim(), go: () => tour?.() },
    { id: "folder", title: "Work on a folder", text: local ? "Pick a folder on this Mac, then say what you need." : "Name a folder there, then say what you need.", go: () => void folder() },
  ];
  return (
    <section className={styles.greeting} aria-label="Getting started" data-testid="first-chat">
      <header className={styles.head}>
        <h1 className={styles.title}>Start with one thing on your list.</h1>
        <p className={styles.lead}>Give {bot} something you were going to do today, and say how you&apos;d like to see the result.</p>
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
          Work runs while this Mac is awake and Axe is running.{" "}
          <Button data-command="app.leave" data-control="first-chat-cloud" variant="link" onClick={() => void api.openExternal(CLOUD_CONSOLE)}>
            Axe Cloud
          </Button>{" "}
          keeps it going while your Mac sleeps.
        </p>
      )}
    </section>
  );
}
