/**
 * Settings (store doc harvis/docs/decisions/axe-desktop-settings-design.md,
 * option A): a fixed two-column sheet. The left rail has two scopes:
 *
 * - Profile (one server connection; the inspected profile is named, active
 *   or idle, and another one can be picked to inspect without switching):
 *   - Connection: name, a local server's directory (Reveal), listen address
 *     and status, or a remote server's URL, its API key (write-only: the
 *     field is empty and says whether a key is stored) and a connection
 *     test; Delete Profile in its danger zone.
 *   - Bots: who works there, with a page per bot and New bot, a pane of its
 *     own with pages inside (bots-settings.tsx).
 *   - Nodes: the computers they work on, this Mac's own node first, a page
 *     per node with its speech-to-text model (nodes-settings.tsx,
 *     local-node.tsx).
 *   - Runtimes: the tools and logins its bots think with, a pane of its own
 *     with pages inside (runtimes-settings.tsx).
 *   - Routing: which runtime does which work: the rules in the order the
 *     server applies them, what each bot runs on, and why
 *     (routing-settings.tsx).
 *   The header holds the profile's tools: Copy Shell Env and Open Portal.
 * - Axe Desktop (this Mac): General (theme, the Dock
 *   icon, and the active profile's
 *   companion side: where the companion docks, saved with that profile),
 *   Voice (voice input's model, microphone and language; speech-models.tsx
 *   `VoiceModels`), CLI (the `axe` command in PATH, cli-path.tsx) and
 *   Privacy (what is sent, and problem reports; privacy-settings.tsx) and
 *   Updates (update-settings.tsx).
 *
 * Profile fields save together from a bar that appears once one is edited
 * (edits survive moving between sections; picking another profile or
 * closing asks to discard them); app settings and what is on the server apply
 * at once. Saving a new URL or key on the active profile reconnects it (Main runs
 * the switch sequence again).
 */
import { AlertDialog, Alert, Button, Dialog, DialogClose, Input, Panel, PanelHead, Select, Tooltip, useToast } from "@axe-os/ui";
import { useEffect, useRef, useState } from "react";
import { plainHttpRisk, type ProfilePatch, type ProfilesState, type ProfileView, type AppIcon, type Theme, type CompanionSide } from "../../shared/profiles";
import { APP_SECTIONS, PROFILE_SECTIONS, SECTION_TITLES, type BotsPage, type NodesPage, type RoutingPage, type RuntimesPage, type SettingsPage, type SettingsSection } from "../../shared/settings-sections";
import type { UpdateState } from "../../shared/updates";
import { unwrap, useAxe } from "../api";
import { useLinkDispatch } from "../canvas/link-context";
import axeDark from "../../../build/app-icons/axe-dark-preview.png";
import axeLight from "../../../build/app-icons/axe-light-preview.png";
import edgeDark from "../../../build/app-icons/edge-dark-preview.png";
import edgeLight from "../../../build/app-icons/edge-light-preview.png";
import { isMacPlatform } from "../../shared/shortcuts";
import { useBots } from "../bots-data";
import { useNodes } from "../nodes-data";
import { keyStoreText } from "../profiles";
import { useRuntimes } from "../runtimes-data";
import { useConnection } from "../use-connection";
import { BotsPane } from "./bots-settings";
import { CliSettings, copiedText } from "./cli-path";
import { hostOf, partText } from "./local-node";
import { NodesPane } from "./nodes-settings";
import { PLAIN_HTTP_WARNING, probeMessage } from "./profile-setup";
import { Row, Segmented } from "./settings-parts";
import styles from "./settings-dialog.module.css";
import { NotificationPrefsPanel, NotificationRules } from "./notification-settings";
import { RcSettingsPanel } from "./rc-drive";
import { PrivacySettings } from "./privacy-settings";
import { RoutingPane } from "./routing-settings";
import { RuntimesPane } from "./runtimes-settings";
import { TelegramOwner } from "./telegram-owner";
import { UpdateSettings } from "./update-settings";
import { VoiceModels } from "./speech-models";
import { VoiceDefaults } from "./voice";

/** Bots, Nodes, Runtimes and Routing keep their last data from when Settings opens: one first looked at offline has it too, with its age. */
function KeepData({ profile }: { profile: ProfileView }) {
  const { connected } = useNodes(profile, true);
  useBots(profile.id, true);
  useRuntimes(profile.id, connected);
  return null;
}

const isProfileSection = (s: SettingsSection) => PROFILE_SECTIONS.some(([id]) => id === s);

type Form = { name: string; url: string; listen: string; apiKey: string };
const formOf = (p: ProfileView): Form => ({
  name: p.name,
  url: p.server.mode === "remote" ? p.server.url : "",
  listen: p.server.mode === "local" ? p.server.listen : "",
  apiKey: "",
});

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return u;
  }
};
/** `cli`: no `axe` in a terminal yet, with the way to install it. */
type Note = { text: string; error: boolean; cli?: true } | null;

export function SettingsDialog({
  open,
  onOpenChange,
  state,
  updates = null,
  target,
  onSectionChange,
  onHeld,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  state: ProfilesState;
  updates?: UpdateState | null;
  /** The section asked for: a new object moves an open dialog there, its unsaved edits kept. */
  target?: { section?: SettingsSection; /** The page of Bots, Nodes, Runtimes or Routing. */ page?: SettingsPage["page"] };
  /** The section shown changed (Shell remembers it for the next open). */
  onSectionChange?: (section: SettingsSection) => void;
  /** Whether closing would lose unsaved edits or interrupt a write (`settings.close` over remote control). */
  onHeld?: (held: boolean, login: boolean) => void;
}) {
  // Mounted afresh on every open (app.tsx keys it), on the active profile.
  const api = useAxe();
  const links = useLinkDispatch();
  const conn = useConnection();
  const [pid, setPid] = useState<string | null>(state.activation.activeId);
  const [section, setSection] = useState<SettingsSection>(target?.section ?? "connection");
  const [asked, setAsked] = useState(target);
  /** Where to go: what was asked for, or a page another one here leads to. */
  const [at, setAt] = useState(target);
  /** A page is opened once: not again on the way back to its pane, nor on another profile. */
  const [usedPage, setUsedPage] = useState<typeof target>(undefined);
  /** A runtime's login is open, or a Telegram token is typed. */
  const [login, setLogin] = useState(false);
  const goTo = (next: typeof target) => {
    setAt(next);
    if (next?.section) setSection(next.section);
  };
  if (target !== asked) {
    setAsked(target);
    goTo(target);
  }
  useEffect(() => {
    if (open) onSectionChange?.(section);
  }, [open, section, onSectionChange]);
  const p = state.profiles.find((x) => x.id === pid) ?? state.profiles.find((x) => x.id === state.activation.activeId) ?? state.profiles[0];
  const [form, setForm] = useState<Form | null>(() => (p ? formOf(p) : null));
  const [formFor, setFormFor] = useState<string | undefined>(p?.id);
  const [busy, setBusy] = useState(false);
  const [cliBusy, setCliBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const toast = useToast();
  /** The profile to delete, fixed when asked (the sheet moves on before the prompt fades). */
  const [confirmDelete, setConfirmDelete] = useState<{ id: string; name: string; active: boolean; node?: { name: string; server: string } } | null>(null);
  /** Its node goes from the server with it. */
  const [removeNode, setRemoveNode] = useState(false);
  /** Unsaved profile edits and a pick or close: what to do once discarded. */
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  if (!p) return null;
  // The inspected profile went away (deleted elsewhere) or none was pinned:
  // pin the one shown and start over on it.
  const f = formFor === p.id && form ? form : formOf(p);
  if (formFor !== p.id || pid !== p.id) {
    setPid(p.id);
    setFormFor(p.id);
    setForm(f);
    if (formFor !== p.id) {
      setNote(null);
    }
  }

  const a = state.activation;
  const isActive = p.id === a.activeId;
  const reached = isActive && conn.status === "connected";
  const set = (patch: Partial<Form>) => setForm({ ...f, ...patch });
  const patch: ProfilePatch = {};
  if (f.name.trim() && f.name.trim() !== p.name) patch.name = f.name.trim();
  if (p.server.mode === "remote" && f.url.trim() !== p.server.url) patch.url = f.url.trim();
  if (p.server.mode === "local" && f.listen.trim() !== p.server.listen) patch.listen = f.listen.trim();
  if (f.apiKey) patch.apiKey = f.apiKey;
  const dirty = Object.keys(patch).length > 0;
  const reconnects = isActive && !!(patch.url || patch.apiKey || patch.listen);
  // Main sends a stored key only to its own server: a new one needs its key.
  const newServer = p.server.mode === "remote" && patch.url !== undefined && originOf(patch.url) !== originOf(p.server.url);
  const needsKey = newServer && p.server.hasKey && !f.apiKey;
  const enrolled = p.node.enrollment;
  const working = busy || cliBusy;

  const reset = (next: ProfileView | undefined) => {
    setForm(next ? formOf(next) : null);
    setFormFor(next?.id);
    setNote(null);
  };
  const guard = (then: () => void) => (dirty ? setDiscard(() => then) : then());
  const pick = (id: string) => {
    // A write in flight belongs to the profile shown: pick after it settles.
    if (id === p.id || working) return;
    guard(() => {
      setPid(id);
      reset(state.profiles.find((x) => x.id === id));
    });
  };
  const close = (o: boolean) => {
    if (o) onOpenChange(true);
    else guard(() => onOpenChange(false));
  };

  const write = async (fn: () => Promise<string>) => {
    setBusy(true);
    setNote(null);
    try {
      setNote({ text: await fn(), error: false });
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), error: true });
    } finally {
      setBusy(false);
    }
  };
  const clearKey = () => setForm((x) => x && { ...x, apiKey: "" });
  const save = () =>
    write(async () => {
      await unwrap(api.updateProfile(p.id, patch));
      clearKey();
      return reconnects ? "Saved. Reconnecting…" : "Saved";
    });
  const test = async () => {
    setBusy(true);
    setNote(null);
    try {
      const url = p.server.mode === "remote" && f.url.trim() !== p.server.url ? f.url.trim() : undefined;
      // The result is a toast: the card keeps no text of it.
      const r = await unwrap(api.testConnection({ profileId: p.id, url, apiKey: f.apiKey || undefined }));
      if (r.status === "connected") toast.success(probeMessage(r), r.missing.length > 0 ? `Not on this server: ${r.missing.join(", ")}` : undefined);
      else toast.error(probeMessage(r));
    } catch (e) {
      toast.error("The connection test failed", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const status = isActive ? partText(a.server, "server") : "Idle: nothing runs for an inactive profile";
  const profileView = isProfileSection(section);

  const connection = (
    <>
      <Panel aria-label="Profile">
        <PanelHead label="Profile" />
        <Row label="Profile name">
          <Input data-command="connection.edit" className={styles.input} value={f.name} onChange={(e) => set({ name: e.target.value })} aria-label="Profile name" />
        </Row>
      </Panel>
      <Panel aria-label="Server">
        <PanelHead label="Server" meta={p.server.mode === "local" ? "Local (this Mac)" : "Remote"} />
        {p.server.mode === "local" ? (
          <>
            <Row label="Directory" wide>
              <code className={styles.path}>{p.server.dir}</code>
              <Button data-command="app.leave" variant="ghost" onClick={() => void api.revealDir(p.id, "server")}>
                Reveal
              </Button>
            </Row>
            <Row label="Listen">
              <Input data-command="connection.edit" className={styles.input} value={f.listen} onChange={(e) => set({ listen: e.target.value })} aria-label="Listen address" spellCheck={false} />
            </Row>
          </>
        ) : (
          <>
            <Row label="Server URL" hint={plainHttpRisk(f.url) ? PLAIN_HTTP_WARNING : undefined}>
              <Input data-command="connection.edit" className={styles.input} type="url" value={f.url} onChange={(e) => set({ url: e.target.value })} aria-label="Server URL" spellCheck={false} />
            </Row>
            <Row label="API Key" hint={newServer && !f.apiKey ? "A new server needs its own API key" : keyStoreText(state.keyStore)}>
              <Input data-command="connection.edit"
                type="password"
                className={`${styles.input} ${styles.key}`}
                value={f.apiKey}
                onChange={(e) => set({ apiKey: e.target.value })}
                placeholder={p.server.hasKey ? "A key is stored; type a new one to replace it" : "No key stored"}
                aria-label="API Key"
                autoComplete="off"
                spellCheck={false}
                disabled={state.keyStore === "unavailable"}
              />
            </Row>
            <Row label="Connection">
              <Button data-command="connection.edit" data-control="settings-test-connection" onClick={() => void test()} disabled={working}>
                Test Connection
              </Button>
            </Row>
          </>
        )}
        <Row label="Status">
          <span className={styles.status} data-state={isActive ? a.server : "idle"}>
            {status}
          </span>
        </Row>
      </Panel>
      {isActive && <TelegramOwner profile={p.id} />}
      <Panel aria-label="Danger zone">
        <PanelHead label="Danger zone" />
        <Row label="Delete this profile" hint="Forgets its keys; its folders on this Mac stay.">
          <Button data-command="profile.switch"
            variant="secondary"
            className={styles.dangerAction}
            onClick={() =>
              setConfirmDelete({ id: p.id, name: p.name, active: isActive, node: enrolled ? { name: enrolled.name, server: enrolled.server } : undefined })
            }
          >
            Delete Profile…
          </Button>
        </Row>
      </Panel>
    </>
  );

  const activeProfile = state.profiles.find((x) => x.id === state.activation.activeId);
  const icons = state.edge ? { light: edgeLight, dark: edgeDark } : { light: axeLight, dark: axeDark };
  const general = (
    <Panel aria-label="Appearance">
      <PanelHead label="Appearance" />
      <Row label="Theme">
        <Segmented<Theme> data-command="settings.theme"
          name="Theme"
          value={state.app.theme}
          options={[
            ["system", "System"],
            ["dark", "Dark"],
            ["light", "Light"],
          ]}
          onChange={(theme) => void api.setAppSettings({ theme })}
        />
      </Row>
      {isMacPlatform() && (
        <Row label="App icon" hint="In the Dock while the app runs. Auto follows macOS.">
          <Segmented<AppIcon> data-command="settings.appIcon"
            name="App icon"
            value={state.app.appIcon}
            options={[
              ["light", "Light", <img key="light" className={styles.iconPreview} src={icons.light} alt="" />],
              ["dark", "Dark", <img key="dark" className={styles.iconPreview} src={icons.dark} alt="" />],
              [
                "auto",
                "Auto",
                <span key="auto" className={styles.iconPair}>
                  <img className={styles.iconPreview} src={icons.dark} alt="" />
                  <img className={styles.iconPreview} src={icons.light} alt="" />
                </span>,
              ],
            ]}
            onChange={(appIcon) => void api.setAppSettings({ appIcon })}
          />
        </Row>
      )}
      <Row label="Open web links in" hint="Links to the connected server stay in Axe.">
        <Segmented data-command="settings.webLinks"
          name="Open web links in"
          value={state.app.webLinks}
          options={[["axe", "Axe"], ["browser", "Default browser"]]}
          onChange={(webLinks) => void api.setAppSettings({ webLinks })}
        />
      </Row>
      {activeProfile && (
        <Row label="Companion side" hint={`Where the companion docks (⌘B), for ${activeProfile.name}`}>
          <Segmented<CompanionSide> data-command="chat.side"
            name="Companion side"
            value={activeProfile.client.companionSide ?? "right"}
            options={[
              ["left", "Left"],
              ["right", "Right"],
            ]}
            onChange={(companionSide) => void api.updateProfile(activeProfile.id, { companionSide })}
          />
        </Row>
      )}
    </Panel>
  );

  const portal = (
    <Button data-command="portal.open"
      variant="ghost"
      onClick={() => {
        if (links) {
          close(false);
          void links.openControlPlane();
        } else {
          void api.openPortal();
        }
      }}
      disabled={!isActive}
    >
      Open Portal ↗
    </Button>
  );

  const idle = !isActive && (
    <div className={styles.idle} role="note">
      <span>Idle · nothing runs for this profile until it is active.</span>
      <Button data-command="profile.switch" data-control="settings-switch-profile" variant="ghost" onClick={() => void api.switchProfile(p.id)} disabled={working}>
        Switch to this profile
      </Button>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={close} frame busy={working} title="Settings" className={styles.sheet}>
      {isActive && <KeepData key={p.id} profile={p} />}
      {onHeld && <Held held={dirty || working || login} login={login} onHeld={onHeld} />}
      <div className={styles.layout} data-testid="settings">
        <nav className={styles.rail} aria-label="Settings sections">
          <h2 className={styles.title}>Settings</h2>
          <div className={styles.group}>
            <div className={styles.groupHead}>
              <span>Profile</span>
              <span className={styles.groupHint}>Per server</span>
            </div>
            <div className={styles.profileCard} data-testid="settings-profile">
              {state.profiles.length > 1 ? (
                <Select data-command="profile.switch" ariaLabel="Profile" value={p.id} options={state.profiles.map((x) => ({ value: x.id, label: x.name }))} onChange={pick} className={styles.profileSelect} />
              ) : (
                <span className={styles.profileName}>{p.name}</span>
              )}
              <span className={styles.profileMeta}>
                <span className={styles.dot} data-active={reached || undefined} aria-hidden="true" />
                {p.server.mode === "local" ? "Local" : "Remote"} · {!isActive ? "Idle" : reached ? "Active" : conn.status === "connecting" ? "Connecting" : "Offline"}
              </span>
            </div>
            {PROFILE_SECTIONS.map(([id, label]) => (
              <RailItem data-command="settings.open" key={id} label={label} current={section === id} onClick={() => setSection(id)} />
            ))}
          </div>
          <div className={styles.group}>
            <div className={styles.groupHead}>
              <span>Axe</span>
              <span className={styles.groupHint}>This Mac</span>
            </div>
            {APP_SECTIONS.map(([id, label]) => (
              <RailItem data-command="settings.open" key={id} label={label} current={section === id} onClick={() => setSection(id)} />
            ))}
          </div>
        </nav>
        {section === "runtimes" ? (
          <RuntimesPane key={p.id} profile={p.id} active={isActive} idle={idle} target={at === usedPage ? undefined : (at as { page?: RuntimesPage })} onShown={setUsedPage} onLogin={setLogin} />
        ) : section === "routing" ? (
          <RoutingPane key={p.id} profile={p.id} active={isActive} idle={idle} target={at === usedPage ? undefined : (at as { page?: RoutingPage })} onShown={setUsedPage} onOpen={goTo} />
        ) : section === "nodes" ? (
          <NodesPane key={p.id} profile={p} state={state} active={isActive} idle={idle} target={at === usedPage ? undefined : (at as { page?: NodesPage })} onShown={setUsedPage} onLogin={setLogin} onOpen={goTo} />
        ) : section === "bots" ? (
          <BotsPane key={p.id} profile={p.id} active={isActive} idle={idle} target={at === usedPage ? undefined : (at as { page?: BotsPage })} onShown={setUsedPage} onLogin={setLogin} onClose={() => close(false)} />
        ) : (
        <div className={styles.pane}>
          <header className={styles.paneHead}>
            <div className={styles.paneTitle}>
              <h2>{SECTION_TITLES[section]}</h2>
              <span className={styles.scope} data-testid="settings-scope">
                {profileView ? `Profile · ${p.name}${isActive ? "" : " (idle)"}` : "Axe · This Mac"}
              </span>
            </div>
            <div className={styles.paneActions}>
              {profileView && (
                <>
                  <Button data-command="clipboard.copy"
                    variant="ghost"
                    onClick={() =>
                      void write(async () => copiedText((await unwrap(api.copyShellEnv(p.id))).text)).then(async () => {
                        const cli = await api.getCli();
                        if (cli.ok && cli.value.bundled && !cli.value.active) setNote((n) => (n && !n.error ? { ...n, cli: true } : n));
                      })
                    }
                    disabled={working}
                  >
                    Copy Shell Env
                  </Button>
                  {isActive ? (
                    portal
                  ) : (
                    <Tooltip content="Active profile only">
                      <span className={styles.tipWrap}>{portal}</span>
                    </Tooltip>
                  )}
                </>
              )}
              <DialogClose />
            </div>
          </header>
          <div className={styles.scroll} data-scope={profileView ? "profile" : "app"}>
            {profileView && idle}
            {section === "connection" && connection}
            {section === "rules" && <NotificationRules key={p.id} active={isActive} />}
            {section === "general" && general}
            {section === "remote" && <RcSettingsPanel rc={state.app.rc} />}
            {section === "voice" && (
              <>
                <VoiceModels />
                <VoiceDefaults />
              </>
            )}
            {section === "notifications" && <NotificationPrefsPanel prefs={state.app.notifications} />}
            {section === "cli" && (
              <Panel aria-label="axe command">
                <PanelHead label="axe command" />
                <CliSettings onBusy={setCliBusy} />
              </Panel>
            )}
            {section === "privacy" && <PrivacySettings />}
            {section === "updates" && (
              <Panel aria-label="Desktop updates">
                <PanelHead label="Desktop updates" />
                <UpdateSettings state={updates} />
              </Panel>
            )}
          </div>
          <footer className={styles.footer} data-dirty={(profileView && dirty) || undefined} data-quiet={section === "rules" || !profileView || (!dirty && !note) || undefined}>
            {section === "rules" ? (
              <span className={styles.hint}>Rules apply immediately, on every Mac and the CLI</span>
            ) : profileView ? (
              <>
                <div className={styles.footerNote}>
                  {note ? (
                    note.error ? (
                      <Alert>{note.text}</Alert>
                    ) : (
                      <span className={styles.saved} role="status">
                        {note.text}
                        {note.cli && (
                          <>
                            {". No axe in your terminal yet: "}
                            <Button data-command="settings.open" data-control="settings-install-cli" variant="link" onClick={() => setSection("cli")}>
                              Install it…
                            </Button>
                          </>
                        )}
                      </span>
                    )
                  ) : (
                    <span className={styles.hint}>{dirty ? (needsKey ? "A new server needs its own API key" : "Unsaved changes to this profile") : "Profile changes save together"}</span>
                  )}
                </div>
                {dirty && (
                  <>
                    <Button data-command="connection.edit" variant="ghost" onClick={() => reset(p)} disabled={working}>
                      Discard
                    </Button>
                    <Button data-command="connection.edit"
                      data-control="settings-save"
                      variant="primary"
                      onClick={() => void save()}
                      disabled={needsKey || cliBusy}
                      busy={busy}
                    >
                      {reconnects ? "Save & Reconnect" : "Save"}
                    </Button>
                  </>
                )}
              </>
            ) : (
              <span className={styles.hint}>App settings apply immediately</span>
            )}
          </footer>
        </div>
        )}
      </div>
      <AlertDialog data-command="connection.edit"
        open={discard !== null}
        onOpenChange={(o) => !o && setDiscard(null)}
        title="Discard unsaved changes?"
        description={`Your edits to ${p.name} are not saved.`}
        confirmLabel="Discard"
        onConfirm={() => {
          const then = discard;
          setDiscard(null);
          reset(p);
          then?.();
        }}
      />
      <AlertDialog data-command="profile.switch"
        open={confirmDelete !== null}
        onOpenChange={(o) => {
          if (!o) {
            setConfirmDelete(null);
            setRemoveNode(false);
          }
        }}
        title={`Delete ${confirmDelete?.name ?? p.name}?`}
        description={
          (confirmDelete?.active
            ? "This disconnects from its server and forgets its keys. Its folders on this Mac stay."
            : "This forgets the profile and its keys. Its folders on this Mac stay.") +
          (confirmDelete?.node
            ? ` Its local node ${confirmDelete.node.name} is drained and stays on ${hostOf(confirmDelete.node.server)} (its bots wait for it) unless you remove it.`
            : "")
        }
        confirmLabel="Delete Profile"
        onConfirm={async () => {
          const d = confirmDelete!;
          await unwrap(api.deleteProfile(d.id, d.node && removeNode ? { removeNode: true } : undefined));
          const rest = state.profiles.filter((x) => x.id !== d.id);
          if (!rest.length) return onOpenChange(false);
          const next = rest.find((x) => x.id === a.activeId) ?? rest[0];
          setPid(next!.id);
          reset(next);
        }}
      >
        {confirmDelete?.node ? (
          <label className={styles.toggle}>
            <input data-command="profile.switch" type="checkbox" checked={removeNode} onChange={(e) => setRemoveNode(e.target.checked)} />
            <span>
              Also remove <code>{confirmDelete.node.name}</code> from the server and revoke its key
            </span>
          </label>
        ) : undefined}
      </AlertDialog>
    </Dialog>
  );
}

/** Tells the shell while the open dialog has something to lose. */
function Held({ held, login, onHeld }: { held: boolean; login: boolean; onHeld: (held: boolean, login: boolean) => void }) {
  useEffect(() => {
    onHeld(held, login);
    return () => onHeld(false, false);
  }, [held, login, onHeld]);
  return null;
}

function RailItem({ label, current, onClick }: { label: string; current: boolean; onClick: () => void }) {
  const at = useRef<HTMLButtonElement>(null);
  // In a small window the sections are one line that scrolls.
  useEffect(() => {
    if (current) at.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [current]);
  return (
    <button ref={at} data-command="settings.open" data-control="settings-section" type="button" className={styles.item} aria-current={current ? "page" : undefined} onClick={onClick}>
      <span className={styles.itemLabel}>{label}</span>
    </button>
  );
}
