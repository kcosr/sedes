import { WorkpadService } from "../../src/server/domain/workpad-service.js";
import { WorkpadAgentToolService } from "../../src/server/agent-tools/tools/workpad-agent-tool-service.js";
import { createWorkpadToolDefinitions } from "../../src/server/agent-tools/tools/workpad-management-tools.js";
import { DatabaseAgentToolSourceAuthority } from "../../src/server/agent-tools/application/database-agent-tool-source-authority.js";
import { AgentToolEnvironmentAuthorityResolver, createTrustedEnvironmentAuthorityGrant } from "../../src/server/agent-tools/environment/environment-authority.js";
import type { TrustedToolInvocationContext } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import { AgentToolRegistry } from "../../src/server/agent-tools/registry/agent-tool-registry.js";
import { CanonicalInlineAgentToolService } from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import { createAgentToolInvocationRequestSchema, agentToolInvocationResultSchema } from "../../src/internal/agent-tool-cli-protocol/contracts.js";

import { describe, expect, it } from "vitest";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import { applyBackendNormalizationMigration, applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { WorkpadRepository } from "../../src/server/db/repositories/workpad-repository.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import { OverlayRepository } from "../support/schema9/overlay-repository.js";
import { ThreadInventoryService } from "../support/schema9/thread-inventory-service.js";

const configuration = parseResolvedBackendConfiguration({
  schemaVersion: 10,
  executionEnvironments: [
    {
      id: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      kind: "local",
      label: "Local",
    },
  ],
  backends: [
    {
      id: "pi-primary",
      kind: "pi",
      label: "Primary Pi",
      enabled: true,
      modelPolicy: { type: "catalog" },
    },
  ],
  targets: [
    {
      id: "local-primary",
      kind: "pi_sdk",
      label: "Primary Local SDK",
      backendInstanceId: "pi-primary",
      executionEnvironmentId: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      enabled: true,
    },
  ],
  defaultTargetId: "local-primary",
});

const migratedThreads = databaseSnapshotFixture((latestVersion: number) => {
  const database = openOverlayDatabase(":memory:");
  const scope = new SingleUserIdentityProvider(database).getScope();
  const legacy = new ThreadInventoryService(new OverlayRepository(database));
  const environment = legacy.getLocalEnvironment(scope);
  const firstWorkspace = legacy.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/tasks-first",
      displayName: "Tasks first",
      availability: "available",
      trustState: "trusted",
    },
    100,
  );
  const secondWorkspace = legacy.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/tasks-second",
      displayName: "Tasks second",
      availability: "available",
      trustState: "trusted",
    },
    110,
  );
  const firstThread = legacy.createThread(
    scope,
    { workspaceId: firstWorkspace.id, title: "First thread" },
    200,
  );
  const secondThread = legacy.createThread(
    scope,
    { workspaceId: secondWorkspace.id, title: "Second thread" },
    210,
  );
  applyBackendNormalizationMigration(database, {
    configuration,
    quiescentCutoverConfirmed: true,
    appliedAt: 300,
  });
  applyDatabaseMigrations(
    database,
    backendNormalizedMigrations.filter(
      (migration) => migration.version <= latestVersion,
    ),
  );
  const projectOf = (workspaceId: string) =>
    (
      database
        .prepare("SELECT project_id AS projectId FROM workspaces WHERE id = ?")
        .get(workspaceId) as { readonly projectId: string }
    ).projectId;
  return {
    database,
    data: {
      scope,
      environmentId: environment.id,
      firstWorkspaceId: firstWorkspace.id,
      secondWorkspaceId: secondWorkspace.id,
      firstProjectId: projectOf(firstWorkspace.id),
      secondProjectId: projectOf(secondWorkspace.id),
      firstThreadId: firstThread.thread.id,
      secondThreadId: secondThread.thread.id,
    },
  };
});

function fixture(latestVersion = backendNormalizedMigrations.at(-1)!.version) {
  const { database, data } = migratedThreads(latestVersion);
  return { database, ...data, workpads: new WorkpadRepository(database) };
}


function toolsFixture() {
  const f = fixture();
  const authorityReader = new DatabaseAgentToolSourceAuthority(f.database, new Uint8Array(32).fill(7));
  const service = new WorkpadAgentToolService({ workpads: new WorkpadService(f.workpads, { publishWorkpadChange: async () => undefined, handoffThreadChange: () => undefined }), authorityReader });
  const definitions = createWorkpadToolDefinitions(service);
  const registry = new AgentToolRegistry();
  definitions.forEach(definition => registry.register(definition));
  const defaults = { kind: "thread_agent" as const, threadId: f.firstThreadId, workspaceId: f.firstWorkspaceId, projectId: f.firstProjectId, environmentId: f.environmentId };
  const resourceScope = {allowOtherEnvironments:true,allowOtherProjects:true};
  const policyIdentity = { ownerKind: "thread" as const, ownerId: f.firstThreadId, revision: 0 };
  const context = (id: string, input: unknown, policy = resourceScope): TrustedToolInvocationContext => {
    const definition = definitions.find(definition => definition.id === id)!;
    const authority = new AgentToolEnvironmentAuthorityResolver(authorityReader).resolve({ tool: definition, input, scope: f.scope, defaults, resourceScope:policy });
    return {
      ...f.scope, invocationId: "invocation", mutationId: "mutation", requestId: "request", adapter: "http",
      subject: { kind: "thread_agent", sourceThreadId: f.firstThreadId, backendKind: "pi" }, defaults, policyIdentity,
      environmentAuthority: createTrustedEnvironmentAuthorityGrant({ ...authority, tool: { id: definition.id, schemaVersion: definition.schemaVersion }, callerKind: "thread_agent", defaults, resourceScope:policy, policyIdentity, admittedEnvironmentIds: [f.environmentId] }),
      effectiveCapabilities: [], hasCapability: () => false, abortSignal: new AbortController().signal, reportProgress: () => {},
    };
  };
  const invoke = async (id: string, input: unknown, override?: TrustedToolInvocationContext) => {
    expect(registry.validatesInput(id, 2, input)).toBe(true);
    const definition = definitions.find(definition => definition.id === id)!;
    const result = await definition.execute(input, override ?? context(id, input));
    expect(registry.validatesOutput(id, 2, result)).toBe(true);
    return result as any;
  };
  return { ...f, definitions, registry, invoke, context, service };
}

describe("canonical Workpad tools", () => {
  it.each(["pi_sdk", "mcp", "http", "cli"] as const)("keeps canonical Workpad writes transportable for %s with actionable atomic rejection", async adapter => {
    const f = toolsFixture();
    try {
      const canonical = new CanonicalInlineAgentToolService({ application: {} as never, workpads: f.service });
      const invoke = async (toolId: string, input: unknown) => {
        const request = createAgentToolInvocationRequestSchema.parse({ toolId, schemaVersion: 2, requestId: "request", input });
        const context = f.context(toolId, input);
        const result = await canonical.invoke<any>(request, { ...context, scope: f.scope, adapter, signal: context.abortSignal });
        return agentToolInvocationResultSchema.parse(result);
      };
      const content = "x".repeat(65_536);
      const created = await invoke("workpad.create", { title: "Large", scope: { kind: "global" }, content });
      if (created.state !== "completed") throw new Error("Expected completed creation");
      const id = (created.output as any).workpad.id;
      const appended = await invoke("workpad.update", { workpadId: id, expectedRevision: 0, edit: { kind: "append", text: "x".repeat(262_144 - content.length) } });
      expect(appended).toMatchObject({ state: "completed", output: { workpad: { revision: 1, content: "x".repeat(262_144) } } });
      expect(await invoke("workpad.get", { workpadId: id })).toMatchObject({ state: "completed", output: { workpad: { revision: 1 } } });
      await expect(invoke("workpad.update", { workpadId: id, expectedRevision: 1, edit: { kind: "append", text: "x" } })).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("262,144") });
      expect(f.workpads.get(f.scope, id)).toMatchObject({ revision: 1, content: "x".repeat(262_144) });
      expect(f.workpads.revisions(f.scope, id).items).toHaveLength(2);
      await expect(invoke("workpad.create", { title: "Escaping", scope: { kind: "global" }, content: "\u0000".repeat(262_144) })).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("2 MiB") });
      expect(f.workpads.list(f.scope, { scope: { kind: "global" } }).items).toHaveLength(1);
      const escaped = await invoke("workpad.create", { title: "Bounded input", scope: { kind: "global" }, content: "\u0000".repeat(100_000) });
      if (escaped.state !== "completed") throw new Error("Expected completed creation");
      const escapedId = (escaped.output as any).workpad.id;
      await expect(invoke("workpad.update", { workpadId: escapedId, expectedRevision: 0, edit: {
        kind: "patch", edits: [{ oldText: "\u0000".repeat(100_000), newText: "\u0000".repeat(262_144) }],
      } })).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("too large") });
      expect(f.workpads.get(f.scope, escapedId).revision).toBe(0);
    } finally { f.database.close(); }
  });

  it("creates, reads and edits across threads with trusted attribution and atomic expected revisions", async () => {
    const f = toolsFixture();
    try {
      const created = await f.invoke("workpad.create", { title: "Integration", scope: { kind: "thread", threadId: f.secondThreadId }, content: "Use a 30-minute timeout." });
      expect(created.workpad.author).toMatchObject({ kind: "agent", threadId: f.firstThreadId, name: "First thread" });
      expect(created.workpad.attribution).toBeUndefined();
      const workpadId = created.workpad.id;
      const updated = await f.invoke("workpad.update", { workpadId, expectedRevision: 0, edit: { kind: "patch", edits: [{ oldText: "30-minute", newText: "15-minute" }] } });
      expect(updated.workpad.content).toBe("Use a 15-minute timeout.");
      await expect(f.invoke("workpad.update", { workpadId, expectedRevision: 0, edit: { kind: "replace", content: "Stale" } })).rejects.toMatchObject({ code: "conflict" });
      const old = await f.invoke("workpad.get", { workpadId, revision: 0 });
      expect(old.workpad.content).toBe("Use a 30-minute timeout.");
      const history = await f.invoke("workpad.revisions", { workpadId, limit: 1 });
      expect(history.items[0].revision).toBe(1);
      expect(history.items[0].content).toBeUndefined();
      expect((await f.invoke("workpad.revisions", { workpadId, limit: 1, cursor: history.nextCursor })).items[0].revision).toBe(0);
      const appended = await f.invoke("workpad.update", { workpadId, expectedRevision: 1, edit: { kind: "append", text: "\nVerified." }, scope: { kind: "global" } });
      expect(appended.workpad.content).toContain("Verified.");
      expect(appended.workpad.scope).toEqual({ kind: "global" });
      await f.invoke("workpad.update", { workpadId, expectedRevision: 2, archived: true });
      const archived = await f.invoke("workpad.list", { scope: { kind: "global" }, scopeMode: "exact", archived: true });
      expect(archived.items.map((item: any) => item.id)).toEqual([workpadId]);
      await f.invoke("workpad.update", { workpadId, expectedRevision: 3, archived: false });
    } finally { f.database.close(); }
  });

  it("fences stale admitted authority and applies current scope to historical reads", async () => {
    const f = toolsFixture();
    try {
      const { workpad } = await f.invoke("workpad.create", { title: "Scoped", scope: { kind: "thread" }, content: "Private" });
      const read = { workpadId: workpad.id, revision: 0 };
      const stale = f.context("workpad.get", read);
      await f.invoke("workpad.update", { workpadId: workpad.id, expectedRevision: 0, scope: { kind: "global" } });
      await expect(f.invoke("workpad.get", read, stale)).rejects.toMatchObject({ code: "permission_denied" });
      expect((await f.invoke("workpad.get", read)).workpad.content).toBe("Private");
      const denied = f.context("workpad.get", read);
      await expect(f.invoke("workpad.get", read, { ...denied, principalId: "unrelated" })).rejects.toMatchObject({ code: "not_found" });
    } finally { f.database.close(); }
  });

  it("defaults project scope to the caller's project and reaches projects through their hosts", async () => {
    const f = toolsFixture();
    try {
      const { workpad } = await f.invoke("workpad.create", { title: "Shared", scope: { kind: "project" }, content: "Plan" });
      expect(workpad.scope).toEqual({ kind: "project", projectId: f.firstProjectId });
      const listed = await f.invoke("workpad.list", { scope: { kind: "project" }, scopeMode: "exact" });
      expect(listed.items.map((item: any) => item.id)).toEqual([workpad.id]);
      expect((await f.invoke("workpad.get", { workpadId: workpad.id })).workpad.content).toBe("Plan");
      await expect(f.invoke("workpad.create", { title: "Old shape", scope: { kind: "workspace" } })).rejects.toBeDefined();

      // Project-owned documents are shared independently of member environments.
      const remote = "019196f7-a0a8-7bc4-a89b-8cf013978499";
      f.database.prepare(`INSERT INTO execution_environments(
          tenant_id, owner_principal_id, id, kind, label, availability, diagnostic_code, revision,
          configuration_revision, configuration_fingerprint, created_at, updated_at)
        SELECT tenant_id, owner_principal_id, ?, 'ssh', 'Remote', availability, diagnostic_code, revision,
          configuration_revision, configuration_fingerprint, created_at, updated_at
        FROM execution_environments WHERE id = ?`).run(remote, f.environmentId);
      const location = new InventoryRepository(f.database).upsertWorkspace(f.scope, {
        environmentId: remote, canonicalPath: "/srv/remote-only", displayName: "remote-only",
        project: { kind: "new", name: "Remote only" }, available: true, trustState: "trusted",
        environmentConfigurationRevision: 0, now: 5_000,
      });
      const remoteInput={ title:"Remote",scope:{kind:"project",projectId:location.projectId} };
      const restricted=f.context("workpad.create",remoteInput);
      await expect(f.invoke("workpad.create",remoteInput,{...restricted,environmentAuthority:{...restricted.environmentAuthority,resourceScope:{allowOtherEnvironments:false,allowOtherProjects:false}}})).rejects.toMatchObject({code:"permission_denied"});
      await expect(f.invoke("workpad.create",remoteInput)).resolves.toMatchObject({workpad:{scope:remoteInput.scope}});
      await expect(f.invoke("workpad.update", { workpadId:workpad.id,expectedRevision:0,scope:remoteInput.scope })).resolves.toMatchObject({workpad:{scope:remoteInput.scope}});
      expect((await f.invoke("workpad.get",{workpadId:workpad.id})).workpad.scope).toEqual(remoteInput.scope);
    } finally { f.database.close(); }
  });

  it("filters Off/On Workpad discovery and denies remote-only or unlocated project IDs", async () => {
    const f=toolsFixture();try {
      const remoteId="019196f7-a0a8-7bc4-a89b-8cf013978499";
      f.database.prepare(`INSERT INTO execution_environments(tenant_id,owner_principal_id,id,kind,label,availability,diagnostic_code,revision,configuration_revision,configuration_fingerprint,created_at,updated_at)
        SELECT tenant_id,owner_principal_id,?,'ssh','Remote',availability,diagnostic_code,revision,configuration_revision,configuration_fingerprint,created_at,updated_at FROM execution_environments WHERE id=?`).run(remoteId,f.environmentId);
      const inventory=new InventoryRepository(f.database);
      const location=(environmentId:string,path:string)=>inventory.upsertWorkspace(f.scope,{environmentId,canonicalPath:path,displayName:path,project:{kind:"new",name:path},available:true,trustState:"trusted",environmentConfigurationRevision:0,now:5000});
      const remote=location(remoteId,"/remote-only");const empty=location(f.environmentId,"/empty-project");
      inventory.removeWorkspace(f.scope,empty.id,{expectedRevision:empty.revision,expectedThreadIds:[],now:5100});
      const pads=[];
      for(const [title,projectId] of [["A remote",remote.projectId],["B unlocated",empty.projectId],["C local",f.firstProjectId],["D other local",f.secondProjectId]]) {
        pads.push(f.workpads.create(f.scope,{title:title!,scope:{kind:"project",projectId:projectId!}},undefined,7000-pads.length));
      }
      const localPad=pads[2];const otherLocalPad=pads[3];
      if(!localPad || !otherLocalPad) throw new Error("Local Workpad fixtures were not created.");
      const offOn={allowOtherEnvironments:false,allowOtherProjects:true};
      for(const pad of pads.slice(0,2)) {
        expect(()=>f.context("workpad.get",{workpadId:pad.id},offOn)).toThrow(expect.objectContaining({code:"permission_denied"}));
        expect(()=>f.context("workpad.update",{workpadId:pad.id,expectedRevision:0,title:"Edit"},offOn)).toThrow(expect.objectContaining({code:"permission_denied"}));
        expect(()=>f.context("workpad.create",{title:"Denied",scope:pad.scope},offOn)).toThrow(expect.objectContaining({code:"permission_denied"}));
        const input={scope:pad.scope,scopeMode:"exact"};
        expect((await f.invoke("workpad.list",input,f.context("workpad.list",input,offOn))).items).toEqual([]);
      }
      const input={scope:{kind:"global"},scopeMode:"subtree",limit:1};
      const first=await f.invoke("workpad.list",input,f.context("workpad.list",input,offOn));
      expect(first.items.map((pad:{id:string})=>pad.id)).toEqual([localPad.id]);
      const next={...input,cursor:first.nextCursor};
      expect((await f.invoke("workpad.list",next,f.context("workpad.list",next,offOn))).items.map((pad:{id:string})=>pad.id)).toEqual([otherLocalPad.id]);
      expect((await f.invoke("workpad.list",{...input,limit:10})).items.map((pad:{id:string})=>pad.id)).toEqual(pads.map(pad=>pad.id));
    } finally {f.database.close();}
  });

  it("bounds search cursors to query and authority, and rejects caller supplied attribution", async () => {
    const f = toolsFixture();
    try {
      for (let n = 0; n < 3; n++) await f.invoke("workpad.create", { title: `API ${n}`, scope: { kind: "global" }, content: "Integration contract" });
      const input = { scope: { kind: "global" }, scopeMode: "subtree", query: "contract", limit: 1 };
      const page = await f.invoke("workpad.list", input);
      expect(page.items).toHaveLength(1);
      expect((await f.invoke("workpad.list", { ...input, cursor: page.nextCursor })).items[0].id).not.toBe(page.items[0].id);
      await expect(f.invoke("workpad.list", { ...input, query: "other", cursor: page.nextCursor })).rejects.toMatchObject({ code: "cursor_invalid" });
      expect(f.registry.validatesInput("workpad.create", 2, { title: "Fake", scope: { kind: "global" }, author: { kind: "user" } })).toBe(false);
      expect(f.registry.validatesInput("workpad.update", 2, { workpadId: "x", expectedRevision: 0, edit: { kind: "patch", edits: [{ oldText: "", newText: "x" }] } })).toBe(false);
      expect(f.registry.validatesInput("workpad.create", 2, { title: "Long", scope: { kind: "global" }, content: "x".repeat(262145) })).toBe(false);
    } finally { f.database.close(); }
  });
});
