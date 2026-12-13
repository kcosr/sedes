import { describe, expect, it, vi } from "vitest";
import type {
  AgentToolDefinition,
  TrustedToolInvocationContext,
} from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import { AgentToolRegistry } from "../../src/server/agent-tools/registry/agent-tool-registry.js";
import {
  createSavedAgentCreateToolDefinition,
  createSavedAgentDeleteToolDefinition,
  createSavedAgentGetToolDefinition,
  createSavedAgentListToolDefinition,
  createSavedAgentOptionsToolDefinition,
  createSavedAgentUpdateToolDefinition,
  type SavedAgentCanonicalToolService,
} from "../../src/server/agent-tools/tools/saved-agent-management-tools.js";
import { createThreadCreateToolDefinition } from "../../src/server/agent-tools/tools/thread-management-tools.js";
import { createPiAgentToolSet } from "../../src/server/backends/pi/pi-agent-tool-adapter.js";
import { PiToolAccessController } from "../../src/server/backends/pi/pi-tool-access.js";
import { OPENCODE_SAVED_AGENT_PRESENTATION } from "../../src/server/backends/opencode/opencode-saved-agent-adapter.js";
import { backendBrandSchema } from "../../src/shared/protocol/conversation.js";
import type { SavedAgentBackendAdapter } from "../../src/server/backends/saved-agent-adapter.js";
import { SavedAgentBackendAdapterRegistry } from "../../src/server/backends/saved-agent-adapter-registry.js";
import { SavedAgentRepository } from "../../src/server/db/repositories/saved-agent-repository.js";
import { SavedAgentService } from "../../src/server/domain/saved-agent-service.js";
import { savedAgentDatabase } from "../support/saved-agent-fixture.js";

const agentId = "10000000-0000-4000-8000-000000000001";
const workspaceId = "10000000-0000-4000-8000-000000000002";
const targetId = "target-one";

function service(
  overrides: Partial<SavedAgentCanonicalToolService> = {},
): SavedAgentCanonicalToolService {
  const agent = {
    id: agentId,
    name: "Careful reviewer",
    backendTypeId: "pi",
    backend: { typeId: "pi", label: { text: "Pi" }, brand: "pi" as const },
    backendOverrides: [],
    toolPolicySelection: { kind: "inherit" as const },
    revision: 0,
    createdAt: "2026-08-08T00:00:00.000Z",
    updatedAt: "2026-08-08T00:00:00.000Z",
  };
  return {
    list: () => ({ items: [] }),
    get: () => agent,
    optionsForAgentTool: async () => ({ kind: "targets", targets: [] }),
    createAgentForAgentTool: () => agent,
    updateAgentForAgentTool: () => agent,
    deleteAgent: () => ({ deleted: true, agentId }),
    ...overrides,
  };
}

function definitions(value = service()): readonly AgentToolDefinition[] {
  return [
    createSavedAgentListToolDefinition(value),
    createSavedAgentGetToolDefinition(value),
    createSavedAgentOptionsToolDefinition(value),
    createSavedAgentCreateToolDefinition(value),
    createSavedAgentUpdateToolDefinition(value),
    createSavedAgentDeleteToolDefinition(value),
  ];
}

function context(): TrustedToolInvocationContext {
  return {
    invocationId: "invocation-1",
    mutationId: "10000000-0000-4000-8000-000000000099",
    tenantId: "tenant-1",
    principalId: "principal-1",
    subject: {
      kind: "thread_agent",
      sourceThreadId: "10000000-0000-4000-8000-000000000010",
      backendKind: "pi",
    },
    defaults: {
      kind: "thread_agent",
      environmentId: "environment-1",
      workspaceId,
      projectId: "project-1",
      threadId: "10000000-0000-4000-8000-000000000010",
    },
    policyIdentity: {
      ownerKind: "thread",
      ownerId: "10000000-0000-4000-8000-000000000010",
      revision: 1,
    },
    environmentAuthority: {
      id: "authority-1",
      callerKind: "thread_agent",
      resourceScope: {allowOtherEnvironments:true,allowOtherProjects:true},
      defaults: {
        kind: "thread_agent",
        environmentId: "environment-1",
        workspaceId,
        projectId: "project-1",
        threadId: "10000000-0000-4000-8000-000000000010",
      },
      policyIdentity: {
        ownerKind: "thread",
        ownerId: "10000000-0000-4000-8000-000000000010",
        revision: 1,
      },
      admittedEnvironmentIds: ["environment-1"],
      targetEnvironmentIds: [],
      resolvedResourceRefs: [
        { kind: "workspace", id: workspaceId, environmentId: "environment-1" },
        { kind: "saved_agent", id: agentId, revision: 0 },
      ],
      display: { targetEnvironmentLabels: [], resourceLabels: [] },
      canonicalInputDigest: "input-digest",
      authorityDigest: "authority-digest",
    },
    adapter: "http",
    effectiveCapabilities: [],
    hasCapability: () => false,
    requestId: "request-1",
    abortSignal: new AbortController().signal,
    reportProgress: () => undefined,
  };
}

describe("Saved Agent canonical tools", () => {
  it.each(backendBrandSchema.options)("validates executed Saved Agent outputs for the %s presentation brand", async (brand) => {
    const backend = brand === "opencode"
      ? OPENCODE_SAVED_AGENT_PRESENTATION
      : { typeId: brand, label: { text: brand }, brand };
    const agent = {
      ...await service().get({ tenantId: "tenant-1", principalId: "principal-1" }, agentId),
      backendTypeId: backend.typeId,
      backend,
    };
    const value = service({
      list: () => ({ items: [{
        id: agent.id, name: agent.name, backendTypeId: agent.backendTypeId,
        backend, overrideCount: 0, toolPolicySelection: {kind:"inherit"}, revision: agent.revision,
        createdAt: agent.createdAt, updatedAt: agent.updatedAt,
      }] }),
      optionsForAgentTool: async () => ({
        kind: "targets", targets: [{ id: targetId, label: { text: "Target" }, backend }],
      }),
      createAgentForAgentTool: () => agent,
    });
    const registry = new AgentToolRegistry();
    definitions(value).forEach((definition) => registry.register(definition));
    const list = createSavedAgentListToolDefinition(value);
    const options = createSavedAgentOptionsToolDefinition(value);
    const create = createSavedAgentCreateToolDefinition(value);
    const listOutput = await list.execute({}, context());
    const optionsOutput = await options.execute({}, context());
    const createOutput = await create.execute({
      name: agent.name, authoringContext: { workspaceId, targetId }, backendOverrides: [],
    }, context());

    expect(registry.validatesOutput(list.id, list.schemaVersion, listOutput)).toBe(true);
    expect(registry.validatesOutput(options.id, options.schemaVersion, optionsOutput)).toBe(true);
    expect(registry.validatesOutput(create.id, create.schemaVersion, createOutput)).toBe(true);
    expect(registry.validatesOutput(create.id, create.schemaVersion, {
      ...createOutput, backend: { ...backend, brand: "unknown" },
    })).toBe(false);
  });

  it("describes a missing inherited policy without losing presentation choices", async () => {
    const missing = { kind: "missing_policy_set" as const, source: "account" as const, policySetId: agentId };
    const result = {
      kind: "configuration" as const,
      target: { id: targetId, label: { text: "Target" }, backend: { typeId: "pi", label: { text: "Pi" }, brand: "pi" as const } },
      configuration: { backendTypeId: "pi", fields: [], canonicalOverrides: [] },
      sedesTools: {
        defaultPolicy: null,
        defaultIssue: missing,
        resolvedPolicy: { enabled: false, enabledToolIds: [], resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false },
          presentation: { surface: "cli" as const, mode: "progressive" as const }, source: "thread" as const },
        defaultPresentation: { surface: "cli" as const, mode: "progressive" as const },
        groups: [],
        presentationOptions: [{ surface: "cli" as const, modes: ["progressive" as const] }],
      },
    };
    const options = createSavedAgentOptionsToolDefinition(service({ optionsForAgentTool: async () => result }));
    const registry = new AgentToolRegistry();
    registry.register(options);
    const output = await options.execute({ targetId }, context());
    expect(output).toEqual(result);
    expect(registry.validatesOutput(options.id, options.schemaVersion, output)).toBe(true);
  });

  it("never exposes or accepts Saved Agent environment-variable bindings", async () => {
    const agent = await service().get({ tenantId: "tenant-1", principalId: "principal-1" }, agentId);
    const configured = { ...agent, environmentVariables: {
      PRIVATE: { kind: "literal" as const, value: "private-literal-value" },
      TOKEN: { kind: "secret" as const, source: { kind: "environment" as const, name: "HOST_TOKEN" } },
    } };
    const value = service({ createAgentForAgentTool: () => configured, updateAgentForAgentTool: () => configured, get: () => configured });
    const create = createSavedAgentCreateToolDefinition(value);
    const update = createSavedAgentUpdateToolDefinition(value);
    const get = createSavedAgentGetToolDefinition(value);
    const registry = new AgentToolRegistry();
    registry.register(create);
    registry.register(update);
    registry.register(get);
    const request = { name: "Review", authoringContext: { workspaceId, targetId }, backendOverrides: [] };
    for (const environmentVariables of [configured.environmentVariables,
      [{ name: "TOKEN", binding: { kind: "secret", source: { kind: "protected_file", path: "/private/secret" } } }]]) {
      expect(registry.validatesInput(create.id, create.schemaVersion, { ...request, environmentVariables })).toBe(false);
      expect(registry.validatesInput(update.id, update.schemaVersion, { agentId, expectedRevision: 0, ...request, environmentVariables })).toBe(false);
    }
    const outputs = [await create.execute(request, context()),
      await update.execute({ agentId, expectedRevision: 0, name: "Updated" }, context()),
      await get.execute({ agentId }, context())];
    for (const output of outputs) {
      expect(output).not.toHaveProperty("environmentVariables");
      expect(JSON.stringify(output)).not.toContain("private-literal-value");
      expect(JSON.stringify(output)).not.toContain("HOST_TOKEN");
      expect(registry.validatesOutput(get.id, get.schemaVersion, output)).toBe(true);
    }
  });

  it("preserves persisted user bindings when the canonical tool updates an Agent name", async () => {
    const current = savedAgentDatabase();
    try {
      const unused = () => { throw new Error("Metadata updates must not resolve a backend target."); };
      const adapter: SavedAgentBackendAdapter = {
        typeId: "pi", backendKind: "pi", overrideSchemaVersion: 1,
        presentation: { typeId: "pi", label: { text: "Pi" }, brand: "pi" },
        validateOverrides: ({ overrides }) => ({ backendTypeId: "pi", schemaVersion: 1, overrides: [...overrides] }),
        prepareResolutionContext: unused, describeEditor: unused, resolve: unused,
        captureThreadConfiguration: unused, assertThreadConfigurationCapture: unused,
        initializeNewThread: unused,
      };
      const repository = new SavedAgentRepository(current.database);
      const agents = new SavedAgentService(repository, new SavedAgentBackendAdapterRegistry([
        { backendInstanceId: "pi-primary", adapter },
      ]));
      const bindings = {
        PRIVATE: { kind: "literal" as const, value: "stored-private-literal" },
        TOKEN: { kind: "secret" as const, source: { kind: "environment" as const, name: "STORED_HOST_TOKEN" } },
      };
      repository.create(current.scope, {
        id: agentId, name: "User configured Agent", description: "", backendTypeId: "pi",
        backendOverridesSchemaVersion: 1, backendOverrides: [],
        environmentVariables: bindings, toolPolicySelection: { kind: "inherit" }, now: 100,
      });
      const storedBindings = () => current.database.prepare(
        "SELECT environment_variables_json AS bindings FROM saved_agents WHERE tenant_id=? AND owner_principal_id=? AND id=?",
      ).get(current.scope.tenantId, current.scope.principalId, agentId);
      const before = storedBindings();
      const value = service({
        get: (scope, id) => agents.get(scope, id),
        updateAgentForAgentTool: (scope, id, input) => agents.update(scope, id, input, 200),
      });
      const update = createSavedAgentUpdateToolDefinition(value);
      const get = createSavedAgentGetToolDefinition(value);
      const registry = new AgentToolRegistry();
      registry.register(update);
      registry.register(get);
      const invocation = { ...context(), ...current.scope };
      const output = await update.execute({ agentId, expectedRevision: 0, name: "Renamed by agent" }, invocation);

      expect(output).toMatchObject({ id: agentId, name: "Renamed by agent", revision: 1 });
      expect(repository.get(current.scope, agentId).environmentVariables).toEqual(bindings);
      expect(storedBindings()).toEqual(before);
      const readInvocation = { ...invocation, environmentAuthority: {
        ...invocation.environmentAuthority,
        resolvedResourceRefs: [{ kind: "saved_agent" as const, id: agentId, revision: 1 }],
      } };
      for (const response of [output, await get.execute({ agentId }, readInvocation)]) {
        expect(response).not.toHaveProperty("environmentVariables");
        expect(JSON.stringify(response)).not.toContain("stored-private-literal");
        expect(JSON.stringify(response)).not.toContain("STORED_HOST_TOKEN");
        expect(registry.validatesOutput(update.id, update.schemaVersion, response)).toBe(true);
      }
    } finally { current.database.close(); }
  });

  it("registers six independently exposable contracts with truthful effects", () => {
    const registry = new AgentToolRegistry();
    definitions().forEach((definition) => registry.register(definition));

    expect(registry.list().map(({ id }) => id)).toEqual([
      "saved_agent.list",
      "saved_agent.get",
      "saved_agent.options",
      "saved_agent.create",
      "saved_agent.update",
      "saved_agent.delete",
    ]);
    expect(registry.list().map(({ effects }) => effects.application)).toEqual([
      "read",
      "read",
      "read",
      "write",
      "write",
      "destructive",
    ]);
    for (const id of [
      "saved_agent.list",
      "saved_agent.get",
      "saved_agent.options",
      "saved_agent.create",
      "saved_agent.update",
    ]) {
      expect(registry.get(id, 7).schemaVersion).toBe(7);
      expect(() => registry.get(id, 4)).toThrow();
    }
    expect(
      registry
        .list()
        .every((definition) =>
          definition.effects.application === "read"
            ? !definition.execution.uncertainExternalOutcome
            : definition.execution.uncertainExternalOutcome,
        ),
    ).toBe(true);
  });

  it("keeps Pi native read-only filtering and write approval classification truthful", () => {
    const registry = new AgentToolRegistry();
    definitions().forEach((definition) => registry.register(definition));
    const artifacts = registry
      .list()
      .map((definition) =>
        registry.artifact(definition.id, definition.schemaVersion),
      );
    const set = createPiAgentToolSet({
      facade: {
        eligibleCatalog: () => artifacts,
        catalogSummaries: () => [],
        describeMany: () => [],
        readPolicy: () => ({
          enabled: true,
          presentation: { surface: "native", mode: "progressive" },
          enabledToolIds: artifacts.map(({ id }) => id),
          resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
          revision: 1,
        }),
        invoke: vi.fn(),
      },
      source: {
        scope: { tenantId: "tenant-1", principalId: "principal-1" },
        sourceThreadId: "thread-1",
        sourceWorkspaceId: workspaceId,
        sourceEnvironmentId: "environment-1",
        backendKind: "pi",
      },
      manager: {} as never,
      toolAccess: new PiToolAccessController("full"),
      authentication: {
        conversationId: "conversation-1",
        installationKey: new Uint8Array(32).fill(1),
      },
      providerTurnCorrelation: () => undefined,
    });

    expect(
      set.descriptors.flatMap((descriptor) =>
        "toolId" in descriptor && descriptor.readOnly
          ? [descriptor.toolId]
          : [],
      ),
    ).toEqual(["saved_agent.list", "saved_agent.get", "saved_agent.options"]);
    expect(
      set.descriptors.flatMap((descriptor) =>
        "toolId" in descriptor && !descriptor.readOnly
          ? [descriptor.toolId]
          : [],
      ),
    ).toEqual([
      "saved_agent.create",
      "saved_agent.update",
      "saved_agent.delete",
    ]);
  });

  it("derives trusted scope and the source workspace while preserving authoring context", async () => {
    const list = vi.fn(() => ({ items: [] }));
    const options = vi.fn(async () => ({
      kind: "targets" as const,
      targets: [],
    }));
    const createAgent = vi.fn(() => service().get({} as never, agentId));
    const updateAgent = vi.fn(() => service().get({} as never, agentId));
    const value = service({
      list,
      optionsForAgentTool: options,
      createAgentForAgentTool: createAgent,
      updateAgentForAgentTool: updateAgent,
    });
    const invocation = context();

    await createSavedAgentListToolDefinition(value).execute({}, invocation);
    await createSavedAgentOptionsToolDefinition(value).execute({}, invocation);
    await createSavedAgentCreateToolDefinition(value).execute(
      {
        name: "Careful reviewer",
        authoringContext: { workspaceId, targetId },
        backendOverrides: [],
      },
      invocation,
    );
    await createSavedAgentUpdateToolDefinition(value).execute(
      {
        agentId,
        expectedRevision: 0,
        authoringContext: { workspaceId, targetId },
        backendOverrides: [],
      },
      invocation,
    );

    const trustedScope = { tenantId: "tenant-1", principalId: "principal-1" };
    expect(list).toHaveBeenCalledWith(trustedScope, { pageSize: 50 });
    expect(options).toHaveBeenCalledWith(
      trustedScope,
      { workspaceId },
      invocation.abortSignal,
      invocation.environmentAuthority,
    );
    expect(createAgent).toHaveBeenCalledWith(
      trustedScope,
      {
        name: "Careful reviewer",
        authoringContext: { workspaceId, targetId },
        backendOverrides: [],
      },
      invocation.abortSignal,
      invocation.environmentAuthority,
    );
    expect(updateAgent).toHaveBeenCalledWith(
      trustedScope,
      agentId,
      {
        expectedRevision: 0,
        authoringContext: { workspaceId, targetId },
        backendOverrides: [],
      },
      invocation.abortSignal,
      invocation.environmentAuthority,
    );
  });

  it("rejects duplicate overrides and incomplete updates before domain mutation", async () => {
    const createAgent = vi.fn();
    const updateAgent = vi.fn();
    const value = service({
      createAgentForAgentTool: createAgent,
      updateAgentForAgentTool: updateAgent,
    });
    await expect(
      createSavedAgentCreateToolDefinition(value).execute(
        {
          name: "Reviewer",
          authoringContext: { workspaceId, targetId },
          backendOverrides: [
            { id: "model", value: "one" },
            { id: "model", value: "two" },
          ],
        },
        context(),
      ),
    ).rejects.toThrow();
    await expect(
      createSavedAgentUpdateToolDefinition(value).execute(
        { agentId, expectedRevision: 0 } as never,
        context(),
      ),
    ).rejects.toThrow();
    expect(createAgent).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it("publishes only strict thread.create@7 saved-Agent and Custom branches", () => {
    const registry = new AgentToolRegistry();
    registry.register(
      createThreadCreateToolDefinition({ createThread: vi.fn() }),
    );
    expect(
      registry.validatesInput("thread.create", 7, {
        title: "Review",
        configuration: { kind: "saved_agent", agentId },
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("thread.create", 7, {
        title: "Review",
        configuration: {
          kind: "custom",
          targetId,
          backendOverrides: [{ id: "model", value: "model-one" }],
        },
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("thread.create", 7, {
        title: "Legacy",
        targetId,
      }),
    ).toBe(false);
    expect(registry.validatesInput("thread.create", 7, {
      title: "No old inline policy", configuration: {kind:"custom", targetId, sedesTools:{enabled:true}},
    })).toBe(false);
    expect(registry.validatesInput("thread.create", 7, {
      title:"Review", toolPolicySelection:{kind:"policy_set",policySetId:agentId},
      configuration:{kind:"saved_agent",agentId},
    })).toBe(true);
    for (const groupWithCaller of [true, false, "true"]) {
      expect(registry.validatesInput("thread.create", 7, {
        title: "Review", configuration: { kind: "saved_agent", agentId }, groupWithCaller,
      })).toBe(typeof groupWithCaller === "boolean");
    }
    expect(() => registry.get("thread.create", 6)).toThrow();
    expect(registry.get("thread.create", 7).execution.maximumInputBytes).toBe(
      256 * 1_024,
    );

    const largestCustomRequest = {
      title: "Review",
      toolPolicySelection: { kind: "policy_set", policySetId: agentId },
      configuration: {
        kind: "custom",
        targetId,
        backendOverrides: Array.from({ length: 32 }, (_, index) => ({
          id: `field.${index}`,
          value: "x".repeat(240),
        })),
      },
    };
    expect(
      registry.validatesInput("thread.create", 7, largestCustomRequest),
    ).toBe(true);
    const serializedBytes = Buffer.byteLength(
      JSON.stringify(largestCustomRequest),
      "utf8",
    );
    expect(serializedBytes).toBeGreaterThan(4_096);
    expect(serializedBytes).toBeLessThan(
      registry.get("thread.create", 7).execution.maximumInputBytes,
    );
  });

  it.each([
    {
      label: "custom",
      configuration: { kind: "custom" as const, targetId },
    },
    {
      label: "saved Agent",
      configuration: { kind: "saved_agent" as const, agentId },
    },
  ])(
    "passes an explicit direct execution workspace to the $label creation service",
    async ({ configuration }) => {
      const createThread = vi.fn(async () => ({
        threadId: "10000000-0000-4000-8000-000000000020",
        workspaceId,
        targetId,
      }));
      const definition = createThreadCreateToolDefinition({ createThread });

      await definition.execute(
        { title: "Review", configuration },
        context(),
      );

      expect(createThread).toHaveBeenCalledWith(
        { tenantId: "tenant-1", principalId: "principal-1" },
        {
          title: "Review",
          workspaceId,
          configuration,
          executionWorkspace: { kind: "direct" },
        },
        expect.objectContaining({
          kind: "agent_tool",
          mutationId: "10000000-0000-4000-8000-000000000099",
        }),
        expect.any(AbortSignal),
      );
    },
  );
});
