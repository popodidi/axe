/**
 * The profiles as Main reports them (redacted: no keys), live, and the
 * app theme they carry. A switch (a new active id) clears the old server's
 * data and the HUD's route, so nothing of one profile shows under another.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { KeyStore, ProfilesState, Theme } from "../shared/profiles";
import { useAxe } from "./api";
import { useHudStore } from "./hud-store";

export function useProfiles(): ProfilesState | null {
  const api = useAxe();
  const [state, setState] = useState<ProfilesState | null>(null);
  useEffect(() => {
    let live = true;
    const off = api.onProfiles((s) => setState(s));
    void api.getProfiles().then((s) => live && setState((cur) => cur ?? s));
    return () => {
      live = false;
      off();
    };
  }, [api]);
  return state;
}

/** Drops server data and the HUD route when the active profile changes. */
export function useProfileReset(activeId: string | null | undefined) {
  const qc = useQueryClient();
  const hud = useHudStore();
  const last = useRef(activeId);
  useEffect(() => {
    if (last.current === activeId) return;
    last.current = activeId;
    qc.clear();
    hud.setState({ chatId: null, threadId: null, threadDraft: null, cmdk: false, lightbox: null });
  }, [activeId, qc, hud]);
}

export function useTheme(theme: Theme | undefined) {
  useEffect(() => {
    if (!theme) return;
    const root = document.documentElement;
    const media = matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const light = theme === "light" || (theme === "system" && media.matches);
      if (light) root.dataset.theme = "light";
      else delete root.dataset.theme;
    };
    apply();
    if (theme !== "system") return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
}

/** Where keys are kept, in the words the setup shows under a key field. */
export function keyStoreText(k: KeyStore): string {
  switch (k) {
    case "keychain":
      return "Stored in macOS Keychain · main process only";
    case "keyring":
      return "Stored in the system keyring · main process only";
    case "basic":
      return "No system keyring found: stored with weak local encryption · main process only";
    case "unavailable":
      return "No secure key storage on this system: keys cannot be saved";
  }
}
