/**
 * Speech-to-text models across the IPC boundary: this Mac's own (the
 * bundled `axe stt list --local --json`, for voice input) and a node's (the
 * server's `GET /api/nodes/<name>` `stt`, for its voice messages). Both
 * come in the same shape (`crates/axe/src/cli.rs` `local_stt`,
 * `crates/axe-server/src/server/nodes_api.rs` `stt_view`); a picker shows
 * only the models listed, which are the ones that machine supports.
 */
import { DEFAULT_STT_MODEL, percent as sharedPercent, type SttModel, type SttView } from "@axe-os/client-core/stt";
export { DEFAULT_STT_MODEL, MODEL_ID, sttFrom, type SttModel, type SttStatus, type SttView } from "@axe-os/client-core/stt";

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

/** Sizes as Settings shows them: whole megabytes, tabular. */
export const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** Download progress as a whole percent, 0 before its size is known. */
export const percent = (m: SttModel) => sharedPercent(m) ?? 0;

/** A node name (`node_bind`), as a URL segment. */
export const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
