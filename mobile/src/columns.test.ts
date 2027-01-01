import { columns, DEFAULT, page, statusControls } from "./columns";

test("the safe width decides when another pane fits", () => {
  expect(columns(40, 639, true, DEFAULT).replies).toBeUndefined();
  expect(columns(40, 640, true, DEFAULT).replies).toEqual({ left: 360, width: 320 });
  expect(columns(0, 999, true, DEFAULT).list).toBeUndefined();
  expect(columns(0, 1000, true, DEFAULT)).toMatchObject({ list: { width: 340 }, chat: { width: 330 }, replies: { width: 330 } });
  expect(columns(0, 1000, false, DEFAULT)).toMatchObject({ list: { width: 340 }, chat: { width: 660 } });
});

test("widths are limited for this window without overwriting the saved split", () => {
  const saved = { list: 510, thread: 0.6 };
  expect(columns(0, 1000, true, saved)).toMatchObject({ list: { width: 360 }, chat: { width: 320 }, replies: { width: 320 } });
  expect(columns(0, 1510, true, saved)).toMatchObject({ list: { width: 510 }, chat: { width: 400 }, replies: { width: 600 } });
});

test("a reserved division always falls between panes, even on an uneven fold", () => {
  const fold = { x: 380, y: 0, width: 40, height: 800 };
  expect(columns(10, 800, true, DEFAULT, fold)).toMatchObject({ chat: { left: 10, width: 370 }, replies: { left: 420, width: 390 }, threadMax: 0 });
  expect(columns(0, 1200, true, DEFAULT, fold)).toMatchObject({ list: { width: 380 }, chat: { left: 420, width: 390 }, listMax: 0 });
  expect(columns(0, 1200, true, DEFAULT, { ...fold, x: 800 })).toMatchObject({ chat: { left: 340, width: 460 }, replies: { left: 840, width: 360 }, threadMax: 0 });
  expect(columns(0, 800, true, DEFAULT, { ...fold, x: 200 }).chat).toEqual({ left: 240, width: 560 });
  expect(page(800, 1000, { x: 0, y: 420, width: 800, height: 30 })).toEqual({ marginTop: 450 });
});

test("the buttons follow the last status item and leave the strip when space runs out", () => {
  const fold = { x: 0, y: 0, width: 0, height: 0, statusEnd: 185, windowWidth: 830 };
  // The Duo reserves 84 pt, but the time and battery are 48 pt from the edge.
  expect(statusControls(fold, 830, 610, 84)).toEqual({ top: 193, right: 24 });
  expect(statusControls({ ...fold, statusEnd: 240 }, 830, 610, 100)).toEqual({ top: 248, right: 24 });
  expect(statusControls(fold, 830, 610, 48)?.right).toBe(0);
  expect(statusControls(fold, 830, 610, 47)).toBeUndefined();
  expect(statusControls(fold, 830, 610, 56)).toEqual({ top: 193, right: 8 });
  expect(statusControls({ ...fold, statusEnd: 498 }, 830, 610, 56)?.top).toBe(506);
  expect(statusControls({ ...fold, statusEnd: 499 }, 830, 610, 56)).toBeUndefined();
  expect(statusControls(fold, 610, 830, 56)).toBeUndefined();
  expect(statusControls({ ...fold, statusEnd: 0 }, 830, 610, 56)).toBeUndefined();
  expect(statusControls(undefined, 830, 610, 56)).toBeUndefined();
});
