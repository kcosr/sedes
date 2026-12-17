import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";
import { threadAgentToolPolicyReaderDependencies } from "../support/thread-agent-tool-policy.js";
import { AgentManagementService } from "../../src/server/agent-tools/application/agent-management-service.js";
import { DatabaseAgentToolSourceAuthority } from "../../src/server/agent-tools/application/database-agent-tool-source-authority.js";
import { CanonicalInlineAgentToolService, type CanonicalAgentToolInvocationContext } from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import { createThreadCreateToolDefinition } from "../../src/server/agent-tools/tools/thread-management-tools.js";
import { savedAgentBackendTypeIdSchema } from "../../src/shared/protocol/saved-agents.js";
import { SavedAgentApplicationService, directThreadExecutionWorkspaceAllocator } from "../../src/server/application/saved-agent-application-service.js";
import { SavedAgentBackendAdapterRegistry } from "../../src/server/backends/saved-agent-adapter-registry.js";
import { executionPolicyRoots } from "../../src/server/configuration-admin/configuration-execution-policy.js";
import { ConversationLifecycleService, type ResolvedLifecycleTarget } from "../../src/server/conversations/conversation-lifecycle-service.js";
import { createPrincipalAgentToolClientEligibility } from "../../src/server/conversations/thread-agent-tool-policy-dependencies.js";
import { BackendConfigurationRepository } from "../../src/server/db/repositories/backend-configuration-repository.js";
import { ConversationCreationRepository } from "../../src/server/db/repositories/conversation-creation-repository.js";
import { ConversationDraftRepository } from "../../src/server/db/repositories/conversation-draft-repository.js";
import { NotificationRepository } from "../../src/server/db/repositories/notification-repository.js";
import { PrincipalAgentToolClientRepository } from "../../src/server/db/repositories/principal-agent-tool-client-repository.js";
import { SavedAgentRepository } from "../../src/server/db/repositories/saved-agent-repository.js";
import { ThreadGroupRepository } from "../../src/server/db/repositories/thread-group-repository.js";
import { ToolPolicyRepository } from "../../src/server/db/repositories/tool-policy-repository.js";
import { SavedAgentService } from "../../src/server/domain/saved-agent-service.js";
import { ToolPolicyService } from "../../src/server/tool-policies/tool-policy-service.js";

// Real draft, policy, origin, playback and group transactions, with no provider process.
function fixture(grants = ["thread.set_group", "thread_group.create"]) {
  const f = applicationSummaryFixture(2);
  const { database, scope, inventory, environment } = f;
  onTestFinished(() => { database.close(); });
  const root = executionPolicyRoots(database, scope, environment.id)[0]!;
  const workspace = inventory.upsertWorkspace(scope, {
    id: f.workspace.id, environmentId: environment.id, canonicalPath: f.workspace.canonicalPath,
    displayName: f.workspace.displayName, available: true, trustState: "trusted", rebindAuthority: true,
    authorityRootId: root.id, environmentConfigurationRevision: root.generation, now: 350,
  });
  const sourceThreadId = f.ids[0]!;
  const configuration = new BackendConfigurationRepository(database);
  const profile = configuration.listProfiles(scope)[0]!;
  const groups = new ThreadGroupRepository(database);
  const tools = threadAgentToolPolicyReaderDependencies(database);
  const callerPolicy = {
    enabled: true,
    enabledToolIds: ["thread.create", ...grants],
    presentation: { surface: "native", mode: "individual" },
    resourceScope: { allowOtherEnvironments: true, allowOtherProjects: true },
  } as const;
  const policy = tools.agentTools.update(scope, sourceThreadId, {
    ...callerPolicy, expectedRevision: 0, now: 400,
  });
  const caller = () => ({
    kind: "agent_tool",
    initiator: { kind: "thread_agent", sourceThreadId, sourceWorkspaceId: workspace.id },
    mutationId: randomUUID(),
    environmentAuthority: {
      id: randomUUID(), callerKind: "thread_agent",
      defaults: { kind: "thread_agent", environmentId: environment.id, workspaceId: workspace.id,
        projectId: workspace.projectId, threadId: sourceThreadId },
      policyIdentity: { ownerKind: "thread", ownerId: sourceThreadId, revision: policy.revision },
      resourceScope: policy.resourceScope,
      targetEnvironmentIds: [environment.id], admittedEnvironmentIds: [environment.id],
      resolvedResourceRefs: [{ kind: "workspace", id: workspace.id, environmentId: environment.id, projectId: workspace.projectId }],
      canonicalInputDigest: "input", authorityDigest: "authority",
      display: { targetEnvironmentLabels: [], resourceLabels: [] },
    },
  } as const);
  const target: ResolvedLifecycleTarget = {
    connection: { ...profile, enabled: true },
    workspace: { canonicalPath: workspace.canonicalPath, authorityRevision: workspace.environmentConfigurationRevision,
      summary: { ...workspace, displayPath: workspace.canonicalPath } },
  };
  const resolveNew = vi.fn(async () => target);
  const playback = new NotificationRepository(database);
  const onThreadPlaybackChanged = vi.fn(() => {
    expect(database.inTransaction).toBe(false);
  });
  const registry = { driver: () => ({ catalog: async () => ({ models: [], commands: [], skills: [], notices: [] }) }) } as never;
  const lifecycle = new ConversationLifecycleService({
    onThreadPlaybackChanged,
    bindings: f.bindings, completion: f.completion, registry, actors: {} as never,
    drafts: new ConversationDraftRepository(database), creation: new ConversationCreationRepository(database),
    targets: { resolveNew, resolve: resolveNew },
    backendPersistence: new Map([[profile.backendInstanceId, { database, initializeNewThread: vi.fn() } as never]]),
  });
  const backendTypeId = savedAgentBackendTypeIdSchema.parse("pi");
  const adapters = new SavedAgentBackendAdapterRegistry([{
    backendInstanceId: profile.backendInstanceId,
    adapter: {
      typeId: backendTypeId, backendKind: "pi", overrideSchemaVersion: 1,
      presentation: { typeId: backendTypeId, label: { text: "Test" }, brand: "pi" },
      validateOverrides: ({ overrides }) => ({ backendTypeId, schemaVersion: 1, overrides }),
      prepareResolutionContext: () => ({ backendTypeId, schemaVersion: 1, value: {} }),
      resolve: () => ({ backendTypeId, schemaVersion: 1, normalizedValues: [], value: {} }),
      describeEditor: () => ({ backendTypeId, fields: [], canonicalOverrides: [] }),
      initializeNewThread: vi.fn(), captureThreadConfiguration: vi.fn(), assertThreadConfigurationCapture: vi.fn(),
    },
  }]);
  const repository = new SavedAgentRepository(database);
  const agents = new SavedAgentService(repository, adapters);
  const agent = agents.create(scope, { name: "Reviewer", backendTypeId, backendOverrides: [] });
  const principalToolClients = new PrincipalAgentToolClientRepository(database, createPrincipalAgentToolClientEligibility());
  const handoffThreadChange = vi.fn();
  const service = new SavedAgentApplicationService({
    agents, adapters, repository, inventory, configuration, lifecycle, registry, principalToolClients,
    policySets: new ToolPolicyService(new ToolPolicyRepository(database)),
    toolPolicies: tools.agentTools, toolEligibility: tools.agentToolEligibility, toolCatalog: tools.agentToolCatalog,
    targetHealth: { read: vi.fn(), requireSelectable: vi.fn() },
    targets: { lifecycle: resolveNew } as never,
    publications: { handoffThreadChange },
    executionWorkspaces: directThreadExecutionWorkspaceAllocator,
  });
  const draft = {
    workspaceId: workspace.id, title: "Review", executionWorkspace: { kind: "direct" },
    configuration: { kind: "custom", targetId: profile.id },
  } as const;
  const create = (groupWithCaller?: boolean) => service.createThread(scope, { ...draft, groupWithCaller }, caller());
  function requireGrouping(
    subject: CanonicalAgentToolInvocationContext["subject"],
    environmentAuthority: CanonicalAgentToolInvocationContext["environmentAuthority"],
  ) {
    const inline = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [createThreadCreateToolDefinition(service)],
    });
    return inline.invoke({
      toolId: "thread.create", schemaVersion: 7, requestId: randomUUID(),
      input: { title: draft.title, configuration: draft.configuration, groupWithCaller: true },
    }, {
      scope, subject, environmentAuthority, defaults: environmentAuthority.defaults,
      policyIdentity: environmentAuthority.policyIdentity, adapter: "http", signal: new AbortController().signal,
    });
  }
  return { ...f, workspace, sourceThreadId, groups, tools, policy, caller, resolveNew, target, agent, principalToolClients,
    handoffThreadChange, service, draft, create, requireGrouping, playback, onThreadPlaybackChanged };
}

describe("thread.create defaults", () => {
  it("starts delegated drafts with playback off and leaves subsequent playback choices to the owner", async () => {
    const f = fixture();
    const callerPlayback = { readAloud: "messages", announceEvents: true } as const;
    f.playback.mutateThreadPlayback(f.scope, 0, { threadId: f.sourceThreadId, override: callerPlayback });
    const custom = await f.create(false);
    const saved = await f.service.createThread(f.scope, {
      ...f.draft, configuration: { kind: "saved_agent", agentId: f.agent.id },
    }, f.caller());
    const off = { readAloud: "none", announceEvents: false };
    expect(f.playback.readThreadPlaybackOverrides(f.scope)).toEqual({
      revision: 3,
      overrides: { [f.sourceThreadId]: callerPlayback, [custom.threadId]: off, [saved.threadId]: off },
    });
    expect(f.onThreadPlaybackChanged).toHaveBeenCalledTimes(2);
    expect(f.onThreadPlaybackChanged).toHaveBeenNthCalledWith(1, f.scope, custom.threadId, 2);
    expect(f.onThreadPlaybackChanged).toHaveBeenNthCalledWith(2, f.scope, saved.threadId, 3);

    expect(() => f.playback.mutateThreadPlayback(f.scope, 1, null)).toThrow(/playback settings changed/);
    f.playback.mutateThreadPlayback(f.scope, 3, { threadId: custom.threadId, override: null });
    f.playback.mutateThreadPlayback(f.scope, 4, { threadId: saved.threadId, override: callerPlayback });
    expect(f.playback.readThreadPlayback(f.scope, custom.threadId)).toBeUndefined();
    expect(f.playback.readThreadPlayback(f.scope, saved.threadId)).toEqual(callerPlayback);
  });

  it("joins concurrent custom and saved-Agent drafts to one new caller group", async () => {
    const f = fixture();
    const [first, second] = await Promise.all([
      f.create(),
      f.service.createThread(f.scope, {
        ...f.draft, configuration: { kind: "saved_agent", agentId: f.agent.id },
      }, f.caller()),
    ]);
    const [group] = f.groups.list(f.scope);
    expect(group).toMatchObject({ name: "Thread 0", mainThreadId: f.sourceThreadId, memberCount: 3, activeMemberCount: 3 });
    for (const id of [f.sourceThreadId, first.threadId, second.threadId]) {
      expect(f.groups.getAssignment(f.scope, id)).toMatchObject({ groupId: group!.id, revision: 1 });
    }
    expect(f.groups.list({ ...f.scope, principalId: randomUUID() })).toEqual([]);
    expect(f.handoffThreadChange).toHaveBeenCalledTimes(2);
    const ungrouped = await f.create(false);
    expect(f.groups.getAssignment(f.scope, ungrouped.threadId)).toMatchObject({ groupId: null, revision: 0 });
  });

  it("finds the saved Agent draft for follow-up even after the user ungroups it", async () => {
    const f = fixture(["thread.set_group", "thread_group.create", "thread.list"]);
    const caller = f.caller();
    const child = await f.service.createThread(f.scope, {
      ...f.draft, configuration: { kind: "saved_agent", agentId: f.agent.id },
    }, caller);
    f.groups.assign(f.scope, child.threadId, {
      groupId: null, expectedRevision: 1, mutationId: randomUUID(), now: Date.now(),
    });
    const management = new AgentManagementService({
      database: f.database, inventory: f.inventory, threadSummaries: f.createReader(),
      runtimes: { captureLoadedState: async () => undefined },
      authorityReader: new DatabaseAgentToolSourceAuthority(f.database, new Uint8Array(32)),
      workspaces: {} as never, taskRepository: {} as never, tasks: {} as never,
    });
    const result = await management.listThreads(
      f.scope, f.workspace.id, { createdByMe: true, pageSize: 10 }, caller.environmentAuthority,
    );
    expect(result.items).toMatchObject([{
      id: child.threadId, group: null, activity: "idle",
      createdBy: { kind: "thread", threadId: f.sourceThreadId, title: "Thread 0" },
      savedAgent: { id: f.agent.id, name: "Reviewer" },
    }]);
  });

  it("uses the caller's current group and needs no create grant to join it", async () => {
    const f = fixture(["thread.set_group"]);
    const grouped = f.groups.createAndAssign(f.scope, f.sourceThreadId, {
      members: [{ threadId: f.sourceThreadId, expectedRevision: 0 }],
      name: "Existing", now: 500, mutationId: randomUUID(),
    });
    const child = await f.create(true);
    expect(f.groups.getAssignment(f.scope, child.threadId).groupId).toBe(grouped.groupId);
    f.groups.setMain(f.scope, grouped.groupId!, {
      threadId: child.threadId, expectedRevision: 0, expectedAssignmentRevision: 1,
      mutationId: randomUUID(), now: Date.now(),
    });
    await f.create(true);
    expect(f.groups.get(f.scope, grouped.groupId!)).toMatchObject({
      mainThreadId: child.threadId, memberCount: 3,
    });
  });

  it("disambiguates normalized titles without joining an unrelated group or splitting an emoji", async () => {
    const f = fixture();
    const prefix = "a".repeat(119);
    f.database.prepare("UPDATE application_threads SET title = ? WHERE id = ?").run(prefix + "🎵 long", f.sourceThreadId);
    const other = f.ids[1]!;
    const existing = f.groups.createAndAssign(f.scope, other, {
      members: [{ threadId: other, expectedRevision: 0 }],
      name: prefix.toUpperCase(), now: 500, mutationId: randomUUID(),
    });
    const child = await f.create();
    const assigned = f.groups.getAssignment(f.scope, child.threadId);
    expect(assigned.groupId).not.toBe(existing.groupId);
    expect(f.groups.get(f.scope, assigned.groupId!).name).toEqual("a".repeat(116) + " (2)");
    expect(f.groups.get(f.scope, existing.groupId!).memberCount).toBe(1);
  });

  it.each([[], ["thread.set_group"], ["thread_group.create"]].map(grants => ({ grants })))(
    "keeps ungrouped creation available with $grants and rejects explicit grouping atomically", async ({ grants }) => {
      const f = fixture(grants);
      const child = await f.create();
      expect(f.groups.getAssignment(f.scope, child.threadId).groupId).toBeNull();
      expect(f.playback.readThreadPlayback(f.scope, child.threadId)).toEqual({ readAloud: "none", announceEvents: false });
      await expect(f.requireGrouping(
        { kind: "thread_agent", sourceThreadId: f.sourceThreadId, backendKind: "pi" }, f.caller().environmentAuthority,
      )).rejects.toMatchObject({
        code: "permission_denied",
        message: expect.stringContaining(grants.includes("thread.set_group") ? "thread_group.create" : "thread.set_group"),
      });
      expect(f.groups.list(f.scope)).toEqual([]);
      expect(f.database.prepare("SELECT count(*) AS n FROM thread_tool_creation_origins").get()).toEqual({ n: 1 });
      expect(f.database.prepare("SELECT count(*) AS n FROM application_threads").get()).toEqual({ n: 3 });
      expect(f.handoffThreadChange).toHaveBeenCalledOnce();
    },
  );

  it("rolls back the draft, playback and caller assignment when membership insertion fails", async () => {
    const f = fixture();
    f.database.exec(`CREATE TRIGGER reject_group BEFORE INSERT ON thread_group_memberships
      WHEN (SELECT count(*) FROM thread_group_memberships) = 1
      BEGIN SELECT RAISE(ABORT, 'group insertion failed'); END`);
    await expect(f.create()).rejects.toThrow("group insertion failed");
    expect(f.groups.list(f.scope)).toEqual([]);
    expect(f.groups.getAssignment(f.scope, f.sourceThreadId)).toMatchObject({ groupId: null, revision: 0 });
    expect(f.database.prepare("SELECT count(*) AS n FROM application_threads").get()).toEqual({ n: 2 });
    expect(f.playback.readThreadPlaybackOverrides(f.scope)).toEqual({ revision: 0, overrides: {} });
    expect(f.onThreadPlaybackChanged).not.toHaveBeenCalled();
    expect(f.handoffThreadChange).not.toHaveBeenCalled();
  });

  it("denies creation against another principal or tenant before setting playback or assigning the caller", async () => {
    const f = fixture();
    for (const key of ["principalId", "tenantId"]) {
      const other = { ...f.scope, [key]: randomUUID() };
      await expect(f.service.createThread(other, f.draft, f.caller())).rejects.toMatchObject({ code: "not_found" });
    }
    expect(f.playback.readThreadPlaybackOverrides(f.scope)).toEqual({ revision: 0, overrides: {} });
    expect(f.onThreadPlaybackChanged).not.toHaveBeenCalled();
    expect(f.groups.list(f.scope)).toEqual([]);
    expect(f.handoffThreadChange).not.toHaveBeenCalled();
  });

  it("rejects a policy change while the destination resolves", async () => {
    const f = fixture();
    f.resolveNew.mockImplementationOnce(async () => {
      f.tools.agentTools.update(f.scope, f.sourceThreadId, {
        ...f.policy, policySet: null, enabledToolIds: ["thread.create"], expectedRevision: f.policy.revision, now: 500,
      });
      return f.target;
    });
    await expect(f.create()).rejects.toMatchObject({ code: "conflict" });
    expect(f.groups.list(f.scope)).toEqual([]);
    expect(f.handoffThreadChange).not.toHaveBeenCalled();
  });

  it("leaves UI and principal-client drafts alone even with a default thread", async () => {
    const f = fixture();
    const client = f.principalToolClients.create(f.scope, {
      id: randomUUID(), creationRequestId: randomUUID(), name: "Client", enabled: true, toolIds: ["thread.create"],
      defaultEnvironmentId: f.environment.id, defaultWorkspaceId: f.workspace.id, defaultThreadId: f.sourceThreadId,
      allowedEnvironmentIds: [f.environment.id], credentialGeneration: 1, credentialVerifier: new Uint8Array(32).fill(1), now: 500,
    });
    const caller = {
      kind: "agent_tool", initiator: { kind: "principal_client", clientId: client.id }, mutationId: randomUUID(),
      environmentAuthority: {
        ...f.caller().environmentAuthority, callerKind: "principal_client", resourceScope: undefined,
        defaults: { ...f.caller().environmentAuthority.defaults, kind: "principal_client" },
        policyIdentity: { ownerKind: "principal_client", ownerId: client.id, revision: client.policyRevision, credentialGeneration: 1 },
      },
    } as const;
    await f.service.createThread(f.scope, f.draft, { kind: "http_ui" });
    await f.service.createThread(f.scope, f.draft, caller);
    await expect(f.requireGrouping(
      { kind: "principal_client", clientId: client.id, credentialGeneration: 1 }, caller.environmentAuthority,
    )).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("requires a calling thread") });
    expect(f.groups.list(f.scope)).toEqual([]);
    expect(f.playback.readThreadPlaybackOverrides(f.scope)).toEqual({ revision: 0, overrides: {} });
    expect(f.onThreadPlaybackChanged).not.toHaveBeenCalled();
    expect(f.handoffThreadChange).toHaveBeenCalledTimes(2);
  });
});
