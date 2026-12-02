import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentThreadControlService, type ThreadRenameToolInput } from "../../src/server/agent-tools/application/agent-thread-control-service.js";
import { DatabaseAgentToolSourceAuthority } from "../../src/server/agent-tools/application/database-agent-tool-source-authority.js";
import { PrincipalAgentToolClientService } from "../../src/server/agent-tools/application/principal-agent-tool-client-service.js";
import { SourceScopedAgentToolService } from "../../src/server/agent-tools/application/source-scoped-agent-tool-service.js";
import { AgentToolEnvironmentAuthorityResolver } from "../../src/server/agent-tools/environment/environment-authority.js";
import { CanonicalInlineAgentToolService } from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import { PiConversationRepository } from "../../src/server/backends/pi/pi-conversation-repository.js";
import { PiThreadActionPersistence } from "../../src/server/backends/pi/pi-thread-action-persistence.js";
import { ConnectionSettingPreferenceRepository } from "../../src/server/db/repositories/connection-setting-preference-repository.js";
import { createPrincipalAgentToolClientEligibility } from "../../src/server/conversations/thread-agent-tool-policy-dependencies.js";
import { PrincipalAgentToolClientRepository } from "../../src/server/db/repositories/principal-agent-tool-client-repository.js";
import { testAgentToolExecutionAuthority } from "../support/agent-tool-execution-authority.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";
import { threadAgentToolPolicyRepository } from "../support/thread-agent-tool-policy.js";

type Harness = Awaited<ReturnType<typeof createInMemoryThreadRuntimeHarness>>;

function fixture(h: Harness, executionAuthority = testAgentToolExecutionAuthority) {
  const { scope, workspaceRecord, connection, bindings } = h;
  const draft = (title: string, workspaceId = workspaceRecord.id) => bindings.createUnboundThread(scope, {
    workspaceId, connectionProfileId: connection.id, title, now: Date.now(),
  }).id;
  const sourceId = draft("Calling thread");
  const targetId = draft("Other thread");
  const authority = new DatabaseAgentToolSourceAuthority(h.database, new Uint8Array(32).fill(1));
  const resolver = new AgentToolEnvironmentAuthorityResolver(authority);
  const canonical = new CanonicalInlineAgentToolService({
    application: { readThreadStatus: vi.fn() },
    threadControl: {
      conversations: new AgentThreadControlService(h.mutations, h.inventoryRepository),
      messages: { list: vi.fn() },
      forks: { forkAgent: vi.fn(), forkPrincipalClient: vi.fn() },
      inventory: { archive: vi.fn(), restore: vi.fn(), setState: vi.fn(), setPinned: vi.fn(), setGroup: vi.fn(), createGroup: vi.fn() },
    },
  });
  const signal = new AbortController().signal;
  const policies = threadAgentToolPolicyRepository(h.database);
  const source = authority.resolveInScope(scope, sourceId, signal);
  const agents = new SourceScopedAgentToolService(
    canonical, policies, resolver, authority, executionAuthority,
  );
  const clients = new PrincipalAgentToolClientService(
    new Uint8Array(32).fill(2), h.database,
    new PrincipalAgentToolClientRepository(h.database, createPrincipalAgentToolClientEligibility()),
    canonical, resolver,
  );
  const request = (input: ThreadRenameToolInput) => ({
    toolId: "thread.rename", schemaVersion: 1, requestId: randomUUID(), input,
  });

  return {
    sourceId, targetId, draft, canonical,
    thread: (id: string) => h.inventoryRepository.getThread(scope, id).thread,
    grantAgent(toolIds: string[]) {
      policies.update(scope, sourceId, {
        enabled: true, enabledToolIds: toolIds, expectedRevision: policies.get(scope, sourceId).revision,
        presentation: { surface: "cli", mode: "progressive" },
        resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false }, now: Date.now(),
      });
    },
    renameAsAgent: (input: ThreadRenameToolInput, callerSignal = signal) =>
      agents.invoke({ source, adapter: "cli", request: request(input), signal: callerSignal }),
    client(defaultThreadId?: string) {
      const { credential } = clients.create(scope, {
        name: "Rename client", requestId: randomUUID(), toolIds: ["thread.rename"],
        defaultEnvironmentId: workspaceRecord.environmentId, allowedEnvironmentIds: [workspaceRecord.environmentId],
        defaultWorkspaceId: workspaceRecord.id, defaultThreadId,
      });
      return (input: ThreadRenameToolInput) => clients.invoke(credential, request(input), signal);
    },
  };
}

describe("thread.rename through the canonical caller policies and mutation gateway", () => {
  let h: Harness;
  let f: ReturnType<typeof fixture>;
  beforeEach(async () => {
    h = await createInMemoryThreadRuntimeHarness();
  });
  afterEach(async () => {
    await f?.canonical.close();
    await h.close();
  });

  it("replays the original normalized draft rename after a later UI rename", async () => {
    f = fixture(h);
    const first = { title: "  Investigate\r\nqueue  ", mutationId: randomUUID() };
    f.grantAgent(["thread.set_pinned", "thread.set_group"]);
    await expect(f.renameAsAgent(first)).rejects.toMatchObject({ toolError: { code: "permission_denied" } });
    f.grantAgent(["thread.rename"]);
    const accepted = { status: "accepted", threadId: f.sourceId, mutationId: first.mutationId };
    await expect(f.renameAsAgent(first)).resolves.toMatchObject({ output: accepted });
    expect(f.thread(f.sourceId).title).toBe("Investigate queue");

    await h.threads.mutate(h.scope, f.sourceId, { kind: "rename", title: "Later UI title", mutationId: randomUUID() });
    const latest = f.thread(f.sourceId);
    await expect(f.renameAsAgent({ ...first, title: "Investigate queue", threadId: f.sourceId }))
      .resolves.toMatchObject({ output: accepted });
    await expect(f.renameAsAgent({ ...first, title: "Different title" })).rejects.toMatchObject({ toolError: { code: "conflict" } });
    await expect(f.renameAsAgent({ ...first, threadId: f.targetId })).rejects.toMatchObject({ toolError: { code: "conflict" } });
    expect(f.thread(f.sourceId)).toMatchObject({ title: "Later UI title", revision: latest.revision });
    expect(f.thread(f.targetId).title).toBe("Other thread");
  });

  it("drops a caller-cancelled rename from the mutation queue without writing a receipt", async () => {
    f = fixture(h);
    f.grantAgent(["thread.rename"]);
    // Keep an accepted UI rename in the mailbox until its snapshot can publish.
    let releasePublication!: () => void;
    const held = new Promise<void>(resolve => { releasePublication = resolve; });
    const publication = vi.spyOn(h.threadSnapshots, "publish").mockImplementationOnce(() => held);
    const original = { kind: "rename" as const, title: "Before cancellation", mutationId: randomUUID() };
    const predecessor = h.threads.mutate(h.scope, f.sourceId, original);
    const cancelled = { mutationId: randomUUID(), title: "Cancelled rename" };
    const controller = new AbortController();
    const queued = vi.spyOn(h.mutations, "renameForAgent");
    try {
      await vi.waitFor(() => expect(publication).toHaveBeenCalledOnce());
      const pending = f.renameAsAgent(cancelled, controller.signal);
      await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
      controller.abort();
      await expect(pending).rejects.toMatchObject({ toolError: { code: "cancelled" } });
    } finally {
      releasePublication();
      await predecessor;
    }

    // This replay is a mailbox barrier; it cannot overwrite another title.
    await h.threads.mutate(h.scope, f.sourceId, original);
    expect(f.thread(f.sourceId).title).toBe(original.title);
    expect(h.database.prepare(
      "SELECT 1 FROM mutation_receipts WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?",
    ).get(h.scope.tenantId, h.scope.principalId, cancelled.mutationId)).toBeUndefined();
    const next = { title: "New rename", mutationId: randomUUID() };
    await expect(f.renameAsAgent(next)).resolves.toMatchObject({ output: { status: "accepted", mutationId: next.mutationId } });
    expect(f.thread(f.sourceId).title).toBe(next.title);
  });

  it("renames its own bound thread while the same source turn and runtime are active", async () => {
    f = fixture(h, h.runtimes);
    f.grantAgent(["thread.rename"]);
    const persistence = new PiThreadActionPersistence(
      new PiConversationRepository(h.database), new ConnectionSettingPreferenceRepository(h.database),
      f.thread(f.sourceId).backendInstanceId,
    );
    vi.spyOn(h.mutations.input.actionPersistence, "get").mockReturnValue(persistence);
    let finish: (() => void) | undefined;
    const hold = vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((_text, stage, deliver) => {
      if (stage === "settled") finish = deliver;
      else deliver();
    });
    const inputId = randomUUID();
    try {
      await h.mutations.admitInput(h.scope, f.sourceId, {
        text: "Keep this turn active", mutationId: inputId, origin: { clientId: randomUUID() },
        runningPolicy: { mode: "queue" },
      });
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      const active = h.actors.observeInputRuntime(h.scope, f.sourceId)!;
      expect(active).toMatchObject({ sourceTurnStatus: "in_progress", settled: false });
      const rename = { title: "Renamed during execution", mutationId: randomUUID() };
      await expect(f.renameAsAgent(rename)).resolves.toMatchObject({
        output: { threadId: f.sourceId, mutationId: rename.mutationId, status: "accepted" },
      });
      expect(f.thread(f.sourceId)).toMatchObject({ title: rename.title, backingState: "bound" });
      expect(h.actors.observeInputRuntime(h.scope, f.sourceId)).toMatchObject({
        sourceTurnId: active.sourceTurnId, sourceTurnStatus: "in_progress", settled: false,
      });
    } finally {
      hold.mockRestore();
      finish?.();
    }
    await vi.waitFor(() => expect(h.completion.find(h.scope, f.sourceId, inputId)?.completionOutcome).toBe("completed"));
  });

  it("resolves explicit and default targets under each caller and enforces project and archive restrictions", async () => {
    f = fixture(h);
    const rename = { mutationId: randomUUID(), title: "Client default" };
    const withDefault = f.client(f.targetId);
    await expect(withDefault(rename)).resolves.toMatchObject({
      output: { threadId: f.targetId, status: "accepted", mutationId: rename.mutationId },
    });
    const withoutDefault = f.client();
    await expect(withoutDefault(rename)).rejects.toMatchObject({ code: "invalid_input" });
    await withoutDefault({ threadId: f.sourceId, title: "Explicit client target", mutationId: randomUUID() });
    expect(f.thread(f.sourceId).title).toBe("Explicit client target");

    f.grantAgent(["thread.rename"]);
    await f.renameAsAgent({ threadId: f.targetId, title: "Explicit agent target", mutationId: randomUUID() });
    expect(f.thread(f.targetId).title).toBe("Explicit agent target");
    const environment = h.inventoryRepository.getLocalEnvironment(h.scope);
    const outside = h.inventoryRepository.upsertWorkspace(h.scope, {
      environmentId: environment.id, canonicalPath: "/tmp/rename-other-project", displayName: "Other project",
      project: { kind: "new", name: "Other project" }, available: true, trustState: "trusted",
      environmentConfigurationRevision: environment.configurationRevision, now: Date.now(),
    });
    const hidden = f.draft("Private thread", outside.id);
    await expect(f.renameAsAgent({ ...rename, threadId: hidden })).rejects.toMatchObject({ toolError: { code: "permission_denied" } });
    expect(f.thread(hidden).title).toBe("Private thread");

    h.inventoryRepository.transitionInventory(h.scope, f.targetId, {
      change: { action: "archive" }, expectedRevision: h.inventoryRepository.getInventory(h.scope, f.targetId).inventoryRevision,
      mutationId: randomUUID(), now: Date.now(),
    });
    await expect(f.renameAsAgent({ threadId: f.targetId, title: "Archived", mutationId: randomUUID() }))
      .rejects.toMatchObject({ toolError: { code: "conflict" } });
    expect(f.thread(f.targetId).title).toBe("Explicit agent target");
  });
});
