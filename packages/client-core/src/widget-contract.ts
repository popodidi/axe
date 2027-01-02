/**
 * Unified `canvas.widget.v1` widget definition, host box SDK contract,
 * JSON Schema subset validation, RFC 7396 merge patch, optimistic concurrency
 * (`configRev` / `ifConfigRev`), and host-owned trust tier registry.
 *
 * Every Canvas v1 widget — both bundled Axe presets (`axe.doc`, `axe.blob`,
 * `axe.task`, `axe.chat`) and store/agent-generated widgets — uses this
 * exact contract. There is no parallel special-case built-in model.
 */
import type { PinSize } from "@axe-os/api-types";
import type { HubAction, HubActionResult, TouchScope, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import type { JsonSchemaObject, JsonSchemaProperty } from "./widget";

export const CANVAS_WIDGET_SCHEMA_VERSION = "canvas.widget.v1" as const;
export const MAX_PANE_UI_STATE_BYTES = 16 * 1024;

/** Grid size labels used in widget manifests (`tileSizes`) and glance `sizes`, in canonical order. */
export const TILE_SIZES = ["1x1", "2x1", "2x2", "3x1", "3x2"] as const;
export type TileSize = (typeof TILE_SIZES)[number];

const TILE_TO_PIN: Record<TileSize, PinSize> = {
  "1x1": "small",
  "2x1": "2x1",
  "2x2": "2x2",
  "3x1": "wide",
  "3x2": "large",
};

const PIN_TO_TILE: Record<PinSize, TileSize> = {
  small: "1x1",
  "2x1": "2x1",
  "2x2": "2x2",
  wide: "3x1",
  large: "3x2",
};

export function isTileSize(v: unknown): v is TileSize {
  return typeof v === "string" && (TILE_SIZES as readonly string[]).includes(v);
}

/** Lossless conversion from manifest/glance grid label (`1x1`..`3x2`) to canonical `PinSize`. */
export function tileSizeToPinSize(size: TileSize): PinSize {
  return TILE_TO_PIN[size];
}

/** Lossless conversion from canonical `PinSize` to manifest/glance grid label (`1x1`..`3x2`). */
export function pinSizeToTileSize(size: PinSize): TileSize {
  return PIN_TO_TILE[size];
}

export type HostTrustTier = 1 | 2 | 3 | 4;
export type ReadinessState = "loading" | "ready" | "error" | "stale";
export type BadgeTone = "neutral" | "info" | "warning" | "danger";

export type PaneBadge = {
  text: string;
  tone?: BadgeTone;
};

export type WidgetEntry =
  | { kind: "bundled"; preset: string }
  | { kind: "blob"; ref: string };

export type WidgetSizing = {
  minWidth: number;
  minHeight: number;
  preferredRatio?: number;
};

export type RequestedCapability = {
  view: string;
  access: "read";
};

export type WidgetManifest = {
  schemaVersion: typeof CANVAS_WIDGET_SCHEMA_VERSION;
  id: string;
  version: string;
  source: "bundled" | "store";
  title: string;
  entry: WidgetEntry;
  sizing: WidgetSizing;
  requestedCapabilities: readonly RequestedCapability[];
  bindingsSchema: JsonSchemaObject;
  configSchema: JsonSchemaObject;
  defaults: Readonly<Record<string, unknown>>;
  /** The path of the store doc its tile on a phone's home screen shows (glance.ts). */
  glance?: string;
  /** Optional tile sizes this widget supports on the home screen (e.g. `["1x1", "2x1", "2x2"]`). */
  tileSizes?: readonly TileSize[];
};

export type RegisteredWidget = {
  manifest: WidgetManifest;
  /** Strictly host-owned; never self-declared by a manifest. */
  trustTier: HostTrustTier;
};

export type ResourceOpenRef = {
  kind: "doc" | "task" | "blob" | "chat" | "browser";
  resource: Record<string, unknown>;
};

/** The link a widget's `openResource` names, or null when malformed. */
export function resourceRefToLink(ref: ResourceOpenRef): string | null {
  switch (ref.kind) {
    case "doc":
      return typeof ref.resource.path === "string" ? `doc:${ref.resource.path}` : null;
    case "task":
      return typeof ref.resource.taskId === "number" ? `task:${ref.resource.taskId}` : null;
    case "blob":
      return typeof ref.resource.sha256 === "string" ? `blob:${ref.resource.sha256}` : null;
    case "chat":
      return typeof ref.resource.chatId === "number" ? `chat:${ref.resource.chatId}` : null;
    case "browser":
      return typeof ref.resource.url === "string" ? ref.resource.url : null;
  }
}

/** Modifier keys of the click or key press that opens a link. */
export type LinkModifiers = {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
};

export type PaneConfigSnapshot<C = Record<string, unknown>> = {
  configRev: number;
  config: C;
  bindings: Record<string, unknown>;
};

/** Host-provided Box SDK contract (axe-desktop-canvas-v1.md §4.1). */
export interface CanvasBoxHost {
  readonly paneId: string;
  readonly windowId: string;
  readonly theme: "dark" | "light";
  readonly reducedMotion: boolean;
  readonly focused: boolean;
  readonly visible: boolean;

  readonly hub: {
    subscribe<S extends ViewSpec>(
      spec: S,
      onSnapshot: (snap: ViewSnapshotFor<S>, rev: number) => void,
    ): () => void;
    touch(scope: TouchScope, opts?: { force?: boolean }): void;
    action?<A extends HubAction>(a: A): Promise<HubActionResult<A>>;
  };

  setReadiness(state: ReadinessState, detail?: string): void;
  setTitle(title: string, badge?: PaneBadge): void;
  onResize(cb: (rect: { width: number; height: number }) => void): () => void;
  onVisibilityChange(cb: (visible: boolean) => void): () => void;
  /** Opens an item by the click rule (link-router.ts `linkOptions`); without modifiers, in the Preview Modal. */
  openResource(ref: ResourceOpenRef, modifiers?: LinkModifiers): void;

  getConfig<C = Record<string, unknown>>(): PaneConfigSnapshot<C>;
  onConfigChange<C = Record<string, unknown>>(cb: (next: PaneConfigSnapshot<C>) => void): () => void;
  /** Optional host-side config/binding mutation (implemented by both canvas panes and the Preview Modal). */
  configurePane?(patch: {
    mode: "patch" | "replace";
    config?: Record<string, unknown>;
    bindings?: Record<string, unknown>;
  }): void;

  getState<T>(): T | undefined;
  setState<T>(next: T): void;

  // Reserved extension points for deferred Terminal follow-up (§7)
  setKeyboardCapture?(mode: "default" | "passthrough"): void;
  onFocusChange?(cb: (focused: boolean) => void): () => void;
}

export type FieldValidationError = {
  path: string;
  message: string;
};

export type ContractError =
  | { status: 400; code: "rc_invalid"; message: string; fields?: FieldValidationError[] }
  | { status: 403; code: "rc_denied"; message: string }
  | { status: 404; code: "rc_not_found"; message: string }
  | { status: 409; code: "rc_conflict"; message: string; currentRev: number };

export type ContractResult<T> = { ok: true; value: T } | { ok: false; error: ContractError };

export type PaneInstance = {
  paneId: string;
  widgetId: string;
  version: string;
  configRev: number;
  bindings: Record<string, unknown>;
  config: Record<string, unknown>;
  manifestRef?: string;
  /** Immutable bundle the pane mounts (`blob:<sha256>`); a change remounts it even at the same semver. */
  entryRef?: string;
  uiState?: Record<string, unknown>;
};

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const WIDGET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A doc's path as the server takes it (crates/axe-core/src/doc.rs `check_path`), with no slash around it. */
const DOC_PATH_RE = /^(?=.{1,512}$)[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const BLOB_REF_RE = /^blob:[0-9a-f]{64}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validates an object against the minimal JSON Schema draft-2020-12 subset. */
export function validateSchemaObject(schema: JsonSchemaObject, value: unknown, prefix = ""): FieldValidationError[] {
  const errors: FieldValidationError[] = [];
  if (!isPlainObject(value)) {
    errors.push({ path: prefix || "$", message: "expected an object" });
    return errors;
  }
  const props = schema.properties ?? {};
  if (schema.required) {
    for (const key of schema.required) {
      if (!(key in value) || value[key] === undefined) {
        errors.push({ path: prefix ? `${prefix}.${key}` : key, message: "is required" });
      }
    }
  }
  if (schema.oneOf && schema.oneOf.length > 0) {
    let matched = 0;
    for (const branch of schema.oneOf) {
      const req = branch.required ?? [];
      if (req.length > 0 && req.every((k) => value[k] !== undefined)) {
        matched++;
      }
    }
    if (matched !== 1) {
      errors.push({ path: prefix || "$", message: "must match exactly one schema branch" });
    }
  }
  for (const [key, val] of Object.entries(value)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    const prop = props[key];
    if (!prop) {
      if (schema.additionalProperties === false) {
        errors.push({ path: fieldPath, message: "additional property is not allowed" });
      }
      continue;
    }
    if (val === undefined) continue;
    switch (prop.type) {
      case "string":
        if (typeof val !== "string") {
          errors.push({ path: fieldPath, message: "expected a string" });
          continue;
        }
        if (prop.minLength !== undefined && val.length < prop.minLength) {
          errors.push({ path: fieldPath, message: `length must be >= ${prop.minLength}` });
        }
        if (prop.maxLength !== undefined && val.length > prop.maxLength) {
          errors.push({ path: fieldPath, message: `length must be <= ${prop.maxLength}` });
        }
        if (prop.pattern !== undefined && !new RegExp(prop.pattern).test(val)) {
          errors.push({ path: fieldPath, message: `must match pattern ${prop.pattern}` });
        }
        break;
      case "number":
        if (typeof val !== "number" || !Number.isFinite(val)) {
          errors.push({ path: fieldPath, message: "expected a finite number" });
          continue;
        }
        if (prop.minimum !== undefined && val < prop.minimum) {
          errors.push({ path: fieldPath, message: `must be >= ${prop.minimum}` });
        }
        if (prop.maximum !== undefined && val > prop.maximum) {
          errors.push({ path: fieldPath, message: `must be <= ${prop.maximum}` });
        }
        break;
      case "integer":
        if (typeof val !== "number" || !Number.isSafeInteger(val)) {
          errors.push({ path: fieldPath, message: "expected an integer" });
          continue;
        }
        if (prop.minimum !== undefined && val < prop.minimum) {
          errors.push({ path: fieldPath, message: `must be >= ${prop.minimum}` });
        }
        if (prop.maximum !== undefined && val > prop.maximum) {
          errors.push({ path: fieldPath, message: `must be <= ${prop.maximum}` });
        }
        break;
      case "boolean":
        if (typeof val !== "boolean") {
          errors.push({ path: fieldPath, message: "expected a boolean" });
          continue;
        }
        break;
      case "object":
        if (!isPlainObject(val)) {
          errors.push({ path: fieldPath, message: "expected an object" });
          continue;
        }
        break;
      case "array":
        if (!Array.isArray(val)) {
          errors.push({ path: fieldPath, message: "expected an array" });
          continue;
        }
        break;
    }
    if (prop.enum && !prop.enum.includes(val as string | number | boolean)) {
      errors.push({ path: fieldPath, message: `must be one of: ${prop.enum.join(", ")}` });
    }
  }
  return errors;
}

/** RFC 7396 JSON Merge Patch for plain objects. */
export function applyMergePatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete next[k];
    } else if (isPlainObject(v) && isPlainObject(next[k])) {
      next[k] = applyMergePatch(next[k] as Record<string, unknown>, v);
    } else {
      next[k] = v;
    }
  }
  return next;
}

/** Validates a `canvas.widget.v1` manifest structure and security invariants. */
export function validateManifest(raw: unknown): ContractResult<WidgetManifest> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: { status: 400, code: "rc_invalid", message: "manifest must be an object" } };
  }
  if (raw.schemaVersion !== CANVAS_WIDGET_SCHEMA_VERSION) {
    return {
      ok: false,
      error: {
        status: 400,
        code: "rc_invalid",
        message: `unsupported schemaVersion: expected ${CANVAS_WIDGET_SCHEMA_VERSION}`,
        fields: [{ path: "schemaVersion", message: `must be ${CANVAS_WIDGET_SCHEMA_VERSION}` }],
      },
    };
  }
  if (typeof raw.id !== "string" || !WIDGET_ID_RE.test(raw.id)) {
    return {
      ok: false,
      error: {
        status: 400,
        code: "rc_invalid",
        message: "invalid widget id",
        fields: [{ path: "id", message: "must match /^[a-z0-9][a-z0-9._-]{0,63}$/" }],
      },
    };
  }
  if (typeof raw.version !== "string" || !SEMVER_RE.test(raw.version)) {
    return {
      ok: false,
      error: {
        status: 400,
        code: "rc_invalid",
        message: "invalid widget version",
        fields: [{ path: "version", message: "must be semver" }],
      },
    };
  }
  if (raw.source !== "bundled" && raw.source !== "store") {
    return {
      ok: false,
      error: {
        status: 400,
        code: "rc_invalid",
        message: "invalid widget source",
        fields: [{ path: "source", message: "must be bundled or store" }],
      },
    };
  }
  if (typeof raw.title !== "string" || !raw.title.trim()) {
    return {
      ok: false,
      error: { status: 400, code: "rc_invalid", message: "title is required", fields: [{ path: "title", message: "is required" }] },
    };
  }
  if (!isPlainObject(raw.entry)) {
    return {
      ok: false,
      error: { status: 400, code: "rc_invalid", message: "entry must be an object", fields: [{ path: "entry", message: "is required" }] },
    };
  }
  // Security invariant: store manifests can NEVER claim axe.* IDs or entry.kind === "bundled".
  if (raw.source === "store") {
    if (raw.id.startsWith("axe.")) {
      return { ok: false, error: { status: 403, code: "rc_denied", message: "store manifest cannot claim reserved axe.* widget id" } };
    }
    if (raw.entry.kind === "bundled") {
      return { ok: false, error: { status: 403, code: "rc_denied", message: "store manifest cannot declare bundled entry" } };
    }
    if (raw.entry.kind !== "blob" || typeof raw.entry.ref !== "string" || !BLOB_REF_RE.test(raw.entry.ref)) {
      return {
        ok: false,
        error: {
          status: 400,
          code: "rc_invalid",
          message: "store widget entry must reference an immutable blob:<sha256>",
          fields: [{ path: "entry.ref", message: "must match blob:<64-hex>" }],
        },
      };
    }
  } else {
    if (!raw.id.startsWith("axe.")) {
      return { ok: false, error: { status: 400, code: "rc_invalid", message: "bundled preset id must start with axe." } };
    }
    if (raw.entry.kind !== "bundled" || raw.entry.preset !== raw.id) {
      return { ok: false, error: { status: 400, code: "rc_invalid", message: "bundled entry preset must match id" } };
    }
  }
  if (
    !isPlainObject(raw.sizing) ||
    typeof raw.sizing.minWidth !== "number" ||
    raw.sizing.minWidth < 120 ||
    typeof raw.sizing.minHeight !== "number" ||
    raw.sizing.minHeight < 100
  ) {
    return {
      ok: false,
      error: { status: 400, code: "rc_invalid", message: "sizing.minWidth (>=120) and sizing.minHeight (>=100) are required" },
    };
  }
  if (!Array.isArray(raw.requestedCapabilities)) {
    return { ok: false, error: { status: 400, code: "rc_invalid", message: "requestedCapabilities must be an array" } };
  }
  for (const cap of raw.requestedCapabilities) {
    if (!isPlainObject(cap) || typeof cap.view !== "string" || cap.access !== "read") {
      return {
        ok: false,
        error: { status: 400, code: "rc_invalid", message: "requestedCapabilities entries must have string view and access: 'read'" },
      };
    }
  }
  if (!isPlainObject(raw.bindingsSchema) || raw.bindingsSchema.type !== "object") {
    return { ok: false, error: { status: 400, code: "rc_invalid", message: "bindingsSchema must be an object schema" } };
  }
  if (!isPlainObject(raw.configSchema) || raw.configSchema.type !== "object") {
    return { ok: false, error: { status: 400, code: "rc_invalid", message: "configSchema must be an object schema" } };
  }
  if (!isPlainObject(raw.defaults)) {
    return { ok: false, error: { status: 400, code: "rc_invalid", message: "defaults must be an object" } };
  }
  const defaultErrors = validateSchemaObject(raw.configSchema as JsonSchemaObject, raw.defaults, "defaults");
  if (defaultErrors.length > 0) {
    return {
      ok: false,
      error: { status: 400, code: "rc_invalid", message: "manifest defaults do not satisfy configSchema", fields: defaultErrors },
    };
  }
  if (raw.glance !== undefined && (raw.source !== "store" || typeof raw.glance !== "string" || !DOC_PATH_RE.test(raw.glance))) {
    return {
      ok: false,
      error: { status: 400, code: "rc_invalid", message: "glance must be the path of a store doc", fields: [{ path: "glance", message: "must be a doc path such as widgets/<id>/glance.json" }] },
    };
  }
  if (raw.tileSizes !== undefined) {
    if (!Array.isArray(raw.tileSizes) || raw.tileSizes.length === 0) {
      return {
        ok: false,
        error: {
          status: 400,
          code: "rc_invalid",
          message: "tileSizes must be a non-empty array of unique valid tile sizes",
          fields: [{ path: "tileSizes", message: `must be a non-empty array of: ${TILE_SIZES.join(", ")}` }],
        },
      };
    }
    const seen = new Set<string>();
    for (const s of raw.tileSizes) {
      if (!isTileSize(s) || seen.has(s)) {
        return {
          ok: false,
          error: {
            status: 400,
            code: "rc_invalid",
            message: "tileSizes must contain unique valid tile sizes",
            fields: [{ path: "tileSizes", message: `must be unique values from: ${TILE_SIZES.join(", ")}` }],
          },
        };
      }
      seen.add(s);
    }
  }
  return { ok: true, value: raw as WidgetManifest };
}

export type ConfigureMode = "replace" | "patch";

export type ConfigureInput = {
  mode: ConfigureMode;
  ifConfigRev?: number;
  config?: Record<string, unknown>;
  bindings?: Record<string, unknown>;
  version?: string;
  /** New bundle ref from a reloaded store manifest; differs from the pane's -> remount. */
  entryRef?: string;
};

export type ConfigureOutcome = {
  instance: PaneInstance;
  applied: "live" | "remount";
};

/**
 * Host-owned registry for all `canvas.widget.v1` definitions.
 * Bundled presets are registered by Desktop with host-assigned trust tiers;
 * store manifests can be validated/registered under Tier 2 without ever
 * escalating privileges or overriding bundled `axe.*` presets.
 */
export class WidgetRegistry {
  private readonly items = new Map<string, RegisteredWidget>();

  registerBundled(manifest: WidgetManifest, trustTier: HostTrustTier = 1): void {
    const checked = validateManifest(manifest);
    if (!checked.ok) {
      throw new Error(`Invalid bundled manifest ${manifest.id}: ${checked.error.message}`);
    }
    if (checked.value.source !== "bundled") {
      throw new Error(`registerBundled requires source === "bundled"`);
    }
    this.items.set(checked.value.id, { manifest: checked.value, trustTier });
  }

  /** Validates and registers a store manifest under Tier 2 (schema-only in Phase 1; execution lands in Phase 3). */
  registerStore(rawManifest: unknown): ContractResult<RegisteredWidget> {
    const checked = validateManifest(rawManifest);
    if (!checked.ok) return checked;
    if (checked.value.source !== "store") {
      return { ok: false, error: { status: 403, code: "rc_denied", message: "store registration requires source === 'store'" } };
    }
    if (this.items.get(checked.value.id)?.manifest.source === "bundled") {
      return { ok: false, error: { status: 403, code: "rc_denied", message: `cannot override bundled preset ${checked.value.id}` } };
    }
    const entry: RegisteredWidget = { manifest: checked.value, trustTier: 2 };
    this.items.set(checked.value.id, entry);
    return { ok: true, value: entry };
  }

  get(widgetId: string): RegisteredWidget | undefined {
    return this.items.get(widgetId);
  }

  list(): RegisteredWidget[] {
    return [...this.items.values()];
  }

  /** Instantiates a validated pane instance with materialized defaults. */
  createInstance(
    paneId: string,
    widgetId: string,
    bindings: Record<string, unknown> = {},
    config: Record<string, unknown> = {},
    manifestRef?: string,
  ): ContractResult<PaneInstance> {
    const entry = this.items.get(widgetId);
    if (!entry) {
      return { ok: false, error: { status: 404, code: "rc_not_found", message: `unknown widget ${widgetId}` } };
    }
    const { manifest } = entry;
    const materializedConfig = { ...manifest.defaults, ...config };
    const bindingErrors = validateSchemaObject(manifest.bindingsSchema, bindings, "bindings");
    const configErrors = validateSchemaObject(manifest.configSchema, materializedConfig, "config");
    const fields = [...bindingErrors, ...configErrors];
    if (fields.length > 0) {
      return {
        ok: false,
        error: { status: 400, code: "rc_invalid", message: `invalid ${widgetId} configuration`, fields },
      };
    }
    return {
      ok: true,
      value: {
        paneId,
        widgetId: manifest.id,
        version: manifest.version,
        configRev: 1,
        bindings: { ...bindings },
        config: materializedConfig,
        ...(manifestRef ? { manifestRef } : {}),
        ...(manifest.entry.kind === "blob" ? { entryRef: manifest.entry.ref } : {}),
      },
    };
  }

  /**
   * Validates and applies a `replace` or RFC 7396 `patch` update with
   * optimistic concurrency (`ifConfigRev`). On validation error or conflict,
   * returns an error and leaves the prior instance untouched.
   */
  configureInstance(current: PaneInstance, input: ConfigureInput): ContractResult<ConfigureOutcome> {
    const entry = this.items.get(current.widgetId);
    if (!entry) {
      return { ok: false, error: { status: 404, code: "rc_not_found", message: `unknown widget ${current.widgetId}` } };
    }
    if (input.ifConfigRev !== undefined && input.ifConfigRev !== current.configRev) {
      return {
        ok: false,
        error: {
          status: 409,
          code: "rc_conflict",
          message: `stale configRev: expected ${current.configRev}, got ${input.ifConfigRev}`,
          currentRev: current.configRev,
        },
      };
    }
    const { manifest } = entry;
    const nextConfig =
      input.config === undefined
        ? current.config
        : input.mode === "patch"
          ? applyMergePatch(current.config, input.config)
          : { ...manifest.defaults, ...input.config };
    const nextBindings =
      input.bindings === undefined
        ? current.bindings
        : input.mode === "patch"
          ? applyMergePatch(current.bindings, input.bindings)
          : { ...input.bindings };

    const bindingErrors = validateSchemaObject(manifest.bindingsSchema, nextBindings, "bindings");
    const configErrors = validateSchemaObject(manifest.configSchema, nextConfig, "config");
    const fields = [...bindingErrors, ...configErrors];
    if (fields.length > 0) {
      return {
        ok: false,
        error: { status: 400, code: "rc_invalid", message: `invalid ${current.widgetId} configuration`, fields },
      };
    }
    const nextVersion = input.version ?? current.version;
    const nextEntryRef = input.entryRef ?? current.entryRef;
    // A live-dev publish changes only the bundle SHA, not semver: both remount.
    const applied: "live" | "remount" =
      nextVersion !== current.version || nextEntryRef !== current.entryRef ? "remount" : "live";
    return {
      ok: true,
      value: {
        instance: {
          ...current,
          version: nextVersion,
          ...(nextEntryRef ? { entryRef: nextEntryRef } : {}),
          configRev: current.configRev + 1,
          config: nextConfig,
          bindings: nextBindings,
        },
        applied,
      },
    };
  }
}

/** Bounds transient-like persisted pane UI state to <= 16 KiB JSON. */
export function boundPaneUiState(next: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(next)) return undefined;
  const encoded = JSON.stringify(next);
  if (encoded.length > MAX_PANE_UI_STATE_BYTES) return undefined;
  return JSON.parse(encoded) as Record<string, unknown>;
}

/** Doc path of a `doc:<path>` store manifest ref, or null for anything else. */
export function storeManifestDocPath(manifestRef: string | undefined): string | null {
  return /^doc:(.+)$/.exec(manifestRef?.trim() ?? "")?.[1]?.trim() || null;
}

/**
 * True when the store doc's manifest (raw JSON text) is a valid
 * `canvas.widget.v1` for the same widget whose bundle or version
 * differs from the one mounted: the pane header offers "Update available".
 */
export function isStoreManifestUpdate(mounted: WidgetManifest, docContent: string | undefined): boolean {
  if (typeof docContent !== "string") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(docContent);
  } catch {
    return false;
  }
  const checked = validateManifest(parsed);
  if (!checked.ok || checked.value.source !== "store" || checked.value.id !== mounted.id) return false;
  const next = checked.value;
  const nextRef = next.entry.kind === "blob" ? next.entry.ref : null;
  const curRef = mounted.entry.kind === "blob" ? mounted.entry.ref : null;
  return next.version !== mounted.version || nextRef !== curRef;
}
