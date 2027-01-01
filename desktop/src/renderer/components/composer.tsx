/**
 * The composer. Enter sends, Shift+Enter is a newline, the draft is saved
 * per chat as it is typed (Main debounces it to disk) and deleted on send.
 * Files arrive by paste or drag and drop and by the Attach picker. Voice
 * input: the microphone button (or holding Alt+Space) records on this Mac.
 * With a model that can (`hasLiveText`), the words show after the typed text
 * while the user speaks; they are not in the draft, so never saved or sent.
 * Stop (Alt+Space again, or releasing the keys) puts the final text in the
 * field to edit; Send (Enter) waits for it and sends the message once, as
 * text; Cancel or Esc drops it (a transcription in progress is killed), as do
 * leaving the chat and closing the window. No final text: nothing is sent.
 * Before the first recording, voice input's speech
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
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { draftKey, filenameOfPastedText, gapBetween, heldBack, type LinkModifiers, LONG_PASTE_MIME, MAX_ATTACHMENTS, NO_SPEECH, type SendKey, sendKeyFor, titleOfPastedText, TOO_MANY_ATTACHMENTS, VOICE_STATE } from "@axe-os/client-core";
import type { Chat } from "../../shared/api-types";
import { MentionEditor, type MentionEditorHandle } from "./mention-editor";
import type { SerializedComposer } from "./mention-schema";
import {
  COMPOSER_PLACEHOLDER,
  DEFAULT_SLASH_COMMANDS,
  resolveSlashCommand,
  type SlashCommandContext,
  type SlashCommandRegistry,
} from "./slash-commands";
import { newKey, unwrap, useAxe } from "../api";
import {
  previewOf,
  releaseOwnedPreviews,
  useChatDraft,
  useDraftStore,
  useProfileId,
  type PendingAttachment,
} from "../draft-store";
import { useLinkDispatch } from "../canvas/link-context";
import { linkOptions } from "../link-router";
import { useHud, useHudStore } from "../hud-store";
import { LiveVoice } from "../live-voice";
import { useRecorder, type Recording } from "../recorder";
import { setVoicePrefs, voicePrefs } from "../voice-prefs";
import { hasLiveText, modelFor, modelLabel, PARAKEET, toOffer, type SttModel } from "../../shared/stt";
import { AUTO_STOP_MS, MIN_VOICE_MS, PCM_MIME } from "../../shared/voice";
import styles from "./composer.module.css";
import { ReplyChip } from "./reply-quote";
import { FirstUsePicker, MicButton, ModelOffer, VoiceMenu, VoiceStrip, voiceReady, type VoicePhase } from "./voice";
import { getLocalSttCached, setLocalSttCached } from "../stt";
import { TourContext } from "./tour";

export { previewOf };

/** A recording whose loudest moment stays under this level heard nothing. */
export const SILENT_LEVEL = 0.02;
export const MODEL_READY = "The speech model is ready: click the microphone or hold ⌥Space to dictate";
export const TOO_SHORT = "Too short to transcribe: hold for at least a second";
export const NO_SOUND = "No sound from the microphone: check it in the voice options or in System Settings > Privacy & Security > Microphone";
export const STOPS_SOON = "Voice input stops by itself in 30 seconds";
/** Single-line editor host is ~29px (21px line-height + 8px padding; inline pills fit the line box);
 *  two lines is >= 48px. Observing past 38px avoids thrash and catches wrapped text cleanly. */
const MULTILINE_HEIGHT_PX = 38;
const now = () => Date.now();

function micError(e: unknown) {
  if (e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "SecurityError"))
    return "Microphone access is off: allow Axe in System Settings > Privacy & Security > Microphone";
  return e instanceof Error ? e.message : "No microphone";
}

type Pending = PendingAttachment;

/** An attachment's right-click menu (link-menu.ts), once the server has it. */
const menuOf = (file: Pending, kind: "image" | "file") =>
  file.status === "ready" && file.att?.sha256 ? { "data-item": kind, "data-link": `blob:${file.att.sha256}`, "data-name": file.name } : {};

/** One attachment in the composer: an image pill opens its local preview; a long paste card can be moved back into the text field; other files show their name. */
export function AttachmentChip({
  file,
  onPreview,
  onRestore,
  onRetry,
  onRemove,
}: {
  file: Pending;
  onPreview?: (e: LinkModifiers) => void;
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
      <li className={styles.file} data-status={file.status} data-kind="text" {...menuOf(file, "file")}>
        <span className={styles.textIconBox} aria-hidden="true">
          <svg viewBox="0 0 16 16" className={styles.textIcon}>
            <path d="M5 2.5H3.5a1 1 0 0 0-1 1V5M11 2.5h1.5a1 1 0 0 1 1 1V5M5 13.5H3.5a1 1 0 0 1-1-1V11M11 13.5h1.5a1 1 0 0 0 1-1V11M5.5 6.5h5M5.5 9.5h3.5" />
          </svg>
        </span>
        <div className={styles.textBody}>
          {onPreview && file.status === "ready" && !!file.att?.sha256 ? (
            <button data-command="chat.write"
              type="button"
              className={styles.textTitleBtn}
              title={title}
              aria-label={`Open ${file.name}`}
              onClick={(e) => {
                e.preventDefault();
                onPreview(e);
              }}
            >
              <span className={styles.textTitle}>{title}</span>
            </button>
          ) : (
            <span className={styles.textTitle} title={title}>
              {title}
            </span>
          )}
          <div className={styles.textActions}>
            {onRestore && (
              <button data-command="chat.write" type="button" className={styles.restore} onClick={onRestore}>
                <span className={styles.restoreLabel}>Show in text field</span>
                <span aria-hidden="true">›</span>
              </button>
            )}
            {file.status === "uploading" && <span className={styles.fileStatus}>Uploading…</span>}
            {file.status === "failed" && (
              <>
                <span className={styles.fileStatus}>{file.error}</span>
                {onRetry && (
                  <button data-command="message.send" type="button" className={styles.retry} onClick={onRetry}>
                    Retry
                  </button>
                )}
              </>
            )}
          </div>
        </div>
        <button data-command="message.send" type="button" className={styles.remove} aria-label={`Remove ${title}`} onClick={onRemove}>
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
    <li className={styles.file} data-status={file.status} data-kind={isImage ? "image" : "file"} {...menuOf(file, isImage ? "image" : "file")}>
      {onPreview && (isImage || (file.status === "ready" && !!file.att?.sha256)) ? (
        <button data-command="message.send"
          type="button"
          className={styles.preview}
          aria-label={isImage ? `Preview ${file.name}` : `Open ${file.name}`}
          onClick={(e) => {
            e.preventDefault();
            e.currentTarget.focus();
            onPreview(e);
          }}
        >
          {body}
        </button>
      ) : (
        body
      )}
      {file.status === "failed" && onRetry && (
        <button data-command="message.send" data-control="attachment-retry" type="button" className={styles.retry} onClick={onRetry}>
          Retry
        </button>
      )}
      <button data-command="message.send" data-control="attachment-remove" type="button" className={styles.remove} aria-label={`Remove ${file.name}`} onClick={onRemove}>
        ×
      </button>
    </li>
  );
}

export function Composer({
  chatId,
  create,
  onCreated,
  onThreadStarted,
  me,
  variant,
  placeholder = COMPOSER_PLACEHOLDER,
  ariaLabel,
  ariaDescription,
  composerContext,
  chatKind,
  canThread = variant === "primary",
  slashCommands = DEFAULT_SLASH_COMMANDS,
}: {
  /** null: a draft thread, created by the first send (`create`). */
  chatId: number | null;
  create?: () => Promise<number>;
  onCreated?: (id: number) => void;
  onThreadStarted?: (thread: Chat) => void;
  me: string;
  variant: "primary" | "thread";
  placeholder?: string;
  ariaLabel?: string;
  ariaDescription?: string;
  composerContext?: string;
  chatKind?: string | null;
  canThread?: boolean;
  slashCommands?: SlashCommandRegistry;
}) {
  const api = useAxe();
  const links = useLinkDispatch();
  const startTour = useContext(TourContext);
  const recorder = useRecorder();
  const hud = useHudStore();
  const drafts = useDraftStore();
  const profileId = useProfileId();
  const contextKey = chatId !== null ? draftKey(profileId, me, chatId) : null;
  const activeContextRef = useRef<string | null>(contextKey);
  activeContextRef.current = contextKey;
  useEffect(() => () => { activeContextRef.current = "__unmounted__"; }, []);
  const shared = useChatDraft(contextKey);
  const cancelled = useHud((s) => s.cancelRecording);
  // A draft thread's composer takes focus as it opens (task 3826).
  const focusWanted = useHud((s) => chatId === null || s.composerFocus === chatId);
  const reply = useHud((s) => (chatId !== null && s.reply?.chat === chatId ? s.reply.message : null));
  const [text, setText] = useState("");
  const refsRef = useRef<string[]>([]);
  // Ephemeral local attachments/send state used only for draft threads (`chatId === null`).
  const [localFiles, setLocalFiles] = useState<Pending[]>([]);
  const [localSending, setLocalSending] = useState(false);
  const files = contextKey ? shared.files : localFiles;
  const sending = contextKey ? shared.sending : localSending;
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [voice, setVoiceState] = useState<VoicePhase | null>(null);
  /** The first-use picker is open: voice input's model is not on this Mac yet. */
  const [picking, setPicking] = useState(false);
  /** The default model is being offered to a user of another one. */
  const [offer, setOffer] = useState<{ from: string; model: SttModel } | null>(null);
  const voiceRef = useRef<VoicePhase | null>(null);
  const setVoice = (v: VoicePhase | null) => {
    voiceRef.current = v;
    setVoiceState(v);
    hud.getState().setRecording(!!v);
  };
  const rec = useRef<Recording | null>(null);
  const live = useRef<LiveVoice | null>(null);
  /** What the user is saying, shown after the typed text. */
  const [liveText, setLiveText] = useState("");
  /** Bumped on cancel and on leaving: a late transcript is dropped. */
  const voiceRun = useRef(0);
  const peak = useRef(0);
  const held = useRef(false);
  /** Ends voice input without a text: a transcription in progress is killed,
   * not just ignored, and a late one is dropped. */
  const dropVoice = useCallback(() => {
    voiceRun.current++;
    if (live.current) live.current.drop();
    else if (voiceRef.current?.phase === "transcribing") void api.cancelTranscribe();
    live.current = null;
    rec.current?.cancel();
    rec.current = null;
    voiceRef.current = null;
    setVoiceState(null);
    setLiveText("");
  }, [api]);
  /** Back to the field (caret at the end) once it shows again. */
  const refocus = useRef(false);
  useEffect(() => {
    const ed = editor.current;
    if (voice || !refocus.current || !ed) return;
    refocus.current = false;
    ed.focusEnd();
  }, [voice]);
  // Before paint, so the first key typed after the pick lands here.
  useLayoutEffect(() => {
    const ed = editor.current;
    if (!focusWanted || voice || !ed) return;
    if (chatId !== null) hud.getState().focusComposer(null);
    // No scroll: a thread pane may still be sliding in.
    ed.focus();
  }, [focusWanted, voice, hud, chatId]);
  const touched = useRef(false);
  const sourceId = useRef(newKey());
  const lastAppliedRev = useRef(0);
  const localKey = useRef<SendKey | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const [wrappedMultiline, setWrappedMultiline] = useState(false);
  const editor = useRef<MentionEditorHandle>(null);
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const host = rowRef.current?.querySelector<HTMLElement>("[data-composer-host]");
    if (!host) return;
    const sync = (height: number) => {
      // Words that change while the user speaks never make the box shrink.
      if (voiceRef.current) host.style.minHeight = `${Math.max(height, parseFloat(host.style.minHeight) || 0)}px`;
      const next = height > MULTILINE_HEIGHT_PX;
      setWrappedMultiline((prev) => (prev === next ? prev : next));
    };
    sync(host.getBoundingClientRect().height);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
      sync(height);
    });
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!voice) rowRef.current?.querySelector<HTMLElement>("[data-composer-host]")?.style.removeProperty("min-height");
  }, [voice]);

  const multiline = text.includes("\n") || wrappedMultiline;
  /** Bumped on ephemeral draft-thread unmount so late upload completions cannot race. */
  const localGen = useRef(0);
  /** Per-attachment latest upload attempt token for ephemeral draft threads (`chatId === null`). */
  const localAttempts = useRef(new Map<string, number>());
  // Ephemeral previews alive now (only for `chatId === null`), released on unmount.
  const liveLocal = useRef<Pending[]>([]);
  liveLocal.current = localFiles;
  useEffect(
    () => () => {
      localGen.current++;
      localAttempts.current.clear();
      releaseOwnedPreviews(liveLocal.current, hud);
    },
    [hud],
  );

  // Sync the saved draft (text + attachments) for `(profileId, me, chatId)`.
  useEffect(() => {
    let live = true;
    localGen.current++;
    localAttempts.current.clear();
    touched.current = false;
    refsRef.current = [];
    setText("");
    editor.current?.clear();
    setLocalFiles((p) => {
      releaseOwnedPreviews(p, hud);
      return [];
    });
    setError("");
    setNote("");
    localKey.current = null;
    if (contextKey && chatId !== null) {
      const existing = drafts.getState().entries[contextKey];
      if (existing?.initialized) {
        lastAppliedRev.current = existing.textRev;
        if (existing.textWire) {
          editor.current?.setDraft(existing.textWire);
          const ser = editor.current?.getSerialized();
          if (ser) {
            setText(ser.text);
            refsRef.current = ser.refs;
          }
        }
        if (existing.dirtyDisk) {
          drafts.getState().hydrateFromDisk(contextKey, profileId, "", api, chatId);
        }
      } else {
        lastAppliedRev.current = existing?.textRev ?? 0;
        void api.getDraft(chatId).then((d) => {
          drafts.getState().hydrateFromDisk(contextKey, profileId, d, api, chatId);
          const hydrated = drafts.getState().entries[contextKey];
          if (live && !touched.current && hydrated) {
            lastAppliedRev.current = hydrated.textRev;
            if (hydrated.textWire) {
              editor.current?.setDraft(hydrated.textWire);
              const ser = editor.current?.getSerialized();
              if (ser) {
                setText(ser.text);
                refsRef.current = ser.refs;
              }
            }
          }
        });
      }
    }
    return () => {
      live = false;
      // Leaving the chat drops a recording or a transcription in progress.
      if (voiceRef.current) {
        dropVoice();
        hud.getState().setRecording(false);
      }
    };
  }, [api, chatId, contextKey, drafts, dropVoice, hud, profileId]);

  // Keep editor in sync when another view clears (after send) or updates the same chat's draft.
  useEffect(() => {
    if (!contextKey) return;
    if (shared.textRev === lastAppliedRev.current) return;
    lastAppliedRev.current = shared.textRev;
    if (shared.lastTextSourceId === sourceId.current) return;
    if (shared.textWire) {
      editor.current?.setDraft(shared.textWire);
      const ser = editor.current?.getSerialized();
      if (ser) {
        setText(ser.text);
        refsRef.current = ser.refs;
      }
    } else {
      editor.current?.clear();
      setText("");
      refsRef.current = [];
    }
  }, [contextKey, shared.lastTextSourceId, shared.textRev, shared.textWire]);

  // Esc (the HUD's layer stack) cancelled voice input; the HUD already
  // cleared its flag.
  useEffect(() => {
    if (voiceRef.current) dropVoice();
    // Only on a new cancel count (the rest never changes).
  }, [cancelled, dropVoice]);

  // Closing the window hides it: the microphone never stays on behind it.
  useEffect(
    () =>
      api.onWindowClosed(() => {
        if (!voiceRef.current) return;
        dropVoice();
        hud.getState().setRecording(false);
      }),
    [api, hud, dropVoice],
  );

  const handleEditorChange = (ser: SerializedComposer, draftWire: string) => {
    touched.current = true;
    setNote("");
    setText(ser.text);
    refsRef.current = ser.refs;
    if (contextKey && chatId !== null) {
      drafts.getState().setText(contextKey, profileId, draftWire, api, chatId, sourceId.current);
      lastAppliedRev.current = drafts.getState().entries[contextKey]?.textRev ?? lastAppliedRev.current;
    }
  };

  const startLocalPayloadUpload = async (id: string, name: string, mime: string, bytes: Uint8Array) => {
    const cg = localGen.current;
    const attempt = (localAttempts.current.get(id) ?? 0) + 1;
    localAttempts.current.set(id, attempt);
    try {
      const att = await unwrap(api.uploadBlob({ name, mime, bytes }));
      if (cg !== localGen.current || localAttempts.current.get(id) !== attempt) return;
      setLocalFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "ready", att, error: undefined, retryPayload: undefined } : x)));
    } catch (e) {
      if (cg !== localGen.current || localAttempts.current.get(id) !== attempt) return;
      setLocalFiles((p) =>
        p.map((x) =>
          x.id === id
            ? {
                ...x,
                status: "failed",
                error: e instanceof Error ? e.message : "Upload failed",
                ...(x.pastedText ? {} : { retryPayload: { mime, bytes } }),
              }
            : x,
        ),
      );
    }
  };

  const attachLongPaste = (raw: string) => {
    setError("");
    setNote("");
    if (contextKey && chatId !== null) {
      drafts.getState().attachLongPaste(contextKey, profileId, raw, api, chatId);
      return;
    }
    const id = newKey();
    const title = titleOfPastedText(raw);
    const name = filenameOfPastedText(liveLocal.current.map((f) => f.name));
    const overLimit = liveLocal.current.filter((f) => f.status !== "failed").length >= MAX_ATTACHMENTS;
    if (overLimit) {
      setLocalFiles((p) => [...p, { id, name, status: "failed", error: TOO_MANY_ATTACHMENTS, pastedText: { raw, title } }]);
      return;
    }
    setLocalFiles((p) => [...p, { id, name, status: "uploading", pastedText: { raw, title } }]);
    void startLocalPayloadUpload(id, name, LONG_PASTE_MIME, new TextEncoder().encode(raw));
  };

  const retryAttachment = (f: Pending) => {
    setError("");
    if (contextKey && chatId !== null) {
      drafts.getState().retryAttachment(contextKey, profileId, f.id, api, chatId);
      return;
    }
    const payload = f.pastedText ? { mime: LONG_PASTE_MIME, bytes: new TextEncoder().encode(f.pastedText.raw) } : f.retryPayload;
    if (!payload) return;
    const overLimit = liveLocal.current.filter((x) => x.id !== f.id && x.status !== "failed").length >= MAX_ATTACHMENTS;
    if (overLimit) {
      setLocalFiles((p) => p.map((x) => (x.id === f.id ? { ...x, status: "failed", error: TOO_MANY_ATTACHMENTS } : x)));
      return;
    }
    setLocalFiles((p) => p.map((x) => (x.id === f.id ? { ...x, status: "uploading", error: undefined } : x)));
    void startLocalPayloadUpload(f.id, f.name, payload.mime, payload.bytes);
  };

  const restorePastedText = (f: Pending) => {
    if (!f.pastedText) return;
    setError("");
    if (contextKey && chatId !== null) {
      const raw = drafts.getState().restorePastedText(contextKey, profileId, f.id, api, chatId);
      if (raw !== null) editor.current?.insertPlainText(raw);
      return;
    }
    localAttempts.current.delete(f.id);
    setLocalFiles((p) => p.filter((x) => x.id !== f.id));
    editor.current?.insertPlainText(f.pastedText.raw);
  };

  const removeAttachment = (f: Pending) => {
    if (contextKey && chatId !== null) {
      drafts.getState().removeAttachment(contextKey, profileId, f.id, api, chatId, hud);
      return;
    }
    localAttempts.current.delete(f.id);
    setLocalFiles((p) => {
      releaseOwnedPreviews(p.filter((x) => x.id === f.id), hud);
      return p.filter((x) => x.id !== f.id);
    });
  };

  const upload = async (list: File[]) => {
    if (contextKey && chatId !== null) {
      await drafts.getState().uploadFiles(contextKey, profileId, list, api, chatId);
      return;
    }
    const cg = localGen.current;
    let activeCount = liveLocal.current.filter((f) => f.status !== "failed").length;
    for (const f of list) {
      const id = newKey();
      const name = f.name || "pasted";
      const image = f.type.startsWith("image/");
      const preview = previewOf(f);
      const previewOwned = Boolean(preview);
      if (activeCount >= MAX_ATTACHMENTS) {
        setLocalFiles((p) => [...p, { id, name, status: "failed", error: TOO_MANY_ATTACHMENTS, image, preview, previewOwned }]);
        continue;
      }
      activeCount++;
      setLocalFiles((p) => [...p, { id, name, status: "uploading", image, preview, previewOwned }]);
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (cg !== localGen.current) continue;
        await startLocalPayloadUpload(id, name, f.type || "application/octet-stream", bytes);
      } catch (e) {
        if (cg !== localGen.current) continue;
        setLocalFiles((p) => p.map((x) => (x.id === id ? { ...x, status: "failed", error: e instanceof Error ? e.message : "Upload failed" } : x)));
      }
    }
  };

  const slashContext: SlashCommandContext = {
    variant,
    chatKind,
    canThread,
    inThread: variant === "thread" || chatKind === "thread",
    canTour: variant === "primary" && startTour !== null,
  };

  const send = async () => {
    if (sending) return;
    const held = heldBack(files);
    if (held) return setError(held);
    const ready = files.filter((f) => f.status === "ready").map((f) => f.att!);
    const attachments = ready;
    const ser = editor.current?.getSerialized() ?? { text, refs: refsRef.current, mentions: [], mentionCount: 0 };
    const sendText = ser.text;
    const sendRefs = ser.refs;
    if (!sendText.trim() && !attachments.length) return;
    // Dispatch registered leading `/command` through the command registry so
    // Composer never branches on specific command names. Unknown commands and
    // normal text/code/URLs fall through to ordinary sendMessage unchanged.
    const matchedCommand = resolveSlashCommand(slashCommands, sendText);
    if (matchedCommand) {
      const avail = matchedCommand.descriptor.availability(slashContext);
      if (!avail.available) {
        setError(avail.reason);
        return;
      }
    }
    // The same text, reply and attachments retried keep their key: the server returns the first post.
    const replyTo = reply?.id;
    const atts = attachments.map((a) => a.sha256).join(",");
    let idempotencyKey: string;
    if (contextKey && chatId !== null) {
      if (drafts.getState().entries[contextKey]?.sending) return;
      idempotencyKey = drafts.getState().getOrCreateSendKey(contextKey, sendText, replyTo, atts);
      drafts.getState().setSending(contextKey, true);
    } else {
      localKey.current = sendKeyFor(localKey.current, sendText, replyTo, atts, newKey);
      idempotencyKey = localKey.current.key;
      setLocalSending(true);
    }
    setError("");
    setNote("");
    try {
      if (matchedCommand) {
        const outcome = await matchedCommand.descriptor.execute(
          {
            args: matchedCommand.parsed.args,
            refs: sendRefs,
            attachments,
            ...(replyTo !== undefined ? { replyTo } : {}),
            idempotencyKey,
          },
          {
            chatId,
            api,
            onThreadStarted,
            startTour,
            showNote: (m) => setNote(m),
            focusEditor: () => editor.current?.focus(),
            ensureCommandPrefix: (name) => editor.current?.ensureCommandPrefix(name),
          },
        );
        if (outcome.outcome === "needs_input") {
          if (activeContextRef.current === contextKey) setNote(outcome.note);
          return;
        }
        if (outcome.outcome === "unavailable") {
          if (activeContextRef.current === contextKey) setError(outcome.error);
          return;
        }
        if (replyTo && chatId !== null) hud.getState().replyTo(chatId, null);
        const stillHere = activeContextRef.current === contextKey;
        if (stillHere) {
          touched.current = true;
          refsRef.current = [];
          setText("");
          editor.current?.clear();
        }
        if (contextKey && chatId !== null) {
          drafts.getState().clearAfterSend(contextKey, profileId, api, chatId, hud);
          if (stillHere) lastAppliedRev.current = drafts.getState().entries[contextKey]?.textRev ?? lastAppliedRev.current;
        } else {
          localKey.current = null;
          localAttempts.current.clear();
          setLocalFiles((p) => (releaseOwnedPreviews(p, hud), []));
        }
        // Last: clearing the editor clears the note.
        if (stillHere && outcome.note) setNote(outcome.note);
        return;
      }
      const to = chatId ?? (await create!());
      await unwrap(
        api.hubAction({
          type: "sendMessage",
          chatId: to,
          text: sendText,
          ...(sendRefs.length ? { refs: sendRefs } : {}),
          attachments,
          idempotencyKey,
          ...(replyTo ? { replyTo } : {}),
        }),
      );
      if (replyTo) hud.getState().replyTo(to, null);
      const stillHere = activeContextRef.current === contextKey;
      if (stillHere) {
        touched.current = true;
        refsRef.current = [];
        setText("");
        editor.current?.clear();
      }
      if (contextKey && chatId !== null) {
        drafts.getState().clearAfterSend(contextKey, profileId, api, chatId, hud);
        if (stillHere) lastAppliedRev.current = drafts.getState().entries[contextKey]?.textRev ?? lastAppliedRev.current;
      } else if (stillHere) {
        localKey.current = null;
        localAttempts.current.clear();
        setLocalFiles((p) => (releaseOwnedPreviews(p, hud), []));
        onCreated?.(to);
      }
    } catch (e) {
      if (activeContextRef.current === contextKey) setError(e instanceof Error ? e.message : "Not sent");
    } finally {
      if (contextKey && chatId !== null) drafts.getState().setSending(contextKey, false);
      else setLocalSending(false);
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
    if (voiceRef.current || picking || offer) return;
    setError("");
    setNote("");
    if ((await modelReady()) === false) {
      held.current = false;
      return setPicking(true);
    }
    const stt = getLocalSttCached(api);
    const offered = stt && !voicePrefs().offerAnswered ? toOffer(stt, voicePrefs().language) : null;
    if (stt && offered) {
      held.current = false;
      return setOffer({ from: modelLabel(stt, stt.voiceModel), model: offered });
    }
    if (voiceRef.current) return;
    held.current = hold;
    peak.current = 0;
    const run = ++voiceRun.current;
    setVoice({ phase: "starting" });
    // The keys go on working: Enter sends, Esc cancels.
    editor.current?.focusEnd();
    // Before the microphone, which takes a moment to open: the model loads meanwhile.
    const l = stt && hasLiveText(modelFor(stt, voicePrefs().language)) ? new LiveVoice(api, setLiveText) : null;
    live.current = l;
    try {
      const r = await recorder.start({ deviceId: voicePrefs().deviceId ?? undefined, ...(l ? { onPcm: l.audio } : {}) });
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
      dropVoice();
      setVoice(null);
      setError(micError(e));
    }
  };

  const answerOffer = async (yes: boolean) => {
    if (!offer) return;
    setOffer(null);
    refocus.current = true;
    setVoicePrefs({ offerAnswered: true });
    if (!yes) return;
    const r = await api.installLocalStt(offer.model.id);
    if (r.ok) setNote(`Downloading ${offer.model.label}: voice input uses ${offer.from} until it is ready`);
    else setError(r.error);
  };

  const cancelVoice = () => {
    dropVoice();
    refocus.current = true;
    setVoice(null);
  };

  /** Puts dictated text after what is in the field. */
  const insertHeard = (heard: string) => {
    const cur = editor.current?.getSerialized().text ?? text;
    editor.current?.focusEnd();
    editor.current?.insertPlainText(gapBetween(cur, heard) + heard);
  };

  /** Stops the recording and puts its text in the field, then sends the
   * message if asked to (also while the text is still on its way). */
  const stopVoice = async (andSend = false) => {
    const v = voiceRef.current;
    if (v?.phase === "transcribing" && andSend) return setVoice({ ...v, send: true });
    const r = rec.current;
    if (v?.phase !== "recording" || !r) return;
    // The meter may not have sampled yet: read the level once more.
    v.level();
    if (now() - v.started < MIN_VOICE_MS) {
      cancelVoice();
      return setNote(TOO_SHORT);
    }
    rec.current = null;
    const run = voiceRun.current;
    refocus.current = true;
    setVoice({ phase: "transcribing", send: andSend });
    setNote("");
    const l = live.current;
    const over = () => {
      const send = voiceRef.current?.phase === "transcribing" && voiceRef.current.send;
      live.current = null;
      setLiveText("");
      setVoice(null);
      return send;
    };
    try {
      const { bytes, mime } = await r.stop();
      if (run !== voiceRun.current) return;
      if (peak.current < SILENT_LEVEL || bytes.byteLength === 0) {
        l?.drop();
        over();
        return setNote(NO_SOUND);
      }
      let heard = await l?.end();
      if (run !== voiceRun.current) return;
      if (!heard) {
        const { language } = voicePrefs();
        const stt = getLocalSttCached(api);
        const model = stt && modelFor(stt, language);
        const audio = model === PARAKEET ? { bytes: await recorder.pcm(bytes), mime: PCM_MIME } : { bytes, mime };
        if (run !== voiceRun.current) return;
        heard = await unwrap(api.transcribe({ ...audio, language, ...(model ? { model } : {}) }));
        if (run !== voiceRun.current) return;
      }
      const send = over();
      if (!heard.text) return setNote(NO_SPEECH);
      insertHeard(heard.text);
      if (send) await sendLatest.current();
    } catch (e) {
      if (run !== voiceRun.current) return;
      over();
      // What was on screen is better than nothing, but only the user sends it.
      if (l?.text) insertHeard(l.text);
      setError(e instanceof Error ? e.message : "Transcription failed");
    }
  };
  const sendLatest = useRef(send);
  sendLatest.current = send;

  // The engine takes at most five minutes: Stop is pressed for the user a
  // little before that (checked on the clock, so a sleep counts too).
  const stopLatest = useRef(stopVoice);
  stopLatest.current = stopVoice;
  const started = voice?.phase === "recording" ? voice.started : null;
  useEffect(() => {
    if (started === null) return;
    let told = false;
    const t = setInterval(() => {
      const left = AUTO_STOP_MS - (now() - started);
      if (left <= 0) return void stopLatest.current();
      if (left > 30_000 || told) return;
      told = true;
      setNote(STOPS_SOON);
    }, 500);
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
    // The field keeps the focus: the held key writes no spaces into it.
    const down = (e: globalThis.KeyboardEvent) => e.code === "Space" && e.repeat && e.preventDefault();
    window.addEventListener("keyup", up);
    window.addEventListener("keydown", down, true);
    return () => {
      window.removeEventListener("keyup", up);
      window.removeEventListener("keydown", down, true);
    };
  });

  const onDrop = (e: DragEvent) => {
    const list = [...e.dataTransfer.files];
    if (!list.length) return;
    e.preventDefault();
    void upload(list);
  };

  return (
    <div
      data-control="composer"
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
            editor.current?.focus();
          }}
        />
      )}
      {files.length > 0 && (
        <ul className={styles.files} aria-label="Attachments">
          {files.map((f) => (
            <AttachmentChip
              key={f.id}
              file={f}
              onPreview={(e) => {
                if (f.status === "ready" && f.att?.sha256 && links) {
                  void links.openLink(`blob:${f.att.sha256}`, {
                    name: f.name,
                    ...linkOptions(e),
                  });
                } else if (f.image || f.preview) {
                  hud.getState().setPreview({ kind: "local_image", src: f.preview ?? "", name: f.name, download: false });
                }
              }}
              onRestore={f.pastedText ? () => restorePastedText(f) : undefined}
              onRetry={f.pastedText || f.retryPayload ? () => retryAttachment(f) : undefined}
              onRemove={() => removeAttachment(f)}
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
      {offer && <ModelOffer from={offer.from} model={offer.model} onAnswer={(yes) => void answerOffer(yes)} />}
      <div
        ref={rowRef}
        className={styles.row}
        data-composer-row=""
        data-multiline={multiline ? "true" : undefined}
        data-voice={voice?.phase}
      >
        <button data-command="message.send" data-control="composer-attach" type="button" className={styles.tool} aria-label="Attach files" onClick={() => picker.current?.click()}>
          +
        </button>
        <input data-command="message.send"
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void upload([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <MentionEditor data-command="chat.write"
          ref={editor}
          variant={variant}
          chatId={chatId}
          liveText={voice ? liveText : ""}
          placeholder={voice ? VOICE_STATE[voice.phase] : placeholder}
          ariaLabel={ariaLabel ?? (variant === "thread" ? "Reply in thread" : "Message")}
          ariaDescription={ariaDescription}
          composerContext={composerContext}
          slashCommands={slashCommands}
          slashContext={slashContext}
          onSlashUnavailable={(reason) => setError(reason)}
          onChange={handleEditorChange}
          onSubmit={() => void (voiceRef.current ? stopVoice(true) : send())}
          onPasteFiles={(list) => void upload(list)}
          onLongPaste={attachLongPaste}
          onVoiceShortcut={() => void (voiceRef.current ? stopVoice() : startVoice(true))}
        />
        {voice ? (
          <VoiceStrip voice={voice} onCancel={cancelVoice} onStop={() => void stopVoice()} onSend={() => void stopVoice(true)} />
        ) : (
          <>
            <MicButton data-command="voice.record" onClick={() => void startVoice()} />
            <VoiceMenu onModelMissing={() => setPicking(true)} />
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
