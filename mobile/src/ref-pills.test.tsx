/** Compact message ref pills, colored status dots, overflow toggle, and inline stateful ref dots. */
import type { ChatMessage, ResolvedRef } from "@axe-os/api-types";
import { colors } from "@axe-os/tokens";
import { fireEvent, render, screen } from "@testing-library/react-native";
import { StyleSheet, useColorScheme, useWindowDimensions } from "react-native";
import { Follow } from "./links";
import { Message } from "./ui/message";

jest.mock("react-native/Libraries/Utilities/useColorScheme", () => ({
  default: jest.fn(() => "dark"),
}));

const baseMessage = (overrides: Partial<ChatMessage> = {}): ChatMessage =>
  ({
    id: 1,
    chat_id: 2,
    sender: "bot:harbor",
    kind: "text",
    text: "Status update",
    at: "2026-12-28T09:41:00Z",
    refs: [],
    attachments: [],
    flags: {},
    ...overrides,
  }) as ChatMessage;

const renderMessage = async (
  m: ChatMessage,
  refs: Record<string, ResolvedRef | null | undefined>,
  { follow = jest.fn(), onHold = jest.fn(), me = "owner" } = {},
) => {
  const result = await render(
    <Follow.Provider value={follow}>
      <Message m={m} me={me} refs={refs} locked={false} onHold={onHold} onReact={jest.fn()} />
    </Follow.Provider>,
  );
  return { ...result, follow, onHold };
};

beforeEach(() => {
  (useColorScheme as jest.Mock).mockReturnValue("dark");
});

test("renders task pills across all states with tone dots, #id, ellipsized title, and screen-reader status", async () => {
  const states = [
    { id: "10", state: "done", dot: colors.dark.statusSuccess, label: "#10, Ship compact pills, done", note: null },
    { id: "11", state: "in_progress", dot: colors.dark.statusInfo, label: "#11, Build status dots, in progress", note: null },
    { id: "12", state: "pending", dot: colors.dark.idle, label: "#12, Queue verification, pending", note: null },
    { id: "13", state: "blocked", dot: colors.dark.statusWarning, label: "#13, Wait for review, blocked", note: "blocked" },
    { id: "14", state: "escalated", dot: colors.dark.statusDanger, label: "#14, Resolve policy question, escalated", note: "escalated" },
  ];
  const titles = [
    "Ship compact pills",
    "Build status dots",
    "Queue verification",
    "Wait for review",
    "Resolve policy question",
  ];
  const m = baseMessage({
    refs: states.map((s) => ({ kind: "task", id: s.id })),
  });
  const refs = Object.fromEntries(
    states.map((s, i) => [`task:${s.id}`, { ref: `task:${s.id}`, found: true, title: titles[i], state: s.state }]),
  );

  await renderMessage(m, refs);

  // Exactly 5 docked refs show all 5 without a "+1 more" toggle.
  expect(screen.queryByRole("button", { name: /\+\d+ more/ })).toBeNull();

  states.forEach((s, i) => {
    const pill = screen.getByRole("button", { name: s.label });
    expect(pill).toBeTruthy();
    const dot = screen.getByTestId(`ref-dot-task:${s.id}`);
    expect(StyleSheet.flatten(dot.props.style).backgroundColor).toBe(s.dot);
    expect(screen.getByText(`#${s.id}`)).toBeTruthy();
    const titleNode = screen.getByText(titles[i]!);
    expect(titleNode.props.numberOfLines).toBe(1);
    expect(titleNode.props.ellipsizeMode).toBe("tail");
    if (s.note) expect(screen.getByText(s.note)).toBeTruthy();
  });
});

test("renders doc, folder, loading, and missing pills with glyphs and dashed border", async () => {
  const m = baseMessage({
    refs: [
      { kind: "doc", id: "ops/notes.md" },
      { kind: "doc", id: "ops" },
      { kind: "task", id: "999" },
      { kind: "chat", id: "88" },
      { kind: "task", id: "777" },
    ],
  });
  const refs: Record<string, ResolvedRef | undefined> = {
    "doc:ops/notes.md": { ref: "doc:ops/notes.md", found: true, title: "Release notes", version: "b3e6db499" },
    "doc:ops": { ref: "doc:ops", found: true, folder: true, files: 3 },
    "task:999": { ref: "task:999", found: false },
    "chat:88": { ref: "chat:88", found: false },
    "task:777": undefined,
  };
  const { follow, onHold } = await renderMessage(m, refs);

  expect(screen.getByRole("button", { name: "Release notes, vb3e6db4" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "ops, 3 files" })).toBeTruthy();
  expect(screen.queryByTestId("ref-dot-doc:ops/notes.md")).toBeNull();

  // Loading ref shows muted dot and raw ref.
  const loadingDot = screen.getByTestId("ref-dot-task:777");
  expect(StyleSheet.flatten(loadingDot.props.style).backgroundColor).toBe(colors.dark.idle);
  expect(screen.getByText("task:777")).toBeTruthy();

  // Missing refs use dashed border, text role, and ignore tap while keeping long-press.
  const missingTask = screen.getByTestId("ref-pill-task:999");
  expect(missingTask.props.accessibilityRole).toBe("text");
  expect(missingTask.props.accessibilityLabel).toBe("task:999, Not found");
  const missingStyle = StyleSheet.flatten(typeof missingTask.props.style === "function" ? missingTask.props.style({ pressed: false }) : missingTask.props.style);
  expect(missingStyle.borderStyle).toBe("dashed");
  await fireEvent.press(missingTask);
  expect(follow).not.toHaveBeenCalled();
  await fireEvent(missingTask, "longPress", { nativeEvent: { pageY: 220 } });
  expect(onHold).toHaveBeenCalledWith(m, 220);

  const missingChat = screen.getByTestId("ref-pill-chat:88");
  expect(missingChat.props.accessibilityLabel).toBe("chat:88, No access");
});

test("collapses more than 5 docked refs behind +N more / Show less", async () => {
  const ids = ["1", "2", "3", "4", "5", "6"];
  const m = baseMessage({
    refs: ids.map((id) => ({ kind: "task", id })),
  });
  const refs = Object.fromEntries(
    ids.map((id) => [`task:${id}`, { ref: `task:${id}`, found: true, title: `Task ${id}`, state: "done" }]),
  );

  await renderMessage(m, refs);

  expect(screen.getByTestId("ref-pill-task:1")).toBeTruthy();
  expect(screen.getByTestId("ref-pill-task:4")).toBeTruthy();
  expect(screen.queryByTestId("ref-pill-task:5")).toBeNull();
  expect(screen.queryByTestId("ref-pill-task:6")).toBeNull();

  const more = screen.getByRole("button", { name: "+2 more" });
  await fireEvent.press(more);
  expect(screen.getByTestId("ref-pill-task:5")).toBeTruthy();
  expect(screen.getByTestId("ref-pill-task:6")).toBeTruthy();

  const less = screen.getByRole("button", { name: "Show less" });
  await fireEvent.press(less);
  expect(screen.queryByTestId("ref-pill-task:5")).toBeNull();
});

test("tap follows clickable ref pill and long-press opens message actions", async () => {
  const m = baseMessage({
    refs: [{ kind: "task", id: "42" }],
  });
  const refs = {
    "task:42": { ref: "task:42", found: true, title: "Verify pill press", state: "in_progress" },
  };
  const { follow, onHold } = await renderMessage(m, refs);

  const pill = screen.getByRole("button", { name: "#42, Verify pill press, in progress" });
  await fireEvent.press(pill);
  expect(follow).toHaveBeenCalledWith("task:42");

  await fireEvent(pill, "longPress", { nativeEvent: { pageY: 310 } });
  expect(onHold).toHaveBeenCalledWith(m, 310);
});

test("inline stateful refs show colored status dot and status in accessibilityLabel; docs do not", async () => {
  const m = baseMessage({
    text: "Working on task:42 and reading doc:ops/notes.md now.",
    refs: [
      { kind: "task", id: "42" },
      { kind: "doc", id: "ops/notes.md" },
    ],
  });
  const refs = {
    "task:42": { ref: "task:42", found: true, title: "Check inline dot", state: "escalated" },
    "doc:ops/notes.md": { ref: "doc:ops/notes.md", found: true, title: "Ops notes", version: "1234567" },
  };

  await renderMessage(m, refs);

  const dot = screen.getByTestId("inline-dot-task:42", { includeHiddenElements: true });
  expect(StyleSheet.flatten(dot.props.style).color).toBe(colors.dark.statusDanger);
  expect(screen.getByRole("link", { name: "#42 Check inline dot, escalated" })).toBeTruthy();

  expect(screen.queryByTestId("inline-dot-doc:ops/notes.md", { includeHiddenElements: true })).toBeNull();
  expect(screen.getByRole("link", { name: "Ops notes" })).toBeTruthy();
  // Both refs are inline so no docked pills render.
  expect(screen.queryByTestId("ref-pill-task:42")).toBeNull();
});

test("scales pill minHeight gracefully at large dynamic type", async () => {
  const spy = jest.spyOn(require("react-native"), "useWindowDimensions").mockReturnValue({
    width: 390,
    height: 844,
    scale: 3,
    fontScale: 1.7,
  } as ReturnType<typeof useWindowDimensions>);
  try {
    const m = baseMessage({
      refs: [{ kind: "task", id: "42" }],
    });
    const refs = {
      "task:42": { ref: "task:42", found: true, title: "A very long task title that truncates cleanly", state: "done" },
    };
    await renderMessage(m, refs);
    const pill = screen.getByTestId("ref-pill-task:42");
    const style = StyleSheet.flatten(typeof pill.props.style === "function" ? pill.props.style({ pressed: false }) : pill.props.style);
    expect(style.minHeight).toBeGreaterThanOrEqual(47);
    expect(style.maxWidth).toBe("100%");
  } finally {
    spy.mockRestore();
  }
});
