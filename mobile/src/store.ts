/** Small saved texts, in the app's SQLite file (out of backups on Android: app.config.ts). */
import Storage from "expo-sqlite/kv-store";
import type { Store } from "./writing";

export const store: Store = {
  read(name) {
    try {
      return Storage.getItemSync(name);
    } catch {
      return null;
    }
  },
  write(name, value) {
    try {
      Storage.setItemSync(name, value);
    } catch {
      // No room on the phone: it still works until the app ends.
    }
  },
};
