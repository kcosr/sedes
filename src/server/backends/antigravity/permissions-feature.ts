import { z } from "zod";
import type { ProviderFeatureRef } from "../../../shared/protocol/provider-feature.js";
import { boundValue } from "../../conversations/payload-policy.js";
import type { ProviderFeatureModule } from "../../provider-features/contracts.js";

export const ANTIGRAVITY_PERMISSIONS_FEATURE_REF = Object.freeze({
  featureId: "antigravity.permissions",
  schemaVersion: 1,
} as const);

export const ANTIGRAVITY_ENABLE_SKIP_TOOL_PERMISSIONS = "enable_skip_tool_permissions";
export const ANTIGRAVITY_DISABLE_SKIP_TOOL_PERMISSIONS = "disable_skip_tool_permissions";

export function antigravitySkipToolPermissionsForAction(ref: ProviderFeatureRef, actionId: string): boolean | undefined {
  if (ref.featureId !== ANTIGRAVITY_PERMISSIONS_FEATURE_REF.featureId ||
      ref.schemaVersion !== ANTIGRAVITY_PERMISSIONS_FEATURE_REF.schemaVersion) return undefined;
  if (actionId === ANTIGRAVITY_ENABLE_SKIP_TOOL_PERMISSIONS) return true;
  if (actionId === ANTIGRAVITY_DISABLE_SKIP_TOOL_PERMISSIONS) return false;
}

const stateSchema = z.strictObject({ skipToolPermissions: z.boolean() });
type AntigravityPermissionsState = z.infer<typeof stateSchema>;

function operation(actionId: string, label: string) {
  return {
    actionId,
    label: { text: label },
    argumentsSchema: z.null(),
    effects: { application: "write", modelUsage: "none", external: "durable_side_effect" },
    confirmation: "none",
    execution: "inline",
  } as const;
}

export const antigravityPermissionsFeatureModule = Object.freeze({
  ref: ANTIGRAVITY_PERMISSIONS_FEATURE_REF,
  backendKind: "antigravity",
  kind: "stateful",
  label: { text: "Antigravity permissions" },
  description: { text: "Choose the permission setting for this thread’s next Antigravity process." },
  presentationSlots: ["thread_details"],
  stateSchema,
  projectState: (state: AntigravityPermissionsState) => boundValue(state),
  operations: [
    operation(ANTIGRAVITY_DISABLE_SKIP_TOOL_PERMISSIONS, "Use native permission policy"),
    operation(ANTIGRAVITY_ENABLE_SKIP_TOOL_PERMISSIONS, "Skip tool permission prompts"),
  ],
} as const satisfies ProviderFeatureModule<AntigravityPermissionsState>);
