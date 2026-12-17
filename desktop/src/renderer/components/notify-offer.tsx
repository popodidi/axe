/**
 * The notifications opt-in (store doc
 * harvis/docs/decisions/axe-desktop-notifications-design.md §3 step 1): a
 * calm card above the HUD once the owner is connected with a chat and has
 * no subscriptions yet (Main decides, `notificationOffer`). Enable writes
 * the quiet defaults on the server and shows one banner, which makes macOS
 * ask to allow notifications; Not now hides it on this Mac.
 */
import { useEffect, useState } from "react";
import type { ConnStatus } from "../../shared/ipc";
import { useAxe } from "../api";
import styles from "./activation-banner.module.css";

export function NotifyOffer({ profile }: { profile: string | null }) {
  const api = useAxe();
  const [status, setStatus] = useState<ConnStatus | null>(null);
  /** The answer for one connection of one profile: a new one asks again. */
  const [answer, setAnswer] = useState<{ key: string; offer: boolean } | null>(null);
  const key = `${profile}|${status}`;
  const offer = answer?.key === key && answer.offer;
  const setOffer = (v: boolean) => setAnswer({ key, offer: v });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void api.getState().then((s) => live && setStatus(s.status));
    const off = api.onState((s) => setStatus(s.status));
    return () => {
      live = false;
      off();
    };
  }, [api]);
  useEffect(() => {
    let live = true;
    const k = `${profile}|${status}`;
    if (status === "connected" && profile) void api.notificationOffer().then((r) => live && setAnswer({ key: k, offer: r.ok && r.value.offer }));
    return () => {
      live = false;
    };
  }, [api, status, profile]);
  if (!offer) return null;
  const enable = async () => {
    setBusy(true);
    const r = await api.enableNotifications();
    setBusy(false);
    if (r.ok) setOffer(false);
    else setError(r.error);
  };
  const later = () => {
    setOffer(false);
    void api.setAppSettings({ notifications: { offerDismissed: true } });
  };
  return (
    <div className={styles.notice} role="status" data-testid="notify-offer">
      <strong className={styles.calmTitle}>Turn on notifications</strong>
      <span className={styles.detail}>
        {error ??
          "Escalations, bot replies and mentions, and service or routine failures. New and done tasks and bot-to-bot chats stay off; Settings changes them."}
      </span>
      <div className={styles.foot}>
        <button type="button" className={styles.action} onClick={later}>
          Not now
        </button>
        <button type="button" className={styles.primary} onClick={() => void enable()} disabled={busy}>
          Enable notifications
        </button>
      </div>
    </div>
  );
}
