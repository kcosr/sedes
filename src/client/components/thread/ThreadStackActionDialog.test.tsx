// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bulkInventoryActionApplies, type BulkInventoryAction, type BulkInventoryImpact } from "../../../shared/index.js";
import { ThreadStackActionDialog } from "./ThreadStackActionDialog.js";

afterEach(cleanup);

function makeImpact(action: BulkInventoryAction = "archive"): BulkInventoryImpact {
  const targets: BulkInventoryImpact["targets"] = [
    { threadId: "thread-1", expectedRevision: 1, inventoryState: "active" },
    { threadId: "thread-2", expectedRevision: 2, inventoryState: "parked" },
    { threadId: "thread-3", expectedRevision: 3, inventoryState: "settled" },
  ];
  const affectedCount = targets.filter(({ inventoryState }) => bulkInventoryActionApplies(action, inventoryState)).length;
  return {
    action,
    targets,
    targetCount: targets.length,
    affectedCount,
    unchangedCount: targets.length - affectedCount,
    pendingQuestionCount: 0,
    stashedPromptCount: 0,
    available: true,
    blockers: { items: [], total: 0, omitted: 0 },
    openTasks: {
      snapshot: "a".repeat(64),
      items: [
        { id: "task-1", title: "Check the release", threadId: "thread-1" },
      ],
      total: 2,
      omitted: 1,
    },
  };
}

function props() {
  return {
    open: true,
    onOpenChange: vi.fn(),
    label: "Release",
    action: "archive" as const,
    impact: makeImpact(),
    loading: false,
    pending: false,
    requestLocked: false,
    error: "",
    onReload: vi.fn(),
    onConfirm: vi.fn(),
    threadTitleFor: (id: string) =>
      id === "thread-1" ? "Release thread" : undefined,
  };
}

describe("ThreadStackActionDialog", () => {
  it("lists affected tasks and offers completion for Archive", async () => {
    const initial = props();
    render(<ThreadStackActionDialog {...initial} />);
    expect(
      screen.getByRole("dialog", { name: "Archive threads in Release" }),
    ).toHaveAccessibleDescription("Archive 3 threads. 0 of 3 unchanged.");
    const tasks = screen.getByRole("region", {
      name: "2 open tasks affected by this archive",
    });
    expect(within(tasks).getByText("Check the release")).toBeVisible();
    expect(within(tasks).getByText("Release thread")).toHaveAttribute(
      "title",
      "Owned by thread thread-1",
    );
    expect(within(tasks).getByText("1 more task not shown")).toBeVisible();
    expect(screen.getByRole("radio", { name: "To project" })).toBeChecked();
    await userEvent.click(
      screen.getByRole("radio", { name: "Complete all" }),
    );
    expect(screen.getByRole("note")).toHaveTextContent(
      "All open tasks on the threads you archive, including those not shown, will be marked completed",
    );
    await userEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(initial.onConfirm).toHaveBeenCalledWith({
      openTaskDisposition: "complete",
    });
  });

  it("keeps completion locked for an exact retry and shows refreshed tasks after reload", async () => {
    const initial = props();
    const { rerender } = render(<ThreadStackActionDialog {...initial} />);
    await userEvent.click(screen.getByRole("radio", { name: "Complete all" }));
    await userEvent.click(screen.getByRole("button", { name: "Archive" }));
    rerender(
      <ThreadStackActionDialog
        {...initial}
        requestLocked
        error="The archive response was lost."
      />,
    );
    expect(screen.getByRole("radio", { name: "Complete all" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Complete all" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Refresh impact" })).toBeNull();
    expect(initial.onReload).not.toHaveBeenCalled();
    const refreshed = makeImpact();
    refreshed.openTasks.items = [
      { id: "task-2", title: "Review deployment", threadId: "thread-2" },
    ];
    refreshed.openTasks.snapshot = "b".repeat(64);
    rerender(<ThreadStackActionDialog {...initial} impact={refreshed} />);
    expect(screen.queryByText("Check the release")).not.toBeInTheDocument();
    expect(screen.getByText("Review deployment")).toBeVisible();
    expect(within(screen.getByRole("region", { name: /open task/ })).getByText("Thread thread-2")).toBeVisible();
    expect(screen.getByRole("radio", { name: "Complete all" })).toBeEnabled();
    expect(initial.onConfirm).toHaveBeenCalledTimes(1);
  });

  it("previews the transitions and identifies the member blocking the entire stack", async () => {
    const initial = props();
    const impact = makeImpact("settle");
    const names: Record<string, string> = {
      "thread-1": "Release preparation", "thread-2": "Review comments", "thread-3": "Earlier release",
    };
    render(<ThreadStackActionDialog {...initial} action="settle" threadTitleFor={id => names[id]}
      impact={{ ...impact, available: false, blockers: {
        total: 1, omitted: 0, items: [{ threadId: "thread-1", reason: "active" }],
      } }} />);
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription("Settle 2 threads. 1 of 3 unchanged.");
    const rows = within(screen.getByRole("list", { name: "Affected threads" })).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Release preparation");
    expect(rows[0]).toHaveTextContent("Active → Settled");
    expect(rows[1]).toHaveTextContent("Review comments");
    expect(rows[1]).toHaveTextContent("Parked → Settled");
    expect(screen.getByRole("status")).toHaveTextContent("Release preparation has outstanding work.");
    expect(screen.getByRole("button", { name: "Settle" })).toBeDisabled();
  });

  it("expands a large preview in the reviewed order", async () => {
    const initial = props();
    const targets = Array.from({ length: 10 }, (_, i) => ({
      threadId: `item-${i}`, expectedRevision: 3, inventoryState: "settled" as const,
    }));
    render(<ThreadStackActionDialog {...initial} action="unsettle"
      impact={{ ...initial.impact, action: "unsettle", targets, affectedCount: 10, targetCount: 10 }}
      threadTitleFor={id => id} />);
    const list = screen.getByRole("list", { name: "Affected threads" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(6);
    await userEvent.click(screen.getByRole("button", { name: "Show 4 more threads" }));
    expect(within(list).getAllByRole("listitem").at(-1)).toHaveTextContent("item-9");
    expect(within(list).getAllByRole("listitem").at(-1)).toHaveTextContent("Settled → Active");
  });

  it.each([
    { action: "park", progress: "Parking…" },
    { action: "unpark", progress: "Unparking…" },
    { action: "archive", progress: "Archiving…" },
    { action: "settle", progress: "Settling…" },
    { action: "unsettle", progress: "Unsettling…" },
  ] as const)("names the pending action: $progress", ({ action, progress }) => {
    const initial = props();
    render(
      <ThreadStackActionDialog
        {...initial}
        action={action}
        impact={makeImpact(action)}
        pending
      />,
    );
    expect(screen.getByRole("button", { name: progress })).toBeDisabled();
  });

  it.each([
    { action: "park", label: "Park" },
    { action: "unpark", label: "Unpark" },
    { action: "settle", label: "Settle" },
    { action: "unsettle", label: "Unsettle" },
  ] as const)("does not offer task changes for $label", async ({ action, label }) => {
    const initial = props();
    render(
      <ThreadStackActionDialog
        {...initial}
        action={action}
        impact={makeImpact(action)}
      />,
    );
    expect(
      screen.getByRole("dialog", { name: `${label} threads in Release` }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: label })).toBeEnabled();
    expect(
      screen.queryByRole("radiogroup", { name: "Open task handling" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Check the release")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: label }));
    expect(initial.onConfirm).toHaveBeenCalledWith({});
  });

  it.each(["park", "unpark", "archive"] as const)(
    "applies the task limit only to archive when the action is %s",
    (action) => {
      const initial = props();
      render(
        <ThreadStackActionDialog
          {...initial}
          action={action}
          impact={{
            ...makeImpact(action),
            openTasks: { snapshot: "a".repeat(64), items: [], total: 10_001, omitted: 10_001 },
            available: action !== "archive",
          }}
        />,
      );
      const warning = screen.queryByText(/too many open tasks/);
      if (action === "archive") {
        expect(warning).toBeVisible();
        expect(screen.getByRole("button", { name: "Archive" })).toBeDisabled();
      } else {
        expect(warning).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: action === "park" ? "Park" : "Unpark" })).toBeEnabled();
      }
    },
  );
});
