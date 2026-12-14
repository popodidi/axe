import type { ReactNode } from "react";
import type { Viewport } from "next";
// The doc page draws under a phone's rounded corners and browser toolbar
// (viewport-fit=cover), so its padding can add the safe-area insets and
// nothing at the bottom hides behind the toolbar
// (components/dashboard/doc-page.module.css `.page`).
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};
export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
