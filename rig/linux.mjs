// The release image's axe in clean containers. node rig/linux.mjs <image>
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { check, far, finish, proxy, sleep, until } from "./net.mjs";
const IMAGE = process.argv[2];
const HOME = "/tmp/home";
const sh = (...a) => { const r = spawnSync("docker", a, { encoding: "utf8" }); return (r.stdout ?? "") + (r.stderr ?? ""); };
let port = 18800;
/** A clean container that does nothing yet. */
function box(name, env = {}, config = "") {
  sh("rm", "-f", name);
  const e = Object.entries({ HOME, AXE_CONFIG: "", ...env }).flatMap(([k, v]) => (v === "" ? [] : ["-e", `${k}=${v}`]));
  const out = spawnSync("docker", ["run", "-d", "--name", name, "--network", "host", ...e, "--entrypoint", "sh", IMAGE, "-c", `unset AXE_CONFIG AXE_DB; mkdir -p ${HOME}/.config/axe; exec sleep 15000`], { encoding: "utf8" });
  if (out.status) throw new Error(out.stderr);
  const at = ++port, url = `http://127.0.0.1:${at}`;
  const run = (cmd, input) => { const r = spawnSync("docker", ["exec", "-i", name, "sh", "-c", `unset AXE_CONFIG AXE_DB; export AXE_SERVER=${url}; ${cmd}`], { encoding: "utf8", input }); return (r.stdout ?? "") + (r.stderr ?? ""); };
  run(`mkdir -p ${HOME}/.config/axe; cat > ${HOME}/.config/axe/config.toml`, config);
  let log = "";
  const start = async () => {
    const p = spawn("docker", ["exec", name, "sh", "-c", `unset AXE_CONFIG AXE_DB; exec axe mono --listen 127.0.0.1:${at}`]);
    const add = (b) => (log += b); p.stdout.on("data", add); p.stderr.on("data", add);
    await until(`${name} healthy`, async () => (await fetch(`${url}/healthz`).catch(() => null))?.ok, 60_000);
  };
  return { name, run, start, log: () => log };
}
const to = (f) => `[telemetry]\nendpoint = "${f.url}"\n`;
const [silent, service, usage, off, dnt, none, soon] = await Promise.all(["silent", "service", "usage", "off", "dnt", "sendoff", "soon"].map((l) => far(l)));
const px = await proxy(), pxDnt = await proxy();

const v = box("a-silent", {}, to(silent));
console.log(v.run("axe --version"), v.run("axe telemetry status"));
v.run("axe task list"); v.run("axe telemetry inspect");

const a = box("b-service", {}, to(service));
const u = box("c-usage", {}, to(usage));
const o = box("d-off", {}, to(off));
console.log("off first:", o.run("axe telemetry set basic off"));
const d = box("e-dnt", { DO_NOT_TRACK: "1" }, to(dnt));
const n = box("f-sendoff", {}, to(none) + 'send = "off"\n');
const real = box("g-real", { HTTPS_PROXY: px.url });
const realDnt = box("h-real-dnt", { HTTPS_PROXY: pxDnt.url, DO_NOT_TRACK: "1" });
// Yes three hours ago, and a finished hour in the log.
const w = box("i-soon", {}, to(soon)), t = Math.floor(Date.now() / 1000), h = Math.floor(t / 3600) * 3600 - 3600;
w.run("sh", `d=$HOME/.local/state/axe/telemetry; mkdir -p $d; echo '${JSON.stringify({ notice_at: t - 10800, usage: true, usage_at: t - 10800, asked: [t - 10800], wording: 1 })}' > $d/choices.json; echo '${JSON.stringify({ at: h, run: h, event: "process", major: 0, minor: 17, patch: 3, build: 1, after_crash: false, uptime_seconds: 3600, cpu_ms: 43.5, memory_bytes_peak: 40902656, singles_left_out: 0 })}' > $d/mono-1-${new Date(h * 1000).toISOString().slice(0, 10).replaceAll("-", "")}-1.jsonl; ls $d`);
const began = Date.now();
await Promise.all([a, u, o, d, n, real, realDnt, w].map((b) => b.start()));

// A person on a terminal: the notice is said again, then the question; yes.
const pty = `import os,pty,sys,time
pid,fd=pty.fork()
if pid==0: os.execvp("axe",["axe","telemetry","ask"])
out=b""; sent=False
while True:
    try: b=os.read(fd,4096)
    except OSError: break
    if not b: break
    out+=b
    if b"(yes/no)" in out and not sent: os.write(fd,b"yes\\n"); sent=True
print(out.decode())`;
const said = u.run("python3 -", pty);
console.log("ask on a terminal:\n" + said);
check("the question on a terminal says the notice first and takes a yes", /sends anonymous crash reports/.test(said) && /Usage is on/.test(said));
await until("Basic of the service", () => service.posts().length > 0, 240_000);
const notice = a.log().split("\n").findIndex((l) => l.includes("sends anonymous crash reports"));
check("a service writes the notice to its log, with the list's address", notice >= 0 && /github\.com\/popodidi\/axe\/tree\//.test(a.log()));
console.log(a.log().split("\n").slice(0, 12).join("\n"));
await until("Basic to the real host", () => /Last sent: 2/.test(real.run("axe telemetry status")), 240_000, 5000).catch(() => {});
console.log(real.run("axe telemetry status"));
check("without any config a release sends to telemetry.axe-os.io, and it is confirmed", px.asked.some((x) => x.host === "telemetry.axe-os.io:443") && /Last sent: 2/.test(real.run("axe telemetry status")));
console.log("hosts asked:", [...new Set(px.asked.map((x) => x.host))], "with DO_NOT_TRACK:", [...new Set(pxDnt.asked.map((x) => x.host))]);

await until("Usage", () => soon.posts().some((p) => p.level === "usage" && p.status), 63 * 60_000, 5000).catch((e) => console.log(String(e)));
// The others ran as long as that, and at least 20 minutes.
await sleep(Math.max(0, 20 * 60_000 - (Date.now() - began)));
const minutes = Math.round((Date.now() - began) / 60_000);
for (const f of [silent, service, usage, off, dnt, none, soon]) { console.log(`== ${f.got[0]?.label ?? "nothing"}`); for (const g of f.got) console.log(JSON.stringify({ ...g, at: new Date(g.at).toISOString() })); }
check("commands alone, before any notice: nothing", silent.got.length === 0);
check(`a service nobody answered: Basic only, in ${minutes} min`, service.levels().join() === "basic", service.levels().join());
check("after a yes: Basic, and Usage of a finished hour", soon.levels().join() === "basic,usage", soon.levels().join());
check("yes on a terminal: Basic at once, no Usage from before the yes", usage.posts()[0]?.level === "basic" && usage.posts().filter((p) => p.level === "usage").every((p) => p.hour * 3600 >= began / 1000));
check("the yes is told", usage.posts().some((p) => Object.keys(p.events).includes("usage_question:yes")));
check("everything was stored", [...service.posts(), ...usage.posts(), ...soon.posts()].every((p) => p.status === 200));
check(`Basic off: nothing in ${minutes} min`, off.got.length === 0);
check(`DO_NOT_TRACK=1: nothing in ${minutes} min`, dnt.got.length === 0);
check(`send = "off": nothing in ${minutes} min`, none.got.length === 0);
check("DO_NOT_TRACK=1 without a config: our host is never asked", !pxDnt.asked.some((x) => x.host.includes("axe-os.io")), JSON.stringify(pxDnt.asked.map((x) => x.host)));
console.log(sh("ps", "--format", "{{.Names}}"));
for (const b of [v, a, u, o, d, n, real, realDnt]) sh("rm", "-f", b.name);
finish();
