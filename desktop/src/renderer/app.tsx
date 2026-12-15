/** The whole window: the canvas and the floating Chat HUD over it. */
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { AxeApi } from "../shared/ipc";
import { AxeContext } from "./api";
import { newQueryClient } from "./chat-data";
import { DotCanvas } from "./components/dot-canvas";
import { Hud } from "./components/hud";
import { createHud, HudContext, type HudStore } from "./hud-store";
import { RecorderContext, startMicrophone, type StartRecording } from "./recorder";

export function Providers({
  api,
  hud,
  qc,
  recorder = startMicrophone,
  children,
}: {
  api: AxeApi;
  hud?: HudStore;
  qc?: QueryClient;
  recorder?: StartRecording;
  children: React.ReactNode;
}) {
  const [store] = useState(() => hud ?? createHud());
  const [client] = useState(() => qc ?? newQueryClient());
  return (
    <AxeContext.Provider value={api}>
      <QueryClientProvider client={client}>
        <HudContext.Provider value={store}>
          <RecorderContext.Provider value={recorder}>{children}</RecorderContext.Provider>
        </HudContext.Provider>
      </QueryClientProvider>
    </AxeContext.Provider>
  );
}

export function App(props: { api: AxeApi; hud?: HudStore; qc?: QueryClient; recorder?: StartRecording }) {
  return (
    <Providers {...props}>
      <DotCanvas />
      <Hud />
    </Providers>
  );
}
