/**
 * One message, Telegram parity: Markdown text, images (Quiet lightbox),
 * files, voice notes with their transcript, audio, video (never
 * autoplays), bot buttons (locked on the first press: no double submit),
 * reactions, edits and deletes of one's own messages (a tombstone keeps
 * the place), typed ref chips (Portal ↗; `chat:N` switches view) and the
 * thread pill. No quote-reply: replying to a message is Reply in thread,
 * which a thread's own messages never offer (one layer only).
 */
import { useState, type KeyboardEvent, type ReactNode } from "react";
import {
  attachmentsOf,
  flagsOf,
  isVoice,
  refsOf,
  type Attachment,
  type Chat,
  type ChatMessage,
} from "../../shared/api-types";
import { parseRef } from "../../shared/refs";
import { newKey, unwrap, useAxe } from "../api";
import { useHud } from "../hud-store";
import { Markdown as MarkdownText } from "./markdown";
import styles from "./message-view.module.css";

export const QUICK_REACTIONS = ["👍", "👀", "✅", "❤️"];

const time = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

export const who = (p: string, me: string) => (p === me ? "You" : p.startsWith("bot:") ? p.slice(4) : p);

const size = (n?: number | null) =>
  n == null ? "" : n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`;

function Attachments({ list, text }: { list: Attachment[]; text: ReactNode }) {
  const api = useAxe();
  const setLightbox = useHud((s) => s.setLightbox);
  if (!list.length) return <>{text}</>;
  const images = list.filter((a) => a.mime?.startsWith("image/"));
  return (
    <>
      {text}
      {images.length > 0 && (
        <div className={styles.images} data-count={Math.min(images.length, 4)}>
          {images.map((a) => (
            <button
              key={a.sha256}
              type="button"
              className={styles.thumb}
              aria-label={`Open image ${a.name}`}
              onClick={() => setLightbox({ src: api.blobUrl(a.sha256), name: a.name })}
            >
              <img src={api.blobUrl(a.sha256)} alt={a.name} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {list
        .filter((a) => !a.mime?.startsWith("image/"))
        .map((a) =>
          a.mime?.startsWith("video/") ? (
            <video key={a.sha256} className={styles.video} src={api.blobUrl(a.sha256)} controls preload="metadata" />
          ) : a.mime?.startsWith("audio/") ? (
            <div key={a.sha256} className={styles.audio} data-voice={isVoice(a) || undefined}>
              {!isVoice(a) && <span className={styles.fileName}>{a.name}</span>}
              <audio src={api.blobUrl(a.sha256)} controls preload="metadata" aria-label={isVoice(a) ? "Voice message" : a.name} />
            </div>
          ) : (
            <div key={a.sha256} className={styles.file}>
              <span className={styles.fileName}>{a.name}</span>
              <span className={styles.fileMeta}>
                {[a.mime, size(a.size)].filter(Boolean).join(" · ")}
              </span>
              <a className={styles.fileAction} href={api.blobUrl(a.sha256)} download={a.name}>
                Download
              </a>
            </div>
          ),
        )}
    </>
  );
}

function Buttons({ chat, m, readOnly }: { chat: Chat; m: ChatMessage; readOnly: boolean }) {
  const api = useAxe();
  const buttons = flagsOf(m).buttons ?? [];
  const [state, setState] = useState<{ data: string; status: "pending" | "done" } | null>(null);
  const [error, setError] = useState("");
  if (!buttons.length) return null;
  const press = async (data: string) => {
    // One press per message: a second click while one is in flight or done
    // sends nothing.
    if (state || readOnly) return;
    setState({ data, status: "pending" });
    setError("");
    try {
      await unwrap(api.pressButton(chat.id, m.id, data, newKey()));
      setState({ data, status: "done" });
    } catch (e) {
      setState(null);
      setError(e instanceof Error ? e.message : "The press failed");
    }
  };
  return (
    <div className={styles.buttons} role="group" aria-label="Bot actions">
      {buttons.map(([label, data]) => (
        <button
          key={data}
          type="button"
          className={styles.botButton}
          disabled={!!state || readOnly}
          aria-pressed={state?.data === data}
          data-status={state?.data === data ? state.status : undefined}
          onClick={() => void press(data)}
        >
          {label}
          {state?.data === data && state.status === "pending" ? " …" : ""}
        </button>
      ))}
      {error && (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </div>
  );
}

function Reactions({ chat, m, me, readOnly }: { chat: Chat; m: ChatMessage; me: string; readOnly: boolean }) {
  const api = useAxe();
  const reactions = flagsOf(m).reactions ?? {};
  const counts = new Map<string, number>();
  for (const e of Object.values(reactions)) counts.set(e, (counts.get(e) ?? 0) + 1);
  if (!counts.size) return null;
  const mine = reactions[me];
  return (
    <div className={styles.reactions}>
      {[...counts].map(([emoji, n]) => (
        <button
          key={emoji}
          type="button"
          className={styles.reaction}
          aria-pressed={mine === emoji}
          disabled={readOnly}
          onClick={() => void api.editMessage(chat.id, m.id, { react: mine === emoji ? "" : emoji })}
        >
          {emoji} <span className={styles.count}>{n}</span>
        </button>
      ))}
    </div>
  );
}

function RefChips({ m, onChat }: { m: ChatMessage; onChat: (id: number) => void }) {
  const api = useAxe();
  const refs = refsOf(m);
  if (!refs.length) return null;
  return (
    <div className={styles.refs}>
      {refs.map((r) => {
        const p = parseRef(r);
        return (
          <button
            key={r}
            type="button"
            className={styles.ref}
            onClick={() => (p?.kind === "chat" ? onChat(Number(p.id)) : void api.openPortal(r))}
          >
            {r}
            {p?.kind !== "chat" && <span aria-hidden="true"> ↗</span>}
          </button>
        );
      })}
    </div>
  );
}

export type MessageViewProps = {
  chat: Chat;
  m: ChatMessage;
  me: string;
  inThread: boolean;
  readOnly: boolean;
  canThread: boolean;
  onOpenThread: (m: ChatMessage, opener: HTMLElement) => void;
  onChat: (id: number) => void;
};

export function MessageView({ chat, m, me, inThread, readOnly, canThread, onOpenThread, onChat }: MessageViewProps) {
  const api = useAxe();
  const f = flagsOf(m);
  const own = m.sender === me;
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [picker, setPicker] = useState(false);
  const [error, setError] = useState("");
  const atts = attachmentsOf(m);
  const voice = atts.find(isVoice);

  const act = async (p: Promise<unknown>) => {
    setError("");
    try {
      await p;
    } catch (e) {
      setError(e instanceof Error ? e.message : "That failed");
    }
  };
  const saveEdit = () => {
    if (editing === null || !editing.trim()) return;
    void act(unwrap(api.editMessage(chat.id, m.id, { text: editing }))).then(() => setEditing(null));
  };
  const onEditKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setEditing(null);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      saveEdit();
    }
  };

  let body: ReactNode;
  if (f.deleted) body = <p className={styles.tombstone}>Message deleted</p>;
  else if (m.kind === "button")
    body = (
      <p className={styles.press}>
        Pressed <strong>{m.text}</strong>
      </p>
    );
  else if (editing !== null)
    body = (
      <textarea
        className={styles.editor}
        aria-label="Edit message"
        value={editing}
        autoFocus
        onChange={(e) => setEditing(e.target.value)}
        onKeyDown={onEditKey}
      />
    );
  else {
    const transcript = voice && f.transcript;
    const text = (
      <>
        {m.text.trim() && <MarkdownText text={m.text} />}
        {voice && (
          <p className={styles.transcript} aria-live="polite">
            {transcript
              ? transcript.text?.trim()
                ? transcript.text
                : `Transcription failed${transcript.error ? `: ${transcript.error}` : ": no speech recognized"}`
              : "Transcribing…"}
          </p>
        )}
      </>
    );
    body = <Attachments list={atts} text={text} />;
  }

  const showThreadAction = !inThread && !readOnly && !f.deleted && m.kind !== "button";
  return (
    <article
      className={styles.message}
      data-own={own || undefined}
      data-message-id={m.id}
      aria-label={`${who(m.sender, me)} ${time(m.at)}`}
    >
      <header className={styles.meta}>
        <span className={styles.sender}>{who(m.sender, me)}</span>
        <time className={styles.time} dateTime={m.at}>
          {time(m.at)}
        </time>
        {f.edited_at && !f.deleted && <span className={styles.edited}>edited</span>}
        {f.hop_capped && <span className={styles.guard}>hop capped</span>}
        {f.throttled && <span className={styles.guard}>{f.throttled.replace(/_/g, " ")}</span>}
      </header>
      <div className={styles.body}>{body}</div>
      {!f.deleted && <Buttons chat={chat} m={m} readOnly={readOnly} />}
      {!f.deleted && <Reactions chat={chat} m={m} me={me} readOnly={readOnly} />}
      {!f.deleted && <RefChips m={m} onChat={onChat} />}
      {!inThread && m.thread && m.thread.reply_count >= 0 && (
        <button type="button" className={styles.threadPill} onClick={(e) => onOpenThread(m, e.currentTarget)}>
          ↳ {m.thread.reply_count} {m.thread.reply_count === 1 ? "reply" : "replies"}
        </button>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {!f.deleted && editing === null && (
        <div className={styles.actions} role="toolbar" aria-label="Message actions">
          {showThreadAction && (
            <button
              type="button"
              disabled={!canThread}
              title={canThread ? undefined : "This server does not support threads"}
              onClick={(e) => onOpenThread(m, e.currentTarget)}
            >
              Reply in thread
            </button>
          )}
          {m.text && (
            <button type="button" onClick={() => void navigator.clipboard?.writeText(m.text).catch(() => {})}>
              Copy
            </button>
          )}
          {!readOnly && (
            <button type="button" aria-expanded={picker} onClick={() => setPicker((p) => !p)}>
              React
            </button>
          )}
          {picker &&
            QUICK_REACTIONS.map((e) => (
              <button
                key={e}
                type="button"
                aria-label={`React ${e}`}
                onClick={() => {
                  setPicker(false);
                  void act(unwrap(api.editMessage(chat.id, m.id, { react: e })));
                }}
              >
                {e}
              </button>
            ))}
          {own && !readOnly && m.kind === "text" && (
            <button type="button" onClick={() => setEditing(m.text)}>
              Edit
            </button>
          )}
          {own && !readOnly && (
            <button
              type="button"
              className={confirmDelete ? styles.danger : undefined}
              onBlur={() => setConfirmDelete(false)}
              onClick={() => {
                if (!confirmDelete) return setConfirmDelete(true);
                setConfirmDelete(false);
                void act(unwrap(api.editMessage(chat.id, m.id, { delete: true })));
              }}
            >
              {confirmDelete ? "Confirm delete" : "Delete"}
            </button>
          )}
        </div>
      )}
    </article>
  );
}

