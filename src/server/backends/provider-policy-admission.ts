import type { PersistentSidecarServiceRegistry } from "../sidecar/persistent-sidecar-service-registry.js";
import { SidecarOperationError } from "../../internal/sidecar-protocol/operation-registry.js";

interface BackendGrant {
  readonly id: string;
  readonly kind: string;
  readonly generation: number;
  readonly launchDigest: string;
  readonly managedTuiDigest?: string;
  readonly targets: readonly { readonly id: string; readonly generation: number }[];
}

export interface ProviderPolicyAttachment {
  readonly validateAgentToolRoute?: (backendInstanceId: string, endpoint: string, executableDirectory?: string, inheritedPath?: string, mergedPath?: string) => void;
  readonly getExecutionPolicy: () => {
    readonly backends: readonly BackendGrant[];
    readonly capabilities: readonly { readonly id: string; readonly generation: number }[];
  };
  readonly isRecoveryController?: () => boolean;
}

type Stamp = Pick<BackendGrant, "id" | "kind" | "generation" | "launchDigest">;
/** Runtime objects survive controller detach. Their admitted generation cannot
 * be renewed by another lookup, even if the saved ID has since been re-added. */
const admitted = new WeakMap<object, Stamp>();

export type ProviderLaunchAdmission = ReturnType<typeof launchAdmission>;

export function launchAdmission(attachment: ProviderPolicyAttachment, kind: string, id: string, digest: string,
  enabledTargets?: readonly { readonly enabled: boolean; readonly templateId: string }[]) {
  const read = () => {
    if (attachment.isRecoveryController?.()) throw denied();
    const grant = attachment.getExecutionPolicy().backends.find(grant => grant.id === id && grant.kind === kind);
    if (!grant || grant.launchDigest !== digest || !grant.targets.length || enabledTargets?.some(target =>
      target.enabled && !grant.targets.some(item => item.id === target.templateId))) throw denied();
    return grant;
  };
  const grant = read();
  const assertCurrent = () => { if (read().generation !== grant.generation) throw denied(); };
  const isInstalled = (services: PersistentSidecarServiceRegistry) => services.hasInstalledBackend(id, kind, grant.generation, digest);
  return {
    assertCurrent, isInstalled,
    isGenerationInstalled: (services: PersistentSidecarServiceRegistry) => services.hasInstalledBackend(id, kind, grant.generation),
    matchesGeneration(host: object) {
      const previous = admitted.get(host);
      return previous?.id === id && previous.kind === kind && previous.generation === grant.generation;
    },
    assertInstalled(services: PersistentSidecarServiceRegistry) {
      if (!isInstalled(services)) throw denied();
    },
    bind(host: object) {
      assertCurrent();
      const prior = admitted.get(host);
      if (prior && (prior.id !== id || prior.kind !== kind || prior.generation !== grant.generation || prior.launchDigest !== digest)) throw denied();
      admitted.set(host, { id, kind, generation: grant.generation, launchDigest: digest });
    },
  };
}

/** A status read reports the resident launch contract even after desired policy changes. */
export function observedLaunchDigest(host?: object): string | undefined {
  return host && admitted.get(host)?.launchDigest;
}

/** Pin one installed target strictly for inspecting an existing resource.
 * It grants neither a launch nor a policy write on a recovery attachment. */
export function existingTargetInspection(services: PersistentSidecarServiceRegistry, epoch: number,
  kind: string, id: string, targetId: string, source: { host: object; opensAdmittedEndpoint: boolean } | { launchDigest: string }): () => void {
  const read = () => services.inspectInstalledBackendTarget(epoch, id, kind, targetId);
  const initial = read();
  if (!initial) throw denied();
  let requiredDigest: string | undefined;
  if ("host" in source) {
    const original = admitted.get(source.host);
    if (!original || original.id !== id || original.kind !== kind || original.generation !== initial.generation) throw denied();
    // Existing work belongs to this admitted backend generation. Opening a
    // new transport additionally needs the originally admitted endpoint.
    if (source.opensAdmittedEndpoint) requiredDigest = original.launchDigest;
  } else requiredDigest = source.launchDigest;
  if (requiredDigest !== undefined && initial.launchDigest !== requiredDigest) throw denied();
  return () => {
    const current = read();
    if (!current || current.generation !== initial.generation || current.targetGeneration !== initial.targetGeneration ||
        (requiredDigest !== undefined && current.launchDigest !== requiredDigest)) throw new SidecarOperationError("backend_inspection_authority_changed");
  };
}

export function currentBackendGrant(attachment: ProviderPolicyAttachment, host: object): BackendGrant {
  if (attachment.isRecoveryController?.()) throw denied();
  const original = admitted.get(host);
  const grant = original && attachment.getExecutionPolicy().backends.find(grant => grant.kind === original.kind &&
    grant.id === original.id && grant.generation === original.generation);
  if (!grant || !grant.targets.length) throw denied();
  return grant;
}

function denied(): SidecarOperationError {
  return new SidecarOperationError("backend_policy_denied", false);
}
