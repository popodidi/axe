import { expect, test } from "vitest";
import { attachmentRoom, filenameOfPastedText, freeName, heldBack, isImageAttachment, MAX_ATTACHMENTS, splitAttachments, tooLarge, TOO_MANY_ATTACHMENTS } from "./attachments";

const files = (...all: ("uploading" | "ready" | "failed")[]) => all.map((status) => ({ status }));

test("a message waits for its uploads, and for what failed", () => {
  expect(heldBack([])).toBeNull();
  expect(heldBack(files("ready", "ready"))).toBeNull();
  expect(heldBack(files("ready", "uploading", "failed"))).toBe("Wait for the upload to finish");
  expect(heldBack(files("ready", "failed"))).toBe("Remove or retry failed attachments before sending");
  expect(heldBack(files(...Array(MAX_ATTACHMENTS + 1).fill("ready")))).toBe(TOO_MANY_ATTACHMENTS);
});

test("ten files fit; one that failed takes no place", () => {
  expect(attachmentRoom([])).toBe(10);
  expect(attachmentRoom(files("ready", "uploading", "failed"))).toBe(8);
  expect(attachmentRoom(files(...Array(12).fill("ready")))).toBe(0);
});

test("says how large a file may be, when the server does", () => {
  expect(tooLarge("film.mov", 3 << 20, 2 << 20)).toBe("film.mov is 3.0 MB, and this server takes files up to 2.0 MB");
  expect(tooLarge("film.mov", 2 << 20, 2 << 20)).toBeNull();
  expect(tooLarge("film.mov", 3 << 20, null)).toBeNull();
});

test("two files of one message never share a name", () => {
  expect(freeName("photo.jpg", [])).toBe("photo.jpg");
  expect(freeName("photo.jpg", ["photo.jpg", "photo-2.jpg"])).toBe("photo-3.jpg");
  expect(freeName("a.b.tar", ["a.b.tar"])).toBe("a.b-2.tar");
  expect(freeName("notes", ["notes"])).toBe("notes-2");
  expect(freeName(".env", [".env"])).toBe(".env-2");
  expect(filenameOfPastedText(["pasted-text.txt"])).toBe("pasted-text-2.txt");
});

test("splits image attachments from other files", () => {
  expect(isImageAttachment({ mime: "image/png" })).toBe(true);
  expect(isImageAttachment({ mime: "IMAGE/JPEG; charset=binary" })).toBe(true);
  expect(isImageAttachment({ mime: "application/pdf" })).toBe(false);
  expect(isImageAttachment({ mime: null })).toBe(false);
  expect(isImageAttachment({})).toBe(false);
  const mixed = [
    { name: "a.png", mime: "image/png" },
    { name: "report.pdf", mime: "application/pdf" },
    { name: "b.webp", mime: "image/webp" },
    { name: "notes.txt", mime: undefined },
  ];
  expect(splitAttachments(mixed)).toEqual({
    images: [
      { name: "a.png", mime: "image/png" },
      { name: "b.webp", mime: "image/webp" },
    ],
    files: [
      { name: "report.pdf", mime: "application/pdf" },
      { name: "notes.txt", mime: undefined },
    ],
  });
});
