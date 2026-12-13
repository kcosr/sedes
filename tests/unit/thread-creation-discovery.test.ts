import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentManagementService } from "../../src/server/agent-tools/application/agent-management-service.js";
import { DatabaseAgentToolApplicationReader } from "../../src/server/agent-tools/application/database-agent-tool-application-reader.js";
import { DatabaseAgentToolSourceAuthority } from "../../src/server/agent-tools/application/database-agent-tool-source-authority.js";
import {
  AgentToolEnvironmentAuthorityResolver,
  createTrustedEnvironmentAuthorityGrant,
} from "../../src/server/agent-tools/environment/environment-authority.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../../src/server/agent-tools/registry/canonical-agent-tool-manifest.js";
import { PrincipalAgentToolClientRepository } from "../../src/server/db/repositories/principal-agent-tool-client-repository.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";

type ListInput = Parameters<AgentManagementService["listThreads"]>[2];

function fixture() {
  const f = applicationSummaryFixture(5);
  const { database, scope, inventory, environment, workspace, ids } = f;
  onTestFinished(() => { database.close(); });
  const sources = new DatabaseAgentToolSourceAuthority(database, new Uint8Array(32));
  const resolver = new AgentToolEnvironmentAuthorityResolver(sources);
  const reader = new DatabaseAgentToolApplicationReader(
    database, { resolve: async () => scope },
    { snapshot: vi.fn().mockResolvedValue({ thread: { runState: "idle" } }) }, sources,
  );
  const captureLoadedState = vi.fn(async () => undefined);
  const management = new AgentManagementService({
    database, inventory, threadSummaries: f.createReader(),
    runtimes: { captureLoadedState }, authorityReader: sources,
    workspaces: {} as never, taskRepository: {} as never, tasks: {} as never,
  });
  const origin = database.prepare(`INSERT INTO thread_tool_creation_origins(
    tenant_id, owner_principal_id, thread_id, initiator_kind,
    initiating_agent_thread_id, initiating_tool_client_id, creation_mutation_id, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 500)`);
  function setCreator(child: string, creator: string) {
    origin.run(scope.tenantId, scope.principalId, child, "thread_agent", creator, null, randomUUID());
  }
  function caller({ threadId = ids[2]!, allowOtherEnvironments = false, allowOtherProjects = false, clientId }: {
    threadId?: string; allowOtherEnvironments?: boolean; allowOtherProjects?: boolean; clientId?: string;
  } = {}) {
    const defaults = {
      kind: clientId ? "principal_client" as const : "thread_agent" as const,
      environmentId: environment.id, workspaceId: workspace.id, projectId: workspace.projectId, threadId,
    };
    const admittedEnvironmentIds = allowOtherEnvironments ? sources.listEnvironments(scope).map(e => e.id) : [environment.id];
    const resourceScope = clientId ? undefined : { allowOtherEnvironments, allowOtherProjects };
    function grant(id: "thread.list" | "thread.status", input: unknown) {
      const tool = CANONICAL_AGENT_TOOL_MANIFEST[id];
      return createTrustedEnvironmentAuthorityGrant({
        ...resolver.resolve({ tool, input, scope, defaults, resourceScope, admittedEnvironmentIds }),
        tool, callerKind: defaults.kind, defaults, resourceScope, admittedEnvironmentIds,
        policyIdentity: clientId
          ? { ownerKind: "principal_client", ownerId: clientId, revision: 1, credentialGeneration: 1 }
          : { ownerKind: "thread", ownerId: threadId, revision: 1 },
      });
    }
    return {
      list(input: ListInput, readScope = scope) {
        return management.listThreads(readScope, workspace.id, input, grant("thread.list", input));
      },
      status(id: string, readScope = scope) {
        return reader.readThreadStatus(readScope, id, grant("thread.status", { threadId: id }), new AbortController().signal);
      },
    };
  }
  return { ...f, caller, setCreator, origin, captureLoadedState };
}

function outsideCreator(f: ReturnType<typeof fixture>, remote: boolean) {
  const { database, scope, environment, inventory, workspace } = f;
  const environmentId = remote ? randomUUID() : environment.id;
  if (remote) {
    database.prepare(`INSERT INTO execution_environments(
      tenant_id, owner_principal_id, id, kind, label, availability, revision, configuration_revision,
      configuration_fingerprint, created_at, updated_at
    ) SELECT tenant_id, owner_principal_id, ?, 'ssh', 'Other host', availability, revision, configuration_revision,
      configuration_fingerprint, created_at, updated_at FROM execution_environments WHERE id = ?`)
      .run(environmentId, environment.id);
    database.prepare(`INSERT INTO agent_connection_profiles(
      tenant_id, owner_principal_id, id, template_id, backend_instance_id, backend_kind,
      execution_environment_id, kind, label, enabled, configuration_revision, created_at, updated_at, configuration_fingerprint
    ) SELECT tenant_id, owner_principal_id, ?, ?, backend_instance_id, backend_kind,
      ?, kind, label, enabled, configuration_revision, created_at, updated_at, configuration_fingerprint
      FROM agent_connection_profiles WHERE execution_environment_id = ?`)
      .run(randomUUID(), randomUUID(), environmentId, environment.id);
  }
  const location = inventory.upsertWorkspace(scope, {
    environmentId, canonicalPath: "/tmp/another", displayName: "Other workspace",
    project: remote ? { kind: "existing", projectId: workspace.projectId } : { kind: "new", name: "Other project" },
    available: true, trustState: "trusted", environmentConfigurationRevision: 0, now: 210,
  });
  const profile = database.prepare("SELECT id FROM agent_connection_profiles WHERE execution_environment_id = ?")
    .get(environmentId) as { id: string };
  return f.bindings.createUnboundThread(scope, {
    workspaceId: location.id, connectionProfileId: profile.id, title: "Restricted", now: 290,
  }).id;
}

describe("agent thread creation discovery", () => {
  it("shows the creator's current title and original saved agent independently", async () => {
    const f = fixture();
    const { tenantId, principalId } = f.scope;
    const child = f.ids[0]!, creator = f.ids[2]!;
    const savedAgent = { id: randomUUID(), name: "Original agent name" };
    f.setCreator(child, creator);
    // The preset no longer needs to exist. The other child only has a preset.
    const insert = f.database.prepare(`INSERT INTO thread_saved_agent_origins(
      tenant_id, owner_principal_id, thread_id, agent_id, agent_revision, agent_name, created_at
    ) VALUES (?, ?, ?, ?, 2, ?, 500)`);
    for (const id of [child, f.ids[1]]) insert.run(tenantId, principalId, id, savedAgent.id, savedAgent.name);
    f.database.prepare("UPDATE application_threads SET title = 'Renamed' WHERE id = ?").run(creator);
    const expected = { createdBy: { kind: "thread", threadId: creator, title: "Renamed" }, savedAgent };
    const { list, status } = f.caller();
    const all = await list({ pageSize: 10, createdByMe: false });
    expect(all.items.find(item => item.id === child)).toMatchObject(expected);
    expect(await status(child)).toMatchObject(expected);
    expect(await status(f.ids[1]!)).toMatchObject({ savedAgent });
    expect(await status(f.ids[1]!)).not.toHaveProperty("createdBy");
    expect(await status(creator)).not.toHaveProperty("savedAgent");
  });

  it("filters before paging, binds the cursor to the caller and creator, and rejects ambiguous filters", async () => {
    const f = fixture();
    const creator = f.ids[2]!;
    for (const child of f.ids.slice(0, 2)) f.setCreator(child, creator);
    f.setCreator(f.ids[4]!, f.ids[3]!);
    const { list } = f.caller();
    const mine = { createdByMe: true, pageSize: 1 };
    const first = await list(mine);
    expect(first.items.map(t => t.id)).toEqual([f.ids[0]]);
    expect(f.captureLoadedState).toHaveBeenCalledTimes(1);
    expect(first.nextCursor).toBeDefined();
    const next = { ...mine, cursor: first.nextCursor };
    const second = await list(next);
    expect(second.items.map(t => t.id)).toEqual([f.ids[1]]);
    expect(second.nextCursor).toBeUndefined();
    expect((await list({ pageSize: 2, createdByThreadId: f.ids[3] })).items.map(t => t.id)).toEqual([f.ids[4]]);
    await expect(f.caller({ threadId: f.ids[3]! }).list(next)).rejects.toMatchObject({ code: "cursor_invalid" });
    await expect(list({ ...next, createdByMe: false, createdByThreadId: f.ids[3] })).rejects.toMatchObject({ code: "cursor_invalid" });
    await expect(list({ ...mine, createdByThreadId: creator })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("cannot discover origins with a grant from another tenant or principal", async () => {
    const f = fixture();
    const child = f.ids[0]!, creator = f.ids[2]!;
    f.setCreator(child, creator);
    const { list, status } = f.caller();
    for (const key of ["tenantId", "principalId"]) {
      const other = { ...f.scope, [key]: randomUUID() };
      expect(await list({ pageSize: 1, createdByThreadId: creator }, other)).toEqual({ items: [] });
      expect(await status(child, other)).toBeUndefined();
    }
  });

  it.each([false, true])("hides out-of-scope creators and their matches (remote=%s)", async remote => {
    const f = fixture();
    const creator = outsideCreator(f, remote);
    const child = f.ids[0]!;
    f.setCreator(child, creator);
    const scoped = f.caller({ allowOtherProjects: remote, allowOtherEnvironments: !remote });
    const filter = { createdByThreadId: creator, pageSize: 1 };
    expect(await scoped.list(filter)).toEqual({ items: [] });
    expect(f.captureLoadedState).not.toHaveBeenCalled();
    expect((await scoped.list({ pageSize: 10 })).items.find(t => t.id === child)).not.toHaveProperty("createdBy");
    expect(await scoped.status(child)).not.toHaveProperty("createdBy");
    const allowed = f.caller({ allowOtherProjects: !remote, allowOtherEnvironments: remote });
    const expected = { createdBy: { kind: "thread", threadId: creator, title: "Restricted" } };
    expect((await allowed.list(filter)).items).toMatchObject([{ id: child, ...expected }]);
    expect(await allowed.status(child)).toMatchObject(expected);
  });

  it("respects the tool client's environment allowlist and never treats its default thread as its identity", async () => {
    const f = fixture();
    const clientId = randomUUID();
    new PrincipalAgentToolClientRepository(f.database, { eligibleToolIds: new Set(["thread.create"]) })
      .create(f.scope, {
        id: clientId, name: "Client", enabled: true, toolIds: ["thread.create"],
        defaultEnvironmentId: f.environment.id, allowedEnvironmentIds: [f.environment.id],
        creationRequestId: randomUUID(), credentialGeneration: 1, credentialVerifier: new Uint8Array(32), now: 200,
      });
    const child = f.ids[0]!, createdByClient = f.ids[1]!;
    const remote = outsideCreator(f, true);
    f.setCreator(child, remote);
    f.origin.run(f.scope.tenantId, f.scope.principalId, createdByClient, "principal_client", null, clientId, randomUUID());
    const { list, status } = f.caller({ clientId });
    expect(await list({ createdByThreadId: remote, pageSize: 1 })).toEqual({ items: [] });
    expect(await status(child)).not.toHaveProperty("createdBy");
    await expect(list({ createdByMe: true, pageSize: 1 })).rejects.toMatchObject({ code: "bad_request" });
    expect((await status(createdByClient))?.createdBy).toEqual({ kind: "principal_client" });
    expect((await list({ pageSize: 10 })).items.find(t => t.id === createdByClient)?.createdBy).toEqual({ kind: "principal_client" });
  });
});
