import { ConfigurationProjection } from "../../src/server/configuration-admin/configuration-projection.js";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import { applyBackendNormalizationMigration, applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import { OverlayRepository } from "../support/schema9/overlay-repository.js";
import { ThreadInventoryService } from "../support/schema9/thread-inventory-service.js";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { BackendConfigurationRepository } from "../../src/server/db/repositories/backend-configuration-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { ConversationCreationRepository } from "../../src/server/db/repositories/conversation-creation-repository.js";
import { ConversationCreationProvenanceRepository } from "../../src/server/db/repositories/conversation-creation-provenance-repository.js";
import { ThreadForceResetRepository } from "../../src/server/db/repositories/thread-force-reset-repository.js";
import { DatabaseCodexAgentToolCliEnvironmentProvider, withCodexAgentToolCliEnvironment } from "../../src/server/backends/codex/codex-agent-tool-cli-environment.js";
import { serializeCodexBindingDetail } from "../../src/server/backends/codex/codex-binding-codec.js";
import { runCreationProvenanceCli } from "../../src/cli/creation-provenance-cli.js";
import { compiledBackendModuleCatalog } from "../../src/server/backends/compiled-module-catalog.js";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { importLegacyDatabaseConfigurationFixture } from "../support/database-configuration-fixture.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
import { CodexThreadExecutionSettingsRepository } from "../../src/server/backends/codex/codex-thread-execution-settings-repository.js";

const databases: Database.Database[] = [];
const directories: string[] = [];
const migratedAbandonedAttemptDefaults = {
  notification_origin_json: null,
  has_thread_reference_body: 0,
  initial_rename_state: "not_sent",
  initial_rename_operation_id: null,
  initial_rename_title: null,
};
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function buildDatabase(migrateLatest: boolean, filename: string) {
  const database = openOverlayDatabase(filename);
  const scope = new SingleUserIdentityProvider(database).getScope();
  const legacy = new ThreadInventoryService(new OverlayRepository(database));
  const environment = legacy.getLocalEnvironment(scope);
  const workspace = legacy.rememberWorkspace(scope, { environmentId: environment.id,
    canonicalPath: "/tmp/provenance-regression", displayName: "Provenance", availability: "available", trustState: "trusted" }, 10);
  const configuration = parseResolvedBackendConfiguration({ schemaVersion: 10,
    executionEnvironments: [{ id: environment.id, kind: "local", label: "Local" }],
    backends: [{ id: "codex-proof", kind: "codex_app_server", label: "Codex", enabled: true, modelPolicy: { type: "catalog" },
      moduleConfiguration: { connection: { ownership: "owned", channel: { type: "process_stdio", executablePath: "/usr/bin/false", workingDirectory: "/tmp" } },
        policy: { allowedSandboxModes: ["read-only"], allowedNetworkAccess: ["disabled", "enabled"], allowedApprovalPolicies: ["never"], allowedApprovalReviewers: ["user"] } } },
      { id: "pi-proof", kind: "pi", label: "Pi", enabled: true, modelPolicy: { type: "catalog" } }],
    targets: [{ id: "codex-proof-target", kind: "codex_app_server", label: "Codex", backendInstanceId: "codex-proof",
      executionEnvironmentId: environment.id, enabled: true, moduleConfiguration: { defaults: { sandboxMode: "read-only", networkAccess: "enabled",
        approvalPolicy: "never", approvalReviewer: "user", model: { type: "fixed", modelId: "test-model" } } } }, { id: "pi-proof-target", kind: "pi_sdk", label: "Pi",
        backendInstanceId: "pi-proof", executionEnvironmentId: environment.id, enabled: true }], defaultTargetId: "pi-proof-target",
  });
  applyBackendNormalizationMigration(database, { configuration, quiescentCutoverConfirmed: true, appliedAt: 20 });
  applyDatabaseMigrations(database, backendNormalizedMigrations.filter(value => migrateLatest || value.version < 142));
  if (migrateLatest) {
    importLegacyDatabaseConfigurationFixture(database, { configuration, localWorkspaceRoots: ["/tmp"], sourceLabel: "Provenance regression" }, 25);
  } else {
    database.transaction(() => {
      new ConfigurationProjection(database, {}).adoptLegacyOwnership(scope);
      new BackendConfigurationRepository(database).reconcile(scope, configuration, {localWorkspaceRoots:["/tmp"], now:25});
    })();
  }
  const profile = new BackendConfigurationRepository(database).listProfiles(scope).find(row => row.backendInstanceId === "codex-proof")!;
  const bindings = new ConversationBindingRepository(database);
  const thread = bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: profile.id, title: "Proof", now: 30 });
  const threadId = thread.id;
  // This fixture intentionally retains schema 141 for the provenance migration.
  // Seed its historical columns directly; the current repository requires 154.
  database.prepare(`INSERT INTO codex_thread_execution_settings
    (tenant_id, owner_principal_id, application_thread_id, desired_model, desired_reasoning_effort,
     desired_service_tier, desired_sandbox_mode, desired_network_access, desired_approval_policy,
     desired_approval_reviewer, effective_confirmation_state, revision, created_at, updated_at)
    VALUES (?, ?, ?, 'test-model', 'low', 'standard', 'read-only', 'enabled', 'never', 'user', 'unconfirmed', 0, 30, 30)`)
    .run(scope.tenantId, scope.principalId, threadId);
  return { database, data: { scope, threadId } };
}

const memoryDatabase = databaseSnapshotFixture((migrateLatest: boolean) => buildDatabase(migrateLatest, ":memory:"));

function fixture(migrateLatest = true, filename = ":memory:") {
  const { database, data: { scope, threadId } } = filename === ":memory:"
    ? memoryDatabase(migrateLatest)
    : buildDatabase(migrateLatest, filename);
  databases.push(database);
  const bindings = new ConversationBindingRepository(database);
  const creation = new ConversationCreationRepository(database);
  const nativeId = "01a128fe-18dd-7692-9de2-eaba461aa90c";
  const detail = serializeCodexBindingDetail({ threadId: nativeId, sessionId: "native-session-proof", correlationAncestorThreadIds: [], nativeAncestry: null });
  // Build upgrade inputs with the schema that actually wrote the records.
  // Historical databases do not contain current creation repository columns.
  const seedHistoricalAttempt = (phase: "external_call_started" | "conversation_identified" | "recovery_required") => {
    const identified = phase !== "external_call_started";
    const recovering = phase === "recovery_required";
    database.transaction(() => {
      database.prepare(`INSERT INTO conversation_creation_attempts (
        tenant_id, owner_principal_id, application_thread_id, attempt_id, mutation_id, backend_instance_id,
        connection_profile_id, execution_environment_id, creation_kind, source_kind, initial_input_text,
        backend_creation_correlation, phase, prepared_at, external_call_started_at,
        provisional_backend_conversation_id, provisional_opaque_binding_detail, reconciliation_token, retry_anchor, diagnostic
      ) SELECT tenant_id, owner_principal_id, id, 'attempt', 'create-operation', backend_instance_id,
        connection_profile_id, environment_id, 'first_input', 'direct_input', 'Original request',
        'create-correlation', ?, 40, 50, ?, ?, ?, ?, ?
        FROM application_threads WHERE tenant_id=? AND owner_principal_id=? AND id=?`)
        .run(phase, identified ? nativeId : null, identified ? detail : null,
          recovering ? "first-token" : identified ? "create-token" : null, recovering ? "anchor" : null,
          recovering ? "Transport lost" : null, scope.tenantId, scope.principalId, threadId);
      database.prepare(`UPDATE application_threads SET backing_state=?, revision=?, updated_at=?
        WHERE tenant_id=? AND owner_principal_id=? AND id=?`)
        .run(recovering ? "creation_unknown" : "creating", recovering ? 5 : identified ? 3 : 2,
          recovering ? 90 : identified ? 60 : 50, scope.tenantId, scope.principalId, threadId);
    })();
  };
  const prepare = () => {
    creation.prepare(scope, threadId, { attemptId: "attempt", mutationId: "create-operation", expectedThreadRevision: 0,
      creationKind: "first_input", sourceKind: "direct_input", initialInputText: "Original request", initialAttachmentIds: [],
      backendCreationCorrelation: "create-correlation", now: 40 });
    creation.markExternalCallStarted(scope, threadId, "attempt", 50);
  };
  const identify = () => creation.recordConversationIdentified(scope, threadId, "attempt", {
    backendConversationId: nativeId, opaqueBindingDetail: detail, reconciliationToken: "create-token", now: 60 });
  const bind = () => bindings.bindProviderAssignedConversation(scope, threadId, { attemptId: "attempt", backendConversationId: nativeId, boundAt: 70 });
  const abandon = () => {
    if (!migrateLatest) {
      // Seed the schema-141 reset result. Current reset code requires the latest
      // schema, while these fixtures must retain the pre-provenance evidence.
      const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const blockerFingerprint = hash({ blockers: [
        ["creation_attempt", threadId, "attempt", "recovery_required"],
        ["thread_creation_state", threadId, threadId, "creation_unknown"],
      ], promotedTasks: [] });
      database.transaction(() => {
        database.prepare(`INSERT INTO thread_force_reset_receipts(
          tenant_id,principal_id,thread_id,mutation_id,request_fingerprint,blocker_fingerprint,blocker_summary_json,reset_at
        ) VALUES (?,?,?,'reset',?,?,?,100)`).run(scope.tenantId, scope.principalId, threadId,
          hash(["thread_force_reset", 1, threadId, blockerFingerprint]), blockerFingerprint,
          JSON.stringify([{ kind: "creation_attempt", count: 1 }, { kind: "thread_creation_state", count: 1 }]));
        database.prepare(`INSERT INTO thread_force_reset_affected_threads(
          tenant_id,principal_id,reset_mutation_id,thread_id
        ) VALUES (?,?,'reset',?)`).run(scope.tenantId, scope.principalId, threadId);
        database.prepare(`UPDATE conversation_creation_attempts
          SET force_reset_at=100,force_reset_mutation_id='reset',
            diagnostic='The user force-reset this unresolved Sedes creation.'
          WHERE tenant_id=? AND owner_principal_id=? AND application_thread_id=? AND attempt_id='attempt'`)
          .run(scope.tenantId, scope.principalId, threadId);
        database.prepare(`UPDATE application_threads
          SET backing_state='creation_unknown',force_reset_at=100,force_reset_mutation_id='reset',
            revision=revision+1,updated_at=100
          WHERE tenant_id=? AND owner_principal_id=? AND id=?`)
          .run(scope.tenantId, scope.principalId, threadId);
        database.prepare(`UPDATE principal_generations SET inventory_generation=inventory_generation+1
          WHERE tenant_id=? AND principal_id=?`).run(scope.tenantId, scope.principalId);
      })();
      return;
    }
    creation.markFirstSubmissionStarted(scope, threadId, "attempt", { reconciliationToken: "first-token", retryAnchor: "anchor", now: 80 });
    creation.markRecoveryRequired(scope, threadId, "attempt", { expected: "first_submission_started", diagnostic: "Transport lost", now: 90 });
    const resets = new ThreadForceResetRepository(database);
    resets.forceReset(scope, threadId, { expectedBlockerFingerprint: resets.impact(scope, threadId).blockerFingerprint, mutationId: "reset", now: 100 });
  };
  const provider = (surface: "native" | "cli") => new DatabaseCodexAgentToolCliEnvironmentProvider({ database, backendInstanceId: "codex-proof",
    runtime: { availability: "available", endpoint: "http://127.0.0.1:4784", executableDirectory: "/tmp/sedes/bin", inheritedPath: "/bin" },
    sourceCapabilities: { issue: () => "scoped-test-capability-00000000000000000000000000000000" }, agentTools: { readPolicy: () => ({ enabled: true,
      presentation: { surface, mode: "individual" }, resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true }, enabledToolIds: ["agent.context"] }) } });
  return { database, scope, threadId, nativeId, detail, bindings, creation, seedHistoricalAttempt, prepare, identify, bind, abandon, provider };
}

describe("durable verified creation identity", () => {
  it.each(["native", "cli"] as const)("retains %s tools after unresolved first-send force reset without replay", async surface => {
    const f = fixture();
    expect(f.provider(surface).inspect(f.scope, f.threadId)).toEqual({ availability: "available" });
    f.prepare();
    expect(f.provider(surface).inspect(f.scope, f.threadId)).toEqual({ availability: "available" });
    expect(await f.provider(surface).acquire(f.scope, f.threadId)).toMatchObject({ availability: "unavailable" });
    const initial = await f.provider(surface).acquire(f.scope, f.threadId, { creationOperationId: "create-operation" });
    expect(initial.availability).toBe("available"); if (initial.availability === "available") initial.release();
    expect(await f.provider(surface).acquire(f.scope, f.threadId, { creationOperationId: "foreign-operation" })).toMatchObject({ availability: "unavailable" });
    f.identify(); f.bind(); f.abandon();
    const before = f.database.prepare("SELECT * FROM conversation_creation_attempts").get();
    const resolved = await f.provider(surface).acquire(f.scope, f.threadId);
    expect(resolved.availability).toBe("available");
    const config = withCodexAgentToolCliEnvironment({}, { resolution: resolved, applicationThreadId: f.threadId });
    if (surface === "native") expect(Object.hasOwn(config, "mcp_servers.sedes")).toBe(true);
    else expect(config).toHaveProperty("shell_environment_policy");
    if (resolved.availability === "available") resolved.release();
    expect(f.database.prepare("SELECT * FROM conversation_creation_attempts").get()).toEqual(before);
    expect(() => f.creation.get(f.scope, f.threadId, "attempt")).toThrow("abandoned");
    expect(() => f.database.prepare("UPDATE conversation_creation_provenance SET backend_conversation_id='foreign'").run()).toThrow("immutable");
    expect(await f.provider(surface).acquire({ ...f.scope, principalId: "foreign" }, f.threadId)).toMatchObject({ availability: "unavailable" });
    expect(new ConversationCreationProvenanceRepository(f.database).matchesBinding(f.scope, f.threadId, { backendConversationId: "foreign" })).toBe(false);
    f.database.prepare("UPDATE codex_thread_execution_settings SET desired_network_access='disabled'").run();
    expect(await f.provider(surface).acquire(f.scope, f.threadId)).toMatchObject({ availability: "unavailable", reason: "network_disabled" });
  });

  it("never treats an imported binding as created", async () => {
    const f = fixture();
    f.bindings.bindDiscoveredConversation(f.scope, f.threadId, { backendConversationId: f.nativeId, now: 50 });
    expect(await f.provider("native").acquire(f.scope, f.threadId)).toMatchObject({ availability: "unavailable", reason: "imported_thread" });
  });

  it("does not advertise an abandoned unbound creation as available", () => {
    const f = fixture(); f.prepare();
    expect(f.provider("native").inspect(f.scope, f.threadId)).toEqual({ availability: "available" });
    f.creation.markRecoveryRequired(f.scope, f.threadId, "attempt", { expected: "external_call_started", diagnostic: "Unknown create", now: 60 });
    const resets = new ThreadForceResetRepository(f.database);
    resets.forceReset(f.scope, f.threadId, { expectedBlockerFingerprint: resets.impact(f.scope, f.threadId).blockerFingerprint, mutationId: "reset", now: 70 });
    expect(f.provider("native").inspect(f.scope, f.threadId)).toMatchObject({ availability: "unavailable" });
    expect(new ConversationCreationProvenanceRepository(f.database).isCreationInProgress(f.scope, f.threadId)).toBe(false);
  });

  it("registers repair only for a backend with a reachable bound abandoned creation", () => {
    expect(compiledBackendModuleCatalog.creationProvenanceRepairForBackendKind("codex_app_server")).toBeDefined();
    for (const kind of ["pi", "claude_agent_sdk", "grok_build", "opencode"] as const) {
      expect(compiledBackendModuleCatalog.creationProvenanceRepairForBackendKind(kind)).toBeUndefined();
    }
  });

  it.each(["identified", "mismatched_native", "unidentified", "imported"] as const)(
    "migrates only verified existing identity: %s", kind => {
      const f = fixture(false);
      if (kind === "imported") f.bindings.bindDiscoveredConversation(f.scope, f.threadId, { backendConversationId: f.nativeId, now: 70 });
      else {
        f.seedHistoricalAttempt(kind === "unidentified" ? "external_call_started" : "conversation_identified");
        f.database.prepare(`INSERT INTO conversation_bindings SELECT tenant_id,owner_principal_id,id,backend_instance_id,
          connection_profile_id,environment_id,?,70 FROM application_threads WHERE id=?`)
          .run(kind === "mismatched_native" ? "different-native-id" : f.nativeId, f.threadId);
      }
      applyDatabaseMigrations(f.database, backendNormalizedMigrations);
      expect(new ConversationCreationProvenanceRepository(f.database).matchesBinding(f.scope, f.threadId)).toBe(kind === "identified");
    },
  );

  it("repairs only exact retained evidence, preserving abandoned receipts and archived lifecycle", () => {
    const f = fixture(false); f.seedHistoricalAttempt("recovery_required");
    f.database.prepare(`INSERT INTO conversation_bindings
      SELECT tenant_id,owner_principal_id,id,backend_instance_id,connection_profile_id,environment_id,?,70
      FROM application_threads WHERE id=?`).run(f.nativeId, f.threadId);
    f.abandon();
    const attempt = f.database.prepare("SELECT * FROM conversation_creation_attempts").get() as Record<string, unknown>;
    const resetReceipt = f.database.prepare("SELECT * FROM thread_force_reset_receipts").get();
    expect(attempt).toMatchObject({ force_reset_at: 100, force_reset_mutation_id: "reset",
      initial_input_text: "Original request", provisional_backend_conversation_id: f.nativeId });
    applyDatabaseMigrations(f.database, backendNormalizedMigrations);
    expect(() => f.creation.captureInitialRename(f.scope, f.threadId, "attempt", {
      applicationOperationId: "attempt:initial-title", title: "Renamed after reset",
    })).toThrow(expect.objectContaining({ code: "conflict" }));
    expect(f.database.prepare("SELECT * FROM conversation_creation_attempts").get()).toEqual({ ...attempt, ...migratedAbandonedAttemptDefaults });
    expect(f.database.prepare("SELECT * FROM thread_force_reset_receipts").get()).toEqual(resetReceipt);
    const repository = new ConversationCreationProvenanceRepository(f.database, compiledBackendModuleCatalog);
    expect(repository.get(f.scope, f.threadId)).toBeUndefined();
    const stale = repository.previewRepair(f.scope, f.threadId, f.nativeId);
    expect(stale.backendEvidence).toContain("provisional_opaque_binding_detail");
    f.database.prepare("UPDATE thread_principal_state SET inventory_state='archived' WHERE thread_id=?").run(f.threadId);
    expect(() => repository.applyRepair(f.scope, f.threadId, { expectedNativeSessionId: f.nativeId,
      expectedFingerprint: stale.fingerprint, now: 200, repairId: "stale" })).toThrow("changed after preview");
    const evidence = repository.previewRepair(f.scope, f.threadId, f.nativeId);
    const binding = f.bindings.getBinding(f.scope, f.threadId)!;
    f.database.prepare(`INSERT INTO codex_binding_details VALUES (?,?,?,?,?,?,?)`).run(f.scope.tenantId, f.scope.principalId,
      f.threadId, binding.backendInstanceId, binding.connectionProfileId, binding.executionEnvironmentId, f.detail);
    expect(() => repository.applyRepair(f.scope, f.threadId, { expectedNativeSessionId: f.nativeId,
      expectedFingerprint: evidence.fingerprint, now: 200, repairId: "changed-private-evidence" })).toThrow("changed after preview");
    const currentEvidence = repository.previewRepair(f.scope, f.threadId, f.nativeId);
    const thread = f.database.prepare("SELECT * FROM application_threads").get();
    const result = repository.applyRepair(f.scope, f.threadId, { expectedNativeSessionId: f.nativeId,
      expectedFingerprint: currentEvidence.fingerprint, now: 200, repairId: "repair" });
    expect(result.inventoryState).toBe("archived");
    expect(repository.matchesBinding(f.scope, f.threadId)).toBe(true);
    expect(f.database.prepare("SELECT * FROM conversation_creation_attempts").get()).toEqual({ ...attempt, ...migratedAbandonedAttemptDefaults });
    expect(f.database.prepare("SELECT * FROM thread_force_reset_receipts").get()).toEqual(resetReceipt);
    expect(f.database.prepare("SELECT * FROM application_threads").get()).toEqual(thread);
    expect(f.database.prepare("SELECT count(*) AS n FROM conversation_creation_provenance_repairs").get()).toEqual({ n: 1 });
    expect(() => repository.previewRepair(f.scope, f.threadId, "another-session")).toThrow("exact verified creation");
    expect(() => repository.previewRepair({ ...f.scope, principalId: "another-principal" }, f.threadId, f.nativeId)).toThrow();
    f.database.prepare("DELETE FROM codex_binding_details WHERE application_thread_id=?").run(f.threadId);
    f.database.prepare("DELETE FROM conversation_bindings WHERE application_thread_id=?").run(f.threadId);
    expect(repository.get(f.scope, f.threadId)).toBeUndefined();
    expect(f.database.prepare("SELECT count(*) AS n FROM conversation_creation_provenance_repairs").get()).toEqual({ n: 1 });
  });

  it("previews and applies an offline exact-thread repair without changing archived state or replaying input", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "sedes-proof-")); directories.push(directory);
    const filename = path.join(directory, "overlay.sqlite");
    const f = fixture(false, filename); f.seedHistoricalAttempt("recovery_required");
    f.database.prepare(`INSERT INTO conversation_bindings SELECT tenant_id,owner_principal_id,id,backend_instance_id,
      connection_profile_id,environment_id,?,70 FROM application_threads WHERE id=?`).run(f.nativeId, f.threadId);
    f.abandon();
    const attempt = f.database.prepare("SELECT * FROM conversation_creation_attempts").get() as Record<string, unknown>;
    const resetReceipt = f.database.prepare("SELECT * FROM thread_force_reset_receipts").get();
    const args = ["creation-provenance", "--database", filename, "--tenant", f.scope.tenantId,
      "--principal", f.scope.principalId, "--thread", f.threadId, "--native-session", f.nativeId];
    let output = ""; let error = "";
    const io = { stdout: { write: (text: string) => { output += text; } }, stderr: { write: (text: string) => { error += text; } } };
    expect(await runCreationProvenanceCli(["creation-provenance", "--help"], io)).toBe(0);
    expect(output).toContain("Usage:"); output = "";
    expect(await runCreationProvenanceCli(args, io)).toBe(1);
    expect(error).toContain("Upgrade and migrate");
    applyDatabaseMigrations(f.database, backendNormalizedMigrations);
    f.database.prepare("UPDATE thread_principal_state SET inventory_state='archived' WHERE thread_id=?").run(f.threadId);
    error = "";
    expect(await runCreationProvenanceCli(args, io)).toBe(0);
    const preview = JSON.parse(output);
    expect(preview).toMatchObject({ status: "dry_run", inventoryState: "archived", runtimeRefresh: "deferred_until_explicit_restore" });
    expect(f.database.prepare("SELECT count(*) AS n FROM conversation_creation_provenance").get()).toEqual({ n: 0 });
    expect(await runCreationProvenanceCli([...args, "--apply", "--expected-fingerprint", preview.fingerprint], io)).toBe(2);
    output = "";
    expect(await runCreationProvenanceCli([...args, "--apply", "--server-stopped", "--expected-fingerprint", preview.fingerprint], io)).toBe(0);
    expect(JSON.parse(output).status).toBe("repaired");
    expect(f.database.prepare("SELECT * FROM conversation_creation_attempts").get()).toEqual({ ...attempt, ...migratedAbandonedAttemptDefaults });
    expect(f.database.prepare("SELECT * FROM thread_force_reset_receipts").get()).toEqual(resetReceipt);
    expect(f.database.prepare("SELECT inventory_state FROM thread_principal_state WHERE thread_id=?").get(f.threadId)).toEqual({ inventory_state: "archived" });
  });
});
