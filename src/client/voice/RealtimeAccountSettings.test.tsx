// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationPreferences, UpdateApplicationPreferencesRequest } from "../../shared/protocol/application-preferences.js";
import { GeneralSettingsPage } from "../components/settings/pages/GeneralSettingsPage.js";
import { createApplicationPreferenceControls } from "../components/settings/use-account-preferences.js";
import { RealtimeAccountSettings } from "./VoiceSettingsPage.js";

afterEach(cleanup);

const callPreferences: ApplicationPreferences = {
  revision: 7, showDelegatedUnread: false, showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeSpeechEagerness: "medium",
  realtimeCallStartup: "speech",
  realtimeCallVoice: "marin",
  realtimeConversationalTone: "direct",
  realtimeStandbyEnabled: true, realtimeStandbySeconds: 20, realtimeInactivityMinutes: 9,
  realtimeResponsesModel: "gpt-6-luna", realtimeResponsesReasoningEffort: "none",
  realtimeDelegationSpeech: "latest_utterance", realtimeAnswerCasualQuestions: false,
  realtimeReplyMode: "automatic", realtimeHandoffAcknowledgment: false,
};
function accountFixture() {
  let saved = callPreferences;
  const read = vi.fn(async () => saved);
  const update = vi.fn(async ({ expectedRevision, ...values }: UpdateApplicationPreferencesRequest) =>
    (saved = { ...values, revision: expectedRevision + 1 }));
  const controls = createApplicationPreferenceControls({ read, update });
  return { read, update, controls, editor: <RealtimeAccountSettings controls={controls} /> };
}

describe("New call defaults", () => {
  it("discards a late read after closing the last editor and reopening", async () => {
    const account = accountFixture();
    let finish!: (value: ApplicationPreferences) => void;
    account.read.mockImplementationOnce(() => new Promise<ApplicationPreferences>(resolve => { finish = resolve; }));
    const view = render(account.editor);
    expect(account.read).toHaveBeenCalledTimes(1);
    view.rerender(null);
    account.read.mockResolvedValueOnce({ ...callPreferences, revision: 12, realtimeSpeechEagerness: "high" });
    view.rerender(account.editor);
    const pace = screen.getByRole("combobox", { name: "Speech eagerness" });
    await waitFor(() => expect(pace).toHaveValue("high"));
    expect(account.read).toHaveBeenCalledTimes(2);
    await act(async () => finish(callPreferences));
    expect(pace).toHaveValue("high");
    await act(async () => fireEvent.click(screen.getByRole("switch", { name: "Standby" })));
    expect(account.update).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 12, realtimeSpeechEagerness: "high" }));
  });

  it("shares a pending write and rollback with General settings", async () => {
    const account = accountFixture();
    let reject!: (error: Error) => void;
    account.update.mockImplementationOnce(() => new Promise<ApplicationPreferences>((_, fail) => { reject = fail; }));
    const general = <GeneralSettingsPage applicationPreferences={account.controls} />;
    const view = render(<>{general}{account.editor}</>);
    const standby = await screen.findByRole("switch", { name: "Standby" });
    const retry = screen.getByTestId("auto-retry-model-failures-toggle");
    expect(retry).toBeEnabled();
    fireEvent.click(standby);
    expect(retry).toBeDisabled();
    view.rerender(<>{general}</>);
    expect(retry).toBeDisabled();
    await act(async () => reject(new Error("Conflict")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save account preferences.");
    expect(retry).toBeEnabled();
    await act(async () => fireEvent.click(retry));
    expect(account.read).toHaveBeenCalledTimes(1);
    expect(account.update).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 7, autoRetryModelFailures: true, realtimeStandbyEnabled: true,
    }));
  });

  it("keeps one pending save across reopen, rolls back on conflict and retries with the new revision", async () => {
    const account = accountFixture();
    let reject!: (error: Error) => void;
    account.update.mockImplementationOnce(() => new Promise<ApplicationPreferences>((_, fail) => { reject = fail; }));
    const view = render(account.editor);
    const pace = () => screen.getByRole("combobox", { name: "Speech eagerness" });
    await waitFor(() => expect(pace()).toHaveValue("medium"));
    fireEvent.change(pace(), { target: { value: "low" } });
    view.rerender(null);
    view.rerender(account.editor);
    expect(pace()).toBeDisabled();
    expect(account.update).toHaveBeenCalledTimes(1);
    expect(account.read).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("Revision conflict")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save account preferences");
    expect(pace()).toHaveValue("medium");
    account.read.mockResolvedValueOnce({ ...callPreferences, revision: 11, realtimeStandbySeconds: 45 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(screen.getByRole("spinbutton", { name: "Standby after (seconds)" })).toHaveValue(45);
    await act(async () => fireEvent.change(pace(), { target: { value: "high" } }));
    expect(account.update).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedRevision: 11, realtimeStandbySeconds: 45, realtimeSpeechEagerness: "high",
    }));
  });

  it("keeps the standby preference when changing call startup and restores the confirmed mode on conflict", async () => {
    const account = accountFixture();
    account.read.mockResolvedValueOnce({ ...callPreferences, realtimeCallStartup: "quiet" });
    const { container: sheet } = render(account.editor);
    const startup = await within(sheet).findByRole("combobox", { name: "Call startup" });
    await waitFor(() => expect(startup).toBeEnabled());
    expect(startup).toHaveAccessibleDescription(/immediately without a greeting/);
    expect(within(sheet).queryByRole("switch", { name: "Standby" })).toBeNull();
    await act(async () => fireEvent.change(startup, { target: { value: "greet" } }));
    expect(startup).toHaveAccessibleDescription(/greet you briefly/);
    expect(within(sheet).queryByRole("switch", { name: "Standby" })).toBeNull();
    await act(async () => fireEvent.change(startup, { target: { value: "speech" } }));
    expect(within(sheet).getByRole("switch", { name: "Standby" })).toBeChecked();
    expect(account.update).toHaveBeenLastCalledWith(expect.objectContaining({
      realtimeCallStartup: "speech", realtimeStandbyEnabled: true, realtimeStandbySeconds: 20, expectedRevision: 8,
    }));
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    fireEvent.change(startup, { target: { value: "quiet" } });
    expect(startup).toHaveAttribute("aria-disabled", "true");
    await within(sheet).findByRole("alert");
    expect(startup).toHaveValue("speech");
    expect(within(sheet).getByRole("switch", { name: "Standby" })).toBeChecked();
  });

  it("locks the tone while saving and restores the confirmed choice on conflict", async () => {
    const account = accountFixture();
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    const { container: sheet } = render(account.editor);
    const tone = await within(sheet).findByRole("combobox", { name: "Conversational tone" });
    await waitFor(() => expect(tone).toHaveValue("direct"));
    fireEvent.change(tone, { target: { value: "warm" } });
    expect(tone).toHaveAttribute("aria-disabled", "true");
    expect(tone).toHaveDisplayValue("Warm");
    fireEvent.change(tone, { target: { value: "upbeat" } });
    await within(sheet).findByRole("alert");
    expect(account.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ realtimeConversationalTone: "warm", expectedRevision: 7 }));
    expect(tone).toHaveValue("direct");
    expect(tone).not.toHaveAttribute("aria-disabled");
  });

  it("locks the call voice while saving and restores the confirmed voice if the write fails", async () => {
    const account = accountFixture();
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    const { container: sheet } = render(account.editor);
    const voice = await within(sheet).findByRole("combobox", { name: "Call voice" });
    await waitFor(() => expect(voice).toHaveValue("marin"));
    fireEvent.change(voice, { target: { value: "compas" } });
    expect(voice).toHaveAttribute("aria-disabled", "true");
    expect(voice).toHaveDisplayValue("Compás");
    fireEvent.change(voice, { target: { value: "halo" } });
    expect(await within(sheet).findByRole("alert")).toHaveTextContent("Could not save account preferences");
    expect(account.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ realtimeCallVoice: "compas", expectedRevision: 7 }));
    expect(voice).toHaveValue("marin");
    expect(voice).not.toHaveAttribute("aria-disabled");
  });

  it("restores the confirmed reply mode and its dependent controls on error", async () => {
    const account = accountFixture();
    account.update.mockRejectedValueOnce(new Error("Conflict"));
    render(account.editor);
    const replies = screen.getByRole("combobox", { name: "Spoken replies" });
    await waitFor(() => expect(replies).toHaveValue("automatic"));
    await act(async () => fireEvent.change(replies, { target: { value: "agent_tool" } }));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save account preferences.");
    expect(replies).toHaveValue("automatic");
    expect(screen.queryByRole("switch", { name: "Acknowledge handoffs" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
