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
jest.mock("expo-sqlite", () => {
  const fs = require("node:fs") as typeof import("node:fs");
  const os = require("node:os") as typeof import("node:os");
  const path = require("node:path") as typeof import("node:path");
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "axe-mobile-sqlite-"));
  const resolvePath = (name: string, dir?: string) => {
    const sub = dir ? dir.replace(/^file:\/\//, "").replace(/[^a-zA-Z0-9._-]/g, "_") : "default";
    const fullDir = path.join(root, sub);
    fs.mkdirSync(fullDir, { recursive: true });
    return path.join(fullDir, name);
  };
  const wrap = (db: InstanceType<typeof DatabaseSync>) => ({
    execSync: (sql: string) => void db.exec(sql),
    runSync: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...(params as never[])),
    getFirstSync: (sql: string, params: unknown[] = []) => db.prepare(sql).get(...(params as never[])) ?? null,
    getAllSync: (sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[])),
    withTransactionSync: (fn: () => void) => {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {}
        throw e;
      }
    },
    closeSync: () => void db.close(),
  });
  return {
    __root: root,
    __reset: () => {
      try {
        for (const entry of fs.readdirSync(root)) {
          fs.rmSync(path.join(root, entry), { recursive: true, force: true });
        }
      } catch {}
    },
    defaultDatabaseDirectory: path.join(root, "default"),
    openDatabaseSync: (name: string, _opts?: unknown, dir?: string) => wrap(new DatabaseSync(resolvePath(name, dir))),
    deleteDatabaseSync: (name: string, dir?: string) => {
      const p = resolvePath(name, dir);
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          fs.rmSync(p + suffix, { force: true });
        } catch {}
      }
    },
  };
});
jest.mock("../../modules/no-backup", () => ({ excludeFromBackup: jest.fn() }));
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
    list() {
      return [...disk.keys()].filter((k) => k.startsWith(`${this.uri}/`)).map((k) => new File(k));
    }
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
    get size() {
      return disk.get(this.uri)?.length ?? 0;
    }
    type = "";
    get name() {
      return this.uri.split("/").pop();
    }
    static pickFileAsync = jest.fn(async () => ({ canceled: true, result: null }) as object);
    open() {
      return { writeBytes: async (b: Uint8Array) => void disk.set(this.uri, new Uint8Array([...disk.get(this.uri)!, ...b])), readBytes: async (n: number) => disk.get(this.uri)!.slice(0, n), close() {} };
    }
    private read() {
      const bytes = disk.get(this.uri);
      if (!bytes) throw new Error(`no such file: ${this.uri}`);
      return bytes;
    }
    async copy(to: File) {
      disk.set(to.uri, this.read());
    }
    bytes = async () => this.read();
    write = async (b: Uint8Array) => void disk.set(this.uri, b);
    /** As the system sends it: through the test's `fetch`, and it can be cut off. */
    async upload(url: string, { headers, signal, onProgress }: { headers: Record<string, string>; signal?: AbortSignal; onProgress?: (p: object) => void }) {
      const body = this.read();
      const cut = new Promise<never>((_, no) => signal?.addEventListener("abort", () => no(new Error("aborted"))));
      onProgress?.({ bytesSent: body.length / 2, totalBytes: body.length });
      const r = await Promise.race([fetch(url, { method: "POST", headers, body } as never), cut]);
      return { status: r.status, body: await r.text(), headers: {} };
    }
    async move(to: File) {
      disk.set(to.uri, disk.get(this.uri)!);
      disk.delete(this.uri);
      // As the real one: it is the moved file from now on.
      this.uri = to.uri;
    }
    text = async () => new TextDecoder().decode(disk.get(this.uri));
  }
  return { disk, Directory, File, Paths: { cache: "file:///cache", document: "file:///document", availableDiskSpace: 100 * 1024 ** 3 } };
});
/** The systems' pickers: a test says what is chosen, and whether the camera is allowed. */
jest.mock("expo-image-picker", () => {
  const none = { canceled: true, assets: null };
  return {
    UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
    launchImageLibraryAsync: jest.fn(async () => none),
    launchCameraAsync: jest.fn(async () => none),
    getCameraPermissionsAsync: jest.fn(async () => ({ granted: true, status: "granted", canAskAgain: true })),
    requestCameraPermissionsAsync: jest.fn(async () => ({ granted: true })),
    getPendingResultAsync: jest.fn(async () => null),
  };
});
/** Draws any picture anew as the smallest JPEG there is for these tests. */
jest.mock("expo-image-manipulator", () => {
  const renderAsync = async () => ({
    saveAsync: async () => {
      const uri = "file:///cache/drawn.jpg";
      require("expo-file-system").disk.set(uri, new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 7, 0xff, 0xd9]));
      return { uri };
    },
    release: jest.fn(),
  });
  return {
    SaveFormat: { JPEG: "jpeg" },
    ImageManipulator: {
      manipulate: jest.fn(() => ({
        resize: jest.fn(() => ({ renderAsync })),
        renderAsync,
      })),
    },
  };
});
/** What a test pastes goes through the view's `onPasted`. */
jest.mock("../../modules/attach", () => {
  const { View } = require("react-native");
  return { hasCamera: jest.fn(async () => true), nameOf: async (f: { name: string }) => f.name, PasteView: (props: object) => <View testID="paste" {...props} /> };
});
jest.mock("expo-sharing", () => ({ shareAsync: jest.fn(async () => {}) }));
jest.mock("expo-web-browser", () => ({ openBrowserAsync: jest.fn(async () => ({ type: "opened" })) }));
jest.mock("expo-clipboard", () => ({ getStringAsync: jest.fn(), setStringAsync: jest.fn(async () => true) }));
jest.mock("react-native-webview", () => {
  const { View } = require("react-native");
  return { WebView: (props: object) => <View {...props} /> };
});

// Expo Router loads this mock for both gesture handlers and pane animations.
jest.mock("react-native-worklets", () => ({ scheduleOnRN: (fn: () => void) => fn() }));
jest.mock("react-native-reanimated", () => require("react-native-reanimated/mock"));
jest.mock("react-native-reanimated/mock", () => ({
  __esModule: true,
  isSharedValue: () => false,
  useComposedEventHandler: () => undefined,
  default: { createAnimatedComponent: (c: unknown) => c, View: require("react-native").View },
  Easing: { out: (fn: unknown) => fn, cubic: (n: number) => n ** 3 },
  ReduceMotion: { Never: "never" },
  useSharedValue: (value: number) => require("react").useRef({ value }).current,
  useAnimatedStyle: (style: () => object) => style(),
  cancelAnimation: jest.fn(),
  withTiming: jest.fn((to, _config, finish) => { finish(true); return to; }),
}));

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
