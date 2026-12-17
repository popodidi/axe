// A node's speech-to-text models as `GET /api/nodes` shows them (`stt`,
// crates/axe-server/src/server/nodes_api.rs `stt_view`; store doc
// harvis/docs/decisions/axe-stt-model-choice.md §3.2): what the node
// reported it supports, which one it uses and each one's install status.

/** One model the node supports (`axe_node::stt::Stt::report`). */
export type SttModel = {
  id: string;
  label?: string;
  blurb?: string;
  engine?: string;
  /** `metal`, `cpu`, `neural-engine`… */
  accelerator?: string;
  os_specific?: boolean;
  size_bytes?: number;
  languages?: string[];
  status: "not_installed" | "downloading" | "installed" | "error" | string;
  downloaded_bytes?: number;
  total_bytes?: number;
  error?: string;
};

/** A node's `stt`: the setting (null: the default), the model in use and what it reported. */
export type SttView = {
  configured: string | null;
  active: string;
  default: string;
  /** False until the node reports its models (offline since the server started, or too old). */
  reported: boolean;
  models: SttModel[];
};

/** The node's `stt`, or null when the server sends none (an older server). */
export function sttOf(v: { stt?: unknown } | null | undefined): SttView | null {
  const s = v?.stt as Partial<SttView> | null | undefined;
  if (!s || typeof s !== "object" || typeof s.active !== "string") return null;
  return {
    configured: typeof s.configured === "string" ? s.configured : null,
    active: s.active,
    default: typeof s.default === "string" ? s.default : s.active,
    reported: s.reported === true,
    models: Array.isArray(s.models) ? s.models.filter((m): m is SttModel => !!m && typeof m.id === "string") : [],
  };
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
export const sizeText = (bytes: number | undefined) => `${Math.round((bytes ?? 0) / 1e6).toLocaleString("en-US")} MB`;

/** A download's progress, 0-100, or null before its size is known. */
export function percent(m: SttModel): number | null {
  if (m.status !== "downloading" || !m.total_bytes) return null;
  return Math.min(100, Math.floor(((m.downloaded_bytes ?? 0) * 100) / m.total_bytes));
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
