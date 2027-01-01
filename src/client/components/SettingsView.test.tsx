// @vitest-environment jsdom

import type { ComponentProps } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { ApplicationPreferences, UpdateApplicationPreferencesRequest } from "../../shared/protocol/application-preferences.js";
import type { ConfigurationSnapshot } from "../../shared/protocol/configuration-admin.js";
import { getAppearance } from "../app/appearance.js";
import {
  getEnvironmentColorsEnabled,
  getEnvironmentPalette,
  getEnvironmentTintSettings,
} from "../app/environment-palette.js";
import { ApiClient, ApiError } from "../api/ApiClient.js";
import {
  getActivityDetail,
  getChatAtmosphereEnabled,
  getDiagnosticCategoryEnabled,
  getHighlightQuestions,
  getHistoryPageSize,
  getMobileComposerRefocusAfterSend,
  getMobileHistorySeekControl,
  getRightOptionFocusesComposer,
  getSeekOnSubmit,
  getSmoothStreamingEnabled,
  getTerminalPreferences,
  getConfirmTerminalTermination,
  setDiagnosticCategoryEnabled,
} from "../app/settings.js";
import { clearDiagnostics, recordSeekDiagnostic } from "../app/diagnostics.js";
import { SEDES_VERSION } from "../../shared/version.js";
import { createRef } from "react";
import { SettingsView } from "./SettingsView.js";
import { useSettingsPages } from "./settings/use-settings-pages.js";
import { SettingsNav } from "./settings/SettingsNav.js";
import { NavigationControlsContext } from "../app/navigation-controls.js";
import { navigate, settingsPath, useRoute } from "../app/router.js";
import { CannedPromptClientStore } from "../stores/CannedPromptClientStore.js";
import type { ApplicationClientState, ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { testThreadPlaybackStore } from "../../../tests/support/thread-playback-store.js";
import { NativeVoiceStore } from "../voice/NativeVoiceStore.js";
import { createApplicationPreferenceControls } from "./settings/use-account-preferences.js";
import * as voiceProvider from "../voice/VoiceProvider.js";
import { fakeVoicePlugin, VOICE_CONNECTION, voiceSettings, voiceSnapshot } from "../voice/native-voice-test-fixture.js";

type SettingsProps = Omit<ComponentProps<typeof SettingsView>, "page">;

/**
 * The shell's arrangement: the settings nav in the desktop sidebar slot next
 * to the view, or (compact: phones, a collapsed sidebar) the view alone.
 */
function RoutedSettings({ compact = false, ...props }: SettingsProps & { readonly compact?: boolean }) {
  const route = useRoute();
  const pages = useSettingsPages(props);
  if (route.name !== "settings") return <p>Workspace</p>;
  return (
    <NavigationControlsContext.Provider value={{
      openDrawer: vi.fn(), toggleDrawer: vi.fn(), toggleSidebar: vi.fn(),
      sidebarCollapsed: compact, drawerOpen: false, connection: "connected", triggerRef: createRef(),
    }}>
      {compact ? null : (
        <SettingsNav pages={pages} page={route.page} returnLabel="Back to workspace" onReturn={props.onReturn} />
      )}
      <SettingsView {...props} page={route.page} />
    </NavigationControlsContext.Provider>
  );
}

function renderSettings({ page = "general", compact, ...props }: Partial<ComponentProps<typeof SettingsView>> & { compact?: boolean } = {}) {
  navigate(settingsPath(page), { replace: true });
  return render(<RoutedSettings onReturn={() => navigate("/")} compact={compact} {...props} />);
}

/** A page link in the settings nav. */
function navLink(name: string): HTMLElement {
  return within(screen.getByRole("navigation", { name: "Settings pages" })).getByRole("link", { name });
}

/** An application store with the principal's saved Agents (and no projects). */
function agentsApplicationStore(api: Record<string, unknown> = {}) {
  const agent = {
    id: "11111111-1111-4111-8111-111111111111", name: "Careful reviewer", description: "Reviews carefully",
    toolPolicySelection: { kind: "inherit" },
    backendTypeId: "pi", backend: { typeId: "pi", label: { text: "Pi" }, brand: "pi" }, backendOverrides: [],
    revision: 0, createdAt: "2026-08-08T00:00:00.000Z", updatedAt: "2026-08-08T00:00:00.000Z",
  };
  const { backendOverrides: _overrides, description: _description, ...rest } = agent;
  const summary = { ...rest, overrideCount: 0 };
  const state = { snapshot: { environments: [], workspaces: [], threads: [], tasks: [] } } as unknown as ApplicationClientState;
  const applicationStore = {
    api: {
      listProjects: vi.fn(async () => ({ projects: [] })),
      listToolPolicySets: vi.fn(async () => ({ items: [] })),
      listSavedAgents: vi.fn(async () => ({ items: [summary] })),
      getSavedAgent: vi.fn(async () => agent),
      getSavedAgentOptions: vi.fn(async () => ({ kind: "targets", targets: [] })),
      ...api,
    },
    normalized: { subscribeWorkpadChanges: () => () => {} },
    getSnapshot: () => state, subscribe: () => () => {},
  } as unknown as ApplicationClientStore;
  return { applicationStore, agent };
}

function executionControls() {
  const snapshot: ConfigurationSnapshot = {
    revision: 0, runtimes: [], configuration: {
      executionEnvironments: [{ id: "10000000-0000-4000-8000-000000000001", kind: "local", label: "Local", workspaceRoots: ["/work"], workspaceIsolation: { kind: "bubblewrap", networkProfiles: ["isolated"] } }],
      backends: [], targets: [], defaultTargetId: null, webSearch: null,
    },
  };
  const controls = {
    outboundConnectorSetup: () => ({ serverUrl: "http://sedes.test", downloadUrl: "http://sedes.test/connector" }),
    listHostRegistrations: vi.fn(async () => ({ registrations: [], pairings: [] })),
    acceptHostRegistration: vi.fn(), denyHostRegistration: vi.fn(), revokeHostPairing: vi.fn(), reapproveHostPairing: vi.fn(),
    readConfiguration: vi.fn(async () => structuredClone(snapshot)),
    saveConfiguration: vi.fn(async (): Promise<ConfigurationSnapshot> => structuredClone(snapshot)),
    configurationLifecycleImpact: vi.fn(), configurationLifecycle: vi.fn(), getLifecycleReceipt: vi.fn(),
    listConfigurationOperations: vi.fn(), inspectConfigurationOperation: vi.fn(), acknowledgeConfigurationOperation: vi.fn(),
  };
  return { controls, snapshot };
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
  vi.stubGlobal("ResizeObserver", class { observe(): void {} unobserve(): void {} disconnect(): void {} });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  clearDiagnostics();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-environment-palette");
  document.documentElement.removeAttribute("data-environment-tint-intensity");
  document.documentElement.removeAttribute("data-environment-tint-fade-in");
  document.documentElement.removeAttribute("data-environment-tint-coverage");
  document.documentElement.style.removeProperty(
    "--environment-row-start-opacity",
  );
  document.documentElement.style.removeProperty(
    "--environment-row-tail-opacity",
  );
  document.documentElement.style.removeProperty(
    "--environment-sidebar-start-opacity",
  );
  document.documentElement.style.removeProperty(
    "--environment-sidebar-tail-opacity",
  );
  document.documentElement.style.removeProperty(
    "--environment-gradient-head-stop",
  );
  document.documentElement.style.removeProperty("--environment-row-tail-stop");
  document.documentElement.style.removeProperty("--environment-row-clear-stop");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SettingsView", () => {
  it("routes Projects as its own page without embedding it in environment settings", async () => {
    const { controls } = executionControls();
    const listProjects = vi.fn(async () => ({ projects: [] }));
    const state = { snapshot: { environments: [], workspaces: [], threads: [], tasks: [] } } as unknown as ApplicationClientState;
    const applicationStore = {
      api: { listProjects, listToolPolicySets: vi.fn(async () => ({ items: [] })), listToolPolicySelections: vi.fn(async () => ({ items: [] })) }, normalized: { subscribeWorkpadChanges: () => () => {} },
      getSnapshot: () => state, subscribe: () => () => {},
    } as unknown as ApplicationClientStore;
    renderSettings({ configuration: controls, applicationStore, page: "projects" });

    expect(await screen.findByText("No projects yet")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Projects" })).toBeVisible();
    expect(navLink("Projects")).toHaveAttribute("aria-current", "page");

    fireEvent.click(navLink("Environments"));
    fireEvent.click(await screen.findByRole("link", { name: "Local" }));
    const sections = screen.getByRole("tablist", { name: "Environment sections" });
    expect(within(sections).queryByRole("tab", { name: "Projects" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Projects" })).not.toBeInTheDocument();

    fireEvent.click(navLink("Projects"));
    expect(window.location.pathname).toBe("/settings/projects");
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeVisible();
    expect(listProjects).toHaveBeenCalledTimes(2);
  });

  it("exposes principal execution administration separately from client connection settings", async () => {
    const configuration = {
      outboundConnectorSetup: () => ({ serverUrl: "http://sedes.test:4784", downloadUrl: "http://sedes.test:4784/api/outbound/connector/sedes-sidecar.mjs" }),
    listHostRegistrations: vi.fn(async () => ({ registrations: [], pairings: [] })),
    acceptHostRegistration: vi.fn(), denyHostRegistration: vi.fn(), revokeHostPairing: vi.fn(), reapproveHostPairing: vi.fn(),
    readConfiguration: vi.fn(async () => ({ revision: 0, configuration: { executionEnvironments: [], backends: [], targets: [], defaultTargetId: null, webSearch: null }, runtimes: [] })),
      saveConfiguration: vi.fn(), configurationLifecycleImpact: vi.fn(), configurationLifecycle: vi.fn(), getLifecycleReceipt: vi.fn(),
      listConfigurationOperations: vi.fn(), inspectConfigurationOperation: vi.fn(), acknowledgeConfigurationOperation: vi.fn(),
    };
    renderSettings({ configuration: configuration, page: "backends" });
    expect(screen.getByRole("heading", { name: "Backends" })).toBeVisible();
    // With nothing to list, one empty state holds the action that comes first.
    expect(await screen.findByText(/A backend runs in an execution environment/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Add environment" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Add backend" })).toBeNull();
    fireEvent.click(navLink("Environments"));
    expect(await screen.findByRole("heading", { name: "Environments", level: 1 })).toBeVisible();
    expect(screen.queryByLabelText(/principal/i)).toBeNull();
  });

  it("protects execution edits when leaving settings and follows explicit execution page requests", async () => {
    const configuration = {
      outboundConnectorSetup: () => ({ serverUrl: "http://sedes.test", downloadUrl: "http://sedes.test/connector" }),
      listHostRegistrations: vi.fn(async () => ({ registrations: [], pairings: [] })),
      acceptHostRegistration: vi.fn(), denyHostRegistration: vi.fn(), revokeHostPairing: vi.fn(), reapproveHostPairing: vi.fn(),
      readConfiguration: vi.fn(async () => ({ revision: 0, configuration: { executionEnvironments: [], backends: [], targets: [], defaultTargetId: null, webSearch: null }, runtimes: [] })),
      saveConfiguration: vi.fn(), configurationLifecycleImpact: vi.fn(), configurationLifecycle: vi.fn(), getLifecycleReceipt: vi.fn(),
      listConfigurationOperations: vi.fn(), inspectConfigurationOperation: vi.fn(), acknowledgeConfigurationOperation: vi.fn(),
    };
    renderSettings({ configuration, page: "environments" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Add environment" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Add environment" }));
    fireEvent.click(screen.getByRole("link", { name: "Local machine" }));
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Unsaved local" } });
    fireEvent.click(screen.getByTestId("settings-return"));
    expect(screen.getByRole("heading", { name: "Discard unsaved changes?" })).toBeVisible();
    expect(window.location.pathname).toBe("/settings/environments/~new/local");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Environment name")).toHaveValue("Unsaved local");
    const user = userEvent.setup();
    await user.click(navLink("Backends"));
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Backends", level: 1 })).toHaveFocus());
    act(() => navigate(settingsPath("environments")));
    expect(screen.getByRole("heading", { name: "Environments", level: 1 })).toBeVisible();
  });

  it("keeps a dirty execution draft on browser Back and resumes the original traversal after discard", async () => {
    const { controls, snapshot } = executionControls();
    const editPath = settingsPath("environments", { mode: "edit", resourceId: snapshot.configuration.executionEnvironments[0]!.id });
    navigate("/threads/retained-thread", { replace: true });
    navigate(editPath);
    render(<RoutedSettings configuration={controls} onReturn={() => navigate("/threads/retained-thread")} />);
    fireEvent.change(await screen.findByLabelText("Environment name"), { target: { value: "Browser draft" } });
    act(() => window.history.back());
    expect(await screen.findByRole("heading", { name: "Discard unsaved changes?" })).toBeVisible();
    await waitFor(() => expect(window.location.pathname).toBe(editPath));
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Environment name")).toHaveValue("Browser draft");
    act(() => window.history.back());
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(window.location.pathname).toBe("/threads/retained-thread"));
    expect(await screen.findByText("Workspace")).toBeVisible();
    act(() => window.history.forward());
    expect(await screen.findByRole("heading", { name: "Edit Local" })).toBeVisible();
    expect(window.location.pathname).toBe(editPath);
    expect(screen.getByLabelText("Environment name")).toHaveValue("Local");
  });

  it("moves focus into an execution page reached with browser Back from another page", async () => {
    const { controls, snapshot } = executionControls();
    const local = snapshot.configuration.executionEnvironments[0]!;
    renderSettings({ configuration: controls, page: "environments" });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: "Local" }));
    await user.click(navLink("Appearance"));
    expect(screen.getByRole("heading", { name: "Appearance", level: 1 })).toHaveFocus();
    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname).toBe(settingsPath("environments", { mode: "view", resourceId: local.id })));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Local", level: 2 })).toHaveFocus());
  });

  it.each([true, false])("omits Voice and redirects its saved or direct route on web (compact=%s)", async compact => {
    const { applicationStore } = agentsApplicationStore();
    const threadPlayback = testThreadPlaybackStore();
    await threadPlayback.set("first", { readAloud: "summaries", announceEvents: false }, 0);
    Object.assign(applicationStore, { threadPlayback });
    sessionStorage.setItem("sedes-settings-last-page", "voice");
    renderSettings({ page: "voice", compact, applicationStore });

    await waitFor(() => expect(window.location.pathname).toBe(compact ? "/settings" : "/settings/general"));
    expect(screen.queryByRole("link", { name: "Voice" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Voice" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset thread overrides…" })).toBeNull();
  });

  it.each([true, false])("opens the full native Voice page with audio off (compact=%s)", async compact => {
    const { applicationStore } = agentsApplicationStore();
    Object.assign(applicationStore, { threadPlayback: testThreadPlaybackStore() });
    const fake = fakeVoicePlugin();
    const native = voiceSnapshot({ settings: voiceSettings({ audioMode: "off" }) });
    fake.plugin.setConnection.mockResolvedValue(native);
    fake.plugin.getState.mockResolvedValue(native);
    const store = new NativeVoiceStore(fake.asPlugin, VOICE_CONNECTION, () => undefined);
    vi.spyOn(voiceProvider, "useNativeVoice").mockReturnValue(store);
    await store.initialize();
    try {
      navigate(settingsPath(), { replace: true });
      render(<RoutedSettings applicationStore={applicationStore} compact={compact} onReturn={() => navigate("/")} />);
      fireEvent.click(screen.getByRole("link", { name: "Voice" }));
      expect(window.location.pathname).toBe("/settings/voice");
      expect(screen.getByRole("combobox", { name: "Audio mode" })).toHaveValue("off");
      fireEvent.click(screen.getByText("Bars & shortcuts").closest("summary")!);
      expect(screen.getByRole("combobox", { name: "In-app voice bar" })).toBeVisible();
    } finally {
      store.dispose();
    }
  });

  it("normalizes unavailable categories to the grouped list without the sidebar nav", async () => {
    renderSettings({ page: "server", compact: true });
    await waitFor(() => expect(window.location.pathname).toBe("/settings"));
    expect(screen.getByTestId("settings-view")).toHaveAttribute("data-page", "home");
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Server" })).toBeNull();
  });

  it("opens General instead of an unavailable category when the sidebar nav is visible", async () => {
    renderSettings({ page: "server" });
    await waitFor(() => expect(window.location.pathname).toBe("/settings/general"));
    expect(screen.getByRole("heading", { name: "General", level: 1 })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Server" })).toBeNull();
  });

  it("loads and polls execution settings only while an execution page is visible", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const { controls } = executionControls();
    renderSettings({ configuration: controls });
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(controls.readConfiguration).not.toHaveBeenCalled();
    expect(controls.listHostRegistrations).not.toHaveBeenCalled();
    fireEvent.click(navLink("Environments"));
    await act(async () => {});
    expect(screen.getByRole("link", { name: "Local" })).toBeVisible();
    const initialReads = controls.readConfiguration.mock.calls.length;
    const initialHostReads = controls.listHostRegistrations.mock.calls.length;
    expect(initialReads).toBeGreaterThan(0);
    expect(initialHostReads).toBeGreaterThan(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(controls.readConfiguration.mock.calls.length).toBeGreaterThan(initialReads);
    expect(controls.listHostRegistrations.mock.calls.length).toBeGreaterThan(initialHostReads);
    fireEvent.click(navLink("Appearance"));
    const reads = controls.readConfiguration.mock.calls.length;
    const hostReads = controls.listHostRegistrations.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByRole("heading", { name: "Appearance" })).toBeVisible();
    expect(controls.readConfiguration).toHaveBeenCalledTimes(reads);
    expect(controls.listHostRegistrations).toHaveBeenCalledTimes(hostReads);
    fireEvent.click(navLink("Backends"));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(controls.readConfiguration.mock.calls.length).toBeGreaterThan(reads);
    expect(controls.listHostRegistrations.mock.calls.length).toBeGreaterThan(hostReads);
  });

  it("keeps checking an original lifecycle receipt after switching to an unrelated settings page", async () => {
    vi.useFakeTimers();
    const { controls, snapshot } = executionControls();
    const mutationId = "20000000-0000-4000-8000-000000000001";
    const runtime = { resourceKind: "environment" as const, resourceId: snapshot.configuration.executionEnvironments[0]!.id,
      desiredRevision: 0, effectiveRevision: 0, applyState: "applied" as const, preference: "automatic" as const,
      connectionState: "connected" as const, incarnation: "local-one", softwareVersion: "1", upgradeState: "current" as const,
      activeResources: 0, lastError: null, supportedActions: [],
    };
    snapshot.runtimes = [{ ...runtime, lifecycleOperation: { mutationId, action: "connect", state: "pending" } }];
    renderSettings({ configuration: controls, page: "environments" });
    await act(async () => {});
    fireEvent.click(navLink("Appearance"));
    controls.getLifecycleReceipt.mockResolvedValue({ mutationId, state: "applied", runtime });
    snapshot.runtimes = [runtime];
    const hostReads = controls.listHostRegistrations.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(controls.getLifecycleReceipt).toHaveBeenCalledOnce();
    expect(controls.getLifecycleReceipt).toHaveBeenCalledWith(mutationId);
    expect(controls.configurationLifecycle).not.toHaveBeenCalled();
    expect(controls.listHostRegistrations).toHaveBeenCalledTimes(hostReads);
    expect(screen.getByRole("heading", { name: "Appearance" })).toBeVisible();
  });

  it("announces a queued page change and waits for an in-flight save before leaving the editor", async () => {
    const { controls, snapshot } = executionControls();
    let finishSave!: (value: ConfigurationSnapshot) => void;
    controls.saveConfiguration.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    renderSettings({ configuration: controls, page: "environments" });
    fireEvent.click(await screen.findByRole("link", { name: "Local" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Local" }));
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Saved local name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }));
    expect(controls.saveConfiguration).toHaveBeenCalledOnce();
    fireEvent.click(navLink("Appearance"));
    expect(screen.getByText(/Waiting .* finish/i)).toBeVisible();
    expect(screen.getByLabelText("Environment name")).toHaveValue("Saved local name");
    expect(screen.queryByRole("heading", { name: "Appearance" })).toBeNull();
    const saved = structuredClone(snapshot);
    saved.revision = 1;
    saved.configuration.executionEnvironments[0]!.label = "Saved local name";
    await act(async () => { finishSave(saved); });
    expect(await screen.findByRole("heading", { name: "Appearance" })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).toBeNull();
    expect(screen.queryByLabelText("Environment name")).toBeNull();
  });

  it("cancels queued navigation after a rejected save and leaves the server error beside the retained draft", async () => {
    const { controls, snapshot } = executionControls();
    let rejectSave!: (reason: Error) => void;
    controls.saveConfiguration.mockImplementationOnce(() => new Promise((_, reject) => { rejectSave = reject; }));
    renderSettings({ configuration: controls, page: "environments" });
    fireEvent.click(await screen.findByRole("link", { name: "Local" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Local" }));
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Retained draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }));
    fireEvent.click(navLink("Appearance"));
    expect(screen.getByText(/Waiting .* finish/i)).toBeVisible();
    await act(async () => { rejectSave(new ApiError(400, "invalid_configuration", "Workspace access is no longer available.", false)); });
    expect(screen.getByRole("alert")).toHaveTextContent("Workspace access is no longer available.");
    expect(screen.getByLabelText("Environment name")).toHaveValue("Retained draft");
    expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).toBeNull();
    expect(screen.queryByText(/Waiting .* finish/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Stay here" })).toBeNull();
    expect(screen.getByTestId("settings-view")).toHaveAttribute("data-page", "environments");
    const saved = structuredClone(snapshot);
    saved.revision = 1;
    saved.configuration.executionEnvironments[0]!.label = "Retained draft";
    controls.saveConfiguration.mockResolvedValueOnce(saved);
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }));
    await waitFor(() => expect(controls.saveConfiguration).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("settings-view")).toHaveAttribute("data-page", "environments");
  });

  it("Stay here cancels queued navigation and moves focus to the persistent page heading", async () => {
    const { controls, snapshot } = executionControls();
    let finishSave!: (value: ConfigurationSnapshot) => void;
    controls.saveConfiguration.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    renderSettings({ configuration: controls, page: "environments" });
    fireEvent.click(await screen.findByRole("link", { name: "Local" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Local" }));
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Saved local name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }));
    fireEvent.click(navLink("Appearance"));
    await userEvent.setup().click(screen.getByRole("button", { name: "Stay here" }));
    expect(screen.getByRole("heading", { name: "Edit Saved local name", level: 2 })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Stay here" })).toBeNull();
    expect(screen.queryByText(/Waiting .* finish/i)).toBeNull();
    const saved = structuredClone(snapshot);
    saved.revision = 1;
    saved.configuration.executionEnvironments[0]!.label = "Saved local name";
    await act(async () => { finishSave(saved); });
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(screen.getByLabelText("Environment name")).toHaveValue("Saved local name");
    expect(screen.getByTestId("settings-view")).toHaveAttribute("data-page", "environments");
    expect(controls.saveConfiguration).toHaveBeenCalledOnce();
  });

  it("adds the shared prompt library page and honors a new page request", async () => {
    const store = new CannedPromptClientStore({
      listCannedPrompts: vi.fn().mockResolvedValue({ revision: 0, items: [] }),
    } as unknown as ApiClient);
    renderSettings({ cannedPrompts: store });

    expect(
      screen.getAllByTestId("settings-page").map((page) => page.dataset.page),
    ).toEqual(["general", "appearance", "mobile", "terminal", "prompts", "diagnostics"]);

    act(() => navigate(settingsPath("prompts")));

    expect(screen.getByTestId("settings-view")).toHaveAttribute(
      "data-page",
      "prompts",
    );
    expect(screen.getByRole("heading", { name: "Prompts" })).toBeVisible();
    await waitFor(() => expect(store.getSnapshot().status).toBe("ready"));
    store.dispose();
  });

  it("lists every page by group with descriptions when the sidebar nav is hidden", async () => {
    navigate(settingsPath(), { replace: true });
    render(<RoutedSettings compact applicationStore={agentsApplicationStore().applicationStore} onReturn={() => navigate("/")} />);
    const view = screen.getByTestId("settings-view");
    expect(view).toHaveAttribute("data-page", "home");
    expect(view).toHaveAttribute("data-nav", "compact");
    expect(window.location.pathname).toBe("/settings");
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    expect(screen.queryByRole("navigation", { name: "Settings pages" })).toBeNull();
    expect(
      screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(["Preferences", "Execution", "Access", "Support"]);
    const general = screen.getByRole("link", { name: "General" });
    expect(general).toHaveAttribute("href", "/settings/general");
    expect(general).toHaveAccessibleDescription("Default thread, sidebar, history and composer.");
    const agents = screen.getByRole("link", { name: "Agents" });
    expect(agents).toHaveAttribute("href", "/settings/agents");
    expect(agents).toHaveAccessibleDescription("Saved presets for new threads.");
    expect(agents.closest("section")).toHaveAccessibleName("Execution");
    expect(screen.getByTestId("settings-return")).toHaveTextContent("Back to workspace");

    // A page opened from the list returns to it through history.
    await userEvent.setup().click(screen.getByRole("link", { name: "Terminal" }));
    expect(window.location.pathname).toBe("/settings/terminal");
    expect(screen.getByRole("heading", { name: "Terminal", level: 1 })).toBeVisible();
    expect(screen.queryByTestId("settings-return")).toBeNull();
    fireEvent.click(screen.getByTestId("settings-list-link"));
    await waitFor(() => expect(window.location.pathname).toBe("/settings"));
    expect(await screen.findByRole("link", { name: "Terminal" })).toBeVisible();
    act(() => window.history.forward());
    await waitFor(() => expect(window.location.pathname).toBe("/settings/terminal"));

    // A page not opened from the list replaces itself with it instead of stacking one.
    act(() => navigate("/threads/retained-thread"));
    act(() => navigate(settingsPath("appearance")));
    fireEvent.click(screen.getByTestId("settings-list-link"));
    expect(window.location.pathname).toBe("/settings");
    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname).toBe("/threads/retained-thread"));
  });

  it("returns from an environment to the list through history without the sidebar nav", async () => {
    const { controls, snapshot } = executionControls();
    const local = snapshot.configuration.executionEnvironments[0]!;
    navigate("/threads/retained-thread", { replace: true });
    navigate(settingsPath());
    render(<RoutedSettings compact configuration={controls} onReturn={() => navigate("/threads/retained-thread")} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: "Environments" }));
    await user.click(await screen.findByRole("link", { name: "Local" }));
    await user.click(screen.getByRole("button", { name: "Edit Local" }));
    expect(window.location.pathname).toBe(settingsPath("environments", { mode: "edit", resourceId: local.id }));
    const length = window.history.length;
    // The compact header holds the one "‹" link: the page's own, in place of
    // "‹ Settings". Each goes up one level through the entries it came down.
    const header = () => document.querySelector<HTMLElement>(".settings-view-header")!;
    expect(within(screen.getByRole("region", { name: "Environment editor" })).queryByRole("link", { name: "Local" })).toBeNull();
    await user.click(within(header()).getByRole("link", { name: "Local" }));
    await waitFor(() => expect(window.location.pathname).toBe(settingsPath("environments", { mode: "view", resourceId: local.id })));
    await user.click(within(header()).getByRole("link", { name: "Environments" }));
    await waitFor(() => expect(window.location.pathname).toBe(settingsPath("environments")));
    expect(header().querySelector(".settings-view-back-slot")).toBeEmptyDOMElement();
    await user.click(screen.getByTestId("settings-list-link"));
    await waitFor(() => expect(window.location.pathname).toBe("/settings"));
    expect(await screen.findByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    expect(window.history.length).toBe(length);
    // Back from the list leaves Settings instead of reopening the entity.
    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname).toBe("/threads/retained-thread"));
  });

  it("walks Escape from an editor to its entity, its list and the workspace, as the ‹ links and return control do", async () => {
    const { controls, snapshot } = executionControls();
    const local = snapshot.configuration.executionEnvironments[0]!;
    const viewPath = settingsPath("environments", { mode: "view", resourceId: local.id });
    navigate("/threads/retained-thread", { replace: true });
    navigate(settingsPath("environments"));
    render(<RoutedSettings configuration={controls} onReturn={() => navigate("/threads/retained-thread")} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: "Local" }));
    await user.click(screen.getByRole("button", { name: "Edit Local" }));
    const name = await screen.findByLabelText("Environment name");
    const length = window.history.length;
    // A focused field keeps the first Escape: it only loses focus.
    name.focus();
    await user.keyboard("{Escape}");
    expect(name).not.toHaveFocus();
    expect(window.location.pathname).toBe(settingsPath("environments", { mode: "edit", resourceId: local.id }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.pathname).toBe(viewPath));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Local", level: 2 })).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.pathname).toBe(settingsPath("environments")));
    // Up went back through history, like the ‹ links, instead of stacking entries.
    expect(window.history.length).toBe(length);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.pathname).toBe("/threads/retained-thread"));
    expect(await screen.findByText("Workspace")).toBeVisible();
  });

  it("sends Escape from a dirty editor through the discard guard, and lets an open dialog take Escape first", async () => {
    const { controls, snapshot } = executionControls();
    const local = snapshot.configuration.executionEnvironments[0]!;
    const editPath = settingsPath("environments", { mode: "edit", resourceId: local.id });
    navigate(editPath, { replace: true });
    render(<RoutedSettings configuration={controls} onReturn={() => navigate("/")} />);
    const user = userEvent.setup();
    await user.clear(await screen.findByLabelText("Environment name"));
    await user.type(screen.getByLabelText("Environment name"), "Escaped draft");
    await user.keyboard("{Escape}{Escape}");
    const discard = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    expect(window.location.pathname).toBe(editPath);
    // Escape closes the dialog and does nothing else.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(discard).not.toBeInTheDocument());
    expect(window.location.pathname).toBe(editPath);
    expect(screen.getByLabelText("Environment name")).toHaveValue("Escaped draft");
    expect(controls.saveConfiguration).not.toHaveBeenCalled();
    screen.getByLabelText("Environment name").blur();
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(window.location.pathname).toBe(settingsPath("environments", { mode: "view", resourceId: local.id })));
    expect(controls.saveConfiguration).not.toHaveBeenCalled();
  });

  it("walks Escape from a page to the Settings list, then the workspace, without the sidebar nav", async () => {
    navigate("/threads/retained-thread", { replace: true });
    navigate(settingsPath());
    render(<RoutedSettings compact onReturn={() => navigate("/threads/retained-thread")} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: "Appearance" }));
    expect(window.location.pathname).toBe("/settings/appearance");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.pathname).toBe("/settings"));
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.pathname).toBe("/threads/retained-thread"));
  });

  it("deep-links an Agent inside the settings shell, and walks up from it like the other inventories", async () => {
    const { applicationStore, agent } = agentsApplicationStore();
    const agentPath = settingsPath("agents", { mode: "view", resourceId: agent.id });
    navigate("/threads/retained-thread", { replace: true });
    navigate(agentPath);
    render(<RoutedSettings applicationStore={applicationStore} onReturn={() => navigate("/threads/retained-thread")} />);
    expect(screen.getByTestId("settings-view")).toHaveAttribute("data-page", "agents");
    expect(navLink("Agents")).toHaveAttribute("aria-current", "page");
    expect(navLink("Agents")).toHaveAttribute("href", "/settings/agents");
    const editor = await screen.findByRole("region", { name: "Agent editor" });
    await waitFor(() => expect(within(editor).getByRole("heading", { name: agent.name, level: 2 })).toHaveFocus());
    expect(within(editor).getByRole("textbox", { name: "Name" })).toHaveValue(agent.name);
    expect(screen.getByRole("region", { name: "Saved Agents" })).toBeVisible();
    // Execution's environment controller is not the Agents page.
    expect(screen.queryByRole("region", { name: "Configured environments" })).toBeNull();

    const user = userEvent.setup();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.pathname).toBe("/settings/agents"));
    expect(await screen.findByText("Select an Agent")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.pathname).toBe("/threads/retained-thread"));
    expect(await screen.findByText("Workspace")).toBeVisible();
  });

  it("redirects /settings to the last page shown when the sidebar nav is visible", async () => {
    renderSettings({ page: "terminal" });
    expect(sessionStorage.getItem("sedes-settings-last-page")).toBe("terminal");
    act(() => navigate("/threads/retained-thread"));
    act(() => navigate(settingsPath()));
    expect(window.location.pathname).toBe("/settings/terminal");
    expect(screen.getByRole("heading", { name: "Terminal", level: 1 })).toBeVisible();
    expect(screen.getByTestId("settings-view")).toHaveAttribute("data-nav", "sidebar");
    // The redirect replaces the landing entry, so Back leaves Settings.
    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname).toBe("/threads/retained-thread"));
  });

  it("lands on the list of the last entity's page, not on the entity or its editor", async () => {
    const { controls, snapshot } = executionControls();
    const local = snapshot.configuration.executionEnvironments[0]!;
    navigate(settingsPath("environments", { mode: "edit", resourceId: local.id }), { replace: true });
    render(<RoutedSettings configuration={controls} onReturn={() => navigate("/")} />);
    expect(await screen.findByLabelText("Environment name")).toHaveValue("Local");
    expect(sessionStorage.getItem("sedes-settings-last-page")).toBe("environments");
    fireEvent.click(screen.getByTestId("settings-return"));
    expect(window.location.pathname).toBe("/");
    act(() => navigate(settingsPath()));
    expect(window.location.pathname).toBe("/settings/environments");
    expect(await screen.findByRole("heading", { name: "Environments", level: 1 })).toBeVisible();
    expect(screen.queryByLabelText("Environment name")).toBeNull();
  });

  it("navigates category pages from the sidebar nav", () => {
    renderSettings();

    expect(screen.getByTestId("settings-view")).toBeInTheDocument();
    const pages = screen.getAllByTestId("settings-page");
    expect(pages.map((page) => page.dataset.page)).toEqual([
      "general",
      "appearance",
      "mobile",
      "terminal",
      "diagnostics",
    ]);
    expect(pages[0]).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("settings-return")).toHaveTextContent("Back to workspace");
    expect(
      screen.getByRole("heading", { name: "General", level: 1 }),
    ).toBeInTheDocument();

    fireEvent.click(pages[1]!);
    expect(window.location.pathname).toBe("/settings/appearance");
    expect(pages[1]).toHaveAttribute("aria-current", "page");
    expect(pages[0]).not.toHaveAttribute("aria-current");
    expect(
      screen.getByRole("heading", { name: "Appearance", level: 1 }),
    ).toBeInTheDocument();
    // Selecting the current page returns it to its start, without a new history entry.
    const length = window.history.length;
    fireEvent.click(pages[1]!);
    expect(window.history.length).toBe(length);
    expect(screen.getByRole("heading", { name: "Appearance", level: 1 })).toHaveFocus();
  });

  it("adds the server page only when packaged-client controls are present", () => {
    const controls = {
      connections: { version: 1 as const, profiles: [{id: "10000000-0000-4000-8000-000000000001", name: "Home", baseUrl: "http://192.168.1.20:4783"}], selectedProfileId: null },
      save: vi.fn(async () => undefined),
      connect: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const view = renderSettings({ serverSettings: controls, page: "server" });

    expect(
      screen.getAllByTestId("settings-page").map((page) => page.dataset.page),
    ).toEqual(["general", "appearance", "mobile", "terminal", "server", "diagnostics"]);
    expect(screen.getByRole("heading", { name: "Server" })).toBeInTheDocument();
    expect(screen.getByText("http://192.168.1.20:4783")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect to Home" })).toBeInTheDocument();

    view.unmount();
    renderSettings();
    expect(
      screen.getAllByTestId("settings-page").map((page) => page.dataset.page),
    ).toEqual(["general", "appearance", "mobile", "terminal", "diagnostics"]);
    expect(screen.queryByRole("heading", { name: "Server" })).toBeNull();
  });

  it("shows Electron connection controls separately from Android server settings", async () => {
    const switchConnection = vi.fn(async () => undefined);
    const onReturn = vi.fn();
    renderSettings({ onReturn: onReturn, serverSettings: {
          connections: { version: 1 as const, profiles: [], selectedProfileId: null },
          save: vi.fn(async () => undefined),
          connect: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
        }, electronConnectionSettings: {
          activeProfile: {
            id: "10000000-0000-4000-8000-000000000001",
            name: "Build host",
            kind: "ssh",
            sshHost: "build-host",
            remotePort: 4784,
          },
          switchConnection,
        }, page: "connection" });

    expect(
      screen.getAllByTestId("settings-page").map((page) => page.dataset.page),
    ).toEqual(["general", "appearance", "mobile", "terminal", "connection", "diagnostics"]);
    expect(screen.getByRole("heading", { name: "Connection" })).toBeVisible();
    expect(screen.getByText("Build host")).toBeVisible();
    expect(
      screen.getByText(/SSH · build-host · remote port 4784/),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Server" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Switch connection" }));
    await waitFor(() => expect(switchConnection).toHaveBeenCalledOnce());
    await waitFor(() => expect(onReturn).toHaveBeenCalledOnce());
  });

  it("describes the built-in Local connection without exposing the desktop stack", () => {
    renderSettings({ electronConnectionSettings: {
          activeProfile: {
            id: "00000000-0000-4000-8000-000000000001",
            name: "Local",
            kind: "local",
          },
          switchConnection: vi.fn(async () => undefined),
        }, page: "connection" });

    expect(
      screen.getByText("Local · Managed by the desktop app"),
    ).toBeVisible();
    expect(screen.getByTestId("settings-view")).not.toHaveTextContent(/\bElectron\b/u);
  });

  it("keeps the Electron connection page open and announces switch failures", async () => {
    const onReturn = vi.fn();
    renderSettings({ onReturn: onReturn, electronConnectionSettings: {
          activeProfile: {
            id: "10000000-0000-4000-8000-000000000001",
            name: "Office",
            kind: "direct",
            baseUrl: "https://sedes.example",
          },
          switchConnection: vi.fn(async () => {
            throw new Error("Could not stop the active tunnel.");
          }),
        }, page: "connection" });

    fireEvent.click(screen.getByRole("button", { name: "Switch connection" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not stop the active tunnel.",
    );
    expect(onReturn).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Switch connection" }),
    ).toBeEnabled();
  });

  it("adds the server-backed Tool clients page with its effective endpoint", async () => {
    const getToolClientOptions = vi.fn().mockResolvedValue({
      environments: [
        { id: "env-local", label: "Local", kind: "local", available: true },
      ],
      groups: [],
    });
    const listToolClients = vi.fn().mockResolvedValue({ items: [] });
    renderSettings({ page: "tool_clients", toolClients: {
          endpoint: "https://sedes.example",
          resources: { workspaces: [], threads: [] },
          api: {
            getToolClientOptions,
            listToolClients,
            getToolClient: vi.fn(),
            createToolClient: vi.fn(),
            replaceToolClient: vi.fn(),
            rotateToolClient: vi.fn(),
            revokeToolClient: vi.fn(),
          },
        } });

    expect(
      screen.getAllByTestId("settings-page").map((page) => page.dataset.page),
    ).toEqual(["general", "appearance", "mobile", "terminal", "tool_clients", "diagnostics"]);
    expect(screen.getByTestId("settings-view")).toHaveAttribute(
      "data-page",
      "tool_clients",
    );
    expect(screen.getByRole("heading", { name: "Tool clients" })).toBeVisible();
    await waitFor(() => expect(listToolClients).toHaveBeenCalled());
  });

  it("requires an explicit server scheme before saving a named connection", async () => {
    const save = vi.fn(async () => undefined);
    const controls = {
      connections: { version: 1 as const, profiles: [], selectedProfileId: null },
      save,
      connect: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const session = vi
      .spyOn(ApiClient.prototype, "session")
      .mockResolvedValue({} as Awaited<ReturnType<ApiClient["session"]>>);
    renderSettings({ serverSettings: controls, page: "server" });
    const input = screen.getByLabelText("Sedes server URL");

    fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Home" } });
    fireEvent.change(input, { target: { value: "192.168.1.20:4783" } });
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "must begin with http:// or https://",
    );
    expect(session).not.toHaveBeenCalled();

    fireEvent.change(input, {
      target: { value: "http://192.168.1.20:4783/" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add & connect" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({id: expect.any(String), name: "Home", baseUrl: "http://192.168.1.20:4783"}),
    );
    expect(session).not.toHaveBeenCalled();
  });

  it("toggles seek-on-send through the settings module", () => {
    renderSettings();

    const toggle = screen.getByTestId("seek-on-submit-toggle");
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(getSeekOnSubmit()).toBe(false);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-state", "checked");
    expect(getSeekOnSubmit()).toBe(true);

    fireEvent.click(toggle);
    expect(getSeekOnSubmit()).toBe(false);
  });

  it("selects server-projected activity summaries for this browser", () => {
    renderSettings();

    const setting = screen.getByTestId("activity-detail-setting");
    expect(setting).toHaveValue("full");
    expect(getActivityDetail()).toBe("full");
    expect(
      screen.getByText(/explicit provider reasoning summaries/),
    ).toBeVisible();
    expect(screen.getByText(/server omits detailed reasoning/)).toBeVisible();

    fireEvent.change(setting, { target: { value: "summary" } });
    expect(setting).toHaveValue("summary");
    expect(getActivityDetail()).toBe("summary");
    expect(localStorage.getItem("sedes-activity-detail")).toBe("summary");
  });

  it("loads and CAS-updates the account-wide OpenAI skill visibility", async () => {
    const read = vi.fn(async (): Promise<ApplicationPreferences> => ({
      showDelegatedUnread: false,
      showOpenAIComposerSkills: false,
      autoRetryModelFailures: true,
      realtimeDelegationSpeech: "all_since_last_delegation",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "agent_tool",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
      revision: 0,
    }));
    const update = vi.fn(async (): Promise<ApplicationPreferences> => ({
      showDelegatedUnread: false,
      showOpenAIComposerSkills: true,
      autoRetryModelFailures: true,
      realtimeDelegationSpeech: "all_since_last_delegation",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "agent_tool",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
      revision: 1,
    }));
    renderSettings({ applicationPreferences: createApplicationPreferenceControls({ read, update }) });

    const toggle = screen.getByTestId("show-openai-composer-skills-toggle");
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(screen.getByText(/across every Codex connection/)).toBeVisible();
    expect(toggle).toHaveAccessibleName("Show OpenAI skills in composer Account");
    expect(screen.getAllByText("Account", { selector: '[data-slot="tag"]' })).toHaveLength(2);
    expect(
      screen.getByText(/Preferences for this browser, unless a setting names another scope\./),
    ).toBeVisible();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        showDelegatedUnread: false,
        showOpenAIComposerSkills: true,
      autoRetryModelFailures: true,
        realtimeDelegationSpeech: "all_since_last_delegation",
        realtimeAnswerCasualQuestions: false,
        realtimeReplyMode: "agent_tool",
        realtimeHandoffAcknowledgment: false,
        realtimeResponsesModel: "gpt-6-sol",
        realtimeResponsesReasoningEffort: null,
        realtimeInactivityMinutes: 12,
        realtimeSpeechEagerness: "low",
        realtimeCallStartup: "greet",
        realtimeCallVoice: "cedar",
        realtimeConversationalTone: "warm",
        realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
        expectedRevision: 0,
      }),
    );
    await waitFor(() =>
      expect(toggle).toHaveAttribute("data-state", "checked"),
    );
  });

  it("shares the account preference revision and preserves the other preferences", async () => {
    const read = vi.fn(async (): Promise<ApplicationPreferences> => ({
      showDelegatedUnread: false,
      showOpenAIComposerSkills: true,
      autoRetryModelFailures: true,
      realtimeDelegationSpeech: "all_since_last_delegation",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "agent_tool",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
      revision: 4,
    }));
    const update = vi.fn(async (request: UpdateApplicationPreferencesRequest) => ({
      showDelegatedUnread: request.showDelegatedUnread,
      showOpenAIComposerSkills: request.showOpenAIComposerSkills,
      autoRetryModelFailures: request.autoRetryModelFailures,
      realtimeDelegationSpeech: request.realtimeDelegationSpeech,
      realtimeAnswerCasualQuestions: request.realtimeAnswerCasualQuestions,
      realtimeReplyMode: request.realtimeReplyMode,
      realtimeHandoffAcknowledgment: request.realtimeHandoffAcknowledgment,
      realtimeResponsesModel: request.realtimeResponsesModel,
      realtimeResponsesReasoningEffort: request.realtimeResponsesReasoningEffort,
      realtimeInactivityMinutes: request.realtimeInactivityMinutes,
      realtimeStandbyEnabled: request.realtimeStandbyEnabled,
      realtimeSpeechEagerness: request.realtimeSpeechEagerness,
      realtimeCallStartup: request.realtimeCallStartup,
      realtimeCallVoice: request.realtimeCallVoice,
      realtimeConversationalTone: request.realtimeConversationalTone,
      realtimeStandbySeconds: request.realtimeStandbySeconds,
      revision: request.expectedRevision + 1,
    }));
    renderSettings({ applicationPreferences: createApplicationPreferenceControls({ read, update }) });

    const retryToggle = screen.getByTestId("auto-retry-model-failures-toggle");
    const skillsToggle = screen.getByTestId("show-openai-composer-skills-toggle");
    await waitFor(() => expect(retryToggle).not.toBeDisabled());
    expect(screen.getByRole("heading", { name: "Error recovery" })).toBeVisible();
    expect(retryToggle).toHaveAccessibleName("Automatically retry failed model requests");
    expect(retryToggle).toHaveAccessibleDescription("Retry once after a short delay. Applies to all backends and servers.");
    expect(retryToggle).toHaveAttribute("data-state", "checked");
    expect(read).toHaveBeenCalledTimes(1);

    fireEvent.click(retryToggle);
    await waitFor(() => expect(retryToggle).not.toBeDisabled());
    expect(update).toHaveBeenLastCalledWith({
      showDelegatedUnread: false,
      showOpenAIComposerSkills: true,
      autoRetryModelFailures: false,
      realtimeDelegationSpeech: "all_since_last_delegation",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "agent_tool",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
      expectedRevision: 4,
    });
    expect(skillsToggle).toHaveAttribute("data-state", "checked");

    fireEvent.click(skillsToggle);
    await waitFor(() => expect(skillsToggle).not.toBeDisabled());
    expect(update).toHaveBeenLastCalledWith({
      showDelegatedUnread: false,
      showOpenAIComposerSkills: false,
      autoRetryModelFailures: false,
      realtimeDelegationSpeech: "all_since_last_delegation",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "agent_tool",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 12,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
      expectedRevision: 5,
    });
    expect(retryToggle).toHaveAttribute("data-state", "unchecked");

    const helpers = screen.getByRole("switch", { name: "Show unread replies from helpers Account" });
    expect(helpers).toHaveAttribute("data-state", "unchecked");
    fireEvent.click(helpers);
    expect(helpers).toBeDisabled();
    await waitFor(() => expect(helpers).not.toBeDisabled());
    expect(helpers).toHaveAttribute("data-state", "checked");
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
      showDelegatedUnread: true,
      showOpenAIComposerSkills: false,
      autoRetryModelFailures: false,
      expectedRevision: 6,
    }));
  });

  it("disables account toggles until loaded and restores a failed retry-preference save", async () => {
    let completeRead!: (value: ApplicationPreferences) => void;
    const read = vi.fn(() => new Promise<ApplicationPreferences>((resolve) => {
      completeRead = resolve;
    }));
    let rejectUpdate!: (reason: Error) => void;
    const update = vi.fn(() => new Promise<never>((_resolve, reject) => {
      rejectUpdate = reject;
    }));
    renderSettings({ applicationPreferences: createApplicationPreferenceControls({ read, update }) });
    const retryToggle = screen.getByTestId("auto-retry-model-failures-toggle");
    const skillsToggle = screen.getByTestId("show-openai-composer-skills-toggle");
    expect(retryToggle).toBeDisabled();
    expect(skillsToggle).toBeDisabled();
    await act(async () => completeRead({
      showDelegatedUnread: false,
      showOpenAIComposerSkills: false, autoRetryModelFailures: true, realtimeDelegationSpeech: "latest_utterance",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "automatic",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 5,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, revision: 2,
    }));

    fireEvent.click(retryToggle);
    expect(retryToggle).toBeDisabled();
    expect(skillsToggle).toBeDisabled();
    expect(retryToggle).toHaveAttribute("data-state", "unchecked");
    await act(async () => rejectUpdate(new Error("conflict")));
    expect(retryToggle).not.toBeDisabled();
    expect(retryToggle).toHaveAttribute("data-state", "checked");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save account preferences.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => completeRead({
      showDelegatedUnread: false,
      showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: "latest_utterance",
      realtimeAnswerCasualQuestions: false,
      realtimeReplyMode: "automatic",
      realtimeHandoffAcknowledgment: false,
      realtimeResponsesModel: "gpt-6-sol",
      realtimeResponsesReasoningEffort: null,
      realtimeInactivityMinutes: 5,
      realtimeSpeechEagerness: "low",
      realtimeCallStartup: "greet",
      realtimeCallVoice: "cedar",
      realtimeConversationalTone: "warm",
      realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, revision: 3,
    }));
    expect(retryToggle).toHaveAttribute("data-state", "unchecked");
    expect(skillsToggle).toHaveAttribute("data-state", "checked");
  });

  it("toggles right-Option composer focus through the settings module", () => {
    renderSettings();

    const toggle = screen.getByTestId("right-option-focuses-composer-toggle");
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(toggle).toHaveAccessibleName("Right Option focuses composer");
    expect(toggle).toHaveAccessibleDescription(/right Alt types AltGr characters/);
    expect(getRightOptionFocusesComposer()).toBe(false);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-state", "checked");
    expect(getRightOptionFocusesComposer()).toBe(true);

    fireEvent.click(toggle);
    expect(getRightOptionFocusesComposer()).toBe(false);
  });

  it("configures post-send composer refocus on the Mobile page", () => {
    renderSettings();

    fireEvent.click(navLink("Mobile"));
    const toggle = screen.getByTestId(
      "mobile-composer-refocus-after-send-toggle",
    );
    expect(screen.getByRole("heading", { name: "Mobile" })).toBeInTheDocument();
    expect(toggle).toHaveAttribute("data-state", "checked");
    expect(toggle).toHaveAccessibleDescription(/return focus to the\s+message field/);
    expect(getMobileComposerRefocusAfterSend()).toBe(true);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(getMobileComposerRefocusAfterSend()).toBe(false);
    expect(
      localStorage.getItem("sedes-mobile-composer-refocus-after-send"),
    ).toBe("false");
  });

  it("configures the mobile history seek control for this browser", () => {
    renderSettings();

    fireEvent.click(navLink("Mobile"));
    const toggle = screen.getByTestId("mobile-history-seek-control-toggle");
    expect(toggle).toHaveAttribute("data-state", "checked");
    expect(toggle).toHaveAccessibleDescription(
      "Show the draggable history control beside the conversation on mobile layouts.",
    );
    expect(getMobileHistorySeekControl()).toBe(true);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(getMobileHistorySeekControl()).toBe(false);
    expect(localStorage.getItem("sedes-mobile-history-seek-control")).toBe(
      "false",
    );
  });

  it("stores a bounded earlier-history page size for this browser", () => {
    localStorage.setItem("sedes-history-page-size", "999");
    renderSettings();

    const pageSize = screen.getByTestId("history-page-size-setting");
    expect(pageSize).toHaveValue("10");
    expect(getHistoryPageSize()).toBe(10);
    fireEvent.change(pageSize, { target: { value: "25" } });
    expect(getHistoryPageSize()).toBe(25);
    expect(localStorage.getItem("sedes-history-page-size")).toBe("25");
  });

  it("controls diagnostic categories independently and copies their shared buffer", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    setDiagnosticCategoryEnabled("seek", true);
    vi.spyOn(console, "debug").mockImplementation(() => {});
    recordSeekDiagnostic("seek_pin_engaged", { spacerHeight: 240 });
    renderSettings();

    expect(screen.getByTestId("seek-on-submit-toggle")).toBeVisible();
    expect(screen.queryByTestId("seek-diagnostics-toggle")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Copy log/u })).toBeNull();
    fireEvent.click(navLink("Diagnostics"));
    expect(window.location.pathname).toBe("/settings/diagnostics");
    expect(screen.getByRole("heading", { name: "Diagnostics" })).toBeVisible();
    expect(screen.queryByTestId("seek-on-submit-toggle")).toBeNull();

    expect(screen.getByTestId("seek-diagnostics-toggle")).toHaveAttribute(
      "data-state",
      "checked",
    );
    fireEvent.click(screen.getByTestId("thread-load-diagnostics-toggle"));
    expect(getDiagnosticCategoryEnabled("thread_load")).toBe(true);
    expect(getDiagnosticCategoryEnabled("seek")).toBe(true);
    expect(getDiagnosticCategoryEnabled("composer_input")).toBe(false);
    fireEvent.click(screen.getByTestId("composer-input-diagnostics-toggle"));
    expect(getDiagnosticCategoryEnabled("composer_input")).toBe(true);
    fireEvent.click(screen.getByTestId("streaming-diagnostics-toggle"));
    expect(getDiagnosticCategoryEnabled("streaming")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Copy log (1)" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]![0]).toContain("seek_pin_engaged");
    expect(await screen.findByRole("status")).toHaveTextContent("Log copied.");

    fireEvent.click(screen.getByTestId("seek-diagnostics-toggle"));
    expect(getDiagnosticCategoryEnabled("seek")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Clear copy buffer" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy log (0)" })).toBeDisabled());
    expect(screen.getByRole("status")).toHaveTextContent("Copy buffer cleared.");
  });

  it("names this build in Diagnostics and adds the server build only when it differs", () => {
    const store = (serverVersion?: string) =>
      ({
        getSnapshot: () => ({ serverVersion }) as unknown as ApplicationClientState,
        subscribe: () => () => {},
      }) as unknown as ApplicationClientStore;

    const matching = renderSettings({
      page: "diagnostics",
      applicationStore: store(SEDES_VERSION),
    });
    expect(screen.getByTestId("sedes-version")).toHaveTextContent(
      `Sedes ${SEDES_VERSION}`,
    );
    expect(screen.getByTestId("sedes-version").textContent).not.toMatch(
      /server/iu,
    );
    matching.unmount();

    renderSettings({ page: "diagnostics", applicationStore: store("9.9.9") });
    const versions = screen.getByTestId("sedes-version");
    expect(within(versions).getByText(`Sedes ${SEDES_VERSION}`)).toBeVisible();
    expect(within(versions).getByText("Server")).toBeVisible();
    expect(within(versions).getByText("Sedes 9.9.9")).toBeVisible();
  });

  it("drives the same appearance mechanism as the actions menu", () => {
    renderSettings();
    fireEvent.click(
      screen
        .getAllByTestId("settings-page")
        .find((page) => page.dataset.page === "appearance")!,
    );

    fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    // Same storage key + dataset write as appearance.ts consumers.
    expect(getAppearance()).toBe("dark");
    expect(localStorage.getItem("sedes-appearance")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    fireEvent.click(screen.getByRole("radio", { name: "Light" }));
    expect(getAppearance()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("stores the browser-local environment palette and tint sliders", () => {
    renderSettings();
    fireEvent.click(
      screen
        .getAllByTestId("settings-page")
        .find((page) => page.dataset.page === "appearance")!,
    );

    expect(screen.getByRole("radio", { name: "Gem" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Spectrum" })).toBeVisible();
    expect(screen.getByRole("radio", { name: "Signal" })).toBeVisible();
    const intensity = screen.getByRole("slider", { name: "Intensity" });
    const fadeIn = screen.getByRole("slider", { name: "Row fade-in" });
    const coverage = screen.getByRole("slider", { name: "Coverage" });
    const enabledToggle = screen.getByTestId(
      "environment-colors-enabled-toggle",
    );
    expect(enabledToggle).toHaveAttribute("data-state", "checked");
    expect(getEnvironmentColorsEnabled()).toBe(true);
    expect(intensity).toHaveValue("15");
    expect(fadeIn).toHaveValue("6");
    expect(coverage).toHaveValue("68");
    expect(coverage).toHaveAttribute("min", "20");
    expect(coverage).toHaveAccessibleDescription(
      "Sets where each row tint becomes fully transparent.",
    );
    fireEvent.click(screen.getByRole("radio", { name: "Vivid" }));
    fireEvent.change(intensity, { target: { value: "24" } });
    fireEvent.change(fadeIn, { target: { value: "7" } });
    fireEvent.change(coverage, { target: { value: "20" } });

    expect(getEnvironmentPalette()).toBe("vivid");
    expect(localStorage.getItem("sedes-environment-palette")).toBe("vivid");
    expect(document.documentElement.dataset.environmentPalette).toBe("vivid");
    expect(getEnvironmentTintSettings()).toEqual({
      intensity: 24,
      fadeIn: 7,
      coverage: 20,
    });
    expect(localStorage.getItem("sedes-environment-tint-settings")).toBe(
      JSON.stringify({ intensity: 24, fadeIn: 7, coverage: 20 }),
    );
    expect(document.documentElement.dataset.environmentTintIntensity).toBe(
      "24",
    );
    expect(document.documentElement.dataset.environmentTintFadeIn).toBe("7");
    expect(document.documentElement.dataset.environmentTintCoverage).toBe("20");

    fireEvent.click(enabledToggle);
    expect(getEnvironmentColorsEnabled()).toBe(false);
    expect(localStorage.getItem("sedes-environment-colors-enabled")).toBe(
      "false",
    );
    expect(screen.getByRole("radio", { name: "Vivid" })).toBeDisabled();
    expect(intensity).toBeDisabled();
    expect(fadeIn).toBeDisabled();
    expect(coverage).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Reset tint controls" }),
    ).toBeDisabled();
    expect(getEnvironmentPalette()).toBe("vivid");
    expect(getEnvironmentTintSettings()).toEqual({
      intensity: 24,
      fadeIn: 7,
      coverage: 20,
    });

    fireEvent.click(enabledToggle);
    expect(getEnvironmentColorsEnabled()).toBe(true);
    expect(screen.getByRole("radio", { name: "Vivid" })).toBeEnabled();
    expect(intensity).toBeEnabled();
    fireEvent.click(
      screen.getByRole("button", { name: "Reset tint controls" }),
    );
    expect(getEnvironmentTintSettings()).toEqual({
      intensity: 15,
      fadeIn: 6,
      coverage: 68,
    });
  });

  it("stores the default-on smooth-streaming appearance preference", () => {
    renderSettings();
    fireEvent.click(
      screen
        .getAllByTestId("settings-page")
        .find((page) => page.dataset.page === "appearance")!,
    );

    const toggle = screen.getByTestId("smooth-streaming-toggle");
    expect(toggle).toHaveAttribute("data-state", "checked");
    expect(toggle).toHaveAccessibleDescription(/system's Reduce Motion preference/);
    expect(screen.getByText(/system's Reduce Motion preference/)).toBeVisible();
    expect(getSmoothStreamingEnabled()).toBe(true);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(getSmoothStreamingEnabled()).toBe(false);
    expect(localStorage.getItem("sedes-smooth-streaming")).toBe("false");

    fireEvent.click(toggle);
    expect(getSmoothStreamingEnabled()).toBe(true);
  });

  it("keeps the animated chat background opt-in", () => {
    renderSettings();
    fireEvent.click(navLink("Appearance"));

    const toggle = screen.getByTestId("chat-atmosphere-toggle");
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    expect(toggle).toHaveAccessibleDescription(
      "Draw a subtle animated point field behind conversations. Reduce Motion always disables this effect.",
    );
    expect(getChatAtmosphereEnabled()).toBe(false);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-state", "checked");
    expect(getChatAtmosphereEnabled()).toBe(true);
    expect(localStorage.getItem("sedes-chat-atmosphere")).toBe("true");

    fireEvent.click(toggle);
    expect(getChatAtmosphereEnabled()).toBe(false);
  });

  it("keeps question highlighting opt-in under Chat formatting", () => {
    renderSettings({ page: "appearance" });
    const section = screen.getByRole("region", { name: "Chat formatting" });
    const toggle = within(section).getByRole("switch", {
      name: "Highlight questions in agent replies",
    });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(getHighlightQuestions()).toBe(true);
    fireEvent.click(toggle);
    expect(getHighlightQuestions()).toBe(false);
  });

  it("defaults to terminal termination confirmation and persists toggling it", () => {
    const view = renderSettings({ page: "terminal" });
    const toggle = screen.getByRole("switch", {
      name: "Confirm before ending active terminals",
    });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(getConfirmTerminalTermination()).toBe(false);
    view.unmount();
    renderSettings({ page: "terminal" });
    expect(screen.getByRole("switch", {
      name: "Confirm before ending active terminals",
    })).not.toBeChecked();
  });

  it("persists the client-local cursor blink setting", () => {
    const view = renderSettings({ page: "terminal" });
    const toggle = screen.getByRole("switch", { name: "Cursor blink" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(getTerminalPreferences().cursorBlink).toBe(false);
    view.unmount();
    renderSettings({ page: "terminal" });
    expect(screen.getByRole("switch", { name: "Cursor blink" })).not.toBeChecked();
  });

  it("owns browser-local terminal renderer preferences", () => {
    renderSettings();
    fireEvent.click(
      screen
        .getAllByTestId("settings-page")
        .find((page) => page.dataset.page === "terminal")!,
    );

    const fontSize = screen.getByTestId("terminal-font-size-setting");
    const scrollback = screen.getByTestId("terminal-scrollback-setting");
    expect(fontSize).toHaveValue("13");
    expect(scrollback).toHaveValue("8000");
    fireEvent.change(fontSize, { target: { value: "18" } });
    fireEvent.change(scrollback, { target: { value: "16000" } });

    expect(getTerminalPreferences()).toEqual({
      cursorBlink: true,
      fontSize: 18,
      scrollback: 16_000,
    });
    expect(localStorage.getItem("sedes-terminal-font-size")).toBe("18");
    expect(localStorage.getItem("sedes-terminal-scrollback")).toBe("16000");
  });

  it("focuses the selected category heading and returns through the page control", async () => {
    renderSettings();
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.setup().click(navLink("Appearance"));
    expect(window.location.pathname).toBe("/settings/appearance");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Appearance" })).toHaveFocus());
    fireEvent.click(screen.getByTestId("settings-return"));
    expect(window.location.pathname).toBe("/");
    expect(await screen.findByText("Workspace")).toBeVisible();
  });
});
