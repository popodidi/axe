/**
 * The first run's profile. With nothing saved, Main makes "This Mac" (a
 * local server and node, or the server that already runs here) and starts
 * it while the window opens, so the first screen only asks which AI account
 * to connect. The profile carries `setup` until its bot's chat opens
 * (`finish`): quitting midway resumes there, and a profile made any other
 * way never shows the first run. Going elsewhere instead (a remote server, a
 * pairing link) drops it with the switch; its folders stay, as when any
 * profile is deleted.
 *
 * Every new profile starts in full chat (`FRESH_UI_STATE`); an existing one
 * keeps what it had, and the defaults of one that saved nothing do not
 * change.
 */
import type { NewProfile } from "../../shared/profiles";
import { FRESH_UI_STATE } from "../../shared/fresh-ui-state";
import type { ProfileStateStore } from "../profile-state-store";
import type { ProfileActivator } from "./profile-activator";
import type { Profile, ProfileStore } from "./profile-store";

export type FirstRunDeps = {
  store: ProfileStore;
  activator: Pick<ProfileActivator, "switchTo">;
  uiStates?: Pick<ProfileStateStore, "get" | "set">;
  /** The profiles changed. */
  notify: () => void;
};

export class FirstRun {
  constructor(private readonly d: FirstRunDeps) {}

  /** Saves a new profile, in full chat unless its id already had a layout. */
  create(input: NewProfile, setup = false): Profile {
    const p = this.d.store.create(input, setup);
    if (this.d.uiStates && this.d.uiStates.get(p.id) === null) this.d.uiStates.set(p.id, FRESH_UI_STATE);
    return p;
  }

  /** Starts "This Mac": made now when nothing is saved, else the unfinished
   * one again. False when there is no first run to start. */
  start(): boolean {
    const all = this.d.store.list();
    const p = all.length ? all.find((x) => x.setup) : this.create({ server: { mode: "local" }, node: { enabled: true } }, true);
    if (!p) return false;
    this.d.notify();
    void this.d.activator.switchTo(p.id);
    return true;
  }

  /** Makes `created` the active profile; an unfinished first run goes once
   * its server and node have stopped. */
  async replaceWith(created: Profile): Promise<void> {
    const a = await this.d.activator.switchTo(created.id);
    const left = this.d.store.list().filter((p) => p.setup && p.id !== created.id && a.activeId !== p.id && a.target !== p.id);
    for (const p of left) this.d.store.remove(p.id);
    if (left.length) this.d.notify();
  }

  finish(id: string) {
    this.d.store.finishSetup(id);
    this.d.notify();
  }
}
