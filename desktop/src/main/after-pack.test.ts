import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCALIZED_DISPLAY_NAME, infoPlistStringsContent, writeLocalizedDisplayName } from "../../scripts/after_pack.mjs";

describe("after_pack localized macOS display name", () => {
  it("writes InfoPlist.strings into Base.lproj, en.lproj, and every existing .lproj directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "axe-after-pack-"));
    try {
      mkdirSync(join(dir, "zh_TW.lproj"));
      mkdirSync(join(dir, "ja.lproj"));
      mkdirSync(join(dir, "not-a-locale"));

      const written = writeLocalizedDisplayName(dir);
      const expected = infoPlistStringsContent(LOCALIZED_DISPLAY_NAME);
      expect(expected).toBe('"CFBundleDisplayName" = "Axe";\n"CFBundleName" = "Axe";\n');

      for (const locale of ["Base.lproj", "en.lproj", "ja.lproj", "zh_TW.lproj"]) {
        const file = join(dir, locale, "InfoPlist.strings");
        expect(written).toContain(file);
        expect(readFileSync(file, "utf8")).toBe(expected);
      }
      expect(written).not.toContain(join(dir, "not-a-locale", "InfoPlist.strings"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
