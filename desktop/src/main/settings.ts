/**
 * App-level settings, independent of the active profile:
 * `<userData>/settings.json` (theme, app icon, how notifications show on this Mac,
 * voice input's speech model; written atomically). An `updateChannel` earlier builds
 * stored no longer picks the channel (the app is the channel: Axe or Axe
 * Edge), but it is kept, unchanged on every write: `edge` means the user
 * chose edge builds, so Axe points at Axe Edge (update-service.ts) and Axe
 * Edge offers to import Axe's profiles (edge-import.ts).
 *
 * The app icon is stored only when it is not the app's own (Axe light, Axe
 * Edge dark), so importing Axe's settings leaves Axe Edge its icon.
 *
 * `AXE_DESKTOP_CHANNEL` (`beta` or `edge`) picks the update channel of a
 * development run (index.ts).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BUILT_ICON } from "../shared/app-icon";
import { MODEL_ID } from "../shared/stt";
import { DEFAULT_APP, notificationPrefs, rcSettings, type AppIcon, type AppSettings, type AppSettingsPatch, type UpdateChannel } from "../shared/profiles";

const channelOf = (v: unknown): UpdateChannel | null => (v === "beta" || v === "edge" ? v : null);

function clean(v: unknown, ownIcon: AppIcon): AppSettings {
  const r = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const theme = r.theme === "system" || r.theme === "dark" || r.theme === "light" ? r.theme : DEFAULT_APP.theme;
  const sttModel = typeof r.sttModel === "string" && MODEL_ID.test(r.sttModel) ? r.sttModel : null;
  const appIcon = r.appIcon === "light" || r.appIcon === "dark" || r.appIcon === "auto" ? r.appIcon : ownIcon;
  return {
    webLinks: r.webLinks === "browser" ? "browser" : DEFAULT_APP.webLinks,
    theme,
    appIcon,
    notifications: notificationPrefs(r.notifications),
    sttModel,
    rc: rcSettings(r.rc),
  };
}

export class AppSettingsStore {
  private data: AppSettings;

  constructor(
    private readonly file: string | null,
    opts: { env?: NodeJS.ProcessEnv; edge?: boolean } = {},
  ) {
    this.envChannel = channelOf(opts.env?.AXE_DESKTOP_CHANNEL?.trim());
    this.edge = opts.edge === true;
    this.ownIcon = this.edge ? BUILT_ICON.edge : BUILT_ICON.stable;
    this.data = this.load();
  }

  /** These are Axe Edge's. */
  readonly edge: boolean;
  private readonly ownIcon: AppIcon;

  /** `AXE_DESKTOP_CHANNEL`, when it names a channel. */
  readonly envChannel: UpdateChannel | null;

  /** The `updateChannel` an earlier build stored, when it names a channel. */
  get chosenChannel(): UpdateChannel | null {
    return this.chosen;
  }

  private chosen: UpdateChannel | null = null;

  private load(): AppSettings {
    const f = this.file;
    if (f && existsSync(f)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(f, "utf8"));
        this.chosen = channelOf((raw as Record<string, unknown> | null)?.updateChannel);
        return clean(raw, this.ownIcon);
      } catch {
        // Unreadable: kept aside, defaults from here on.
        renameSync(f, `${f}.unreadable-${Date.now()}`);
        return { ...DEFAULT_APP, appIcon: this.ownIcon };
      }
    }
    return { ...DEFAULT_APP, appIcon: this.ownIcon };
  }

  private write(v: AppSettings) {
    const f = this.file;
    if (!f) return;
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    const tmp = `${f}.tmp`;
    const { appIcon, ...rest } = v;
    const stored = { ...rest, ...(appIcon === this.ownIcon ? {} : { appIcon }), ...(this.chosen ? { updateChannel: this.chosen } : {}) };
    writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n");
    renameSync(tmp, f);
  }

  /** The settings. */
  get app(): AppSettings {
    return {
      ...this.data,
      notifications: { ...this.data.notifications },
      rc: { ...this.data.rc, allowedBots: [...this.data.rc.allowedBots], mutedBots: [...this.data.rc.mutedBots] },
    };
  }

  set(patch: AppSettingsPatch): AppSettings {
    const next: AppSettings = {
      ...this.data,
      ...patch,
      notifications: { ...this.data.notifications, ...patch.notifications },
      rc: {
        ...this.data.rc,
        ...patch.rc,
        allowedBots: patch.rc?.allowedBots ? [...patch.rc.allowedBots] : [...this.data.rc.allowedBots],
        mutedBots: patch.rc?.mutedBots ? [...patch.rc.mutedBots] : [...this.data.rc.mutedBots],
      },
    };
    this.write(next);
    this.data = next;
    return this.app;
  }
}
