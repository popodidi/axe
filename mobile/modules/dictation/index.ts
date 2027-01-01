/**
 * Speech to text by the phone itself (android/, ios/). Neither side has a way
 * to a speech service: iOS starts only a recognizer that works without the
 * network and requires it to, Android only the on-device one. Where there is
 * none, nothing starts.
 */
import { requireNativeModule } from "expo";
import { PermissionsAndroid, Platform } from "react-native";

export type Language = { /** As in "en-US". */ id: string; name: string };
/** `on`: the phone can do it at all. `all`: the languages ready on it; null: it does not tell. `more`: those the phone can fetch. */
export type Languages = { on: boolean; phone: Language; all: Language[] | null; more: Language[]; /** iOS 26+: models held for this app. */ reserved?: Language[] };

/** Why it is over: as asked, a call or another app took the microphone, the language is not on the phone, dictation is turned off for the whole phone, or it broke off. */
export type End = "done" | "interrupted" | "language" | "off" | "failed";
export type SpeechEvent = { id: number } & (
  /** What it hears now, in place of what it said before; `final`: this stays, and the next words come after it. */
  | { type: "words"; text: string; final: boolean; /** SpeechAnalyzer marks its own sentence boundaries. */ segment?: boolean }
  /** 0 is silence, 1 is loud. */
  | { type: "level"; level: number }
  | { type: "end"; why: End }
  | { type: "progress"; fraction: number }
  | { type: "installed" }
  | { type: "failed" }
);

type Native = {
  languages(): Promise<Languages>;
  /** iOS only. */
  allow?(): Promise<boolean>;
  install?(id: number, language: string): Promise<void>;
  cancelDownload?(): Promise<void>;
  release?(language: string): Promise<boolean>;
  /** Android only. */
  download?(language: string): Promise<void>;
  start(id: number, language: string): Promise<void>;
  stop(): Promise<void>;
  abort(): Promise<void>;
  addListener(name: "onSpeech", cb: (e: SpeechEvent) => void): { remove(): void };
};
const native = requireNativeModule<Native>("Dictation");
const MIC = "android.permission.RECORD_AUDIO";

export const speech = {
  languages: () => native.languages(),
  /** Whether the system would ask now, with no reason of its own beside the question: iOS shows the app's. */
  needsReason: async () => Platform.OS === "android" && !(await PermissionsAndroid.check(MIC)),
  /** Asks for the microphone, the first time; later it only answers. */
  allow: async () => (Platform.OS === "android" ? (await PermissionsAndroid.request(MIC)) === "granted" : native.allow!()),
  /** iOS reports on the download until it ends. Android hands it to the system. */
  install: (id: number, language: string) => native.install!(id, language),
  cancelDownload: () => native.cancelDownload!(),
  release: (language: string) => native.release!(language),
  download: async (language: string) => native.download?.(language),
  /** Listens. Events of the recording carry its `id`. */
  start: (id: number, language: string) => native.start(id, language),
  /** No more audio: the last words come, then `end`. */
  stop: () => native.stop(),
  /** Over at once, without another event. */
  abort: () => native.abort(),
  listen: (cb: (e: SpeechEvent) => void) => native.addListener("onSpeech", cb),
};
export type Speech = typeof speech;
