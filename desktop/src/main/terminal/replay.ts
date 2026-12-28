/** The end of a session's output, for a view that joins it later. */
export const REPLAY_BYTES = 256 * 1024;
const SLACK = 64 * 1024;
const NEWLINE = 0x0a;
const ESCAPE = 0x1b;

export class Replay {
  private chunks: Uint8Array[] = [];
  private size = 0;
  /** The terminal modes (full screen, mouse, paste) set in what was cut off. */
  private readonly modes = new Map<string, "h" | "l">();

  push(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.size += bytes.byteLength;
    if (this.size > REPLAY_BYTES + SLACK) this.cut();
  }

  private cut(): void {
    const all = Buffer.concat(this.chunks);
    let at = all.length - REPLAY_BYTES;
    // Not inside a line or a control sequence.
    while (at < all.length && all[at] !== NEWLINE && all[at] !== ESCAPE) at++;
    if (all[at] === NEWLINE) at++;
    for (const [, names, set] of all.toString("latin1", 0, at).matchAll(/\x1b\[\?([\d;]+)([hl])/g)) {
      for (const name of names.split(";")) this.modes.set(name, set as "h" | "l");
    }
    const rest = Buffer.from(all.subarray(at));
    this.chunks = [rest];
    this.size = rest.length;
  }

  bytes(): Uint8Array {
    const modes = [...this.modes].map(([name, set]) => `\x1b[?${name}${set}`).join("");
    return Buffer.concat([Buffer.from(modes), ...this.chunks]);
  }
}
