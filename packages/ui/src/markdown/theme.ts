// Whether the page shows the light theme: both apps mark it on the root
// element (`<html data-theme="light">`, dark otherwise), so this watches that
// attribute instead of an app's own theme store.
import { useSyncExternalStore } from "react";

function subscribe(fn: () => void) {
  const observer = new MutationObserver(fn);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}
const isLight = () => document.documentElement.dataset.theme === "light";

export function useLightTheme(): boolean {
  return useSyncExternalStore(subscribe, isLight, () => false);
}
