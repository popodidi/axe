/**
 * What the user is told and asked about telemetry (store of the rules:
 * main/telemetry/choices.ts): the line under the last setup button, and for
 * who never saw that, the same line with the question about Usage in one
 * dialog, once. The question waits for a quiet moment after a bot's answer.
 */
import { Button, Dialog, layerOpen } from "@axe-os/ui";
import { useEffect, useRef, useState } from "react";
import { NOTICE, WORDINGS, type PrivacyState, type SampleRow } from "../../shared/privacy";
import { useAxe } from "../api";
import { useDraftStore } from "../draft-store";
import { useHubChats, useHubMessages, useHubView } from "../hub-client";
import { useHud } from "../hud-store";
import { usePrivacy, usePrivacyActions } from "../privacy";
import { useConnection } from "../use-connection";
import banners from "./activation-banner.module.css";
import { botState } from "./bot-status";
import onboarding from "./onboarding.module.css";
import styles from "./privacy.module.css";

/** Under the last button of the setup. Shown is told: Main notes when. */
export function SetupNotice() {
  const api = useAxe();
  const { settings } = usePrivacyActions();
  const [state] = usePrivacy();
  const due = state?.notice === true;
  useEffect(() => {
    if (due) void api.privacy.told("notice");
  }, [api, due]);
  if (!state || state.blocked || state.serverMax === "off" || !state.basic) return null;
  return (
    <p className={onboarding.hint} data-testid="setup-notice">
      {NOTICE}{" "}
      <button data-control="privacy-change" type="button" className={`${styles.link} ${styles.inline}`} onClick={settings}>
        Change
      </button>
    </p>
  );
}

/** No key for this long, and no press for a third of it. */
const QUIET_MS = 10_000;
const LOOK_MS = 1000;

const LIVE = { kind: "runs.list", live: true, limit: 1 } as const;

/** At the first quiet moment calls `ready`, and `then` if it is still quiet after it: a bot has answered in the chat on display, nothing runs, nothing is typed or open. */
function useQuiet(wanted: boolean, driven: boolean, ready: () => Promise<PrivacyState["question"]>, then: () => void) {
  const conn = useConnection();
  const drafts = useDraftStore();
  const chatId = useHud((s) => s.threadId ?? s.chatId);
  const busy = useHud((s) => s.recording || s.cmdk || s.preview !== null || s.resizing);
  const chats = useHubChats();
  const messages = useHubMessages(wanted ? chatId : null);
  const last = messages.data?.at(-1);
  const answered = !!last && last.sender.startsWith("bot:") && !!last.text;
  const runs = useHubView(wanted ? LIVE : null);
  const running = !runs || (runs.status !== "error" && (runs.status !== "ready" || runs.runs.length > 0));
  const working = (chats.data ?? []).some((c) => ["working", "waiting"].includes(botState(c.status)));
  const calm = wanted && !driven && !busy && answered && !working && !running && conn.status === "connected";
  const run = useRef({ ready, then });
  useEffect(() => {
    run.current = { ready, then };
  });
  const input = useRef({ key: 0, press: 0 });
  useEffect(() => {
    if (!wanted) return;
    input.current = { key: Date.now(), press: Date.now() };
    const key = () => (input.current.key = Date.now());
    const press = () => (input.current.press = Date.now());
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", press, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", press, true);
    };
  }, [wanted]);
  useEffect(() => {
    if (!calm) return;
    let live = true;
    let looking = false;
    const quiet = () => {
      const now = Date.now();
      const { activeProfileId, entries } = drafts.getState();
      const written = Object.entries(entries).some(([k, e]) => k.startsWith(`${activeProfileId}\u0000`) && (e.textWire !== "" || e.files.length > 0 || e.sending));
      return live && now - input.current.key >= QUIET_MS && now - input.current.press >= QUIET_MS / 3 && !written && !layerOpen() && document.hasFocus();
    };
    const t = setInterval(() => {
      if (looking || !quiet()) return;
      looking = true;
      // Main takes a moment, and someone may have begun to type meanwhile.
      void run.current.ready().then(
        (due) => {
          looking = false;
          if (!due || !quiet()) return;
          clearInterval(t);
          run.current.then();
        },
        () => (looking = false),
      );
    }, LOOK_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [calm, drafts]);
}

function UsageQuestion({ state, onDone }: { state: PrivacyState; onDone: () => void }) {
  const api = useAxe();
  const { settings } = usePrivacyActions();
  const body = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState<SampleRow[]>([]);
  // What was asked stays the same while it is on the screen.
  const [{ question: q, notice }] = useState(state);
  const [open, setOpen] = useState(true);
  useEffect(() => {
    void api.privacy.sample().then((r) => Array.isArray(r) && setRows(r), () => {});
  }, [api]);
  if (!q) return null;
  const [title, text] = WORDINGS[q.wording - 1];
  const answer = (what: "yes" | "no" | "closed") => {
    if (!open) return;
    setOpen(false);
    void api.privacy.told(what, q);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && answer("closed")}
      onClosed={onDone}
      className={styles.ask}
      title={title}
      description={text}
      // On neither answer: Enter must not pick one.
      initialFocus={body}
      footer={
        <div className={styles.foot}>
          <button data-control="usage-list" type="button" className={styles.link} onClick={() => void api.openExternal(state.specUrl)}>
            See the full list
          </button>
          <Button data-control="usage-no" size="md" className={styles.equal} onClick={() => answer("no")}>
            No thanks
          </Button>
          <Button data-control="usage-yes" size="md" variant="primary" className={styles.equal} onClick={() => answer("yes")}>
            Share usage
          </Button>
        </div>
      }
    >
      <div className={`${styles.stack} ${styles.body}`} ref={body} tabIndex={-1} data-testid="usage-question">
        {rows.length > 0 && (
          <div className={styles.sample}>
            <p className={styles.sampleHead}>From your last hour, we would get this:</p>
            {rows.map((r) => (
              <div key={r.label} className={styles.line}>
                <span>{r.label}</span>
                <span>{r.value}</span>
              </div>
            ))}
          </div>
        )}
        <p className={styles.never}>
          <strong>Never sent:</strong> messages, names, files, paths or keys.
        </p>
        <p className={styles.fine}>Your answer is counted once, without an id. Change it in Settings.</p>
        {notice && (
          <p className={styles.fine}>
            {NOTICE}{" "}
            <button
              data-control="privacy-change"
              type="button"
              className={styles.link}
              onClick={() => {
                answer("closed");
                settings();
              }}
            >
              Change
            </button>
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** The question when it is due, or only the notice where Usage cannot be turned on; and a way to report a crash. */
export function PrivacyNotice({ driven }: { driven: boolean }) {
  const { status } = useConnection();
  const [state, reload] = usePrivacy(status);
  const [on, setOn] = useState(false);
  // Most of the time there is nothing to say, and nothing here reads the chats.
  if (!on && status === "connected" && state && (state.notice || state.question || (state.crashed && state.canSend))) setOn(true);
  return on && state ? <Due state={state} reload={reload} driven={driven} /> : null;
}

/** The last crash was offered for a report, in any profile. */
let crashSeen = false;

function Due({ state, reload, driven }: { state: PrivacyState; reload: (s?: PrivacyState) => void; driven: boolean }) {
  const api = useAxe();
  // Without a chat the setup is on the screen, and has the notice itself.
  const setup = !useHubChats().data?.length;
  const [asking, setAsking] = useState<PrivacyState | null>(null);
  const [seen, setSeen] = useState(false);
  const [crash, setCrash] = useState(!crashSeen);
  const closeCrash = () => {
    crashSeen = true;
    setCrash(false);
  };
  const { settings, report } = usePrivacyActions();
  // Once told it is not due any more, but stays until the user has seen it.
  const [card, setCard] = useState(false);
  const only = state.notice && !state.question && !setup;
  // Another app or the command line may have asked meanwhile.
  const fresh = useRef(state);
  const ready = async () => {
    fresh.current = await api.privacy.state();
    if (!fresh.current.question) reload(fresh.current);
    return fresh.current.question;
  };
  useQuiet(!!state.question && !asking && !setup, driven, ready, () => {
    setAsking(fresh.current);
    void api.privacy.told("shown", fresh.current.question);
  });
  useEffect(() => {
    if (only) void api.privacy.told("notice");
  }, [api, only]);
  if (only && !card) setCard(true);
  if (asking)
    return (
      <UsageQuestion
        state={asking}
        onDone={() => {
          setAsking(null);
          reload();
        }}
      />
    );
  if ((only || card) && !seen)
    return (
      <Card testId="privacy-notice" title="What Axe sends" text={NOTICE}>
        <button data-control="privacy-change" type="button" className={banners.action} onClick={settings}>
          Change
        </button>
        <button data-control="privacy-ok" type="button" className={banners.primary} onClick={() => setSeen(true)}>
          OK
        </button>
      </Card>
    );
  if (state.crashed && state.canSend && crash)
    return (
      <Card testId="crash-report" title="Axe closed unexpectedly" text="A report helps us find out why. You see all of it before it is sent.">
        <button data-control="crash-dismiss" type="button" className={banners.action} onClick={closeCrash}>
          Not now
        </button>
        <button
          data-control="report-problem"
          type="button"
          className={banners.primary}
          onClick={() => {
            closeCrash();
            report(null);
          }}
        >
          Report…
        </button>
      </Card>
    );
  return null;
}

function Card({ testId, title, text, children }: { testId: string; title: string; text: string; children: React.ReactNode }) {
  return (
    <div className={banners.notice} role="status" data-testid={testId}>
      <strong className={banners.calmTitle}>{title}</strong>
      <span className={banners.detail}>{text}</span>
      <div className={banners.foot}>{children}</div>
    </div>
  );
}
