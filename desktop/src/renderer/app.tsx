/** The whole window: the canvas; over it the First-Run picker until a
 * profile exists, then the profile pill, the floating Chat HUD of the
 * active profile and Settings. */
import { Dialog, ToastProvider } from "@axe-os/ui";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import type { AxeApi } from "../shared/ipc";
import { AxeContext } from "./api";
import { newQueryClient } from "./chat-data";
import { ActivationBanner } from "./components/activation-banner";
import { CliBanner } from "./components/cli-path";
import { DotCanvas } from "./components/dot-canvas";
import { Hud } from "./components/hud";
import { PairingDialog, usePairing } from "./components/pairing-dialog";
import { ProfileSetup } from "./components/profile-setup";
import { ProfileSwitcher } from "./components/profile-switcher";
import { SettingsDialog, type SettingsSection } from "./components/settings-dialog";
import { useVoiceSettingsRequest } from "./stt";
import { TitleBar } from "./components/title-bar";
import { NotifyOffer } from "./components/notify-offer";
import { UpdateBanner, useUpdates } from "./components/update-banner";
import banners from "./components/activation-banner.module.css";
import { createHud, HudContext, type HudStore } from "./hud-store";
import { useProfileReset, useProfiles, useTheme } from "./profiles";
import { microphone, RecorderContext, type Recorder } from "./recorder";

export function Providers({
  api,
  hud,
  qc,
  recorder = microphone,
  children,
}: {
  api: AxeApi;
  hud?: HudStore;
  qc?: QueryClient;
  recorder?: Recorder;
  children: React.ReactNode;
}) {
  const [store] = useState(() => hud ?? createHud());
  const [client] = useState(() => qc ?? newQueryClient());
  return (
    <AxeContext.Provider value={api}>
      <QueryClientProvider client={client}>
        <HudContext.Provider value={store}>
          <RecorderContext.Provider value={recorder}>
            <ToastProvider>{children}</ToastProvider>
          </RecorderContext.Provider>
        </HudContext.Provider>
      </QueryClientProvider>
    </AxeContext.Provider>
  );
}

function Shell() {
  const state = useProfiles();
  const updates = useUpdates();
  const [pairing, donePairing] = usePairing();
  const [settings, setSettings] = useState(false);
  // Settings mounts afresh on each open, on the active profile.
  const [opened, setOpened] = useState(0);
  const [section, setSection] = useState<SettingsSection | undefined>(undefined);
  const openAt = useCallback((at?: SettingsSection) => {
    setSection(at);
    setOpened((n) => n + 1);
    setSettings(true);
  }, []);
  const openSettings = () => openAt();
  // The voice menu's "Manage models…".
  useVoiceSettingsRequest(useCallback(() => openAt("voice"), [openAt]));
  const [adding, setAdding] = useState(false);
  const activeId = state?.activation.activeId;
  useTheme(state?.app.theme);
  useProfileReset(activeId);
  if (!state) return null;
  const pair = pairing && <PairingDialog key={`${pairing.server} ${pairing.pair ?? pairing.code ?? ""}`} req={pairing} keyStore={state.keyStore} onDone={donePairing} />;
  if (!state.profiles.length)
    return (
      <>
        <ProfileSetup keyStore={state.keyStore} first />
        {pair}
      </>
    );
  return (
    <>
      <ProfileSwitcher state={state} onNew={() => setAdding(true)} onSettings={openSettings} />
      <div className={banners.stack}>
        <ActivationBanner state={state} onSettings={openSettings} />
        {!state.activation.error && <CliBanner />}
        <UpdateBanner state={updates} />
        <NotifyOffer profile={activeId ?? null} />
      </div>
      {activeId && (
        <Hud
          key={activeId}
          onSettings={openSettings}
          local={state.profiles.find((p) => p.id === activeId)?.server.mode === "local"}
          nodeRunning={state.activation.node === "running"}
        />
      )}
      <SettingsDialog key={opened} open={settings} onOpenChange={setSettings} state={state} updates={updates} section={section} />
      {pair}
      <Dialog open={adding} onOpenChange={setAdding} title="New Profile" description="It becomes the active profile; the current one stops.">
        <ProfileSetup keyStore={state.keyStore} first={false} onDone={() => setAdding(false)} />
      </Dialog>
    </>
  );
}

export function App(props: { api: AxeApi; hud?: HudStore; qc?: QueryClient; recorder?: Recorder }) {
  return (
    <Providers {...props}>
      <DotCanvas />
      <TitleBar />
      <Shell />
    </Providers>
  );
}
