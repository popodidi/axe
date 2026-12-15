/**
 * HTTPS in front of a local axe, for the Electron check of a remote
 * profile over TLS: a throwaway CA and a `localhost` certificate (openssl),
 * the CA trusted only inside the test's own HOME (an NSS database, which
 * Chromium's network stack reads on Linux) and by Main's WebSocket client
 * (`NODE_EXTRA_CA_CERTS`), and a proxy that forwards requests and
 * WebSocket upgrades. It counts the upgrades it holds open, so the test can
 * see the chat socket close when the profile goes inactive.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:https";
import { connect, type Socket } from "node:net";
import { join } from "node:path";

const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
};

export function makeCerts(dir: string) {
  mkdirSync(dir, { recursive: true });
  const f = (n: string) => join(dir, n);
  run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=axe desktop test CA", "-keyout", f("ca.key"), "-out", f("ca.pem"), "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
  run("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", f("leaf.key"), "-out", f("leaf.csr")]);
  writeFileSync(f("leaf.ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
  run("openssl", ["x509", "-req", "-in", f("leaf.csr"), "-CA", f("ca.pem"), "-CAkey", f("ca.key"), "-CAcreateserial", "-days", "2", "-extfile", f("leaf.ext"), "-out", f("leaf.pem")]);
  return { ca: f("ca.pem"), key: f("leaf.key"), cert: f("leaf.pem") };
}

/** Trusts the CA for Chromium in `home` (Linux: ~/.pki/nssdb). */
export function trustInNss(home: string, ca: string) {
  const db = join(home, ".pki", "nssdb");
  mkdirSync(db, { recursive: true });
  run("certutil", ["-N", "-d", `sql:${db}`, "--empty-password"]);
  run("certutil", ["-A", "-d", `sql:${db}`, "-n", "axe-desktop-test-ca", "-t", "C,,", "-i", ca]);
}

export class TlsProxy {
  server!: Server;
  url = "";
  upgrades = new Set<Socket>();
  /** Every Authorization header that went through (the key did travel). */
  auth = new Set<string>();

  constructor(
    private readonly target: string,
    private readonly certs: { key: string; cert: string },
  ) {}

  async start() {
    const t = new URL(this.target);
    this.server = createServer({ key: readFileSync(this.certs.key), cert: readFileSync(this.certs.cert) }, (req, res) => {
      if (req.headers.authorization) this.auth.add(req.headers.authorization);
      const up = request({ host: t.hostname, port: t.port, method: req.method, path: req.url, headers: { ...req.headers, host: t.host } }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => res.writeHead(502).end());
      req.pipe(up);
    });
    this.server.on("upgrade", (req, socket: Socket, head) => {
      if (req.headers.authorization) this.auth.add(req.headers.authorization);
      const up = connect(Number(t.port), t.hostname, () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]!;
          lines.push(`${k}: ${k.toLowerCase() === "host" ? t.host : req.rawHeaders[i + 1]}`);
        }
        up.write(lines.join("\r\n") + "\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(socket).pipe(up);
      });
      this.upgrades.add(socket);
      const done = () => {
        this.upgrades.delete(socket);
        up.destroy();
        socket.destroy();
      };
      socket.on("close", done).on("error", done);
      up.on("close", done).on("error", done);
    });
    await new Promise<void>((res) => this.server.listen(0, "127.0.0.1", res));
    this.url = `https://localhost:${(this.server.address() as { port: number }).port}`;
  }

  stop() {
    for (const s of this.upgrades) s.destroy();
    this.server?.close();
  }
}
