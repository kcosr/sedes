import { describe, expect, it, vi } from "vitest";
import { AgentManagementService, type AgentThreadSummarySearchInput } from "../../src/server/agent-tools/application/agent-management-service.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { AutomationRepository } from "../../src/server/db/repositories/automation-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import type { RequestScope } from "../../src/server/identity/identity-provider.js";
import { savedAgentDatabase } from "../support/saved-agent-fixture.js";
import { randomUUID } from "node:crypto";
import type { TaskScope } from "../../src/shared/protocol/tasks.js";
import type { NormalizedThreadSummary } from "../../src/shared/protocol/conversation.js";
import { ThreadGroupRepository } from "../../src/server/db/repositories/thread-group-repository.js";
import { DatabaseAgentToolApplicationReader } from "../../src/server/agent-tools/application/database-agent-tool-application-reader.js";
import { DatabaseAgentToolSourceAuthority } from "../../src/server/agent-tools/application/database-agent-tool-source-authority.js";
import { TaskRepository } from "../../src/server/db/repositories/task-repository.js";
import { TaskService } from "../../src/server/domain/task-service.js";
import {
  AgentToolEnvironmentAuthorityResolver,
  createTrustedEnvironmentAuthorityGrant,
} from "../../src/server/agent-tools/environment/environment-authority.js";
import { CANONICAL_AGENT_TOOL_MANIFEST, CANONICAL_AGENT_TOOL_MANIFEST_ENTRIES } from "../../src/server/agent-tools/registry/canonical-agent-tool-manifest.js";

const scope = { tenantId: "tenant-1", principalId: "principal-1" };

function service() {
  return {
    management: new AgentManagementService({
      database: {} as never,
      inventory: {
        getThread: () => ({
          thread: { connectionProfileId: "source-target" },
        }),
        getWorkspace: () => ({}),
      } as never,
      threadSummaries: {} as never,
      runtimes: {} as never,
      workspaces: {} as never,
      taskRepository: {} as never,
      tasks: {} as never,
      authorityReader: {} as never,
    }),
  };
}

function discoveryFixture() {
  const current = savedAgentDatabase();
  const inventory = new InventoryRepository(current.database);
  const environment = current.database
    .prepare(
      `SELECT id, label FROM execution_environments
       WHERE tenant_id = ? AND owner_principal_id = ?`,
    )
    .get(current.scope.tenantId, current.scope.principalId) as {
    id: string;
    label: string;
  };
  const profile = current.database
    .prepare(
      `SELECT id FROM agent_connection_profiles
       WHERE tenant_id = ? AND owner_principal_id = ?`,
    )
    .get(current.scope.tenantId, current.scope.principalId) as { id: string };
  const workspaceA = inventory.upsertWorkspace(current.scope, {
    id: "10000000-0000-4000-8000-000000000001",
    environmentId: environment.id,
    canonicalPath: "/tmp/discovery-a",
    displayName: "Same project",
    project: { kind: "new", name: "Same project" },
    available: true,
    trustState: "trusted",
    environmentConfigurationRevision: 0,
    now: 1_000,
  });
  const workspaceB = inventory.upsertWorkspace(current.scope, {
    id: "10000000-0000-4000-8000-000000000002",
    environmentId: environment.id,
    canonicalPath: "/tmp/discovery-b",
    displayName: "Other project",
    project: { kind: "new", name: "Other project" },
    available: true,
    trustState: "trusted",
    environmentConfigurationRevision: 0,
    now: 2_000,
  });
  const remoteEnvironmentId = "30000000-0000-4000-8000-000000000001";
  current.database
    .prepare(
      `INSERT INTO execution_environments(
         tenant_id, owner_principal_id, id, kind, label, availability,
         diagnostic_code, revision, configuration_revision,
         configuration_fingerprint, created_at, updated_at
       )
       SELECT tenant_id, owner_principal_id, ?, 'ssh', 'Remote', availability,
         diagnostic_code, revision, configuration_revision,
         configuration_fingerprint, created_at, updated_at
       FROM execution_environments
       WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
    )
    .run(
      remoteEnvironmentId,
      current.scope.tenantId,
      current.scope.principalId,
      environment.id,
    );
  const remoteWorkspace = inventory.upsertWorkspace(current.scope, {
    id: "10000000-0000-4000-8000-000000000003",
    environmentId: remoteEnvironmentId,
    canonicalPath: "/tmp/discovery-remote",
    displayName: "Remote project",
    // The same project on another environment.
    project: { kind: "existing", projectId: workspaceA.projectId },
    available: true,
    trustState: "trusted",
    environmentConfigurationRevision: 0,
    now: 2_500,
  });
  const bindings = new ConversationBindingRepository(current.database);
  const older = bindings.createUnboundThread(current.scope, {
    id: "20000000-0000-4000-8000-000000000001",
    workspaceId: workspaceA.id,
    connectionProfileId: profile.id,
    title: "USER DOCS",
    now: 3_000,
  });
  const newer = bindings.createUnboundThread(current.scope, {
    id: "20000000-0000-4000-8000-000000000002",
    workspaceId: workspaceB.id,
    connectionProfileId: profile.id,
    title: "User docs follow-up",
    now: 4_000,
  });
  const tiedFirst = bindings.createUnboundThread(current.scope, {
    id: "20000000-0000-4000-8000-000000000003",
    workspaceId: workspaceA.id,
    connectionProfileId: profile.id,
    title: "Tie first",
    now: 5_000,
  });
  const tiedSecond = bindings.createUnboundThread(current.scope, {
    id: "20000000-0000-4000-8000-000000000004",
    workspaceId: workspaceA.id,
    connectionProfileId: profile.id,
    title: "Tie second",
    now: 5_000,
  });
  const summaries = new Map([
    [
      older.id,
      {
        id: older.id,
        workspaceId: workspaceA.id,
        title: { text: "USER DOCS" },
      },
    ],
    [
      newer.id,
      {
        id: newer.id,
        workspaceId: workspaceB.id,
        title: { text: "User docs follow-up" },
      },
    ],
    [
      tiedFirst.id,
      {
        id: tiedFirst.id,
        workspaceId: workspaceA.id,
        title: { text: "Tie first" },
      },
    ],
    [
      tiedSecond.id,
      {
        id: tiedSecond.id,
        workspaceId: workspaceA.id,
        title: { text: "Tie second" },
      },
    ],
  ]);
  const automations = new Map<
    string,
    NonNullable<NormalizedThreadSummary["automations"]>
  >();
  const management = new AgentManagementService({
    database: current.database,
    inventory,
    threadSummaries: {
      listByIds: (_scope: unknown, ids: readonly string[]) =>
        ids.map((id) => {
          const state = current.database
            .prepare(
              `SELECT inventory_state AS inventoryState
               FROM thread_principal_state
               WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`,
            )
            .get(current.scope.tenantId, current.scope.principalId, id) as {
            inventoryState: "active" | "snoozed" | "parked" | "archived";
          };
          return {
            ...summaries.get(id)!,
            backingState: "unbound",
            available: true,
            inventoryState: state.inventoryState,
            automations: automations.get(id) ?? { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
          };
        }),
    } as never,
    runtimes: { captureLoadedState: async () => undefined },
    workspaces: {} as never,
    taskRepository: {} as never,
    tasks: {} as never,
    authorityReader: {} as never,
  });
  const environmentAuthority = {
    id: "environment-authority-1",
    resourceScope: {allowOtherEnvironments:false,allowOtherProjects:true},
    callerKind: "thread_agent" as const,
    defaults: {
      kind: "thread_agent" as const,
      environmentId: environment.id,
      workspaceId: workspaceA.id,
      projectId: workspaceA.projectId,
      threadId: "source-thread",
    },
    policyIdentity: {
      ownerKind: "thread" as const,
      ownerId: "source-thread",
      revision: 1,
    },
    admittedEnvironmentIds: [environment.id],
    targetEnvironmentIds: [environment.id],
    resolvedResourceRefs: [
      {
        kind: "workspace" as const,
        id: workspaceA.id,
        environmentId: environment.id,
      },
      {
        kind: "workspace" as const,
        id: workspaceB.id,
        environmentId: environment.id,
      },
    ],
    display: { targetEnvironmentLabels: [], resourceLabels: [] },
    canonicalInputDigest: "input-digest",
    authorityDigest: "authority-digest",
  };
  return {
    ...current,
    inventory,
    management,
    automations,
    environment,
    workspaceA,
    workspaceB,
    remoteEnvironmentId,
    remoteWorkspace,
    older,
    newer,
    tiedFirst,
    tiedSecond,
    environmentAuthority,
  };
}

function recordUnseenCompletion(
  completions: SubmissionCompletionRepository,
  requestScope: RequestScope,
  threadId: string,
): string {
  const operationId = randomUUID();
  completions.recordAccepted(requestScope, threadId, { operationId, acceptedAt: 5_900 });
  completions.observeCompletion(requestScope, threadId, operationId, {
    completionIdentity: `${operationId}-terminal`, observedAt: 6_100, createAttention: true,
  });
  return operationId;
}

describe("AgentManagementService discovery", () => {
  it("searches only saved summaries and intersects project and environment grants before paging", () => {
    const f = discoveryFixture();
    try {
      const remoteProfileId = randomUUID();
      f.database.prepare(`INSERT INTO agent_connection_profiles(
        tenant_id, owner_principal_id, id, template_id, backend_instance_id,
        backend_kind, execution_environment_id, kind, label, enabled,
        configuration_revision, created_at, updated_at, configuration_fingerprint
      ) SELECT tenant_id, owner_principal_id, ?, ?, backend_instance_id, backend_kind,
        ?, kind, label, enabled, configuration_revision, created_at, updated_at, configuration_fingerprint
      FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND execution_environment_id = ?`)
        .run(remoteProfileId, randomUUID(), f.remoteEnvironmentId, f.scope.tenantId, f.scope.principalId, f.environment.id);
      const remote = new ConversationBindingRepository(f.database).createUnboundThread(f.scope, {
        workspaceId: f.remoteWorkspace.id,
        connectionProfileId: remoteProfileId,
        title: "Remote title",
        now: 6_000,
      });
      f.database.prepare(`UPDATE thread_principal_state SET inventory_state = 'archived', state_changed_at = 7000
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`)
        .run(f.scope.tenantId, f.scope.principalId, f.older.id);
      const save = f.database.prepare(`INSERT INTO turn_summaries(
        tenant_id, principal_id, thread_id, turn_id, source_digest, origin, revision, summary_text
      ) VALUES (?, ?, ?, ?, ?, 'manual', 1, ?)`);
      for (const [id, turnId] of [[f.older.id, "turn-a"], [f.older.id, "turn-b"], [f.newer.id, "turn-c"], [remote.id, "turn-d"]]) {
        save.run(f.scope.tenantId, f.scope.principalId, id, turnId, "f".repeat(64), "Published Café% result.");
      }

      const resolver = new AgentToolEnvironmentAuthorityResolver(new DatabaseAgentToolSourceAuthority(f.database, new Uint8Array(32).fill(9)));
      const tool = CANONICAL_AGENT_TOOL_MANIFEST["thread.search_summaries"];
      const { defaults } = f.environmentAuthority;
      const locked = { allowOtherProjects: false, allowOtherEnvironments: false };
      const search = (input: AgentThreadSummarySearchInput, resourceScope = locked, revision = 1) => {
        const resolved = resolver.resolve({ tool, input, scope: f.scope, defaults, resourceScope });
        const grant = createTrustedEnvironmentAuthorityGrant({
          ...resolved,
          tool,
          callerKind: "thread_agent",
          defaults,
          resourceScope,
          policyIdentity: { ownerKind: "thread", ownerId: defaults.threadId, revision },
          admittedEnvironmentIds: resourceScope.allowOtherEnvironments
            ? [f.environment.id, f.remoteEnvironmentId] : [f.environment.id],
        });
        return f.management.searchThreadSummaries(f.scope, input, grant, new AbortController().signal);
      };
      const base = { query: "CAFÉ%", pageSize: 1 };
      const first = search(base);
      expect(first.items).toEqual([expect.objectContaining({
        threadId: f.older.id,
        turnId: "turn-a",
        revision: 1,
        lifecycle: "archived",
        excerpt: { before: "Published ", match: "Café%", after: " result." },
      })]);
      expect(first.nextCursor).toBeDefined();
      const second = search({ ...base, cursor: first.nextCursor });
      expect(second.items.map(item => item.turnId)).toEqual(["turn-b"]);
      expect(second.nextCursor).toBeUndefined();
      expect(() => search({ ...base, cursor: first.nextCursor }, locked, 2)).toThrow(expect.objectContaining({ code: "cursor_invalid" }));
      expect(() => search({ ...base, pageSize: 2, cursor: first.nextCursor })).toThrow(expect.objectContaining({ code: "cursor_invalid" }));
      expect(search({ ...base, scope: { kind: "workspace", workspaceId: f.workspaceB.id } }).items).toEqual([]);
      expect(search({ query: "USER DOCS" }).items).toEqual([]);
      expect(() => search({ query: "\t " })).toThrow(expect.objectContaining({ code: "bad_request" }));

      const all = { query: "café%", scope: { kind: "all_allowed_environments" as const } };
      expect(search(all, { ...locked, allowOtherEnvironments: true }).items.map(item => item.threadId))
        .toEqual([remote.id, f.older.id, f.older.id]);
      expect(search(all, { ...locked, allowOtherProjects: true }).items.map(item => item.threadId))
        .toEqual([f.newer.id, f.older.id, f.older.id]);
    } finally {
      f.database.close();
    }
  });

  it.each([[false,false],[true,false],[false,true],[true,true]] as const)("filters workspace rows before paging for environment=%s and project=%s", (allowOtherEnvironments,allowOtherProjects)=>{
    const f=discoveryFixture();
    try {
      const authority={...f.environmentAuthority,resourceScope:{allowOtherEnvironments,allowOtherProjects},
        admittedEnvironmentIds:allowOtherEnvironments?[f.environment.id,f.remoteEnvironmentId]:[f.environment.id],
        targetEnvironmentIds:allowOtherEnvironments?[f.environment.id,f.remoteEnvironmentId]:[f.environment.id]};
      const expected=[...(allowOtherEnvironments?[f.remoteWorkspace.id]:[]),...(allowOtherProjects?[f.workspaceB.id]:[]),f.workspaceA.id];
      const found:string[]=[];let cursor:string|undefined;
      do {const page=f.management.listWorkspaces(f.scope,{scope:{kind:"all_allowed_environments"},pageSize:1,...(cursor?{cursor}:{})},authority);found.push(...page.items.map(item=>item.id));cursor=page.nextCursor;} while(cursor);
      expect(found).toEqual(expected);
      if(!allowOtherEnvironments) expect(f.management.listWorkspaces(f.scope,{scope:{kind:"environment",environmentId:f.remoteEnvironmentId},pageSize:10},authority).items).toEqual([]);
    } finally {f.database.close();}
  });
  it("filters other project thread rows before pagination and binds cursors to the effective scope",async()=>{
    const f=discoveryFixture();try {
      const authority={...f.environmentAuthority,resourceScope:{allowOtherEnvironments:false,allowOtherProjects:false}};
      const first=await f.management.listThreads(f.scope,undefined,{pageSize:1},authority);
      expect(first.items.map(item=>item.id)).toEqual([f.tiedFirst.id]);
      const second=await f.management.listThreads(f.scope,undefined,{pageSize:1,cursor:first.nextCursor},authority);
      expect(second.items.map(item=>item.id)).toEqual([f.tiedSecond.id]);
      await expect(f.management.listThreads(f.scope,undefined,{pageSize:1,cursor:first.nextCursor},{...authority,resourceScope:{allowOtherEnvironments:false,allowOtherProjects:true}})).rejects.toMatchObject({code:"cursor_invalid"});
      expect((await f.management.listThreads(f.scope,undefined,{scope:{kind:"workspace",workspaceId:f.workspaceB.id},pageSize:10},authority)).items).toEqual([]);
    } finally {f.database.close();}
  });

  it("filters Group membership before pagination and binds the chosen filter to the cursor", async () => {
    const current = discoveryFixture();
    try {
      const groups = new ThreadGroupRepository(current.database);
      const { groupId } = groups.createAndAssign(current.scope, current.older.id, {
        name: "Planning",
        members: [current.older, current.tiedFirst, current.newer].map(({ id }) => ({
          threadId: id, expectedRevision: 0,
        })),
        mutationId: randomUUID(),
        now: 6_000,
      });
      const automations = new AutomationRepository(current.database);
      for (const name of ["Morning", "Evening"]) {
        automations.createDefinition(current.scope, {
          anchorThreadId: current.tiedFirst.id, name, prompt: "Run", runMode: "same_thread",
          enabled: true, precheck: null, schedule: { kind: "date_time", runAt: 9_000 },
          misfirePolicy: null, nextRunAt: 9_000, now: 6_000,
        });
      }
      const authority = {
        ...current.environmentAuthority,
        resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false },
      };
      const list = (filter: { groupId?: string | null; cursor?: string; hasAutomation?: boolean }, pageSize = 10) =>
        current.management.listThreads(current.scope, undefined, { ...filter, pageSize }, authority);

      const expectedGroup = { id: groupId, name: "Planning" };
      expect((await list({})).items.map(({ id, group }) => [id, group])).toEqual([
        [current.tiedFirst.id, expectedGroup], [current.tiedSecond.id, null],
        [current.older.id, expectedGroup],
      ]);
      expect((await list({ groupId: null })).items.map(({ id }) => id)).toEqual([current.tiedSecond.id]);
      expect((await list({ groupId, hasAutomation: true })).items.map(({ id }) => id)).toEqual([current.tiedFirst.id]);
      expect((await list({ groupId, hasAutomation: false })).items.map(({ id }) => id)).toEqual([current.older.id]);
      const first = await list({ groupId }, 1);
      expect(first.items.map(({ id }) => id)).toEqual([current.tiedFirst.id]);
      expect(first.nextCursor).toEqual(expect.any(String));
      await expect(list({ groupId, cursor: first.nextCursor }, 1)).resolves.toEqual({
        items: [expect.objectContaining({ id: current.older.id, group: expectedGroup })],
      });
      await expect(list({ cursor: first.nextCursor }, 1)).rejects.toMatchObject({ code: "cursor_invalid" });
      const all = await list({}, 1);
      await expect(list({ groupId: null, cursor: all.nextCursor }, 1)).rejects.toMatchObject({ code: "cursor_invalid" });
      await expect(list({ groupId: randomUUID() })).resolves.toEqual({ items: [] });
    } finally {
      current.database.close();
    }
  });

  it("reads the current Group name on status and clears membership after deletion", async () => {
    const current = discoveryFixture();
    try {
      const groups = new ThreadGroupRepository(current.database);
      const threadId = current.older.id;
      const sources = new DatabaseAgentToolSourceAuthority(current.database, new Uint8Array(32));
      const reader = new DatabaseAgentToolApplicationReader(current.database,
        { resolve: async () => current.scope },
        { snapshot: vi.fn().mockResolvedValue({ thread: { runState: "idle" } }) },
        sources,
      );
      const authority = {
        ...current.environmentAuthority,
        resolvedResourceRefs: [{ kind: "thread" as const, id: threadId,
          environmentId: current.environment.id, projectId: current.workspaceA.projectId,
          workspaceId: current.workspaceA.id }],
      };
      const status = () => reader.readThreadStatus(current.scope, threadId, authority, new AbortController().signal);
      const { groupId } = groups.createAndAssign(current.scope, threadId, {
        name: "Ideas", members: [{ threadId, expectedRevision: 0 }], mutationId: randomUUID(), now: 6_000,
      });
      expect((await status())?.group).toEqual({ id: groupId, name: "Ideas" });
      groups.rename(current.scope, groupId!, { name: "Notes", expectedRevision: 0, mutationId: randomUUID(), now: 7_000 });
      expect((await status())?.group).toEqual({ id: groupId, name: "Notes" });
      groups.delete(current.scope, groupId!, { expectedRevision: 1, expectedMemberCount: 1, mutationId: randomUUID(), now: 8_000 });
      expect((await status())?.group).toBeNull();
      await expect(current.management.listThreads(current.scope, undefined,
        { groupId, pageSize: 10 }, current.environmentAuthority)).resolves.toEqual({ items: [] });
    } finally {
      current.database.close();
    }
  });

  it("includes bounded automation counts when listing threads", async () => {
    const current = discoveryFixture();
    try {
      const summary = { totalCount: 3, enabledCount: 1, pausedCount: 1,
        exhaustedCount: 1, inFlightCount: 0, attentionCount: 1, revision: 7,
        nextRunAt: new Date(9_000).toISOString() };
      current.automations.set(current.older.id, summary);
      const page = await current.management.listThreads(
        current.scope, undefined, { pageSize: 10 }, current.environmentAuthority,
      );
      expect(page.items.find(({ id }) => id === current.older.id)?.automations).toEqual(summary);
    } finally {
      current.database.close();
    }
  });

  it("lists workspaces with recency and bounded environment identity", () => {
    const current = discoveryFixture();
    try {
      expect(
        current.database
          .prepare(
            `SELECT name FROM pragma_index_list('workspaces')
             WHERE name = 'workspaces_principal_last_opened'`,
          )
          .get(),
      ).toEqual({ name: "workspaces_principal_last_opened" });
      expect(
        current.management.listWorkspaces(
          current.scope,
          {
            scope: { kind: "default_environment" },
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).toEqual({
        items: [
          {
            id: current.workspaceB.id,
            label: "Other project",
            availability: "available",
            lastOpenedAt: new Date(2_000).toISOString(),
            environment: current.environment,
            project: { id: current.workspaceB.projectId, name: "Other project" },
          },
          {
            id: current.workspaceA.id,
            label: "Same project",
            availability: "available",
            lastOpenedAt: new Date(1_000).toISOString(),
            environment: current.environment,
            project: { id: current.workspaceA.projectId, name: "Same project" },
          },
        ],
      });
      const firstPage = current.management.listWorkspaces(
        current.scope,
        {
          scope: { kind: "default_environment" },
          pageSize: 1,
        },
        current.environmentAuthority,
      );
      expect(firstPage).toEqual({
        items: [expect.objectContaining({ id: current.workspaceB.id })],
        nextCursor: expect.any(String),
      });
      expect(
        current.management.listWorkspaces(
          current.scope,
          {
            scope: { kind: "default_environment" },
            pageSize: 1,
            cursor: firstPage.nextCursor,
          },
          {
            ...current.environmentAuthority,
            id: "workspace-continuation-grant",
            canonicalInputDigest: "workspace-cursor-input-digest",
            authorityDigest: "workspace-cursor-authority-digest",
          },
        ),
      ).toEqual({
        items: [expect.objectContaining({ id: current.workspaceA.id })],
      });
      expect(() =>
        current.management.listWorkspaces(
          current.scope,
          {
            scope: { kind: "default_environment" },
            pageSize: 2,
            cursor: firstPage.nextCursor,
          },
          current.environmentAuthority,
        ),
      ).toThrow("The management-list cursor is invalid.");
      expect(() =>
        current.management.listWorkspaces(
          {
            tenantId: current.scope.tenantId,
            principalId: "foreign-principal",
          },
          {
            scope: { kind: "default_environment" },
            pageSize: 1,
            cursor: firstPage.nextCursor,
          },
          current.environmentAuthority,
        ),
      ).toThrow("The management-list cursor is invalid.");
      expect(current.management.listWorkspaces(current.scope, {
        scope:{kind:"environment",environmentId:current.remoteEnvironmentId},pageSize:10,
      },current.environmentAuthority).items).toEqual([]);
      const allEnvironmentAuthority = {
        ...current.environmentAuthority,
        admittedEnvironmentIds: [
          current.environment.id,
          current.remoteEnvironmentId,
        ].sort(),
        targetEnvironmentIds: [
          current.environment.id,
          current.remoteEnvironmentId,
        ].sort(),
        authorityDigest: "all-environments-digest",
      };
      expect(
        current.management
          .listWorkspaces(
            current.scope,
            { scope: { kind: "all_allowed_environments" }, pageSize: 10 },
            allEnvironmentAuthority,
          )
          .items.map(({ id, project }) => [id, project]),
      ).toEqual([
        [current.remoteWorkspace.id, { id: current.workspaceA.projectId, name: "Same project" }],
        [current.workspaceB.id, { id: current.workspaceB.projectId, name: "Other project" }],
        [current.workspaceA.id, { id: current.workspaceA.projectId, name: "Same project" }],
      ]);
      expect(() =>
        current.management.listWorkspaces(
          current.scope,
          {
            scope: { kind: "default_environment" },
            pageSize: 1,
            cursor: firstPage.nextCursor,
          },
          {
            ...current.environmentAuthority,
            policyIdentity: {
              ...current.environmentAuthority.policyIdentity,
              revision: 2,
            },
          },
        ),
      ).toThrow("The management-list cursor is invalid.");
    } finally {
      current.database.close();
    }
  });

  it("searches all principal workspaces by default in fixed activity order", async () => {
    const current = discoveryFixture();
    try {
      current.database.prepare("UPDATE thread_principal_state SET pinned = 1 WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?")
        .run(current.scope.tenantId, current.scope.principalId, current.newer.id);
      expect(
        current.database
          .prepare(
            `SELECT name FROM pragma_index_list('application_threads')
             WHERE name = 'application_threads_principal_activity'`,
          )
          .get(),
      ).toEqual({ name: "application_threads_principal_activity" });
      await expect(
        current.management.listThreads(
          current.scope,
          undefined,
          { query: "user docs", pageSize: 10 },
          current.environmentAuthority,
        ),
      ).resolves.toEqual({
        items: [
          expect.objectContaining({
            id: current.newer.id,
            pinned: true,
            lastActivityAt: new Date(4_000).toISOString(),
            workspace: { id: current.workspaceB.id, label: "Other project" },
            environment: current.environment,
          }),
          expect.objectContaining({
            id: current.older.id,
            pinned: false,
            lastActivityAt: new Date(3_000).toISOString(),
            workspace: { id: current.workspaceA.id, label: "Same project" },
            environment: current.environment,
          }),
        ],
      });
      const firstPage = await current.management.listThreads(
        current.scope,
        undefined,
        { query: "user docs", pageSize: 1 },
        current.environmentAuthority,
      );
      expect(firstPage).toEqual({
        items: [expect.objectContaining({ id: current.newer.id })],
        nextCursor: expect.any(String),
      });
      await expect(
        current.management.listThreads(
          current.scope,
          undefined,
          {
            query: "user docs",
            pageSize: 1,
            cursor: firstPage.nextCursor,
          },
          {
            ...current.environmentAuthority,
            id: "thread-continuation-grant",
            canonicalInputDigest: "thread-cursor-input-digest",
            authorityDigest: "thread-cursor-authority-digest",
          },
        ),
      ).resolves.toEqual({
        items: [expect.objectContaining({ id: current.older.id })],
      });
      await expect(
        current.management.listThreads(
          current.scope,
          undefined,
          {
            query: "different query",
            pageSize: 1,
            cursor: firstPage.nextCursor,
          },
          current.environmentAuthority,
        ),
      ).rejects.toMatchObject({ code: "cursor_invalid" });
    } finally {
      current.database.close();
    }
  });

  it("honors source-workspace and last-activity filters", async () => {
    const current = discoveryFixture();
    try {
      await expect(
        current.management.listThreads(
          current.scope,
          current.workspaceA.id,
          {
            scope: { kind: "default_workspace" },
            query: "USER DOCS",
            lastActivityAfter: new Date(2_500).toISOString(),
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).resolves.toEqual({
        items: [expect.objectContaining({ id: current.older.id })],
      });
      await expect(
        current.management.listThreads(
          current.scope,
          undefined,
          {
            scope: { kind: "default_workspace" },
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).rejects.toThrow("agent_source_workspace_unavailable");
      await expect(
        current.management.listThreads(
          current.scope,
          current.workspaceA.id,
          {
            scope: { kind: "workspace", workspaceId: "missing-workspace" },
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).rejects.toMatchObject({ code: "not_found" });
    } finally {
      current.database.close();
    }
  });

  it("uses scalar scope identity and stable id ties across thread pages", async () => {
    const current = discoveryFixture();
    try {
      const firstPage = await current.management.listThreads(
        current.scope,
        undefined,
        {
          scope: { kind: "workspace", workspaceId: current.workspaceA.id },
          query: "tie",
          pageSize: 1,
        },
        current.environmentAuthority,
      );
      expect(firstPage).toEqual({
        items: [expect.objectContaining({ id: current.tiedFirst.id })],
        nextCursor: expect.any(String),
      });
      const reorderedScope = {
        workspaceId: current.workspaceA.id,
        kind: "workspace" as const,
      };
      await expect(
        current.management.listThreads(
          current.scope,
          undefined,
          {
            scope: reorderedScope,
            query: "tie",
            pageSize: 1,
            cursor: firstPage.nextCursor,
          },
          current.environmentAuthority,
        ),
      ).resolves.toEqual({
        items: [expect.objectContaining({ id: current.tiedSecond.id })],
      });
    } finally {
      current.database.close();
    }
  });

  it("filters lifecycle and treats lastActivityAfter as a strict boundary", async () => {
    const current = discoveryFixture();
    try {
      current.database
        .prepare(
          `UPDATE thread_principal_state
           SET inventory_state = 'parked'
           WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`,
        )
        .run(
          current.scope.tenantId,
          current.scope.principalId,
          current.older.id,
        );
      await expect(
        current.management.listThreads(
          current.scope,
          undefined,
          {
            lifecycle: "parked",
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).resolves.toEqual({
        items: [
          expect.objectContaining({
            id: current.older.id,
            lifecycle: "parked",
          }),
        ],
      });
      await expect(
        current.management.listThreads(
          current.scope,
          undefined,
          {
            query: "User docs follow-up",
            lastActivityAfter: new Date(4_000).toISOString(),
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).resolves.toEqual({ items: [] });
    } finally {
      current.database.close();
    }
  });

  it("projects snooze details only for snoozed threads", async () => {
    const current = discoveryFixture();
    try {
      const snoozedUntil = 15_000;
      const snooze = current.database.prepare(
        `UPDATE thread_principal_state
         SET inventory_state = 'snoozed', snoozed_at = 6_000,
           snoozed_until = ?, wake_reminder_text = ?
         WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`,
      );
      for (const [id, reminder] of [
        [current.tiedFirst.id, "Review tomorrow"],
        [current.older.id, null],
      ] as const) {
        snooze.run(
          snoozedUntil,
          reminder,
          current.scope.tenantId,
          current.scope.principalId,
          id,
        );
      }
      current.database
        .prepare(
          `UPDATE thread_principal_state SET wake_reminder_text = 'Earlier reminder'
           WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`,
        )
        .run(current.scope.tenantId, current.scope.principalId, current.tiedSecond.id);

      const { items } = await current.management.listThreads(
        current.scope,
        undefined,
        { pageSize: 10 },
        current.environmentAuthority,
      );
      expect(items.find(({ id }) => id === current.tiedFirst.id)).toMatchObject({
        lifecycle: "snoozed",
        snoozedUntil: new Date(snoozedUntil).toISOString(),
        wakeReminder: "Review tomorrow",
      });
      expect(items.find(({ id }) => id === current.older.id)).toMatchObject({
        lifecycle: "snoozed",
        snoozedUntil: new Date(snoozedUntil).toISOString(),
        wakeReminder: null,
      });
      const active = items.find(({ id }) => id === current.tiedSecond.id);
      expect(active).toMatchObject({ lifecycle: "active" });
      expect(active).not.toHaveProperty("snoozedUntil");
      expect(active).not.toHaveProperty("wakeReminder");
    } finally {
      current.database.close();
    }
  });

  it("paginates admitted threads with unseen completions or wakes", async () => {
    const f = discoveryFixture();
    try {
      const completions = new SubmissionCompletionRepository(f.database);
      const archivedOperation = recordUnseenCompletion(completions, f.scope, f.tiedFirst.id);
      for (const thread of [f.tiedSecond, f.newer]) {
        recordUnseenCompletion(completions, f.scope, thread.id);
      }
      f.inventory.transitionInventory(f.scope, f.tiedFirst.id, {
        expectedRevision: 0, mutationId: randomUUID(), now: 6_000,
        change: { action: "archive" },
      });
      f.inventory.transitionInventory(f.scope, f.tiedSecond.id, {
        expectedRevision: 0, mutationId: randomUUID(), now: 6_000,
        change: { action: "snooze", snoozedUntil: 12_000, wakeReminderText: "Review later" },
      });
      f.inventory.transitionInventory(f.scope, f.older.id, {
        expectedRevision: 0, mutationId: randomUUID(), now: 6_000,
        change: { action: "snooze", snoozedUntil: 9_000, wakeReminderText: "Check the backups" },
      });
      f.inventory.wakeDueSnoozes(9_000);

      const authority = {
        ...f.environmentAuthority,
        resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false },
      };
      const list = (hasUnseenUpdate?: boolean, cursor?: string) => f.management.listThreads(
        f.scope, undefined, { hasUnseenUpdate, cursor, pageSize: 1 }, authority,
      );
      const first = await list(true);
      expect(first).toEqual({
        items: [expect.objectContaining({
          id: f.tiedSecond.id, lifecycle: "snoozed", unseenCompletion: true,
          snoozedUntil: new Date(12_000).toISOString(), wakeReminder: "Review later",
        })],
        nextCursor: expect.any(String),
      });
      expect(first.items[0]).not.toHaveProperty("wake");
      const second = await list(true, first.nextCursor);
      expect(second).toEqual({
        items: [expect.objectContaining({
          id: f.older.id,
          wake: { wokeAt: new Date(9_000).toISOString(), reason: "deadline", reminderText: "Check the backups" },
        })],
      });
      expect(second.items[0]).not.toHaveProperty("unseenCompletion");
      expect(second.items[0]).not.toHaveProperty("wakeReminder");
      await expect(list(false, first.nextCursor)).rejects.toMatchObject({ code: "cursor_invalid" });
      await expect(list(undefined, first.nextCursor)).rejects.toMatchObject({ code: "cursor_invalid" });

      const withoutUpdates = await list(false);
      expect(withoutUpdates).toEqual({ items: [expect.objectContaining({ id: f.tiedFirst.id, lifecycle: "archived" })] });
      expect(withoutUpdates.items[0]).not.toHaveProperty("unseenCompletion");
      expect(completions.get(f.scope, f.tiedFirst.id, archivedOperation).acknowledgedAt).toBeNull();
    } finally {
      f.database.close();
    }
  });

  it("reads pending attention without acknowledging it and reflects dismissals in both tools", async () => {
    const f = discoveryFixture();
    try {
      const threadId = f.older.id;
      const completions = new SubmissionCompletionRepository(f.database);
      const operationId = recordUnseenCompletion(completions, f.scope, threadId);
      f.inventory.transitionInventory(f.scope, threadId, {
        expectedRevision: 0, mutationId: randomUUID(), now: 6_000,
        change: { action: "snooze", snoozedUntil: 12_000 },
      });
      const wokeAt = 7_000;
      f.inventory.wakeForUserRequest(f.scope, threadId, wokeAt);

      const wake = { wokeAt: new Date(wokeAt).toISOString(), reason: "needs-input" };
      const snapshot = vi.fn().mockResolvedValue({
        thread: { runState: "idle" }, attention: { wake: { wokeAt: wake.wokeAt } },
      });
      const reader = new DatabaseAgentToolApplicationReader(f.database,
        { resolve: async () => f.scope }, { snapshot },
        new DatabaseAgentToolSourceAuthority(f.database, new Uint8Array(32)),
      );
      const authority = {
        ...f.environmentAuthority,
        resolvedResourceRefs: [{ kind: "thread" as const, id: threadId,
          environmentId: f.environment.id, projectId: f.workspaceA.projectId,
          workspaceId: f.workspaceA.id }],
      };
      const status = () => reader.readThreadStatus(f.scope, threadId, authority, new AbortController().signal);
      const list = (hasUnseenUpdate?: boolean) => f.management.listThreads(
        f.scope, undefined, { hasUnseenUpdate, pageSize: 10 }, f.environmentAuthority,
      );
      const writeCount = f.database.prepare("SELECT total_changes()").pluck();
      const before = writeCount.get();
      const pendingStatus = await status();
      expect(pendingStatus).toMatchObject({ unseenCompletion: true });
      expect(pendingStatus?.wake).toEqual(wake);
      const pending = (await list(true)).items[0];
      expect(pending).toMatchObject({ id: threadId, unseenCompletion: true });
      expect(pending?.wake).toEqual(wake);
      expect(writeCount.get()).toBe(before);

      f.inventory.acknowledgeWake(f.scope, threadId, wokeAt, 8_000);
      const afterWake = await status();
      expect(afterWake).toMatchObject({ unseenCompletion: true });
      expect(afterWake).not.toHaveProperty("wake");
      expect((await list(true)).items[0]).not.toHaveProperty("wake");

      completions.acknowledgeThrough(f.scope, threadId, operationId, 8_100);
      await expect(list(true)).resolves.toEqual({ items: [] });
      const afterCompletion = await status();
      expect(afterCompletion).toMatchObject({ threadId });
      expect(afterCompletion).not.toHaveProperty("unseenCompletion");
      const listed = (await list()).items.find(({ id }) => id === threadId);
      expect(listed).toMatchObject({ id: threadId });
      expect(listed).not.toHaveProperty("unseenCompletion");
    } finally {
      f.database.close();
    }
  });

  it("keeps principal and tenant scope non-enumerating", async () => {
    const current = discoveryFixture();
    try {
      const foreignPrincipal = {
        tenantId: current.scope.tenantId,
        principalId: "foreign-principal",
      };
      const foreignTenant = {
        tenantId: "foreign-tenant",
        principalId: current.scope.principalId,
      };
      await expect(
        current.management.listThreads(
          foreignPrincipal,
          undefined,
          {
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).resolves.toEqual({ items: [] });
      await expect(
        current.management.listThreads(
          foreignTenant,
          undefined,
          {
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).resolves.toEqual({ items: [] });
      await expect(
        current.management.listThreads(
          foreignPrincipal,
          undefined,
          {
            scope: { kind: "workspace", workspaceId: current.workspaceA.id },
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(
        current.management.listWorkspaces(
          foreignPrincipal,
          {
            scope: { kind: "default_environment" },
            pageSize: 10,
          },
          current.environmentAuthority,
        ),
      ).toEqual({ items: [] });
    } finally {
      current.database.close();
    }
  });
});

describe("AgentManagementService task authority", () => {
  function taskFixture() {
    const current = discoveryFixture();
    const reader = new DatabaseAgentToolSourceAuthority(
      current.database,
      new Uint8Array(32).fill(9),
    );
    const taskRepository = new TaskRepository(current.database);
    const management = new AgentManagementService({
      database: current.database,
      inventory: new InventoryRepository(current.database),
      threadSummaries: {} as never,
      runtimes: {} as never,
      workspaces: {} as never,
      taskRepository,
      tasks: new TaskService(taskRepository, {
        publishTaskChange: async () => undefined,
      }),
      authorityReader: reader,
    });
    const defaults = {
      kind: "thread_agent" as const,
      environmentId: current.environment.id,
      workspaceId: current.workspaceA.id,
      projectId: current.workspaceA.projectId,
      threadId: current.older.id,
    };
    /** Resolves like admission and assumes any needed approval was granted. */
    const admit = (toolId: string, input: unknown, resourceScope = {allowOtherEnvironments:true,allowOtherProjects:true}) => {
      const tool = CANONICAL_AGENT_TOOL_MANIFEST_ENTRIES.find(
        (entry) => entry.id === toolId,
      )!;
      const resolved = new AgentToolEnvironmentAuthorityResolver(
        reader,
      ).resolve({ tool, input, scope: current.scope, defaults, resourceScope });
      return createTrustedEnvironmentAuthorityGrant({
        ...resolved,
        tool,
        resourceScope,
        callerKind: "thread_agent",
        defaults,
        policyIdentity: {
          ownerKind: "thread",
          ownerId: current.older.id,
          revision: 1,
        },
        admittedEnvironmentIds: resourceScope.allowOtherEnvironments ? [current.environment.id,current.remoteEnvironmentId] : [current.environment.id],
      });
    };
    let clock = 6_000;
    const create = (title: string, taskScope: TaskScope) =>
      taskRepository.create(current.scope, {
        title,
        scope: taskScope,
        mutationId: randomUUID(),
        now: (clock += 10),
      });
    const list = (
      grant: ReturnType<typeof admit>,
      taskScope: TaskScope,
      scopeMode: "exact" | "subtree",
      cursor?: string,
      pageSize = 50,
    ) =>
      management.listTasks(current.scope, taskScope, grant, {
        scopeMode,
        projection: "summary",
        pageSize,
        ...(cursor ? { cursor } : {}),
      });
    return { ...current, reader, taskRepository, management, admit, create, list };
  }


  it("filters task subtree rows by project and environment before pagination, while keeping shared records",()=>{
    const f=taskFixture();try {
      const profile=f.database.prepare("SELECT * FROM agent_connection_profiles LIMIT 1").get() as Record<string,unknown>;
      const columns=Object.keys(profile);const remoteProfile: Record<string,unknown>={...profile,id:randomUUID(),template_id:randomUUID(),execution_environment_id:f.remoteEnvironmentId};
      f.database.prepare(`INSERT INTO agent_connection_profiles (${columns.join(",")}) VALUES (${columns.map(()=>"?").join(",")})`).run(...columns.map(column=>remoteProfile[column]));
      const remote=new ConversationBindingRepository(f.database).createUnboundThread(f.scope,{workspaceId:f.remoteWorkspace.id,connectionProfileId:remoteProfile.id as string,title:"Remote",now:6000});
      const global=f.create("Shared account",{kind:"global"});
      const project=f.create("Shared project",{kind:"project",projectId:f.workspaceA.projectId});
      const local=f.create("Local thread",{kind:"thread",threadId:f.older.id});
      const outside=f.create("Other project",{kind:"thread",threadId:f.newer.id});
      const remoteTask=f.create("Remote thread",{kind:"thread",threadId:remote.id});
      for(const [allowOtherEnvironments,allowOtherProjects] of [[false,false],[true,false],[false,true],[true,true]] as const) {
        const input={scope:{kind:"global" as const},scopeMode:"subtree" as const};
        const grant=f.admit("task.list",input,{allowOtherEnvironments,allowOtherProjects});
        const expected=[global.id,project.id,local.id,...(allowOtherProjects?[outside.id]:[]),...(allowOtherEnvironments?[remoteTask.id]:[])];
        const found:string[]=[];let cursor:string|undefined;
        do {const page=f.list(grant,input.scope,input.scopeMode,cursor,1);found.push(...page.items.map(item=>item.id));cursor=page.nextCursor;}while(cursor);
        expect(found).toEqual(expected);
      }
    } finally {f.database.close();}
  });
  it("limits Off/On project records to active locations on the source environment", () => {
    const f=taskFixture();
    try {
      const inventory=new InventoryRepository(f.database);
      const location=(environmentId:string,path:string)=>inventory.upsertWorkspace(f.scope,{environmentId,canonicalPath:path,displayName:path,project:{kind:"new",name:path},available:true,trustState:"trusted",environmentConfigurationRevision:0,now:6000});
      const remote=location(f.remoteEnvironmentId,"/remote-only");
      const empty=location(f.environment.id,"/no-active-location");
      inventory.removeWorkspace(f.scope,empty.id,{expectedRevision:empty.revision,expectedThreadIds:[],now:6100});
      const remoteTask=f.create("Remote project",{kind:"project",projectId:remote.projectId});
      const emptyTask=f.create("Unlocated project",{kind:"project",projectId:empty.projectId});
      const shared=f.create("Shared local and remote project",{kind:"project",projectId:f.workspaceA.projectId});
      const local=f.create("Other local project",{kind:"project",projectId:f.workspaceB.projectId});
      const offOn={allowOtherEnvironments:false,allowOtherProjects:true};
      for(const task of [remoteTask,emptyTask]) {
        expect(()=>f.admit("task.get",{taskId:task.id},offOn)).toThrow(expect.objectContaining({code:"permission_denied"}));
        expect(()=>f.admit("task.update",{taskId:task.id,expectedRevision:0,title:"Changed"},offOn)).toThrow(expect.objectContaining({code:"permission_denied"}));
        const target={kind:"project" as const,projectId:task.projectId!};
        expect(()=>f.admit("task.create",{title:"Denied",scope:target},offOn)).toThrow(expect.objectContaining({code:"permission_denied"}));
        const grant=f.admit("task.list",{scope:target,scopeMode:"exact"},offOn);
        expect(f.list(grant,target,"exact").items).toEqual([]);
      }
      const query={scope:{kind:"global" as const},scopeMode:"subtree" as const};
      const grant=f.admit("task.list",query,offOn);
      const page=f.list(grant,query.scope,"subtree",undefined,1);
      expect(page.items.map(task=>task.id)).toEqual([shared.id]);
      expect(f.list(grant,query.scope,"subtree",page.nextCursor,1).items.map(task=>task.id)).toEqual([local.id]);
      const unrestricted=f.admit("task.list",query,{allowOtherEnvironments:true,allowOtherProjects:true});
      // Global Task discovery keeps its existing active-location filter;
      // an explicit all-environment project read can still reach an empty project.
      expect(f.list(unrestricted,query.scope,"subtree").items.map(task=>task.id)).toEqual([remoteTask.id,shared.id,local.id]);
      expect(f.management.getTask(f.scope,emptyTask.id,f.admit("task.get",{taskId:emptyTask.id})).id).toBe(emptyTask.id);
    } finally {f.database.close();}
  });

  it("deletes only completed tasks at the admitted revision", async () => {
    const f = taskFixture();
    try {
      const task = f.create("Disposable", { kind: "thread", threadId: f.older.id });
      await expect(f.management.deleteTask(f.scope, task.id, f.admit("task.delete", {
        taskId: task.id, expectedRevision: 0,
      }), 0)).rejects.toMatchObject({ code: "bad_request" });
      const completed = f.taskRepository.update(f.scope, task.id, {
        expectedRevision: 0, completed: true, mutationId: randomUUID(), now: 7_000,
      });
      const grant = f.admit("task.delete", { taskId: task.id, expectedRevision: completed.revision });
      await expect(f.management.deleteTask(f.scope, task.id, grant, 0)).rejects.toMatchObject({ code: "task_revision_conflict" });
      expect(f.taskRepository.get(f.scope, task.id).completedAt).not.toBeNull();
      await expect(f.management.deleteTask(f.scope, task.id, grant, completed.revision)).resolves.toEqual({
        taskId: task.id, deleted: true,
      });
      expect(f.taskRepository.find(f.scope, task.id)).toBeUndefined();
      await expect(f.management.deleteTask(f.scope, task.id, grant, completed.revision)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      f.database.close();
    }
  });

  it("rechecks task deletion ownership, resource, revision, and project membership", async () => {
    const f = taskFixture();
    try {
      const complete = (title: string) => {
        const task = f.create(title, { kind: "project", projectId: f.workspaceA.projectId });
        return f.taskRepository.update(f.scope, task.id, {
          expectedRevision: 0, completed: true, mutationId: randomUUID(), now: 7_000,
        });
      };
      const task = complete("Completed");
      const other = complete("Other completed");
      const grant = f.admit("task.delete", { taskId: task.id, expectedRevision: task.revision });
      for (const foreign of [
        { ...f.scope, principalId: "other-principal" },
        { ...f.scope, tenantId: "other-tenant" },
      ]) await expect(f.management.deleteTask(foreign, task.id, grant, task.revision)).rejects.toMatchObject({ code: "not_found" });
      await expect(f.management.deleteTask(f.scope, other.id, grant, other.revision)).rejects.toThrow(/unavailable/);
      f.taskRepository.update(f.scope, task.id, {
        expectedRevision: task.revision, completed: false, mutationId: randomUUID(), now: 8_000,
      });
      await expect(f.management.deleteTask(f.scope, task.id, grant, task.revision)).rejects.toThrow(/unavailable/);
      const otherGrant = f.admit("task.delete", { taskId: other.id, expectedRevision: other.revision });
      new InventoryRepository(f.database).upsertWorkspace(f.scope, {
        environmentId: f.environment.id,
        canonicalPath: "/tmp/deletion-project-member",
        displayName: "New location",
        project: { kind: "existing", projectId: f.workspaceA.projectId },
        available: true,
        trustState: "trusted",
        environmentConfigurationRevision: 0,
        now: 9_000,
      });
      await expect(f.management.deleteTask(f.scope, other.id, otherGrant, other.revision)).rejects.toThrow(/unavailable/);
      expect(f.taskRepository.get(f.scope, task.id).completedAt).toBeNull();
      expect(f.taskRepository.get(f.scope, other.id).completedAt).not.toBeNull();
    } finally {
      f.database.close();
    }
  });

  it("lists a project across its locations only with exactly the admitted environments", () => {
    const f = taskFixture();
    try {
      const project = { kind: "project" as const, projectId: f.workspaceA.projectId };
      const shared = f.create("Shared", project);
      const threadTask = f.create("On a thread", { kind: "thread", threadId: f.older.id });
      f.create("Elsewhere", { kind: "project", projectId: f.workspaceB.projectId });
      const exact = f.admit("task.list", { scope: { kind: "project" }, scopeMode: "exact" });
      // The caller's environment is a member, so it is inside the project.
      expect(exact.targetEnvironmentIds).toEqual([]);
      expect(f.list(exact, project, "exact").items.map(({ id }) => id)).toEqual([shared.id]);
      expect(f.list(exact, project, "exact").items[0]).toMatchObject({
        scope: project,
        associatedProjectId: f.workspaceA.projectId,
      });
      // A subtree spans every member environment, so an exact grant cannot serve it.
      expect(() => f.list(exact, project, "subtree")).toThrow(
        expect.objectContaining({ code: "permission_denied" }),
      );
      const subtree = f.admit("task.list", { scope: { kind: "project" }, scopeMode: "subtree" });
      expect(subtree.targetEnvironmentIds).toEqual([]);
      expect(
        f.list(subtree, project, "subtree").items.map(({ id }) => id).sort(),
      ).toEqual([shared.id, threadTask.id].sort());
      expect(() =>
        f.list(exact, { kind: "project", projectId: f.workspaceB.projectId }, "exact"),
      ).toThrow(/unavailable/);
    } finally {
      f.database.close();
    }
  });

  it("rechecks a project task against its project's current membership", () => {
    const f = taskFixture();
    try {
      const task = f.create("Shared", { kind: "project", projectId: f.workspaceA.projectId });
      const grant = f.admit("task.get", { taskId: task.id });
      expect(f.management.getTask(f.scope, task.id, grant)).toMatchObject({
        id: task.id,
        scope: { kind: "project", projectId: f.workspaceA.projectId },
      });
      const inventory = new InventoryRepository(f.database);
      inventory.upsertWorkspace(f.scope, {
        environmentId: f.environment.id,
        canonicalPath: "/tmp/discovery-a-copy",
        displayName: "Same project copy",
        project: { kind: "existing", projectId: f.workspaceA.projectId },
        available: true,
        trustState: "trusted",
        environmentConfigurationRevision: 0,
        now: 7_000,
      });
      expect(() => f.management.getTask(f.scope, task.id, grant)).toThrow(/unavailable/);
      expect(f.management.getTask(f.scope, task.id, f.admit("task.get", { taskId: task.id })).id).toBe(task.id);
    } finally {
      f.database.close();
    }
  });

  it("authorizes project destinations for creation and moves", async () => {
    const f = taskFixture();
    try {
      const inventory = new InventoryRepository(f.database);
      const remoteOnly = inventory.upsertWorkspace(f.scope, {
        environmentId: f.remoteEnvironmentId,
        canonicalPath: "/tmp/remote-only",
        displayName: "Remote only",
        project: { kind: "new", name: "Remote only" },
        available: true,
        trustState: "trusted",
        environmentConfigurationRevision: 0,
        now: 7_000,
      });
      const destination = { kind: "project" as const, projectId: remoteOnly.projectId };
      const local = f.admit("task.create", { title: "Local", scope: { kind: "project" } });
      // A destination the grant did not resolve is denied, even without environments of its own.
      expect(() =>
        f.management.createTask(f.scope, randomUUID(), local, {
          title: "Smuggled",
          taskScope: destination,
        }),
      ).toThrow(/unavailable/);
      const remote = f.admit("task.create", { title: "Remote", scope: destination });
      expect(remote.targetEnvironmentIds).toEqual([]);
      const created = await f.management.createTask(f.scope, randomUUID(), remote, {
        title: "Remote",
        taskScope: destination,
      });
      expect(created.scope).toEqual(destination);

      const movable = f.create("Movable", { kind: "global" });
      const update = f.admit("task.update", {
        taskId: movable.id,
        expectedRevision: 0,
        scope: { kind: "project" },
      });
      await expect(
        Promise.resolve().then(() =>
          f.management.updateTask(f.scope, randomUUID(), movable.id, update, {
            expectedRevision: 0,
            scope: destination,
          }),
        ),
      ).rejects.toThrow(/unavailable/);
      const moved = await f.management.updateTask(f.scope, randomUUID(), movable.id, update, {
        expectedRevision: 0,
        scope: { kind: "project", projectId: f.workspaceA.projectId },
      });
      expect(moved).toMatchObject({ scope: { kind: "project", projectId: f.workspaceA.projectId }, revision: 1 });
      // The admitted revision is stale now.
      expect(() =>
        f.management.updateTask(f.scope, randomUUID(), movable.id, update, {
          expectedRevision: 1,
          title: "Raced",
        }),
      ).toThrow(/unavailable/);
    } finally {
      f.database.close();
    }
  });

  it("uses stable continuation authority across separately admitted task pages", () => {
    const f = taskFixture();
    try {
      const first = f.create("First", { kind: "global" });
      const second = f.create("Second", { kind: "global" });
      const global = { kind: "global" as const };
      const page = f.list(
        f.admit("task.list", { scope: global, scopeMode: "exact", pageSize: 1 }),
        global,
        "exact",
        undefined,
        1,
      );
      expect(page.items.map(({ id }) => id)).toEqual([first.id]);
      const next = f.list(
        f.admit("task.list", {
          scope: global,
          scopeMode: "exact",
          pageSize: 1,
          cursor: page.nextCursor,
        }),
        global,
        "exact",
        page.nextCursor,
        1,
      );
      expect(next.items.map(({ id }) => id)).toEqual([second.id]);
      expect(() =>
        f.list(
          f.admit("task.list", { scope: { kind: "project" }, scopeMode: "exact" }),
          global,
          "exact",
        ),
      ).toThrow(expect.objectContaining({code:"permission_denied"}));
    } finally {
      f.database.close();
    }
  });
});
