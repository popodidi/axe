/**
 * Unit tests for scoped RC screenshots (`rc-screenshot.ts`) and explicit
 * separate screenshot capability grants + workspace Undo in `RcHost`.
 */
import { describe, expect, it, vi } from "vitest";
import { RcHost } from "./rc-host";
import { blitBgra, captureScopedScreenshot, MAX_SCREENSHOT_BYTES, paintRedactionMask } from "./rc-screenshot";
import type { RcRequest, RcUiCall, RcUiReply } from "../../shared/rc";

vi.mock("electron", () => {
  const makeImage = (buf: Buffer, width: number, height: number) => ({
    isEmpty: () => width <= 0 || height <= 0,
    getSize: () => ({ width, height }),
    toBitmap: () => buf,
    resize: ({ width: w, height: h }: { width: number; height: number }) => makeImage(Buffer.alloc(w * h * 4, 0xaa), w, h),
    toPNG: () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), buf]),
    toJPEG: () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), buf]),
  });
  return {
    nativeImage: {
      createFromBitmap: (buf: Buffer, opts: { width: number; height: number }) => makeImage(buf, opts.width, opts.height),
    },
  };
});

describe("rc-screenshot compositing & redaction", () => {
  it("blits child BGRA surface and paints opaque redaction masks before encoding", () => {
    const dest = Buffer.alloc(10 * 10 * 4, 0x10);
    const child = Buffer.alloc(4 * 4 * 4, 0xee);
    blitBgra(dest, 10, 10, child, 4, 4, 2, 3);
    // Pixel at (2, 3) comes from child (0xee)
    expect(dest[(3 * 10 + 2) * 4]).toBe(0xee);
    // Pixel at (0, 0) stays base (0x10)
    expect(dest[0]).toBe(0x10);

    // Paint redaction mask over (2, 3, 4, 4) -> overwrites child pixels with opaque redaction
    expect(paintRedactionMask(dest, 10, 10, { x: 2, y: 3, width: 4, height: 4 })).toBe(true);
    const maskedOffset = (4 * 10 + 3) * 4;
    expect(dest[maskedOffset]).toBe(64); // border or dark redaction
    expect(dest[maskedOffset + 3]).toBe(255); // opaque alpha
  });

  it("blends a translucent view over what is under it", () => {
    const dest = Buffer.alloc(3 * 4, 200);
    // Premultiplied BGRA: clear, half black, opaque.
    const card = Buffer.from([0, 0, 0, 0, 0, 0, 0, 128, 10, 20, 30, 255]);
    blitBgra(dest, 3, 1, card, 3, 1, 0, 0, true);
    expect([...dest.subarray(0, 4)]).toEqual([200, 200, 200, 200]);
    expect(dest[4]).toBe(100);
    expect([...dest.subarray(8)]).toEqual([10, 20, 30, 255]);
  });

  it("captures composite target, masks sealed forms, uploads private blob, and enforces 8 MiB cap", async () => {
    const uploads: { name: string; mime: string; bytes: Uint8Array }[] = [];
    const makeFakeImg = (w: number, h: number, fill: number) => {
      const b = Buffer.alloc(w * h * 4, fill);
      return {
        isEmpty: () => false,
        getSize: () => ({ width: w, height: h }),
        toBitmap: () => b,
        resize: ({ width, height }: { width: number; height: number }) => makeFakeImg(width, height, fill),
        toPNG: () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), b]),
        toJPEG: () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), b]),
      } as unknown as Electron.NativeImage;
    };

    const res = await captureScopedScreenshot(
      { target: "canvas", format: "png", scale: 1 },
      {
        measure: async () => ({
          ok: true,
          value: {
            rect: { x: 10, y: 40, width: 100, height: 80 },
            dpr: 2,
            redactedRects: [{ x: 10, y: 10, width: 30, height: 20 }],
          },
        }),
        captureMain: async () => makeFakeImg(100, 80, 0x20),
        getChildViews: () => [
          {
            paneId: "pane_2",
            bounds: { x: 50, y: 50, width: 40, height: 40 },
            capturePage: async () => makeFakeImg(40, 40, 0xcc),
          },
        ],
        uploadBlob: async (f) => {
          uploads.push(f);
          return { ok: true, value: { sha256: "a".repeat(64), name: f.name, mime: f.mime, size: f.bytes.byteLength } };
        },
        now: () => 1_700_000_000_000,
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.body).toMatchObject({
        blob: `blob:${"a".repeat(64)}`,
        mime: "image/png",
        width: 100,
        height: 80,
        scale: 1,
        target: "canvas",
        redactedRegions: 1,
      });
    }
    expect(uploads).toHaveLength(1);
    expect(uploads[0].mime).toBe("image/png");

    // Oversized image > 8 MiB fails closed with 413 rc_too_large
    const huge = await captureScopedScreenshot(
      { target: "app", format: "png", scale: 1 },
      {
        measure: async () => ({
          ok: true,
          value: { rect: { x: 0, y: 0, width: 1600, height: 1400 }, dpr: 1, redactedRects: [] },
        }),
        captureMain: async () => makeFakeImg(1600, 1400, 0x33),
        getChildViews: () => [],
        uploadBlob: async () => ({ ok: true, value: { sha256: "b".repeat(64), name: "x.png", mime: "image/png", size: 1 } }),
      },
    );
    expect(huge.ok).toBe(false);
    if (!huge.ok) {
      expect(huge.error.status).toBe(413);
      expect(huge.error.code).toBe("rc_too_large");
      expect(MAX_SCREENSHOT_BYTES).toBe(8 * 1024 * 1024);
    }
  });
});

describe("RcHost explicit screenshot grant & workspace Undo", () => {
  const info = () => ({ client_id: "c1", name: "Mac", app_version: "0.1.0" });
  const botActor = { principal: "bot:cos", kind: "bot" as const, run: 77 };

  it("keeps screenshot grant separate from layout-only lease and supports denial without breaking layout", async () => {
    let shotCalls = 0;
    const host = new RcHost({
      ui: async () => ({ ok: true, value: { "companion.form": "side" } }),
      info,
      screenshot: async (args) => {
        shotCalls += 1;
        return { ok: true, body: { blob: `blob:${"c".repeat(64)}`, target: args.target, redactedRegions: 0 } };
      },
    });

    // 1. Grant layout-only `allow_run` lease
    const setReq: RcRequest = { rid: 1, actor: botActor, verb: "set", body: { "companion.form": "side" }, consent_timeout_ms: 5000 };
    const setPending = host.handle(setReq);
    const p1 = host.driveView().prompt!;
    expect(p1.kind).toBe("request");
    host.respondConsent(p1.id, "allow_run");
    expect((await setPending).ok).toBe(true);

    // 2. Requesting `workspace.screenshot` with layout-only lease MUST open a separate `screenshot` prompt!
    const shotReq: RcRequest = { rid: 2, actor: botActor, verb: "do", path: "workspace.screenshot", body: { target: "canvas" }, consent_timeout_ms: 5000 };
    const shotPending = host.handle(shotReq);
    const p2 = host.driveView().prompt!;
    expect(p2.kind).toBe("screenshot");

    // 3. Denying screenshot returns 403 rc_denied and preserves the layout lease!
    host.respondConsent(p2.id, "deny");
    const denied = await shotPending;
    expect(denied).toMatchObject({ ok: false, error: { status: 403, code: "rc_denied" } });
    expect(shotCalls).toBe(0);
    // Layout lease still works!
    expect((await host.handle({ rid: 3, actor: botActor, verb: "set", body: { "companion.form": "full" } })).ok).toBe(true);

    // 4. Granting `allow_run` on screenshot adds `"screenshot"` capability to the lease
    const shotPending2 = host.handle({ rid: 4, actor: botActor, verb: "do", path: "workspace.screenshot", body: { target: "canvas" }, consent_timeout_ms: 5000 });
    const p3 = host.driveView().prompt!;
    expect(p3.kind).toBe("screenshot");
    host.respondConsent(p3.id, "allow_run");
    expect((await shotPending2).ok).toBe(true);
    expect(shotCalls).toBe(1);
    expect(host.driveView().leases[0].capabilities).toEqual(["screenshot"]);

    // Subsequent screenshot in same run succeeds without re-prompting
    expect((await host.handle({ rid: 5, actor: botActor, verb: "do", path: "workspace.screenshot", body: { target: "app" } })).ok).toBe(true);
    expect(shotCalls).toBe(2);
  });

  it("reverts workspace.batch as a single Undo entry on takeover + Undo all", async () => {
    let restoredSnapshot: unknown = null;
    const preSnapshot = { version: 1, root: null, panes: {}, focusedPaneId: null, lastActivePaneId: null, zoomedPaneId: null, autoSplitCount: 0 };
    const host = new RcHost({
      ui: async (call: RcUiCall): Promise<RcUiReply> => {
        if (call.op === "act" && call.name === "workspace.batch") {
          return { ok: true, value: { count: 2, paneIds: ["pane_1", "pane_2"] }, undoWorkspace: preSnapshot, touchedPaneIds: ["pane_1", "pane_2"] };
        }
        if (call.op === "restore_workspace") {
          restoredSnapshot = call.snapshot;
          return { ok: true, value: { "workspace.layout": { root: null, paneIds: [], panes: {} } } };
        }
        return { ok: true, value: {} };
      },
      info,
    });

    const batchPending = host.handle({
      rid: 10,
      actor: botActor,
      verb: "do",
      path: "workspace.batch",
      body: { ops: [{ op: "pane.open", widget: "axe.doc", bindings: { path: "a.md" } }] },
      consent_timeout_ms: 5000,
    });
    const prompt = host.driveView().prompt!;
    host.respondConsent(prompt.id, "allow_run");
    const batchRes = await batchPending;
    expect(batchRes.ok).toBe(true);
    expect(host.driveView().lastChange?.canUndo).toBe(true);
    expect(host.driveView().lastChange?.paneIds).toEqual(["pane_1", "pane_2"]);

    // Owner takes over -> Undo all reverts workspace to preSnapshot!
    expect(host.takeOver()).toBe(true);
    expect(host.driveView().takenOver?.canUndoAll).toBe(true);
    const undone = await host.undo();
    expect(undone).toEqual({ ok: true, reverted: 1 });
    expect(restoredSnapshot).toEqual(preSnapshot);
  });
});
