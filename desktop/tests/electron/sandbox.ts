import type { ElectronApplication } from "@playwright/test";

/**
 * Evaluates `expr` in the first component sandbox, or null while there is
 * none. A remount replaces the sandbox's frame, so a call that lands during
 * the swap fails with a disposed frame or destroyed contents; that is the
 * same "not mounted yet" state, so pollers keep waiting instead of failing.
 */
export async function sandboxEval<T>(app: ElectronApplication, expr: string): Promise<T | null> {
  return app.evaluate(async ({ webContents }, js) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith("axe-component://sandbox/"));
    if (!wc) return null;
    try {
      return (await wc.executeJavaScript(js)) as T;
    } catch (e) {
      if (/Render frame was disposed|Object has been destroyed/.test(String(e))) return null;
      throw e;
    }
  }, expr);
}
