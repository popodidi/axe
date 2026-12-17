/**
 * Remote control in the renderer: Main's RcHost (main/rc/rc-host.ts) has
 * validated a request against its schema; this reads or applies it with
 * the same store actions and profile saves as the keys, buttons and
 * Settings (hud-store.ts, app.tsx), so the shell's motion and focus rules
 * hold for a remote change too.
 */
import { useToast } from "@axe-os/ui";
import { useEffect } from "react";
import type { AxeApi } from "../shared/ipc";
import type { CompanionSide } from "../shared/profiles";
import { rcError, type RcUiCall, type RcUiReply } from "../shared/rc";
import { clampWidth, type Form, type HudStore } from "./hud-store";

/** The paths this renderer serves (shared/companion-rc.ts). */
function read(store: HudStore, paths: string[]): Record<string, unknown> {
  const s = store.getState();
  const all: Record<string, unknown> = {
    "companion.form": s.form,
    "companion.side": s.side,
    "companion.width": s.width,
    "companion.messages": { chatId: s.chatId, threadId: s.threadId },
  };
  return Object.fromEntries(paths.filter((p) => p in all).map((p) => [p, all[p]]));
}

export async function applyRc(
  call: RcUiCall,
  store: HudStore,
  api: Pick<AxeApi, "updateProfile">,
  profile: string | undefined,
  toast?: (text: string) => void,
): Promise<RcUiReply> {
  const s = store.getState();
  switch (call.op) {
    case "read":
      return { ok: true, value: read(store, call.paths) };
    case "apply": {
      const p = call.patch;
      const saved: { companionSide?: CompanionSide; sideWidth?: number } = {};
      if (p["companion.side"] !== undefined) {
        saved.companionSide = p["companion.side"] as CompanionSide;
        s.setSide(saved.companionSide);
      }
      if (p["companion.width"] !== undefined) {
        saved.sideWidth = clampWidth(p["companion.width"] as number);
        s.setWidth(saved.sideWidth);
      }
      if (p["companion.form"] !== undefined) s.setForm(p["companion.form"] as Form);
      if (Object.keys(saved).length && profile) {
        const r = await api.updateProfile(profile, saved);
        if (!r.ok) return { ok: false, error: rcError(409, "rc_unavailable", `saving the profile failed: ${r.error}`) };
      }
      return { ok: true, value: read(store, Object.keys(p)) };
    }
    case "act":
      if (call.name === "search.open") {
        s.setCmdk(true);
        return { ok: true, value: {} };
      }
      if (call.name === "ui.toast") {
        const text = typeof call.args.text === "string" ? call.args.text : "";
        toast?.(text);
        return { ok: true, value: {} };
      }
      return { ok: false, error: rcError(404, "rc_unknown", `no action ${call.name} in this window`) };
  }
}

/** Answers Main's remote-control calls and reports companion state changes
 * (from `axe rc set` or local UI interactions) while the shell is mounted. */
export function useRcUi(api: AxeApi, store: HudStore, profile: string | undefined) {
  const toast = useToast();
  useEffect(() => {
    const offCall = api.onRcCall((id, call) => {
      void applyRc(call, store, api, profile, (t) => toast.info(t))
        .catch((e: unknown) => ({ ok: false as const, error: rcError(400, "rc_error", e instanceof Error ? e.message : "failed") }))
        .then((reply) => api.rcReply(id, reply));
    });
    const offStore = store.subscribe((s, prev) => {
      const patch: Record<string, unknown> = {};
      if (s.form !== prev.form) patch["companion.form"] = s.form;
      if (s.side !== prev.side) patch["companion.side"] = s.side;
      if (s.width !== prev.width) patch["companion.width"] = s.width;
      if (Object.keys(patch).length) api.rcState(patch);
    });
    return () => {
      offCall();
      offStore();
    };
  }, [api, store, profile, toast]);
}
