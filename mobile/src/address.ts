/**
 * Which addresses the app connects to, and how. HTTPS works for any name.
 * Plain HTTP works only for the names iOS treats as local (`.local`, a name
 * without a dot, a private IP address), and only after the person allowed it
 * for that address. No name is built in.
 *
 * Parsed by hand, not with `URL`: the app's JavaScript and the phone's network
 * code must not read one address in two ways, so odd spellings are refused.
 */
export type Address = {
  /** `host[:port]`, lower case. */
  host: string;
  /** Plain HTTP may be allowed for it. */
  local: boolean;
  /** The person typed `http://`. */
  typedHttp: boolean;
};

const quad = (s: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1);
  // `010` is octal to some parsers.
  if (parts.some((p) => p.length > 1 && p.startsWith("0"))) return null;
  const n = parts.map(Number);
  return n.every((x) => x <= 255) ? n : null;
};

const privateV4 = ([a, b]: number[]) =>
  a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);

/** `text` as an address, or null when it is not one. */
export function parseAddress(text: string): Address | null {
  const m = /^(?:(https?):\/\/)?(\[[0-9a-f:]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?\/?$/i.exec(text.trim());
  if (!m) return null;
  const name = m[2].toLowerCase();
  const port = m[3] === undefined ? "" : `:${Number(m[3])}`;
  if (port && (Number(m[3]) < 1 || Number(m[3]) > 65535)) return null;
  const typedHttp = m[1]?.toLowerCase() === "http";
  const address = (local: boolean): Address => ({ host: name + port, local, typedHttp });

  if (name.startsWith("[")) {
    const ip = name.slice(1, -1);
    if (!ip.includes(":")) return null;
    return address(ip === "::1" || /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip));
  }
  const labels = name.split(".");
  if (labels.some((l) => !/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/.test(l))) return null;
  const last = labels[labels.length - 1];
  // A last label that is a number makes the whole name an IP address (`127.1`, `2130706433`, `0x7f.1`).
  if (/^(\d+|0x[0-9a-f]*)$/.test(last)) {
    const ip = quad(name);
    return ip && address(privateV4(ip));
  }
  return address(labels.length === 1 || last === "local");
}

/** A key goes into a request header: printable ASCII only. */
export const validKey = (key: string) => /^[\x21-\x7e]+$/.test(key);
