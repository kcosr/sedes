// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoundedValue, NormalizedThreadSnapshot } from "../../shared/index.js";
import type { ThreadClientStore } from "../stores/ThreadClientStore.js";
import { ProviderFeatureThreadDetails } from "./registry.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@client/components/ui/dropdown-menu";

const ref = { featureId: "antigravity.permissions", schemaVersion: 1 } as const;
const nativePolicy = "disable_skip_tool_permissions";
const skipPrompts = "enable_skip_tool_permissions";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  Object.assign(window.HTMLElement.prototype, { scrollIntoView: vi.fn(), hasPointerCapture: vi.fn(), setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function fixture({
  storedValue = false,
  actions = [nativePolicy, skipPrompts],
  runState = "idle",
  backgroundActivity,
  disabled = false,
}: {
  readonly storedValue?: BoundedValue;
  readonly actions?: readonly string[];
  readonly runState?: NormalizedThreadSnapshot["runState"];
  readonly backgroundActivity?: NormalizedThreadSnapshot["backgroundActivity"];
  readonly disabled?: boolean;
} = {}) {
  const perform = vi.fn().mockResolvedValue(undefined);
  const snapshot = {
    runState,
    backgroundActivity,
    capabilities: { providerFeatures: [{
      ref, revision: 9, mutationRevision: 4, label: { text: "Antigravity permissions" }, availability: "available",
      presentationSlots: ["thread_details"], operations: actions.map(actionId => ({
        actionId, label: { text: actionId }, effects: { application: "write", modelUsage: "none", external: "durable_side_effect" }, confirmation: "none", execution: "inline",
      })),
    }] },
    providerFeatures: [{ ref, revision: 4, state: { kind: "object", entries: [{ key: { text: "skipToolPermissions" }, value: storedValue }] } }],
  } as unknown as NormalizedThreadSnapshot;
  render(<DropdownMenu defaultOpen><DropdownMenuTrigger>Thread actions</DropdownMenuTrigger>
    <DropdownMenuContent aria-label="Thread actions"><ProviderFeatureThreadDetails store={{ perform } as unknown as ThreadClientStore}
      snapshot={snapshot} disabled={disabled} mobile={false} /></DropdownMenuContent></DropdownMenu>);
  return { perform };
}

async function openPermissions() {
  const user = userEvent.setup();
  const trigger = () => screen.queryByRole("menuitem", { name: "Antigravity permissions" });
  if (!trigger()) await user.click(screen.getByRole("button", { name: "Thread actions" }));
  await user.click(screen.getByRole("menuitem", { name: "Antigravity permissions" }));
  return within(await screen.findByRole("menu", { name: /Antigravity permissions/ }));
}

describe("antigravity.permissions@1 client", () => {
  it("requests permission skipping and shows the current policy until authoritative state arrives", async () => {
    const { perform } = fixture();
    const menu = await openPermissions();
    expect(menu.getByText(/reopens this thread’s Antigravity session/)).toBeVisible();
    const user = userEvent.setup();
    await user.click(menu.getByRole("menuitemradio", { name: "Skip tool permission prompts" }));
    expect(perform).toHaveBeenCalledExactlyOnceWith({ action: "perform_provider_feature", feature: ref,
      actionId: skipPrompts, arguments: null, expectedMutationRevision: 4 }, { waitForPublishedRevision: true });
    const reopened = await openPermissions();
    expect(reopened.getByRole("menuitemradio", { name: "Use native permission policy" })).toBeChecked();
  });

  it("requests native permission policy from a disconnected thread when recovery is available", async () => {
    const { perform } = fixture({ storedValue: true, actions: [nativePolicy], runState: "disconnected" });
    const menu = await openPermissions();
    const previous = menu.getByRole("menuitemradio", { name: "Skip tool permission prompts" });
    expect(previous).toBeChecked();
    expect(previous).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(menu.getByRole("menuitemradio", { name: "Use native permission policy" }));
    expect(perform).toHaveBeenCalledExactlyOnceWith({ action: "perform_provider_feature", feature: ref,
      actionId: nativePolicy, arguments: null, expectedMutationRevision: 4 }, { waitForPublishedRevision: true });
  });

  it.each([
    { runState: "disconnected", disabled: true },
    { runState: "reconciling" },
    { runState: "disconnected", backgroundActivity: { state: "unknown", commands: 0, agents: 0, other: 0 } },
  ] as const)("waits for a current connection and known provider state before restoring the native policy: %j", async input => {
    const { perform } = fixture({ storedValue: true, actions: [nativePolicy], ...input });
    const menu = await openPermissions();
    const option = menu.getByRole("menuitemradio", { name: "Use native permission policy" });
    expect(option).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(option);
    expect(perform).not.toHaveBeenCalled();
  });

  it("keeps skipping unavailable while the backend is disconnected", async () => {
    const { perform } = fixture({ runState: "disconnected", actions: [skipPrompts] });
    const menu = await openPermissions();
    const option = menu.getByRole("menuitemradio", { name: "Skip tool permission prompts" });
    expect(option).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(option);
    expect(perform).not.toHaveBeenCalled();
  });

  it.each([
    { runState: "waiting_for_approval" },
    { backgroundActivity: { state: "known", commands: 1, agents: 0, other: 0 } },
  ] as const)("prevents changing the policy while the thread is busy: %j", async input => {
    const { perform } = fixture(input);
    const menu = await openPermissions();
    expect(menu.getByRole("status")).toHaveTextContent("Wait for the thread to be idle.");
    const option = menu.getByRole("menuitemradio", { name: "Skip tool permission prompts" });
    expect(option).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(option);
    expect(perform).not.toHaveBeenCalled();
  });

  it("does not expose controls for malformed permission state", () => {
    fixture({ storedValue: { text: "true" } });
    expect(screen.queryByRole("menuitem", { name: "Antigravity permissions" })).not.toBeInTheDocument();
  });
});
