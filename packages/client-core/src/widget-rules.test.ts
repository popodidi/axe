import { describe, expect, it } from "vitest";
import { CANVAS_WIDGET_SCHEMA_VERSION, validateManifest } from "./widget-contract";
import { MAX_WIDGET_BUNDLE_BYTES } from "./widget-sandbox";
import rules from "./widget-rules.json";

describe("the manifest rules `axe widget` is held to as well", () => {
  it("has the same schema and size limit", () => {
    expect(rules.schemaVersion).toBe(CANVAS_WIDGET_SCHEMA_VERSION);
    expect(rules.maxBundleBytes).toBe(MAX_WIDGET_BUNDLE_BYTES);
  });

  it.each(rules.cases)("$name", ({ ok, change }) => {
    const manifest = Object.fromEntries(Object.entries({ ...rules.manifest, ...change }).filter(([, v]) => v !== null));
    const checked = validateManifest(manifest);
    // A client opens a bundled one of its own; a published one is always from the store.
    expect(checked.ok && checked.value.source === "store").toBe(ok);
  });
});
