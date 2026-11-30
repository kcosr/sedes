// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComposerSettingsFit } from "./use-composer-settings-fit.js";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 360 } as DOMRect);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function(this: HTMLElement) {
    return Number(this.closest<HTMLElement>("[data-available-width]")?.dataset.availableWidth);
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function(this: HTMLElement) {
    const widths: Record<string, number> = { full: 260, bars: 210, model: 160, actions: 36 };
    const layout = this.closest<HTMLElement>("[data-settings-layout]")?.dataset.settingsLayout;
    return widths[layout ?? "full"]!;
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Composer({ width }: { width: number }) {
  const { footerRef } = useComposerSettingsFit();
  const [busy, setBusy] = useState(false);
  return (
    <div ref={footerRef} data-testid="footer" data-available-width={width - (busy ? 50 : 0)}>
      <div className="composer-tools">
        <span data-setting-id="model"><button>Model</button></span>
        <span data-setting-id="thinking_level"><button>Reasoning</button></span>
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
    expect(footer).toHaveAttribute("data-settings-layout", layout);
  }
  expect(footer).not.toHaveAttribute("data-settings-measuring");
});

it("refits in the delivery-controls commit without waiting for observers", () => {
  render(<Composer width={270} />);
  const footer = screen.getByTestId("footer");
  fireEvent.click(screen.getByText("Send"));
  expect(footer).toHaveAttribute("data-settings-layout", "bars");
  fireEvent.click(screen.getByText("Stop"));
  expect(footer).toHaveAttribute("data-settings-layout", "full");
});

it("retains the focused setting until focus moves", () => {
  const view = render(<Composer width={270} />);
  const footer = screen.getByTestId("footer");
  screen.getByRole("button", { name: "Reasoning" }).focus();
  view.rerender(<Composer width={40} />);
  expect(footer).toHaveAttribute("data-settings-layout", "bars");
  screen.getByRole("button", { name: "Model" }).focus();
  view.rerender(<Composer width={40} />);
  expect(footer).toHaveAttribute("data-settings-layout", "model");
  screen.getByRole("button", { name: "Send" }).focus();
  view.rerender(<Composer width={40} />);
  expect(footer).toHaveAttribute("data-settings-layout", "actions");
});
