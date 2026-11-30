// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NormalizedApplicationThreadSummary } from "../../../shared/protocol/application.js";
import type { ThreadReplyViewPreference } from "../../../shared/protocol/conversation.js";
import { ApiClient, ApiError } from "../../api/ApiClient.js";
import { ComposerReplyViewControl } from "./ThreadReplyViewMenu.js";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Composer reply view", () => {
  it("waits for the revisioned change and follows a newer thread snapshot", async () => {
    const user = userEvent.setup();
    const store = { api: new ApiClient() };
    let resolve!: (value: ThreadReplyViewPreference) => void;
    const result = new Promise<ThreadReplyViewPreference>(settle => { resolve = settle; });
    const save = vi.spyOn(store.api, "setThreadReplyViewPreference").mockReturnValue(result);
    const { rerender } = render(<ComposerReplyViewControl threadId="thread-1" store={store}
      preference={{ view: "default", revision: 4 }} />);

    const trigger = screen.getByRole("button", { name: "Reply view" });
    expect(trigger).toHaveAccessibleDescription("Default");
    await user.click(trigger);
    const menu = within(await screen.findByRole("menu", { name: "Reply view" }));
    expect(menu.getByRole("menuitemradio", { name: "Use default" })).toBeChecked();
    await user.click(menu.getByRole("menuitemradio", { name: "Summary" }));
    expect(save).toHaveBeenCalledWith("thread-1", { view: "summary", expectedRevision: 4 });
    expect(menu.getByRole("menuitemradio", { name: "Full" })).toHaveAttribute("aria-disabled", "true");
    expect(trigger).toHaveTextContent("Default");

    await act(async () => resolve({ view: "summary", revision: 5 }));
    expect(menu.getByRole("menuitemradio", { name: "Summary" })).toBeChecked();
    expect(trigger).toHaveTextContent("Summary");
    await user.keyboard("{Escape}");
    expect(trigger).toHaveFocus();

    rerender(<ComposerReplyViewControl threadId="thread-1" store={store}
      preference={{ view: "full", revision: 6 }} />);
    expect(trigger).toHaveAccessibleDescription("Full");
  });

  it("refreshes a conflicting revision and lets the menu retry", async () => {
    const user = userEvent.setup();
    const store = { api: new ApiClient() };
    const save = vi.spyOn(store.api, "setThreadReplyViewPreference")
      .mockRejectedValueOnce(new ApiError(409, "conflict", "Reply view changed on another client.", false))
      .mockResolvedValueOnce({ view: "summary", revision: 8 });
    const read = vi.spyOn(store.api, "readThreadSummary").mockResolvedValue({
      replyViewPreference: { view: "full", revision: 7 },
    } as NormalizedApplicationThreadSummary);
    render(<ComposerReplyViewControl threadId="thread-1" store={store} />);

    await user.click(screen.getByRole("button", { name: "Reply view" }));
    const menu = within(await screen.findByRole("menu", { name: "Reply view" }));
    const summary = menu.getByRole("menuitemradio", { name: "Summary" });
    await user.click(summary);
    expect(await menu.findByRole("alert")).toHaveTextContent("Reply view changed on another client.");
    expect(read).toHaveBeenCalledWith("thread-1");
    expect(menu.getByRole("menuitemradio", { name: "Full" })).toBeChecked();

    await user.click(summary);
    expect(save).toHaveBeenLastCalledWith("thread-1", { view: "summary", expectedRevision: 7 });
    expect(summary).toBeChecked();
  });
});
