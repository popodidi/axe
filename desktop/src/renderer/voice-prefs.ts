/**
 * Voice input's options, remembered on this Mac (renderer localStorage,
 * which Electron keeps in the app's data folder): the microphone (none: the
 * system default), the spoken language (`auto` detects it) and whether the
 * user answered the offer of the default model.
 */
import { useSyncExternalStore } from "react";
import { VOICE_LANGUAGES, type VoiceLanguage } from "../shared/voice";

export type VoicePrefs = { deviceId: string | null; language: VoiceLanguage; offerAnswered: boolean };
export const VOICE_PREFS_KEY = "axe-desktop.voice";
const DEFAULT: VoicePrefs = { deviceId: null, language: "auto", offerAnswered: false };

let current: VoicePrefs | null = null;
const subs = new Set<() => void>();

function read(): VoicePrefs {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(VOICE_PREFS_KEY) ?? "null") as Partial<VoicePrefs> | null;
    return {
      deviceId: typeof raw?.deviceId === "string" && raw.deviceId ? raw.deviceId : null,
      language: VOICE_LANGUAGES.find((l) => l.id === raw?.language)?.id ?? DEFAULT.language,
      offerAnswered: raw?.offerAnswered === true,
    };
  } catch {
    return DEFAULT;
  }
}

export function voicePrefs(): VoicePrefs {
  return (current ??= read());
}

export function setVoicePrefs(patch: Partial<VoicePrefs>) {
  current = { ...voicePrefs(), ...patch };
  try {
    globalThis.localStorage?.setItem(VOICE_PREFS_KEY, JSON.stringify(current));
  } catch {
    // Not remembered (storage full or off): still used until restart.
  }
  subs.forEach((f) => f());
}

/** Forgets the cached copy (tests reload the app on the same storage). */
export function reloadVoicePrefs() {
  current = null;
  subs.forEach((f) => f());
}

export function useVoicePrefs(): VoicePrefs {
  return useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    voicePrefs,
    voicePrefs,
  );
}
