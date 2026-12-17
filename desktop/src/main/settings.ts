/**
 * App-level settings, independent of the active profile:
 * `<userData>/settings.json` (theme, update channel, how notifications
 * show on this Mac, voice input's speech model; written atomically).
 * Earlier builds kept them in `profiles.json` under `app`: that copy seeds
 * a missing `settings.json` once (`legacy`).
 *
 * `AXE_DESKTOP_CHANNEL` (`beta` or `edge`) overrides the stored update
 * channel for that launch; Settings shows it and cannot change it.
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
    updateChannel: channelOf(r.updateChannel) ?? DEFAULT_APP.updateChannel,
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

  private load(legacy?: () => unknown): AppSettings {
    const f = this.file;
    if (f && existsSync(f)) {
      try {
        return clean(JSON.parse(readFileSync(f, "utf8")));
      } catch {
        // Unreadable: kept aside, defaults from here on.
        renameSync(f, `${f}.unreadable-${Date.now()}`);
        return { ...DEFAULT_APP };
      }
    }
    const old = legacy?.();
    const v = old ? clean(old) : { ...DEFAULT_APP };
    if (old && f) this.write(v);
    return v;
  }

  private write(v: AppSettings) {
    const f = this.file;
    if (!f) return;
    mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
    const tmp = `${f}.tmp`;
    writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n");
    renameSync(tmp, f);
  }

  /** The stored settings (the update channel as Settings chose it). */
  get stored(): AppSettings {
    return {
      ...this.data,
      notifications: { ...this.data.notifications },
      rc: { ...this.data.rc, allowedBots: [...this.data.rc.allowedBots], mutedBots: [...this.data.rc.mutedBots] },
    };
  }

  /** What applies now: the stored settings, the channel overridden by the environment. */
  get app(): AppSettings {
    return {
      ...this.data,
      notifications: { ...this.data.notifications },
      rc: { ...this.data.rc, allowedBots: [...this.data.rc.allowedBots], mutedBots: [...this.data.rc.mutedBots] },
      updateChannel: this.envChannel ?? this.data.updateChannel,
    };
  }

  channel(): { channel: UpdateChannel; from: "settings" | "env" } {
    return this.envChannel ? { channel: this.envChannel, from: "env" } : { channel: this.data.updateChannel, from: "settings" };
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
