// @vitest-environment jsdom
// AppMark's accessible name: decorative by default (the wordmark beside it
// names the app), an image when labelled. The per-theme swap is CSS, so the
// real-browser check is the portal's web/tests/app-mark.spec.ts.
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppMark } from "./app-mark";

describe("AppMark", () => {
  it("is hidden from assistive tech unless labelled", () => {
    const { container } = render(<AppMark />);
    const mark = container.querySelector("[data-app-mark]")!;
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.getAttribute("role")).toBeNull();
  });

  it("is an image named by its label", () => {
    const { getByRole } = render(<AppMark label="Axe" className="x" />);
    const mark = getByRole("img", { name: "Axe" });
    expect(mark.getAttribute("aria-hidden")).toBeNull();
    expect(mark.className).toContain("x");
  });
});
