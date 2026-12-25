/**
 * Main-process scoped RC screenshot compositor, fail-closed sealed-form
 * redactor, and private `axe blob` uploader (Phase 3 — `axe-desktop-canvas-v1.md` §6.2).
 *
 * Empirically handles Electron's `WebContentsView` layering:
 * `mainWindow.webContents.capturePage(rect)` captures the main renderer only,
 * so visible child `WebContentsView`s (`axe.browser` and Tier-2 generated
 * widgets) are captured individually and pixel-composited onto the base
 * bitmap BEFORE sealed-form redaction masks are painted and BEFORE encoding.
 */
import { nativeImage, type NativeImage } from "electron";
import type { Attachment } from "../../shared/api-types";
import type { Result } from "../../shared/ipc";
import { rcError, type RcResult } from "../../shared/rc";

export const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_SCREENSHOT_WAIT_MS = 5000;

export type ScreenshotRect = { x: number; y: number; width: number; height: number };

export type MeasuredScreenshotTarget = {
  rect: ScreenshotRect;
  dpr: number;
  paneId?: string;
  redactedRects: ScreenshotRect[];
};

export type ChildViewCaptureSource = {
  paneId: string;
  bounds: ScreenshotRect;
  /** Drawn with its alpha (the cards' view: rounded, with a shadow); a pane is opaque. */
  translucent?: boolean;
  capturePage: () => Promise<NativeImage>;
};

export interface RcScreenshotDeps {
  measure: (target: string, waitReady: boolean, timeoutMs: number) => Promise<{ ok: true; value: MeasuredScreenshotTarget } | { ok: false; error: ReturnType<typeof rcError> }>;
  captureMain: (rect: ScreenshotRect) => Promise<NativeImage | null>;
  getChildViews: () => ChildViewCaptureSource[];
  uploadBlob: (f: { name: string; mime: string; bytes: Uint8Array }) => Promise<Result<Attachment>>;
  now?: () => number;
}

/** Blits a BGRA child bitmap onto a BGRA destination bitmap at `(dx, dy)`, clipped cleanly. */
export function blitBgra(
  dest: Buffer,
  destW: number,
  destH: number,
  src: Buffer,
  srcW: number,
  srcH: number,
  dx: number,
  dy: number,
  translucent = false,
): void {
  const startX = Math.max(0, dx);
  const startY = Math.max(0, dy);
  const endX = Math.min(destW, dx + srcW);
  const endY = Math.min(destH, dy + srcH);
  if (endX <= startX || endY <= startY) return;

  for (let y = startY; y < endY; y++) {
    const sy = y - dy;
    const destRowOffset = (y * destW + startX) * 4;
    const srcRowOffset = (sy * srcW + (startX - dx)) * 4;
    const rowBytes = (endX - startX) * 4;
    if (translucent) {
      // Bitmaps hold premultiplied colors.
      for (let i = 0; i < rowBytes; i += 4) {
        const under = 1 - src[srcRowOffset + i + 3] / 255;
        for (let c = 0; c < 4; c++) dest[destRowOffset + i + c] = Math.min(255, Math.round(src[srcRowOffset + i + c] + dest[destRowOffset + i + c] * under));
      }
      continue;
    }
    src.copy(dest, destRowOffset, srcRowOffset, srcRowOffset + rowBytes);
  }
}

/** Paints an opaque redaction mask onto a BGRA bitmap over `rect` (clipped to bounds). */
export function paintRedactionMask(dest: Buffer, destW: number, destH: number, rect: ScreenshotRect): boolean {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return false;
  }
  const x1 = Math.max(0, Math.floor(rect.x));
  const y1 = Math.max(0, Math.floor(rect.y));
  const x2 = Math.min(destW, Math.ceil(rect.x + rect.width));
  const y2 = Math.min(destH, Math.ceil(rect.y + rect.height));
  if (x2 <= x1 || y2 <= y1) return true;

  for (let y = y1; y < y2; y++) {
    const isBorderY = y - y1 < 2 || y2 - 1 - y < 2;
    for (let x = x1; x < x2; x++) {
      const isBorder = isBorderY || x - x1 < 2 || x2 - 1 - x < 2;
      const off = (y * destW + x) * 4;
      // BGRA opaque dark redaction fill with subtle border.
      dest[off] = isBorder ? 64 : 26;
      dest[off + 1] = isBorder ? 58 : 24;
      dest[off + 2] = isBorder ? 58 : 24;
      dest[off + 3] = 255;
    }
  }
  return true;
}

export async function captureScopedScreenshot(
  args: Record<string, unknown>,
  deps: RcScreenshotDeps,
): Promise<RcResult> {
  const target = typeof args.target === "string" ? args.target.trim() : "";
  if (!target) {
    return { ok: false, error: rcError(400, "rc_invalid", "target is required (app, canvas, companion, or pane:<paneId>)") };
  }
  const format: "png" | "jpeg" = args.format === "jpeg" ? "jpeg" : "png";
  const requestedScale: 1 | 2 = args.scale === 2 ? 2 : 1;
  const maxWidth = typeof args.maxWidth === "number" && Number.isSafeInteger(args.maxWidth) && args.maxWidth >= 16 ? args.maxWidth : undefined;
  const maxHeight = typeof args.maxHeight === "number" && Number.isSafeInteger(args.maxHeight) && args.maxHeight >= 16 ? args.maxHeight : undefined;
  const waitReady = args.waitReady === true;
  const timeoutMs =
    typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
      ? Math.min(MAX_SCREENSHOT_WAIT_MS, Math.max(100, Math.round(args.timeoutMs)))
      : 3000;

  const measured = await deps.measure(target, waitReady, timeoutMs);
  if (!measured.ok) {
    return { ok: false, error: measured.error };
  }

  const { rect, dpr, paneId, redactedRects } = measured.value;
  const baseImg = await deps.captureMain(rect);
  if (!baseImg || baseImg.isEmpty()) {
    return { ok: false, error: rcError(409, "rc_unavailable", "window surface could not be captured") };
  }

  const baseSize = baseImg.getSize();
  if (baseSize.width <= 0 || baseSize.height <= 0) {
    return { ok: false, error: rcError(409, "rc_unavailable", "captured image is empty") };
  }

  const buf = Buffer.from(baseImg.toBitmap());
  const pxPerDipX = baseSize.width / Math.max(1, rect.width);
  const pxPerDipY = baseSize.height / Math.max(1, rect.height);

  // Composite visible child WebContentsViews (browser, POC, generated widgets)
  // whose bounds intersect the requested target rect.
  const childViews = deps.getChildViews();
  for (const child of childViews) {
    if (paneId && child.paneId !== paneId) continue;
    if (target === "companion") continue;
    const cb = child.bounds;
    const overlaps =
      cb.x < rect.x + rect.width &&
      cb.x + cb.width > rect.x &&
      cb.y < rect.y + rect.height &&
      cb.y + cb.height > rect.y;
    if (!overlaps) continue;
    try {
      const childImg = await child.capturePage();
      if (!childImg || childImg.isEmpty()) continue;
      const targetW = Math.max(1, Math.round(cb.width * pxPerDipX));
      const targetH = Math.max(1, Math.round(cb.height * pxPerDipY));
      const cSize = childImg.getSize();
      const scaled =
        cSize.width === targetW && cSize.height === targetH
          ? childImg
          : childImg.resize({ width: targetW, height: targetH, quality: "good" });
      const sSize = scaled.getSize();
      const dx = Math.round((cb.x - rect.x) * pxPerDipX);
      const dy = Math.round((cb.y - rect.y) * pxPerDipY);
      blitBgra(buf, baseSize.width, baseSize.height, scaled.toBitmap(), sSize.width, sSize.height, dx, dy, child.translucent);
    } catch {
      // Child view destroyed mid-capture; leave base surface intact.
    }
  }

  // Paint opaque sealed-form redaction masks BEFORE encoding (fail-closed on error).
  for (const r of redactedRects) {
    const ok = paintRedactionMask(buf, baseSize.width, baseSize.height, {
      x: r.x * pxPerDipX,
      y: r.y * pxPerDipY,
      width: r.width * pxPerDipX,
      height: r.height * pxPerDipY,
    });
    if (!ok) {
      return { ok: false, error: rcError(409, "rc_redacted_blocked", "failed to mask sealed form region") };
    }
  }

  let composed = nativeImage.createFromBitmap(buf, { width: baseSize.width, height: baseSize.height });

  // Apply requested scale (capped at display DPR) and optional maxWidth/maxHeight.
  const effectiveScale = Math.min(requestedScale, Math.max(1, Math.round(dpr)));
  let outW = Math.max(1, Math.round(rect.width * effectiveScale));
  let outH = Math.max(1, Math.round(rect.height * effectiveScale));
  if (maxWidth && outW > maxWidth) {
    const k = maxWidth / outW;
    outW = maxWidth;
    outH = Math.max(1, Math.round(outH * k));
  }
  if (maxHeight && outH > maxHeight) {
    const k = maxHeight / outH;
    outH = maxHeight;
    outW = Math.max(1, Math.round(outW * k));
  }

  if (outW !== baseSize.width || outH !== baseSize.height) {
    composed = composed.resize({ width: outW, height: outH, quality: "good" });
  }
  const finalSize = composed.getSize();

  const encoded = format === "jpeg" ? composed.toJPEG(88) : composed.toPNG();
  if (encoded.byteLength > MAX_SCREENSHOT_BYTES) {
    return {
      ok: false,
      error: rcError(413, "rc_too_large", `screenshot (${encoded.byteLength} bytes) exceeds 8 MiB limit`, "use scale=1, format=jpeg, or maxWidth/maxHeight"),
    };
  }

  const mime = format === "jpeg" ? "image/jpeg" : "image/png";
  const safeTarget = target.replace(/[^a-zA-Z0-9_-]+/g, "-");
  const name = `rc-screenshot-${safeTarget}.${format === "jpeg" ? "jpg" : "png"}`;
  const uploaded = await deps.uploadBlob({ name, mime, bytes: new Uint8Array(encoded) });
  if (!uploaded.ok) {
    return {
      ok: false,
      error: rcError(uploaded.status || 502, "rc_unavailable", `failed to upload private screenshot blob: ${uploaded.error}`),
    };
  }

  const now = deps.now ? deps.now() : Date.now();
  return {
    ok: true,
    body: {
      blob: `blob:${uploaded.value.sha256}`,
      mime,
      bytes: encoded.byteLength,
      width: finalSize.width,
      height: finalSize.height,
      scale: effectiveScale,
      target,
      ...(paneId ? { paneId } : {}),
      capturedAt: new Date(now).toISOString(),
      redactedRegions: redactedRects.length,
    },
  };
}
