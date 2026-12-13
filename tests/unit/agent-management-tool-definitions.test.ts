import { describe, expect, it, vi } from "vitest";
import { sedesMcpToolAnnotations } from "../../src/internal/agent-tool-mcp/mcp-tool-projection.js";
import type { AgentManagementService } from "../../src/server/agent-tools/application/agent-management-service.js";
import type {
  AgentToolDefinition,
  TrustedToolInvocationContext,
} from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import { DomainError } from "../../src/server/domain/errors.js";
import { AgentToolRegistry } from "../../src/server/agent-tools/registry/agent-tool-registry.js";
import {
  createTaskCreateToolDefinition,
  createTaskDeleteToolDefinition,
  createTaskGetToolDefinition,
  createTaskListToolDefinition,
  createTaskUpdateToolDefinition,
} from "../../src/server/agent-tools/tools/task-management-tools.js";
import {
  createThreadCreateToolDefinition,
  createThreadListToolDefinition,
  createThreadSearchSummariesToolDefinition,
} from "../../src/server/agent-tools/tools/thread-management-tools.js";
import { createThreadStatusToolDefinition } from "../../src/server/agent-tools/tools/thread-status-tool.js";
import { createEnvironmentListToolDefinition } from "../../src/server/agent-tools/tools/environment-list-tool.js";
import { createWorkspaceListToolDefinition } from "../../src/server/agent-tools/tools/workspace-list-tool.js";
import { createWorkspaceOpenToolDefinition } from "../../src/server/agent-tools/tools/workspace-open-tool.js";

describe("agent management tool definitions", () => {
  const service = {} as AgentManagementService;
  const definitions: AgentToolDefinition[] = [
    createEnvironmentListToolDefinition(service),
    createWorkspaceListToolDefinition(service),
    createWorkspaceOpenToolDefinition(service),
    createThreadListToolDefinition(service),
    createThreadSearchSummariesToolDefinition(service),
    createThreadCreateToolDefinition({ createThread: vi.fn() }),
    createTaskListToolDefinition(service),
    createTaskGetToolDefinition(service),
    createTaskCreateToolDefinition(service),
    createTaskUpdateToolDefinition(service),
    createTaskDeleteToolDefinition(service),
  ];

  it("registers closed bounded versioned contracts with truthful grouping and effects", () => {
    const registry = new AgentToolRegistry();
    for (const definition of definitions) registry.register(definition);
    expect(registry.list().map(({ id }) => id)).toEqual([
      "environment.list",
      "workspace.list",
      "workspace.open",
      "thread.list",
      "thread.search_summaries",
      "thread.create",
      "task.list",
      "task.get",
      "task.create",
      "task.update",
      "task.delete",
    ]);
    expect(
      definitions
        .filter(({ effects }) => effects.application === "write")
        .map(({ id }) => id),
    ).toEqual([
      "workspace.open",
      "thread.create",
      "task.create",
      "task.update",
    ]);
    expect(registry.get("workspace.list", 5).schemaVersion).toBe(5);
    expect(registry.get("thread.list", 14).schemaVersion).toBe(14);
    expect(() => registry.get("thread.list", 13)).toThrow();
    expect(registry.get("thread.create", 7).schemaVersion).toBe(7);
    expect(() => registry.get("thread.create", 6)).toThrow();
    expect(registry.get("task.list", 5).schemaVersion).toBe(5);
    expect(() => registry.get("task.list", 4)).toThrow();
    for (const id of ["task.get", "task.create", "task.update"] as const) {
      expect(registry.get(id, 3).schemaVersion).toBe(3);
      expect(() => registry.get(id, 2)).toThrow();
    }
    expect(registry.get("workspace.open", 3).schemaVersion).toBe(3);
    expect(registry.get("task.delete", 1).schemaVersion).toBe(1);
  });

  it("registers separately grantable summary search with bounded inputs and safe matches", async () => {
    const items = [{
      threadId: "thread-a",
      title: "A title",
      lifecycle: "settled" as const,
      lastActivityAt: "2026-10-03T00:00:00.000Z",
      project: { id: "project-a", name: "Project A" },
      workspace: { id: "workspace-a", label: "Workspace A" },
      environment: { id: "environment-a", label: "Local" },
      turnId: "turn-a",
      revision: 2,
      excerpt: { before: "A ", match: "saved phrase", after: "." },
    }];
    const searchThreadSummaries = vi.fn().mockReturnValue({ items });
    const definition = createThreadSearchSummariesToolDefinition({ searchThreadSummaries });
    const registry = new AgentToolRegistry();
    registry.register(definition);
    const toolId = "thread.search_summaries";
    const input = {
      query: "saved phrase",
      scope: { kind: "default_workspace" as const },
      groupId: null,
      lifecycle: "settled" as const,
      pageSize: 50,
    };
    expect(registry.validatesInput(toolId, definition.schemaVersion, input)).toBe(true);
    for (const invalid of [
      {}, { ...input, query: "" }, { ...input, query: "X".repeat(241) },
      { ...input, pageSize: 51 }, { ...input, scope: { kind: "workspace" } },
      { ...input, tenantId: "someone-else" },
    ]) {
      expect(registry.validatesInput(toolId, definition.schemaVersion, invalid)).toBe(false);
    }
    expect(registry.validatesOutput(toolId, definition.schemaVersion, { items })).toBe(true);
    expect(registry.validatesOutput(toolId, definition.schemaVersion, { items: [{ ...items[0], summaryText: "full body" }] })).toBe(false);
    expect(definition.environmentAuthority).toEqual({ kind: "scoped_query", resource: "thread" });
    expect(sedesMcpToolAnnotations(definition.effects)).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(definition.adapters.mcp?.name).toBe("sedes_thread_search_summaries");
    const context = invocationContext();
    await expect(definition.execute(input, context)).resolves.toEqual({ items });
    expect(searchThreadSummaries).toHaveBeenCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      input,
      context.environmentAuthority,
      context.abortSignal,
    );
  });

  it("accepts one creator filter and forwards it with the trusted caller", async () => {
    const listThreads = vi.fn().mockResolvedValue({ items: [] });
    const definition = createThreadListToolDefinition({ listThreads } as unknown as AgentManagementService);
    const registry = new AgentToolRegistry();
    registry.register(definition);
    const context = invocationContext();
    for (const input of [{ createdByMe: true }, { createdByThreadId: "another-thread" }]) {
      expect(registry.validatesInput("thread.list", 14, input)).toBe(true);
      await definition.execute(input, context);
      expect(listThreads).toHaveBeenLastCalledWith(
        { tenantId: context.tenantId, principalId: context.principalId },
        context.defaults.workspaceId,
        { ...input, scope: { kind: "default_environment" }, pageSize: 50 },
        context.environmentAuthority,
        context.abortSignal,
      );
    }
    expect(registry.validatesInput("thread.list", 14, { createdByMe: "yes" })).toBe(false);
    expect(registry.validatesInput("thread.list", 14, { createdByThreadId: "" })).toBe(false);
    await expect(definition.execute({ createdByMe: true, createdByThreadId: "other" }, context))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(listThreads).toHaveBeenCalledTimes(2);
  });

  it("publishes bounded creator and saved Agent information in status and list", () => {
    const registry = new AgentToolRegistry();
    registry.register(createThreadListToolDefinition(service));
    registry.register(createThreadStatusToolDefinition({ readThreadStatus: async () => undefined }));
    const status = {
      backend: "codex_app_server", activity: "idle", lifecycle: "active", pinned: false, group: null,
      savedAgent: { id: "10000000-0000-4000-8000-000000000012", name: "Neon" },
    };
    const summary = {
      ...status, id: "child", title: "Review", lastActivityAt: "2026-12-01T00:00:00Z",
      workspace: { id: "workspace-a", label: "Project" }, environment: { id: "env-a", label: "Local" },
      automations: {
        totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0,
        inFlightCount: 0, attentionCount: 0, revision: 0,
      },
    };
    for (const [createdBy, valid] of [
      [{ kind: "thread", threadId: "caller", title: "Review owner" }, true],
      [{ kind: "principal_client" }, true],
      [{ kind: "principal_client", clientId: "private" }, false],
      [{ kind: "thread", threadId: "caller" }, false],
    ] as const) {
      expect(registry.validatesOutput("thread.status", 10, { ...status, threadId: summary.id, createdBy })).toBe(valid);
      expect(registry.validatesOutput("thread.list", 14, { items: [{ ...summary, createdBy }] })).toBe(valid);
    }
  });

  it("forwards the unseen update filter and validates wake details in thread list results", async () => {
    const wake = {
      wokeAt: "2026-11-30T00:00:00.000Z",
      reason: "needs-input",
      reminderText: "Check the results",
    };
    const item = {
      id: "thread-a",
      title: "A thread",
      lastActivityAt: "2026-11-29T00:00:00.000Z",
      workspace: { id: "workspace-a", label: "Workspace A" },
      environment: { id: "environment-a", label: "Local" },
      backend: "pi",
      lifecycle: "active",
      activity: "waiting_for_input",
      pinned: false,
      group: null,
      automations: {
        totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0,
        inFlightCount: 0, attentionCount: 0, revision: 0,
      },
      wake,
    };
    const listThreads = vi.fn().mockResolvedValue({ items: [item] });
    const definition = createThreadListToolDefinition({ listThreads } as unknown as AgentManagementService);
    const registry = new AgentToolRegistry();
    registry.register(definition);
    const context = invocationContext();
    expect(registry.validatesInput("thread.list", 14, { hasUnseenUpdate: false })).toBe(true);
    expect(registry.validatesInput("thread.list", 14, { hasUnseenUpdate: "true" })).toBe(false);
    await expect(definition.execute({ hasUnseenUpdate: true }, context)).resolves.toEqual({ items: [item] });
    expect(listThreads).toHaveBeenCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      context.defaults.workspaceId,
      { scope: { kind: "default_environment" }, pageSize: 50, hasUnseenUpdate: true },
      context.environmentAuthority,
      context.abortSignal,
    );
    expect(registry.validatesOutput("thread.list", 14, { items: [item] })).toBe(true);
    expect(registry.validatesOutput("thread.list", 14, {
      items: [{ ...item, wake: { ...wake, reminderText: "X".repeat(1_001) } }],
    })).toBe(false);
  });

  it("bounds completed-task deletion and forwards trusted authority", async () => {
    const registry = new AgentToolRegistry();
    const deleteTask = vi.fn().mockResolvedValue({ taskId: "task-1", deleted: true });
    const definition = createTaskDeleteToolDefinition({ deleteTask } as unknown as AgentManagementService);
    registry.register(definition);
    const input = { taskId: "task-1", expectedRevision: 2 };
    expect(registry.validatesInput("task.delete", 1, input)).toBe(true);
    for (const invalid of [
      { taskId: "task-1" },
      { ...input, expectedRevision: -1 },
      { ...input, expectedRevision: 1.5 },
      { ...input, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...input, completed: true },
      { ...input, taskId: "" },
      { ...input, taskId: "x".repeat(129) },
    ]) expect(registry.validatesInput("task.delete", 1, invalid)).toBe(false);
    expect(registry.validatesOutput("task.delete", 1, { taskId: "task-1", deleted: true })).toBe(true);
    expect(registry.validatesOutput("task.delete", 1, { taskId: "task-1", deleted: "true" })).toBe(false);
    expect(definition.description).toBe("Deletes a completed task at the expected revision. Invoke only at the user’s request.");
    expect(definition.adapters.mcp?.name).toBe("sedes_task_delete");
    expect(definition.effects.application).toBe("destructive");
    expect(sedesMcpToolAnnotations(definition.effects)).toEqual({
      readOnlyHint: false, destructiveHint: true, openWorldHint: false,
    });
    const context = invocationContext();
    await expect(definition.execute(input, context)).resolves.toEqual({ taskId: "task-1", deleted: true });
    expect(deleteTask).toHaveBeenCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      input.taskId,
      context.environmentAuthority,
      input.expectedRevision,
    );
  });

  it("enforces paging and task bounds identically through canonical schemas", () => {
    const registry = new AgentToolRegistry();
    for (const definition of definitions) registry.register(definition);
    expect(
      registry.validatesInput("workspace.list", 5, { pageSize: 100 }),
    ).toBe(true);
    expect(
      registry.validatesInput("workspace.list", 5, { pageSize: 101 }),
    ).toBe(false);
    expect(
      registry.validatesInput("workspace.list", 5, {
        scope: { kind: "environment", environmentId: "environment-a" },
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("workspace.list", 5, {
        scope: { kind: "environment" },
      }),
    ).toBe(false);
    expect(registry.validatesInput("environment.list", 1, {})).toBe(true);
    expect(
      registry.validatesInput("thread.list", 14, {
        scope: { kind: "all_allowed_environments" },
        query: "user docs",
        groupId: "10000000-0000-4000-8000-000000000001",
        lifecycle: "parked",
        lastActivityAfter: "2026-08-09T00:00:00.000Z",
        hasAutomation: false,
      }),
    ).toBe(true);
    expect(registry.validatesInput("thread.list", 14, { groupId: null })).toBe(true);
    expect(registry.validatesInput("thread.list", 14, { groupId: "a group name" })).toBe(false);
    expect(
      registry.validatesInput("thread.list", 14, { lifecycle: "settled" }),
    ).toBe(true);
    expect(
      registry.validatesInput("thread.list", 14, {
        scope: { kind: "workspace" },
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("thread.list", 14, { titleFilter: "obsolete" }),
    ).toBe(false);
    expect(
      registry.validatesInput("environment.list", 1, { environmentId: "x" }),
    ).toBe(false);
    expect(
      registry.validatesInput("workspace.open", 3, {
        environmentId: "environment-a",
        path: "/srv/projects/sedes",
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("workspace.open", 3, {
        environmentId: "environment-a",
        path: "x".repeat(4_097),
      }),
    ).toBe(false);
    // Joining an existing project is authorized as a project ref.
    expect(
      registry.validatesInput("workspace.open", 3, {
        environmentId: "environment-a",
        path: "/srv/projects/sedes",
        projectId: "project-a",
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("workspace.open", 3, {
        environmentId: "environment-a",
        path: "/srv/projects/sedes",
        project: { kind: "new", name: "sedes" },
      }),
    ).toBe(false);
    const opened = {
      workspaceId: "workspace-a",
      environmentId: "environment-a",
      label: "sedes",
      availability: "available",
    };
    expect(registry.validatesOutput("workspace.open", 3, opened)).toBe(false);
    expect(
      registry.validatesOutput("workspace.open", 3, {
        ...opened,
        projectId: "project-a",
      }),
    ).toBe(true);
    const listed = {
      id: "workspace-a",
      label: "sedes",
      availability: "available",
      lastOpenedAt: "2026-10-02T00:00:00.000Z",
      environment: { id: "environment-a", label: "Local" },
    };
    expect(
      registry.validatesOutput("workspace.list", 5, { items: [listed] }),
    ).toBe(false);
    expect(
      registry.validatesOutput("workspace.list", 5, {
        items: [{ ...listed, project: { id: "project-a", name: "😀".repeat(240) } }],
      }),
    ).toBe(true);
    expect(
      registry.validatesOutput("workspace.list", 5, {
        items: [{ ...listed, project: { id: "project-a", name: "x".repeat(241) } }],
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("task.create", 3, {
        title: "Bounded task",
        scope: { kind: "global" },
        files: ["/tmp/design.md"],
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("task.update", 3, {
        taskId: "task-1",
        expectedRevision: -1,
        completed: true,
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("task.list", 5, {
        scope: { kind: "project" },
        scopeMode: "subtree",
        completed: false,
        pinned: true,
        backlog: false,
        query: "release",
        projection: "full",
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("task.create", 3, {
        title: "Later",
        pinned: true,
        backlog: true,
        scope: { kind: "thread" },
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("task.update", 3, {
        taskId: "task-1",
        expectedRevision: 0,
        backlog: false,
      }),
    ).toBe(true);
    const placed = {
      id: "task-1",
      scope: { kind: "global" },
      title: "Placed",
      details: "",
      pinned: true,
      backlog: true,
      files: [],
      completedAt: null,
      revision: 0,
      createdAt: "2026-10-03T00:00:00.000Z",
      updatedAt: "2026-10-03T00:00:00.000Z",
    };
    expect(registry.validatesOutput("task.get", 3, placed)).toBe(true);
    const { backlog: _backlog, ...unplaced } = placed;
    expect(registry.validatesOutput("task.get", 3, unplaced)).toBe(false);
    expect(
      registry.validatesInput("task.list", 5, {
        scope: { kind: "global" },
      }),
    ).toBe(false);
    // The former workspace scope has no input alias.
    expect(
      registry.validatesInput("task.list", 5, {
        scope: { kind: "workspace", workspaceId: "workspace-a" },
        scopeMode: "exact",
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("task.create", 3, {
        title: "Shared",
        scope: { kind: "project", projectId: "project-a" },
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("task.update", 3, {
        taskId: "task-1",
        expectedRevision: 0,
      }),
    ).toBe(false);
  });

  it("passes server-derived scope and cancellation to environment and workspace management", async () => {
    const listEnvironments = vi.fn(() => [
      {
        id: "environment-a",
        label: "Rocky 8",
        availability: "available" as const,
      },
    ]);
    const openWorkspaceForAgent = vi.fn(async () => ({
      workspaceId: "workspace-a",
      environmentId: "environment-a",
      projectId: "project-a",
      label: "sedes",
      availability: "available" as const,
    }));
    const listWorkspaces = vi.fn(() => ({ items: [] }));
    const scoped = {
      listEnvironments,
      listWorkspaces,
      openWorkspaceForAgent,
    } as unknown as AgentManagementService;
    const context = invocationContext();

    await expect(
      createEnvironmentListToolDefinition(scoped).execute({}, context),
    ).resolves.toEqual({
      items: [
        { id: "environment-a", label: "Rocky 8", availability: "available" },
      ],
    });
    await expect(
      createWorkspaceOpenToolDefinition(scoped).execute(
        { environmentId: "environment-a", path: "/srv/projects/sedes" },
        context,
      ),
    ).resolves.toEqual({
      workspaceId: "workspace-a",
      environmentId: "environment-a",
      projectId: "project-a",
      label: "sedes",
      availability: "available",
    });
    await expect(
      createWorkspaceListToolDefinition(scoped).execute({}, context),
    ).resolves.toEqual({ items: [] });
    const expectedScope = {
      tenantId: context.tenantId,
      principalId: context.principalId,
    };
    expect(listEnvironments).toHaveBeenCalledWith(expectedScope, context.environmentAuthority);
    expect(openWorkspaceForAgent).toHaveBeenCalledWith(
      expectedScope,
      { environmentId: "environment-a", path: "/srv/projects/sedes" },
      context.environmentAuthority,
      context.abortSignal,
    );
    expect(listWorkspaces).toHaveBeenCalledWith(
      expectedScope,
      { scope: { kind: "default_environment" }, pageSize: 50 },
      context.environmentAuthority,
    );
  });

  it("passes validated task updates and preserves stale revision conflicts", async () => {
    const updatedTask = {
      id: "10000000-0000-4000-8000-000000000001",
      scope: { kind: "global" as const },
      title: "Updated",
      details: "",
      pinned: false,
      files: [],
      completedAt: null,
      revision: 4,
      createdAt: "2026-08-08T00:00:00.000Z",
      updatedAt: "2026-08-08T00:01:00.000Z",
    };
    const updateTask = vi
      .fn()
      .mockResolvedValueOnce(updatedTask)
      .mockRejectedValueOnce(
        new DomainError("task_revision_conflict", "Task changed."),
      );
    const definition = createTaskUpdateToolDefinition({
      updateTask,
    } as unknown as AgentManagementService);
    const context = invocationContext();
    await expect(
      definition.execute(
        {
          taskId: updatedTask.id,
          expectedRevision: 3,
          title: "Updated",
        },
        context,
      ),
    ).resolves.toEqual(updatedTask);
    expect(updateTask).toHaveBeenCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      context.mutationId,
      updatedTask.id,
      context.environmentAuthority,
      expect.objectContaining({ expectedRevision: 3, title: "Updated" }),
    );
    await expect(
      definition.execute(
        {
          taskId: updatedTask.id,
          expectedRevision: 3,
          completed: true,
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "task_revision_conflict" });
  });

  it("uses trusted task target defaults and the authoritative path validator", async () => {
    const listTasks = vi.fn().mockReturnValue({
      projection: "summary",
      items: [],
    });
    const listDefinition = createTaskListToolDefinition({
      listTasks,
    } as unknown as AgentManagementService);
    const context = invocationContext();
    await listDefinition.execute(
      { scope: { kind: "thread" }, scopeMode: "exact" },
      context,
    );
    expect(listTasks).toHaveBeenCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      { kind: "thread", threadId: context.defaults.threadId },
      context.environmentAuthority,
      { scopeMode: "exact", projection: "summary", pageSize: 50 },
    );
    await listDefinition.execute(
      {
        scope: { kind: "project", projectId: "project-a" },
        scopeMode: "subtree",
      },
      context,
    );
    expect(listTasks).toHaveBeenLastCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      { kind: "project", projectId: "project-a" },
      context.environmentAuthority,
      { scopeMode: "subtree", projection: "summary", pageSize: 50 },
    );
    await expect(
      listDefinition.execute(
        { scope: { kind: "thread" }, scopeMode: "exact", query: "   " },
        context,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(listTasks).toHaveBeenCalledTimes(2);

    const createDefinition = createTaskCreateToolDefinition({
      createTask: vi.fn(),
    } as unknown as AgentManagementService);
    await expect(
      createDefinition.execute(
        {
          title: "Bad path",
          files: ["relative.md"],
          scope: { kind: "global" },
        },
        context,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
  });

  it("normalizes thread creation titles through the shared application contract", async () => {
    const createThread = vi.fn(async () => ({
      threadId: "created-thread",
      workspaceId: "source-workspace",
      targetId: "target-1",
    }));
    const definition = createThreadCreateToolDefinition({
      createThread,
    });
    const abortSignal = new AbortController().signal;
    const context: TrustedToolInvocationContext = {
      ...invocationContext(),
      subject: {
        kind: "thread_agent",
        sourceThreadId: "source-thread",
        backendKind: "pi",
      },
      defaults: {
        kind: "thread_agent",
        environmentId: "environment-a",
        workspaceId: "source-workspace",
        projectId: "project-1",
        threadId: "source-thread",
      },
      policyIdentity: {
        ownerKind: "thread",
        ownerId: "source-thread",
        revision: 1,
      },
      environmentAuthority: {
        id: "environment-grant-1",
        callerKind: "thread_agent",
        defaults: {
          kind: "thread_agent",
          environmentId: "environment-a",
          workspaceId: "source-workspace",
          projectId: "project-1",
          threadId: "source-thread",
        },
        policyIdentity: {
          ownerKind: "thread",
          ownerId: "source-thread",
          revision: 1,
        },
        admittedEnvironmentIds: ["environment-a"],
        targetEnvironmentIds: ["environment-a"],
        resolvedResourceRefs: [
          {
            kind: "workspace",
            id: "source-workspace",
            environmentId: "environment-a",
          },
        ],
        display: { targetEnvironmentLabels: [], resourceLabels: [] },
        canonicalInputDigest: "input-digest",
        authorityDigest: "authority-digest",
      },
      abortSignal,
    };

    const configuration = {
      kind: "saved_agent" as const,
      agentId: "10000000-0000-4000-8000-000000000012",
    };
    await definition.execute({ title: " \n ", configuration }, context);
    await definition.execute(
      { title: "  Review\nnext\r\nline  ", configuration, groupWithCaller: false },
      context,
    );

    expect(createThread).toHaveBeenNthCalledWith(
      1,
      { tenantId: "tenant-1", principalId: "principal-1" },
      {
        title: "New thread",
        workspaceId: "source-workspace",
        configuration,
        executionWorkspace: { kind: "direct" },
      },
      {
        kind: "agent_tool",
        initiator: {
          kind: "thread_agent",
          sourceThreadId: "source-thread",
          sourceWorkspaceId: "source-workspace",
        },
        mutationId: context.mutationId,
        environmentAuthority: context.environmentAuthority,
      },
      abortSignal,
    );
    expect(createThread).toHaveBeenNthCalledWith(
      2,
      { tenantId: "tenant-1", principalId: "principal-1" },
      {
        title: "Review next line",
        groupWithCaller: false,
        workspaceId: "source-workspace",
        configuration,
        executionWorkspace: { kind: "direct" },
      },
      {
        kind: "agent_tool",
        initiator: {
          kind: "thread_agent",
          sourceThreadId: "source-thread",
          sourceWorkspaceId: "source-workspace",
        },
        mutationId: context.mutationId,
        environmentAuthority: context.environmentAuthority,
      },
      abortSignal,
    );
  });

  it("creates a principal-client thread with client provenance and no controller thread", async () => {
    const createThread = vi.fn(async () => ({
      threadId: "created-thread",
      workspaceId: "principal-workspace",
      targetId: "target-1",
    }));
    const definition = createThreadCreateToolDefinition({ createThread });
    const base = invocationContext();
    const defaults = {
      kind: "principal_client" as const,
      environmentId: "environment-1",
      workspaceId: "principal-workspace",
    };
    const policyIdentity = {
      ownerKind: "principal_client" as const,
      ownerId: "client-1",
      revision: 3,
      credentialGeneration: 2,
    };
    const context: TrustedToolInvocationContext = {
      ...base,
      subject: {
        kind: "principal_client",
        clientId: "client-1",
        credentialGeneration: 2,
      },
      defaults,
      policyIdentity,
      environmentAuthority: {
        ...base.environmentAuthority,
        callerKind: "principal_client",
        defaults,
        policyIdentity,
      },
    };

    await definition.execute(
      {
        title: "External draft",
        configuration: { kind: "custom", targetId: "target-1" },
      },
      context,
    );

    expect(createThread).toHaveBeenCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      {
        title: "External draft",
        workspaceId: "principal-workspace",
        configuration: { kind: "custom", targetId: "target-1" },
        executionWorkspace: { kind: "direct" },
      },
      {
        kind: "agent_tool",
        initiator: { kind: "principal_client", clientId: "client-1" },
        mutationId: context.mutationId,
        environmentAuthority: context.environmentAuthority,
      },
      context.abortSignal,
    );
  });

  it("defaults thread discovery to the source environment without workspace context", async () => {
    const listThreads = vi.fn().mockResolvedValue({ items: [] });
    const definition = createThreadListToolDefinition({
      listThreads,
    } as unknown as AgentManagementService);
    const context: TrustedToolInvocationContext = {
      ...invocationContext(),
      subject: {
        kind: "principal_client",
        clientId: "client-1",
        credentialGeneration: 1,
      },
      defaults: { kind: "principal_client", environmentId: "environment-1" },
      policyIdentity: {
        ownerKind: "principal_client",
        ownerId: "client-1",
        revision: 1,
        credentialGeneration: 1,
      },
      environmentAuthority: {
        ...invocationContext().environmentAuthority,
        callerKind: "principal_client",
        defaults: {
          kind: "principal_client",
          environmentId: "environment-1",
        },
        policyIdentity: {
          ownerKind: "principal_client",
          ownerId: "client-1",
          revision: 1,
          credentialGeneration: 1,
        },
      },
    };

    await expect(definition.execute({}, context)).resolves.toEqual({
      items: [],
    });
    expect(listThreads).toHaveBeenLastCalledWith(
      { tenantId: context.tenantId, principalId: context.principalId },
      undefined,
      { scope: { kind: "default_environment" }, pageSize: 50 },
      context.environmentAuthority,
      context.abortSignal,
    );
    await expect(
      definition.execute(
        { lastActivityAfter: "not-a-valid-timestamp" },
        context,
      ),
    ).rejects.toMatchObject({ name: "ZodError" });
    await expect(definition.execute({ createdByMe: true }, context))
      .rejects.toMatchObject({ code: "invalid_input" });
    await expect(definition.execute({ groupId: "x".repeat(36) }, context))
      .rejects.toMatchObject({ name: "ZodError" });
    expect(listThreads).toHaveBeenCalledTimes(1);
  });
});

function invocationContext(): TrustedToolInvocationContext {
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
      workspaceId: "10000000-0000-4000-8000-000000000011",
      projectId: "project-1",
      threadId: "10000000-0000-4000-8000-000000000010",
    },
    policyIdentity: {
      ownerKind: "thread",
      ownerId: "10000000-0000-4000-8000-000000000010",
      revision: 0,
    },
    adapter: "http",
    effectiveCapabilities: [],
    hasCapability: () => false,
    environmentAuthority: {
      id: "authority-1",
      callerKind: "thread_agent",
      defaults: {
        kind: "thread_agent",
        environmentId: "environment-1",
        workspaceId: "10000000-0000-4000-8000-000000000011",
        projectId: "project-1",
        threadId: "10000000-0000-4000-8000-000000000010",
      },
      policyIdentity: {
        ownerKind: "thread",
        ownerId: "10000000-0000-4000-8000-000000000010",
        revision: 0,
      },
      admittedEnvironmentIds: ["environment-1"],
      targetEnvironmentIds: ["environment-1"],
      resolvedResourceRefs: [],
      display: {
        defaultEnvironmentLabel: "Local",
        targetEnvironmentLabels: ["Local"],
        resourceLabels: [],
      },
      canonicalInputDigest: "a".repeat(64),
      authorityDigest: "b".repeat(64),
    },
    requestId: "request-1",
    abortSignal: new AbortController().signal,
    reportProgress: () => undefined,
  };
}
