/** All distances in window points. The dividers sit over the edges, taking no space. */
export type Fold = { x: number; y: number; width: number; height: number; statusEnd?: number; windowWidth?: number };
export type Column = { left: number; width: number };
export type Split = { list: number; thread: number };
export const DEFAULT: Split = { list: 340, thread: 0.5 };
export const MIN = 320;
export const limit = (n: number, max: number) => Math.max(MIN, Math.min(n, max));

/** A page that cannot split takes the larger side. A horizontal fold leaves one row. */
export function page(width: number, height: number, fold?: Fold) {
  if (fold && fold.height > fold.width && fold.x > 0 && fold.x < width) {
    const end = fold.x + fold.width;
    return fold.x >= width - end ? { marginRight: width - fold.x } : { marginLeft: end };
  }
  if (fold && fold.width > fold.height && fold.y > 0 && fold.y < height) {
    const end = fold.y + fold.height;
    return fold.y >= height - end ? { marginBottom: height - fold.y } : { marginTop: end };
  }
  return {};
}

export function columns(left: number, width: number, thread: boolean, saved: Split, fold?: Fold) {
  const end = left + width;
  const divide = fold && fold.height > fold.width && fold.x < end && fold.x + fold.width > left;
  const before = divide ? fold.x - left : 0;
  const after = divide ? end - fold.x - fold.width : 0;
  const pair = thread && width >= 2 * MIN;
  let list: Column | undefined;
  let replies: Column | undefined;
  let listMax = 0;
  let threadMax = 0;
  if (divide && before >= MIN && after >= MIN) {
    // Keep the hinge between columns. Only a side with room for two can split again.
    if (pair && (width < 1000 || after < 2 * MIN)) {
      replies = { left: end - after, width: after };
      width = before;
      if (width >= 2 * MIN && end - left >= 1000) listMax = width - MIN;
    } else {
      list = { left, width: before };
      left = end - after;
      width = after;
    }
  } else {
    if (divide) {
      width = Math.max(before, after);
      if (after > before) left = end - width;
    }
    if (width >= 1000) listMax = width - (thread ? 2 : 1) * MIN;
  }
  if (listMax) {
    list = { left, width: limit(saved.list, listMax) };
    left += list.width;
    width -= list.width;
  }
  if (thread && !replies && width >= 2 * MIN) {
    threadMax = width - MIN;
    const size = limit(Math.round(width * saved.thread), threadMax);
    width -= size;
    replies = { left: left + width, width: size };
  }
  return { list, chat: { left, width }, replies, listMax, threadMax };
}

export const STATUS_SIZE = 48;

// UIKit reserves the whole strip, including its outer padding. On both Duo
// displays the clock and ring sit 48 pt from the edge, even when an item widens.
const STATUS_CENTER = 48;

export function statusControls(fold: Fold | undefined, width: number, bottom: number, right: number) {
  if (!fold?.statusEnd || fold.windowWidth !== width || right < STATUS_SIZE) return;
  const top = fold.statusEnd + 8;
  const count = 2; // Reserve the Threads slot even on Home.
  if (top + count * STATUS_SIZE + (count - 1) * 8 > bottom) return;
  return { top, right: Math.min(STATUS_CENTER - STATUS_SIZE / 2, right - STATUS_SIZE) };
}
