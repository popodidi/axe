import { portalWrite } from "./portal-write";
import { getJson } from "./store";
import { portalVersion } from "./version";

import type { CommentAnchor, CommentKind, CommentList, DocComment } from "@axe-os/ui/doc-comments";
export * from "@axe-os/ui/doc-comments";

// --- API (portal writes: crates/axe-server/src/server.rs `portal_write`) ---

const post = <T>(url: string, body: unknown) =>
  getJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

export function listComments(base: string, path: string, version?: string) {
  const q = new URLSearchParams({ path, state: "all" });
  if (version) q.set("version", version);
  return getJson<CommentList>(`${base}/api/docs/comments?${q}`);
}

export function addComment(
  base: string,
  path: string,
  version: string,
  kind: CommentKind,
  anchor: CommentAnchor,
  body: string,
) {
  return post<DocComment>(`${base}/api/docs/comments`, { path, version, kind, anchor, body });
}

export function commentAction(
  base: string,
  id: number,
  verb: "reply" | "resolve" | "reopen",
  text: string,
) {
  return post<DocComment>(
    `${base}/api/docs/comments/${id}/${verb}`,
    verb === "reply" ? { body: text } : { note: text || undefined },
  );
}

// Removes comment `id` with its whole thread, or only its reply `reply`
// (its author or the owner; the portal session is the owner).
export function removeComment(base: string, id: number, reply?: number) {
  return portalWrite<DocComment | { removed: number }>(base, "DELETE", `/api/docs/comments/${id}`, { reply });
}

// Ask a bot: one background wake from the portal (`via axe_control_plane
// <version>`).
export async function askBot(base: string, bot: string, note: string) {
  const version = await portalVersion(base);
  return post<{ wake: number; due_at: string }>(
    `${base}/api/bots/${encodeURIComponent(bot)}/wakes`,
    { now: true, note, client: "axe_control_plane", ...(version ? { client_version: version } : {}) },
  );
}
