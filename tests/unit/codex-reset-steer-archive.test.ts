import { afterEach, describe, expect, it } from "vitest";
import codexUdsConfiguration from "../../config/legacy-import/server.codex-uds.example.json";
import { CodexBackendModule } from "../../src/server/backends/codex/codex-backend-module.js";
import { CodexRegisteredArchiveRelease } from "../../src/server/backends/codex/runtime/codex-runtime-receipt-store.js";
import { BackendConfigurationRepository } from "../../src/server/db/repositories/backend-configuration-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ProviderFeatureMutationRepository } from "../../src/server/db/repositories/provider-feature-mutation-repository.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { resetReservedSteer } from "../support/codex-reset-steer-fixture.js";
import { importLegacyDatabaseConfigurationFixture } from "../support/database-configuration-fixture.js";
import { freshNormalizedDatabase } from "../support/database-snapshot.js";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

function fixture(mode: "steer" | "queue" | "resend" | "promoted" = "steer") {
  const database = freshNormalizedDatabase();
  cleanups.push(() => database.close());
  const configuration = parseResolvedBackendConfiguration(codexUdsConfiguration);
  const { scope } = importLegacyDatabaseConfigurationFixture(database,
    { configuration, localWorkspaceRoots: ["/tmp"], sourceLabel: "archive-fixture" }, 200);
  const profile = new BackendConfigurationRepository(database).listProfiles(scope)[0]!;
  const inventory = new InventoryRepository(database);
  const environment = inventory.updateEnvironmentAvailability(scope, profile.executionEnvironmentId, { available: true, now: 210 });
  const workspace = inventory.upsertWorkspace(scope, { environmentId: profile.executionEnvironmentId,
    canonicalPath: "/tmp/archive-fixture", displayName: "Archive fixture", project: { kind: "new", name: "Archive fixture" },
    available: true, trustState: "trusted", environmentConfigurationRevision: environment.configurationRevision, now: 211 });
  const bindings = new ConversationBindingRepository(database);
  const { id } = bindings.createUnboundThread(scope, { id: "app", connectionProfileId: profile.id,
    workspaceId: workspace.id, title: "Reset Steer", now: 220 });
  bindings.bindDiscoveredConversation(scope, id, { backendConversationId: "native", now: 221 });
  const reset = resetReservedSteer(database, scope, id, mode);
  const target = { applicationThreadId: id, nativeThreadId: "native", connectionProfileId: profile.id };
  const release = new CodexRegisteredArchiveRelease(reset.authority.scope, target, "replacement", () => true);
  const module = new CodexBackendModule();
  const blocked = (evidence?: object) => module.hasDurableArchiveWork(database, scope, id, evidence);
  const accept = (operationId: string, backendCorrelation: string) => new SubmissionCompletionRepository(database)
    .recordAccepted(scope, id, { operationId, backendCorrelation, acceptedAt: Date.now() });
  return { ...reset, database, scope, id, target, release, blocked, accept };
}

describe("remote Codex archive after Force reset", () => {
  it("allows only a fresh registered release without changing recovery or allowing replay", () => {
    const { authority, id, target, store, blocked, release, reservation, accept } = fixture();
    accept("later", "later");
    const pending = store.pending(authority);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(store.reconcileReleasedThread(authority.scope, target)).toBe(true);
    expect(blocked()).toBe(true);
    expect(blocked({ ...release })).toBe(true);
    expect(store.reconcileReleasedThread(authority.scope, target, release.runtimeId)).toBe(true);
    expect(blocked(release)).toBe(false);
    expect(blocked()).toBe(true);
    expect(store.hasPendingForThread(authority.scope, id)).toBe(true);
    for (const runtimeId of [authority.runtimeId, release.runtimeId]) {
      expect(() => store.reserve({ ...authority, runtimeId }, { ...reservation, operationId: "retry" })).toThrow("steer_abandoned");
    }
    expect(store.pending(authority)).toEqual(pending);
    expect(() => store.compactRetiredRuntime(authority, { disposition: "confirmed_retired", runtimeId: authority.runtimeId,
      retirementOperationId: "retired", retiredAt: 500 })).toThrow("retirement_unreconciled");
  });

  it.each(["operation", "correlation"])("follows a reserved linked attempt through reset and checks acceptance by its %s", match => {
    const { blocked, release, operationId, reservation, accept, store, authority } = fixture("resend");
    const alias = reservation.correlation.applicationOperationId;
    expect(alias).not.toBe(operationId);
    expect(blocked()).toBe(true);
    expect(blocked(release)).toBe(false);
    expect(() => store.reserve(authority, reservation)).toThrow("steer_abandoned");
    accept(match === "correlation" ? "other" : alias, match === "operation" ? "other" : alias);
    expect(blocked(release)).toBe(true);
    expect(store.pending(authority)).toMatchObject([{ state: "reserved", correlation: { applicationOperationId: alias } }]);
  });

  it("does not infer a link when a queued input was later steered under a different operation", () => {
    const { blocked, release, item, operationId } = fixture("queue");
    expect(item.mutationId).not.toBe(operationId);
    expect(blocked(release)).toBe(true);
  });

  it.each(["steer", "resend", "promoted"] as const)("resolves a recorded native timeout after a confirmed %s reset", scenario => {
    const { store, authority, reservation, blocked, target, release, item, operationId } = fixture(scenario);
    if (scenario === "promoted") expect(item.mutationId).not.toBe(operationId);
    const timeout = { method: reservation.method, operationId: reservation.operationId, status: "failed" as const,
      failure: { kind: "delivery" as const, code: "codex_rpc_request_timeout", delivery: "sent_outcome_unknown" as const, generation: 1 } };
    store.recordOutcome(authority, timeout);
    expect(store.reconcileReleasedThread(authority.scope, target, release.runtimeId)).toBe(true);
    expect(blocked(release)).toBe(false);
    expect(store.pending(authority)).toEqual([]);
    expect(store.recordOutcome(authority, timeout)).toBe("recorded");
    expect(() => store.reserve(authority, reservation)).toThrow("steer_abandoned");
  });

  it("requires the promoted queue abandonment fingerprint and rejects acceptance under either identity", () => {
    for (const conflict of ["fingerprint", "queue", "steer"]) {
      const { store, authority, reservation, database, accept, operationId, item } = fixture("promoted");
      store.recordOutcome(authority, { method: reservation.method, operationId: reservation.operationId, status: "failed",
        failure: { kind: "delivery", code: "codex_rpc_request_timeout", delivery: "sent_outcome_unknown", generation: 1 } });
      if (conflict === "fingerprint") database.exec(`UPDATE mutation_receipts SET request_fingerprint = lower(hex(zeroblob(32)))
        WHERE operation_kind = 'queued_input_abandonment'`);
      else accept("other", conflict === "steer" ? operationId : item.mutationId);
      expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
      expect(store.pending(authority)).toHaveLength(1);
    }
  });

  it("does not let stale evidence create work or suppress an outstanding feature mutation", () => {
    const { database, id, scope, release, blocked } = fixture();
    const stale = new CodexRegisteredArchiveRelease(release.scope, release.target, release.runtimeId, () => false);
    expect(blocked(stale)).toBe(true);
    database.exec("DELETE FROM codex_runtime_receipts");
    expect(blocked(stale)).toBe(false);
    new ProviderFeatureMutationRepository(database).prepare(scope, {
      applicationThreadId: id, mutationId: "feature", featureId: "execution-settings", schemaVersion: 1, actionId: "set-model",
      requestFingerprint: "a".repeat(64), expectedThreadRevision: 0, expectedMutationRevision: 0,
      desiredPostcondition: { model: "test-model" }, now: Date.now(),
    });
    expect(blocked(release)).toBe(true);
  });

  it("rejects stale, same-runtime, wrong-scope and mismatched binding evidence", () => {
    const { authority, release, target, blocked } = fixture();
    const proof = (scope = release.scope, binding = target, runtimeId = release.runtimeId, current = true) =>
      new CodexRegisteredArchiveRelease(scope, binding, runtimeId, () => current);
    expect(blocked(proof())).toBe(false);
    expect(blocked(proof(undefined, undefined, authority.runtimeId))).toBe(true);
    expect(blocked(proof(undefined, undefined, undefined, false))).toBe(true);
    for (const key of ["tenantId", "principalId", "executionEnvironmentId", "backendInstanceId"]) {
      expect(blocked(proof({ ...release.scope, [key]: "other" }))).toBe(true);
    }
    for (const key of ["applicationThreadId", "nativeThreadId", "connectionProfileId"]) {
      expect(blocked(proof(undefined, { ...target, [key]: "other" }))).toBe(true);
    }
  });

  it.each([
    ["failed and acknowledged queue alone", "DELETE FROM mutation_receipts"],
    ["no queue marker", "DELETE FROM mutation_receipts WHERE operation_kind = 'queued_input_abandonment'"],
    ["no Steer receipt", "DELETE FROM mutation_receipts WHERE operation_kind = 'conversation_steer'"],
    ["no affected thread", "DELETE FROM thread_force_reset_affected_threads"],
    ["different reset", "UPDATE mutation_receipts SET result_json = json_set(result_json, '$.forceResetMutationId', 'other') WHERE operation_kind = 'conversation_steer'"],
    ["different operation", "UPDATE mutation_receipts SET result_json = json_set(result_json, '$.operationId', 'other') WHERE operation_kind = 'queued_input_abandonment'"],
    ["different queue entry", "UPDATE queued_inputs SET id = 'other'"],
    ["no acknowledgement", "UPDATE queued_inputs SET failure_acknowledged_at = NULL"],
    ["corrupt marker", "UPDATE mutation_receipts SET request_fingerprint = lower(hex(zeroblob(32))) WHERE operation_kind = 'queued_input_abandonment'"],
    ["replayable marker", "UPDATE mutation_receipts SET replayable = 1 WHERE operation_kind = 'queued_input_abandonment'"],
    ["accepted Steer", "UPDATE mutation_receipts SET result_code = 'accepted' WHERE operation_kind = 'conversation_steer'"],
    ["wrong method", "UPDATE codex_runtime_receipts SET method = 'turn/start'"],
    ["start", "UPDATE codex_runtime_receipts SET kind = 'start', method = 'turn/start'"],
    ["foreign runtime scope", "UPDATE codex_runtime_receipts SET execution_environment_id = 'other'"],
    ["changed binding", "UPDATE conversation_bindings SET backend_conversation_id = 'other'"],
  ])("keeps the reservation blocking with %s", (_, sql) => {
    const { database, blocked, release } = fixture();
    database.exec(sql);
    expect(blocked(release)).toBe(true);
  });

  it.each(["operation", "correlation", "both"])("blocks conflicting acceptance by %s", match => {
    const { accept, operationId, blocked, release } = fixture();
    accept(match === "correlation" ? "other" : operationId, match === "operation" ? "other" : operationId);
    expect(blocked(release)).toBe(true);
  });

  it("keeps unrelated work and competing claims blocking, even a reconciled competitor", () => {
    const { store, authority, reservation, blocked, release, database } = fixture();
    const other = { ...authority, runtimeId: "other" };
    store.reserve(other, { ...reservation, operationId: "wire", correlation: {
      ...reservation.correlation, applicationOperationId: "unrelated" } });
    expect(blocked(release)).toBe(true);
    store.recordOutcome(other, { operationId: "wire", status: "completed", method: reservation.method,
      receipt: { result: { turnId: "turn" }, generation: 1, inboundSequence: 1 } });
    store.reconcile(other, "wire", () => {});
    expect(blocked(release)).toBe(false);
    database.prepare("UPDATE codex_runtime_receipts SET application_operation_id = ? WHERE runtime_id = ?")
      .run(reservation.correlation.applicationOperationId, other.runtimeId);
    expect(blocked(release)).toBe(true);
  });

  it.each(["success", "timeout"])("preserves a late %s and blocks archive even if application evidence changes", outcome => {
    const { store, authority, reservation, operationId, blocked, release, accept, target } = fixture();
    expect(blocked(release)).toBe(false);
    const { method, operationId: wire } = reservation;
    const observed = outcome === "success"
      ? { operationId: wire, method, status: "completed" as const, receipt: { result: { turnId: "turn" }, generation: 1, inboundSequence: 1 } }
      : { operationId: wire, method, status: "failed" as const, failure: { kind: "delivery" as const, code: "timeout",
        delivery: "sent_outcome_unknown" as const, generation: 1 } };
    expect(store.recordOutcome(authority, observed)).toBe("recorded");
    expect(blocked(release)).toBe(true);
    accept(operationId, operationId);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(store.reconcileReleasedThread(authority.scope, target, release.runtimeId)).toBe(true);
    expect(blocked(release)).toBe(true);
    expect(store.pending(authority)).toMatchObject([{ state: "recorded", outcome: { status: observed.status } }]);
    expect(store.recordOutcome(authority, observed)).toBe("recorded");
  });
});
