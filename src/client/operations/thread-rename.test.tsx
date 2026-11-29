// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizedApplicationThreadSummary } from "../../shared/index.js";
import { ApiError } from "../api/ApiClient.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { ThreadRenameEditor, ThreadRenameLocationContext, useThreadRename } from "./thread-rename.js";

afterEach(cleanup);

const initial = {
  id: "target",
  title: { text: "Original" },
  threadRevision: 2,
};
const latest = {
  ...initial,
  title: { text: "Concurrent title" },
  threadRevision: 9,
};
function fixture() {
  const renameThread = vi
    .fn<ApplicationClientStore["renameThread"]>()
    .mockImplementation(async (_id, _title, mutationId) => ({
      status: "accepted",
      operationId: mutationId,
    }));
  return {
    store: { renameThread } as unknown as ApplicationClientStore,
    renameThread,
  };
}
function Editor({
  thread = initial,
  store,
  surface = "sidebar",
}: {
  thread?: Pick<
    NormalizedApplicationThreadSummary,
    "id" | "title" | "threadRevision"
  >;
  store: ApplicationClientStore;
  surface?: string;
}) {
  const rename = useThreadRename(store, thread, surface);
  return rename.edit ? (
    <ThreadRenameEditor
      rename={rename}
      className="editor"
      onKeyboardFinish={() => undefined}
    />
  ) : (
    <button onClick={rename.begin}>Rename {surface}</button>
  );
}
function input() {
  return screen.getByRole("textbox", { name: "Thread title" });
}
function submit() {
  fireEvent.submit(input().closest("form")!);
}

describe("thread rename outcomes", () => {
  it("opens the editor and its modal only in the initiating copy of a sidebar row", async () => {
    const { store, renameThread } = fixture();
    renameThread.mockRejectedValueOnce(new TypeError("Connection lost"));
    render(<>
      <ThreadRenameLocationContext.Provider value="desktop-sidebar"><Editor store={store} /></ThreadRenameLocationContext.Provider>
      <ThreadRenameLocationContext.Provider value="drawer"><Editor store={store} /></ThreadRenameLocationContext.Provider>
    </>);
    fireEvent.click(screen.getAllByText("Rename sidebar")[1]!);
    fireEvent.change(input(), { target: { value: "From the drawer" } });
    submit();
    const dialog = await screen.findByRole("dialog", { name: "Rename not confirmed" });
    expect(screen.getAllByRole("dialog", { hidden: true })).toEqual([dialog]);
    expect(dialog).toHaveAccessibleDescription("From the drawer");
  });

  it.each(["drawer", "workbench"] as const)(
    "shows late feedback when the originating %s remounts and keeps explicit dismissal across another remount",
    async (location) => {
      const { store, renameThread } = fixture();
      let loseReply!: (error: Error) => void;
      renameThread.mockImplementationOnce(() => new Promise((_resolve, reject) => { loseReply = reject; }));
      const editor = (thread: typeof initial) => (
        <ThreadRenameLocationContext.Provider value={location}>
          <Editor store={store} thread={thread} surface={location === "drawer" ? "row" : "header"} />
        </ThreadRenameLocationContext.Provider>
      );
      const view = render(editor(initial));
      fireEvent.click(screen.getByRole("button", { name: /Rename/ }));
      fireEvent.change(input(), { target: { value: "Pending title" } });
      fireEvent.blur(input());
      view.unmount();
      const otherThread = render(editor({ ...initial, id: "different" }));
      await act(async () => loseReply(new TypeError("Connection lost")));
      expect(screen.queryByRole("dialog")).toBeNull();
      otherThread.unmount();
      const returned = render(editor(latest));
      const dialog = await screen.findByRole("dialog", { name: "Rename not confirmed" });
      expect(dialog).toHaveAccessibleDescription("Pending title");
      fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" }));
      returned.unmount();
      render(editor(latest));
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /Rename/ }));
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Check rename status" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(renameThread.mock.calls).toHaveLength(2);
      expect(renameThread.mock.calls[1]).toEqual(renameThread.mock.calls[0]);
    },
  );

  it.each(["recovery", "different operation", "lost reply"])(
    "submits quietly, coalesces Enter/blur and checks the same request after %s and remount",
    async (failure) => {
      const { store, renameThread } = fixture();
      let settle!: () => void;
      renameThread.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          settle = resolve;
        });
        if (failure === "lost reply") throw new TypeError("Failed to fetch");
        if (failure === "recovery")
          return {
            status: "recovery_required",
            retryable: true,
            diagnostic: "Recheck",
          };
        return { status: "accepted", operationId: "another-operation" };
      });
      const view = render(<Editor store={store} surface="header" />);
      fireEvent.click(screen.getByText("Rename header"));
      fireEvent.change(input(), { target: { value: "Proposal" } });
      view.rerender(<Editor store={store} thread={latest} surface="header" />);
      submit();
      fireEvent.blur(input());
      submit();
      expect(input()).toHaveAttribute("readonly");
      expect(input()).toHaveAttribute("aria-busy", "true");
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(renameThread).toHaveBeenCalledExactlyOnceWith(
        initial.id,
        "Proposal",
        expect.any(String),
      );
      view.unmount();
      settle();
      render(<Editor store={store} thread={latest} />);
      fireEvent.click(screen.getByText("Rename sidebar"));
      const dialog = await screen.findByRole("dialog", { name: "Rename not confirmed" });
      expect(dialog).toHaveAccessibleDescription("Proposal");
      fireEvent.click(within(dialog).getByRole("button", { name: "Check rename status" }));
      await waitFor(() => expect(screen.getByText("Rename sidebar")).toBeVisible());
      expect(renameThread.mock.calls).toHaveLength(2);
      expect(renameThread.mock.calls[1]).toEqual(renameThread.mock.calls[0]);
    },
  );

  it("dismisses an uncertain editor and an in-flight check without forgetting or superseding the submitted title", async () => {
    const { store, renameThread } = fixture();
    const unknown = {
      status: "recovery_required" as const,
      retryable: false,
      diagnostic: "Not confirmed",
    };
    let finishCheck!: () => void;
    renameThread
      .mockResolvedValueOnce(unknown)
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finishCheck = resolve;
        });
        return unknown;
      });
    const view = render(<Editor store={store} />);
    fireEvent.click(screen.getByText("Rename sidebar"));
    fireEvent.change(input(), { target: { value: "My title" } });
    submit();
    const dialog = await screen.findByRole("dialog", { name: "Rename not confirmed" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByText("Rename sidebar")).toBeEnabled();
    expect(screen.queryByRole("textbox")).toBeNull();
    view.rerender(<Editor store={store} thread={latest} />);
    fireEvent.click(screen.getByText("Rename sidebar"));
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription("My title");
    const check = screen.getByRole("button", { name: "Check rename status" });
    fireEvent.click(check);
    expect(check).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Not confirmed");
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    finishCheck();
    view.rerender(<Editor store={store} thread={latest} surface="header" />);
    fireEvent.click(screen.getByText("Rename header"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Check rename status" }),
    );
    await waitFor(() => expect(screen.getByText("Rename header")).toBeVisible());
    const first = renameThread.mock.calls[0];
    expect(first).toEqual([
      initial.id,
      "My title",
      expect.any(String),
    ]);
    expect(renameThread.mock.calls).toEqual([first, first, first]);
    fireEvent.click(screen.getByText("Rename header"));
    expect(input()).not.toHaveAttribute("readonly");
    expect(input()).toHaveValue(latest.title.text);
  });

  it("opens the rejected proposal for editing and sends the new attempt with a fresh ID", async () => {
    const { store, renameThread } = fixture();
    renameThread.mockRejectedValueOnce(
      new ApiError(400, "invalid_request", "Title rejected.", false),
    );
    const view = render(<Editor store={store} />);
    fireEvent.click(screen.getByText("Rename sidebar"));
    fireEvent.change(input(), { target: { value: "Proposal" } });
    view.rerender(<Editor store={store} thread={latest} />);
    submit();
    const dialog = await screen.findByRole("dialog", { name: "Could not rename thread" });
    expect(dialog).toHaveAccessibleDescription("Proposal");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Title rejected.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Edit again" }));
    expect(input()).toHaveValue("Proposal");
    expect(input()).not.toHaveAttribute("readonly");
    submit();
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(renameThread.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [initial.id, "Proposal"],
      [initial.id, "Proposal"],
    ]);
    expect(renameThread.mock.calls[1]![2]).not.toBe(renameThread.mock.calls[0]![2]);
  });

  it("isolates an unresolved title from a second connection with the same thread id", async () => {
    const first = fixture();
    const second = fixture();
    first.renameThread.mockRejectedValueOnce(new TypeError("Connection lost"));
    const view = render(<Editor store={first.store} />);
    fireEvent.click(screen.getByText("Rename sidebar"));
    fireEvent.change(input(), {
      target: { value: "Pending on first connection" },
    });
    submit();
    await screen.findByRole("alert");
    view.rerender(<Editor store={second.store} />);
    fireEvent.click(screen.getByText("Rename sidebar"));
    expect(input()).toHaveValue(initial.title.text);
    expect(input()).not.toHaveAttribute("readonly");
  });
});
