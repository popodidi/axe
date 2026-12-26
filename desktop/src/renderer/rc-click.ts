/**
 * `ui.controls` and `ui.click`: the small buttons that need no entry of their
 * own (a section of a pane, Retry, Show more). Only a command that lists
 * `ui.click` (shared/commands.ts) can be clicked; the controls of every other
 * one are neither listed nor touched, whatever their label.
 */
import { CLICK, commandOf } from "../shared/commands";
import { rcError, type RcUiReply } from "../shared/rc";
import { MODAL_GUARD_SELECTOR } from "./canvas/close-active-pane";
import { onScreen } from "./rc-targets";

const PRESSABLE = 'button, a[href], summary, [role="button"], [role="tab"], [role="menuitem"], input[type="checkbox"], input[type="radio"]';
export type Control = { command: string; label: string; pane?: string; disabled?: true; pressed?: boolean };

const labelOf = (el: Element) =>
  (el.getAttribute("aria-label") ?? (el instanceof HTMLInputElement ? el.closest("label")?.textContent : el.textContent) ?? el.getAttribute("title") ?? "").replace(/\s+/g, " ").trim().slice(0, 200);

const off = (el: Element) => (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";

function find(): { el: HTMLElement; is: Control }[] {
  // What a dialog lies over is out of the owner's reach, so out of a bot's too.
  const top = [...document.querySelectorAll(MODAL_GUARD_SELECTOR)].at(-1);
  return [...document.querySelectorAll<HTMLElement>("[data-command]")]
    .filter((el) => commandOf(el.dataset.command ?? "")?.rc?.includes(CLICK) && (!top || top.contains(el)))
    .flatMap((host) => (host.matches(PRESSABLE) ? [host] : [...host.querySelectorAll<HTMLElement>(PRESSABLE)].filter((el) => el.closest("[data-command]") === host)).map((el) => ({ el, host })))
    .filter(({ el }) => onScreen(el))
    .map(({ el, host }) => {
      const pane = el.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
      const state = el.getAttribute("aria-pressed") ?? el.getAttribute("aria-selected") ?? el.getAttribute("aria-expanded") ?? (el instanceof HTMLInputElement ? String(el.checked) : null);
      return { el, is: { command: host.dataset.command!, label: labelOf(el), ...(pane ? { pane } : {}), ...(off(el) ? { disabled: true as const } : {}), ...(state === null ? {} : { pressed: state === "true" }) } };
    });
}

export const controls = (): Control[] => find().map((c) => c.is);

const no = (status: number, code: string, message: string, hint?: string): RcUiReply => ({ ok: false, error: rcError(status, code, message, hint) });

export function clickControl(args: { command: string; pane?: string; label?: string }): RcUiReply {
  const command = commandOf(args.command);
  if (!command) return no(400, "rc_invalid", `no command ${args.command}`, "axe rc do ui.controls lists the ones on screen");
  if (command.owner) return no(403, "rc_denied", `${command.title}: ${command.owner} is always the owner's`, "ask the owner to do it in the window");
  if (!command.rc?.includes(CLICK)) return no(400, "rc_invalid", `${args.command} is not clicked`, `use ${command.rc?.join(" or ")}`);
  const all = find().filter((c) => c.is.command === args.command && (args.pane === undefined || c.is.pane === args.pane));
  const named = args.label === undefined ? all : all.filter((c) => c.is.label.toLowerCase() === args.label!.trim().toLowerCase());
  const said = [...new Set(all.map((c) => `"${c.is.label}"`))].slice(0, 12).join(", ");
  if (!named.length) return no(409, "rc_occluded", `no ${args.label === undefined ? args.command : `"${args.label}"`} is on screen`, all.length ? `there are: ${said}` : "show it first; ui.controls lists what is on screen");
  if (named.length > 1) return no(400, "rc_invalid", `${named.length} controls match`, args.label === undefined ? `add label: ${said}` : "add pane=<paneId>");
  const { el, is } = named[0];
  if (is.disabled) return no(409, "rc_unavailable", `"${is.label}" is off right now`);
  el.scrollIntoView?.({ block: "nearest" });
  el.click();
  return { ok: true, value: { clicked: is.label, ...(is.pane ? { pane: is.pane } : {}) } };
}
