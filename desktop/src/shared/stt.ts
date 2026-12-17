/**
 * Speech-to-text models across the IPC boundary: this Mac's own (the
 * bundled `axe stt list --local --json`, for voice input) and a node's (the
 * server's `GET /api/nodes/<name>` `stt`, for its voice messages). Both
 * come in the same shape (`crates/axe/src/cli.rs` `local_stt`,
 * `crates/axe-server/src/server/nodes_api.rs` `stt_view`); a picker shows
 * only the models listed, which are the ones that machine supports.
 */
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const DEFAULT_STT_MODEL = "sensevoice-small";

export type SttStatus = "not_installed" | "downloading" | "installed" | "error";

export type SttModel = {
  id: string;
  label: string;
  /** One line on the tradeoff. */
  blurb: string;
  /** Download size in bytes (engine and weights not yet on disk count). */
  sizeBytes: number;
  status: SttStatus;
  /** While downloading. */
  downloaded?: number;
  total?: number;
  /** After a failed or cancelled download. */
  error?: string;
};

export type SttView = {
  /** The model set (`null`: the default). */
  configured: string | null;
  /** The model in use. */
  active: string;
  default: string;
  models: SttModel[];
};

/** This Mac's voice input models, and the one voice input uses. */
export type LocalStt = SttView & {
  /** The Settings choice (`null`: follow this Mac's node, else the default). */
  setting: string | null;
  /** The model voice input runs, and what picked it. */
  voiceModel: string;
  /** The node whose model voice input follows (`setting` null). */
  follows: string | null;
};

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
  const def = typeof v.default === "string" ? v.default : DEFAULT_STT_MODEL;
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
