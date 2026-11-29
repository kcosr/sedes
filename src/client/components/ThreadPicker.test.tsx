// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizedApplicationThreadSummary } from "../../../tests/support/normalized-thread-snapshot.js";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { voiceDestinationChoices } from "../voice/voice-destination-choices.js";
import { ThreadPicker } from "./ThreadPicker.js";

const threads = [
  normalizedApplicationThreadSummary({ id: "review", title: { text: "Release review" }, workspaceId: "local", runState: "running" }),
  normalizedApplicationThreadSummary({ id: "deploy", title: { text: "Deployment checklist" }, workspaceId: "remote" }),
];
const locations = new Map([
  ["local", { project: "Sedes", environment: "Local" }],
  ["remote", { project: "Infrastructure", environment: "Build farm" }],
]);

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function AnchoredPicker({ onSelect }: { onSelect: (thread: NormalizedApplicationThreadSummary) => void }) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <><button ref={anchorRef} onClick={() => setOpen(value => !value)}>Choose target</button>
    <ThreadPicker open={open} onOpenChange={setOpen} onSelect={onSelect} presentation="popover" anchorRef={anchorRef} triggerRef={anchorRef}
      choicesForSearch={search => voiceDestinationChoices(threads, { search, defaultThreadId: "deploy", viewedThreadId: "review", locations })}
      locations={locations} selectedThreadId="review" /></>;
}

describe("ThreadPicker focus", () => {
  it("opens for mobile browsing and searches only after the input is tapped", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onOpenChange = vi.fn();
    render(<ThreadPicker threads={threads} open onOpenChange={onOpenChange} onSelect={onSelect} />);
    const search = screen.getByRole("searchbox", { name: "Search threads" });
    const dialog = screen.getByRole("dialog", { name: "Choose target thread" });
    await waitFor(() => expect(dialog).toHaveFocus());
    expect(dialog).toHaveAttribute("data-layout", "sheet");
    expect(search).not.toHaveFocus();
    await user.click(search);
    expect(search).toHaveFocus();
    await user.type(search, "deployment");
    expect(screen.queryByRole("button", { name: "Release review" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Deployment checklist" }));
    expect(onSelect).toHaveBeenCalledWith(threads[1]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps mobile search reachable with the keyboard from the focused dialog", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    const user = userEvent.setup();
    render(<ThreadPicker threads={threads} open onOpenChange={vi.fn()} onSelect={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Choose target thread" })).toHaveFocus());
    await user.tab();
    expect(screen.getByRole("searchbox", { name: "Search threads" })).toHaveFocus();
  });

  it("preserves desktop search autofocus", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }));
    render(<ThreadPicker threads={threads} open onOpenChange={vi.fn()} onSelect={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search threads" })).toHaveFocus());
  });

  it("keeps the mobile row chooser anchored, shows its current choice, and returns focus after selection", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<AnchoredPicker onSelect={onSelect} />);
    const trigger = screen.getByRole("button", { name: "Choose target" });
    await user.click(trigger);
    const popup = await screen.findByRole("dialog", { name: "Choose target thread" });
    expect(popup).toHaveAttribute("data-slot", "popover-content");
    expect(screen.queryByTestId("dialog-overlay")).not.toBeInTheDocument();
    await waitFor(() => expect(popup).toHaveFocus());
    const current = screen.getByRole("button", { name: "Release review" });
    expect(current).toHaveAttribute("aria-current", "true");
    expect(current).toHaveAccessibleDescription(/This thread.*Running.*Project: Sedes.*Environment: Local/iu);
    expect(within(current).getByTitle("This thread").querySelector(".lucide-eye")).not.toBeNull();
    expect(current.querySelector('[data-backend-brand="pi"]')).not.toBeNull();
    expect(current.querySelector(".lucide-check")).not.toBeNull();
    const saved = screen.getByRole("button", { name: "Deployment checklist" });
    expect(saved).toHaveAccessibleDescription(/Default thread.*Project: Infrastructure.*Environment: Build farm/u);
    expect(within(saved).getByTitle("Default thread").querySelector(".lucide-house")).not.toBeNull();
    expect(saved).not.toHaveAttribute("aria-current");
    const search = screen.getByRole("searchbox", { name: "Search threads" });
    expect(search).not.toHaveFocus();
    expect(search.closest(".searchable-select-search")).not.toBeNull();
    await user.type(search, "build farm");
    expect(screen.queryByRole("button", { name: "Release review" })).not.toBeInTheDocument();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("button", { name: "Deployment checklist" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith(threads[1]);
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("clears the filter when the anchor closes the picker", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    const user = userEvent.setup();
    render(<AnchoredPicker onSelect={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "Choose target" });
    await user.click(trigger);
    await user.type(await screen.findByRole("searchbox"), "nothing matches");
    expect(screen.getByText("No available threads match.")).toBeVisible();
    await user.click(trigger);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(trigger);
    expect(await screen.findByRole("searchbox")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Deployment checklist" })).toBeVisible();
  });
});
