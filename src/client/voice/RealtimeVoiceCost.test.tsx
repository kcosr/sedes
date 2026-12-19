// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RealtimeVoiceCost } from "./RealtimeVoiceCost.js";
import { elapsedCallTime, estimateVoiceCost } from "./realtime-voice-cost.js";

const start = { activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0, phase: "audio", sampledAt: 0 } as const;
const badge = () => screen.getByRole("button", { name: /^Estimated voice cost/ });
const advance = (milliseconds: number) => act(() => vi.advanceTimersByTime(milliseconds));

describe("connected voice cost", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("rounds the combined cost once and carries partial cents between phases", () => {
    const paused = { ...start, activeMilliseconds: 8_000, phase: "standby", sampledAt: 8_000 } as const;
    expect(elapsedCallTime(paused, 7_999)).toEqual({ activeMilliseconds: 8_000, standbyMilliseconds: 0, videoMilliseconds: 0 });
    expect(estimateVoiceCost(paused, paused.phase)).toEqual({ amount: "$0.01", nextChangeMilliseconds: 25_000 });
    const resume = elapsedCallTime(paused, 33_000);
    expect(estimateVoiceCost(resume, "audio")).toEqual({ amount: "$0.02", nextChangeMilliseconds: 12_000 });
    expect(estimateVoiceCost({ activeMilliseconds: 5_999, standbyMilliseconds: 2, videoMilliseconds: 0 }, "standby"))
      .toEqual({ amount: "$0.00", nextChangeMilliseconds: 1 });
  });

  it("schedules only the next rounded cent while closed and reschedules at a rate change", () => {
    const view = render(<RealtimeVoiceCost clock={start} visible />);
    expect(badge()).toHaveTextContent("$0.00");
    const next = () => act(() => vi.advanceTimersToNextTimer());
    next();
    expect(performance.now()).toBe(6_000);
    expect(badge()).toHaveTextContent("$0.01");
    next();
    expect(performance.now()).toBe(18_000);
    expect(badge()).toHaveTextContent("$0.02");
    advance(2_000);
    view.rerender(<RealtimeVoiceCost clock={{ ...start, activeMilliseconds: 20_000, sampledAt: 20_000, phase: "standby" }} visible />);
    next();
    expect(performance.now()).toBe(45_000);
    expect(badge()).toHaveTextContent("$0.03");
    next();
    expect(performance.now()).toBe(75_000);
    expect(badge()).toHaveTextContent("$0.04");
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("changes cents at the combined video rate and keeps the fraction when sharing stops", () => {
    const sharing = { ...start, phase: "video" } as const;
    const view = render(<RealtimeVoiceCost clock={sharing} visible />);
    act(() => vi.advanceTimersToNextTimer());
    expect(performance.now()).toBe(4_286);
    expect(badge()).toHaveTextContent("$0.01");
    act(() => vi.advanceTimersToNextTimer());
    expect(performance.now()).toBe(12_858);
    expect(badge()).toHaveTextContent("$0.02");
    view.rerender(<RealtimeVoiceCost clock={{ ...elapsedCallTime(sharing, 12_858), sampledAt: 12_858, phase: "audio" }} visible />);
    act(() => vi.advanceTimersToNextTimer());
    expect(performance.now()).toBe(24_857);
    expect(badge()).toHaveTextContent("$0.03");
  });

  it("shows video as part of active time and stops advancing it on standby and audio-only resume", () => {
    const sharing = { ...start, phase: "video", activeMilliseconds: 600_000, videoMilliseconds: 120_000 } as const;
    const view = render(<RealtimeVoiceCost clock={sharing} visible />);
    expect(badge()).toHaveTextContent("$0.54");
    fireEvent.click(badge());
    const details = within(screen.getByRole("dialog", { name: "Estimated voice cost" }));
    expect(details.getByText("10:00 connected")).toBeVisible();
    expect(details.getByText("02:00")).toBeVisible();
    expect(details.getByText("+2¢/min")).toBeVisible();
    advance(60_000);
    expect(details.getByText("03:00")).toBeVisible();
    expect(badge()).toHaveTextContent("$0.61");
    const paused = { ...elapsedCallTime(sharing, 60_000), phase: "standby", sampledAt: 60_000 } as const;
    view.rerender(<RealtimeVoiceCost clock={paused} visible />);
    advance(60_000);
    expect(details.getByText("03:00")).toBeVisible();
    expect(badge()).toHaveTextContent("$0.63");
    view.rerender(<RealtimeVoiceCost clock={{ ...elapsedCallTime(paused, 120_000), phase: "audio", sampledAt: 120_000 }} visible />);
    advance(60_000);
    expect(details.getByText("03:00")).toBeVisible();
    expect(badge()).toHaveTextContent("$0.68");
  });

  it.each(["badge", "details", "elsewhere"])("restores focus only when it would be lost on hangup (focus on %s)", focus => {
    const tile = createRef<HTMLButtonElement>();
    const controls = (connected: boolean) => <>
      <button ref={tile}>Voice</button>
      <button>Other</button>
      {connected && <RealtimeVoiceCost clock={start} visible fallbackFocus={tile} />}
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
    const view = render(<RealtimeVoiceCost clock={clock} visible />);
    advance(1_000);
    fireEvent.click(badge());
    const details = within(screen.getByRole("dialog", { name: "Estimated voice cost" }));
    expect(details.getByText("01:00:00 connected")).toBeVisible();
    advance(1_000);
    expect(details.getByText("01:00:01 connected")).toBeVisible();
    view.rerender(<RealtimeVoiceCost clock={clock} visible={false} />);
    advance(60_000);
    expect(details.getByText("01:00:01 connected")).toBeInTheDocument();
    view.rerender(<RealtimeVoiceCost clock={clock} visible />);
    expect(details.getByText("01:01:01 connected")).toBeVisible();
    expect(details.getByText("$3.05")).toBeVisible();
    expect(badge()).toHaveTextContent("$3.05");
  });
});
