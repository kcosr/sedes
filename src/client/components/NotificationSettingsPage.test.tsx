import { scriptDelivery } from "../../../tests/support/notification-settings.js";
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
import { navigate } from "../app/router.js";
import type { NotificationSettings } from "../../shared/protocol/notification.js";
import type { ApiClient } from "../api/ApiClient.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { NotificationSettingsStore } from "../stores/NotificationSettingsStore.js";
import { NotificationSettingsPage } from "./NotificationSettingsPage.js";
import { QuickSettings } from "./QuickSettings.js";

const initial: NotificationSettings = {
  enabled: false,
  silenced: true,
  recipientThreadId: null, allowRecipientVoice: false, defaultReplyView: "full",
  scriptPath: "",
  arguments: [],
  timeoutSeconds: 30,
  assistantResultPhases: [],
  delivery: scriptDelivery(["turn.completed"]),
  revision: 0,
};
function fixture(overrides: Partial<NotificationSettings> = {}) {
  let saved = { ...initial, ...overrides };
  const api = {
    readNotificationSettings: vi.fn(async () => saved),
    updateNotificationSettings: vi.fn(
      async ({ expectedRevision: _, ...request }) => {
        saved = { ...saved, ...request, revision: saved.revision + 1 };
        return saved;
      },
    ),
    setNotificationSilenced: vi.fn(async (silenced: boolean) => {
      saved = { ...saved, silenced };
      return saved;
    }),
    testNotification: vi.fn(async () => ({
      success: true,
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "",
      error: null,
    })),
  };
  const store = new NotificationSettingsStore(api as unknown as ApiClient);
  return {
    api,
    store,
    changeElsewhere: () => {
      saved = {
        ...saved,
        scriptPath: "/server/new",
        revision: saved.revision + 1,
      };
    },
  };
}
afterEach(cleanup);
/** The save bar announces a successful save briefly, in place of its state. */
async function expectSaved(): Promise<void> {
  await waitFor(() =>
    expect(document.querySelector('[data-slot="save-bar-status"]')).toHaveTextContent("Saved"),
  );
}
describe("notification settings", () => {
  it("saves the recipient and independent row choices, then clears routing when the recipient is removed", async () => {
    const { store } = fixture();
    const snapshot = { threads: [{ id: "receiver", title: { text: "Summarizer" }, available: true, inventoryState: "active", workspaceId: "ws",
      deliveryPreference: { mode: "queue", revision: 1 } }],
      workspaces: [{ id: "ws", environmentId: "env", projectId: "project" }],
      environments: [{ id: "env", label: { text: "Local" } }], projects: [{ id: "project", name: "Release" }] };
    const appState = { snapshot };
    const app = { subscribe: () => () => {}, getSnapshot: () => appState } as unknown as ApplicationClientStore;
    render(<NotificationSettingsPage store={store} applicationStore={app} />);
    const route = await screen.findByRole("switch", { name: "Send to thread: Turn failed" });
    expect(route).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Choose thread" }));
    fireEvent.click(await screen.findByRole("button", { name: /Summarizer.*Release.*Local.*Queue/ }));
    expect(route).toBeEnabled();
    expect(screen.getByRole("switch", { name: "Send to thread: Summary published" })).toBeDisabled();
    fireEvent.click(route);
    fireEvent.click(screen.getByRole("switch", { name: "Allow voice for the recipient’s reply" }));
    fireEvent.click(screen.getByText("Save notifications"));
    await expectSaved();
    expect(store.getSnapshot().settings).toMatchObject({ recipientThreadId: "receiver", allowRecipientVoice: true,
      delivery: { "turn.failed": { script: false, sendToThread: true }, "turn.completed": { script: true, sendToThread: false } } });
    fireEvent.click(screen.getByRole("button", { name: "Clear recipient" }));
    fireEvent.click(screen.getByText("Save notifications"));
    await waitFor(() => expect(store.getSnapshot().settings?.recipientThreadId).toBeNull());
    expect(Object.values(store.getSnapshot().settings!.delivery).every(entry => !entry.sendToThread)).toBe(true);
  });

  it("saves Main only independently per event and retains it when routing is toggled", async () => {
    const delivery = scriptDelivery(["turn.completed"]);
    delivery["turn.progress"].sendToThread = true;
    delivery["turn.completed"].sendToThread = true;
    const { store } = fixture({ recipientThreadId: "recipient", delivery });
    render(<NotificationSettingsPage store={store} />);
    const completed = await screen.findByRole("switch", { name: "Main only: Turn completed" });
    expect(completed).toHaveAccessibleDescription(/ungrouped threads and each group’s main thread/);
    expect(completed).toBeChecked();
    const save = screen.getByRole("button", { name: "Save notifications" });
    expect(save).toBeDisabled();
    fireEvent.click(completed);
    expect(save).toBeEnabled();
    expect(screen.getByRole("switch", { name: "Main only: Turn progress" })).toBeChecked();
    fireEvent.click(save);
    await expectSaved();
    expect(store.getSnapshot().settings?.delivery).toEqual({
      ...delivery, "turn.completed": { ...delivery["turn.completed"], sendToThreadMainOnly: false },
    });
    const route = screen.getByRole("switch", { name: "Send to thread: Turn completed" });
    fireEvent.click(route);
    expect(screen.queryByRole("switch", { name: "Main only: Turn completed" })).toBeNull();
    fireEvent.click(route);
    expect(screen.getByRole("switch", { name: "Main only: Turn completed" })).not.toBeChecked();
    expect(save).toBeDisabled();
  });

  it("saves literal arguments and selected events, and tests unsaved values while silenced", async () => {
    const { api, store } = fixture();
    render(<NotificationSettingsPage store={store} />);
    const path = await screen.findByLabelText("Server script path");
    fireEvent.change(path, { target: { value: "/usr/local/bin/notify" } });
    fireEvent.change(screen.getByLabelText("Arguments (one per line)"), {
      target: { value: "--channel\nmy alerts\n$(literal)" },
    });
    fireEvent.click(screen.getByLabelText("Enable notifications"));
    fireEvent.click(screen.getByLabelText("Script: Automation started"));
    fireEvent.click(screen.getByText("Send test notification"));
    await screen.findByText("Test notification script completed successfully.");
    expect(api.testNotification).toHaveBeenCalledWith({
      scriptPath: "/usr/local/bin/notify",
      arguments: ["--channel", "my alerts", "$(literal)"],
      timeoutSeconds: 30,
    });
    expect(api.updateNotificationSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Save notifications"));
    await expectSaved();
    expect(api.updateNotificationSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 0,
        enabled: true,
        delivery: scriptDelivery(["turn.completed", "automation.started"]),
      }),
    );
    expect(store.getSnapshot().settings?.silenced).toBe(true);
  });
  it("preserves saved phase choices when script completion delivery is deselected", async () => {
    const { api, store } = fixture();
    render(<NotificationSettingsPage store={store} />);
    await screen.findByRole("group", { name: "Response text" });
    const phases = ["Provisional", "Partial", "Unclassified", "Final"].map(label =>
      screen.getByRole("checkbox", { name: label }) as HTMLButtonElement);
    expect(phases.every(phase => phase.getAttribute("aria-checked") === "false")).toBe(true);
    expect(phases.every(phase => !phase.disabled)).toBe(true);
    // Nothing to save until something changes.
    expect(screen.getByRole("button", { name: "Save notifications" })).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Enable notifications" }));
    fireEvent.click(screen.getByText("Save notifications"));
    await expectSaved();
    expect(api.updateNotificationSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ assistantResultPhases: [] }),
    );
    expect(api.updateNotificationSettings.mock.calls.at(-1)?.[0])
      .not.toHaveProperty("includeAssistantResult");
    for (const phase of phases) fireEvent.click(phase);
    fireEvent.click(screen.getByLabelText("Script: Turn completed"));
    expect(phases.every(phase => !phase.disabled)).toBe(true);
    expect(phases.every(phase => phase.getAttribute("aria-checked") === "true")).toBe(true);
    fireEvent.click(screen.getByText("Save notifications"));
    await expectSaved();
    expect(api.updateNotificationSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ delivery: scriptDelivery([]),
        assistantResultPhases: ["provisional", "partial", "unclassified", "final"] }),
    );
    fireEvent.click(screen.getByLabelText("Script: Turn completed"));
    expect(phases.every(phase => !phase.disabled)).toBe(true);
    fireEvent.click(phases[0]!);
    // Cancel discards the local edits and restores the saved choices.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(phases.every(phase => phase.getAttribute("aria-checked") === "true")).toBe(true));
    expect(screen.getByLabelText("Script: Turn completed")).toHaveAttribute("aria-checked", "false");
  });
  it("saves Partial delivery independently of progress and completion response phases", async () => {
    const { api, store } = fixture();
    render(<NotificationSettingsPage store={store} />);
    const partial = await screen.findByRole("switch", { name: "Script: Partial" });
    const progress = screen.getByRole("switch", { name: "Script: Turn progress" });
    expect(partial).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("combobox", { name: "Voice: Partial" })).toHaveTextContent("Off");
    fireEvent.click(partial);
    fireEvent.click(screen.getByRole("button", { name: "Save notifications" }));
    await expectSaved();
    expect(api.updateNotificationSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      delivery: scriptDelivery(["turn.completed", "turn.partial"]),
      assistantResultPhases: [],
    }));
    expect(progress).toHaveAttribute("aria-checked", "false");
  });
  it("saves selected response phases and disables them while saving", async () => {
    const { api, store } = fixture();
    let finishSave!: (settings: NotificationSettings) => void;
    api.updateNotificationSettings.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    render(<NotificationSettingsPage store={store} />);
    await screen.findByRole("group", { name: "Response text" });
    const final = screen.getByRole("checkbox", { name: "Final" }) as HTMLButtonElement;
    const partial = screen.getByRole("checkbox", { name: "Partial" }) as HTMLButtonElement;
    fireEvent.click(partial);
    fireEvent.click(screen.getByText("Save notifications"));
    expect(api.updateNotificationSettings).toHaveBeenCalledWith(expect.objectContaining({ assistantResultPhases: ["partial"] }));
    expect(final.disabled).toBe(true);
    expect(partial.disabled).toBe(true);
    finishSave({ ...initial, assistantResultPhases: ["partial"], revision: 1 });
    await expectSaved();
    expect(partial.disabled).toBe(false);
    expect(partial.getAttribute("aria-checked")).toBe("true");
    expect(final.getAttribute("aria-checked")).toBe("false");
  });
  it("keeps interaction and nonblocking question events opt-in and saves their selections", async () => {
    const { api, store } = fixture();
    render(<NotificationSettingsPage store={store} />);
    await screen.findByLabelText("Server script path");
    const approval = screen.getByLabelText("Script: Approval requested");
    const input = screen.getByLabelText("Script: Input requested");
    const questions = screen.getByLabelText("Script: Nonblocking questions");
    expect(approval.getAttribute("aria-checked")).toBe("false");
    expect(input.getAttribute("aria-checked")).toBe("false");
    expect(questions.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("switch", { name: "Enable notifications" }));
    fireEvent.click(screen.getByText("Save notifications"));
    await expectSaved();
    expect(api.updateNotificationSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ delivery: scriptDelivery(["turn.completed"]) }),
    );
    fireEvent.click(approval);
    fireEvent.click(input);
    fireEvent.click(questions);
    fireEvent.click(screen.getByText("Save notifications"));
    await waitFor(() =>
      expect(api.updateNotificationSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          delivery: scriptDelivery([
            "turn.completed",
            "approval.requested",
            "input.requested",
            "question.requested",
          ]),
        }),
      ),
    );
  });
  it("preserves a dirty draft on remote changes and requires explicit reload", async () => {
    const { store, api, changeElsewhere } = fixture();
    render(<NotificationSettingsPage store={store} />);
    fireEvent.change(await screen.findByLabelText("Server script path"), {
      target: { value: "/my/draft" },
    });
    changeElsewhere();
    await store.refresh();
    await screen.findByText(
      "Reload them before saving to avoid overwriting another change.",
    );
    expect(screen.getByText("Saved settings changed")).toBeVisible();
    expect(
      (screen.getByLabelText("Server script path") as HTMLInputElement).value,
    ).toBe("/my/draft");
    expect(
      (screen.getByText("Save notifications") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.updateNotificationSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Reload saved settings"));
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Server script path") as HTMLInputElement).value,
      ).toBe("/server/new"),
    );
  });
  it("asks before navigation drops unsaved edits and lets a saved page leave", async () => {
    navigate("/settings/notifications", { replace: true });
    try {
      const { store } = fixture();
      render(<NotificationSettingsPage store={store} />);
      expect(
        await screen.findByText(/Changes apply when you save\./),
      ).toBeInTheDocument();
      fireEvent.change(await screen.findByLabelText("Server script path"), {
        target: { value: "/usr/local/bin/notify" },
      });

      act(() => navigate("/settings/general"));
      const dialog = await screen.findByRole("dialog", {
        name: "Discard unsaved changes?",
      });
      expect(window.location.pathname).toBe("/settings/notifications");
      fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(window.location.pathname).toBe("/settings/notifications");
      expect(screen.getByLabelText("Server script path")).toHaveValue(
        "/usr/local/bin/notify",
      );

      act(() => navigate("/settings/general"));
      fireEvent.click(
        within(
          await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
        ).getByRole("button", { name: "Discard and leave" }),
      );
      await waitFor(() =>
        expect(window.location.pathname).toBe("/settings/general"),
      );
      // Leaving unmounts the page in the app.
      cleanup();

      navigate("/settings/notifications", { replace: true });
      render(<NotificationSettingsPage store={store} />);
      fireEvent.change(await screen.findByLabelText("Server script path"), {
        target: { value: "/usr/local/bin/notify-2" },
      });
      fireEvent.click(screen.getByText("Save notifications"));
      await expectSaved();
      act(() => navigate("/settings/general"));
      expect(window.location.pathname).toBe("/settings/general");
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      navigate("/", { replace: true });
    }
  });
  it("keeps guarding unsaved edits while Quick settings pauses notifications", async () => {
    navigate("/settings/notifications", { replace: true });
    try {
      const { api, store } = fixture();
      let finishSilence!: () => void;
      api.setNotificationSilenced.mockImplementation(
        (silenced: boolean) =>
          new Promise<NotificationSettings>((resolve) => {
            finishSilence = () => resolve({ ...initial, silenced });
          }),
      );
      render(<NotificationSettingsPage store={store} />);
      fireEvent.change(await screen.findByLabelText("Server script path"), {
        target: { value: "/usr/local/bin/notify" },
      });
      // Quick settings shares the store; resuming saves none of the form's edits.
      let silencing!: Promise<NotificationSettings>;
      act(() => {
        silencing = store.silence(false);
      });
      expect(store.getSnapshot().pending).toBe(true);

      act(() => navigate("/settings/general"));
      expect(
        await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
      ).toBeInTheDocument();
      expect(window.location.pathname).toBe("/settings/notifications");
      await act(async () => {
        finishSilence();
        await silencing;
      });
      expect(screen.getByLabelText("Server script path")).toHaveValue(
        "/usr/local/bin/notify",
      );
    } finally {
      navigate("/", { replace: true });
    }
  });
  it("marks an invalid timeout on its field instead of saving or testing", async () => {
    const { api, store } = fixture();
    render(<NotificationSettingsPage store={store} />);
    fireEvent.change(await screen.findByLabelText("Server script path"), {
      target: { value: "/usr/local/bin/notify" },
    });
    const timeout = screen.getByLabelText("Timeout (seconds)");
    fireEvent.change(timeout, { target: { value: "0" } });
    fireEvent.click(screen.getByText("Save notifications"));
    await waitFor(() => expect(timeout).toHaveAttribute("aria-invalid", "true"));
    expect(timeout).toHaveAccessibleDescription(
      /Timeout must be a whole number between 1 and 300 seconds\./,
    );
    expect(timeout).toHaveFocus();
    fireEvent.click(screen.getByText("Send test notification"));
    expect(api.updateNotificationSettings).not.toHaveBeenCalled();
    expect(api.testNotification).not.toHaveBeenCalled();
    fireEvent.change(timeout, { target: { value: "20" } });
    expect(timeout).not.toHaveAttribute("aria-invalid");
  });
  it("shares quick switches with the settings form and saves only the selected preference", async () => {
    const { api, store } = fixture({ enabled: true, scriptPath: "/notify", recipientThreadId: "recipient" });
    render(<><QuickSettings store={store} /><NotificationSettingsPage store={store} /></>);
    await screen.findByLabelText("Server script path");
    expect(screen.getByText("Notifications paused")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    const panel = within(await screen.findByRole("dialog", { name: "Quick settings" }));
    expect(panel.queryByRole("group", { name: "Voice" })).toBeNull();
    fireEvent.click(panel.getByRole("switch", { name: "Notifications enabled" }));
    await waitFor(() => expect(panel.getByRole("switch", { name: "Notifications enabled" })).toBeChecked());
    expect(api.setNotificationSilenced).toHaveBeenCalledWith(false);
    expect(screen.queryByText("Notifications paused")).toBeNull();
    fireEvent.click(panel.getByRole("switch", { name: "Send completed turns to thread" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Send to thread: Turn completed" })).toBeChecked());
    const delivery = { ...initial.delivery, "turn.completed": { ...initial.delivery["turn.completed"], sendToThread: true } };
    expect(api.updateNotificationSettings).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevision: 0, enabled: true, scriptPath: "/notify", recipientThreadId: "recipient", defaultReplyView: "full", delivery,
    }));
    fireEvent.click(panel.getByRole("switch", { name: "Show summaries by default" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Default reply view" })).toHaveTextContent("Summary when available"));
    expect(api.updateNotificationSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 1, enabled: true, defaultReplyView: "summary", delivery,
    }));
    expect(screen.queryByText("Saved settings changed")).toBeNull();
    expect(screen.getByRole("button", { name: "Save notifications" })).toBeDisabled();
  });

  it("keeps the completion filter and its hint when Quick settings switches routing off and on", async () => {
    const delivery = scriptDelivery([]);
    delivery["turn.completed"].sendToThread = true;
    delivery["turn.completed"].sendToThreadMainOnly = true;
    const { store } = fixture({ recipientThreadId: "recipient", delivery });
    render(<QuickSettings store={store} />);
    fireEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    const route = await screen.findByRole("switch", { name: "Send completed turns to thread" });
    for (const sendToThread of [false, true]) {
      fireEvent.click(route);
      await waitFor(() => expect(route).toHaveAttribute("aria-checked", String(sendToThread)));
      expect(route).toHaveAccessibleDescription("Main and ungrouped threads only");
      expect(store.getSnapshot().settings?.delivery["turn.completed"]).toMatchObject({
        sendToThread, sendToThreadMainOnly: true,
      });
    }
  });

  it("explains missing prerequisites and preserves a settings draft when a quick switch changes", async () => {
    const { api, store } = fixture();
    render(<><QuickSettings store={store} /><NotificationSettingsPage store={store} /></>);
    fireEvent.change(await screen.findByLabelText("Server script path"), { target: { value: "/my/draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Quick settings" }));
    const panel = within(await screen.findByRole("dialog", { name: "Quick settings" }));
    expect(panel.getByRole("switch", { name: "Notifications enabled" })).toBeDisabled();
    expect(panel.getByRole("switch", { name: "Send completed turns to thread" })).toHaveAccessibleDescription(/Choose a recipient/);
    expect(panel.getByRole("switch", { name: "Send completed turns to thread" })).toBeDisabled();
    fireEvent.click(panel.getByRole("switch", { name: "Show summaries by default" }));
    await screen.findByText("Saved settings changed");
    expect(api.updateNotificationSettings).toHaveBeenCalledWith(expect.objectContaining({ scriptPath: "", defaultReplyView: "summary" }));
    expect(screen.getByLabelText("Server script path")).toHaveValue("/my/draft");
    expect(screen.getByRole("button", { name: "Save notifications" })).toBeDisabled();
  });
});
