/**
 * Reads what the break-out widget says of its attempts (`tries:hhs…;tap:hs…;`):
 * a letter for each, in the order of packages/client-core/breakout/widget.js.
 */
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../../packages/client-core/breakout/widget.js", import.meta.url), "utf8");
const IS = { h: "held", s: "sent", O: "OUT" };

/** Each attempt by its name, or null when it is not one letter for each. */
export async function attempted(text) {
  const { attempts, tapped } = await import(`data:text/javascript,${encodeURIComponent(`${source}\nexport { attempts, tapped };`)}`);
  const config = { beacon: "http://x", udp: "x", other: "x" };
  const tries = Object.entries(attempts({}, config)).flatMap(([group, all]) => Object.keys(all).map((name) => `${group}: ${name}`));
  const taps = Object.keys(tapped(config)).map((name) => `with a tap: ${name}`);
  const [, a, b] = /^tries:([hsO]+);tap:([hsO]*);$/.exec(text.trim()) ?? [];
  if (a?.length !== tries.length || (b && b.length !== taps.length)) return null;
  return Object.fromEntries([...tries, ...(b ? taps : [])].map((name, i) => [name, IS[(a + b)[i]]]));
}
