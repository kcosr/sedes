// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RealtimeVoiceCost } from "./RealtimeVoiceCost.js";
import { elapsedCallTime, estimateVoiceCost } from "./realtime-voice-cost.js";

const start = { activeMilliseconds: 0, standbyMilliseconds: 0, sampledAt: 0 };
const badge = () => screen.getByRole("button", { name: /^Estimated voice cost/ });
const advance = (milliseconds: number) => act(() => vi.advanceTimersByTime(milliseconds));

describe("connected voice cost", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("rounds the combined cost once and carries partial cents between phases", () => {
    const paused = { ...start, activeMilliseconds: 8_000, sampledAt: 8_000 };
    expect(elapsedCallTime(paused, true, 7_999)).toEqual({ activeMilliseconds: 8_000, standbyMilliseconds: 0 });
    expect(estimateVoiceCost(paused, true)).toEqual({ amount: "$0.01", nextChangeMilliseconds: 25_000 });
    const resume = elapsedCallTime(paused, true, 33_000);
    expect(estimateVoiceCost(resume, false)).toEqual({ amount: "$0.02", nextChangeMilliseconds: 12_000 });
    expect(estimateVoiceCost({ activeMilliseconds: 5_999, standbyMilliseconds: 2 }, true))
      .toEqual({ amount: "$0.00", nextChangeMilliseconds: 1 });
  });

  it("schedules only the next rounded cent while closed and reschedules at a rate change", () => {
    const view = render(<RealtimeVoiceCost clock={start} standby={false} visible />);
    expect(badge()).toHaveTextContent("$0.00");
    const next = () => act(() => vi.advanceTimersToNextTimer());
    next();
    expect(performance.now()).toBe(6_000);
    expect(badge()).toHaveTextContent("$0.01");
    next();
    expect(performance.now()).toBe(18_000);
    expect(badge()).toHaveTextContent("$0.02");
    advance(2_000);
    view.rerender(<RealtimeVoiceCost clock={{ ...start, activeMilliseconds: 20_000, sampledAt: 20_000 }} standby visible />);
    next();
    expect(performance.now()).toBe(45_000);
    expect(badge()).toHaveTextContent("$0.03");
    next();
    expect(performance.now()).toBe(75_000);
    expect(badge()).toHaveTextContent("$0.04");
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["badge", "details", "elsewhere"])("restores focus only when it would be lost on hangup (focus on %s)", focus => {
    const tile = createRef<HTMLButtonElement>();
    const controls = (connected: boolean) => <>
      <button ref={tile}>Voice</button>
      <button>Other</button>
      {connected && <RealtimeVoiceCost clock={start} standby={false} visible fallbackFocus={tile} />}
    </>;
    const view = render(controls(true));
    const other = screen.getByRole("button", { name: "Other" });
    if (focus === "details") {
      fireEvent.click(badge());
      screen.getByRole("button", { name: "Close cost details" }).focus();
    } else if (focus === "badge") badge().focus();
    else other.focus();
    view.rerender(controls(false));
    expect(focus === "elsewhere" ? other : tile.current).toHaveFocus();
  });

  it("refreshes on open and foreground return, ticking seconds only in the visible breakdown", () => {
    const clock = { ...start, activeMilliseconds: 3_599_000 };
    const view = render(<RealtimeVoiceCost clock={clock} standby={false} visible />);
    advance(1_000);
    fireEvent.click(badge());
    const details = within(screen.getByRole("dialog", { name: "Estimated voice cost" }));
    expect(details.getByText("01:00:00 connected")).toBeVisible();
    advance(1_000);
    expect(details.getByText("01:00:01 connected")).toBeVisible();
    view.rerender(<RealtimeVoiceCost clock={clock} standby={false} visible={false} />);
    advance(60_000);
    expect(details.getByText("01:00:01 connected")).toBeInTheDocument();
    view.rerender(<RealtimeVoiceCost clock={clock} standby={false} visible />);
    expect(details.getByText("01:01:01 connected")).toBeVisible();
    expect(details.getByText("$3.05")).toBeVisible();
    expect(badge()).toHaveTextContent("$3.05");
  });
});
