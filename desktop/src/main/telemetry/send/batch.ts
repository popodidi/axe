/**
 * A batch of telemetry as bytes: the writer of the Rust library in
 * `telemetry/` at the top of the repository, for Axe Desktop. Both take what
 * an event may hold from the same public list (telemetry/events.json, made
 * from events.proto), and the tests compare them byte for byte.
 */
import { promisify } from "node:util";
import { constants, zstdCompress } from "node:zlib";
import spec from "../../../../../telemetry/events.json";
import dictionaryUrl from "../../../../../telemetry/dictionaries/1.zdict?url&inline";

type FieldDef = { number: number; type: string; repeated?: boolean };
type Field = FieldDef & { name: string };
const messages = new Map(
  Object.entries(spec.messages as Record<string, Record<string, FieldDef>>).map(([name, fields]) => [
    name,
    new Map(Object.entries(fields).map(([f, d]): [string, Field] => [f, { ...d, name: f }]).sort(([, a], [, b]) => a.number - b.number)),
  ]),
);
const lists = new Map(Object.entries(spec.names as Record<string, Record<string, number>>).map(([name, items]) => [name, new Map(Object.entries(items))]));
const OTHER = 1;

export const PATH = "/v1/batches";
export const CONTENT_TYPE = "application/vnd.axe.telemetry";
/** As the reader's limit. */
const MAX_BYTES = 256 << 10;

export type LogLine = Readonly<Record<string, unknown>>;
export type Event = { name: string; at: number; session?: Buffer; line: LogLine };
export type Sender = { app: string; version: string; release: string; os: string; arch: string };
export type Batch = {
  id: Buffer;
  /** The day (Basic) or first hour (Usage) it is about, since 1970. */
  level: { basic: true; day: number } | { basic: false; hour: number; installId: Buffer };
  sender: Sender;
  lost: { batches: number; events: number };
  events: Event[];
};

/** Four binary digits after the first: at most about 3% off. */
export function rounded(v: number): number {
  const f = new Float32Array([v]);
  const bits = new Uint32Array(f.buffer);
  if (!Number.isFinite(f[0]) || f[0] < 1.1754943508222875e-38) return 0;
  const kept = bits[0] >>> 19 << 19;
  bits[0] = (bits[0] + (1 << 18)) >>> 19 << 19;
  if (!Number.isFinite(f[0])) bits[0] = kept;
  return f[0];
}

class Out {
  private readonly parts: Uint8Array[] = [];
  private varint(n: number) {
    const b: number[] = [];
    for (; n >= 128; n = Math.floor(n / 128)) b.push((n % 128) | 128);
    b.push(n);
    this.parts.push(Uint8Array.from(b));
  }
  /** A field that is 0 is not written. */
  number(field: number, n: number) {
    if (n === 0) return;
    this.varint(field * 8);
    this.varint(n);
  }
  float(field: number, n: number) {
    if (n === 0) return;
    this.varint(field * 8 + 5);
    const b = Buffer.alloc(4);
    b.writeFloatLE(n);
    this.parts.push(b);
  }
  bytes(field: number, b: Uint8Array) {
    this.varint(field * 8 + 2);
    this.varint(b.length);
    this.parts.push(b);
  }
  end() {
    return Buffer.concat(this.parts);
  }
}

const eventOf = (level: Batch["level"]) => messages.get(level.basic ? "BasicEvent" : "UsageEvent")!;

/** Whether this level has such an event at all. */
export const listed = (level: Batch["level"], event: string) => messages.has(eventOf(level).get(event)?.type ?? "");

/** The listed fields of `line`; one of the wrong kind is left out, and a name that is not on its list is `other`. */
function fieldsOf(message: string, line: LogLine): Buffer {
  const out = new Out();
  for (const f of messages.get(message)!.values()) {
    const v = line[f.name];
    const list = lists.get(f.type);
    if (list) {
      if (typeof v === "string") out.number(f.number, list.get(v) ?? (v === "none" ? 0 : OTHER));
    } else if (f.type === "bool") out.number(f.number, v === true ? 1 : 0);
    else if (f.type === "float") out.float(f.number, typeof v === "number" ? rounded(v) : 0);
    else if (f.type === "uint32" || f.type === "uint64") out.number(f.number, typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);
  }
  return out.end();
}

/** The protobuf message, before compression. */
export function plain(b: Batch): Buffer {
  const { level, sender } = b;
  const kind = messages.get(level.basic ? "Basic" : "Usage")!;
  const at = (field: string) => kind.get(field)!.number;
  const start = level.basic ? level.day * 86_400 : level.hour * 3600;
  const out = new Out();
  out.bytes(at("batch_id"), b.id);
  if (!level.basic) out.bytes(at("install_id"), level.installId);
  for (const field of ["app", "release", "os", "arch"] as const) out.number(at(field), lists.get(kind.get(field)!.type)!.get(sender[field]) ?? OTHER);
  const [major, minor, patch] = sender.version.split(/[.\-+]/).map((p) => (/^\d+$/.test(p) ? Number(p) : 0));
  const numbers = { major, minor, patch, ...(level.basic ? { day: level.day } : { hour: level.hour }), lost_batches: b.lost.batches, lost_events: b.lost.events };
  for (const [field, n] of Object.entries(numbers)) out.number(at(field), n ?? 0);
  const sessions: Buffer[] = [];
  const holder = eventOf(level);
  const events = b.events.map((e) => {
    const of = new Out();
    if (!level.basic) {
      of.number(holder.get("minutes")!.number, Math.floor(Math.max(0, e.at - start) / 60));
      const session = e.session ?? Buffer.alloc(8);
      let i = sessions.findIndex((s) => s.equals(session));
      if (i < 0) i = sessions.push(session) - 1;
      of.number(holder.get("session")!.number, i);
    }
    const f = holder.get(e.name)!;
    of.bytes(f.number, fieldsOf(f.type, e.line));
    return of.end();
  });
  if (sessions.length) out.bytes(at("sessions"), Buffer.concat(sessions));
  for (const e of events) out.bytes(at("events"), e);
  const top = new Out();
  top.bytes(messages.get("Batch")!.get(level.basic ? "basic" : "usage")!.number, out.end());
  return top.end();
}

export const dictionary = Buffer.from(dictionaryUrl.slice(dictionaryUrl.indexOf(",") + 1), "base64");

/** The bytes to upload, or null when they are more than the other side takes. */
export async function write(b: Batch): Promise<Buffer | null> {
  const out = await promisify(zstdCompress)(plain(b), { dictionary, params: { [constants.ZSTD_c_compressionLevel]: 9 } });
  return out.length <= MAX_BYTES ? out : null;
}

/** The batch id a reply confirms and the newest version it names; null when it is anything else, such as the page of a hotel's network. */
export function readReply(b: Uint8Array): { id: Buffer; latest: [number, number, number] | null } | null {
  const reply = messages.get("Reply")!;
  let at = 0;
  const varint = () => {
    for (let n = 0, scale = 1; at < b.length && scale < 2 ** 53; scale *= 128) {
      const x = b[at++];
      n += (x & 127) * scale;
      if (x < 128) return n;
    }
    return null;
  };
  let id: Buffer | null = null;
  const latest = [0, 0, 0] as [number, number, number];
  while (at < b.length) {
    const key = varint();
    if (key === null) return null;
    const field = Math.floor(key / 8);
    if (key % 8 === 0) {
      const n = varint();
      if (n === null) return null;
      const i = ["latest_major", "latest_minor", "latest_patch"].findIndex((f) => reply.get(f)!.number === field);
      if (i >= 0) latest[i] = n;
    } else {
      const len = key % 8 === 2 ? varint() : key % 8 === 1 ? 8 : key % 8 === 5 ? 4 : null;
      if (len === null || at + len > b.length) return null;
      if (field === reply.get("batch_id")!.number) id = Buffer.from(b.subarray(at, at + len));
      at += len;
    }
  }
  return id?.length === 16 ? { id, latest: latest.some((n) => n > 0) ? latest : null } : null;
}
