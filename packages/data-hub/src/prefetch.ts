/**
 * Platform-free helpers for Wi-Fi prefetching of recent chats' newest messages,
 * referenced docs, and files up to 5 MB.
 */
import type { Chat, ChatMessage } from "@axe-os/api-types";

/** Maximum individual file size (bytes) eligible for Wi-Fi prefetching (5 MB). */
export const PREFETCH_MAX_FILE_BYTES = 5 * 1024 * 1024;

/** Maximum number of recent chats prefetched on Wi-Fi. */
export const PREFETCH_RECENT_CHATS = 10;

/** Maximum number of newest messages fetched per recent chat when prefetching. */
export const PREFETCH_CHAT_MESSAGES_LIMIT = 50;

/** Maximum number of referenced docs prefetched per pass. */
export const PREFETCH_MAX_DOCS = 20;

/** Maximum number of referenced files prefetched per pass. */
export const PREFETCH_MAX_FILES = 30;

/** Default idle delay (ms) after on-screen fetches settle before starting prefetch. */
export const DEFAULT_PREFETCH_DELAY_MS = 1_500;

export type PrefetchFileTarget = {
  sha256: string;
  name: string;
  size?: number;
};

export type PrefetchTargets = {
  docs: string[];
  files: PrefetchFileTarget[];
};

const DOC_REF_RE = /\bdoc:([A-Za-z0-9._/\-]+)/g;
const BLOB_REF_RE = /\bblob:([0-9a-f]{64})\b/gi;

/** Picks up to `limit` non-archived chats ordered by most recent activity. */
export function recentChatsForPrefetch(chats: readonly Chat[], limit = PREFETCH_RECENT_CHATS): Chat[] {
  return chats
    .filter((c) => !c.archived_at && c.kind !== "thread")
    .slice()
    .sort((a, b) => {
      const ta = a.updated_at ?? a.created_at ?? "";
      const tb = b.updated_at ?? b.created_at ?? "";
      if (ta !== tb) return tb.localeCompare(ta);
      return (b.last_message ?? 0) - (a.last_message ?? 0);
    })
    .slice(0, limit);
}

/**
 * Extracts unique doc paths and files (up to `maxFileBytes`) referenced in
 * `messages` (attachments, structured refs, and inline `doc:`/`blob:` refs).
 */
export function extractPrefetchTargets(
  messages: readonly ChatMessage[],
  maxFileBytes = PREFETCH_MAX_FILE_BYTES,
): PrefetchTargets {
  const docSet = new Set<string>();
  const fileMap = new Map<string, PrefetchFileTarget>();

  // Scan newest messages first so the most recent items win if capped.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (Array.isArray(m.attachments)) {
      for (const a of m.attachments) {
        const sha = a?.blob_sha256;
        if (!sha || typeof sha !== "string") continue;
        const size = typeof a.size_bytes === "number" ? a.size_bytes : undefined;
        if (size !== undefined && size > maxFileBytes) continue;
        if (!fileMap.has(sha)) {
          fileMap.set(sha, { sha256: sha, name: a.name || sha.slice(0, 12), size });
        }
      }
    }
    if (Array.isArray(m.refs)) {
      for (const r of m.refs) {
        if (typeof r !== "string") continue;
        if (r.startsWith("doc:") && r.length > 4) {
          docSet.add(r.slice(4));
        } else if (r.startsWith("blob:") && r.length === 69) {
          const sha = r.slice(5).toLowerCase();
          if (!fileMap.has(sha)) {
            fileMap.set(sha, { sha256: sha, name: sha.slice(0, 12) });
          }
        }
      }
    }
    if (typeof m.text === "string" && m.text.length > 0) {
      DOC_REF_RE.lastIndex = 0;
      for (let match = DOC_REF_RE.exec(m.text); match; match = DOC_REF_RE.exec(m.text)) {
        const path = match[1]!.replace(/[.,;:!?)]+$/, "");
        if (path) docSet.add(path);
      }
      BLOB_REF_RE.lastIndex = 0;
      for (let match = BLOB_REF_RE.exec(m.text); match; match = BLOB_REF_RE.exec(m.text)) {
        const sha = match[1]!.toLowerCase();
        if (!fileMap.has(sha)) {
          fileMap.set(sha, { sha256: sha, name: sha.slice(0, 12) });
        }
      }
    }
  }

  return {
    docs: [...docSet].slice(0, PREFETCH_MAX_DOCS),
    files: [...fileMap.values()].slice(0, PREFETCH_MAX_FILES),
  };
}
