/**
 * Shared Inbox action controller for the phone: optimistic archive with 5-second Undo,
 * mark read/unread, unarchive (Move back), and visible error/offline feedback whenever
 * the server refuses or the device is offline.
 */
import type { InboxArchived } from "@axe-os/api-types";
import {
  dropInboxUndo,
  INBOX_UNDO_TOAST_MS,
  popInboxUndo,
  pushInboxUndo,
  type InboxUndoEntry,
} from "@axe-os/client-core";
import { colors, controlHeight, radius } from "@axe-os/tokens";
import { useSyncExternalStore } from "react";
import { Platform, Pressable, StyleSheet, Vibration, View } from "react-native";
import { act } from "./hooks";
import { session } from "./session";
import { GUTTER, useTheme } from "./theme";
import { T } from "./ui/text";

const NOTICE_MS = 4500;

export type InboxFeedbackState = {
  undo: { id: number; group: string; title: string } | null;
  notice: { id: number; message: string } | null;
};

let nextId = 1;
let undoStack: InboxUndoEntry[] = [];
let state: InboxFeedbackState = { undo: null, notice: null };
let undoTimer: ReturnType<typeof setTimeout> | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function setState(next: InboxFeedbackState) {
  state = next;
  emit();
}

function clearUndoTimer() {
  if (undoTimer) {
    clearTimeout(undoTimer);
    undoTimer = null;
  }
}

function clearNoticeTimer() {
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
}

function isOfflineNow(): boolean {
  const s = session.getState();
  return s.conn.status === "offline" || s.sync.phase === "offline";
}

function failureMessage(verb: string, error?: string): string {
  if (isOfflineNow()) return `Offline — could not ${verb}`;
  const clean = (error ?? "").trim();
  if (!clean) return `Could not ${verb}`;
  return `Could not ${verb}: ${clean}`;
}

/** Subtle haptic tick on Android; avoids the harsh 400 ms iOS Vibration buzz. */
export function tickHaptic() {
  if (Platform.OS === "android") {
    try {
      Vibration.vibrate(10);
    } catch {
      // Ignore if vibration is unavailable.
    }
  }
}

function showNotice(message: string) {
  clearNoticeTimer();
  const id = nextId++;
  setState({ undo: state.undo, notice: { id, message } });
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    if (state.notice?.id === id) {
      setState({ undo: state.undo, notice: null });
    }
  }, NOTICE_MS);
}

export const inboxActions = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getState(): InboxFeedbackState {
    return state;
  },

  dismissUndo() {
    clearUndoTimer();
    if (state.undo) setState({ undo: null, notice: state.notice });
  },

  dismissNotice() {
    clearNoticeTimer();
    if (state.notice) setState({ undo: state.undo, notice: null });
  },

  /** Archives a group optimistically, shows a 5-second Undo bar, and reports refusal/offline clearly. */
  async archive(group: string, title: string, upto: number): Promise<boolean> {
    const id = nextId++;
    let resolvePending!: (receipt: InboxArchived | null) => void;
    const pending = new Promise<InboxArchived | null>((r) => {
      resolvePending = r;
    });

    const entry: InboxUndoEntry = { id, group, title, receipt: null, pending };
    undoStack = pushInboxUndo(undoStack, entry);

    clearUndoTimer();
    clearNoticeTimer();
    setState({ undo: { id, group, title }, notice: null });
    undoTimer = setTimeout(() => {
      undoTimer = null;
      if (state.undo?.id === id) {
        setState({ undo: null, notice: state.notice });
      }
    }, INBOX_UNDO_TOAST_MS);

    try {
      const res = await act({ type: "archiveInbox", group, upto });
      if (!res.ok) {
        undoStack = dropInboxUndo(undoStack, id);
        resolvePending(null);
        if (state.undo?.id === id) {
          clearUndoTimer();
          setState({ undo: null, notice: state.notice });
        }
        showNotice(failureMessage("archive", res.error));
        return false;
      }
      entry.receipt = res.value;
      resolvePending(res.value);
      return true;
    } catch (err) {
      undoStack = dropInboxUndo(undoStack, id);
      resolvePending(null);
      if (state.undo?.id === id) {
        clearUndoTimer();
        setState({ undo: null, notice: state.notice });
      }
      showNotice(failureMessage("archive", err instanceof Error ? err.message : undefined));
      return false;
    }
  },

  /** Undoes the most recent archive using the server's receipt. */
  async undo(): Promise<boolean> {
    clearUndoTimer();
    const { entry, rest } = popInboxUndo(undoStack);
    undoStack = rest;
    setState({ undo: null, notice: state.notice });
    if (!entry) return false;
    const receipt = entry.receipt ?? (entry.pending ? await entry.pending : null);
    if (!receipt) return false;
    try {
      const res = await act({ type: "unarchiveInbox", body: receipt });
      if (!res.ok) {
        showNotice(failureMessage("undo archive", res.error));
        return false;
      }
      return true;
    } catch (err) {
      showNotice(failureMessage("undo archive", err instanceof Error ? err.message : undefined));
      return false;
    }
  },

  /** Moves an archived group back to the Inbox. */
  async unarchive(group: string): Promise<boolean> {
    clearNoticeTimer();
    if (state.notice) setState({ undo: state.undo, notice: null });
    try {
      const res = await act({ type: "unarchiveInbox", body: { group } });
      if (!res.ok) {
        showNotice(failureMessage("move back", res.error));
        return false;
      }
      return true;
    } catch (err) {
      showNotice(failureMessage("move back", err instanceof Error ? err.message : undefined));
      return false;
    }
  },

  /** Marks one group read up to `upto`. */
  async markRead(group: string, upto: number): Promise<boolean> {
    clearNoticeTimer();
    if (state.notice) setState({ undo: state.undo, notice: null });
    try {
      const res = await act({ type: "readInbox", group, upto });
      if (!res.ok) {
        showNotice(failureMessage("mark as read", res.error));
        return false;
      }
      return true;
    } catch (err) {
      showNotice(failureMessage("mark as read", err instanceof Error ? err.message : undefined));
      return false;
    }
  },

  /** Marks one group unread. */
  async markUnread(group: string): Promise<boolean> {
    clearNoticeTimer();
    if (state.notice) setState({ undo: state.undo, notice: null });
    try {
      const res = await act({ type: "unreadInbox", group });
      if (!res.ok) {
        showNotice(failureMessage("mark as unread", res.error));
        return false;
      }
      return true;
    } catch (err) {
      showNotice(failureMessage("mark as unread", err instanceof Error ? err.message : undefined));
      return false;
    }
  },

  /** Marks all Inbox groups read up to `upto`. */
  async markAllRead(upto: number): Promise<boolean> {
    clearNoticeTimer();
    if (state.notice) setState({ undo: state.undo, notice: null });
    try {
      const res = await act({ type: "readInbox", all: true, upto });
      if (!res.ok) {
        showNotice(failureMessage("mark all as read", res.error));
        return false;
      }
      return true;
    } catch (err) {
      showNotice(failureMessage("mark all as read", err instanceof Error ? err.message : undefined));
      return false;
    }
  },

  /** Clears timers and state (used in tests). */
  reset() {
    clearUndoTimer();
    clearNoticeTimer();
    undoStack = [];
    state = { undo: null, notice: null };
    emit();
  },
};

export function useInboxFeedback(): InboxFeedbackState {
  return useSyncExternalStore(inboxActions.subscribe, inboxActions.getState);
}

/** Floating Undo / error bar positioned above the bottom bar or safe-area inset. */
export function InboxToast({ bottom }: { bottom: number }) {
  const theme = useTheme();
  const light = theme === colors.light;
  const feedback = useInboxFeedback();
  const shadow = light ? "0 6px 20px rgba(0, 0, 0, 0.14)" : "0 6px 20px rgba(0, 0, 0, 0.36)";

  if (feedback.notice) {
    return (
      <View
        testID="inbox-error-toast"
        accessibilityRole="alert"
        accessibilityLiveRegion="assertive"
        style={[
          s.toast,
          {
            bottom,
            backgroundColor: theme.statusDangerBg,
            borderColor: theme.statusDanger + "66",
            borderWidth: 1,
            boxShadow: shadow,
          },
        ]}
      >
        <T size="sub" weight="500" color="statusDanger" numberOfLines={2} style={s.fill}>
          {feedback.notice.message}
        </T>
        <Pressable
          testID="inbox-error-dismiss"
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
          onPress={() => inboxActions.dismissNotice()}
          style={({ pressed }) => [s.undoBtn, pressed && s.pressed]}
        >
          <T size="sub" weight="600" color="statusDanger">
            OK
          </T>
        </Pressable>
      </View>
    );
  }

  if (feedback.undo) {
    return (
      <View
        testID="inbox-undo-toast"
        accessibilityLiveRegion="polite"
        style={[
          s.toast,
          {
            bottom,
            backgroundColor: theme.actionBg,
            boxShadow: shadow,
          },
        ]}
      >
        <T size="body" weight="500" color="actionFg" numberOfLines={1} style={s.fill}>
          {`Archived ${feedback.undo.title}`}
        </T>
        <Pressable
          testID="inbox-undo"
          accessibilityRole="button"
          accessibilityLabel={`Undo archiving ${feedback.undo.title}`}
          onPress={() => void inboxActions.undo()}
          style={({ pressed }) => [s.undoBtn, pressed && s.pressed]}
        >
          <T size="body" weight="700" color="actionFg">
            Undo
          </T>
        </Pressable>
      </View>
    );
  }

  return null;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pressed: { opacity: 0.6 },
  toast: {
    position: "absolute",
    left: GUTTER,
    right: GUTTER,
    minHeight: 50,
    borderRadius: 25,
    paddingLeft: 20,
    paddingRight: 8,
    paddingVertical: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    zIndex: 20,
  },
  undoBtn: {
    minHeight: controlHeight.touch,
    minWidth: controlHeight.touch,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
});
