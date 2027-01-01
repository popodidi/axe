/**
 * Tells the app when the phone's active network changes (Wi-Fi to cellular,
 * returning from airplane mode, etc.) so the hub can reconnect at once.
 */
import { requireOptionalNativeModule } from "expo";

type Native = {
  addListener(name: "onNetworkChange", cb: () => void): { remove(): void };
};

const native = requireOptionalNativeModule<Native>("NetworkWatch");

export function watchNetwork(cb: () => void): () => void {
  if (!native) return () => {};
  const sub = native.addListener("onNetworkChange", cb);
  return () => sub.remove();
}
