/**
 * Bundled `axe.chat` preset (`canvas.component.v1`, Tier 1).
 *
 * Wraps the existing `<ChatSurface />` inside a canvas pane, preserving
 * existing owner chat/send capabilities unchanged. Subscribes to `chats.summary`
 * via `host.hub.subscribe` and inherits `LinkDispatchProvider(originPaneId)`
 * from `PaneBox` so links clicked inside the pane split from this pane.
 */
import { useEffect, useState } from "react";
import type { ChatsSummarySnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { chatTitle, ChatSurface } from "../../components/chat-surface";
import { useConnection } from "../../use-connection";
import { useWorkspaceStore } from "../../workspace-store";
import styles from "../canvas-workspace.module.css";

export function ChatPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const conn = useConnection();
  const workspace = useWorkspaceStore();
  const chatId = Number(pane.bindings.chatId ?? 0);
  const boundThreadId = typeof pane.bindings.threadId === "number" ? pane.bindings.threadId : null;
  const [threadId, setThreadId] = useState<number | null>(boundThreadId);
  const [threadDraft, setThreadDraft] = useState<number | null>(null);
  const [snap, setSnap] = useState<ChatsSummarySnapshot | null>(null);

  useEffect(() => {
    return host.hub.subscribe({ kind: "chats.summary" }, (s) => setSnap(s));
  }, [host]);

  const chats = snap?.chats ?? [];
  const chat = chats.find((c) => c.id === chatId) ?? null;
  const thread = threadId ? chats.find((c) => c.id === threadId) ?? null : null;

  useEffect(() => {
    if (!snap || snap.status === "loading" || snap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(`Chat #${chatId}`);
    } else if (snap.status === "error") {
      host.setReadiness("error", snap.error ?? "Failed to load chats");
      host.setTitle(`Chat #${chatId}`, { text: "Error", tone: "danger" });
    } else if (chat) {
      host.setReadiness("ready");
      host.setTitle(chatTitle(chat, conn.principal));
    } else {
      host.setReadiness("error", `Chat #${chatId} not found`);
      host.setTitle(`Chat #${chatId}`, { text: "Missing", tone: "warning" });
    }
  }, [host, snap, chat, chatId, conn.principal]);

  if (!snap || snap.status === "loading" || snap.status === "idle") {
    return <div className={styles.unsupported}>Loading chat #{chatId}…</div>;
  }
  if (!chat) {
    return <div className={styles.unsupported}>Chat #{chatId} is not available.</div>;
  }

  return (
    <ChatSurface
      chat={chat}
      thread={thread}
      draft={threadDraft}
      me={conn.principal}
      capabilities={conn.capabilities}
      onOpenThread={(t) => {
        setThreadId(t.id);
        setThreadDraft(null);
      }}
      onDraftThread={(root) => {
        setThreadId(null);
        setThreadDraft(root);
      }}
      onCloseThread={() => {
        setThreadId(null);
        setThreadDraft(null);
      }}
      onChat={(nextId) => {
        workspace.getState().configurePane(pane.paneId, {
          mode: "replace",
          bindings: { chatId: nextId },
        });
      }}
    />
  );
}
