/**
 * Speech-to-text models as every client shows them: a computer's own
 * (`axe stt list --local --json`) and a node's (`GET /api/nodes` `stt`,
 * `stt_view` in crates/axe-server/src/server/nodes_api.rs), which come in the
 * same shape. Only the models listed are the ones that machine supports.
 */
import type { SttModel, SttStatus, SttView } from "@axe-os/api-types";
export type { SttModel, SttStatus, SttView } from "@axe-os/api-types";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The default of nodes and Telegram, and of voice input where Parakeet does
 * not run; also what transcribes the languages an English-only model cannot. */
export const DEFAULT_STT_MODEL = "sensevoice-small";

/** A model id (`transcribe::MODELS`), as a CLI argument and URL segment. */
export const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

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
  if (typeof v.accelerator === "string") m.accelerator = v.accelerator;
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
  // A computer's own list names voice input's default apart (`voice_default`); a node sends none.
  const def = [v.voice_default, v.default].find((d): d is string => typeof d === "string") ?? DEFAULT_STT_MODEL;
  return {
    configured: typeof v.configured === "string" ? v.configured : null,
    active: typeof v.active === "string" ? v.active : def,
    default: def,
    ...(typeof v.reported === "boolean" ? { reported: v.reported } : {}),
    models,
  };
}

/** A listed node's `stt`; null when the server sends none (an older server). */
export function sttOf(node: { stt?: unknown } | null | undefined): SttView | null {
  const s = node?.stt;
  return isObject(s) && typeof s.active === "string" ? sttFrom(s) : null;
}

/** A model's name as people read it: its label, else its id. */
export function modelName(s: SttView, id: string): string {
  return s.models.find((m) => m.id === id)?.label || id;
}

/** The model in use, as the section's summary says it: `SenseVoice-Small (default)`. */
export function inUse(s: SttView): string {
  const name = modelName(s, s.active);
  return s.configured === null ? `${name} (default)` : name;
}

/** A download size in decimal megabytes, as the catalog states them: `163 MB`, `0 MB`. */
export const sizeText = (bytes: number) => `${Math.round(bytes / 1e6).toLocaleString("en-US")} MB`;

/** A download's progress, 0-100, or null before its size is known. */
export function percent(m: SttModel): number | null {
  if (m.status !== "downloading" || !m.total) return null;
  return Math.min(100, Math.floor(((m.downloaded ?? 0) * 100) / m.total));
}

/** Any model downloading: the view reads the node again each second meanwhile. */
export const downloading = (s: SttView | null) => !!s?.models.some((m) => m.status === "downloading");

/**
 * The write that picks model `id` (`PATCH /api/nodes/<name>/stt`): the
 * default model clears the setting (`null`), so the node follows the
 * default; any other is set by id.
 */
export const pickBody = (s: SttView, id: string) => ({ model: id === s.default ? null : id });

/**
 * Picking the default when it is not installed also asks for its download
 * (a cleared setting names no model to fetch).
 */
export function needsInstall(s: SttView, id: string): boolean {
  const m = s.models.find((x) => x.id === id);
  return id === s.default && !!m && (m.status === "not_installed" || m.status === "error");
}

/** Removable: installed and not the model in use (the server refuses that without force). */
export const removable = (s: SttView, m: SttModel) => m.status === "installed" && m.id !== s.active;
