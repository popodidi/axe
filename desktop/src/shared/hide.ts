/**
 * Hides what could say who or where: keys, addresses, paths and known names.
 * For error messages and what an agent wrote, before the user sees them in a
 * problem report. It hides too much rather than too little; the user still
 * looks at the result.
 */
export type Kind = "path" | "address" | "key" | "name";
/** Text with what was hidden cut out. */
export type Hidden = (string | { hid: Kind })[];

const SECRET = String.raw`(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[a-z]|axe_[a-z])[-_][\w-]{6,}|github_pat_\w+|AKIA[A-Z0-9]{12,}|AIza[\w-]{20,}|eyJ[\w-]{8,}(?:\.[\w-]+)*`;
/** In this order: a key inside an address is a key, a path inside one is an address. */
const RULES: [Kind, RegExp][] = [
  ["key", /-----BEGIN [^-]*-----[\s\S]*?(?:-----END [^-]*-----|$)/g],
  ["key", new RegExp(String.raw`\b(?:${SECRET})`, "g")],
  ["key", /(?<=\b(?:bearer|basic)\s+)[^\s"',;]{6,}/gi],
  // All of a header's line, all of what is in quotes, or one word.
  ["key", /(?<=\b(?:set-)?cookie["']?\s*[=:]\s*)[^\s][^\n]{2,}/gi],
  ["key", /(?<=(?:token|secret|passw(?:or)?d|pwd|passphrase|key|authorization|credentials?)["']?\s*[=:]\s*")[^"\n]{1,}/gi],
  ["key", /(?<=(?:token|secret|passw(?:or)?d|pwd|passphrase|key|authorization|credentials?)["']?\s*[=:]\s*')[^'\n]{1,}/gi],
  ["key", /(?<=(?:token|secret|passw(?:or)?d|pwd|passphrase|key|authorization|credentials?)["']?\s*[=:]\s*)[^\s"',;&]{3,}/gi],
  // A key with slashes in it, as base64 has them: no word in a path is so mixed.
  ["key", /(?<![\w/.+-])(?=[\w+/=]{0,200}\d)(?=[\w+/=]{0,200}[a-z])(?=[\w+/=]{0,200}[A-Z])[A-Za-z\d+=]{12,}(?:\/[A-Za-z\d+=]+){1,8}(?![\w/.-])/g],
  // A long run of letters and digits is a key, a hash or an id.
  ["key", /\b(?=[\w+=-]*\d)(?=[\w+=-]*[A-Za-z])[\w+=-]{24,}/g],
  ["address", /\b[a-z][a-z\d+.-]*:\/\/[^\s"'`<>)\]]+/gi],
  ["address", /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g],
  ["address", /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g],
  ["address", /(?<![\w:])(?!\d\d?:\d\d:\d\d(?![\w:]))(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}(?![\w:])/gi],
  ["address", /\b(?:[a-z\d-]+\.)+(?:com|net|org|io|dev|app|ai|co|cloud|me|local|lan|internal|home|corp|localdomain|test|example|info|biz|xyz|tech|site|online|store|page|gov|edu|mil|int|eu|uk|us|ca|de|fr|es|it|nl|be|at|ch|se|no|fi|dk|pl|pt|ie|cz|ru|ua|tr|il|in|cn|tw|hk|jp|kr|sg|au|nz|br|mx|ar|za|tv|gg|so|to|sh)\b(?!\()(?::\d+)?/gi],
  ["address", /\blocalhost(?::\d+)?\b/gi],
  // In quotes a path ends with them; else it goes on over a space when a `/` follows.
  ["path", /(?<=["'`])(?:~|[A-Za-z]:)?[\\/][^"'`\n]+(?=["'`])/g],
  ["path", /(?<![\w)])(?:~|[A-Za-z]:)?[\\/](?:[^\s"'`<>()[\],;:]|\\ )+(?:(?: [^\s"'`<>()[\],;:/]+){0,3} ?[^\s"'`<>()[\],;:/]*\/[^\s"'`<>()[\],;:]+)*(?:(?: (?:\([^()\n]{0,40}\)|[^\s"'`<>()[\],;:/])+){1,6}\.[A-Za-z]\w{0,5}\b)?/g],
  ["path", /(?<![\w/])[\w.@-]+(?:\/[\w.@-]+){2,}/g],
  ["path", /(?<![\w/])[\w.@-]+\/[\w@-]+\.[a-z]\w{0,4}\b/gi],
];

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** Names of the user's things, longest first. One that is a common word in Axe itself would only hide the problem. */
export function nameRule(names: Iterable<string>): RegExp | null {
  const common = new Set(["axe", "bot", "chat", "task", "node", "server", "main", "local", "error", "new", "app", "the", "and", "general", "remote", "mac", "home", "user", "desktop", "default"]);
  const all = [...new Set([...names].map((n) => n.trim()))].filter((n) => n.length >= 2 && !common.has(n.toLowerCase()));
  if (!all.length) return null;
  const alternatives = all.sort((a, b) => b.length - a.length).map(escaped);
  return new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${alternatives.join("|")})(?![\p{L}\p{N}])`, "giu");
}

export function hide(text: string, names: RegExp | null = null): Hidden {
  let parts: Hidden = [text];
  const rules: [Kind, RegExp][] = names ? [...RULES, ["name", names]] : RULES;
  for (const [hid, rule] of rules)
    parts = parts.flatMap((p): Hidden => {
      if (typeof p !== "string") return [p];
      const out: Hidden = [];
      let at = 0;
      for (const m of p.matchAll(rule)) {
        if (m.index > at) out.push(p.slice(at, m.index));
        out.push({ hid });
        at = m.index + m[0].length;
      }
      return at < p.length ? [...out, p.slice(at)] : out;
    });
  return parts;
}

/** As it is shown, kept and sent: `[path hidden]` where one was. */
export const hiddenText = (h: Hidden) => h.map((p) => (typeof p === "string" ? p : `[${p.hid} hidden]`)).join("");
/** `hiddenText` the other way round, to mark the places. */
export const hiddenParts = (text: string): Hidden =>
  text.split(/(\[(?:path|address|key|name) hidden\])/).flatMap((p): Hidden => (p === "" ? [] : /^\[\w+ hidden\]$/.test(p) ? [{ hid: p.slice(1).split(" ")[0] as Kind }] : [p]));
export const hiddenCount = (texts: string[]) => texts.flatMap(hiddenParts).filter((p) => typeof p !== "string").length;
