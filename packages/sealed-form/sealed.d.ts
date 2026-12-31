// Types for sealed.js (the sealed form crypto and field checks).

export const PREFIX: "sealed.v1.";
export const VERSION: 1;
export const MESSAGE_VERSION: 1;

/** The WebCrypto a sealing runs on; the engine's own (`globalThis.crypto`) when none is passed. */
export type SealCrypto = Pick<Crypto, "subtle" | "getRandomValues">;

export type FieldKind = "secret" | "text" | "code" | "choice" | "file";

/** A field's format check (`check` in the spec); lengths in characters. */
export type Check = {
  prefix?: string;
  min?: number;
  max?: number;
  chars?: "digits" | "nospace";
};

export type Field = {
  name: string;
  label?: string;
  type: FieldKind;
  required?: boolean;
  /** Most bytes of the value (a file's decoded size). */
  max?: number;
  choices?: string[];
  env?: string;
  check?: Check;
};

/** A signed form spec, as the link carries it. */
export type Spec = {
  v: 1;
  /** The form id: 32 hex digits. */
  form: string;
  /** The signing and sealing key: an uncompressed P-256 point, base64url. */
  pubkey: string;
  dispatcher: string;
  expires: string;
  purpose?: string;
  from?: string;
  fields: Field[];
  [k: string]: unknown;
};

export type OpenedSpec = {
  spec: Spec;
  rawKey: Uint8Array<ArrayBuffer>;
  /** `SHA256:` and eight groups of four hex digits. */
  fingerprint: string;
  /** The expiry, epoch milliseconds. */
  expires: number;
};

/** A field value: text, or a file's `{size}` for the size check. */
export type FieldValue = string | { size: number } | null | undefined;

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer>;
export function b64urlEncode(bytes: Uint8Array): string;
export function b64Encode(bytes: Uint8Array): string;
/** The `f=` token from a URL's fragment or, as a fallback, its query. */
export function tokenFrom(hash: string | null | undefined, search?: string | null): string | null;
export function fingerprint(rawKey: Uint8Array, crypto?: SealCrypto): Promise<string>;
/** Verifies the token's signature, expiry and fields; throws on any mismatch. */
export function openSpec(token: string, now?: number, crypto?: SealCrypto): Promise<OpenedSpec>;
/**
 * The spec's shape (form id, expiry, fields) without checking its signature:
 * for laying out a form something else seals (no WebCrypto needed). Throws on
 * a bad shape or past the expiry. Never seal to a key it returns.
 */
export function peekSpec(token: string, now?: number): { spec: Spec; expires: number };
/** Encrypts `values` to the spec's key; returns `sealed.v1.<form>.<…>`. */
export function seal(spec: Spec, rawKey: Uint8Array, values: Record<string, unknown>, crypto?: SealCrypto): Promise<string>;
/** The first problem with `v` under a format check (follows the field's label), or null. */
export function formatProblem(check: Check | null | undefined, v: string): string | null;
/** One field's problem with its raw value, or null. */
export function fieldProblem(f: Field, v: FieldValue): string | null;
/** The first problem of any field, or null. */
export function checkValues(spec: Pick<Spec, "fields">, values: Record<string, FieldValue>): string | null;

export type MessageHeader = { v: 1; id: string; salt: string; iter: number; expires: string; [k: string]: unknown };
export type ParsedMessage = { header: MessageHeader; aad: string; data: Uint8Array<ArrayBuffer>; expires: number };

export function messageFrom(hash: string | null | undefined): string | null;
export function parseMessage(text: string): ParsedMessage;
export function replyKey(passphrase: string, salt: string, iter: number): Promise<CryptoKey>;
export function replyKeyBits(passphrase: string, salt: string, iter: number): Promise<Uint8Array<ArrayBuffer>>;
export function importReplyKey(raw: Uint8Array): Promise<CryptoKey>;
export function wrapReplyKey(
  prf: BufferSource,
  prfSalt: BufferSource,
  raw: BufferSource,
  keyId: string,
): Promise<{ iv: string; wrapped: string }>;
export function unwrapReplyKey(
  prf: BufferSource,
  prfSalt: BufferSource,
  entry: { iv: string; wrapped: string },
  keyId: string,
): Promise<CryptoKey>;
export function openMessage(msg: ParsedMessage, key: CryptoKey, now?: number): Promise<Record<string, unknown>>;
