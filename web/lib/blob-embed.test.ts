import { afterEach, describe, expect, it, vi } from "vitest";
import { blobApiUrl, blobEmbedSha, embedKind, probeBlob } from "./blob-embed";

const sha = "0f".repeat(32);

describe("blob embeds", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("reads only a whole blob:<sha256>", () => {
    expect(blobEmbedSha(`blob:${sha}`)).toBe(sha);
    expect(blobEmbedSha(`blob:${sha.toUpperCase()}`)).toBe(sha);
    expect(blobEmbedSha(`blob:${sha}/x`)).toBeUndefined();
    expect(blobEmbedSha(`blob:${sha.slice(1)}`)).toBeUndefined();
    expect(blobEmbedSha("blob:https://evil.test/1234")).toBeUndefined();
    expect(blobEmbedSha(`https://x/${sha}`)).toBeUndefined();
    expect(blobEmbedSha(undefined)).toBeUndefined();
    expect(blobApiUrl("http://axe.test", sha)).toBe(`http://axe.test/api/blobs/${sha}`);
  });
  it("previews by content type", () => {
    expect(embedKind("image/png")).toBe("image");
    expect(embedKind("image/svg+xml")).toBe("image");
    expect(embedKind("video/webm")).toBe("video");
    expect(embedKind("audio/mpeg")).toBe("audio");
    expect(embedKind("application/pdf")).toBe("pdf");
    expect(embedKind("Application/PDF; x=1")).toBe("pdf");
    expect(embedKind("text/html")).toBe("file");
    expect(embedKind("application/octet-stream")).toBe("file");
    expect(embedKind("")).toBe("file");
  });
  it("probes type and size with a one-byte range", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const reply = (status: number, headers: Record<string, string>) =>
      new Response(status === 404 ? "{}" : "x", { status, headers });
    const answers = [
      reply(206, { "content-type": "video/webm", "content-range": "bytes 0-0/12345" }),
      reply(200, { "content-type": "text/plain", "content-length": "0" }),
      reply(404, {}),
      reply(401, {}),
    ];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return answers.shift()!;
    });
    expect(await probeBlob("http://axe.test", sha)).toEqual({ type: "video/webm", size: 12345 });
    expect(await probeBlob("", sha)).toEqual({ type: "text/plain", size: 0 });
    expect(await probeBlob("", sha)).toBe("missing");
    expect(await probeBlob("", sha)).toBe("missing");
    expect(calls[0][0]).toBe(`http://axe.test/api/blobs/${sha}`);
    expect(calls[0][1]?.headers).toEqual({ Range: "bytes=0-0" });
    expect(calls[1][0]).toBe(`/api/blobs/${sha}`);
  });
});
