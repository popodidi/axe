/** Dictation in the message box, with a stand-in for the phone's recognizer: where the words go, how it ends, and why it may not start. */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react-native";
import { renderRouter } from "expo-router/testing-library";
import * as SecureStore from "expo-secure-store";
import Storage from "expo-sqlite/kv-store";
import { Alert, Linking, StyleSheet, TextInput, type AlertButton } from "react-native";
import * as Module from "../modules/dictation";
import { BROKE, downloading, Heard, matching, NO_ENGINE, notHere, REFUSED, SILENCE, STOPPED, TURNED_OFF } from "./dictation";
import { session } from "./session";
import { Server, NOW } from "./test/server";
import { findBox, getBox } from "./test/box";

const { saved } = Storage as unknown as { saved: Map<string, string> };
const { kept } = SecureStore as unknown as { kept: Map<string, string> };
type Known = Module.Languages;
const { mic } = Module as unknown as { mic: { known: Known; allowed: boolean; reason: boolean; calls: string[]; id: number; reset(): void; say(e: object): void } };

let server: Server;
let minute = 0;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW + 60_000 * minute++, advanceTimers: true });
  kept.clear();
  saved.clear();
  mic.reset();
  // The session, and what it knows of the phone, outlives a test.
  (session.dictation as unknown as { known: null }).known = null;
  server = new Server().install();
  kept.set("axe.server", JSON.stringify({ url: server.origin, key: server.key }));
});
afterEach(async () => {
  await act(() => session.disconnect());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function open(id = "chat-c1", there = "318 bookings") {
  await renderRouter("./src/app");
  await fireEvent.press(await screen.findByTestId("tab-bots", undefined, { timeout: 4000 }));
  await fireEvent.press(await screen.findByTestId(id, undefined, { timeout: 4000 }));
  await screen.findByText(there);
}
const box = () => getBox(/^Message ledger/);
const type = (text: string) => fireEvent.changeText(box(), text);
const cursor = (at: number) => fireEvent(box(), "selectionChange", { nativeEvent: { selection: { start: at, end: at } } });
const press = (name: string) => fireEvent.press(screen.getByRole("button", { name }));
const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
const hear = (text: string, final = false) => act(async () => mic.say({ type: "words", text, final }));
const end = (why = "done") => act(async () => mic.say({ type: "end", why }));
const draft = () => session.writing.draft(1);
const sent = () => server.requests.filter((r) => r.method === "POST" && /\/(messages|threads)$/.test(r.url));
const listening = () => screen.queryByTestId("voice-line") !== null;
const off = () => waitFor(() => expect(listening()).toBe(false));
async function listen() {
  await press("Start voice input");
  await waitFor(() => expect(mic.calls.at(-1)).toMatch(/^start /));
}

test("words go in at the cursor while they are spoken, and may change until they are final", async () => {
  await open();
  await type("Hello and bye");
  await cursor(5);
  await listen();
  expect(box().props.placeholder).toBe("Listening…");
  await hear("dear");
  expect(draft()).toBe("Hello dear and bye");
  await hear("dear all");
  expect(draft()).toBe("Hello dear all and bye");
  await hear("Dear all,", true);
  await hear("good");
  expect(draft()).toBe("Hello Dear all, good and bye");
  await press("Stop and edit");
  expect(mic.calls.at(-1)).toBe("stop");
  await hear("good morning", true);
  await end();
  await off();
  expect(box().props.value).toBe("Hello Dear all, good morning and bye");
  expect(sent()).toHaveLength(0);
  // The next words follow the last ones.
  await listen();
  await hear("to you");
  expect(draft()).toBe("Hello Dear all, good morning to you and bye");
});

test("the newest words are scrolled into sight", async () => {
  const { setSelection } = (TextInput as unknown as { prototype: { setSelection: jest.Mock } }).prototype;
  await open();
  await type("Hello and bye");
  await cursor(5);
  await listen();
  await hear("dear all");
  expect(setSelection).toHaveBeenLastCalledWith(14, 14);
  await hear("dear all of you", true);
  expect(setSelection).toHaveBeenLastCalledWith(21, 21);
  await end();
  await off();
  expect(setSelection).toHaveBeenLastCalledWith(21, 21);
});

test("without a cursor of the person's, words go after the text", async () => {
  await open();
  await type("Hello");
  await cursor(2);
  await act(async () => session.writing.setDraft(1, "Put back"));
  await listen();
  await hear("again");
  expect(draft()).toBe("Put back again");
});

test("the words are drawn apart until they are the person's text", async () => {
  await open();
  await type("Hello");
  await listen();
  await hear("dear all");
  expect(box().props.value).toBeUndefined();
  expect(box()).toHaveTextContent("Hello dear all");
  expect(StyleSheet.flatten(within(box()).getByText("dear all").props.style).fontStyle).toBe("italic");
  await end("interrupted");
  expect(box().props.value).toBe("Hello dear all");
});

test("Cancel drops the words and keeps what was typed", async () => {
  await open();
  await type("Hello");
  await listen();
  await hear("dear all");
  await press("Cancel voice input");
  expect(box().props.value).toBe("Hello");
  expect(mic.calls.at(-1)).toBe("abort");
  await hear("too late");
  expect(draft()).toBe("Hello");
});

test.each(["button", "keyboard"])("Send from the %s waits for the last words and sends one text message", async (from) => {
  await open();
  await type("Hello");
  await listen();
  await hear("dear");
  if (from === "keyboard") await fireEvent(box(), "sendCommand");
  else await press("Send");
  expect(sent()).toHaveLength(0);
  await hear("dear all", true);
  await end();
  await waitFor(() => expect(server.messages().at(-1)).toMatchObject({ chat_id: 1, text: "Hello dear all" }));
  expect(sent()).toHaveLength(1);
  expect(draft()).toBe("");
});

test("Send without a word sends nothing", async () => {
  await open();
  await type("Hello");
  await listen();
  await press("Send");
  await end();
  expect(await screen.findByText("No speech heard: nothing was added")).toBeTruthy();
  expect(sent()).toHaveLength(0);
  expect(draft()).toBe("Hello");
  await type("Hello you");
  expect(screen.queryByTestId("voice-note")).toBeNull();
});

test("last words that do not come are not waited for", async () => {
  await open();
  await listen();
  await hear("dear all");
  await press("Stop and edit");
  await pass(4100);
  await off();
  expect(box().props.value).toBe("dear all");
});

test("typing goes on beside the words; a change in the words themselves ends it", async () => {
  await open();
  await type("Hello");
  await listen();
  await hear("dear");
  await type("Hello dear and bye");
  await type("Oh Hello dear and bye");
  await hear("dear all");
  expect(draft()).toBe("Oh Hello dear all and bye");
  await type("Oh Hello deer all and bye");
  await off();
  expect(mic.calls.at(-1)).toBe("abort");
  expect(box().props.value).toBe("Oh Hello deer all and bye");
});

test("the app in the background, and a call, end it and keep the words", async () => {
  await open();
  await listen();
  await hear("dear all");
  await act(async () => session.onAppState("background"));
  expect(mic.calls.at(-1)).toBe("abort");
  expect(listening()).toBe(false);
  expect(draft()).toBe("dear all");
  expect(screen.getByText(STOPPED)).toBeTruthy();
  // On the phone itself, not only in memory.
  expect(saved.get("axe.drafts")).toContain("dear all");
  await act(async () => session.onAppState("active"));
  await listen();
  await hear("again");
  await press("Send");
  await end("interrupted");
  await off();
  expect(draft()).toBe("dear all again");
  expect(sent()).toHaveLength(0);
});

test("leaving the chat ends it, and the draft stays with that chat", async () => {
  await open();
  await listen();
  await hear("dear all");
  await press("Back");
  await screen.findByTestId("home");
  expect(mic.calls.at(-1)).toBe("abort");
  expect(session.dictation.getState().voice).toBeNull();
  expect(draft()).toBe("dear all");
});

test("a page over the chat ends it too", async () => {
  await open();
  await listen();
  await hear("dear all");
  await press("Search");
  await waitFor(() => expect(mic.calls.at(-1)).toBe("abort"));
  expect(draft()).toBe("dear all");
});

test("refused: how to turn it on; nothing listens", async () => {
  const settings = jest.spyOn(Linking, "openSettings").mockResolvedValue();
  await open();
  mic.allowed = false;
  await press("Start voice input");
  expect(await screen.findByText(REFUSED)).toBeTruthy();
  await press("Open Settings");
  expect(settings).toHaveBeenCalled();
  expect(mic.calls).toEqual(["allow"]);
});

test("where the system gives no reason the app gives it first", async () => {
  let buttons: AlertButton[] = [];
  jest.spyOn(Alert, "alert").mockImplementation((_, __, b) => void (buttons = b!));
  await open();
  mic.reason = true;
  await press("Start voice input");
  await waitFor(() => expect(buttons).toHaveLength(2));
  await act(async () => buttons[0].onPress!());
  await off();
  expect(mic.calls).toEqual([]);
  buttons = [];
  await press("Start voice input");
  await waitFor(() => expect(buttons).toHaveLength(2));
  // The system's own question hides the app: that is no interruption.
  await act(async () => session.onAppState("background"));
  await act(async () => buttons[1].onPress!());
  await waitFor(() => expect(mic.calls).toEqual(["allow", "start en-US"]));
});

test("no recognizer on the phone, or none for the language, is said before anything is asked", async () => {
  await open();
  const { phone } = mic.known;
  mic.known = { on: false, phone, all: [], more: [] };
  await press("Start voice input");
  expect(await screen.findByText(NO_ENGINE)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Choose a language" })).toBeNull();
  mic.known = { on: true, phone: { id: "is-IS", name: "Icelandic" }, all: [phone], more: [] };
  await press("Start voice input");
  expect(await screen.findByText(notHere("Icelandic"))).toBeTruthy();
  expect(mic.calls).toEqual([]);
  await press("Choose a language");
  await fireEvent.press(await screen.findByRole("menuitem", { name: phone.name }));
  await waitFor(() => expect(mic.calls).toEqual(["allow", "start en-US"]));
});

test("a language the phone can fetch is fetched when asked, and nothing listens until then", async () => {
  await open();
  const { phone } = mic.known;
  mic.known = { on: true, phone, all: [], more: [phone] };
  await press("Start voice input");
  await screen.findByText(notHere(phone.name));
  await press("Download English (United States)");
  expect(await screen.findByText(downloading(phone.name))).toBeTruthy();
  expect(mic.calls).toEqual(["download en-US"]);
  mic.known = { ...mic.known, all: [phone], more: [] };
  await listen();
});

test("a recognizer that finds its language missing says so; one that breaks off keeps the words", async () => {
  await open();
  mic.known = { ...mic.known, all: null };
  await listen();
  await end("language");
  expect(await screen.findByText(notHere("English (United States)"))).toBeTruthy();
  await listen();
  await end("off");
  expect(await screen.findByText(TURNED_OFF)).toBeTruthy();
  await listen();
  await hear("dear all");
  await end("failed");
  expect(await screen.findByText(BROKE)).toBeTruthy();
  expect(draft()).toBe("dear all");
});

test("another language goes on after the words, and is kept", async () => {
  await open();
  await listen();
  await hear("dear all");
  await press("Language: English (United States)");
  await fireEvent.press(await screen.findByRole("menuitem", { name: "German (Germany)" }));
  await waitFor(() => expect(mic.calls.at(-1)).toBe("start de-DE"));
  await hear("guten Tag");
  expect(draft()).toBe("dear all guten Tag");
  expect(saved.get("axe.voice.language")).toBe("de-DE");
});

test("a minute without a word turns the microphone off", async () => {
  await open();
  await listen();
  await pass(50_000);
  await hear("dear all");
  await pass(50_000);
  expect(mic.calls.at(-1)).not.toBe("stop");
  await pass(11_000);
  expect(mic.calls.at(-1)).toBe("stop");
  await end();
  expect(await screen.findByText(SILENCE)).toBeTruthy();
  expect(draft()).toBe("dear all");
  expect(sent()).toHaveLength(0);
});

test("no microphone where a sent message is changed", async () => {
  await open();
  expect(screen.getByTestId("voice-button")).toBeTruthy();
  await fireEvent(screen.getByTestId("message-101"), "longPress", { nativeEvent: { pageY: 300 } });
  await fireEvent.press(await screen.findByRole("menuitem", { name: "Edit" }));
  await findBox("Edit message");
  expect(screen.queryByTestId("voice-button")).toBeNull();
});

test("a recognizer that starts from nothing after a pause loses no words", () => {
  const all = (...said: [string, boolean?][]) => {
    const h = new Heard();
    for (const [text, final] of said) h.next(text, !!final);
    return h.text;
  };
  expect(all(["Send the"], ["Send the report"], ["Thanks"], ["Thanks a lot"])).toBe("Send the report Thanks a lot");
  // Its last result may hold all of it.
  expect(all(["Send the report"], ["Thanks"], ["Send the report. Thanks a lot.", true])).toBe("Send the report. Thanks a lot.");
  expect(all(["Send the reports now"], ["Send the report"])).toBe("Send the report");
  expect(all(["One.", true], ["Two", true])).toBe("One. Two");
  expect(all(["你好", true], ["再见", true])).toBe("你好再见");
});

test("the phone's language finds its recognizer", () => {
  const all = ["en-AU", "en-US", "zh-CN", "zh-TW", "pt-BR"].map((id) => ({ id, name: id }));
  const of = (id: string) => matching(id, all)?.id;
  expect([of("en-AU"), of("en-TW"), of("zh-Hant-TW"), of("zh-Hans-SG"), of("zh-HK"), of("pt-PT"), of("fr-FR")]).toEqual(["en-AU", "en-US", "zh-TW", "zh-CN", "zh-TW", "pt-BR", undefined]);
});

const japanese = { id: "ja-JP", name: "Japanese" };
const menuItem = async (name: string) => fireEvent.press(await screen.findByRole("menuitem", { name }));

test("on iPhone a missing language waits for consent, reports progress and can be cancelled and retried", async () => {
  await open();
  mic.known = { ...mic.known, all: [], more: [japanese], reserved: [] };
  await press("Start voice input");
  await screen.findByText(notHere(mic.known.phone.name));
  await press("Choose a language");
  await menuItem("Japanese, Download from Apple");
  expect(mic.calls).toEqual([]);
  await press("Download Japanese");
  const first = mic.id;
  await act(async () => mic.say({ type: "progress", fraction: 0.38 }));
  expect(screen.getByText("Downloading Japanese… 38%")).toBeTruthy();
  await press("Cancel download");
  expect(mic.calls).toEqual(["install ja-JP", "cancel"]);
  await press("Download Japanese");
  await act(async () => mic.say({ id: first, type: "installed" }));
  expect(saved.has("axe.voice.language")).toBe(false);
  await act(async () => mic.say({ type: "failed" }));
  await press("Retry download");
  mic.known = { ...mic.known, all: [japanese], more: [], reserved: [japanese] };
  await act(async () => mic.say({ type: "installed" }));
  expect(saved.get("axe.voice.language")).toBe("ja-JP");
  expect(mic.calls).not.toContain("allow");
  await listen();
  expect(mic.calls.at(-1)).toBe("start ja-JP");
  await hear("こんにちは");
  await press("Language: Japanese");
  await menuItem("Release Japanese");
  expect(mic.calls.slice(-2)).toEqual(["abort", "release ja-JP"]);
  expect(draft()).toBe("こんにちは");
});

test("switching to a download keeps the draft and leaving cancels it", async () => {
  await open();
  mic.known = { ...mic.known, more: [japanese], reserved: [] };
  await listen();
  await hear("one word");
  await press("Language: English (United States)");
  await menuItem("Japanese, Download from Apple");
  expect(listening()).toBe(false);
  expect(draft()).toBe("one word");
  await press("Download Japanese");
  await type("one more word");
  await press("Back");
  await waitFor(() => expect(mic.calls.at(-1)).toBe("cancel"));
  await act(async () => mic.say({ type: "installed" }));
  expect(saved.has("axe.voice.language")).toBe(false);
  expect(draft()).toBe("one more word");
});

test("an iPhone can offer its own language before asking to listen, also after iOS removes it", async () => {
  await open();
  const { phone } = mic.known;
  mic.known = { ...mic.known, reserved: [] };
  await listen();
  await press("Cancel voice input");
  mic.known = { ...mic.known, all: [], more: [phone] };
  await press("Start voice input");
  await screen.findByText("Download English (United States) from Apple to dictate on this iPhone.");
  expect(mic.calls).toEqual(["allow", "start en-US", "abort"]);
  await press("Download English (United States)");
  await act(async () => session.onAppState("background"));
  expect(mic.calls.at(-1)).toBe("cancel");
  await act(async () => session.onAppState("active"));
  await act(async () => mic.say({ type: "installed" }));
  expect(saved.has("axe.voice.language")).toBe(false);
});

test("a short revision of an analyzer segment replaces its provisional words", () => {
  const heard = new Heard();
  heard.next("One.", true, true);
  heard.next("two or three", false, true);
  heard.next("Four.", true, true);
  expect(heard.text).toBe("One. Four.");
});

test("Hong Kong Cantonese is offered even when Taiwan Mandarin is installed", async () => {
  await open();
  const cantonese = { id: "zh-HK", name: "Cantonese (Hong Kong)" };
  mic.known = { on: true, phone: { ...cantonese, id: "zh-Hant-HK" }, all: [{ id: "zh-TW", name: "Chinese (Taiwan)" }], more: [cantonese], reserved: [] };
  await press("Start voice input");
  expect(await screen.findByText("Download Cantonese (Hong Kong)")).toBeTruthy();
  expect(mic.calls).toEqual([]);
});
