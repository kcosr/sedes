// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComposerSettingsFit } from "./use-composer-settings-fit.js";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 360, height: 48 } as DOMRect);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function(this: HTMLElement) {
    return this.closest('[data-setting-id="tool_access"]') ? 80 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function(this: HTMLElement) {
    return Number(this.closest<HTMLElement>("[data-available-width]")?.dataset.availableWidth);
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function(this: HTMLElement) {
    const widths: Record<string, number> = {
      full: this.querySelector('[data-setting-id="tool_access"]') ? 340 : 260,
      "model-reasoning": 260,
      bars: 210,
      model: 160,
      actions: 36,
    };
    const layout = this.closest<HTMLElement>("[data-settings-layout]")?.dataset.settingsLayout;
    return widths[layout ?? "full"]!;
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Composer({ width, toolAccess = false }: { width: number; toolAccess?: boolean }) {
  const { footerRef } = useComposerSettingsFit();
  const [busy, setBusy] = useState(false);
  return (
    <div ref={footerRef} data-testid="footer" data-available-width={width - (busy ? 50 : 0)}>
      <div className="composer-tools">
        <span data-setting-id="model"><button>Model</button></span>
        <span data-setting-id="thinking_level"><button>Reasoning</button></span>
        {toolAccess && <span data-setting-id="tool_access"><button>Tool access</button></span>}
      </div>
      <div className="send-group">
        <button onClick={() => setBusy(!busy)}>{busy ? "Stop" : "Send"}</button>
        {busy && <button>Queue</button>}
      </div>
    </div>
  );
}

it("drops reasoning text, reasoning, and model in order and restores them as space returns", () => {
  const view = render(<Composer width={270} />);
  const footer = screen.getByTestId("footer");
  expect(footer).toHaveAttribute("data-settings-layout", "full");
  for (const [width, layout] of [
    [220, "bars"], [170, "model"], [40, "actions"],
    [170, "model"], [220, "bars"], [270, "full"],
  ] as const) {
    view.rerender(<Composer width={width} />);
    fireEvent(window, new Event("resize"));
    expect(footer).toHaveAttribute("data-settings-layout", layout);
  }
  expect(footer).not.toHaveAttribute("data-settings-measuring");
});

it("refits when the delivery controls change", async () => {
  render(<Composer width={270} />);
  const footer = screen.getByTestId("footer");
  fireEvent.click(screen.getByText("Send"));
  await waitFor(() => expect(footer).toHaveAttribute("data-settings-layout", "bars"));
  fireEvent.click(screen.getByText("Stop"));
  await waitFor(() => expect(footer).toHaveAttribute("data-settings-layout", "full"));
});

it("drops tool access before compacting primary settings", () => {
  const view = render(<Composer width={350} toolAccess />);
  const footer = screen.getByTestId("footer");
  expect(footer).toHaveAttribute("data-settings-layout", "full");
  view.rerender(<Composer width={270} toolAccess />);
  fireEvent(window, new Event("resize"));
  expect(footer).toHaveAttribute("data-settings-layout", "model-reasoning");
  view.rerender(<Composer width={220} toolAccess />);
  fireEvent(window, new Event("resize"));
  expect(footer).toHaveAttribute("data-settings-layout", "bars");
});

it("retains the focused setting until focus moves", () => {
  const view = render(<Composer width={270} />);
  const footer = screen.getByTestId("footer");
  screen.getByRole("button", { name: "Reasoning" }).focus();
  view.rerender(<Composer width={40} />);
  fireEvent(window, new Event("resize"));
  expect(footer).toHaveAttribute("data-settings-layout", "bars");
  screen.getByRole("button", { name: "Model" }).focus();
  view.rerender(<Composer width={40} />);
  fireEvent(window, new Event("resize"));
  expect(footer).toHaveAttribute("data-settings-layout", "model");
  screen.getByRole("button", { name: "Send" }).focus();
  view.rerender(<Composer width={40} />);
  fireEvent(window, new Event("resize"));
  expect(footer).toHaveAttribute("data-settings-layout", "actions");
});
