/**
 * Speech-to-text models across the IPC boundary: this Mac's own (the
 * bundled `axe stt list --local --json`, for voice input) and a node's (the
 * server's `GET /api/nodes/<name>` `stt`, for its voice messages). Both
 * come in the same shape (`crates/axe/src/cli.rs` `local_stt`,
 * `crates/axe-server/src/server/nodes_api.rs` `stt_view`); a picker shows
 * only the models listed, which are the ones that machine supports.
 */
import { percent as sharedPercent, type SttModel, type SttView } from "@axe-os/client-core/stt";
export { DEFAULT_STT_MODEL, MODEL_ID, sttFrom, type SttModel, type SttStatus, type SttView } from "@axe-os/client-core/stt";

/** This Mac's voice input models, and the one voice input uses. */
export type LocalStt = SttView & {
  /** The Settings choice (`null`: follow this Mac's node, else the default). */
  setting: string | null;
  /** The model voice input runs, and what picked it. */
  voiceModel: string;
  /** The node whose model voice input follows (`setting` null). */
  follows: string | null;
};

/** Sizes as Settings shows them: whole megabytes, tabular. */
export const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** Download progress as a whole percent, 0 before its size is known. */
export const percent = (m: SttModel) => sharedPercent(m) ?? 0;

/** A node name (`node_bind`), as a URL segment. */
export const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
