/**
 * Everything the owner can do in the window, once: the one list that the
 * buttons, ⌘K, the shortcuts, the app menu and remote control share.
 *
 * A control in the renderer names its command with `data-command="<id>"`;
 * `rc` says how `axe rc` does the same, `owner` why it never may. A command
 * has one of the two. `src/test/commands.test.ts` reads every component
 * and fails for a control without a command, a command without an entry or a
 * reason, and an entry that does not exist: so what a click can do, a bot can
 * do, or this file says why not.
 */
import type { ShortcutId } from "./shortcuts";

export type CommandArea = "Window" | "Chat" | "Canvas" | "Panes" | "Search and previews" | "Settings" | "You only";

type Common = {
  area: CommandArea;
  /** What it does, as ⌘K and the docs say it. */
  title: string;
  /** Its keys (shared/shortcuts.ts). */
  keys?: ShortcutId;
  /** Its item in the app menu (main/app-menu.ts). */
  menu?: string;
  /** Words that find it in ⌘K; without them ⌘K does not list it. */
  words?: string;
};
export type Command = Common & ({ rc: readonly string[]; owner?: undefined } | { owner: string; rc?: undefined });

/** The entry for the small buttons that need none of their own. */
export const CLICK = "ui.click";

const WRITES_AS_YOU = "sending a message as the owner";
const SERVER = "it changes the server's data, which a bot does as itself with its own axe commands";
const OTHER_APP = "it leaves Axe for another app on this Mac";
const CONNECTION = "how this Mac connects (addresses, keys, the local node)";
const DELETING = "deleting";

export const COMMANDS = {
  // The window
  "window.fullScreen": { area: "Window", title: "Enter or leave full screen", rc: ["window.fullScreen"] },
  "window.size": { area: "Window", title: "Resize the window", rc: ["window.size"] },
  "window.close": { area: "You only", title: "Close the window", menu: "close-window", owner: "closing the window, which is where a bot's changes show" },
  "theme.toggle": { area: "Window", title: "Switch between light and dark", rc: ["settings.theme"], words: "theme dark light appearance mode" },
  "ui.back": { area: "Window", title: "Close what is on top", rc: ["ui.back"] },

  // The chat
  "chat.visibility": { area: "Chat", title: "Show or hide the chat", keys: "toggleChatVisibility", rc: ["companion.form"], words: "show hide chat" },
  "chat.layout": { area: "Chat", title: "Switch between side and full chat", keys: "toggleChatLayout", rc: ["companion.form"], words: "side full chat" },
  "chat.side": { area: "Chat", title: "Dock the chat left or right", rc: ["companion.side"] },
  "chat.width": { area: "Chat", title: "Resize the chat", rc: ["companion.width"] },
  "chat.open": { area: "Chat", title: "Open a chat or a thread", rc: ["chat.open"] },
  "chat.jump": { area: "Chat", title: "Go to a message", rc: ["chat.open"] },
  "chat.write": { area: "Chat", title: "Write in the message box", rc: ["chat.draft"] },
  "chat.expand": { area: "Chat", title: "Show more or less of a message or a list", rc: [CLICK] },
  "chat.switcher": { area: "Chat", title: "Open the chat's title menu", rc: ["chat.open", CLICK] },
  "sidebar.toggle": { area: "Chat", title: "Show or hide the chat list", rc: ["sidebar.open"], words: "show hide chat list sidebar" },
  "inbox.open": { area: "Chat", title: "Inbox", rc: ["inbox.open", "inbox.close"], words: "inbox notifications news unread" },
  "sidebar.width": { area: "Chat", title: "Resize the chat list", rc: ["sidebar.width"] },
  "sidebar.threads": { area: "Chat", title: "List, filter and page a chat's threads", rc: [CLICK, "search.open"] },
  "thread.close": { area: "Chat", title: "Close the thread", rc: ["ui.back", CLICK] },
  "thread.focus": { area: "Chat", title: "Give the thread the whole chat", rc: ["chat.threadFocus"] },
  "thread.width": { area: "Chat", title: "Resize the thread", rc: ["chat.threadWidth"] },

  // The canvas
  "tab.new": { area: "Canvas", title: "New canvas tab", menu: "new-tab", rc: ["workspace.tab.create", "workspace.pane.open"], words: "new canvas tab" },
  "tab.select": { area: "Canvas", title: "Switch the canvas tab", rc: ["workspace.tab.select"] },
  "tab.rename": { area: "Canvas", title: "Rename a canvas tab", rc: ["workspace.tab.rename"] },
  "tab.move": { area: "Canvas", title: "Reorder the canvas tabs", rc: ["workspace.tab.move"] },
  "tab.close": { area: "Canvas", title: "Close a canvas tab", rc: ["workspace.tab.close"] },
  "tabs.place": { area: "Canvas", title: "Move the canvas tabs to another edge", rc: ["workspace.tabRail.placement"] },
  "tabs.collapse": { area: "Canvas", title: "Collapse the canvas tabs", rc: ["workspace.tabRail.collapsed"] },
  "canvas.undo": { area: "Canvas", title: "Undo canvas change", rc: ["workspace.undo"], words: "undo canvas change" },
  "canvas.redo": { area: "Canvas", title: "Redo canvas change", rc: ["workspace.redo"], words: "redo canvas change" },
  "layouts.show": { area: "Canvas", title: "Canvas layouts…", rc: ["workspace.layouts"], words: "canvas layouts save layout open saved" },
  "layouts.open": { area: "Canvas", title: "Open a saved layout", rc: ["workspace.layouts.open"] },
  "layouts.save": { area: "Canvas", title: "Save the canvas as a layout", rc: ["workspace.layouts.save"] },
  "layouts.delete": { area: "You only", title: "Delete or replace a saved layout", owner: DELETING },

  // Panes
  "pane.open": { area: "Panes", title: "Open something in a pane", rc: ["workspace.pane.open"] },
  "pane.split": { area: "Panes", title: "Split a pane", rc: ["workspace.pane.split"] },
  "pane.close": { area: "Panes", title: "Close a pane", menu: "close-active-pane", rc: ["workspace.pane.close"] },
  "pane.focus": { area: "Panes", title: "Select a pane", rc: ["workspace.focus"] },
  "pane.zoom": { area: "Panes", title: "Zoom into a pane", rc: ["workspace.zoom"] },
  "pane.resize": { area: "Panes", title: "Resize panes", rc: ["workspace.pane.resize"] },
  "pane.move": { area: "Panes", title: "Move a pane", rc: ["workspace.pane.move"] },
  "pane.window": { area: "Panes", title: "Open a pane in its own window", rc: ["workspace.pane.window"] },
  "pane.settings": { area: "Panes", title: "Change what a pane shows (filters, range, sorting)", rc: ["workspace.pane.configure"] },
  "pane.navigate": { area: "Panes", title: "Go to a page, back, forward, reload", rc: ["workspace.pane.navigate"] },
  "pane.press": { area: "Panes", title: "Use a pane's own buttons (sections, details, Retry)", rc: [CLICK] },
  "pane.signIn": { area: "You only", title: "Sign in to a web page", owner: "passwords and sealed forms" },

  "find.query": { area: "Panes", title: "Find in a chat, a pane or a preview", keys: "find", rc: [CLICK] },
  "find.step": { area: "Panes", title: "Go to the next or the previous match", rc: [CLICK] },
  "find.close": { area: "Panes", title: "Close find", rc: [CLICK] },

  // Search, previews and links
  "search.toggle": { area: "Search and previews", title: "Search", keys: "search", rc: ["search.open", "ui.back"] },
  "search.query": { area: "Search and previews", title: "Type and filter in search", rc: ["search.open"] },
  "search.pick": { area: "Search and previews", title: "Open a search result", rc: ["chat.open", "ui.preview", "workspace.pane.open", "settings.open"] },
  "link.open": { area: "Search and previews", title: "Open a link", rc: ["ui.preview", "workspace.pane.open", "chat.open"] },
  "preview.close": { area: "Search and previews", title: "Close the preview", rc: ["ui.back"] },
  "preview.pane": { area: "Search and previews", title: "Open the preview in a pane or a tab", rc: ["workspace.pane.open", CLICK] },
  "preview.fit": { area: "Search and previews", title: "Fit a picture or show its real size", rc: [CLICK] },

  // Settings
  "settings.open": { area: "Settings", title: "Settings", keys: "settings", menu: "settings", rc: ["settings.open"] },
  "bot.view": { area: "Settings", title: "Show a bot, its pages, and the page that makes one", rc: [CLICK] },
  "node.view": { area: "Settings", title: "Show a node, its pages, what runs on it, and the page that adds one", rc: [CLICK] },
  "routing.view": { area: "Settings", title: "Show which runtime does which work and why, and the page that adds a rule", rc: [CLICK] },
  "runtime.view": { area: "Settings", title: "Show a runtime, and the page that adds one", rc: [CLICK] },
  "settings.close": { area: "Settings", title: "Close Settings", rc: ["settings.close", "ui.back"] },
  "settings.webLinks": { area: "You only", title: "Choose where web links open", owner: "opening links outside Axe" },
  "settings.theme": { area: "Settings", title: "Choose the theme", rc: ["settings.theme"] },
  "settings.appIcon": { area: "Settings", title: "Choose the app icon", rc: ["settings.appIcon"] },
  "settings.notifications": {
    area: "Settings",
    title: "Choose what notifies you",
    rc: ["settings.rules.chats", "settings.rules.bots", "settings.rules.axe", "settings.rules.telegram", "settings.notifications.sound", "settings.notifications.preview", "settings.notifications.badge", "settings.notifications.mute"],
  },
  "voice.model": { area: "Settings", title: "Choose the speech model", rc: ["settings.voice.model"] },
  "voice.download": { area: "Settings", title: "Download a speech model", rc: ["settings.voice.download"] },
  "voice.microphone": { area: "Settings", title: "Choose the microphone", rc: ["settings.voice.microphone"] },
  "voice.language": { area: "Settings", title: "Choose the spoken language", rc: ["settings.voice.language"] },
  "voice.remove": { area: "You only", title: "Remove a speech model", owner: DELETING },
  "updates.check": { area: "Settings", title: "Check for updates", menu: "check-for-updates", rc: ["settings.updates.check"], words: "check for updates version" },

  // Always the owner's
  "message.send": { area: "You only", title: "Send a message, attach a file, reply", owner: WRITES_AS_YOU },
  "message.press": { area: "You only", title: "Press a message's button, react, edit a message", owner: WRITES_AS_YOU },
  "message.delete": { area: "You only", title: "Delete a message", owner: DELETING },
  "thread.start": { area: "You only", title: "Start a thread", owner: WRITES_AS_YOU },
  "chat.rename": { area: "You only", title: "Rename or archive a chat, a thread or a bot", owner: `renaming in the window: ${SERVER}` },
  "bot.start": { area: "You only", title: "Start a chat with a bot", owner: SERVER },
  "bot.manage": {
    area: "You only",
    title: "Make, pause, resume, stop, reset, move, change, archive or bring back a bot, and connect its Telegram",
    owner: `changing a bot: ${SERVER}`,
  },
  "runtime.manage": {
    area: "You only",
    title: "Add, install, log in, check, retry, upgrade, rename or remove a runtime, and switch its bots",
    owner: `changing a runtime: ${SERVER}`,
  },
  "node.manage": {
    area: "You only",
    title: "Add, drain, undrain, label or remove a node, move its bots, change its key, fix its stuck runs, choose its speech model, and turn this Mac's on or off",
    owner: `changing a node: ${SERVER}`,
  },
  "routing.manage": { area: "You only", title: "Add, change or remove a rule for which runtime does which work", owner: `changing a rule: ${SERVER}` },
  "voice.record": { area: "You only", title: "Record with the microphone", owner: "recording with the microphone" },
  "clipboard.copy": { area: "You only", title: "Copy to the clipboard", owner: "the clipboard, which every app on this Mac shares" },
  "app.leave": { area: "You only", title: "Open or download in another app", owner: OTHER_APP },
  "portal.open": { area: "You only", title: "Open the Portal, signed in as you", owner: "a page signed in as the owner" },
  "form.sealed": { area: "You only", title: "Fill in a sealed form", owner: "passwords and sealed forms" },
  "rc.permissions": { area: "You only", title: "Allow, pause or stop a bot, and answer its questions", owner: "remote control's own permissions" },
  // Starting it lets a bot control the window, so no bot may press it.
  "tour.take": { area: "You only", title: "Take the tour (/onboard)", owner: "remote control's own permissions" },
  "terminal.start": { area: "You only", title: "Start a shell in a Terminal pane", owner: "starting a shell" },
  "terminal.owner": { area: "You only", title: "Let axe in a node's shell act as you", owner: "acting as the owner on a node" },
  // It puts the owner's next Enter on a start button.
  "terminal.source": { area: "You only", title: "Choose where a Terminal pane's shell runs", owner: "starting a shell" },
  "privacy.choose": { area: "You only", title: "Choose what Axe sends", owner: "privacy choices" },
  "report.problem": { area: "You only", title: "Report a problem", menu: "report-problem", owner: "privacy choices", words: "report a problem" },
  "updates.install": { area: "You only", title: "Download or install an update", owner: "installing updates" },
  "profile.switch": { area: "You only", title: "Switch, add or delete a profile", owner: "switching the profile" },
  "connection.edit": { area: "You only", title: "Change a connection, a key or the local node", owner: CONNECTION },
  "setup.finish": { area: "You only", title: "First run, sign-in and pairing", owner: CONNECTION },
  "cli.install": { area: "You only", title: "Install the axe command", owner: "installing software on this Mac" },
  "notifications.allow": { area: "You only", title: "Let macOS show Axe's notifications", owner: "a permission macOS asks the owner for" },
} as const satisfies Record<string, Command>;

export type CommandId = keyof typeof COMMANDS;

export const commandOf = (id: string): Command | null => (Object.hasOwn(COMMANDS, id) ? COMMANDS[id as CommandId] : null);
export const commandList = (): [CommandId, Command][] => Object.entries(COMMANDS) as [CommandId, Command][];

/**
 * Components whose every control is one command, by file under src/renderer:
 * their controls need no `data-command` of their own.
 */
export const FILE_COMMANDS: Readonly<Record<string, CommandId>> = {
  "components/activation-banner.tsx": "connection.edit",
  "components/bot-picker.tsx": "bot.start",
  "components/cli-path.tsx": "cli.install",
  "components/conn-state.tsx": "connection.edit",
  "components/first-run.tsx": "setup.finish",
  "components/new-bot.tsx": "bot.manage",
  "components/notification-settings.tsx": "settings.notifications",
  "components/notify-offer.tsx": "notifications.allow",
  "components/pairing-dialog.tsx": "setup.finish",
  "components/privacy-notice.tsx": "privacy.choose",
  "components/privacy-settings.tsx": "privacy.choose",
  "components/profile-setup.tsx": "setup.finish",
  "components/profile-switcher.tsx": "profile.switch",
  "components/rc-drive.tsx": "rc.permissions",
  "components/rc-question.tsx": "rc.permissions",
  "components/rename-bot.tsx": "chat.rename",
  "components/report-card.tsx": "report.problem",
  "components/report-dialog.tsx": "report.problem",
  "components/runtime-login.tsx": "runtime.manage",
  "components/sealed-form-card.tsx": "form.sealed",
  "components/sealed-form-fields.tsx": "form.sealed",
  "components/update-banner.tsx": "updates.install",
};
