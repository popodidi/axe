/** Find in a native view (a web page, a generated widget): Chromium searches and marks, Main asks it (main/view-find.ts). */
import type { AxeApi } from "../../shared/ipc";
import type { FindSource } from "./surface";

export function viewFind(api: Pick<AxeApi, "findInView" | "onFoundInView">, paneId: string): FindSource {
  return (report) => {
    let query = "";
    const ask = (step: 0 | 1 | -1) => void api.findInView?.(paneId, { text: query, step });
    const off = api.onFoundInView?.((ev) => {
      if (ev.paneId === paneId && query) report({ current: ev.current, total: ev.total });
    });
    return {
      search(q) {
        query = q;
        report(null);
        ask(0);
      },
      step: (direction) => query && ask(direction),
      clear() {
        query = "";
        void api.findInView?.(paneId, { text: "", step: 0 });
      },
      close(focus) {
        off?.();
        void api.findInView?.(paneId, null, focus);
      },
    };
  };
}
