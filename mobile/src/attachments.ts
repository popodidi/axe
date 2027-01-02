/**
 * The photos, files and long pasted texts in each message box. A copy of each is
 * kept on the phone until its message is sent, so an upload can be tried again,
 * also after the app ended. Photos lose the place they were taken at on the way
 * in (src/photo.ts). What broke off goes on by itself once the server is back.
 */
import type { Attachment } from "@axe-os/api-types";
import { attachmentRoom, filenameOfPastedText, freeName, LONG_PASTE_MIME, titleOfPastedText, tooLarge, TOO_MANY_ATTACHMENTS } from "@axe-os/client-core";
import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { fileName, keepCopy } from "./files-kept";
import { cleaned, pictureKind } from "./photo";
import type { Store } from "./writing";

export type Attached = {
  id: string;
  name: string;
  mime: string;
  size: number;
  image: boolean;
  status: "uploading" | "ready" | "failed";
  /** Its copy on the phone, by name; none before it is made, or where it is not taken at all. */
  file?: string;
  /** Once the server has it. */
  att?: Attachment;
  error?: string;
  /** The connection broke off: it goes on when that is back. */
  cut?: boolean;
  /** A long pasted text: its first line. */
  pasted?: string;
  /** What to show before the copy is there. */
  uri?: string;
  /** How much of it the server has, 0 to 1. */
  part?: number;
};

/** What a picker or a paste gives. `photo`: from the photos, the camera or the clipboard, so a picture for sure. `temp`: a copy made for the app, which deletes it. */
export type Picked = { uri: string; name?: string | null; mime?: string | null; photo?: boolean; temp?: boolean };

export type Upload = (file: File, mime: string, signal: AbortSignal, onPart: (part: number) => void) => Promise<{ status: number; body: string }>;

const NAME = "axe.attached";
const none: Attached[] = [];
/** An upload of which nothing moves this long is cut off: the system may wait for good. */
const STILL_MS = 45_000;

export const UNREADABLE = "It could not be read";
export const NO_SERVER = "The server can't be reached";
export const NOT_ALLOWED = "Your sign-in does not allow attaching files";

const folder = () => new Directory(Paths.document, "axe-attachments");
const kept = (name: string) => new File(folder(), name);
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** Where the app shows it from. */
export const uriOf = (a: Attached) => (a.file ? kept(a.file).uri : a.uri);

const remove = (file: File) => {
  try {
    if (file.exists) file.delete();
  } catch {
    // The next start of the app sweeps it out.
  }
};

/** Copies each sent file into the phone's file cache so showing it in the chat needs no download. */
export async function keepSent(files: readonly Attached[]): Promise<void> {
  for (const a of files) {
    if (a.file && a.att?.sha256) await keepCopy(a.att.sha256, a.name, kept(a.file));
  }
}

/** Deletes the copies of what was sent or taken out. */
export const discard = (files: readonly Attached[]) => files.forEach((a) => a.file && remove(kept(a.file)));

const ENDING = { jpeg: /\.jpe?g$/i, png: /\.png$/i, webp: /\.webp$/i };

/** The picked file as it is sent, in this app's own folder. */
async function prepare(id: string, p: Picked, name: string): Promise<Pick<Attached, "file" | "name" | "mime" | "size" | "image">> {
  const from = new File(p.uri);
  const raw = kept(`${id}.raw`);
  try {
    await from.copy(raw);
    const handle = raw.open();
    const head = raw.size ? await handle.readBytes(Math.min(32, raw.size)) : new Uint8Array();
    handle.close();
    const kind = pictureKind(head);
    if (kind === "gif" || (!kind && !p.photo)) {
      const file = `${id}${/\.[a-z0-9]{1,10}$/i.exec(name)?.[0] ?? ""}`;
      await raw.move(kept(file));
      return { file, name, mime: kind ? "image/gif" : p.mime || from.type || "application/octet-stream", size: kept(file).size, image: !!kind };
    }
    let type: "jpeg" | "png" | "webp" = kind === "png" || kind === "webp" ? kind : "jpeg";
    let bytes = kind && kind !== "other" ? cleaned(kind, await raw.bytes()) : null;
    if (!bytes) {
      // Bots and Desktop show no HEIC. A picture drawn anew has nothing but itself.
      const drawn = await (await ImageManipulator.manipulate(raw.uri).renderAsync()).saveAsync({ format: SaveFormat.JPEG, compress: 0.92 });
      const jpeg = new File(drawn.uri);
      type = "jpeg";
      bytes = cleaned(type, await jpeg.bytes());
      remove(jpeg);
      if (!bytes) throw new Error(UNREADABLE);
    }
    const ending = type === "jpeg" ? "jpg" : type;
    const file = `${id}.${ending}`;
    await kept(file).write(bytes);
    return { file, name: ENDING[type].test(name) ? name : `${name.replace(/\.[a-z0-9]{1,5}$/i, "")}.${ending}`, mime: `image/${type}`, size: bytes.length, image: true };
  } finally {
    // Not `raw`: once moved, that is the file at its new place.
    remove(kept(`${id}.raw`));
    if (p.temp) remove(from);
  }
}

export class Attachments {
  private boxes: Record<string, Attached[]> = {};
  private listeners = new Set<() => void>();
  private live = new Map<string, AbortController>();
  /** One photo at a time is in memory. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly upload: Upload,
    /** The largest file the server takes, where it says. */
    private readonly most: () => number | null,
  ) {
    try {
      const saved = JSON.parse(store.read(NAME) ?? "{}") as Record<string, Attached[]>;
      this.boxes = Object.fromEntries(Object.entries(saved).map(([at, list]) => [at, list.map((a) => (a.att || (a.status === "failed" && !a.cut) ? a : { ...a, status: "failed" as const, cut: true, error: NO_SERVER }))]));
    } catch {
      // Unreadable: start empty.
    }
  }

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  };

  in = (at: string): Attached[] => this.boxes[at] ?? none;

  private put(at: string, list: Attached[], save = true) {
    const { [at]: _, ...rest } = this.boxes;
    this.boxes = list.length ? { ...rest, [at]: list } : rest;
    if (save) this.save();
    for (const cb of this.listeners) cb();
  }

  private save() {
    const all = Object.entries(this.boxes).map(([at, list]) => [at, list.filter((a) => a.file).map(({ uri: _, part: __, ...a }) => a)] as const);
    this.store.write(NAME, JSON.stringify(Object.fromEntries(all.filter(([, list]) => list.length))));
  }

  /** Which box it is in now: a box may get its chat while a file is on its way. */
  private whereIs = (id: string) => Object.keys(this.boxes).find((at) => this.boxes[at]!.some((a) => a.id === id));

  private change(id: string, patch: Partial<Attached>, save = true) {
    const at = this.whereIs(id);
    if (at !== undefined) this.put(at, this.boxes[at]!.map((a) => (a.id === id ? { ...a, ...patch } : a)), save);
  }

  /** Puts files in a box and uploads them. Answers what the person should know, if anything. */
  add(at: string, picked: readonly Picked[]): string | null {
    const fit = picked.slice(0, attachmentRoom(this.in(at)));
    const left = picked.slice(fit.length);
    const now = fit.map((p): [Picked, Attached] => {
      const name = fileName(p.name || (p.photo ? "photo.jpg" : p.uri.split("/").pop()!), "file");
      return [p, { id: newId(), name, mime: p.mime ?? "", size: 0, image: !!p.photo, status: "uploading", uri: p.uri }];
    });
    if (now.length) this.put(at, [...this.in(at), ...now.map(([, a]) => a)]);
    for (const [p, a] of now) this.turn = this.turn.then(() => this.take(p, a));
    for (const p of left) if (p.temp) remove(new File(p.uri));
    return left.length ? `${TOO_MANY_ATTACHMENTS}: ${left.length} ${left.length === 1 ? "was" : "were"} not added` : null;
  }

  private async take(p: Picked, { id, name }: Attached) {
    if (this.whereIs(id) === undefined) return p.temp && remove(new File(p.uri));
    try {
      const { size } = new File(p.uri);
      const over = tooLarge(name, size, this.most());
      if (over) {
        if (p.temp) remove(new File(p.uri));
        return this.change(id, { status: "failed", error: over, uri: undefined });
      }
      folder().create({ intermediates: true, idempotent: true });
      const ready = await prepare(id, p, name);
      const at = this.whereIs(id);
      if (at === undefined) return remove(kept(ready.file!));
      this.change(id, { ...ready, name: freeName(ready.name, this.in(at).filter((a) => a.id !== id && a.file).map((a) => a.name)), uri: undefined });
      void this.send(id);
    } catch {
      this.change(id, { status: "failed", error: UNREADABLE, uri: undefined });
    }
  }

  /** A long pasted text, as Desktop has it. */
  async addText(at: string, text: string): Promise<string | null> {
    if (!attachmentRoom(this.in(at))) return TOO_MANY_ATTACHMENTS;
    const id = newId();
    const bytes = new TextEncoder().encode(text);
    const name = filenameOfPastedText(this.in(at).map((a) => a.name));
    this.put(at, [...this.in(at), { id, name, mime: LONG_PASTE_MIME, size: bytes.length, image: false, status: "uploading", pasted: titleOfPastedText(text) }]);
    try {
      folder().create({ intermediates: true, idempotent: true });
      const file = `${id}.txt`;
      await kept(file).write(bytes);
      if (this.whereIs(id) === undefined) remove(kept(file));
      else {
        this.change(id, { file });
        void this.send(id);
      }
    } catch {
      this.change(id, { status: "failed", error: UNREADABLE });
    }
    return null;
  }

  private async send(id: string) {
    const at = this.whereIs(id);
    const a = at !== undefined && this.in(at).find((x) => x.id === id);
    if (!a || !a.file) return;
    if (!kept(a.file).exists) return this.change(id, { status: "failed", error: UNREADABLE, cut: undefined, file: undefined });
    this.live.get(id)?.abort();
    const ac = new AbortController();
    this.live.set(id, ac);
    const mine = () => this.live.get(id) === ac;
    const over = tooLarge(a.name, a.size, this.most());
    if (over) {
      this.live.delete(id);
      return this.change(id, { status: "failed", error: over, cut: undefined });
    }
    this.change(id, { status: "uploading", error: undefined, cut: undefined, part: undefined });
    let still = setTimeout(() => ac.abort(), STILL_MS);
    let shown = 0;
    let fail: Partial<Attached>;
    try {
      const { status, body } = await this.upload(kept(a.file), a.mime, ac.signal, (part) => {
        clearTimeout(still);
        still = setTimeout(() => ac.abort(), STILL_MS);
        // Each step is drawn: not every kilobyte is one.
        if (!mine() || part < shown + 0.05) return;
        shown = part;
        this.change(id, { part }, false);
      });
      const said = read(body);
      if (status >= 200 && status < 300 && /^[0-9a-f]{64}$/.test(said.sha256 ?? "")) {
        if (mine()) this.change(id, { status: "ready", att: { sha256: said.sha256!, name: a.name, mime: a.mime, size: a.size }, part: undefined });
        return;
      }
      fail = { error: status === 401 || status === 403 ? NOT_ALLOWED : `The server did not take it: ${said.error ?? `HTTP ${status}`}` };
    } catch {
      fail = { error: NO_SERVER, cut: true };
    } finally {
      clearTimeout(still);
    }
    if (mine()) this.change(id, { status: "failed", part: undefined, ...fail });
  }

  retry(at: string, id: string) {
    const a = this.in(at).find((x) => x.id === id);
    if (!a || a.status !== "failed" || !a.file) return;
    if (!attachmentRoom(this.in(at))) return this.change(id, { error: TOO_MANY_ATTACHMENTS, cut: undefined });
    void this.send(id);
  }

  /** The server is there again: what broke off goes on, in this server's boxes. */
  resume(place: string) {
    for (const [at, list] of Object.entries(this.boxes)) if (at.startsWith(place)) for (const a of list) if (a.status === "failed" && a.cut) this.retry(at, a.id);
  }

  remove(at: string, id: string) {
    this.stop([id]);
    discard(this.in(at).filter((a) => a.id === id));
    this.put(at, this.in(at).filter((a) => a.id !== id));
  }

  /** Takes a long pasted text out again, to stand in the box itself; null: it is not there. */
  async asText(at: string, id: string): Promise<string | null> {
    const a = this.in(at).find((x) => x.id === id);
    const text = a?.pasted !== undefined && a.file ? await kept(a.file)
            .bytes()
            .then((b) => new TextDecoder().decode(b))
            .catch(() => null) : null;
    if (text === null || !this.in(at).includes(a!)) return null;
    this.remove(at, id);
    return text;
  }

  private stop(ids: string[]) {
    for (const id of ids) {
      const ac = this.live.get(id);
      this.live.delete(id);
      ac?.abort();
    }
  }

  /** Empties the box of these, for the message that takes them along with their copies. */
  handOver(at: string, files: readonly Attached[]) {
    const gone = new Set(files.map((a) => a.id));
    this.put(at, this.in(at).filter((a) => !gone.has(a.id)));
  }

  /** Files of a message that comes back into the box, before what is there. */
  putBack(at: string, files: readonly Attached[]) {
    if (files.length) this.put(at, [...files, ...this.in(at)]);
  }

  move(from: string, to: string) {
    const files = this.in(from);
    if (!files.length) return;
    this.put(from, []);
    this.put(to, [...this.in(to), ...files]);
  }

  /** Forgets the boxes of one server. */
  drop(place: string) {
    for (const at of Object.keys(this.boxes).filter((k) => k.startsWith(place))) {
      this.stop(this.in(at).map((a) => a.id));
      discard(this.in(at));
      this.put(at, []);
    }
  }

  /** Deletes copies nothing needs any more; `others`: those with messages not sent yet. */
  sweep(others: readonly Attached[]) {
    try {
      const needed = new Set([...others, ...Object.values(this.boxes).flat()].map((a) => a.file));
      const dir = folder();
      if (dir.exists) for (const f of dir.list()) if (f instanceof File && !needed.has(f.uri.split("/").pop())) remove(f);
    } catch {
      // The next start tries again.
    }
  }
}

function read(body: string): { sha256?: string; error?: string } {
  try {
    return (JSON.parse(body) as object) ?? {};
  } catch {
    return {};
  }
}
