/**
 * Shared per-(profile, principal, chat/thread) composer draft store.
 *
 * Keeps unsent draft text, attachments (ready, uploading, failed, and
 * long-pasted text), local image preview URLs, and retry/idempotency state
 * alive across chat/thread/view/profile navigation without leaking drafts
 * between contexts or revoking previews still owned by another view.
 *
 * Disk persistence (`api.getDraft` / `api.setDraft` -> Main `DraftStore` v2):
 * - Text, canonical mentions, and already-uploaded (`status === "ready"`)
 *   attachment refs (`sha256`, `name`, `mime`, `size`) are persisted to disk
 *   so they survive app refresh/restart.
 * - Unfinished uploads, failed raw `File` bytes, and local `blob:` object URLs
 *   stay in memory for the current renderer session only (never promised
 *   durable across process restart). On reload/restart, persisted image
 *   attachments preview via `api.blobUrl(att.sha256)`.
 */
import { createContext, useContext } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import type { Attachment } from "../shared/api-types";
import { decodeDraftWire, encodeDraftWire } from "../shared/draft";
import { DRAFT_WIRE_CAP, type AxeApi } from "../shared/ipc";
import { newKey, unwrap } from "./api";
import type { HudStore } from "./hud-store";
import {
  LONG_PASTE_MIME,
  MAX_ATTACHMENTS,
  encodeUtf8,
  filenameOfPastedText,
  titleOfPastedText,
} from "./components/long-paste";

export type PendingAttachment = {
  id: string;
  name: string;
  status: "uploading" | "ready" | "failed";
  att?: Attachment;
  error?: string;
  image?: boolean;
  preview?: string;
  /** True only for `URL.createObjectURL` previews that this store owns and must revoke. */
  previewOwned?: boolean;
  pastedText?: { raw: string; title: string };
  /** Raw bytes kept in memory while uploading or failed so Retry works for regular files too. */
  retryPayload?: { mime: string; bytes: Uint8Array };
};

export type SendKey = {
  key: string;
  text: string;
  reply?: number;
  atts: string;
};

export type ChatDraftEntry = {
  /** Latest text+mentions wire string (without attachments). */
  textWire: string;
  files: PendingAttachment[];
  /** True once hydrated from disk or modified in this session. */
  initialized: boolean;
  /** True once modified in this session (prevents late `getDraft` from clobbering). */
  touched: boolean;
  /** True if a ready-attachment change completed while another profile was active. */
  dirtyDisk: boolean;
  /** Preserved idempotency key across failed send / navigation so retry never posts twice. */
  sendKey: SendKey | null;
  /** Monotonic revision bumped on text updates and post-send clears. */
  textRev: number;
  /** Which composer instance produced the latest `textWire` (null for disk hydrate / send clear). */
  lastTextSourceId: string | null;
  /** Per-chat sending lock so two views of the same chat cannot double-send concurrently. */
  sending: boolean;
};

export const EMPTY_CHAT_DRAFT: ChatDraftEntry = Object.freeze({
  textWire: "",
  files: [],
  initialized: false,
  touched: false,
  dirtyDisk: false,
  sendKey: null,
  textRev: 0,
  lastTextSourceId: null,
  sending: false,
});

export function draftContextKey(profileId: string, principal: string, chatId: number): string {
  return `${profileId}\u0000${principal}\u0000${chatId}`;
}

/** A local preview for an image file; none for other files (or without a URL API). */
export function previewOf(f: File): string | undefined {
  if (!f.type.startsWith("image/") || typeof URL.createObjectURL !== "function") return undefined;
  return URL.createObjectURL(f);
}

/** Releases owned `blob:` previews and closes the Preview Modal if it is showing any of them. */
export function releaseOwnedPreviews(list: PendingAttachment[], hud?: HudStore): void {
  if (list.length === 0) return;
  if (hud) {
    const current = hud.getState().preview;
    if (
      current?.kind === "local_image" &&
      list.some((f) => (f.preview ? f.preview === current.src : f.image && !current.src && f.name === current.name))
    ) {
      hud.getState().setPreview(null);
    }
  }
  if (typeof URL.revokeObjectURL !== "function") return;
  for (const f of list) {
    if (f.preview && f.previewOwned) {
      URL.revokeObjectURL(f.preview);
    }
  }
}

/** What the text of a draft needs of the app. */
type DraftApi = Pick<AxeApi, "setDraft" | "blobUrl">;

export type DraftStoreState = {
  activeProfileId: string;
  entries: Record<string, ChatDraftEntry>;
  setActiveProfile(profileId: string): void;
  hydrateFromDisk(key: string, profileId: string, rawDiskWire: string, api: DraftApi, chatId: number): void;
  setText(key: string, profileId: string, textWire: string, api: DraftApi, chatId: number, sourceId: string): void;
  uploadFiles(key: string, profileId: string, list: File[], api: AxeApi, chatId: number): Promise<void>;
  attachLongPaste(key: string, profileId: string, raw: string, api: AxeApi, chatId: number): void;
  retryAttachment(key: string, profileId: string, id: string, api: AxeApi, chatId: number): void;
  removeAttachment(key: string, profileId: string, id: string, api: AxeApi, chatId: number, hud?: HudStore): void;
  restorePastedText(key: string, profileId: string, id: string, api: AxeApi, chatId: number): string | null;
  getOrCreateSendKey(key: string, text: string, reply: number | undefined, atts: string): string;
  setSending(key: string, sending: boolean): void;
  clearAfterSend(key: string, profileId: string, api: AxeApi, chatId: number, hud?: HudStore): void;
  dispose(): void;
};

export function createDraftStore(initialProfileId = "default") {
  /** Per-attachment latest upload attempt token; deleted on remove/restore/send. */
  const attempts = new Map<string, number>();

  return createStore<DraftStoreState>()((set, get) => {
    const entryOf = (key: string): ChatDraftEntry => get().entries[key] ?? EMPTY_CHAT_DRAFT;

    const patchEntry = (key: string, updater: (cur: ChatDraftEntry) => ChatDraftEntry) => {
      set((s) => {
        const cur = s.entries[key] ?? EMPTY_CHAT_DRAFT;
        const next = updater(cur);
        if (next === cur) return s;
        return { entries: { ...s.entries, [key]: next } };
      });
    };

    const persistEntry = (key: string, profileId: string, api: DraftApi, chatId: number) => {
      const state = get();
      const entry = state.entries[key] ?? EMPTY_CHAT_DRAFT;
      // Guard against cross-profile leakage: Main's setDraft keys by the active profile.
      if (state.activeProfileId !== profileId) {
        if (!entry.dirtyDisk) {
          patchEntry(key, (cur) => ({ ...cur, dirtyDisk: true }));
        }
        return;
      }
      const decoded = decodeDraftWire(entry.textWire);
      const readyAtts = entry.files.filter((f) => f.status === "ready" && f.att).map((f) => f.att!);
      const combined = encodeDraftWire({
        text: decoded.text,
        mentions: decoded.mentions,
        ...(readyAtts.length > 0 ? { attachments: readyAtts } : {}),
      });
      if (combined.length <= DRAFT_WIRE_CAP) {
        api.setDraft(chatId, combined);
      }
      if (entry.dirtyDisk) {
        patchEntry(key, (cur) => ({ ...cur, dirtyDisk: false }));
      }
    };

    const runUpload = async (
      key: string,
      profileId: string,
      id: string,
      name: string,
      mime: string,
      bytes: Uint8Array,
      api: AxeApi,
      chatId: number,
    ) => {
      const attempt = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, attempt);
      try {
        const att = await unwrap(api.uploadBlob({ name, mime, bytes }));
        if (attempts.get(id) !== attempt) return;
        const cur = entryOf(key);
        if (!cur.files.some((x) => x.id === id)) return;
        patchEntry(key, (e) => ({
          ...e,
          files: e.files.map((x) =>
            x.id === id ? { ...x, status: "ready", att, error: undefined, retryPayload: undefined } : x,
          ),
        }));
        persistEntry(key, profileId, api, chatId);
      } catch (err) {
        if (attempts.get(id) !== attempt) return;
        const cur = entryOf(key);
        if (!cur.files.some((x) => x.id === id)) return;
        const msg = err instanceof Error ? err.message : "Upload failed";
        patchEntry(key, (e) => ({
          ...e,
          files: e.files.map((x) =>
            x.id === id
              ? {
                  ...x,
                  status: "failed",
                  error: msg,
                  ...(x.pastedText ? {} : { retryPayload: { mime, bytes } }),
                }
              : x,
          ),
        }));
      }
    };

    return {
      activeProfileId: initialProfileId,
      entries: {},

      setActiveProfile(profileId: string) {
        set((s) => (s.activeProfileId === profileId ? s : { activeProfileId: profileId }));
      },

      hydrateFromDisk(key: string, profileId: string, rawDiskWire: string, api: DraftApi, chatId: number) {
        const cur = entryOf(key);
        if (cur.touched) {
          if (cur.dirtyDisk) {
            persistEntry(key, profileId, api, chatId);
          }
          return;
        }
        const decoded = decodeDraftWire(rawDiskWire);
        const textWire = encodeDraftWire({ text: decoded.text, mentions: decoded.mentions });
        const files: PendingAttachment[] = (decoded.attachments ?? []).map((att) => {
          const isImage = Boolean(att.mime?.startsWith("image/"));
          return {
            id: newKey(),
            name: att.name,
            status: "ready",
            att,
            image: isImage,
            preview: isImage ? api.blobUrl(att.sha256) : undefined,
            previewOwned: false,
          };
        });
        patchEntry(key, (e) => ({
          ...e,
          textWire,
          files,
          initialized: true,
          dirtyDisk: false,
          textRev: textWire ? e.textRev + 1 : e.textRev,
          lastTextSourceId: null,
        }));
      },

      setText(key: string, profileId: string, textWire: string, api: DraftApi, chatId: number, sourceId: string) {
        patchEntry(key, (e) => ({
          ...e,
          textWire,
          initialized: true,
          touched: true,
          textRev: e.textRev + 1,
          lastTextSourceId: sourceId,
        }));
        persistEntry(key, profileId, api, chatId);
      },

      async uploadFiles(key: string, profileId: string, list: File[], api: AxeApi, chatId: number) {
        let activeCount = entryOf(key).files.filter((f) => f.status !== "failed").length;
        for (const f of list) {
          const id = newKey();
          const name = f.name || "pasted";
          const image = f.type.startsWith("image/");
          const preview = previewOf(f);
          const previewOwned = Boolean(preview);
          if (activeCount >= MAX_ATTACHMENTS) {
            patchEntry(key, (e) => ({
              ...e,
              initialized: true,
              touched: true,
              files: [
                ...e.files,
                { id, name, status: "failed", error: `At most ${MAX_ATTACHMENTS} attachments`, image, preview, previewOwned },
              ],
            }));
            continue;
          }
          activeCount++;
          patchEntry(key, (e) => ({
            ...e,
            initialized: true,
            touched: true,
            files: [...e.files, { id, name, status: "uploading", image, preview, previewOwned }],
          }));
          try {
            const bytes = new Uint8Array(await f.arrayBuffer());
            const mime = f.type || "application/octet-stream";
            // If removed while reading bytes, do not start the upload.
            if (!entryOf(key).files.some((x) => x.id === id)) continue;
            await runUpload(key, profileId, id, name, mime, bytes, api, chatId);
          } catch (err) {
            if (!entryOf(key).files.some((x) => x.id === id)) continue;
            const msg = err instanceof Error ? err.message : "Upload failed";
            patchEntry(key, (e) => ({
              ...e,
              files: e.files.map((x) => (x.id === id ? { ...x, status: "failed", error: msg } : x)),
            }));
          }
        }
      },

      attachLongPaste(key: string, profileId: string, raw: string, api: AxeApi, chatId: number) {
        const cur = entryOf(key);
        const id = newKey();
        const title = titleOfPastedText(raw);
        const name = filenameOfPastedText(cur.files.map((f) => f.name));
        const overLimit = cur.files.filter((f) => f.status !== "failed").length >= MAX_ATTACHMENTS;
        if (overLimit) {
          patchEntry(key, (e) => ({
            ...e,
            initialized: true,
            touched: true,
            files: [
              ...e.files,
              { id, name, status: "failed", error: `At most ${MAX_ATTACHMENTS} attachments`, pastedText: { raw, title } },
            ],
          }));
          return;
        }
        patchEntry(key, (e) => ({
          ...e,
          initialized: true,
          touched: true,
          files: [...e.files, { id, name, status: "uploading", pastedText: { raw, title } }],
        }));
        void runUpload(key, profileId, id, name, LONG_PASTE_MIME, encodeUtf8(raw), api, chatId);
      },

      retryAttachment(key: string, profileId: string, id: string, api: AxeApi, chatId: number) {
        const cur = entryOf(key);
        const target = cur.files.find((x) => x.id === id);
        if (!target) return;
        const payload = target.pastedText
          ? { mime: LONG_PASTE_MIME, bytes: encodeUtf8(target.pastedText.raw) }
          : target.retryPayload;
        if (!payload) return;
        const overLimit = cur.files.filter((x) => x.id !== id && x.status !== "failed").length >= MAX_ATTACHMENTS;
        if (overLimit) {
          patchEntry(key, (e) => ({
            ...e,
            files: e.files.map((x) => (x.id === id ? { ...x, status: "failed", error: `At most ${MAX_ATTACHMENTS} attachments` } : x)),
          }));
          return;
        }
        patchEntry(key, (e) => ({
          ...e,
          files: e.files.map((x) => (x.id === id ? { ...x, status: "uploading", error: undefined } : x)),
        }));
        void runUpload(key, profileId, id, target.name, payload.mime, payload.bytes, api, chatId);
      },

      removeAttachment(key: string, profileId: string, id: string, api: AxeApi, chatId: number, hud?: HudStore) {
        attempts.delete(id);
        const cur = entryOf(key);
        const removed = cur.files.filter((x) => x.id === id);
        if (removed.length === 0) return;
        releaseOwnedPreviews(removed, hud);
        patchEntry(key, (e) => ({
          ...e,
          initialized: true,
          touched: true,
          files: e.files.filter((x) => x.id !== id),
        }));
        persistEntry(key, profileId, api, chatId);
      },

      restorePastedText(key: string, profileId: string, id: string, api: AxeApi, chatId: number): string | null {
        const cur = entryOf(key);
        const target = cur.files.find((x) => x.id === id);
        if (!target?.pastedText) return null;
        attempts.delete(id);
        patchEntry(key, (e) => ({
          ...e,
          initialized: true,
          touched: true,
          files: e.files.filter((x) => x.id !== id),
        }));
        persistEntry(key, profileId, api, chatId);
        return target.pastedText.raw;
      },

      getOrCreateSendKey(key: string, text: string, reply: number | undefined, atts: string): string {
        const cur = entryOf(key);
        if (cur.sendKey && cur.sendKey.text === text && cur.sendKey.reply === reply && cur.sendKey.atts === atts) {
          return cur.sendKey.key;
        }
        const nextKey: SendKey = { key: newKey(), text, reply, atts };
        patchEntry(key, (e) => ({ ...e, sendKey: nextKey }));
        return nextKey.key;
      },

      setSending(key: string, sending: boolean) {
        patchEntry(key, (e) => (e.sending === sending ? e : { ...e, sending }));
      },

      clearAfterSend(key: string, profileId: string, api: AxeApi, chatId: number, hud?: HudStore) {
        const cur = entryOf(key);
        for (const f of cur.files) attempts.delete(f.id);
        releaseOwnedPreviews(cur.files, hud);
        patchEntry(key, (e) => ({
          ...EMPTY_CHAT_DRAFT,
          initialized: true,
          touched: true,
          dirtyDisk: false,
          textRev: e.textRev + 1,
          lastTextSourceId: null,
        }));
        persistEntry(key, profileId, api, chatId);
      },

      dispose() {
        attempts.clear();
        const all = Object.values(get().entries).flatMap((e) => e.files);
        releaseOwnedPreviews(all);
        set({ entries: {} });
      },
    };
  });
}

export type DraftStoreApi = StoreApi<DraftStoreState>;
export const DraftContext = createContext<DraftStoreApi | null>(null);
export const ProfileIdContext = createContext<string>("default");

export function useDraftStore(): DraftStoreApi {
  const store = useContext(DraftContext);
  if (!store) throw new Error("no DraftContext");
  return store;
}

export function useChatDraft(key: string | null): ChatDraftEntry {
  const store = useDraftStore();
  return useStore(store, (s) => (key ? (s.entries[key] ?? EMPTY_CHAT_DRAFT) : EMPTY_CHAT_DRAFT));
}

export function useProfileId(): string {
  return useContext(ProfileIdContext);
}
