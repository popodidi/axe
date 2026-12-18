import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_DISPLAY_NAME, LEGACY_USER_DATA_DIR, resolveUserDataPath } from "./app-identity";

describe("app-identity", () => {
  it("exposes Axe as the display name and preserves the legacy packaged userData dir", () => {
    expect(APP_DISPLAY_NAME).toBe("Axe");
    expect(LEGACY_USER_DATA_DIR).toBe("Axe Desktop");
    expect(
      resolveUserDataPath({
        isPackaged: true,
        appDataDir: "/Users/me/Library/Application Support",
      }),
    ).toBe(join("/Users/me/Library/Application Support", "Axe Desktop"));
  });

  it("honors AXE_DESKTOP_USER_DATA over the packaged default", () => {
    expect(
      resolveUserDataPath({
        envUserData: "/tmp/custom-userdata",
        isPackaged: true,
        appDataDir: "/Users/me/Library/Application Support",
      }),
    ).toBe("/tmp/custom-userdata");
  });

  it("leaves unpackaged development runs on Electron's default userData path", () => {
    expect(
      resolveUserDataPath({
        isPackaged: false,
        appDataDir: "/Users/me/Library/Application Support",
      }),
    ).toBeNull();
  });
});
