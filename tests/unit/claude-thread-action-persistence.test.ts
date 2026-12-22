import { claudeSteerOperationsMigration } from "../../src/server/db/migrations/102-claude-steer-operations.js";
import { claudeTaskLifecycleMigration } from "../../src/server/db/migrations/100-claude-task-lifecycle.js";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeModelEffortCatalog, encodeClaudeModelSetting } from "../../src/server/backends/claude/claude-model-effort-catalog.js";
import { ClaudeThreadActionPersistence } from "../../src/server/backends/claude/claude-thread-action-persistence.js";
import { ClaudeThreadRepository } from "../../src/server/backends/claude/claude-thread-repository.js";
import { ClaudeThreadPresentationProvider } from "../../src/server/backends/claude/claude-thread-presentation-provider.js";
import { compileBackendModelPolicy } from "../../src/server/backends/model-policy.js";

const scope = { tenantId: "tenant-a", principalId: "principal-a" };
const applicationThreadId = "thread-a";
const backendInstanceId = "claude-backend";
const connectionProfileId = "claude-local";
const databases: Database.Database[] = [];
const permissionPolicy = {
  allowedModes: [
    "default",
    "acceptEdits",
    "dontAsk",
    "auto",
    "bypassPermissions",
  ],
} as const;

const presentationTarget = {
  scope,
  applicationThreadId,
  backend: {
    id: backendInstanceId,
    tenantId: scope.tenantId,
    kind: "claude_agent_sdk",
    label: "Claude",
    enabled: true,
    configurationRevision: 1,
    protocolRelease: "0.2.27",
  },
  connection: {
    id: connectionProfileId,
    tenantId: scope.tenantId,
    ownerPrincipalId: scope.principalId,
    templateId: connectionProfileId,
    kind: "claude_agent_sdk",
    backendInstanceId,
    executionEnvironmentId: "local",
    label: "Claude Local",
    enabled: true,
    configurationRevision: 1,
  },
  workspace: {} as never,
} as const;

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function fixture(
  effort: string,
  policy:
    | typeof permissionPolicy
    | { readonly allowedModes: readonly ["default"] } = permissionPolicy,
  modelPolicy = compileBackendModelPolicy({ type: "catalog" }, "model_effort"),
) {
  const database = new Database(":memory:");
  databases.push(database);
  database.exec(`
    CREATE TABLE application_threads (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      id TEXT NOT NULL,
      backend_instance_id TEXT NOT NULL,
      backing_state TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT 'Original name',
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(tenant_id, owner_principal_id, id)
    );
    CREATE TABLE claude_thread_settings (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      application_thread_id TEXT NOT NULL,
      backend_instance_id TEXT NOT NULL,
      connection_profile_id TEXT NOT NULL,
      execution_environment_id TEXT NOT NULL,
      desired_model TEXT,
      desired_effort TEXT,
      desired_permission_mode TEXT,
      desired_revision INTEGER NOT NULL DEFAULT 0,
      local_title_override INTEGER NOT NULL DEFAULT 0,
      effective_model TEXT,
      effective_model_state TEXT NOT NULL,
      effective_model_generation INTEGER,
      effective_effort TEXT,
      effective_effort_state TEXT NOT NULL,
      effective_effort_generation INTEGER,
      effective_permission_mode TEXT,
      effective_permission_classification TEXT,
      effective_permission_state TEXT NOT NULL,
      effective_permission_generation INTEGER,
      revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(tenant_id, owner_principal_id, application_thread_id)
    );
    CREATE TABLE provider_feature_mutation_receipts (
      tenant_id TEXT NOT NULL,
      owner_principal_id TEXT NOT NULL,
      application_thread_id TEXT NOT NULL,
      mutation_id TEXT NOT NULL,
      feature_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      action_id TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL,
      expected_thread_revision INTEGER NOT NULL,
      expected_mutation_revision INTEGER NOT NULL,
      state TEXT NOT NULL,
      desired_postcondition_json TEXT NOT NULL,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      force_reset_at INTEGER,
      PRIMARY KEY(tenant_id, owner_principal_id, mutation_id)
    );
    CREATE TABLE principal_generations (
      tenant_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      inventory_generation INTEGER NOT NULL,
      PRIMARY KEY(tenant_id, principal_id)
    );
    INSERT INTO principal_generations VALUES ('tenant-a', 'principal-a', 0)
  `);
  database
    .prepare(
      `INSERT INTO application_threads(
         tenant_id, owner_principal_id, id, backend_instance_id,
         backing_state, revision, updated_at
       ) VALUES (?, ?, ?, ?, 'unbound', 1, 1)`,
    )
    .run(
      scope.tenantId,
      scope.principalId,
      applicationThreadId,
      backendInstanceId,
    );
  database.exec(claudeTaskLifecycleMigration.sql);
  database.exec(claudeSteerOperationsMigration.sql);
  const settings = new ClaudeThreadRepository(database);
  settings.initialize(
    scope,
    applicationThreadId,
    {
      backendInstanceId,
      connectionProfileId,
      executionEnvironmentId: "local",
    },
    { model: "claude-sonnet-5", effort, permissionMode: "default" },
    1,
  );
  const modelEfforts = new ClaudeModelEffortCatalog();
  const persistence = new ClaudeThreadActionPersistence(
    database,
    scope,
    backendInstanceId,
    settings,
    modelEfforts,
    policy,
    modelPolicy,
  );
  return { database, settings, modelEfforts, persistence };
}

function setModel(
  persistence: ClaudeThreadActionPersistence,
  value: string,
): void {
  persistence.persistAccepted(scope, applicationThreadId, {
    mutationId: "mutation-a",
    expectedThreadRevision: 1,
    settingsGuard: { kind: "staged", expectedRevision: 0 },
    operation: { action: "set_setting", settingId: "model", value },
    now: 2,
  });
}

describe("ClaudeThreadActionPersistence", () => {
  it("rolls back a bound rename if it cannot protect the title for this backend", () => {
    const { database, persistence } = fixture("low");
    database.prepare("UPDATE application_threads SET backing_state = 'bound'").run();
    database.prepare("DELETE FROM claude_thread_settings").run();

    expect(() => persistence.persistAccepted(scope, applicationThreadId, {
      mutationId: "rename-a",
      expectedThreadRevision: 1,
      settingsGuard: { kind: "proven_applied" },
      operation: { action: "rename", title: "Manual name" },
      now: 2,
    })).toThrow("The Claude thread or settings changed in another client.");

    expect(database.prepare("SELECT title, revision FROM application_threads").get())
      .toEqual({ title: "Original name", revision: 1 });
    expect(database.prepare("SELECT inventory_generation FROM principal_generations").get())
      .toEqual({ inventory_generation: 0 });
  });

  it("routes scoped compaction without changing application settings or inventory", () => {
    const { database, settings, persistence } = fixture("low");
    const before = settings.get(scope, applicationThreadId);
    expect(persistence.driverAction({ action: "compact", instructions: "Keep the test plan." }, "compact-a"))
      .toEqual({ action: "compact", instructions: "Keep the test plan.", applicationOperationId: "compact-a" });
    persistence.persistAccepted(scope, applicationThreadId, {
      mutationId: "compact-a", expectedThreadRevision: 1, settingsGuard: { kind: "proven_applied" },
      operation: { action: "compact" }, now: 2,
    });
    expect(settings.get(scope, applicationThreadId)).toEqual(before);
    expect(database.prepare("SELECT revision FROM application_threads WHERE id = ?").get(applicationThreadId))
      .toEqual({ revision: 1 });
    expect(database.prepare("SELECT inventory_generation FROM principal_generations").get())
      .toEqual({ inventory_generation: 0 });
    for (const wrongScope of [{ ...scope, tenantId: "tenant-b" }, { ...scope, principalId: "principal-b" }]) {
      expect(() => persistence.persistAccepted(wrongScope, applicationThreadId, {
        mutationId: "compact-a", expectedThreadRevision: 1, settingsGuard: { kind: "proven_applied" },
        operation: { action: "compact" }, now: 2,
      })).toThrow();
    }
  });

  it("preserves a compatible effort when the model changes", () => {
    const { settings, modelEfforts, persistence } = fixture("high");
    modelEfforts.replace(applicationThreadId, connectionProfileId, [
      {
        provider: connectionProfileId,
        id: "claude-opus-5",
        label: "Claude Opus 5",
        inputModalities: ["text"],
        supportedReasoningEfforts: ["low", "high"],
      },
    ]);

    expect(() => setModel(persistence, encodeClaudeModelSetting("claude-opus-5", "low"))).toThrow(/validated effort/);
    setModel(persistence, encodeClaudeModelSetting("claude-opus-5", "high"));

    expect(settings.get(scope, applicationThreadId)).toMatchObject({
      model: "claude-opus-5",
      effort: "high",
      revision: 1,
    });
  });

  it.each(["xhigh", "default"])("uses the model default when the prior effort is %s", effort => {
    const { database, settings, modelEfforts, persistence } = fixture(effort);
    modelEfforts.replace(applicationThreadId, connectionProfileId, [
      {
        provider: connectionProfileId,
        id: "claude-opus-5",
        label: "Claude Opus 5",
        inputModalities: ["text"],
        supportedReasoningEfforts: ["default", "medium", "high"],
        defaultReasoningEffort: "high",
      },
    ]);

    setModel(persistence, encodeClaudeModelSetting("claude-opus-5", "high"));

    expect(settings.get(scope, applicationThreadId)).toMatchObject({
      model: "claude-opus-5",
      effort: "high",
      revision: 1,
    });
    expect(
      database
        .prepare(
          `SELECT revision FROM application_threads
           WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
        )
        .get(scope.tenantId, scope.principalId, applicationThreadId),
    ).toEqual({ revision: 2 });
  });

  it("selects a model that advertises no effort axis", () => {
    const { database, settings, modelEfforts, persistence } = fixture("low");
    modelEfforts.replace(applicationThreadId, connectionProfileId, [
      {
        provider: connectionProfileId,
        id: "claude-opus-5",
        label: "Claude Opus 5",
        inputModalities: ["text"],
        supportedReasoningEfforts: [],
      },
    ]);

    setModel(persistence, encodeClaudeModelSetting("claude-opus-5", null));
    expect(settings.get(scope, applicationThreadId)).toMatchObject({
      model: "claude-opus-5",
      effort: null,
      revision: 1,
    });
    expect(
      database
        .prepare(
          `SELECT revision FROM application_threads
           WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
        )
        .get(scope.tenantId, scope.principalId, applicationThreadId),
    ).toEqual({ revision: 2 });
  });

  it("uses a confirmed Claude model for quota when there is no desired model", async () => {
    const { database, settings, modelEfforts } = fixture("low");
    database.exec("UPDATE application_threads SET backing_state = 'bound'; UPDATE claude_thread_settings SET desired_model = NULL");
    const presentation = new ClaudeThreadPresentationProvider(
      settings, modelEfforts, permissionPolicy, compileBackendModelPolicy({ type: "catalog" }, "model_effort"),
    );
    expect((await presentation.read(presentationTarget)).quotaModelId).toBeUndefined();
    settings.confirmEffectiveModel(scope, applicationThreadId, {
      expectedRevision: 0, model: "claude-opus-5-6", queryGeneration: 1, now: 2,
    });
    expect((await presentation.read(presentationTarget)).quotaModelId).toBe("claude-opus-5-6");
  });

  it("presents model and effort as independent selectors", async () => {
    const { database, settings, modelEfforts } = fixture("low");
    database
      .prepare(
        `UPDATE application_threads SET backing_state = 'bound'
         WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
      )
      .run(scope.tenantId, scope.principalId, applicationThreadId);
    const effectiveModel = "m".repeat(240);
    const effectiveEffort = "e".repeat(120);
    settings.confirmEffectiveModel(scope, applicationThreadId, {
      expectedRevision: 0,
      model: effectiveModel,
      queryGeneration: 1,
      now: 2,
    });
    settings.confirmEffectiveEffort(scope, applicationThreadId, {
      expectedRevision: 1,
      effort: effectiveEffort,
      queryGeneration: 1,
      now: 3,
    });
    const readPresentation = () => new ClaudeThreadPresentationProvider(
      settings,
      modelEfforts,
      permissionPolicy,
      compileBackendModelPolicy({ type: "catalog" }, "model_effort"),
    ).read({
      ...presentationTarget,
      catalog: {
        models: [
          {
            provider: connectionProfileId,
            id: "claude-sonnet-5",
            label: "Claude Sonnet 5",
            inputModalities: ["text"],
            supportedReasoningEfforts: ["low"],
            defaultReasoningEffort: "low",
          },
        ],
        commands: [],
        skills: [{ id: "canonical-skill", name: "canonical", reference: "/canonical", aliases: ["old-directory"] }],
        notices: [],
      },
    });

    const presentation = await readPresentation();
    expect(presentation.backend.accountUsageModelKeys).toBeUndefined();
    expect(presentation.quotaModelId).toBe("claude-sonnet-5");
    expect(presentation.skills).toEqual([{ id: "canonical-skill", name: { text: "canonical" }, reference: "/canonical", aliases: ["old-directory"] }]);
    expect(
      presentation.settings.values.find(({ id }) => id === "model"),
    ).toEqual({
      id: "model",
      desiredValue: encodeClaudeModelSetting("claude-sonnet-5", "low"),
      effectiveValue: encodeClaudeModelSetting(effectiveModel, effectiveEffort),
      applicationState: "pending_next_turn",
    });
    expect(
      presentation.settingDescriptors.find(({ id }) => id === "model")?.options,
    ).toEqual([
      {
        value: encodeClaudeModelSetting("claude-sonnet-5", "low"),
        label: { text: "Claude Sonnet 5" },
        available: true,
      },
    ]);
    expect(
      presentation.settingDescriptors.find(({ id }) => id === "thinking_level")
        ?.options,
    ).toEqual([{ value: "low", label: { text: "Low" }, available: true }]);

    settings.updateDesired(scope, applicationThreadId, {
      expectedRevision: 2,
      desired: { model: "claude-fable-5-2", effort: "low", permissionMode: "default" },
      now: 4,
    });
    const changed = await readPresentation();
    expect(changed.revision).not.toBe(presentation.revision);
    expect(changed.quotaModelId).toBe("claude-fable-5-2");
    expect(changed.backend.accountUsageModelKeys).toEqual(["claude:fable-5-2", "claude:fable"]);
    settings.confirmEffectiveModel(scope, applicationThreadId, {
      expectedRevision: 3, model: "claude-fable-5-2", queryGeneration: 1, now: 5,
    });
    const updated = await readPresentation();
    expect(updated.settings.values.find(item => item.id === "model")?.applicationState).toBe("effective");
    expect(updated.settings.values.find(item => item.id === "thinking_level")?.applicationState).toBe("pending_next_turn");
  });

  it("requires an explicit admitted effort on a bound switch when policy removes the preference and default", async () => {
    const policy = compileBackendModelPolicy({
      type: "denylist", denied: [{ modelIds: ["opus"], reasoningEfforts: ["high"] }],
    }, "model_effort");
    const { database, settings, modelEfforts, persistence } = fixture("high", permissionPolicy, policy);
    database.prepare("UPDATE application_threads SET backing_state = 'bound'").run();
    const presentation = new ClaudeThreadPresentationProvider(settings, modelEfforts, permissionPolicy, policy);
    const read = () => presentation.read({
      ...presentationTarget,
      catalog: {
        models: [
          { provider: connectionProfileId, id: "claude-sonnet-5", label: "Sonnet", inputModalities: ["text"],
            supportedReasoningEfforts: ["high", "low"] },
          { provider: connectionProfileId, id: "opus", label: "Opus", inputModalities: ["text"],
            supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "high" },
          { provider: connectionProfileId, id: "m".repeat(241), label: "Too long", inputModalities: ["text"] },
        ],
        commands: [], skills: [], notices: [],
      },
    });
    const options = (await read()).settingDescriptors[0]!.options;
    expect(options.map(option => option.label.text)).toEqual(["Sonnet", "Opus (Low)", "Opus (Medium)"]);
    expect(() => setModel(persistence, encodeClaudeModelSetting("opus", "high"))).toThrow(/validated effort/);
    expect(() => setModel(persistence, encodeClaudeModelSetting("opus", null))).toThrow(/validated effort/);
    setModel(persistence, options[2]!.value);
    expect(settings.get(scope, applicationThreadId)).toMatchObject({ model: "opus", effort: "medium" });
    const changed = await read();
    expect(changed.settings.values[0]?.desiredValue).toBe(options[2]!.value);
    expect(changed.settingDescriptors[1]?.options.map(option => option.value)).toEqual(["low", "medium"]);
  });

  it("mutates the allowlisted permission mode through the durable feature boundary", async () => {
    const { database, settings, persistence } = fixture("low");

    await expect(
      persistence.performProviderFeature(scope, applicationThreadId, {
        mutationId: "permission-mutation",
        expectedThreadRevision: 1,
        operation: {
          action: "perform_provider_feature",
          feature: { featureId: "claude.permissions", schemaVersion: 1 },
          actionId: "set_permission_bypass",
          arguments: null,
          expectedMutationRevision: 0,
        },
        now: 2,
      }),
    ).resolves.toEqual({ applicationOperationId: "permission-mutation" });

    expect(settings.get(scope, applicationThreadId)).toMatchObject({
      model: "claude-sonnet-5",
      effort: "low",
      permissionMode: "bypassPermissions",
      revision: 1,
    });
    expect(
      database
        .prepare(
          `SELECT state, desired_postcondition_json AS desired
           FROM provider_feature_mutation_receipts
           WHERE mutation_id = ?`,
        )
        .get("permission-mutation"),
    ).toEqual({
      state: "accepted",
      desired: JSON.stringify({ permissionMode: "bypassPermissions" }),
    });
  });

  it("rejects a registered permission action outside deployment policy", async () => {
    const { persistence } = fixture("low", { allowedModes: ["default"] });

    await expect(
      persistence.performProviderFeature(scope, applicationThreadId, {
        mutationId: "permission-rejected",
        expectedThreadRevision: 1,
        operation: {
          action: "perform_provider_feature",
          feature: { featureId: "claude.permissions", schemaVersion: 1 },
          actionId: "set_permission_auto",
          arguments: null,
          expectedMutationRevision: 0,
        },
        now: 2,
      }),
    ).rejects.toThrow("not allowed by deployment policy");
  });

  it("replaces a persisted mode after deployment policy revokes it", async () => {
    const { settings, persistence } = fixture("low", {
      allowedModes: ["default"],
    });
    settings.updateDesired(scope, applicationThreadId, {
      expectedRevision: 0,
      desired: {
        model: "claude-sonnet-5",
        effort: "low",
        permissionMode: "bypassPermissions",
      },
      now: 2,
    });

    await expect(
      persistence.performProviderFeature(scope, applicationThreadId, {
        mutationId: "permission-recovery",
        expectedThreadRevision: 1,
        operation: {
          action: "perform_provider_feature",
          feature: { featureId: "claude.permissions", schemaVersion: 1 },
          actionId: "set_permission_default",
          arguments: null,
          expectedMutationRevision: 1,
        },
        now: 3,
      }),
    ).resolves.toEqual({ applicationOperationId: "permission-recovery" });
    expect(settings.get(scope, applicationThreadId)).toMatchObject({
      permissionMode: "default",
      revision: 2,
    });
  });
});
