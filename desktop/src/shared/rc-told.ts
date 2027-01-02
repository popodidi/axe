/**
 * What a remote-control change did, in the words the owner reads in the window
 * ("cos moved the chat to the left"). The words are the app's own ("chat",
 * "canvas", a pane by what it shows), never a path or a widget id.
 */
import { BUNDLED_PRESETS } from "./canvas/presets";
import { targetText } from "./chat-rc";
import { commandOf } from "./commands";
import { settingsActionText, settingText } from "./settings-rc";
import { VOICE_LANGUAGES } from "./voice";

export type Told = { summary: string; target: "companion" | "window" };

/** The panes that show one thing; the others go by their title. */
const ONE: Record<string, string> = { "axe.doc": "a document", "axe.blob": "a file", "axe.task": "a task", "axe.service": "a service", "axe.routine": "a routine", "axe.run": "a run", "axe.chat": "a chat in the canvas", "axe.browser": "a web page" };

function widgetText(id: unknown): string {
  if (typeof id !== "string") return "a pane";
  return ONE[id] ?? BUNDLED_PRESETS.find((m) => m.id === id)?.title ?? "a widget";
}

function valueText(path: string, v: unknown): string {
  switch (path) {
    case "companion.form":
      return v === "hidden" ? "hid the chat" : v === "full" ? "opened the chat full size" : "opened the chat at the side";
    case "companion.side":
      return `moved the chat to the ${String(v)}`;
    case "companion.width":
      return `made the chat ${String(v)} px wide`;
    case "settings.theme":
      return v === "system" ? "set the theme to follow the system" : `switched to the ${String(v)} theme`;
    case "settings.appIcon":
      return v === "auto" ? "set the app icon to follow macOS" : `switched to the ${String(v)} app icon`;
    case "workspace.focus":
      return v === null ? "left the pane" : "selected a pane";
    case "workspace.zoom":
      return v === null ? "showed all panes" : "zoomed into a pane";
    case "workspace.tabRail.placement":
      return `moved the canvas tabs to the ${String(v)}`;
    case "workspace.tabRail.collapsed":
      return v ? "collapsed the canvas tabs" : "expanded the canvas tabs";
    case "window.fullScreen":
      return v ? "made the window full screen" : "left full screen";
    case "window.size": {
      const { width, height } = v as { width: number; height: number };
      return `made the window ${width} x ${height}`;
    }
    case "sidebar.open":
      return v ? "showed the chat list" : "hid the chat list";
    case "sidebar.width":
      return `made the chat list ${String(v)} px wide`;
    case "chat.threadFocus":
      return v ? "gave the thread the whole chat" : "put the thread beside the chat";
    case "chat.threadWidth":
      return `made the thread ${String(v)} px wide`;
    case "settings.voice.model":
      return v === "auto" ? "set the speech model to automatic" : `set the speech model to ${String(v)}`;
    case "settings.voice.language":
      return v === "auto" ? "set voice input to detect the language" : `set voice input to ${VOICE_LANGUAGES.find((l) => l.id === v)?.label ?? String(v)}`;
    case "settings.voice.microphone":
      return v === "default" ? "set voice input to the default microphone" : `set voice input to ${String(v)}`;
    default:
      return settingText(path, v) ?? "changed the window";
  }
}

/** A `set`: every change in it, each with its value. */
export function toldPatch(patch: Record<string, unknown>): Told {
  const keys = Object.keys(patch);
  return {
    summary: keys.map((k) => valueText(k, patch[k])).join("; "),
    target: keys.some((k) => k.startsWith("companion.")) && !keys.some((k) => settingText(k, patch[k])) ? "companion" : "window",
  };
}

const ACTIONS: Record<string, string> = {
  "search.open": "opened search",
  "inbox.open": "opened Inbox",
  "inbox.close": "closed Inbox",
  "ui.toast": "showed a message",
  "workspace.batch": "rearranged the canvas",
  "workspace.pane.split": "split a pane",
  "workspace.pane.close": "closed a pane",
  "workspace.pane.configure": "changed a pane",
  "workspace.pane.navigate": "went to another page in a pane",
  "workspace.pane.resize": "resized the panes",
  "workspace.pane.move": "moved a pane",
  "ui.back": "went back",
  "ui.preview": "opened a preview",
  "settings.updates.check": "checked for updates",
  "workspace.undo": "undid a canvas change",
  "workspace.redo": "redid a canvas change",
  "workspace.pane.window": "opened a pane in its own window",
  "workspace.tab.move": "moved a canvas tab",
  "workspace.tab.create": "opened a canvas tab",
  "workspace.tab.select": "switched the canvas tab",
  "workspace.tab.close": "closed a canvas tab",
  "workspace.tab.rename": "renamed a canvas tab",
};

/** A `do`. */
export function toldAction(name: string, args: Record<string, unknown> = {}): Told {
  if (name === "chat.open") return { summary: args.message ? "opened a message" : "opened a chat", target: "companion" };
  if (name === "chat.draft") return { summary: "put a draft in the message box", target: "companion" };
  const summary = () => {
    if (name === "search.open" && args.query) return `searched for "${String(args.query)}"`;
    if (name === "ui.click") return `clicked ${args.label ? `"${String(args.label)}"` : `"${commandOf(String(args.command))?.title ?? "a button"}"`}`;
    if (name === "workspace.layouts.save") return `saved the canvas as "${String(args.name)}"`;
    if (name === "workspace.layouts.open") return `opened the layout "${String(args.name)}"`;
    if (name === "settings.voice.download") return args.stop ? "stopped a speech model's download" : "started downloading a speech model";
    if (name === "ui.highlight") return `pointed at ${targetText(String(args.at ?? ""))}`;
    if (name === "workspace.pane.open") return `opened ${widgetText(args.widget)}`;
    if (name === "workspace.screenshot") {
      const at = String(args.target ?? "");
      return `took a picture of ${at === "canvas" ? "the canvas" : at === "companion" ? "the chat" : at.startsWith("pane:") ? "a pane" : "the window"}`;
    }
    return settingsActionText(name, args) ?? ACTIONS[name] ?? "changed the window";
  };
  return { summary: summary(), target: "window" };
}
