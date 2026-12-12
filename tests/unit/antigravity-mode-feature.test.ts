import { describe, expect, it } from "vitest";
import { AntigravityModeCatalog } from "../../src/server/backends/antigravity/mode-catalog.js";
import { ANTIGRAVITY_MODE_FEATURE_REF, antigravityModeForAction } from "../../src/server/backends/antigravity/mode-feature.js";
import {
  ANTIGRAVITY_DISABLE_SKIP_TOOL_PERMISSIONS, ANTIGRAVITY_ENABLE_SKIP_TOOL_PERMISSIONS, ANTIGRAVITY_PERMISSIONS_FEATURE_REF,
} from "../../src/server/backends/antigravity/permissions-feature.js";
import { compiledProviderFeatureRegistry } from "../../src/server/provider-features/compiled-provider-feature-registry.js";
import { antigravityCapabilities } from "../../src/server/backends/antigravity/catalog.js";
import type { AntigravitySetup } from "../../src/server/backends/antigravity/port.js";

const setup: AntigravitySetup = { initialize: { protocolVersion: 1 }, session: { configOptions: [{
  id: "opaque-mode-id", category: "mode", name: "Mode", type: "select", currentValue: "default",
  options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }, { value: "plan", name: "Plan" }, { value: "unsupported", name: "Future" }],
}] } };
describe("Antigravity native mode feature", () => {
  it("advertises only qualified native identifiers without inferring normalized tool access", () => {
    const catalog = new AntigravityModeCatalog();
    expect(catalog.modes).toEqual([]);
    catalog.observe(setup);
    expect(catalog.modes).toEqual(["default", "auto", "plan"]);
    expect(catalog.revision).toBe(1);
    catalog.observe(setup); expect(catalog.revision).toBe(1);
    catalog.observe({ initialize: { protocolVersion: 1 }, session: {} });
    expect(catalog.modes).toEqual([]); expect(catalog.revision).toBe(2);
    expect(antigravityCapabilities(setup, "connection").effectiveSettings).not.toHaveProperty("toolAccess");
  });
  it("registers closed null-argument actions only for Antigravity", () => {
    expect(compiledProviderFeatureRegistry.refs("antigravity")).toEqual([ANTIGRAVITY_MODE_FEATURE_REF, ANTIGRAVITY_PERMISSIONS_FEATURE_REF]);
    const validate = (actionId: string, args: unknown = null) => compiledProviderFeatureRegistry.validateAction({
      ref: ANTIGRAVITY_MODE_FEATURE_REF, backendKind: "antigravity", actionId, arguments: args,
    });
    expect(validate("set_mode_plan").definition.effects).toEqual({ application: "write", modelUsage: "none", external: "none" });
    expect(() => validate("set_mode_plan", { mode: "plan" })).toThrow("arguments_invalid");
    expect(() => validate("arbitrary_native_mode")).toThrow("action_not_registered");
    expect(() => compiledProviderFeatureRegistry.module(ANTIGRAVITY_MODE_FEATURE_REF, "claude_agent_sdk")).toThrow("backend_mismatch");
    expect(() => compiledProviderFeatureRegistry.module({ ...ANTIGRAVITY_MODE_FEATURE_REF, schemaVersion: 2 }, "antigravity")).toThrow("feature_version_unsupported");
  });
  it("recognizes only exact mode actions for changing an undispatched turn", () => {
    expect(antigravityModeForAction(ANTIGRAVITY_MODE_FEATURE_REF, "keep_native_mode")).toBeNull();
    expect(antigravityModeForAction(ANTIGRAVITY_MODE_FEATURE_REF, "set_mode_plan")).toBe("plan");
    expect(antigravityModeForAction(ANTIGRAVITY_PERMISSIONS_FEATURE_REF, "set_mode_plan")).toBeUndefined();
    expect(antigravityModeForAction({ ...ANTIGRAVITY_MODE_FEATURE_REF, schemaVersion: 2 }, "keep_native_mode")).toBeUndefined();
    expect(antigravityModeForAction(ANTIGRAVITY_MODE_FEATURE_REF, "set_mode_unknown")).toBeUndefined();
  });
  it("registers the exact permission actions only for Antigravity", () => {
    const module = compiledProviderFeatureRegistry.module(ANTIGRAVITY_PERMISSIONS_FEATURE_REF, "antigravity");
    expect(module.operations.map(({ actionId }) => actionId)).toEqual([
      ANTIGRAVITY_DISABLE_SKIP_TOOL_PERMISSIONS, ANTIGRAVITY_ENABLE_SKIP_TOOL_PERMISSIONS,
    ]);
    expect(() => compiledProviderFeatureRegistry.validateAction({
      ref: ANTIGRAVITY_PERMISSIONS_FEATURE_REF, backendKind: "antigravity",
      actionId: ANTIGRAVITY_ENABLE_SKIP_TOOL_PERMISSIONS, arguments: { skipToolPermissions: true },
    })).toThrow("arguments_invalid");
    for (const backendKind of ["pi", "pi_native", "codex_app_server", "claude_agent_sdk", "grok_build", "opencode"] as const) {
      expect(() => compiledProviderFeatureRegistry.module(ANTIGRAVITY_PERMISSIONS_FEATURE_REF, backendKind)).toThrow("backend_mismatch");
    }
  });
});
