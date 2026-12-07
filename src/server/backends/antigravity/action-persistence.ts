import { threadTitleInputSchema } from "../../../shared/protocol/api.js";
import type { ProviderFeatureRef } from "../../../shared/protocol/provider-feature.js";
import { createHash } from "node:crypto";
import type { ThreadActionPersistenceProvider, ThreadPerformAction } from "../../conversations/thread-mutation-gateway.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { QUIET_THREAD_PROVIDER_FEATURE_CONCURRENCY, type ProviderFeatureConcurrency } from "../../provider-features/contracts.js";
import type { CompiledBackendModelPolicy } from "../model-policy.js";
import { antigravityModelIsAllowed, decodeAntigravityModelSetting } from "./model-selection.js";
import type { AntigravityDesiredSettings, AntigravityThreadRepository, AntigravityThreadTarget } from "./thread-repository.js";
import { ProviderFeatureMutationRepository } from "../../db/repositories/provider-feature-mutation-repository.js";
import { compiledProviderFeatureRegistry } from "../../provider-features/compiled-provider-feature-registry.js";
import { ANTIGRAVITY_MODE_FEATURE_REF, antigravityModeForAction } from "./mode-feature.js";
import { AntigravityModeCatalog } from "./mode-catalog.js";
import { antigravitySkipToolPermissionsForAction } from "./permissions-feature.js";

type FeatureOperation = Extract<ThreadPerformAction, { action: "perform_provider_feature" }>;

type FeatureMutation = {
  readonly mutationId: string;
  readonly expectedThreadRevision: number;
  readonly operation: FeatureOperation;
};

export class AntigravityActionPersistence implements ThreadActionPersistenceProvider {
  constructor(
    readonly settings: AntigravityThreadRepository,
    readonly scope: RequestScope,
    readonly backendInstanceId: string,
    readonly modelPolicy: CompiledBackendModelPolicy,
    readonly modes: AntigravityModeCatalog = new AntigravityModeCatalog(),
    readonly permissionSkipAllowed: () => boolean = () => false,
  ) {}

  async afterInterruptAccepted(): Promise<boolean> { return false; }
  async afterPersistAccepted(): Promise<void> {}
  providerFeatureConcurrency(feature: ProviderFeatureRef, actionId: string): ProviderFeatureConcurrency {
    return antigravitySkipToolPermissionsForAction(feature, actionId) === false
      ? { kind: "quiet_thread", allowDisconnected: true, allowUndispatchedQueue: true }
      : QUIET_THREAD_PROVIDER_FEATURE_CONCURRENCY;
  }

  providerFeatureRuntime(operation: FeatureOperation, backingState: AntigravityThreadTarget["backingState"]): "retired" | undefined {
    if (backingState === "bound" &&
        antigravitySkipToolPermissionsForAction(operation.feature, operation.actionId) !== undefined) return "retired";
  }

  isLocalOperation(operation: ThreadPerformAction): boolean {
    return operation.action === "set_setting" && (operation.settingId === "model" || operation.settingId === "thinking_level");
  }

  driverAction(): never { throw unsupportedAction(); }

  replayProviderFeature(scope: RequestScope, applicationThreadId: string, input: FeatureMutation) {
    this.#assertScope(scope);
    const receipt = new ProviderFeatureMutationRepository(this.settings.database).find(scope, input.mutationId);
    if (!receipt) return undefined;
    if (receipt.applicationThreadId !== applicationThreadId || receipt.featureId !== input.operation.feature.featureId ||
        receipt.schemaVersion !== input.operation.feature.schemaVersion || receipt.actionId !== input.operation.actionId ||
        receipt.requestFingerprint !== fingerprint(applicationThreadId, input) || receipt.state !== "accepted") throw changed();
    // Scope alone is insufficient if the caller addresses another backend's
    // accepted receipt. The owning thread must still belong to this module.
    if (this.settings.target(scope, applicationThreadId).backendInstanceId !== this.backendInstanceId) throw changed();
    return { applicationOperationId: receipt.mutationId };
  }

  async performProviderFeature(scope: RequestScope, applicationThreadId: string, input: FeatureMutation & { readonly now: number }) {
    this.#assertScope(scope);
    const replay = this.replayProviderFeature(scope, applicationThreadId, input);
    if (replay) return replay;
    const requestFingerprint = fingerprint(applicationThreadId, input);
    return this.settings.database.transaction(() => {
      const desired = this.#desiredFeatureChange(input.operation);
      const target = this.settings.target(scope, applicationThreadId);
      const current = this.settings.get(scope, applicationThreadId);
      if (target.backendInstanceId !== this.backendInstanceId || target.revision !== input.expectedThreadRevision ||
          current.backendInstanceId !== this.backendInstanceId || current.revision !== input.operation.expectedMutationRevision ||
          (target.backingState !== "bound" && target.backingState !== "unbound")) throw changed();
      const receipts = new ProviderFeatureMutationRepository(this.settings.database);
      const receipt = receipts.prepare(scope, { applicationThreadId, mutationId: input.mutationId,
        featureId: input.operation.feature.featureId, schemaVersion: input.operation.feature.schemaVersion, actionId: input.operation.actionId,
        expectedThreadRevision: input.expectedThreadRevision, expectedMutationRevision: input.operation.expectedMutationRevision,
        requestFingerprint, desiredPostcondition: desired, now: input.now });
      if (receipt.state !== "prepared") throw changed();
      if ("skipToolPermissions" in desired) {
        this.settings.updateSkipToolPermissions(scope, applicationThreadId, {
          expectedRevision: current.revision, skipToolPermissions: desired.skipToolPermissions, now: input.now,
        });
      } else {
        this.settings.updateDesired(scope, applicationThreadId, { expectedRevision: current.revision,
          desired: { modelId: current.modelId, thinkingLevel: current.thinkingLevel, modeId: desired.modeId }, now: input.now });
      }
      const updated = this.settings.database.prepare(`UPDATE application_threads SET revision = revision + 1, updated_at = max(updated_at, ?)
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ? AND backend_instance_id = ? AND revision = ?`)
        .run(input.now, scope.tenantId, scope.principalId, applicationThreadId, this.backendInstanceId, input.expectedThreadRevision);
      if (updated.changes !== 1) throw changed();
      const generation = this.settings.database.prepare(`UPDATE principal_generations SET inventory_generation = inventory_generation + 1
        WHERE tenant_id = ? AND principal_id = ?`).run(scope.tenantId, scope.principalId);
      if (generation.changes !== 1) throw new Error("antigravity_inventory_generation_missing");
      receipts.accept(scope, input.mutationId, { requestFingerprint, result: desired, now: input.now });
      return { applicationOperationId: input.mutationId };
    })();
  }

  #desiredFeatureChange(operation: FeatureOperation): { modeId: string | null } | { skipToolPermissions: boolean } {
    compiledProviderFeatureRegistry.validateAction({ ref: operation.feature, backendKind: "antigravity",
      actionId: operation.actionId, arguments: operation.arguments });
    const skipToolPermissions = antigravitySkipToolPermissionsForAction(operation.feature, operation.actionId);
    if (skipToolPermissions !== undefined) {
      if (skipToolPermissions && !this.permissionSkipAllowed()) {
        throw new DomainError("invalid_transition", "This Antigravity backend does not allow skipping tool permissions.");
      }
      return { skipToolPermissions };
    }
    if (operation.feature.featureId !== ANTIGRAVITY_MODE_FEATURE_REF.featureId) throw unsupportedAction();
    const modeId = antigravityModeForAction(operation.actionId);
    if (modeId === undefined || (modeId !== null && !this.modes.allows(modeId))) throw unsupportedAction();
    return { modeId };
  }

  #assertScope(scope: RequestScope): void {
    if (scope.tenantId !== this.scope.tenantId || scope.principalId !== this.scope.principalId) throw changed();
  }

  persistLocalRename(scope: RequestScope, applicationThreadId: string,
    input: Parameters<NonNullable<ThreadActionPersistenceProvider["persistLocalRename"]>>[2]): void {
    this.#assertScope(scope);
    const { now } = input;
    const parsedTitle = threadTitleInputSchema.safeParse(input.title);
    if (!parsedTitle.success) throw unsupportedAction();
    const title = parsedTitle.data;
    this.settings.database.transaction(() => {
      const target = this.settings.target(scope, applicationThreadId);
      if (target.backendInstanceId !== this.backendInstanceId ||
          (target.backingState !== "unbound" && target.backingState !== "bound")) throw changed();
      const updated = this.settings.database.prepare(`
        UPDATE application_threads SET title = ?, revision = revision + 1, updated_at = max(updated_at, ?)
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ? AND backend_instance_id = ?
      `).run(title, now, scope.tenantId, scope.principalId, applicationThreadId, this.backendInstanceId);
      if (updated.changes !== 1) throw changed();
      this.settings.markLocalTitleOverride(scope, applicationThreadId, now);
      const generation = this.settings.database.prepare(`
        UPDATE principal_generations SET inventory_generation = inventory_generation + 1
        WHERE tenant_id = ? AND principal_id = ?
      `).run(scope.tenantId, scope.principalId);
      if (generation.changes !== 1) throw new Error("antigravity_inventory_generation_missing");
    })();
  }

  persistAccepted(scope: RequestScope, applicationThreadId: string, input: Parameters<ThreadActionPersistenceProvider["persistAccepted"]>[2]): void {
    if (scope.tenantId !== this.scope.tenantId || scope.principalId !== this.scope.principalId) throw changed();
    const { operation, expectedThreadRevision, settingsGuard, now } = input;
    if (operation.action !== "set_setting" || !this.isLocalOperation(operation) || !operation.value || settingsGuard.kind !== "staged") {
      throw unsupportedAction();
    }
    const value = operation.value;
    this.settings.database.transaction(() => {
      const target = this.settings.target(scope, applicationThreadId);
      if (target.backendInstanceId !== this.backendInstanceId || target.revision !== expectedThreadRevision ||
          (target.backingState !== "unbound" && target.backingState !== "bound")) throw changed();
      const current = this.settings.get(scope, applicationThreadId);
      let desired: AntigravityDesiredSettings;
      if (operation.settingId === "model") {
        let selection;
        try { selection = decodeAntigravityModelSetting(value); } catch { throw unsupportedAction(); }
        const [connectionId, modelId, thinkingLevel] = selection;
        if (connectionId !== target.connectionProfileId) throw unsupportedAction();
        desired = { modelId, thinkingLevel, modeId: current.modeId };
      } else {
        desired = { modelId: current.modelId, thinkingLevel: value, modeId: current.modeId };
      }
      // A model without an admitted default effort can be staged with its
      // effort unresolved. Submission still requires a complete live tuple.
      if ((operation.settingId === "thinking_level" || desired.thinkingLevel !== null) && !antigravityModelIsAllowed(this.modelPolicy, desired)) {
        throw unsupportedAction();
      }
      this.settings.updateDesired(scope, applicationThreadId, { expectedRevision: settingsGuard.expectedRevision, desired, now });
      const updated = this.settings.database.prepare(`
        UPDATE application_threads SET revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ? AND backend_instance_id = ? AND revision = ?
      `).run(now, scope.tenantId, scope.principalId, applicationThreadId, this.backendInstanceId, expectedThreadRevision);
      if (updated.changes !== 1) throw changed();
    })();
  }
}

function fingerprint(applicationThreadId: string, input: FeatureMutation): string {
  return createHash("sha256").update(JSON.stringify([applicationThreadId, input.expectedThreadRevision, input.operation])).digest("hex");
}

function unsupportedAction(): DomainError {
  return new DomainError("invalid_transition", "The Antigravity action or setting value is unavailable.");
}

function changed(): DomainError {
  return new DomainError("conflict", "The Antigravity thread or settings changed in another client.");
}
