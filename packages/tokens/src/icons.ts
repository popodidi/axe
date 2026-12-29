// The icons both Desktop and a phone app draw: shapes only, on a 16 by 16
// grid. The client sets the size, the color and the stroke width of the place
// (Desktop uses 1.3 to 1.6). A shape is not filled and stroked with round caps
// and joins (task states: plain ones), unless its own attributes say otherwise.
//
// A shape is an SVG tag with its attributes, which both React
// (`<IconShapes>` in @axe-os/ui) and react-native-svg (Path, Circle, Rect)
// take as they are. Icons of one client alone stay with that client.

type Paint = { readonly fill?: "currentColor"; readonly stroke?: "none" };
type Path = readonly ["path", { readonly d: string } & Paint];
type Circle = readonly ["circle", { readonly cx: number; readonly cy: number; readonly r: number } & Paint];
type Rect = readonly ["rect", { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly rx: number } & Paint];
export type IconShape = Path | Circle | Rect;
export type Icon = readonly IconShape[];

const path = (d: string, paint: Paint = {}): Path => ["path", { d, ...paint }];
const circle = (cx: number, cy: number, r: number, paint: Paint = {}): Circle => ["circle", { cx, cy, r, ...paint }];
const rect = (x: number, y: number, width: number, height: number, rx: number): Rect => ["rect", { x, y, width, height, rx }];
const dot = { fill: "currentColor", stroke: "none" } as const;

export const ICON_VIEW_BOX = "0 0 16 16";

/** What a reference in a message points to. */
export const refIcons = {
  task: [rect(2.5, 2.5, 11, 11, 2.5), path("m5.5 8.2 1.8 1.8 3.4-3.8")],
  doc: [path("M4 1.5h5l3 3v10H4z"), path("M9 1.5v3h3M6 8h4M6 10.5h4")],
  folder: [path("M1.5 4a1 1 0 0 1 1-1h3.5l1.5 1.5h6a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z")],
  blob: [path("M4 1.5h5l3 3v10H4z"), path("M9 1.5v3h3")],
  bot: [rect(2.5, 5, 11, 8.5, 2.5), path("M8 2.5V5M6 9h.01M10 9h.01")],
  chat: [path("M2.5 3.5h11v7.5H7l-3 2.5v-2.5H2.5z")],
  goal: [circle(8, 8, 5.5), circle(8, 8, 2)],
  routine: [path("M13 8a5 5 0 1 1-1.5-3.6"), path("M11.8 1.8v2.8H9"), path("M8 5.5V8l1.6 1")],
  service: [rect(2.5, 2.5, 11, 4.5, 1.5), rect(2.5, 9, 11, 4.5, 1.5), path("M5 4.75h.01M5 11.25h.01")],
  tunnel: [circle(8, 8, 5.5), path("M2.5 8h11M8 2.5c1.6 1.5 2.3 3.3 2.3 5.5S9.6 12 8 13.5C6.4 12 5.7 10.2 5.7 8S6.4 4 8 2.5")],
  widget: [rect(2.5, 2.5, 4.5, 4.5, 1.25), rect(9, 2.5, 4.5, 4.5, 1.25), rect(2.5, 9, 4.5, 4.5, 1.25), rect(9, 9, 4.5, 4.5, 2.25)],
  missing: [circle(8, 8, 5.5), path("M8 5v3.5M8 10.75v.5")],
  lock: [rect(3.5, 7, 9, 6.5, 1.5), path("M5.5 7V5.5a2.5 2.5 0 0 1 5 0V7")],
} as const satisfies Record<string, Icon>;

/** Task states. Decorative: the label beside one carries the meaning. */
export const stateIcons = {
  pending: [circle(8, 8, 5.5)],
  in_progress: [circle(8, 8, 5.5), path("M8 2.5a5.5 5.5 0 0 1 0 11z", { fill: "currentColor" })],
  blocked: [path("M6 4.5v7M10 4.5v7")],
  waiting: [circle(8, 8, 5.5), path("M8 5v3l2 1.5")],
  escalated: [path("M8 2l6 6-6 6-6-6z M8 5.5v3.5 M8 10.75v.5")],
  done: [path("M3 8.5l3 3 7-7")],
} as const satisfies Record<string, Icon>;

/** What search finds and what opens as an item: distinct without color. */
export const kindIcons = {
  bot: [rect(2.75, 2.75, 10.5, 10.5, 2.75), path("M5.75 10.25 8 5.25l2.25 5M6.5 8.75h3")],
  thread: [path("M4.25 3.25v5.5a2 2 0 0 0 2 2h5.5"), path("M9.5 8.5 11.75 10.75 9.5 13")],
  chat: [path("M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-2.75 2V11H4.5A1.5 1.5 0 0 1 3 9.5v-5Z")],
  /** A chat its reader can only read. */
  readonly: [path("M2.5 8s2.25-3.5 5.5-3.5S13.5 8 13.5 8s-2.25 3.5-5.5 3.5S2.5 8 2.5 8Z"), circle(8, 8, 1.5)],
  task: [rect(2.75, 2.75, 10.5, 10.5, 2.25), path("M5.5 8.25 7.25 10 10.75 6")],
  doc: [path("M4.25 2.5h5l3 3v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"), path("M9.25 2.5v3h3M5.75 8.25h4.5M5.75 10.75h3")],
  blob: [path("M10.75 4.75 6.5 9a1.5 1.5 0 0 0 2.12 2.12l4.25-4.25a3 3 0 1 0-4.24-4.24L4.25 7a4.5 4.5 0 0 0 6.36 6.36l3.14-3.14")],
  widget: [rect(2.75, 2.75, 4.5, 4.5, 1.25), rect(8.75, 2.75, 4.5, 4.5, 1.25), rect(2.75, 8.75, 4.5, 4.5, 1.25), rect(8.75, 8.75, 4.5, 4.5, 2.25)],
  browser: [circle(8, 8, 5.5), path("M2.75 8h10.5M8 2.5c1.65 1.55 2.5 3.4 2.5 5.5S9.65 11.95 8 13.5C6.35 11.95 5.5 10.1 5.5 8S6.35 4.05 8 2.5Z")],
  action: [path("M8.75 2.25 4.25 9h3.75l-.75 4.75L11.75 7H8l.75-4.75Z")],
  board: [path("M6.5 4.25h6.75M6.5 8h6.75M6.5 11.75h6.75"), path("M2.75 4.25 3.5 5l1.25-1.5M2.75 8l.75.75L4.75 7.25M2.75 11.75l.75.75 1.25-1.5")],
  cost: [path("M2.75 13.25h10.5"), path("M4.25 13.25v-4M7.25 13.25v-7M10.25 13.25v-5M13.25 13.25V3.5")],
  runs: [path("M1.75 8h2.5l1.5-4 3 8 1.75-4h3.75")],
  attention: [path("M8 2.25a4 4 0 0 0-4 4v2.5l-1.25 2.5h10.5L12 8.75v-2.5a4 4 0 0 0-4-4Z"), path("M6.5 13.25a1.5 1.5 0 0 0 3 0")],
  services: [rect(2.75, 2.75, 10.5, 4.25, 1.25), rect(2.75, 9, 10.5, 4.25, 1.25), path("M5.25 4.875h.5M5.25 11.125h.5")],
  fleet: [circle(8, 3.75, 1.75), circle(3.75, 12.25, 1.75), circle(12.25, 12.25, 1.75), path("M7.2 5.35 4.6 10.65M8.8 5.35l2.6 5.3M5.5 12.25h5")],
  goals: [circle(8, 8, 5.5), circle(8, 8, 2.5)],
  pulse: [circle(3.5, 4, 1.5), circle(3.5, 12, 1.5), circle(12.5, 8, 1.75), path("M5 4c3 0 2.5 4 5.75 4M5 12c3 0 2.5-4 5.75-4")],
  terminal: [rect(1.75, 2.75, 12.5, 10.5, 2), path("m4.75 6 2 2-2 2M8.5 10.25h2.75")],
  settings: [path("M2.75 5h5.5M11.75 5h1.5M2.75 11h1.5M7.75 11h5.5"), circle(10, 5, 1.75), circle(6, 11, 1.75)],
} as const satisfies Record<string, Icon>;

/** One step of a run, by what it did. */
export const stepIcons = {
  shell: [path("M2.75 5 5.5 7.75 2.75 10.5M8 11h5")],
  file: [path("M4.25 2.5h5l3 3v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1ZM9.25 2.5v3h3")],
  search: [path("M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9ZM10.25 10.25l3.25 3.25")],
  send: [path("M13.5 2.5 2.75 6.75l4.5 2 2 4.5L13.5 2.5ZM7.25 8.75l2.5-2.5")],
  thinking: [circle(4, 8, 1.1, dot), circle(8, 8, 1.1, dot), circle(12, 8, 1.1, dot)],
  tool: [path("M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3M4.1 4.1l1.4 1.4M10.5 10.5l1.4 1.4M4.1 11.9l1.4-1.4M10.5 5.5l1.4-1.4")],
} as const satisfies Record<string, Icon>;

/** What the user does in a chat: a message's actions, the chat's, the composer's. */
export const actionIcons = {
  react: [circle(7.5, 8.5, 5.5), path("M5.5 10.2c.5.7 1.2 1 2 1s1.5-.3 2-1M5.7 6.8h.01M9.3 6.8h.01M13 1.5v4M11 3.5h4")],
  reply: [path("M6 4 2.5 7.5 6 11M2.5 7.5H9a4.5 4.5 0 0 1 4.5 4.5v1")],
  thread: [path("M2.5 3.5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H7l-3 2.5v-2.5h-.5a1 1 0 0 1-1-1z"), path("M5.5 5.5h5M5.5 8h3")],
  /** Show in chat. */
  show: [path("M8 2.5v8.5M4 7.5 8 11.5l4-4M3 13.5h10")],
  copy: [rect(5.5, 5.5, 8, 8, 1.5), path("M10.5 3.5V3A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5")],
  check: [path("m3 8.5 3.2 3L13 4.5")],
  chevronDown: [path("m4 6 4 4 4-4")],
  more: [circle(3.5, 8, 0.6), circle(8, 8, 0.6), circle(12.5, 8, 0.6)],
  rename: [path("M10.5 2.5l3 3-8 8H2.5v-3z")],
  archive: [rect(2, 2.5, 12, 3, 0.75), path("M3.25 5.5v7.25a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V5.5"), path("M6.25 8.5h3.5")],
  delete: [path("M2.5 4h11M6 4V2.75a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75V4"), path("M3.75 4l.6 8.6a1 1 0 0 0 1 .9h5.3a1 1 0 0 0 1-.9l.6-8.6M6.75 6.75v4M9.25 6.75v4")],
  search: [circle(7, 7, 4.25), path("M10.25 10.25 13.5 13.5")],
  mic: [path("M8 1.75a2.25 2.25 0 0 0-2.25 2.25v4a2.25 2.25 0 0 0 4.5 0V4A2.25 2.25 0 0 0 8 1.75ZM3.75 7.5v.5a4.25 4.25 0 0 0 8.5 0v-.5M8 12.25v2")],
} as const satisfies Record<string, Icon>;

/** The header of an opened item: a pane in Desktop. */
export const headerIcons = {
  back: [path("M9.75 3.75 5.5 8l4.25 4.25")],
  close: [path("M4.5 4.5 11.5 11.5"), path("M11.5 4.5 4.5 11.5")],
  more: [circle(4, 8, 1, dot), circle(8, 8, 1, dot), circle(12, 8, 1, dot)],
  /** Open outside the app. */
  external: [path("M5 11 11.5 4.5"), path("M6.75 4.5h4.75v4.75")],
} as const satisfies Record<string, Icon>;

/** The Axe mark: the two blades of `web/app/icon.svg`, filled, with no stroke. */
export const MARK = {
  viewBox: "58 58 396 396",
  d: "M296.39 188.203 Q303.602 180.99 296.39 172.335 Q266.819 136.994 274.752 84.343 Q276.916 64.869 253.836 69.197 Q95.161 95.161 69.197 253.836 Q64.869 276.916 84.343 274.752 Q136.994 266.819 172.335 296.39 Q180.99 303.602 188.203 296.39 L209.84 274.752 Q214.889 269.704 214.889 261.049 L214.889 229.314 Q214.889 214.889 229.314 214.889 L261.049 214.889 Q269.704 214.889 274.752 209.84 Z M215.61 323.797 Q208.398 331.01 215.61 339.665 Q245.181 375.006 237.248 427.657 Q235.084 447.131 258.164 442.803 Q416.839 416.839 442.803 258.164 Q447.131 235.084 427.657 237.248 Q375.006 245.181 339.665 215.61 Q331.01 208.398 323.797 215.61 L302.16 237.248 Q297.111 242.296 297.111 250.951 L297.111 282.686 Q297.111 297.111 282.686 297.111 L250.951 297.111 Q242.296 297.111 237.248 302.16 Z",
} as const;
