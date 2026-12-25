// far(): what an install's [telemetry] endpoint points at. It decodes each upload, notes it, and passes it on to the real host.
// proxy(): a CONNECT proxy that notes each host it is asked for.
import { createServer } from "node:http";
import { connect } from "node:net";
import { zstdDecompressSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = new URL("../telemetry/", import.meta.url);
const spec = JSON.parse(readFileSync(new URL("events.json", root), "utf8"));
const dictionary = readFileSync(fileURLToPath(new URL("dictionaries/1.zdict", root)));
function fields(buf) {
  const out = []; let i = 0;
  const varint = () => { let v = 0n, s = 0n; for (;;) { const b = buf[i++]; v |= BigInt(b & 127) << s; if (b < 128) return Number(v); s += 7n; } };
  while (i < buf.length) {
    const key = varint(), n = key >>> 3, w = key & 7;
    if (w === 0) out.push([n, varint()]);
    else if (w === 5) { out.push([n, buf.readFloatLE(i)]); i += 4; }
    else if (w === 1) { out.push([n, buf.readDoubleLE(i)]); i += 8; }
    else if (w === 2) { const l = varint(); out.push([n, buf.subarray(i, i + l)]); i += l; }
    else throw new Error(`wire type ${w}`);
  }
  return out;
}
const named = (message, buf) => { const defs = Object.entries(spec.messages[message]); return fields(buf).map(([n, v]) => { const d = defs.find(([, d]) => d.number === n); return [d?.[0] ?? `#${n}`, v, d?.[1]]; }); };
export function decode(body) {
  let plain; try { plain = zstdDecompressSync(body, { dictionary }); } catch { plain = zstdDecompressSync(body); }
  const [level, inner] = named("Batch", plain)[0];
  const got = named(level === "basic" ? "Basic" : "Usage", inner);
  const name = (def, v) => { const list = Object.values(spec.names).find((_, i) => Object.keys(spec.names)[i] === def?.type); return list ? Object.keys(list).find((k) => list[k] === v) ?? v : v; };
  const plainFields = Object.fromEntries(got.filter(([, v]) => typeof v === "number").map(([n, v, d]) => [n, name(d, v)]));
  const events = got.filter(([n, v, d]) => Buffer.isBuffer(v) && d && spec.messages[d.type]).map(([, v, d]) => { const [k, e, kd] = named(d.type, v).find(([, x]) => Buffer.isBuffer(x)) ?? ["?"]; if (k !== "usage_question" || !e) return k; const c = named(kd.type, e).find(([f]) => f === "change"); return `${k}:${c ? name(c[2], c[1]) : "?"}`; });
  return { level, ...plainFields, events: events.reduce((a, n) => ((a[n] = (a[n] ?? 0) + 1), a), {}), bytes: body.length };
}
export async function far(label, { passOn = true } = {}) {
  const got = [];
  const s = createServer(async (req, res) => {
    const body = Buffer.concat(await req.toArray());
    const row = { at: Date.now(), label, method: req.method, url: req.url };
    if (req.method === "POST") { try { Object.assign(row, decode(body)); } catch (e) { row.level = "unreadable"; row.why = String(e); } }
    got.push(row);
    try {
      if (!passOn) return void res.writeHead(503).end();
      const r = await fetch("https://telemetry.axe-os.io" + req.url, { method: req.method, headers: { "content-type": req.headers["content-type"] ?? "", "user-agent": "axe" }, body: req.method === "POST" ? body : undefined });
      row.status = r.status;
      res.writeHead(r.status).end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { row.status = String(e); res.writeHead(502).end(); }
  });
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  return { got, url: `http://127.0.0.1:${s.address().port}`, posts: () => got.filter((g) => g.method === "POST"), levels: () => [...new Set(got.filter((g) => g.method === "POST").map((g) => g.level))].sort() };
}
export async function proxy() {
  const asked = [];
  const s = createServer((_q, r) => r.writeHead(502).end());
  s.on("connect", (req, client, head) => {
    asked.push({ at: Date.now(), host: req.url });
    const [host, port] = req.url.split(":");
    const up = connect(Number(port), host, () => { client.write("HTTP/1.1 200 ok\r\n\r\n"); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
    up.on("error", () => client.destroy()); client.on("error", () => up.destroy());
  });
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  return { asked, url: `http://127.0.0.1:${s.address().port}` };
}
export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
export async function until(what, f, ms, every = 1000) { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(every); } }
const results = [];
export const check = (name, ok, more = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${more ? `: ${more}` : ""}`); };
export const finish = () => { console.log(`${results.filter(Boolean).length}/${results.length} passed`); process.exit(results.every(Boolean) ? 0 : 1); };
