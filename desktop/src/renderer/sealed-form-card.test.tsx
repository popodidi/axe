// @vitest-environment jsdom
/**
 * Sealed forms in chat (`axe form ask --channel chat`, `flags.form`) on the
 * real App and MockApi, whose mock node signs the forms and opens the
 * sealed replies: the card verifies the link, seals a secret and a file in
 * the renderer (only `sealed.v1.…` reaches the API), follows the server's
 * state, starts collapsed above 5 fields, refuses a forged link, shows no
 * inputs in a read-only chat, holds the send on a changed node key, and
 * catches a pasted form link.
 */
import type { Field } from "@axe/sealed-form";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { MockApi, chatOf } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { AxeContext } from "./api";
import { cardState, INLINE_FIELDS, SealedFormCard } from "./components/sealed-form-card";

const card = () => document.querySelector<HTMLElement>('[aria-label^="Sealed form:"]');
const SECRET = "dummy-secret-8c1f0e5a7b";
const fields: Field[] = [
  { name: "token", label: "API token", type: "secret", required: true, check: { prefix: "dummy-", chars: "nospace" } },
  { name: "cert", type: "file", required: true, max: 64 * 1024 },
  { name: "note", type: "text" },
];

beforeEach(() => localStorage.clear());

describe("a form card in chat", () => {
  it("verifies, seals a secret and a file in the renderer, and follows the server to delivered", async () => {
    const api = new MockApi();
    const { form } = await api.askForm(1, "bot:cos", fields, { purpose: "Signing cert" });
    const app = mountApp(api);
    await eventually(() => expect(screen.getByRole("button", { name: "Seal and send" })).toBeTruthy());
    const c = card()!;
    expect(c.dataset.state).toBe("open");
    expect(c.textContent).toContain("Signing cert");
    expect(c.textContent).toMatch(/For task 7 · 3 fields · closes in 15m/);
    expect(within(c).getByTestId("sealed-note").textContent).toMatch(/SHA256:/);
    // The summary text is not shown beside the card.
    expect(c.closest("article")!.textContent).not.toContain("open it in axe Desktop");
    await eventually(() => expect(api.calls.some((x) => x.method === "getForm" && x.args[0] === form)).toBe(true));

    const send = screen.getByRole("button", { name: "Seal and send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await app.user.type(screen.getByLabelText("API token"), "bad value");
    await eventually(() => expect(screen.getByTestId("format-problem").textContent).toMatch(/API token/));
    await app.user.clear(screen.getByLabelText("API token"));
    await app.user.type(screen.getByLabelText("API token"), SECRET);
    // Masked until shown.
    expect((screen.getByLabelText("API token") as HTMLInputElement).type).toBe("password");
    const pem = new File(["-----BEGIN CERTIFICATE-----\nabc\n"], "cert.pem", { type: "application/x-pem-file" });
    await app.user.upload(screen.getByLabelText("Cert"), pem);
    await eventually(() => expect(c.textContent).toContain("cert.pem"));
    await app.user.type(screen.getByLabelText("Note"), "line one{Enter}line two");
    await eventually(() => expect(send.disabled).toBe(false));
    await app.user.click(send);

    await eventually(() => expect(card()!.dataset.state).toBe("delivered"));
    expect(card()!.textContent).toContain("Delivered");
    // Only a sealed reply left the renderer; the node opened the values.
    const sent = api.sealedSent.at(-1)!;
    expect(sent.startsWith(`sealed.v1.${form}.`)).toBe(true);
    expect(sent).not.toContain(SECRET);
    expect(JSON.stringify(api.calls)).not.toContain(SECRET);
    const values = api.submitted.at(-1)!.values as Record<string, unknown>;
    expect(values.token).toBe(SECRET);
    expect(values.note).toBe("line one\nline two");
    expect(values.cert).toEqual({ name: "cert.pem", data: btoa("-----BEGIN CERTIFICATE-----\nabc\n") });
    // The card's message says delivered too (the server's update).
    const m = api.messages.get(1)!.at(-1)!;
    expect((m.flags as { form: { state: string } }).form.state).toBe("delivered");
  });

  it("follows the server to expired and shows a form the server forgot as finished", async () => {
    const api = new MockApi();
    const { form } = await api.askForm(1, "bot:cos", fields.slice(0, 1));
    const gone = await api.askForm(1, "bot:cos", fields.slice(0, 1), { purpose: "Old one", state: "open" });
    api.forms.delete(gone.form);
    mountApp(api);
    await eventually(() => expect(document.querySelectorAll('[aria-label^="Sealed form:"]')).toHaveLength(2));
    await eventually(() => expect(document.querySelector('[aria-label="Sealed form: Old one"]')!.getAttribute("data-state")).toBe("expired"));
    act(() => api.setFormState(form, "expired"));
    await eventually(() => expect(card()!.dataset.state).toBe("expired"));
    expect(card()!.textContent).toContain("Expired");
    expect(screen.queryByRole("button", { name: "Seal and send" })).toBeNull();
  });

  it("an expired link expires by the clock and still verifies", async () => {
    const api = new MockApi();
    await api.askForm(1, "bot:cos", fields.slice(0, 1), { expiresIn: -60_000 });
    mountApp(api);
    await eventually(() => expect(card()?.dataset.state).toBe("expired"));
  });

  it(`starts expanded up to ${INLINE_FIELDS} fields, collapsed behind Fill form above`, async () => {
    const api = new MockApi();
    const many: Field[] = Array.from({ length: INLINE_FIELDS + 1 }, (_, i) => ({ name: `f${i}`, type: "code", required: i === 0 }));
    await api.askForm(1, "bot:cos", many, { purpose: "Many" });
    const app = mountApp(api);
    await eventually(() => expect(screen.getByRole("button", { name: "Fill form" })).toBeTruthy());
    expect(screen.queryByLabelText("F0")).toBeNull();
    await app.user.click(screen.getByRole("button", { name: "Fill form" }));
    await eventually(() => expect(screen.getByLabelText("F0")).toBeTruthy());
    expect((screen.getByLabelText("F0") as HTMLInputElement).autocomplete).toBe("one-time-code");
    await app.user.click(screen.getByRole("button", { name: "Collapse" }));
    await eventually(() => expect(screen.queryByLabelText("F0")).toBeNull());
  });

  it("a forged link takes no input", async () => {
    const api = new MockApi();
    await api.askForm(1, "bot:cos", fields.slice(0, 1), { forge: true });
    mountApp(api);
    await eventually(() => expect(card()?.dataset.state).toBe("invalid"));
    expect(card()!.textContent).toMatch(/could not be verified/);
    expect(card()!.querySelector("input")).toBeNull();
  });

  it("a changed node key holds the send until it is trusted", async () => {
    const api = new MockApi();
    await api.askForm(1, "bot:cos", fields.slice(0, 1));
    localStorage.setItem("sealed-form:key:node:mac", "SHA256:0000 0000");
    const app = mountApp(api);
    await eventually(() => expect(screen.getByText(/The node key changed/)).toBeTruthy());
    await app.user.type(screen.getByLabelText("API token"), SECRET);
    const send = screen.getByRole("button", { name: "Seal and send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await app.user.click(screen.getByRole("button", { name: "Trust the new key" }));
    await eventually(() => expect(send.disabled).toBe(false));
    expect(localStorage.getItem("sealed-form:key:node:mac")).toMatch(/^SHA256:[0-9a-f]{4}/);
  });

  it("a pasted form link shows as a card in its place", async () => {
    const api = new MockApi();
    const { link } = await api.askForm(2, "bot:ops", fields.slice(0, 1), { purpose: "Pasted" });
    api.messages.set(1, []);
    api.say(1, "bot:cos", `Fill this in please: ${link}`);
    mountApp(api);
    await eventually(() => expect(document.querySelector('[aria-label="Sealed form: Pasted"]')?.getAttribute("data-state")).toBe("open"));
    const article = card()!.closest("article")!;
    expect(article.textContent).toContain("Fill this in please:");
    expect(article.textContent).not.toContain("#f=");
  });
});

describe("a form card in a read-only chat", () => {
  it("shows the purpose and fields, no inputs", async () => {
    const api = new MockApi();
    const { form, link } = await api.askForm(3, "bot:cos", fields, { purpose: "Bot to bot" });
    const c = chatOf(3, ["bot:cos", "bot:ops"]);
    cleanup();
    document.body.innerHTML = "";
    render(
      <AxeContext.Provider value={api}>
        <SealedFormCard card={{ id: form, link, purpose: "Bot to bot", expires: "", state: "open" }} readOnly />
      </AxeContext.Provider>,
    );
    await eventually(() => expect(card()?.dataset.state).toBe("open"));
    expect(c.members.some((m) => m.principal === "owner")).toBe(false);
    expect(card()!.querySelector("input, textarea, select")).toBeNull();
    expect(screen.queryByRole("button", { name: "Fill form" })).toBeNull();
    expect(card()!.textContent).toContain("API token · secret · required");
    expect(card()!.textContent).toContain("Read-only");
  });
});

describe("cardState", () => {
  const opened = { expires: 2_000 } as never;
  const base = { opened, bad: null, card: "open", server: undefined, done: false, sending: false, now: 1_000 };
  it("derives one state from the spec, the server and the clock", () => {
    expect(cardState({ ...base, opened: null })).toBe("checking");
    expect(cardState({ ...base, bad: "forged" })).toBe("invalid");
    expect(cardState(base)).toBe("open");
    expect(cardState({ ...base, sending: true })).toBe("submitting");
    expect(cardState({ ...base, server: { state: "submitted", error: null } })).toBe("submitting");
    expect(cardState({ ...base, done: true })).toBe("delivered");
    expect(cardState({ ...base, card: "delivered" })).toBe("delivered");
    expect(cardState({ ...base, now: 3_000 })).toBe("expired");
    expect(cardState({ ...base, card: "expired" })).toBe("expired");
    // Forgotten by the server (404): finished.
    expect(cardState({ ...base, server: null })).toBe("expired");
    expect(cardState({ ...base, server: null, card: "delivered" })).toBe("delivered");
  });
});
