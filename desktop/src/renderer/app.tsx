/** The whole window: the canvas; over it the First-Run picker until a
 * profile exists, then the profile pill, the floating Chat HUD of the
 * active profile and Settings. */
import { Dialog } from "@axe-os/ui";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { AxeApi } from "../shared/ipc";
import { AxeContext } from "./api";
import { newQueryClient } from "./chat-data";
import { useCliStatus } from "./cli";
import { ActivationBanner } from "./components/activation-banner";
import { DotCanvas } from "./components/dot-canvas";
import { Hud } from "./components/hud";
import { ProfileSetup } from "./components/profile-setup";
import { ProfileSwitcher } from "./components/profile-switcher";
import { SettingsDialog } from "./components/settings-dialog";
import { createHud, HudContext, type HudStore } from "./hud-store";
import { useProfileReset, useProfiles, useTheme } from "./profiles";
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

function Shell() {
  const state = useProfiles();
  const [settings, setSettings] = useState(false);
  // Settings mounts afresh on each open, on the active profile.
  const [opened, setOpened] = useState(0);
  const openSettings = () => {
    setOpened((n) => n + 1);
    setSettings(true);
  };
  const [adding, setAdding] = useState(false);
  const [cli, updateCli] = useCliStatus();
  const activeId = state?.activation.activeId;
  useTheme(state?.app.theme);
  useProfileReset(activeId);
  if (!state) return null;
  if (!state.profiles.length) return <ProfileSetup keyStore={state.keyStore} first cli={cli} onCli={updateCli} />;
  return (
    <>
      <ProfileSwitcher state={state} onNew={() => setAdding(true)} onSettings={openSettings} />
      <ActivationBanner state={state} onSettings={openSettings} cli={cli} onCli={updateCli} />
      {activeId && <Hud key={activeId} onSettings={openSettings} />}
      <SettingsDialog key={opened} open={settings} onOpenChange={setSettings} state={state} cli={{ status: cli, update: updateCli }} />
      <Dialog open={adding} onOpenChange={setAdding} title="New Profile" description="It becomes the active profile; the current one stops.">
        <ProfileSetup keyStore={state.keyStore} first={false} onDone={() => setAdding(false)} />
      </Dialog>
    </>
  );
}

export function App(props: { api: AxeApi; hud?: HudStore; qc?: QueryClient; recorder?: StartRecording }) {
  return (
    <Providers {...props}>
      <DotCanvas />
      <Shell />
    </Providers>
  );
}
