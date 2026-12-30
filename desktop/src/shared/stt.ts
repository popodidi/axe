/**
 * Speech-to-text models across the IPC boundary: this Mac's own (the
 * bundled `axe stt list --local --json`, for voice input) and a node's (the
 * server's `GET /api/nodes/<name>` `stt`, for its voice messages). Both
 * come in the same shape (`crates/axe/src/cli.rs` `local_stt`,
 * `crates/axe-server/src/server/nodes_api.rs` `stt_view`); a picker shows
 * only the models listed, which are the ones that machine supports.
 */
import type { SttModel, SttStatus, SttView } from "@axe-os/api-types";
export type { SttModel, SttStatus, SttView } from "@axe-os/api-types";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The default of nodes and Telegram, and of voice input where Parakeet does
 * not run; also what transcribes the languages an English-only model cannot. */
export const DEFAULT_STT_MODEL = "sensevoice-small";
/** NVIDIA Parakeet (`transcribe::PARAKEET`): run by Main's own helper, not
 * `axe transcribe`, and fed `PCM_MIME` audio. */
export const PARAKEET = "parakeet-tdt-0.6b-v2";

/** This Mac's voice input models; `default` is voice input's own. */
export type LocalStt = SttView & {
  /** The model the user picked (`null`: automatic). */
  setting: string | null;
  /** The picked model, else the automatic one. `modelFor` is what runs. */
  voiceModel: string;
};

/** Whether model `id` gives text while the user speaks. */
export const hasLiveText = (id: string | null | undefined) => id === PARAKEET;

const has = (v: SttView, id: string) => v.models.some((m) => m.id === id && m.status === "installed");

/** Without a pick: the default once it is on this Mac; until then a model
 * that already is, so voice input keeps working. */
export const automaticModel = (v: SttView) =>
  [v.default, DEFAULT_STT_MODEL].find((id) => has(v, id)) ?? v.models.find((m) => m.status === "installed")?.id ?? v.default;

/** This Mac's models, the default first, with voice input's own choice (`AppSettings.sttModel`). */
export function localStt(v: SttView, setting: string | null): LocalStt {
  const voiceModel = v.models.some((m) => m.id === setting) ? setting! : automaticModel(v);
  const models = [...v.models].sort((a, b) => Number(b.id === v.default) - Number(a.id === v.default));
  return { ...v, models, configured: setting, active: voiceModel, setting, voiceModel };
}

const model = (s: SttView, id: string) => s.models.find((m) => m.id === id);
export const modelLabel = (s: SttView, id: string) => model(s, id)?.label ?? id;
export const englishOnly = (s: SttView, id: string) => {
  const l = model(s, id)?.languages;
  return l?.length === 1 && l[0] === "en";
};
const english = (language: string) => language === "auto" || language === "en";

/** The model that transcribes `language`: voice input's, or SenseVoice for a
 * language an English-only one cannot take. */
export const modelFor = (s: LocalStt, language: string) => (english(language) || !englishOnly(s, s.voiceModel) ? s.voiceModel : DEFAULT_STT_MODEL);

/** The language to go on with once the user picks model `id`: an
 * English-only pick ends another language. */
export const languageFor = <L extends string>(s: SttView, id: string, language: L): L | "auto" => (englishOnly(s, id) && !english(language) ? "auto" : language);

/** The default model, when it should be offered to a user who picked none and
 * dictates with another one (asked once: `VoicePrefs.offerAnswered`). */
export function toOffer(s: LocalStt, language: string): SttModel | null {
  if (s.setting !== null || s.voiceModel === s.default || !has(s, s.voiceModel) || !english(language)) return null;
  const m = model(s, s.default);
  return m && m.status !== "downloading" ? m : null;
}

const STATUSES: SttStatus[] = ["not_installed", "downloading", "installed", "error"];
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** One `models[]` entry, or `null` when malformed. */
function modelFrom(v: unknown): SttModel | null {
  if (!isObject(v) || typeof v.id !== "string" || !MODEL_ID.test(v.id)) return null;
  const status = STATUSES.find((s) => s === v.status) ?? "not_installed";
  const m: SttModel = {
    id: v.id,
    label: typeof v.label === "string" ? v.label : v.id,
    blurb: typeof v.blurb === "string" ? v.blurb : "",
    sizeBytes: num(v.size_bytes) ?? 0,
    status,
  };
  if (Array.isArray(v.languages)) m.languages = v.languages.filter((l): l is string => typeof l === "string");
  if (status === "downloading") {
    m.downloaded = num(v.downloaded_bytes) ?? 0;
    m.total = num(v.total_bytes) ?? m.sizeBytes;
  }
  if (status === "error" && typeof v.error === "string") m.error = v.error;
  return m;
}

/** An `stt` object (a node's, or `axe stt list --local --json`), or `null`. */
export function sttFrom(v: unknown): SttView | null {
  if (!isObject(v)) return null;
  const models = Array.isArray(v.models) ? v.models.map(modelFrom).filter((m): m is SttModel => m !== null) : [];
  const def = [v.voice_default, v.default].find((d): d is string => typeof d === "string") ?? DEFAULT_STT_MODEL;
  return {
    configured: typeof v.configured === "string" ? v.configured : null,
    active: typeof v.active === "string" ? v.active : def,
    default: def,
    models,
  };
}

/** Sizes as Settings shows them: whole megabytes, tabular. */
export const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** Download progress as a whole percent. */
export const percent = (m: SttModel) => (m.total ? Math.min(100, Math.floor(((m.downloaded ?? 0) * 100) / m.total)) : 0);

/** A model id (`transcribe::MODELS`), as a CLI argument and URL segment. */
export const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
/** A node name (`node_bind`), as a URL segment. */
export const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
