/**
 * A clicked notification in the window: takes its target from Main (which
 * holds it until the window can open it, `main/notify/open-target.ts`) and
 * opens a chat, a runtime's place in Settings, a server page or another ref by the click rule
 * (link-router.ts). Settings and ⌘K close first, so it ends up visible.
 */
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useToast } from "@axe-os/ui";
import { useAxe } from "./api";
import { useLinkDispatch } from "./canvas/link-context";
import { useHudStore } from "./hud-store";
import { showInMainChat } from "./link-router";
import { requestNodes, requestRuntimes } from "./settings-request";
import { useConnection } from "./use-connection";

/** `profileId`: the profile the window shows, null until its canvas and chat are restored. */
export function useOpenTargets(profileId: string | null, closeSettings: () => void): void {
  const api = useAxe();
  const hud = useHudStore();
  const links = useLinkDispatch();
  const toast = useToast();
  const connected = useConnection().status === "connected";
  const latest = useRef({ profileId, connected, links, toast });
  useLayoutEffect(() => {
    latest.current = { profileId, connected, links, toast };
  });
  const take = useCallback(async () => {
    const at = latest.current;
    if (!at.profileId) return;
    const r = await api.takeOpenTarget(at.profileId, at.connected);
    const now = latest.current;
    if (!r.ok || !r.value || now.profileId !== at.profileId) return;
    closeSettings();
    hud.getState().setCmdk(false);
    if (r.value.kind === "chat") return showInMainChat(hud, r.value.chatId, r.value.threadId);
    if (r.value.kind === "inbox") return hud.getState().openInbox();
    if (r.value.kind === "notice") {
      hud.getState().setPreview({ kind: "notice", notices: [r.value.notice] });
      return;
    }
    const { ref } = r.value;
    if (ref === "page:runtimes") return requestRuntimes();
    if (ref === "page:nodes") return requestNodes();
    const res = ref.startsWith("page:") ? await now.links?.openControlPlane({ ref }) : await now.links?.openLink(ref);
    if (res && !res.ok && res.message) now.toast.error("Could not open the notification", res.message);
  }, [api, hud, closeSettings]);
  useEffect(() => api.onOpenTarget(() => void take()), [api, take]);
  useEffect(() => {
    void take();
  }, [take, profileId, connected]);
}
