/** Chat picture attachments: grid split, fixed height across load/error, retry, long file names, sent-copy reuse, downsampling, and 30-picture windowing. */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as Disk from "expo-file-system";
import * as Manipulator from "expo-image-manipulator";
import * as Picker from "expo-image-picker";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { createHash } from "node:crypto";
import { StyleSheet } from "react-native";
import { imageSize } from "./files-kept";
import { session } from "./session";
import { NOW, Server } from "./test/server";
import { pictureLayout } from "./ui/pictures";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const { disk } = Disk as unknown as { disk: Map<string, Uint8Array> };
const library = Picker.launchImageLibraryAsync as jest.Mock;
const manipulate = Manipulator.ImageManipulator.manipulate as jest.Mock;

/** Minimal PNG header with the given pixel dimensions. */
function png(w: number, h: number, tag = 0): Uint8Array {
  const b = new Uint8Array(36);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8);
  const v = new DataView(b.buffer);
  v.setUint32(16, w);
  v.setUint32(20, h);
  b[24] = 8;
  b[25] = 2;
  b[35] = tag & 0xff;
  return b;
}

const shaOf = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

let server: Server;
let minute = 0;

function startServer(setup?: (s: Server) => void) {
  server = new Server((s) => {
    s.at(100);
    s.makes("owner", "ledger");
    setup?.(s);
  }).install();
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
}

async function openChat() {
  await renderRouter("./src/app");
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"), { timeout: 4000 });
  await fireEvent.press(await screen.findByTestId("tab-bots"));
  await fireEvent.press(await screen.findByTestId("chat-c1"));
  await screen.findByTestId("attach-button");
}

const blobGets = (sha?: string) =>
  server.requests.filter((r) => (r.method ?? "GET") === "GET" && (sha ? r.url.includes(`/api/blobs/${sha}`) : r.url.includes("/api/blobs/")));

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: NOW + 60_000 * minute++, advanceTimers: true });
  for (const all of [kept, saved, disk]) all.clear();
});

afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("splits images into pictures and keeps non-images as file rows, and tapping opens the blob sheet without re-downloading", async () => {
  const img1 = png(400, 300, 1);
  const img2 = png(400, 300, 2);
  const sha1 = shaOf(img1);
  const sha2 = shaOf(img2);
  const pdfSha = shaOf(new TextEncoder().encode("%PDF-1.7"));

  startServer((s) => {
    s.blobs[sha1] = img1;
    s.blobs[sha2] = img2;
    s.blobs[pdfSha] = new TextEncoder().encode("%PDF-1.7");
    s.at(5);
    s.says("bot:ledger", 1, "Morning figures and report:", {
      attachments: [
        { sha256: sha1, name: "chart.png", mime: "image/png", size: img1.length },
        { sha256: pdfSha, name: "report.pdf", mime: "application/pdf", size: 2048 },
        { sha256: sha2, name: "summary.png", mime: "image/png", size: img2.length },
      ],
    });
  });

  await openChat();

  // Both images render as picture tiles with accessible labels saying they open.
  const tile1 = await screen.findByRole("button", { name: "chart.png, open image" });
  const tile2 = await screen.findByRole("button", { name: "summary.png, open image" });
  expect(tile1).toBeTruthy();
  expect(tile2).toBeTruthy();

  // Non-image file stays as a file row.
  expect(screen.getByRole("button", { name: /^report\.pdf, / })).toBeTruthy();

  // Wait for both pictures to load.
  await waitFor(() => expect(screen.getAllByTestId("picture-image")).toHaveLength(2));
  expect(blobGets(sha1)).toHaveLength(1);

  // Tapping the picture opens the blob sheet and reuses the kept file (no second GET).
  await fireEvent.press(tile1);
  await waitFor(() => expect(screen.getByTestId("image")).toBeTruthy());
  expect(blobGets(sha1)).toHaveLength(1);
});

test("keeps the same tile height before load, after load, and on failed load + retry", async () => {
  const img = png(500, 400, 3);
  const sha = shaOf(img);
  let release!: () => void;
  let block = true;

  startServer((s) => {
    s.blobs[sha] = img;
    s.wait = (url) => (block && url.includes(`/api/blobs/${sha}`) ? new Promise<void>((r) => (release = r)) : undefined);
    s.at(5);
    s.says("bot:ledger", 1, "Single photo", {
      attachments: [{ sha256: sha, name: "hillside.png", mime: "image/png", size: img.length }],
    });
  });

  await openChat();

  // Before load: placeholder tile exists with fixed dimensions and no Image yet.
  const tileBefore = await screen.findByTestId("picture-tile");
  const sizeBefore = StyleSheet.flatten(tileBefore.props.style);
  expect(sizeBefore.width).toBeGreaterThan(0);
  expect(sizeBefore.height).toBeGreaterThan(0);
  expect(screen.queryByTestId("picture-image")).toBeNull();

  // Release fetch: Image loads, tile dimensions do not change.
  block = false;
  await act(async () => release());
  await waitFor(() => expect(screen.getByTestId("picture-image")).toBeTruthy());
  const sizeAfter = StyleSheet.flatten(screen.getByTestId("picture-tile").props.style);
  expect(sizeAfter.width).toBe(sizeBefore.width);
  expect(sizeAfter.height).toBe(sizeBefore.height);

  // Trigger image decode error: failed tile keeps the exact same dimensions, shows name and Retry.
  await fireEvent(screen.getByTestId("picture-image"), "error");
  const failed = await screen.findByTestId("picture-failed");
  const sizeFailed = StyleSheet.flatten(failed.props.style);
  expect(sizeFailed.width).toBe(sizeBefore.width);
  expect(sizeFailed.height).toBe(sizeBefore.height);
  expect(within(failed).getByText("hillside.png")).toBeTruthy();
  expect(within(failed).getByText("Retry")).toBeTruthy();
  expect(screen.getByRole("button", { name: "hillside.png, failed to load, try again" })).toBeTruthy();

  // Tap Retry: reloads the image.
  await fireEvent.press(failed);
  await waitFor(() => expect(screen.getByTestId("picture-image")).toBeTruthy());
});

test("failed network load shows picture name and retries on tap", async () => {
  const img = png(400, 300, 4);
  const sha = shaOf(img);

  startServer((s) => {
    s.blobs[sha] = img;
    s.fail(new RegExp(`/api/blobs/${sha}`), { status: 500, error: "temporary" });
    s.at(5);
    s.says("bot:ledger", 1, "Check this", {
      attachments: [{ sha256: sha, name: "broken-once.png", mime: "image/png", size: img.length }],
    });
  });

  await openChat();

  const failed = await screen.findByTestId("picture-failed");
  expect(within(failed).getByText("broken-once.png")).toBeTruthy();
  expect(within(failed).getByText("Retry")).toBeTruthy();

  // Next request succeeds when user taps Retry.
  await fireEvent.press(failed);
  await waitFor(() => expect(screen.getByTestId("picture-image")).toBeTruthy());
});

test("long file names truncate in the middle rather than clipping to the last letter", async () => {
  const longName = "quarterly-bookings-summary-northfield-school-2026-final.csv";
  const csvSha = shaOf(new TextEncoder().encode("a,b\n1,2\n"));

  startServer((s) => {
    s.blobs[csvSha] = new TextEncoder().encode("a,b\n1,2\n");
    s.at(5);
    s.says("owner", 1, "Here is the file", {
      attachments: [{ sha256: csvSha, name: longName, mime: "text/csv", size: 8192 }],
    });
  });

  await openChat();

  const label = await screen.findByText(longName);
  expect(label.props.numberOfLines).toBe(1);
  expect(label.props.ellipsizeMode).toBe("middle");
});

test("a sent photo reuses the phone's own copy without re-downloading from the server", async () => {
  startServer();
  await openChat();

  const photoBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 7, 0xff, 0xd9]);
  disk.set("file:///cache/sent1.jpg", photoBytes);
  library.mockResolvedValueOnce({
    canceled: false,
    assets: [{ uri: "file:///cache/sent1.jpg", fileName: "morning.jpg", mimeType: "image/jpeg" }],
  });

  await fireEvent.press(screen.getByRole("button", { name: "Add photos and files" }));
  await fireEvent.press(await screen.findByTestId("attach-photos"));
  await act(async () => jest.advanceTimersByTime(1000));
  await waitFor(() => expect(session.writing.files(1).map((f) => f.status)).toEqual(["ready"]));
  const sha = session.writing.files(1)[0]!.att!.sha256;

  await fireEvent.press(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(screen.queryByTestId("pending")).toBeNull());
  await waitFor(() => expect(within(screen.getByTestId("messages")).getByTestId("picture-image")).toBeTruthy());

  // Zero GET requests to /api/blobs/<sha> because the phone reused its own local copy.
  expect(blobGets(sha)).toHaveLength(0);
});

test("downsamples full-size photos for small tiles and keeps small photos untouched", async () => {
  const big = png(4000, 3000, 10);
  const small = png(300, 200, 11);
  expect(imageSize(big)).toEqual({ width: 4000, height: 3000 });
  expect(imageSize(small)).toEqual({ width: 300, height: 200 });

  const bigSha = shaOf(big);
  const smallSha = shaOf(small);

  startServer((s) => {
    s.blobs[bigSha] = big;
    s.blobs[smallSha] = small;
    s.at(5);
    s.says("bot:ledger", 1, "Two photos", {
      attachments: [
        { sha256: bigSha, name: "camera.png", mime: "image/png", size: big.length },
        { sha256: smallSha, name: "icon.png", mime: "image/png", size: small.length },
      ],
    });
  });

  await openChat();
  await waitFor(() => expect(screen.getAllByTestId("picture-image")).toHaveLength(2));

  // Only the 4000x3000 photo was downsampled; the 300x200 photo was not touched.
  expect(manipulate).toHaveBeenCalledTimes(1);
  expect(manipulate).toHaveBeenCalledWith(expect.stringContaining(bigSha));
});

test("a chat with 30 pictures does not load pictures far out of sight and bounds active mounts", async () => {
  const shas: string[] = [];
  startServer((s) => {
    for (let i = 0; i < 30; i++) {
      const data = png(2400, 1800, i + 1);
      const sha = shaOf(data);
      shas.push(sha);
      s.blobs[sha] = data;
      s.at(60 - i);
      s.says(i % 2 === 0 ? "bot:ledger" : "owner", 1, `Photo ${i + 1}`, {
        attachments: [{ sha256: sha, name: `photo-${i + 1}.png`, mime: "image/png", size: data.length }],
      });
    }
  });

  await openChat();

  const list = screen.getByTestId("messages");
  expect(list.props.windowSize).toBe(5);
  expect(list.props.initialNumToRender).toBe(12);

  await waitFor(() => expect(screen.getAllByTestId("picture-image").length).toBeGreaterThan(0));
  const fetched = new Set(blobGets().map((r) => r.url));
  // Far-out-of-sight pictures are not fetched on initial load (only initialNumToRender = 12).
  expect(fetched.size).toBeLessThanOrEqual(12);
  expect(fetched.size).toBeGreaterThan(0);

  // Single vs multi-image layout dimensions are consistent.
  const one = pictureLayout(390, false, 1);
  const grid = pictureLayout(390, false, 4);
  expect(one.tileW).toBeGreaterThan(grid.tileW);
  expect(grid.tileW).toBe(grid.tileH);
});
