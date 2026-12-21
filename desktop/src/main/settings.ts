/**
 * App-level settings, independent of the active profile:
 * `<userData>/settings.json` (theme, how notifications show on this Mac,
 * voice input's speech model; written atomically). Earlier builds kept
 * them in `profiles.json` under `app`: that copy seeds a missing
 * `settings.json` once (`legacy`). An `updateChannel` earlier builds
 * stored no longer picks the channel (the app is the channel: Axe or Axe
 * Edge), but it is kept, unchanged on every write: `edge` means the user
 * chose edge builds, so Axe points at Axe Edge (update-service.ts) and Axe
 * Edge offers to import Axe's profiles (edge-import.ts).
 *
 * `AXE_DESKTOP_CHANNEL` (`beta` or `edge`) picks the update channel of a
 * development run (index.ts).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MODEL_ID } from "../shared/stt";
import { DEFAULT_APP, notificationPrefs, rcSettings, type AppSettings, type AppSettingsPatch, type UpdateChannel } from "../shared/profiles";

const channelOf = (v: unknown): UpdateChannel | null => (v === "beta" || v === "edge" ? v : null);

function clean(v: unknown): AppSettings {
  const r = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const theme = r.theme === "system" || r.theme === "dark" || r.theme === "light" ? r.theme : DEFAULT_APP.theme;
  const sttModel = typeof r.sttModel === "string" && MODEL_ID.test(r.sttModel) ? r.sttModel : null;
  return {
    theme,
    notifications: notificationPrefs(r.notifications),
    sttModel,
    rc: rcSettings(r.rc),
  };
}

export class AppSettingsStore {
  private data: AppSettings;

  constructor(
    private readonly file: string | null,
    opts: { legacy?: () => unknown; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.envChannel = channelOf(opts.env?.AXE_DESKTOP_CHANNEL?.trim());
    this.data = this.load(opts.legacy);
  }

  /** `AXE_DESKTOP_CHANNEL`, when it names a channel. */
  readonly envChannel: UpdateChannel | null;

  /** The `updateChannel` an earlier build stored, when it names a channel. */
  get chosenChannel(): UpdateChannel | null {
    return this.chosen;
  }

  private chosen: UpdateChannel | null = null;

  private load(legacy?: () => unknown): AppSettings {
    const f = this.file;
    if (f && existsSync(f)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(f, "utf8"));
        this.chosen = channelOf((raw as Record<string, unknown> | null)?.updateChannel);
        return clean(raw);
      } catch {
        // Unreadable: kept aside, defaults from here on.
        renameSync(f, `${f}.unreadable-${Date.now()}`);
        return { ...DEFAULT_APP };
      }
    }
    const old = legacy?.();
    this.chosen = channelOf((old as Record<string, unknown> | null | undefined)?.updateChannel);
    const v = old ? clean(old) : { ...DEFAULT_APP };
    if (old && f) this.write(v);
    return v;
  }

  private write(v: AppSettings) {
    const f = this.file;
    if (!f) return;
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    const tmp = `${f}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.chosen ? { ...v, updateChannel: this.chosen } : v, null, 2) + "\n");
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
