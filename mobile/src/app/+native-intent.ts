import { clearInitialURL } from "expo-linking";
import { hasPairingScheme, opened, readPairing } from "../pairing";

/** Keep the link out of navigation state, including the unmatched route.
 * A running app stays on its screen while it handles the link. */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {
  if (!hasPairingScheme(path)) return path;
  clearInitialURL();
  opened(readPairing(path));
  return initial ? "/" : null;
}
