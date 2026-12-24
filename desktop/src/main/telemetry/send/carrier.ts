/** One upload: short time limits, and an answer for everything that can go wrong (`send/carrier.rs` in axe-core). */
import { request as plainRequest, Agent as PlainAgent } from "node:http";
import { request, Agent, type AgentOptions, type RequestOptions } from "node:https";
import { CONTENT_TYPE, PATH, readReply } from "./batch";

const CONNECT_MS = 5000;
const TOTAL_MS = 20_000;
/** An answer is a few bytes; more is somebody else's page. */
const MAX_REPLY = 4096;

export type Answer =
  | { is: "stored"; id: string; latest: [number, number, number] | null }
  /** The batch itself is refused and will be again. */
  | { is: "refused" }
  /** There is no server yet. */
  | { is: "not_yet" }
  /** Not now. `after`: the seconds the other side asked to wait. */
  | { is: "later"; why: string; after?: number };

/** What a response means. Only a reply with the batch's id confirms. */
export function judge(status: number, retryAfter: string | null | undefined, body: Uint8Array): Answer {
  const after = /^\s*\d+\s*$/.test(retryAfter ?? "") ? Number(retryAfter) : undefined;
  const later = (why: string): Answer => ({ is: "later", why, after });
  if (status === 200) {
    const r = readReply(body);
    return r ? { is: "stored", id: r.id.toString("hex"), latest: r.latest } : later("the answer is not from Axe");
  }
  if ([400, 413, 415, 422].includes(status)) return { is: "refused" };
  if (status === 408) return later("no answer in time");
  if (status === 429) return later("it asked to wait");
  return later(status >= 500 ? "the server has a problem" : "the address is blocked or wrong");
}

/** Basic, to the destination itself. */
export async function direct(destination: string, batch: Uint8Array, o: { ca?: string; totalMs?: number; path?: string; type?: string } = {}): Promise<Answer> {
  const r = await exchange(destination + (o.path ?? PATH), { ...o, post: { type: o.type ?? CONTENT_TYPE, body: batch } });
  return "why" in r ? { is: "later", why: r.why } : judge(r.status, r.retryAfter, r.body);
}

type Exchanged = { status: number; retryAfter: string | undefined; body: Buffer };

/** One request (GET without `post`) on a connection and TLS session of its own, never used again, so two of them have nothing in common. It follows no redirect. `why`: there was no answer. */
export function exchange(to: string, o: { ca?: string; totalMs?: number; post?: { type: string; body: Uint8Array } } = {}): Promise<Exchanged | { why: string }> {
  return new Promise((done) => {
    const url = new URL(to);
    const tls = url.protocol === "https:";
    const options: AgentOptions = { keepAlive: false, maxCachedSessions: 0, proxyEnv: process.env };
    const agent = tls ? new Agent(options) : new PlainAgent(options);
    const opts: RequestOptions = {
      method: o.post ? "POST" : "GET",
      agent,
      ca: o.ca,
      headers: { ...(o.post && { "Content-Type": o.post.type, "Content-Length": o.post.body.length }), "User-Agent": "axe" },
      signal: AbortSignal.timeout(o.totalMs ?? TOTAL_MS),
    };
    const failed = (e: NodeJS.ErrnoException) => {
      const why = e.code === "ENOTFOUND" || e.code === "EAI_AGAIN" ? "its address was not found" : e.name === "AbortError" || e.name === "TimeoutError" ? "no answer in time" : "it could not be reached";
      done({ why });
    };
    const req = (tls ? request : plainRequest)(url, opts, (res) => {
      const parts: Buffer[] = [];
      let size = 0;
      res.on("data", (b: Buffer) => {
        size += b.length;
        if (size <= MAX_REPLY) parts.push(b);
        else res.destroy();
      });
      res.on("error", failed);
      res.on("close", () => done({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"], body: Buffer.concat(parts) }));
    });
    const connecting = setTimeout(() => req.destroy(new Error("connect timeout")), Math.min(CONNECT_MS, o.totalMs ?? CONNECT_MS));
    req.on("socket", (s) => s.once(tls ? "secureConnect" : "connect", () => clearTimeout(connecting)));
    req.on("close", () => clearTimeout(connecting));
    req.on("error", failed);
    req.end(o.post?.body);
  });
}
