/** The phone's own parts, in memory: what the app keeps, its files, and what it hands to the system. */
jest.mock("expo-secure-store", () => {
  const kept = new Map<string, string>();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
    kept,
    getItemAsync: jest.fn(async (k: string) => kept.get(k) ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => void kept.set(k, v)),
    deleteItemAsync: jest.fn(async (k: string) => void kept.delete(k)),
  };
});
jest.mock("expo-sqlite/kv-store", () => {
  const saved = new Map<string, string>();
  return { __esModule: true, default: { saved, getItemSync: (k: string) => saved.get(k) ?? null, setItemSync: (k: string, v: string) => void saved.set(k, v) } };
});
jest.mock("expo-file-system", () => {
  const disk = new Map<string, Uint8Array>();
  const join = (parts: (string | { uri: string })[]) => parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/");
  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = join(parts);
    }
    get exists() {
      return [...disk.keys()].some((k) => k.startsWith(`${this.uri}/`));
    }
    create() {}
    delete() {
      for (const k of disk.keys()) if (k.startsWith(`${this.uri}/`)) disk.delete(k);
    }
  }
  class File extends Directory {
    get exists() {
      return disk.has(this.uri);
    }
    create() {
      disk.set(this.uri, new Uint8Array());
    }
    delete() {
      disk.delete(this.uri);
    }
    open() {
      return { writeBytes: async (b: Uint8Array) => void disk.set(this.uri, new Uint8Array([...disk.get(this.uri)!, ...b])), close() {} };
    }
    async move(to: File) {
      disk.set(to.uri, disk.get(this.uri)!);
      disk.delete(this.uri);
    }
    text = async () => new TextDecoder().decode(disk.get(this.uri));
  }
  return { disk, Directory, File, Paths: { cache: "file:///cache" } };
});
jest.mock("expo-sharing", () => ({ shareAsync: jest.fn(async () => {}) }));
jest.mock("expo-web-browser", () => ({ openBrowserAsync: jest.fn(async () => ({ type: "opened" })) }));
jest.mock("expo-clipboard", () => ({ getStringAsync: jest.fn(), setStringAsync: jest.fn(async () => true) }));
jest.mock("react-native-webview", () => {
  const { View } = require("react-native");
  return { WebView: (props: object) => <View {...props} /> };
});

// Reanimated's own stand-in does not load here. Only the gestures look at it, and none of ours uses it.
jest.mock("react-native-reanimated/mock", () => ({ default: { createAnimatedComponent: (c: unknown) => c }, isSharedValue: () => false, useComposedEventHandler: () => undefined }));

/** The closed web view: what the app posts to a page is in `posts`; a test speaks for the page through its props. */
jest.mock("../../modules/closed-web-view", () => {
  const { useImperativeHandle } = require("react");
  const { View } = require("react-native");
  const posts: Record<string, any>[] = [];
  return {
    posts,
    sha256: (bytes: Uint8Array) => require("node:crypto").createHash("sha256").update(bytes).digest("hex"),
    ClosedWebView: ({ ref, ...props }: { ref: never }) => {
      useImperativeHandle(ref, () => ({ post: async (m: string) => void posts.push(JSON.parse(m)) }));
      return <View {...props} />;
    },
  };
});

/** The phone's speech recognition: a test sets what it can do and says what it hears. */
jest.mock("../../modules/dictation", () => {
  const cbs = new Set<Function>();
  const en = { id: "en-US", name: "English (United States)" };
  const fresh = () => ({ known: { on: true, phone: en, all: [en, { id: "de-DE", name: "German (Germany)" }], more: [] as object[] }, allowed: true, reason: false, id: 0, calls: [] as string[] });
  const mic = { ...fresh(), reset: () => Object.assign(mic, fresh()), say: (e: object) => cbs.forEach((cb) => cb({ id: mic.id, ...e })) };
  const speech = {
    languages: async () => mic.known,
    needsReason: async () => mic.reason,
    allow: async () => (mic.calls.push("allow"), mic.allowed),
    install: async (id: number, language: string) => ((mic.id = id), void mic.calls.push(`install ${language}`)),
    cancelDownload: async () => void mic.calls.push("cancel"),
    release: async (language: string) => (mic.calls.push(`release ${language}`), true),
    download: async (language: string) => void mic.calls.push(`download ${language}`),
    start: async (id: number, language: string) => ((mic.id = id), void mic.calls.push(`start ${language}`)),
    stop: async () => void mic.calls.push("stop"),
    abort: async () => void mic.calls.push("abort"),
    listen: (cb: Function) => (cbs.add(cb), { remove: () => cbs.delete(cb) }),
  };
  return { mic, speech };
});

// A test gives the focused field its hardware shortcut through the view around it.
jest.mock("../../modules/send-command", () => ({ SendCommand: require("react-native").View }));

// React Native's own stand-in for the text field lacks this one.
require("react-native").TextInput.prototype.setSelection = jest.fn();

jest.mock("../../modules/fold", () => ({ FoldObserver: () => null }));

// The preset's 750-point window fits two conversations. Start the phone walks on one page.
const { Dimensions } = require("react-native");
Dimensions.set({ window: { ...Dimensions.get("window"), width: 390 } });
