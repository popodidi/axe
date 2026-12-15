/**
 * The signed-mode `SignedUpdater`: electron-updater's Squirrel.Mac updater
 * (it verifies the downloaded app's code signature before installing),
 * pointed at the one release `UpdateService` picked. Its generic provider
 * reads `<base>/<channel>-mac.yml` and downloads the `.zip` it names.
 * Loaded only in a signed build: an unsigned one never imports it.
 *
 * `autoInstallOnAppQuit` stays on: only then does electron-updater hand the
 * downloaded zip to the native Squirrel.Mac updater (MacUpdater), which
 * installs it on quit or on `quitAndInstall()`. Downloads run one at a
 * time: electron-updater joins a check or download already in flight, so a
 * channel switch mid-download waits for it rather than share its result.
 */
import type { UpdateChannel } from "../../shared/profiles";
import type { SignedUpdater } from "./update-service";

export async function electronSignedUpdater(log: (line: string) => void): Promise<SignedUpdater> {
  const { autoUpdater } = await import("electron-updater");
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = { info: (m: unknown) => log(String(m)), warn: (m: unknown) => log(String(m)), error: (m: unknown) => log(String(m)), debug: () => {} };
  let last: Promise<unknown> = Promise.resolve();
  const one = async ({ base, channel, version }: { base: string; channel: UpdateChannel; version: string }) => {
    autoUpdater.setFeedURL({ provider: "generic", url: base, channel });
    autoUpdater.channel = channel;
    // Setting a channel turns downgrades on; they stay off (edge → beta).
    autoUpdater.allowDowngrade = false;
    autoUpdater.allowPrerelease = channel === "edge";
    const r = await autoUpdater.checkForUpdates();
    if (!r?.isUpdateAvailable) throw new Error(`the feed has no update to ${version}`);
    if (r.updateInfo.version !== version) throw new Error(`the feed offers ${r.updateInfo.version}, not ${version}`);
    await autoUpdater.downloadUpdate();
  };
  return {
    download(r) {
      const run = last.catch(() => {}).then(() => one(r));
      last = run;
      return run;
    },
    quitAndInstall() {
      autoUpdater.quitAndInstall(false, true);
    },
  };
}
