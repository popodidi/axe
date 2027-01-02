import { generateKeyPairSync, sign } from "node:crypto";
import type { ChatMessage } from "@axe-os/api-types";
import { verifiedLink } from "./ui/form-card";
import * as hooks from "./hooks";
import { Message } from "./ui/message";
import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { AppState, type AppStateStatus } from "react-native";
import { File } from "expo-file-system";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { Contents, FormHeader } from "./app/sealed-form";
import { Answer } from "./forms";
import type { Session } from "./session";

jest.mock("./item/sheet", () => ({ ...jest.requireActual("./item/sheet"), Top: () => null }));

afterEach(() => {
  jest.restoreAllMocks();
});

test("literal fields, validation, file lifetime, accidental dismissal and privacy on background", async () => {
  let change!: (value: AppStateStatus) => void;
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_, cb) => {
    change = cb as typeof change;
    return { remove() {} };
  }) as typeof AppState.addEventListener);
  const answer = new Answer(
    {} as Session,
    {
      fingerprint: "SHA256:demo",
      expires: Date.now() + 60000,
      rawKey: new Uint8Array(),
      spec: {
        v: 1,
        form: "1".repeat(32),
        dispatcher: "studio",
        pubkey: "fixture",
        expires: "later",
        fields: [
          { name: "token", type: "secret", required: true, check: { min: 5 } },
          { name: "notes", type: "text" },
          { name: "pin", type: "code", check: { chars: "digits" } },
          { name: "mixed", type: "code" },
          { name: "region", type: "choice", choices: ["West", "East"] },
          { name: "certificate", type: "file", max: 12 },
        ],
      },
    },
    "https://test.example",
    () => {},
  );
  await render(<Contents answer={answer} />);
  await act(async () => change("active"));
  const token = () => screen.getByTestId("form-token");
  expect(token().props).toMatchObject({ secureTextEntry: true, autoCorrect: false, autoCapitalize: "none", spellCheck: false, accessibilityValue: { text: "Hidden" } });
  expect(screen.getByTestId("form-notes").props.multiline).toBe(true);
  expect(screen.getByTestId("form-pin").props).toMatchObject({ keyboardType: "number-pad", autoComplete: "one-time-code" });
  expect(screen.getByTestId("form-mixed").props.keyboardType).toBe("default");
  await fireEvent.changeText(token(), "t");
  expect(screen.getByRole("alert").props.children).toContain("too short");
  expect(screen.getByTestId("seal-send")).toBeDisabled();
  await fireEvent.changeText(token(), "temporary");
  expect(screen.getByText(/first form.*axe runtimes list/)).toBeTruthy();
  expect(screen.getAllByTestId("radio-ring")).toHaveLength(2);
  expect(screen.queryByTestId("radio-dot")).toBeNull();
  await fireEvent.press(screen.getByText("West"));
  expect(screen.getByTestId("radio-dot")).toBeTruthy();
  expect(screen.getByRole("radio", { name: "West" }).props.accessibilityState.checked).toBe(true);
  expect(answer.values.region).toBe("West");
  expect(screen.getByTestId("seal-send")).toBeEnabled();
  const remove = jest.fn();
  const file = { name: "test.bin", size: 3, arrayBuffer: async () => new Uint8Array([0, 1, 2]).buffer, delete: remove };
  jest.mocked(File.pickFileAsync).mockResolvedValue({ canceled: false, result: file } as never);
  await fireEvent.press(screen.getByText("Choose file"));
  expect(remove).toHaveBeenCalled();
  await fireEvent.press(screen.getByText("Replace file"));
  expect(remove).toHaveBeenCalledTimes(2);
  await fireEvent.press(screen.getByText("Remove file"));
  expect(answer.values.certificate).toBe("");
  await fireEvent.press(screen.getByText("Show"));
  expect(token().props.secureTextEntry).toBe(false);
  await screen.rerender(<Contents answer={answer} captured />);
  expect(token().props.secureTextEntry).toBe(true);
  expect(screen.getByRole("button", { name: "Show" })).toBeDisabled();
  expect(screen.getByText(/recorded or mirrored/)).toBeTruthy();
  await screen.rerender(<Contents answer={answer} />);
  expect(token().props.secureTextEntry).toBe(true);
  await fireEvent.press(screen.getByText("Show"));
  await act(async () => change("inactive"));
  expect(screen.queryByTestId("form-token")).toBeNull();
  await act(async () => change("active"));
  expect(token().props).toMatchObject({ secureTextEntry: true, value: "temporary" });
  await act(async () => answer.finish("expired"));
  expect(answer.values).toEqual({});
  expect(screen.getByText("Expired")).toBeTruthy();
});

test("a pasted signed link shows verified details in a read-only chat and refuses a changed message id", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spec = {
    v: 1,
    form: "1".repeat(32),
    dispatcher: "studio",
    purpose: "Deploy preview",
    target: { kind: "task", task: 42 },
    expires: new Date(Date.now() + 60000).toISOString(),
    pubkey: pair.publicKey.export({ type: "spki", format: "der" }).subarray(-65).toString("base64url"),
    fields: [{ name: "token", type: "secret" }],
  };
  const bytes = Buffer.from(JSON.stringify(spec));
  const signature = sign("sha256", bytes, { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
  const link = "https://example.org/form/#f=" + bytes.toString("base64url") + "." + signature.toString("base64url");
  const m = { id: 1, at: new Date().toISOString(), text: "Please check " + link, sender: "bot:ada", flags: {} } as ChatMessage;
  const props = { me: "owner", onReact: jest.fn(), onHold: jest.fn() };
  await render(<Message {...props} m={m} locked />);
  expect(await screen.findByText("Deploy preview")).toBeTruthy();
  expect(screen.getByText(/For task 42/)).toBeTruthy();
  expect(screen.getByText(/token · secret/)).toBeTruthy();
  expect(screen.queryByText("Fill form")).toBeNull();
  await screen.rerender(<Message {...props} m={m} locked={false} />);
  expect(await screen.findByText("Fill form")).toBeTruthy();
  const cached = { kind: "form.detail", formId: spec.form, status: "ready", form: { state: "open", error: null }, error: null } as const;
  const view = jest.spyOn(hooks, "useView").mockReturnValue({ ...cached, stale: true });
  const open = { id: spec.form, link, purpose: spec.purpose, expires: spec.expires, state: "open" };
  await screen.rerender(<Message {...props} m={{ ...m, flags: { form: open } }} locked={false} />);
  expect(await screen.findByRole("button", { name: "Fill form" })).toBeDisabled();
  view.mockReturnValue(cached);
  const submitted = { ...open, state: "submitted" };
  await screen.rerender(<Message {...props} m={{ ...m, flags: { form: submitted } }} locked={false} />);
  expect(await screen.findByText(/Sent · held/)).toBeTruthy();
  expect(screen.queryByText("Fill form")).toBeNull();
  const form = { id: "2".repeat(32), link, purpose: "unverified", expires: spec.expires, state: "open" };
  await screen.rerender(<Message {...props} m={{ ...m, flags: { form } }} locked={false} />);
  expect(await screen.findByText(/Cannot verify/)).toBeTruthy();
  expect(screen.queryByText("Fill form")).toBeNull();
});

test("signed look-alikes and malformed fields are invalid cards even in read-only chat", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const link = (patch: object) => {
    const bytes = Buffer.from(
      JSON.stringify({
        v: 1,
        form: "a".repeat(32),
        dispatcher: "Studio_2.local-1",
        purpose: "Verified",
        expires: new Date(Date.now() + 60000).toISOString(),
        pubkey: pair.publicKey.export({ type: "spki", format: "der" }).subarray(-65).toString("base64url"),
        fields: [{ name: "token", type: "secret" }],
        ...patch,
      }),
    );
    return "https://example.org/form/#f=" + bytes.toString("base64url") + "." + sign("sha256", bytes, { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  };
  const message = (text: string) => (
    <Message me="owner" onReact={jest.fn()} onHold={jest.fn()} locked m={{ id: 1, at: new Date().toISOString(), text, sender: "bot:ada", flags: {} } as ChatMessage} />
  );
  const good = link({});
  await render(message(good));
  expect(await screen.findByText("Verified")).toBeTruthy();
  for (const patch of [
    { dispatcher: "studio " },
    { dispatcher: "studiо" },
    { dispatcher: "node:studio" },
    { purpose: { a: 1 } },
    { fields: [{ name: "x", type: "secret", label: { a: 1 } }] },
  ]) {
    await screen.rerender(message(link(patch)));
    expect(await screen.findByText(/Cannot verify/)).toBeTruthy();
  }
  await screen.rerender(message([good, good, good, good].join(" ")));
  expect(await screen.findAllByText("Verified")).toHaveLength(3);
  expect(verifiedLink(good)).toBe(verifiedLink(good));
});

test("the close button clears the folded status rail without adding padding on an inset sheet", async () => {
  const header = (right: number) => (
    <SafeAreaInsetsContext.Provider value={{ top: 0, bottom: 0, left: 0, right }}>
      <FormHeader />
    </SafeAreaInsetsContext.Provider>
  );
  await render(header(84));
  expect(screen.getByTestId("form-header")).toHaveStyle({ paddingRight: 84 });
  await screen.rerender(header(0));
  expect(screen.getByTestId("form-header")).toHaveStyle({ paddingRight: 0 });
});
