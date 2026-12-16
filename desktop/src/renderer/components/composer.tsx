/**
 * The composer. Enter sends, Shift+Enter is a newline, the draft is saved
 * per chat as it is typed (Main debounces it to disk) and deleted on send.
 * Files arrive by paste or drag and drop (and the Attach picker in the
 * primary chat); Hold Alt+Space records a voice note, released to send, Esc
 * to cancel. The thread variant is buttonless; the keys and drops still
 * work there. A failed send keeps the text and its idempotency key, so a
 * retry never posts twice. An attached image shows a small local preview
 * in its chip (an object URL, released on remove, send and leave); other
 * files show their name.
 */
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import type { Attachment } from "../../shared/api-types";
import { newKey, unwrap, useAxe } from "../api";
import { useHud, useHudStore } from "../hud-store";
import { useRecorder, type Recording } from "../recorder";
import styles from "./composer.module.css";

type Pending = { id: string; name: string; status: "uploading" | "ready" | "failed"; att?: Attachment; error?: string; preview?: string };

/** A local preview for an image file; none for other files (or without a URL API). */
export function previewOf(f: File): string | undefined {
  if (!f.type.startsWith("image/") || typeof URL.createObjectURL !== "function") return undefined;
  return URL.createObjectURL(f);
}
const release = (list: Pending[]) => list.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));

/** One attachment in the composer: a thumbnail for an image, else its name. */
export function AttachmentChip({ file, onRemove }: { file: Pending; onRemove: () => void }) {
  return (
    <li className={styles.file} data-status={file.status} data-kind={file.preview ? "image" : "file"}>
      {file.preview && <img className={styles.thumb} src={file.preview} alt="" data-testid="attachment-thumb" />}
      <span className={styles.fileName}>{file.name}</span>
      {file.status !== "ready" && <span className={styles.fileStatus}>{file.status === "uploading" ? "Uploading…" : file.error}</span>}
      <button type="button" aria-label={`Remove ${file.name}`} onClick={onRemove}>
        ×
      </button>
    </li>
  );
}

export function Composer({ chatId, variant, placeholder }: { chatId: number; variant: "primary" | "thread"; placeholder: string }) {
  const api = useAxe();
  const start = useRecorder();
  const hud = useHudStore();
  const cancelled = useHud((s) => s.cancelRecording);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Pending[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [recording, setRecording] = useState(false);
  const rec = useRef<Recording | null>(null);
  const touched = useRef(false);
  const key = useRef<{ key: string; text: string } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // The previews alive now, released when the composer leaves.
  const live = useRef<Pending[]>([]);
  live.current = files;
  useEffect(() => () => release(live.current), []);

  // The saved draft, unless the user already typed.
  useEffect(() => {
    let live = true;
    touched.current = false;
    setText("");
    setFiles((p) => (release(p), []));
    setError("");
    key.current = null;
    void api.getDraft(chatId).then((d) => {
      if (live && !touched.current) setText(d);
    });
    return () => {
      live = false;
      // Leaving the chat drops a recording in progress.
      if (rec.current) {
        rec.current.cancel();
        rec.current = null;
        hud.getState().setRecording(false);
      }
    };
  }, [api, chatId, hud]);

  // Esc (the HUD's layer stack) cancelled the recording.
  useEffect(() => {
    if (!rec.current) return;
    rec.current.cancel();
    rec.current = null;
    setRecording(false);
    // Only on a new cancel count.
  }, [cancelled]);

  const change = (t: string) => {
    touched.current = true;
    setText(t);
    api.setDraft(chatId, t);
  };

  const upload = async (list: File[]) => {
    for (const f of list) {
      const id = newKey();
      setFiles((p) => [...p, { id, name: f.name || "pasted", status: "uploading", preview: previewOf(f) }]);
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const att = await unwrap(api.uploadBlob({ name: f.name || "pasted", mime: f.type || "application/octet-stream", bytes }));
        setFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "ready", att } : x)));
      } catch (e) {
        setFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "failed", error: e instanceof Error ? e.message : "Upload failed" } : x)));
      }
    }
  };

  const send = async (extra: Attachment[] = []) => {
    if (sending) return;
    const ready = files.filter((f) => f.status === "ready").map((f) => f.att!);
    const attachments = [...ready, ...extra];
    if (!text.trim() && !attachments.length) return;
    if (files.some((f) => f.status === "uploading")) return setError("Wait for the upload to finish");
    // The same text retried keeps its key: the server returns the first post.
    if (!key.current || key.current.text !== text || extra.length) key.current = { key: newKey(), text };
    setSending(true);
    setError("");
    try {
      await unwrap(api.sendMessage({ chatId, text, attachments, idempotencyKey: key.current.key }));
      key.current = null;
      touched.current = true;
      setText("");
      setFiles((p) => (release(p), []));
      api.setDraft(chatId, "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Not sent");
    } finally {
      setSending(false);
    }
  };

  const startVoice = async () => {
    if (rec.current || recording) return;
    setError("");
    setRecording(true);
    hud.getState().setRecording(true);
    try {
      rec.current = await start();
      if (!hud.getState().recording) {
        rec.current.cancel();
        rec.current = null;
        setRecording(false);
      }
    } catch (e) {
      rec.current = null;
      setRecording(false);
      hud.getState().setRecording(false);
      setError(e instanceof Error ? e.message : "No microphone");
    }
  };

  const stopVoice = async () => {
    const r = rec.current;
    rec.current = null;
    setRecording(false);
    hud.getState().setRecording(false);
    if (!r) return;
    try {
      const { bytes, mime } = await r.stop();
      const att = await unwrap(api.uploadBlob({ name: `voice-${Date.now()}.webm`, mime, bytes }));
      await send([att]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The voice note was not sent");
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.code === "Space" && e.altKey) {
      e.preventDefault();
      if (!e.repeat) void startVoice();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  const onKeyUp = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.code === "Space" && (rec.current || recording)) {
      e.preventDefault();
      void stopVoice();
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const list = [...e.clipboardData.files];
    if (list.length) {
      e.preventDefault();
      void upload(list);
    }
  };
  const onDrop = (e: DragEvent) => {
    const list = [...e.dataTransfer.files];
    if (!list.length) return;
    e.preventDefault();
    void upload(list);
  };

  // Grow with the text up to the cap.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  return (
    <div
      className={styles.composer}
      data-variant={variant}
      onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
      onDrop={onDrop}
    >
      {files.length > 0 && (
        <ul className={styles.files} aria-label="Attachments">
          {files.map((f) => (
            <AttachmentChip
              key={f.id}
              file={f}
              onRemove={() =>
                setFiles((p) => {
                  release(p.filter((x) => x.id === f.id));
                  return p.filter((x) => x.id !== f.id);
                })
              }
            />
          ))}
        </ul>
      )}
      {recording && (
        <p className={styles.recording} data-axe-layer="" data-hud-layer="" role="status">
          Recording… release Space to send, Esc to cancel
        </p>
      )}
      <div className={styles.row}>
        {variant === "primary" && (
          <>
            <button type="button" className={styles.tool} aria-label="Attach files" onClick={() => picker.current?.click()}>
              +
            </button>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                void upload([...(e.target.files ?? [])]);
                e.target.value = "";
              }}
            />
          </>
        )}
        <textarea
          ref={area}
          className={styles.input}
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={variant === "thread" ? "Reply in thread" : "Message"}
          data-composer={variant}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onPaste={onPaste}
        />
        {variant === "primary" && (
          <button
            type="button"
            className={styles.tool}
            aria-label={recording ? "Stop and send voice note" : "Record a voice note"}
            aria-pressed={recording}
            onClick={() => void (recording ? stopVoice() : startVoice())}
          >
            {recording ? "■" : "●"}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
    </div>
  );
}
