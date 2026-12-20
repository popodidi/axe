import type { ReactNode } from "react";
import "./globals.css";
import { ToastProvider, TooltipProvider } from "@axe-os/ui";
import { themeScript } from "../lib/theme-script";
import { layoutScript } from "../lib/layout-script";
// Axe OS type: Inter and DM Mono, the axe-os.io site's fonts, served from
// this app (@axe-os/ui fonts.css, imported by globals.css), so the browser
// makes no remote font request. Icons: app/favicon.ico, icon.svg and
// apple-icon.png (Next.js file conventions).
export const metadata = {
  description: "Axe OS control plane dashboard",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    // The theme script sets data-theme before hydration.
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* The fallback; the dashboard retitles the tab per view
            (app/dashboard.tsx). Not metadata.title: Next re-renders that
            after hydration, over the dashboard's. */}
        <title>Axe OS</title>
        {/* Applies a stored light theme before first paint (no flash). */}
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        {/* Applies saved nav and detail-pane sizes before first paint. */}
        <script dangerouslySetInnerHTML={{ __html: layoutScript }} />
      </head>
      <body>
        {/* One toast stack and one tooltip delay for every view. */}
        <ToastProvider>
          <TooltipProvider>{children}</TooltipProvider>
        </ToastProvider>
      </body>
    </html>
  );
}
