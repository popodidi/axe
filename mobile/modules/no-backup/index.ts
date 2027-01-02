/**
 * Marks a directory or file as excluded from iOS iCloud/iTunes backups
 * (`NSURLIsExcludedFromBackupKey`). On Android, `app.config.ts` sets
 * `allowBackup: false` for the whole app.
 */
import { requireOptionalNativeModule } from "expo";

type Native = {
  excludeFromBackup(path: string): boolean;
};

const native = requireOptionalNativeModule<Native>("NoBackup");

export function excludeFromBackup(path: string): void {
  try {
    native?.excludeFromBackup(path);
  } catch {
    // Non-fatal; Android already disables backups app-wide.
  }
}
