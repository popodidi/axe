/**
 * The composer. Enter sends, Shift+Enter is a newline, the draft is saved
 * per chat as it is typed (Main debounces it to disk) and deleted on send.
 * Files arrive by paste or drag and drop and by the Attach picker. Voice
 * input never sends: the microphone button (or
 * holding Alt+Space) records, Done (or releasing the keys) transcribes the
 * recording on this Mac and puts the text in the field to edit, and the
 * user sends it as typed text; Cancel or Esc drops it (a transcription in
 * progress is killed). Before the first recording, voice input's speech
 * model must be on this Mac: when it is not, the first-use picker asks
 * which one to download (voice.tsx `FirstUsePicker`). A recording under a
 * second, or with no sound, is dropped before transcription. A thread's
 * composer is this same one (its files go into the thread). A failed send
 * keeps the text and its idempotency key, so a retry never posts twice. A
 * sent message shows from the send reply, not only from the chat socket. An
 * attached image shows a small local preview in its chip (an object URL,
 * released on remove, send and leave) and opens in the Quiet lightbox when
 * clicked; other files show their name.
 * Picking its chat (hud-store.ts `composerFocus`) focuses the field as soon
 * as it renders for that chat.
 *
 * A draft thread's composer (`chatId` null, task 3826) has no chat yet:
 * it takes focus as it opens, keeps no saved draft, and its first send
 * calls `create` for the thread, posts there, then `onCreated`. A failed
 * post keeps the text; its retry finds the same thread.
 *
 * A message's Reply makes the next send a reply to it: a chip above the
 * field reads "Replying to <name>" with the original's first line; × or
 * Esc cancels it, and a send clears it (a failed send keeps it).
 */
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import type { Attachment } from "../../shared/api-types";
import { TEXT_CAP } from "../../shared/ipc";
import { newKey, unwrap, useAxe } from "../api";
import { useHud, useHudStore } from "../hud-store";
import { useRecorder, type Recording } from "../recorder";
import { voicePrefs } from "../voice-prefs";
import { AUTO_STOP_MS, MIN_VOICE_MS } from "../../shared/voice";
import styles from "./composer.module.css";
import {
  LONG_PASTE_MIME,
  MAX_ATTACHMENTS,
  encodeUtf8,
  filenameOfPastedText,
  insertAtSelection,
  isLongPlainTextPaste,
  titleOfPastedText,
} from "./long-paste";
import { ReplyChip } from "./reply-quote";
import { FirstUsePicker, MicButton, VoiceMenu, VoiceStrip, voiceReady, type VoicePhase } from "./voice";
import { getLocalSttCached, setLocalSttCached } from "../stt";

/** A recording whose loudest moment stays under this level heard nothing. */
export const SILENT_LEVEL = 0.02;
export const MODEL_READY = "The speech model is ready: click the microphone or hold ⌥Space to dictate";
export const TOO_SHORT = "Too short to transcribe: hold for at least a second";
export const NO_SOUND = "No sound from the microphone: check it in the voice options or in System Settings > Privacy & Security > Microphone";
export const NO_SPEECH = "No speech heard: nothing was added";
const now = () => Date.now();
const bump = (run: { current: number }) => ++run.current;

function micError(e: unknown) {
  if (e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "SecurityError"))
    return "Microphone access is off: allow Axe Desktop in System Settings > Privacy & Security > Microphone";
  return e instanceof Error ? e.message : "No microphone";
}

type Pending = {
  id: string;
  name: string;
  status: "uploading" | "ready" | "failed";
  att?: Attachment;
  error?: string;
  image?: boolean;
  preview?: string;
  pastedText?: { raw: string; title: string };
};

/** A local preview for an image file; none for other files (or without a URL API). */
export function previewOf(f: File): string | undefined {
  if (!f.type.startsWith("image/") || typeof URL.createObjectURL !== "function") return undefined;
  return URL.createObjectURL(f);
}
const release = (list: Pending[]) => list.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));

/** One attachment in the composer: an image pill opens its local preview; a long paste card can be moved back into the text field; other files show their name. */
export function AttachmentChip({
  file,
  onPreview,
  onRestore,
  onRetry,
  onRemove,
}: {
  file: Pending;
  onPreview?: () => void;
  onRestore?: () => void;
  onRetry?: () => void;
  onRemove: () => void;
}) {
  const isImage = !!(file.image || file.preview);
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const thumbFailed = !!(file.preview && failedPreview === file.preview);
  if (file.pastedText) {
    const { title } = file.pastedText;
    return (
      <li className={styles.file} data-status={file.status} data-kind="text">
        <span className={styles.textIconBox} aria-hidden="true">
          <svg viewBox="0 0 16 16" className={styles.textIcon}>
            <path d="M5 2.5H3.5a1 1 0 0 0-1 1V5M11 2.5h1.5a1 1 0 0 1 1 1V5M5 13.5H3.5a1 1 0 0 1-1-1V11M11 13.5h1.5a1 1 0 0 0 1-1V11M5.5 6.5h5M5.5 9.5h3.5" />
          </svg>
        </span>
        <div className={styles.textBody}>
          <span className={styles.textTitle} title={title}>
            {title}
          </span>
          <div className={styles.textActions}>
            {onRestore && (
              <button type="button" className={styles.restore} onClick={onRestore}>
                <span className={styles.restoreLabel}>Show in text field</span>
                <span aria-hidden="true">›</span>
              </button>
            )}
            {file.status === "uploading" && <span className={styles.fileStatus}>Uploading…</span>}
            {file.status === "failed" && (
              <>
                <span className={styles.fileStatus}>{file.error}</span>
                {onRetry && (
                  <button type="button" className={styles.retry} onClick={onRetry}>
                    Retry
                  </button>
                )}
              </>
            )}
          </div>
        </div>
        <button type="button" className={styles.remove} aria-label={`Remove ${title}`} onClick={onRemove}>
          ×
        </button>
      </li>
    );
  }
  const body = (
    <>
      {file.preview && !thumbFailed ? (
        <img
          className={styles.thumb}
          src={file.preview}
          alt=""
          data-testid="attachment-thumb"
          onError={() => setFailedPreview(file.preview ?? null)}
        />
      ) : isImage ? (
        <span className={styles.thumbFallback} aria-hidden="true" data-testid="attachment-thumb-fallback" />
      ) : null}
      <span className={styles.fileName}>{file.name}</span>
      {file.status !== "ready" && <span className={styles.fileStatus}>{file.status === "uploading" ? "Uploading…" : file.error}</span>}
    </>
  );
  return (
    <li className={styles.file} data-status={file.status} data-kind={isImage ? "image" : "file"}>
      {isImage && onPreview ? (
        <button
          type="button"
          className={styles.preview}
          aria-label={`Preview ${file.name}`}
          onClick={(e) => {
            e.currentTarget.focus();
            onPreview();
          }}
        >
          {body}
        </button>
      ) : (
        body
      )}
      <button type="button" className={styles.remove} aria-label={`Remove ${file.name}`} onClick={onRemove}>
        ×
      </button>
    </li>
  );
}

export function Composer({
  chatId,
  create,
  onCreated,
  me,
  variant,
  placeholder,
}: {
  /** null: a draft thread, created by the first send (`create`). */
  chatId: number | null;
  create?: () => Promise<number>;
  onCreated?: (id: number) => void;
  me: string;
  variant: "primary" | "thread";
  placeholder: string;
}) {
  const api = useAxe();
  const recorder = useRecorder();
  const hud = useHudStore();
  const cancelled = useHud((s) => s.cancelRecording);
  // A draft thread's composer takes focus as it opens (task 3826).
  const focusWanted = useHud((s) => chatId === null || s.composerFocus === chatId);
  const reply = useHud((s) => (chatId !== null && s.reply?.chat === chatId ? s.reply.message : null));
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Pending[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [voice, setVoiceState] = useState<VoicePhase | null>(null);
  /** The first-use picker is open: voice input's model is not on this Mac yet. */
  const [picking, setPicking] = useState(false);
  const voiceRef = useRef<VoicePhase | null>(null);
  const setVoice = (v: VoicePhase | null) => {
    voiceRef.current = v;
    setVoiceState(v);
    hud.getState().setRecording(!!v);
  };
  const rec = useRef<Recording | null>(null);
  /** Bumped on cancel and on leaving: a late transcript is dropped. */
  const voiceRun = useRef(0);
  const peak = useRef(0);
  const held = useRef(false);
  /** Back to the field (caret at the end) once it shows again. */
  const refocus = useRef(false);
  useEffect(() => {
    const el = area.current;
    if (voice || !refocus.current || !el) return;
    refocus.current = false;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [voice]);
  // Before paint, so the first key typed after the pick lands here.
  useLayoutEffect(() => {
    const el = area.current;
    if (!focusWanted || voice || !el) return;
    if (chatId !== null) hud.getState().focusComposer(null);
    // No scroll: a thread pane may still be sliding in.
    el.focus({ preventScroll: true });
  }, [focusWanted, voice, hud, chatId]);
  const touched = useRef(false);
  const key = useRef<{ key: string; text: string; reply?: number; atts: string } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  /** Bumped on chat switch/unmount so late upload completions cannot race. */
  const chatGen = useRef(0);
  /** Per-attachment latest upload attempt token; deleted on remove/restore. */
  const attempts = useRef(new Map<string, number>());
  /** Target caret position after restoring a long pasted text card into the field. */
  const pendingCaret = useRef<number | null>(null);
  const [caretTick, setCaretTick] = useState(0);
  useLayoutEffect(() => {
    const pos = pendingCaret.current;
    const el = area.current;
    if (pos === null || !el) return;
    pendingCaret.current = null;
    el.focus();
    el.setSelectionRange(pos, pos);
  }, [text, caretTick]);
  // The previews alive now, released when the composer leaves.
  const live = useRef<Pending[]>([]);
  live.current = files;
  const releaseFiles = (list: Pending[]) => {
    const current = hud.getState().lightbox;
    if (current && list.some((f) => (f.preview ? f.preview === current.src : f.image && !current.src && f.name === current.name))) {
      hud.getState().setLightbox(null);
    }
    release(list);
  };
  useEffect(
    () => () => {
      chatGen.current++;
      attempts.current.clear();
      const current = hud.getState().lightbox;
      if (current && live.current.some((f) => (f.preview ? f.preview === current.src : f.image && !current.src && f.name === current.name))) {
        hud.getState().setLightbox(null);
      }
      release(live.current);
    },
    [hud],
  );

  // The saved draft, unless the user already typed.
  useEffect(() => {
    let live = true;
    chatGen.current++;
    attempts.current.clear();
    pendingCaret.current = null;
    touched.current = false;
    setText("");
    setFiles((p) => {
      const current = hud.getState().lightbox;
      if (current && p.some((f) => (f.preview ? f.preview === current.src : f.image && !current.src && f.name === current.name))) {
        hud.getState().setLightbox(null);
      }
      release(p);
      return [];
    });
    setError("");
    key.current = null;
    if (chatId !== null)
      void api.getDraft(chatId).then((d) => {
        if (live && !touched.current) setText(d);
      });
    return () => {
      live = false;
      // Leaving the chat drops a recording or a transcription in progress.
      bump(voiceRun);
      rec.current?.cancel();
      rec.current = null;
      if (voiceRef.current) {
        voiceRef.current = null;
        setVoiceState(null);
        hud.getState().setRecording(false);
      }
    };
  }, [api, chatId, hud]);

  // Esc (the HUD's layer stack) cancelled voice input; the HUD already
  // cleared its flag.
  useEffect(() => {
    if (!voiceRef.current) return;
    if (voiceRef.current.phase === "transcribing") void api.cancelTranscribe();
    voiceRun.current++;
    rec.current?.cancel();
    rec.current = null;
    voiceRef.current = null;
    setVoiceState(null);
    // Only on a new cancel count (the api never changes).
  }, [cancelled, api]);

  const change = (t: string) => {
    touched.current = true;
    setNote("");
    setText(t);
    if (chatId !== null && t.length <= TEXT_CAP) api.setDraft(chatId, t);
  };

  const startTextUpload = async (id: string, name: string, raw: string) => {
    const cg = chatGen.current;
    const attempt = (attempts.current.get(id) ?? 0) + 1;
    attempts.current.set(id, attempt);
    try {
      const bytes = encodeUtf8(raw);
      const att = await unwrap(api.uploadBlob({ name, mime: LONG_PASTE_MIME, bytes }));
      if (cg !== chatGen.current || attempts.current.get(id) !== attempt) return;
      setFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "ready", att, error: undefined } : x)));
    } catch (e) {
      if (cg !== chatGen.current || attempts.current.get(id) !== attempt) return;
      setFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "failed", error: e instanceof Error ? e.message : "Upload failed" } : x)));
    }
  };

  const attachLongPaste = (raw: string) => {
    setError("");
    setNote("");
    const id = newKey();
    const title = titleOfPastedText(raw);
    const name = filenameOfPastedText(live.current.map((f) => f.name));
    const overLimit = live.current.filter((f) => f.status !== "failed").length >= MAX_ATTACHMENTS;
    if (overLimit) {
      setFiles((p) => [...p, { id, name, status: "failed", error: `At most ${MAX_ATTACHMENTS} attachments`, pastedText: { raw, title } }]);
      return;
    }
    setFiles((p) => [...p, { id, name, status: "uploading", pastedText: { raw, title } }]);
    void startTextUpload(id, name, raw);
  };

  const retryTextUpload = (f: Pending) => {
    if (!f.pastedText) return;
    setError("");
    const overLimit = live.current.filter((x) => x.id !== f.id && x.status !== "failed").length >= MAX_ATTACHMENTS;
    if (overLimit) {
      setFiles((p) => p.map((x) => (x.id === f.id ? { ...x, status: "failed", error: `At most ${MAX_ATTACHMENTS} attachments` } : x)));
      return;
    }
    setFiles((p) => p.map((x) => (x.id === f.id ? { ...x, status: "uploading", error: undefined } : x)));
    void startTextUpload(f.id, f.name, f.pastedText.raw);
  };

  const restorePastedText = (f: Pending) => {
    if (!f.pastedText) return;
    const el = area.current;
    const cur = el?.value ?? text;
    const start = el?.selectionStart ?? cur.length;
    const end = el?.selectionEnd ?? start;
    const { text: nextText, caret } = insertAtSelection(cur, f.pastedText.raw, start, end);
    attempts.current.delete(f.id);
    setFiles((p) => p.filter((x) => x.id !== f.id));
    setError("");
    pendingCaret.current = caret;
    setCaretTick((n) => n + 1);
    change(nextText);
  };

  const upload = async (list: File[]) => {
    const cg = chatGen.current;
    let activeCount = live.current.filter((f) => f.status !== "failed").length;
    for (const f of list) {
      const id = newKey();
      const name = f.name || "pasted";
      if (activeCount >= MAX_ATTACHMENTS) {
        setFiles((p) => [...p, { id, name, status: "failed", error: `At most ${MAX_ATTACHMENTS} attachments`, image: f.type.startsWith("image/"), preview: previewOf(f) }]);
        continue;
      }
      activeCount++;
      const attempt = (attempts.current.get(id) ?? 0) + 1;
      attempts.current.set(id, attempt);
      setFiles((p) => [...p, { id, name, status: "uploading", image: f.type.startsWith("image/"), preview: previewOf(f) }]);
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const att = await unwrap(api.uploadBlob({ name, mime: f.type || "application/octet-stream", bytes }));
        if (cg !== chatGen.current || attempts.current.get(id) !== attempt) continue;
        setFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "ready", att } : x)));
      } catch (e) {
        if (cg !== chatGen.current || attempts.current.get(id) !== attempt) continue;
        setFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "failed", error: e instanceof Error ? e.message : "Upload failed" } : x)));
      }
    }
  };

  const send = async () => {
    if (sending) return;
    if (files.some((f) => f.status === "uploading")) return setError("Wait for the upload to finish");
    if (files.some((f) => f.status === "failed")) return setError("Remove or retry failed attachments before sending");
    const ready = files.filter((f) => f.status === "ready").map((f) => f.att!);
    const attachments = ready;
    if (!text.trim() && !attachments.length) return;
    // The same text, reply and attachments retried keep their key: the server returns the first post.
    const replyTo = reply?.id;
    const atts = attachments.map((a) => a.sha256).join(",");
    if (!key.current || key.current.text !== text || key.current.reply !== replyTo || key.current.atts !== atts) {
      key.current = { key: newKey(), text, reply: replyTo, atts };
    }
    setSending(true);
    setError("");
    try {
      const to = chatId ?? (await create!());
      await unwrap(api.hubAction({ type: "sendMessage", chatId: to, text, attachments, idempotencyKey: key.current.key, ...(replyTo ? { replyTo } : {}) }));
      key.current = null;
      attempts.current.clear();
      if (replyTo) hud.getState().replyTo(to, null);
      touched.current = true;
      setText("");
      setFiles((p) => (releaseFiles(p), []));
      if (chatId !== null) api.setDraft(chatId, "");
      else onCreated?.(to);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Not sent");
    } finally {
      setSending(false);
    }
  };

  /** Whether voice input's model is on this Mac (asks Main when not known
   * to be; `null`: it cannot tell, so record and let Main answer). */
  const modelReady = async () => {
    if (voiceReady(getLocalSttCached(api))) return true;
    const r = await api.getLocalStt();
    if (!r.ok) return null;
    setLocalSttCached(api, r.value);
    return voiceReady(r.value);
  };

  const startVoice = async (hold = false) => {
    if (voiceRef.current || picking) return;
    setError("");
    setNote("");
    if ((await modelReady()) === false) {
      held.current = false;
      return setPicking(true);
    }
    if (voiceRef.current) return;
    held.current = hold;
    peak.current = 0;
    const run = ++voiceRun.current;
    setVoice({ phase: "starting" });
    try {
      const r = await recorder.start({ deviceId: voicePrefs().deviceId ?? undefined });
      if (run !== voiceRun.current) return r.cancel();
      rec.current = r;
      if (r.fellBack) setNote("The chosen microphone is not connected: recording from the system default");
      const level = () => {
        const l = r.level();
        peak.current = Math.max(peak.current, l);
        return l;
      };
      setVoice({ phase: "recording", started: now(), level });
    } catch (e) {
      if (run !== voiceRun.current) return;
      setVoice(null);
      setError(micError(e));
    }
  };

  const cancelVoice = () => {
    // A transcription in progress is killed, not just ignored.
    if (voiceRef.current?.phase === "transcribing") void api.cancelTranscribe();
    voiceRun.current++;
    rec.current?.cancel();
    rec.current = null;
    refocus.current = true;
    setVoice(null);
  };

  /** Stops the recording and puts its transcript in the field; sends nothing. */
  const stopVoice = async () => {
    const v = voiceRef.current;
    const r = rec.current;
    if (v?.phase !== "recording" || !r) return;
    rec.current = null;
    const run = voiceRun.current;
    // The meter may not have sampled yet: read the level once more.
    v.level();
    if (now() - v.started < MIN_VOICE_MS) {
      r.cancel();
      refocus.current = true;
      setVoice(null);
      return setNote(TOO_SHORT);
    }
    refocus.current = true;
    setVoice({ phase: "transcribing", since: now() });
    try {
      const { bytes, mime } = await r.stop();
      if (run !== voiceRun.current) return;
      if (peak.current < SILENT_LEVEL || bytes.byteLength === 0) {
        setVoice(null);
        return setNote(NO_SOUND);
      }
      const heard = await unwrap(api.transcribe({ bytes, mime, language: voicePrefs().language }));
      if (run !== voiceRun.current) return;
      setVoice(null);
      if (!heard.text) setNote(NO_SPEECH);
      else {
        const cur = area.current?.value ?? text;
        change(cur && !/\s$/.test(cur) ? `${cur} ${heard.text}` : cur + heard.text);
      }
    } catch (e) {
      if (run !== voiceRun.current) return;
      setVoice(null);
      setError(e instanceof Error ? e.message : "Transcription failed");
    }
  };

  // The engine takes at most five minutes: Done is pressed for the user a
  // little before that (checked on the clock, so a sleep counts too).
  const stopLatest = useRef(stopVoice);
  stopLatest.current = stopVoice;
  const started = voice?.phase === "recording" ? voice.started : null;
  useEffect(() => {
    if (started === null) return;
    const t = setInterval(() => now() - started >= AUTO_STOP_MS && void stopLatest.current(), 500);
    return () => clearInterval(t);
  }, [started]);

  // Releasing Alt+Space after holding it stops the recording.
  useEffect(() => {
    if (!voice || !held.current) return;
    const up = (e: globalThis.KeyboardEvent) => {
      if (e.code !== "Space") return;
      e.preventDefault();
      held.current = false;
      // Let go before the microphone even started: too short.
      if (voiceRef.current?.phase === "starting") return cancelVoice(), setNote(TOO_SHORT);
      void stopVoice();
    };
    window.addEventListener("keyup", up);
    return () => window.removeEventListener("keyup", up);
  });

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.code === "Space" && e.altKey) {
      e.preventDefault();
      if (!e.repeat) void startVoice(true);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const list = [...e.clipboardData.files];
    if (list.length) {
      e.preventDefault();
      void upload(list);
      return;
    }
    const raw = e.clipboardData.getData("text/plain");
    if (isLongPlainTextPaste(raw)) {
      e.preventDefault();
      attachLongPaste(raw);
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
      {reply && (
        <ReplyChip
          original={reply}
          me={me}
          onCancel={() => {
            if (chatId !== null) hud.getState().replyTo(chatId, null);
            area.current?.focus();
          }}
        />
      )}
      {files.length > 0 && (
        <ul className={styles.files} aria-label="Attachments">
          {files.map((f) => (
            <AttachmentChip
              key={f.id}
              file={f}
              onPreview={() => hud.getState().setLightbox({ src: f.preview ?? "", name: f.name, download: false })}
              onRestore={f.pastedText ? () => restorePastedText(f) : undefined}
              onRetry={f.pastedText ? () => retryTextUpload(f) : undefined}
              onRemove={() => {
                attempts.current.delete(f.id);
                setFiles((p) => {
                  releaseFiles(p.filter((x) => x.id === f.id));
                  return p.filter((x) => x.id !== f.id);
                });
              }}
            />
          ))}
        </ul>
      )}
      {picking && (
        <FirstUsePicker
          onClose={(ready) => {
            setPicking(false);
            refocus.current = true;
            if (ready) setNote(MODEL_READY);
          }}
        />
      )}
      <div className={styles.row} data-voice={voice?.phase}>
        {voice && <VoiceStrip voice={voice} now={now} onCancel={cancelVoice} onDone={() => void stopVoice()} />}
        {!voice && (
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
          hidden={!!voice}
          className={styles.input}
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={variant === "thread" ? "Reply in thread" : "Message"}
          data-composer={variant}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        {!voice && (
          <>
            <MicButton onClick={() => void startVoice()} />
            <VoiceMenu />
          </>
        )}
      </div>
      {note && !error && (
        <p role="status" className={styles.note}>
          {note}
        </p>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
    </div>
  );
}
