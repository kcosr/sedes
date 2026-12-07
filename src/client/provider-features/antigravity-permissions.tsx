import { ShieldCheck } from "lucide-react";
import { useId } from "react";
import type { ProviderFeatureStateEnvelope } from "../../shared/index.js";
import { hasOutstandingBackgroundActivity } from "../../shared/protocol/background-activity.js";
import { menuDescriptionClass } from "@client/components/ui/floating";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuValue,
} from "@client/components/ui/dropdown-menu";
import { cn } from "@client/lib/utils";
import type { ClientProviderFeatureModule } from "./registry.js";

const ref = { featureId: "antigravity.permissions", schemaVersion: 1 } as const;
const nativePolicy = "disable_skip_tool_permissions";
const skipPrompts = "enable_skip_tool_permissions";

export const antigravityPermissionsClientFeature: ClientProviderFeatureModule = {
  ref,
  allowsDisconnectedThreadActions: true,
  renderThreadDetails: input => <AntigravityPermissionControls {...input} />,
};

function AntigravityPermissionControls({
  store, snapshot, capability, featureState, disabled,
}: Parameters<ClientProviderFeatureModule["renderThreadDetails"]>[0]): React.JSX.Element | null {
  const valueId = useId();
  const skipToolPermissions = readSkipToolPermissions(featureState);
  if (skipToolPermissions === undefined) return null;

  const hasBackgroundWork = hasOutstandingBackgroundActivity(snapshot.backgroundActivity);
  const idle = (snapshot.runState === "idle" || snapshot.runState === "failed") && !hasBackgroundWork;
  const advertised = (actionId: string) => capability.operations.some(operation => operation.actionId === actionId);
  const canRestorePolicy = snapshot.runState === "disconnected" && skipToolPermissions &&
    !hasBackgroundWork && advertised(nativePolicy);
  const unavailable = disabled || capability.availability !== "available";
  const selected = skipToolPermissions ? skipPrompts : nativePolicy;
  const available = (actionId: string) => !unavailable && advertised(actionId) &&
    (idle || (canRestorePolicy && actionId === nativePolicy));

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger aria-describedby={valueId}>
        <ShieldCheck aria-hidden="true" />
        Antigravity permissions
        <DropdownMenuValue id={valueId} aria-hidden="true">
          {skipToolPermissions ? "Skip prompts" : "Native policy"}
        </DropdownMenuValue>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <p className={cn(menuDescriptionClass, "m-0 px-2 py-1.5")}>
          Changing this setting reopens this thread’s Antigravity session before its next turn.
        </p>
        {(unavailable || (!idle && !canRestorePolicy)) && <p role="status" className={cn(menuDescriptionClass, "m-0 px-2 py-1.5")}>
          {capability.unavailableReason?.text ?? (unavailable ? "This setting is unavailable right now." : "Wait for the thread to be idle.")}
        </p>}
        <DropdownMenuRadioGroup aria-label="Antigravity permissions" value={selected} onValueChange={actionId => {
          if (actionId === selected || (actionId !== nativePolicy && actionId !== skipPrompts) || !available(actionId)) return;
          void store.perform({ action: "perform_provider_feature", feature: ref, actionId,
            arguments: null, expectedMutationRevision: capability.mutationRevision },
          { waitForPublishedRevision: true }).catch(() => undefined);
        }}>
          <DropdownMenuRadioItem value={nativePolicy} disabled={!available(nativePolicy)}>
            Use native permission policy
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value={skipPrompts} disabled={!available(skipPrompts)}>
            Skip tool permission prompts
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function readSkipToolPermissions(envelope: ProviderFeatureStateEnvelope | undefined): boolean | undefined {
  if (!envelope || envelope.ref.featureId !== ref.featureId || envelope.ref.schemaVersion !== ref.schemaVersion) return undefined;
  const state = envelope.state;
  if (!state || typeof state !== "object" || !("kind" in state) || state.kind !== "object" || state.truncation || state.entries.length !== 1) return undefined;
  const entry = state.entries[0]!;
  return entry.key.text === "skipToolPermissions" && !entry.key.truncation && typeof entry.value === "boolean" ? entry.value : undefined;
}
