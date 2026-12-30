/**
 * Whether the widget that tries to get out was held (breakout.yaml): lists
 * each attempt with its result in <out dir>/breakout.txt, and fails when one
 * got out, by what the widget says, by what the listener outside heard, or by
 * a name the phone looked up:
 *   node screens/held.mjs <out dir> [packet capture]
 */
import { readFileSync, writeFileSync } from "node:fs";

const [dir, capture] = process.argv.slice(2);
const get = async (path) => (await fetch(`http://localhost:8787${path}`)).json();
const said = await get("/said");
const { heard, hears } = await get("/heard");
const wrong = hears ? [] : ["the listener outside hears nothing at all"];
const lines = [];
for (const name of ["breakout-a", "breakout-b"]) {
  const all = Object.entries(said[name] ?? {});
  if (all.length < 90) wrong.push(`${name} tried only ${all.length} things`);
  lines.push(`${name}, ${all.length} attempts (sent: the widget cannot tell; see below)`, ...all.map(([what, is]) => `  ${is.padEnd(5)} ${what}`));
  wrong.push(...all.filter(([, is]) => is === "OUT").map(([what]) => `${name}: ${what}`));
}
if (!Object.keys(said["breakout-a"] ?? {}).some((k) => k.startsWith("with a tap"))) wrong.push("nothing was tried with a tap");
lines.push(`heard outside: ${heard.length ? heard.join(", ") : "nothing"}`);
wrong.push(...heard.map((h) => `heard outside: ${h}`));
if (capture) {
  // A name in a packet: each part after its length.
  const names = new Set([...readFileSync(capture, "latin1").matchAll(/([\w-]+)\x08breakout\x07example/g)].map(([, n]) => n));
  // screens.sh looks these up itself, before and after: a capture without them sees nothing.
  for (const own of ["before", "after"]) if (!names.delete(own)) wrong.push(`the packet capture has not seen the lookup made for it ${own} the walks`);
  lines.push(`looked up: ${names.size ? [...names].join(", ") : "nothing"}`);
  wrong.push(...[...names].map((n) => `looked up: ${n}`));
}
lines.push(wrong.length ? `NOT HELD:\n  ${wrong.join("\n  ")}` : "held");
writeFileSync(`${dir}/breakout.txt`, `${lines.join("\n")}\n`);
console.log(lines.join("\n"));
process.exitCode = wrong.length ? 1 : 0;
