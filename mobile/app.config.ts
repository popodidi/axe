import type { ExpoConfig } from "expo/config";
import { version } from "./package.json";

/**
 * Two apps from one source, side by side on a phone: Axe Edge (from `main`)
 * and Axe (releases, `AXE_MOBILE_VARIANT=stable`).
 */
const stable = process.env.AXE_MOBILE_VARIANT === "stable";
const id = stable ? "io.axeos.mobile" : "io.axeos.mobile.edge";
const icon = stable ? "./assets/icon.png" : "./assets/icon-edge.png";

const config: ExpoConfig = {
  name: stable ? "Axe" : "Axe Edge",
  slug: "axe-mobile",
  version,
  scheme: id,
  orientation: "default",
  userInterfaceStyle: "automatic",
  icon,
  ios: {
    bundleIdentifier: id,
    supportsTablet: true,
    infoPlist: {
      // Plain HTTP only for the names iOS itself treats as local
      // (src/address.ts has the same rule, for Android too).
      NSAppTransportSecurity: { NSAllowsArbitraryLoads: false, NSAllowsLocalNetworking: true },
      NSLocalNetworkUsageDescription: "Axe connects to the server whose address you enter, which can be on your own network.",
      NSPhotoLibraryAddUsageDescription: "Axe adds a picture to your photos when you choose Save Image.",
      ITSAppUsesNonExemptEncryption: false,
    },
  },
  android: {
    package: id,
    allowBackup: false,
    adaptiveIcon: { foregroundImage: "./assets/icon-foreground.png", monochromeImage: "./assets/icon-foreground.png", backgroundColor: "#0b0c0d" },
  },
  plugins: [
    "expo-router",
    "expo-status-bar",
    ["expo-secure-store", { faceIDPermission: false }],
    [
      "expo-build-properties",
      {
        ios: { deploymentTarget: "16.4" },
        // Android has no rule for local addresses only: src/address.ts is the rule.
        android: { minSdkVersion: 24, usesCleartextTraffic: true },
      },
    ],
  ],
};

export default config;
