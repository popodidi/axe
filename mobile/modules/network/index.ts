/**
 * Tells the app when the phone's active network changes (Wi-Fi to cellular,
 * returning from airplane mode, etc.) and whether the current network is
 * metered (cellular / Low Data Mode) so the hub can reconnect at once and
 * prefetch only on Wi-Fi.
 */
import { requireOptionalNativeModule } from "expo";

export type NetworkEvent = { metered: boolean };

type Native = {
  isMetered?(): boolean;
  addListener(name: "onNetworkChange", cb: (ev?: { metered?: boolean }) => void): { remove(): void };
};

const native = requireOptionalNativeModule<Native>("NetworkWatch");

/** Returns true when the network is metered (cellular) or unknown (safe default: no prefetch). */
export function isMeteredNetwork(): boolean {
  try {
    return native?.isMetered?.() ?? true;
  } catch {
    return true;
  }
}

export function watchNetwork(cb: (ev: NetworkEvent) => void): () => void {
  if (!native) return () => {};
  const sub = native.addListener("onNetworkChange", (ev) => {
    const metered = typeof ev?.metered === "boolean" ? ev.metered : isMeteredNetwork();
    cb({ metered });
  });
  return () => sub.remove();
}
