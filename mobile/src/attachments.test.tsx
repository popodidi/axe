/** Photos, camera, files and pastes in the message box, up to the server that has them. */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { MAX_ATTACHMENTS } from "@axe-os/client-core";
import { renderRouter } from "expo-router/testing-library";
import * as Disk from "expo-file-system";
import * as Picker from "expo-image-picker";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { Alert, Dimensions, Linking, Platform } from "react-native";
import * as Native from "../modules/attach";
import { NOT_ALLOWED, UNREADABLE } from "./attachments";
import { NO_CAMERA, NO_CAMERA_RIGHT } from "./pick";
import { Session, session } from "./session";
import { getBox } from "./test/box";
import { NOW, Server } from "./test/server";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };
const { disk } = Disk as unknown as { disk: Map<string, Uint8Array> };
const { File } = Disk as unknown as { File: { pickFileAsync: jest.Mock } };
const library = Picker.launchImageLibraryAsync as jest.Mock;
const camera = Picker.launchCameraAsync as jest.Mock;

const bytes = (s: string) => new Uint8Array(Buffer.from(s, "latin1"));
const jpegOf = (note: string, data = 7) => new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, note.length + 2, ...bytes(note), 0xff, 0xda, 0, 2, data, 0xff, 0xd9]);
const clean = (data = 7) => new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, data, 0xff, 0xd9]);

let server: Server;
let minute = 0;
beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: NOW + 60_000 * minute++, advanceTimers: true });
  for (const all of [kept, saved, disk]) all.clear();
  server = new Server().install();
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function open(chat: "c1" | "c3" = "c1") {
  await renderRouter("./src/app");
  await waitFor(() => expect(session.getState().conn.status).toBe("connected"), { timeout: 4000 });
  await fireEvent.press(await screen.findByTestId("tab-bots"));
  await fireEvent.press(await screen.findByTestId(`chat-${chat}`));
  await screen.findByTestId("attach-button");
}
const box = () => getBox(/^Message ledger/);
const press = (name: string | RegExp) => fireEvent.press(screen.getByRole("button", { name }));
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const uploads = () => server.requests.filter((r) => r.method === "POST" && r.url.endsWith("/api/blobs"));
const posts = () => server.requests.filter((r) => r.method === "POST" && /\/(messages|threads)$/.test(r.url)).map((r) => JSON.parse(r.body!) as { text: string; idempotency_key: string; attachments: { sha256: string; name: string; mime: string; size: number }[] });
const files = () => session.writing.files(1);
const states = () => files().map((f) => f.status);
const uploaded = (n: number) => waitFor(() => expect(states()).toEqual(Array(n).fill("ready")));
const copies = () => [...disk.keys()].filter((k) => k.startsWith("file:///document/"));
const asset = (uri: string, b: Uint8Array, fileName?: string, mimeType?: string) => (disk.set(uri, b), { uri, fileName, mimeType });
/** Chooses these from the sheet. */
async function choose(from: "photos" | "camera" | "files") {
  await press("Add photos and files");
  await fireEvent.press(await screen.findByTestId(`attach-${from}`));
  await pass(1000);
}
async function photos(...assets: object[]) {
  library.mockResolvedValueOnce({ canceled: false, assets });
  await choose("photos");
}
const photo = (n = 1, data = n) => asset(`file:///cache/p${n}.jpg`, jpegOf("Exif N47.37", data), `IMG_${n}.jpg`, "image/jpeg");
const paste = (nativeEvent: object) => fireEvent(screen.getByTestId("paste"), "pasted", { nativeEvent });

test("photos go with the message, without the place they were taken at", async () => {
  await open();
  await photos(photo(1), photo(2));
  expect(library).toHaveBeenCalledWith(expect.objectContaining({ allowsMultipleSelection: true, selectionLimit: MAX_ATTACHMENTS }));
  await uploaded(2);
  expect(screen.getByLabelText(/^IMG_1.jpg, /)).toBeTruthy();
  // The picker's own copies are gone.
  expect([...disk.keys()].filter((k) => k.startsWith("file:///cache"))).toEqual([]);
  await fireEvent.changeText(box(), "The new sign");
  await press("Send");
  await waitFor(() => expect(posts()).toHaveLength(1));
  const [m] = posts();
  expect(m).toMatchObject({ text: "The new sign", attachments: [{ name: "IMG_1.jpg", mime: "image/jpeg", size: 9 }, { name: "IMG_2.jpg" }] });
  expect(m.attachments.map((a) => server.blobs[a.sha256])).toEqual([clean(1), clean(2)]);
  await waitFor(() => expect(screen.queryByTestId("pending")).toBeNull());
  expect(files()).toEqual([]);
  expect(copies()).toEqual([]);
  expect(within(screen.getByTestId("messages")).getByLabelText(/^IMG_1.jpg/)).toBeTruthy();
});

test("photos that have only a number are called photo", async () => {
  await open();
  await photos(asset("file:///cache/a", jpegOf("a"), "1000000020.jpg"), asset("file:///cache/b", jpegOf("b", 8), "b7b2e4e8-0ca9-4345-b90a-96808a4a3051.jpg"));
  await uploaded(2);
  expect(files().map((f) => f.name)).toEqual(["photo.jpg", "photo-2.jpg"]);
});

test("a photo in the phone's own form arrives as a JPEG", async () => {
  await open();
  await photos(asset("file:///cache/a.heic", bytes("\0\0\0\x18ftypheic N47.37"), "IMG_7.HEIC", "image/heic"));
  await uploaded(1);
  expect(files()[0].att).toMatchObject({ name: "IMG_7.jpg", mime: "image/jpeg" });
  expect(server.blobs[files()[0].att!.sha256]).toEqual(clean(7));
});

test("a file arrives byte for byte, and only files send too", async () => {
  await open();
  const report = bytes("%PDF-1.7 \0\xff");
  disk.set("file:///picked/report.pdf", report);
  disk.set("file:///picked/photo.jpg", jpegOf("Exif N47.37"));
  File.pickFileAsync.mockResolvedValueOnce({ canceled: false, result: [{ uri: "file:///picked/report.pdf", name: "report.pdf", type: "application/pdf" }, { uri: "file:///picked/photo.jpg", name: "photo.jpg", type: "image/jpeg" }] });
  await choose("files");
  await uploaded(2);
  expect(screen.getByText("report.pdf")).toBeTruthy();
  expect(uploads()[0].headers["content-type"]).toBe("application/pdf");
  await press("Send");
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0].text).toBe("");
  expect(posts()[0].attachments.map((a) => server.blobs[a.sha256])).toEqual([report, clean()]);
});

test("a pasted picture stands in the box, and a long text beside it can go back into the text", async () => {
  await open();
  asset("file:///cache/x.png", jpegOf("Exif N47.37"));
  await paste({ files: [{ uri: "file:///cache/x.png", mime: "image/png" }] });
  await uploaded(1);
  await fireEvent.changeText(box(), "Look:");
  const long = `Log of today\n${"ä line of it\n".repeat(400)}`;
  await paste({ text: long });
  await uploaded(2);
  expect(files()[1]).toMatchObject({ name: "pasted-text.txt", pasted: "Log of today" });
  expect(Buffer.from(server.blobs[files()[1].att!.sha256] as Uint8Array).toString()).toBe(long);
  await press("Log of today, Show in text field");
  await waitFor(() => expect(box().props.value).toBe(`Look:\n${long}`));
  expect(files()).toHaveLength(1);
  await paste({ files: [], failed: true });
  expect(screen.getByTestId("file-note")).toHaveTextContent(/could not be pasted. Copy it again/);
});

test("a long text a keyboard pastes as if typed becomes a file, and the draft stays", async () => {
  await open();
  await fireEvent.changeText(box(), "ab, ba");
  await fireEvent(box(), "selectionChange", { nativeEvent: { selection: { start: 2, end: 2 } } });
  const long = `b${"x".repeat(4000)}`;
  await fireEvent.changeText(box(), `ab${long}, ba`);
  // Gboard writes the last line break after the rest, while the field still holds it.
  await fireEvent.changeText(box(), `ab${long}\n, ba`);
  await uploaded(1);
  expect(box().props.value).toBe("ab, ba");
  expect(Buffer.from(server.blobs[files()[0].att!.sha256] as Uint8Array).toString()).toBe(long);
  // One character less is text.
  await fireEvent.changeText(box(), `ab${"y".repeat(3999)}, ba`);
  expect(files()).toHaveLength(1);
  expect(box().props.value).toHaveLength(4005);
});

test("Send waits for an upload, and any change calls it off", async () => {
  await open();
  let go = () => {};
  server.wait = (url) => (url.endsWith("/api/blobs") ? new Promise<void>((r) => (go = r)) : undefined);
  await photos(photo());
  await waitFor(() => expect(uploads()).toHaveLength(1));
  expect(screen.getByLabelText("IMG_1.jpg, Uploading 50%")).toBeTruthy();
  await press("Send");
  expect(screen.getByTestId("file-note")).toHaveTextContent(/^It is sent as soon as the upload is done/);
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  await fireEvent.changeText(box(), "Wait");
  expect(screen.queryByTestId("file-note")).toBeNull();
  await press("Send");
  // Also for someone who went elsewhere.
  await press("Back");
  await act(async () => go());
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]).toMatchObject({ text: "Wait", attachments: [{ name: "IMG_1.jpg" }] });
  await pass(2000);
  expect(posts()).toHaveLength(1);
});

test("one that failed says why, holds the message back, and goes again without being chosen again", async () => {
  await open();
  server.fail(/POST \/api\/blobs/, { status: 507, error: "the disk is full" });
  await photos(photo());
  expect(await screen.findByText("IMG_1.jpg: The server did not take it: the disk is full")).toBeTruthy();
  await press("Send");
  expect(screen.getByTestId("file-note")).toHaveTextContent("Remove or retry failed attachments before sending");
  expect(posts()).toHaveLength(0);
  await press("IMG_1.jpg, not uploaded, try again");
  await uploaded(1);
  expect(library).toHaveBeenCalledTimes(1);
  await press("Send");
  await waitFor(() => expect(posts()).toHaveLength(1));
});

test("an upload the connection cut goes on when the server is back, and takes a waiting message with it", async () => {
  await open();
  server.up = false;
  await photos(photo());
  await act(async () => server.drop());
  expect(await screen.findByText("IMG_1.jpg: The server can't be reached")).toBeTruthy();
  await press("Send");
  await pass(3000);
  expect(posts()).toHaveLength(0);
  server.up = true;
  await pass(60_000);
  await waitFor(() => expect(posts()).toHaveLength(1), { timeout: 4000 });
  expect(posts()[0].attachments).toHaveLength(1);
});

test("one that stands still is cut off", async () => {
  await open();
  server.wait = (url) => (url.endsWith("/api/blobs") ? new Promise<void>(() => {}) : undefined);
  await photos(photo());
  await waitFor(() => expect(uploads()).toHaveLength(1));
  await pass(46_000);
  // Cut off: it goes again as soon as the server is heard of, or on Retry.
  server.wait = undefined;
  if (states()[0] === "failed") await press("Retry");
  else await pass(46_000);
  await uploaded(1);
  expect(uploads().length).toBeGreaterThan(1);
});

test("removing one stops its upload, and a late answer does not bring it back", async () => {
  await open();
  let go = () => {};
  server.wait = (url) => (url.endsWith("/api/blobs") ? new Promise<void>((r) => (go = r)) : undefined);
  await photos(photo());
  await waitFor(() => expect(uploads()).toHaveLength(1));
  await press("Remove IMG_1.jpg");
  expect(copies()).toEqual([]);
  await act(async () => go());
  await pass(100);
  expect(screen.queryByTestId("files")).toBeNull();
  expect(files()).toEqual([]);
});

test("they stay with their chat's draft, also over a restart of the app", async () => {
  await open();
  await photos(photo(1));
  await uploaded(1);
  server.fail(/POST \/api\/blobs/, "lose");
  await photos(photo(2));
  await waitFor(() => expect(states()).toEqual(["ready", "failed"]));
  await fireEvent.changeText(box(), "Two of them");
  await press("Back");
  await fireEvent.press(await screen.findByTestId("chat-c3"));
  await screen.findByTestId("attach-button");
  expect(screen.queryByTestId("files")).toBeNull();
  await press("Back");
  await fireEvent.press(await screen.findByTestId("chat-c1"));
  expect(await screen.findByLabelText(/^IMG_1.jpg, /)).toBeTruthy();
  session.writing.flush();

  // A copy nothing knows is swept out.
  disk.set("file:///document/axe-attachments/lost.jpg", clean());
  const again = new Session();
  await act(() => again.open());
  await waitFor(() => expect(again.writing.files(1).map((f) => f.status)).toEqual(["ready", "ready"]), { timeout: 4000 });
  expect(copies()).toHaveLength(2);
  expect(uploads()).toHaveLength(3);
  again.writing.send(1);
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0]).toMatchObject({ text: "Two of them", attachments: [{ name: "IMG_1.jpg" }, { name: "IMG_2.jpg" }] });
  await act(() => again.disconnect());
});

test("a message whose answer was lost is there once, with its files", async () => {
  await open();
  await photos(photo());
  await uploaded(1);
  server.fail(/POST .*\/messages$/, "lose-answer", "lose-answer", "lose-answer");
  // The app does not hear of its own message either.
  server.mute = true;
  server.wait = async (url) => {
    if (/messages(\?|$)/.test(url) && server.requests.at(-1)!.method === "GET") throw new TypeError("Network request failed");
  };
  await press("Send");
  await pass(2000);
  expect(await screen.findByText(/^Not sent/)).toBeTruthy();
  expect(within(screen.getByTestId("pending")).getByLabelText(/^IMG_1.jpg/)).toBeTruthy();
  expect(copies()).toHaveLength(1);
  await press("Edit");
  expect(screen.getByTestId("files")).toBeTruthy();
  await press("Send");
  await waitFor(() => expect(files()).toEqual([]));
  await pass(100);
  expect(posts().length).toBeGreaterThan(1);
  expect(new Set(posts().map((p) => JSON.stringify(p))).size).toBe(1);
  expect(server.messages().filter((m) => (m.attachments as unknown[]).length)).toHaveLength(1);
  await waitFor(() => expect(copies()).toEqual([]));
});

test("no more than fit, and none too large", async () => {
  server.maxBlobBytes = 50;
  await open();
  await photos(...Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, i) => photo(i + 1)));
  expect(screen.getByTestId("file-note")).toHaveTextContent("At most 10 attachments: 2 were not added");
  await uploaded(MAX_ATTACHMENTS);
  await press("Add photos and files");
  expect(screen.queryByTestId("attach-sheet")).toBeNull();
  expect(screen.getByTestId("file-note")).toHaveTextContent("At most 10 attachments");
  await press("Remove IMG_1.jpg");
  await photos(asset("file:///cache/big.jpg", jpegOf("Exif".repeat(20)), "big.jpg"));
  expect(await screen.findByText(/^big.jpg is 9\d B, and this server takes files up to 50 B$/)).toBeTruthy();
  expect(uploads()).toHaveLength(MAX_ATTACHMENTS);
  // It cannot be tried again as it is.
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

test("the camera is asked for at the first tap, and its refusal says what helps", async () => {
  await open();
  const may = Picker.getCameraPermissionsAsync as jest.Mock;
  const ask = Picker.requestCameraPermissionsAsync as jest.Mock;
  may.mockResolvedValue({ granted: false, status: "undetermined", canAskAgain: true });
  ask.mockResolvedValue({ granted: false });
  await choose("camera");
  expect(camera).not.toHaveBeenCalled();
  expect(await screen.findByText(NO_CAMERA_RIGHT)).toBeTruthy();
  const settings = jest.spyOn(Linking, "openSettings").mockResolvedValue();
  await press("Open Settings");
  expect(settings).toHaveBeenCalled();
  // The rest still works.
  await photos(photo());
  await uploaded(1);
  expect(screen.queryByText(NO_CAMERA_RIGHT)).toBeNull();
  may.mockResolvedValue({ granted: true });
  camera.mockResolvedValueOnce({ canceled: false, assets: [asset("file:///cache/shot.jpg", jpegOf("Exif N47.37"))] });
  await choose("camera");
  await uploaded(2);
  expect(files()[1].name).toBe("photo.jpg");
  (Native.hasCamera as jest.Mock).mockResolvedValueOnce(false);
  await choose("camera");
  expect(await screen.findByText(NO_CAMERA)).toBeTruthy();
});

test("Android says why it asks for the camera before the system does", async () => {
  await open();
  const os = Platform.OS;
  Platform.OS = "android";
  try {
    (Picker.getCameraPermissionsAsync as jest.Mock).mockResolvedValue({ granted: false, status: "undetermined", canAskAgain: true });
    const ask = Picker.requestCameraPermissionsAsync as jest.Mock;
    ask.mockClear();
    const why = jest.spyOn(Alert, "alert").mockImplementation((_t, _w, buttons) => buttons![0].onPress!());
    await choose("camera");
    expect(why.mock.calls[0][1]).toMatch(/needs the camera to take a picture/);
    expect(ask).not.toHaveBeenCalled();
    expect(screen.queryByTestId("file-note")).toBeNull();
    why.mockImplementation((_t, _w, buttons) => buttons![1].onPress!());
    await choose("camera");
    expect(ask).toHaveBeenCalled();
  } finally {
    Platform.OS = os;
    (Picker.getCameraPermissionsAsync as jest.Mock).mockResolvedValue({ granted: true });
  }
});

test("a photo that cannot be read, or a key that may not upload, says so", async () => {
  await open();
  await photos({ uri: "file:///cache/none.jpg", fileName: "none.jpg" });
  expect(await screen.findByText(`none.jpg: ${UNREADABLE}`)).toBeTruthy();
  await press("Remove none.jpg");
  server.refused = ["/api/blobs"];
  await photos(photo());
  expect(await screen.findByText(`IMG_1.jpg: ${NOT_ALLOWED}`)).toBeTruthy();
});

test("a new thread starts with files", async () => {
  await open();
  await photos(photo());
  await uploaded(1);
  await press("New thread");
  await press("Send");
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(posts()[0].attachments).toHaveLength(1);
  expect(await screen.findByText("No replies yet")).toBeTruthy();
  expect(files()).toEqual([]);
});

test("the field is the same one in an empty box, while writing and with files", async () => {
  const window = { width: 402, height: 874, scale: 3, fontScale: 1 };
  Dimensions.set({ window, screen: window });
  await open();
  const row = () => Object.assign({}, ...[screen.getByTestId("box-buttons").props.style].flat(3)).marginTop;
  expect(row()).toBeLessThan(0);
  await fireEvent(box(), "focus");
  expect(row()).toBe(0);
  await fireEvent.changeText(box(), "Words");
  await fireEvent(box(), "blur");
  expect(row()).toBe(0);
  await fireEvent.changeText(box(), "");
  expect(row()).toBeLessThan(0);
});

test("an iPhone measures the field again after a text that was not typed", async () => {
  await open();
  const least = () => Object.assign({}, ...[box().props.style].flat(3)).minHeight as number;
  await fireEvent(box(), "focus");
  const before = least();
  await fireEvent.changeText(box(), "Two lines\nof text");
  expect(least()).toBe(before);
  await press("Send");
  await waitFor(() => expect(posts()).toHaveLength(1));
  // Its style is what makes React Native measure it, with the text it has now.
  await waitFor(() => expect(least()).not.toBe(before));
  expect(Math.abs(least() - before)).toBeLessThan(0.1);
});
