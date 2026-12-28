// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useComposerSettingsFit } from "./use-composer-settings-fit.js";

beforeEach(() => {
  vi.stubGlobal("innerWidth", 820);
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
    const width = widths[layout ?? "full"]!;
    return this.matches('[data-settings-measuring][data-options-layout="inline"]') ? width + 140 : width;
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function resizeWindow(width: number, height = window.innerHeight) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
  fireEvent(window, new Event("resize"));
}

function Composer({ width, toolAccess = false, skillDisabled = false }: {
  width: number;
  toolAccess?: boolean;
  skillDisabled?: boolean;
}) {
  const { footerRef, optionsLayout } = useComposerSettingsFit();
  const [busy, setBusy] = useState(false);
  return (
    <>
      {optionsLayout !== "inline" && <button aria-controls="test-options">Composer options</button>}
      <div ref={footerRef} data-testid="footer" data-options-layout={optionsLayout} data-available-width={width - (busy ? 50 : 0)}>
        <div className="composer-options-actions" id="test-options">
          <button className="skill-button" disabled={skillDisabled}>Choose skill</button>
        </div>
        <div className="composer-options-settings" />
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
    </>
  );
}

it("skips height-only resizes but remeasures a fixed-width footer when the viewport width changes", () => {
  render(<Composer width={270} />);
  const bounds = vi.mocked(screen.getByTestId("footer").getBoundingClientRect);
  bounds.mockClear();
  resizeWindow(820, 420);
  resizeWindow(820, 844);
  expect(bounds).not.toHaveBeenCalled();

  resizeWindow(819, 844);
  expect(bounds).toHaveBeenCalled();
  bounds.mockClear();
  resizeWindow(819, 420);
  expect(bounds).not.toHaveBeenCalled();
});

it("drops reasoning text, reasoning, and model in order and restores them as space returns", () => {
  const view = render(<Composer width={270} />);
  const footer = screen.getByTestId("footer");
  expect(footer).toHaveAttribute("data-settings-layout", "full");
  for (const [width, layout] of [
    [220, "bars"], [170, "model"], [40, "actions"],
    [170, "model"], [220, "bars"], [270, "full"],
  ] as const) {
    view.rerender(<Composer width={width} />);
    resizeWindow(width);
    expect(footer).toHaveAttribute("data-settings-layout", layout);
  }
  expect(footer).not.toHaveAttribute("data-settings-measuring");
});

it("reveals compact options after resizing an active control and resets when the row fits again", async () => {
  const view = render(<Composer width={410} />);
  const footer = screen.getByTestId("footer");
  expect(footer).toHaveAttribute("data-options-layout", "inline");
  const skill = screen.getByRole("button", { name: "Choose skill" });
  skill.focus();
  view.rerender(<Composer width={270} />);
  resizeWindow(270);
  expect(footer).toHaveAttribute("data-options-layout", "compact-revealed");
  expect(skill).toHaveFocus();
  const send = screen.getByRole("button", { name: "Send" });
  const bounds = vi.mocked(footer.getBoundingClientRect);
  bounds.mockClear();
  send.focus();
  await waitFor(() => expect(bounds).toHaveBeenCalled());
  expect(footer).toHaveAttribute("data-options-layout", "compact-revealed");
  view.rerender(<Composer width={410} />);
  resizeWindow(410);
  expect(footer).toHaveAttribute("data-options-layout", "inline");
  view.rerender(<Composer width={270} />);
  resizeWindow(270);
  expect(footer).toHaveAttribute("data-options-layout", "compact");
});

it("hands disclosure focus to an enabled control when Skills is unavailable", () => {
  const view = render(<Composer width={270} skillDisabled />);
  const model = screen.getByRole("button", { name: "Model" });
  vi.spyOn(model, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  screen.getByRole("button", { name: "Composer options" }).focus();
  view.rerender(<Composer width={410} skillDisabled />);
  resizeWindow(410);
  expect(model).toHaveFocus();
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
  resizeWindow(270);
  expect(footer).toHaveAttribute("data-settings-layout", "model-reasoning");
  view.rerender(<Composer width={220} toolAccess />);
  resizeWindow(220);
  expect(footer).toHaveAttribute("data-settings-layout", "bars");
});

it("retains the focused setting until focus moves", async () => {
  const view = render(<Composer width={270} />);
  const footer = screen.getByTestId("footer");
  screen.getByRole("button", { name: "Reasoning" }).focus();
  view.rerender(<Composer width={40} />);
  resizeWindow(40);
  expect(footer).toHaveAttribute("data-settings-layout", "bars");
  screen.getByRole("button", { name: "Model" }).focus();
  await waitFor(() => expect(footer).toHaveAttribute("data-settings-layout", "model"));
  screen.getByRole("button", { name: "Send" }).focus();
  await waitFor(() => expect(footer).toHaveAttribute("data-settings-layout", "actions"));
});
