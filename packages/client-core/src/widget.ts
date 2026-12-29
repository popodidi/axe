/**
 * What one entry of the `WIDGETS` list (widgets.ts) holds. An entry is either
 * described, as blocks every client draws (blocks.ts), or `custom`: each
 * client brings its own component, or says that it has none.
 */
import type { ViewSnapshot, ViewSpec, ViewStatus } from "@axe-os/data-hub";
import type { Block } from "./blocks";

/** Minimal JSON Schema draft-2020-12 subset for widget config & bindings. */
export type JsonSchemaProperty = {
  type: "string" | "number" | "integer" | "boolean" | "object" | "array";
  enum?: readonly (string | number | boolean)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

export type JsonSchemaObject = {
  type: "object";
  additionalProperties?: boolean;
  required?: readonly string[];
  properties?: Readonly<Record<string, JsonSchemaProperty>>;
  oneOf?: readonly { required?: readonly string[] }[];
};

/** A line icon on a 16 by 16 grid: SVG paths (`round`: with round ends), circles (`cx cy r`) and rounded boxes (`x y width height radius`). */
export type IconShape =
  | { path: string; round?: boolean }
  | { circle: readonly [number, number, number] }
  | { box: readonly [number, number, number, number, number] };

/** Values by key: a widget's inputs (what it shows) or settings (how). */
export type Values = Readonly<Record<string, unknown>>;

/** The data a widget reads, by the names its `reads` gives; missing until it first arrives. */
export type WidgetData = { [name: string]: ViewSnapshot | undefined };

type Reads<D> = { [K in keyof D]?: Extract<ViewSpec, { kind: NonNullable<D[K]> extends { kind: infer V } ? V : never }> };

/** What the frame around a widget shows. */
export type Head = {
  /** What it shows now, its filters in words. */
  title: string;
  badge?: { text: string; tone: "info" | "danger" };
  state: "loading" | "ready" | "error";
  error?: string;
  /** Read out by a screen reader when it changes. */
  spoken?: string;
};

type Common<Id extends string> = {
  id: Id;
  title: string;
  /** The title where there is room for one word. */
  short?: string;
  icon: readonly IconShape[];
  /** Search finds it by name: it opens with no inputs. */
  search?: { hint: string; words: string };
  /** Shows everything of its kind, so one at a time is enough. */
  overview?: boolean;
  /** Its title before its content has given one. */
  heading(inputs: Values): string;
  /** The item it shows. */
  inputs: JsonSchemaObject;
  settings: JsonSchemaObject;
  defaults: Values;
  /** Every kind of data it may read. */
  views: readonly ViewSpec["kind"][];
};

export type CustomWidget<Id extends string = string> = Common<Id> & { custom: true };

/**
 * A widget made of blocks. `settings` holds the saved settings, and with them
 * what the client keeps only for this screen: any key an action or a filter
 * sets that the `settings` schema does not name (the open row, typed words).
 */
export type DescribedWidget<Id extends string = string, D = WidgetData> = Common<Id> & {
  custom?: undefined;
  /** What to read now. `data` is what has come so far: one list can say what else is needed. */
  reads(settings: Values, data: D): Reads<D>;
  head(data: D, settings: Values): Head;
  /** Pure: the same data, settings and `now` (ms) give the same blocks. */
  describe(data: D, settings: Values, now: number): readonly Block[];
  /** How often `now` matters, in ms; `null`: never. */
  tick(data: D): number | null;
};

export type Widget = CustomWidget | DescribedWidget;

export const custom = <const W extends Omit<CustomWidget, "custom">>(w: W): W & { custom: true } => ({ ...w, custom: true });

/** An entry whose `describe` knows its data by type; the list holds it as one that reads any. */
export const described =
  <D extends WidgetData>() =>
  <const W extends DescribedWidget<string, D>>(w: W) =>
    w as unknown as DescribedWidget<W["id"]> & Pick<W, "search">;

export const NO_VALUES: JsonSchemaObject = { type: "object", additionalProperties: false, properties: {} };

/** Whether a list has nothing to show yet. */
export const waiting = (snap: { status: ViewStatus } | undefined, rows: number): boolean =>
  !snap || snap.status === "idle" || (snap.status === "loading" && rows === 0);

export const text = (v: unknown): string => (typeof v === "string" ? v : "");
export const botName = (owner: string | null | undefined): string => (owner?.startsWith("bot:") ? owner.slice(4) : (owner ?? ""));
