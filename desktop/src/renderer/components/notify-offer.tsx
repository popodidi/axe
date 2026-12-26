/**
 * The notifications opt-in (store doc
 * harvis/docs/decisions/axe-desktop-notifications-design.md §3 step 1): a
 * calm card above the HUD once a bot has answered or a task exists and the
 * owner has no subscriptions yet (Main decides, `notificationOffer`; asked
 * again after each bot message or task change until then). Enable writes
 * the quiet defaults on the server and shows one banner, which makes macOS
 * ask to allow notifications; Not now hides it on this Mac.
 */
import { useEffect, useState } from "react";
import type { ConnStatus } from "../../shared/ipc";
import { useAxe } from "../api";
import { watchConnection } from "../use-connection";
import styles from "./activation-banner.module.css";

export function NotifyOffer({ profile, inline = false }: {
  profile: string | null;
  /** In full chat: a strip under the chat's header, so it covers no message. */
  inline?: boolean;
}) {
  const api = useAxe();
  const [status, setStatus] = useState<ConnStatus | null>(null);
  /** The answer for one connection of one profile: a new one asks again. */
  const [answer, setAnswer] = useState<{ key: string; offer: boolean } | null>(null);
  const key = `${profile}|${status}`;
  const offer = answer?.key === key && answer.offer;
  const setOffer = (v: boolean) => setAnswer({ key, offer: v });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => watchConnection(api, (s) => setStatus(s.status)), [api]);
  useEffect(() => {
    let live = true;
    const k = `${profile}|${status}`;
    if (status !== "connected" || !profile) return;
    let waits = false;
    let asking = false;
    const ask = async () => {
      if (asking) return;
      asking = true;
      const r = await api.notificationOffer();
      asking = false;
      if (!live) return;
      waits = r.ok && r.value.later === true;
      setAnswer({ key: k, offer: r.ok && r.value.offer });
    };
    void ask();
    const off = api.onChatEvent((e) => {
      if (!waits) return;
      if (e.type === "message" ? e.message.sender.startsWith("bot:") : e.type === "topics_changed" && e.topics.some((t) => t === "tasks" || t === "*")) void ask();
    });
    return () => {
      live = false;
      off();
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
    <div className={inline ? styles.strip : styles.notice} role="status" data-testid="notify-offer">
      <div className={styles.words}>
        <strong className={styles.calmTitle}>Turn on notifications</strong>
        <span className={styles.detail}>
          {error ??
            "Escalations, bot replies and mentions, and service or routine failures. Done tasks, new tasks and bot-to-bot chats stay off; Settings changes them."}
        </span>
      </div>
      <div className={styles.foot}>
        <button data-control="notify-later" type="button" className={styles.action} onClick={later}>
          Not now
        </button>
        <button data-control="notify-enable" type="button" className={styles.primary} onClick={() => void enable()} disabled={busy}>
          Enable notifications
        </button>
      </div>
    </div>
  );
}
