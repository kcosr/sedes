import { AgentThreadControlService } from "../../src/server/agent-tools/application/agent-thread-control-service.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createThreadMessagesToolDefinition } from "../../src/server/agent-tools/tools/thread-control-tools.js";
import type { TrustedEnvironmentAuthorityGrant } from "../../src/server/agent-tools/environment/environment-authority.js";
import { ThreadMessagesService } from "../../src/server/conversations/thread-messages-service.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";

it("reads the consuming turn of a real sent operation while active and after a newer send", async () => {
  const h = await createInMemoryThreadRuntimeHarness({ persistDeliveryInputSnapshots: true });
  const draft = async (title: string) => (await h.lifecycle.createServerDraft(h.scope, {
    workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
  })).applicationThreadId;
  try {
    const caller = await draft("Caller");
    const target = await draft("Recipient");
    const { environment, workspace } = await h.threadInventory.getAuthorized(h.scope, target);
    const grant = (owner: string): TrustedEnvironmentAuthorityGrant => ({
      id: "grant", callerKind: "thread_agent",
      defaults: { kind: "thread_agent", threadId: owner, environmentId: environment.id, workspaceId: workspace.id, projectId: workspace.projectId },
      policyIdentity: { ownerKind: "thread", ownerId: owner, revision: 1 },
      resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false },
      admittedEnvironmentIds: [environment.id], targetEnvironmentIds: [],
      resolvedResourceRefs: [{ kind: "thread", id: target, workspaceId: workspace.id, projectId: workspace.projectId, environmentId: environment.id }],
      canonicalInputDigest: "input", authorityDigest: "authority", display: { resourceLabels: [], targetEnvironmentLabels: [] },
    });
    const messages = new ThreadMessagesService({
      inventory: h.threadInventory, runtimes: h.runtimes,
      sendRecords: { queue: h.queueRepository, creation: h.creation, completions: h.completion },
    });
    const send = async () => h.mutations.sendDirect(h.scope, {
      targetThreadId: target, initiator: { kind: "thread_agent", sourceThreadId: caller, sourceWorkspaceId: workspace.id },
      mutationId: randomUUID(), message: "Give an update.",
    });
    const read = (operationId: string, owner = caller) => messages.list(h.scope, target, {
      afterOperationId: operationId, environmentAuthority: grant(owner),
    });
    let finish: (() => void) | undefined;
    const hold = vi.spyOn(h.driver, "deliverScriptedAssistantStage").mockImplementation((_text, stage, deliver) => {
      if (stage === "settled") finish = deliver;
      else deliver();
    });
    const first = await send();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"), { timeout: 10_000 });
    const active = await read(first.operationId);
    expect(active.turns).toEqual([]);
    expect(active.activeTurn?.status).toBe("in_progress");
    expect(active.activeTurn?.messages.map(item => item.role)).not.toContain("user");
    hold.mockRestore();
    finish!();
    await vi.waitFor(async () => {
      const page = await read(first.operationId);
      expect(page.turns).toMatchObject([{ id: active.activeTurn!.id, status: "completed" }]);
      expect(page.turns[0]!.messages.at(-1)).toMatchObject({ role: "assistant", text: { text: expect.stringContaining("Give an update.") } });
    }, { timeout: 10_000 });

    // Repeat the identical prompt after the recipient is ready for a new turn.
    await vi.waitFor(() => expect(h.actors.observeInputRuntime(h.scope, target)?.settled).toBe(true));
    const second = await send();
    expect(second).toMatchObject({ status: "delivery_accepted", deliveryMode: "submit" });
    await vi.waitFor(async () => {
      const page = await read(second.operationId);
      expect(page.turns).toHaveLength(1);
      expect(page.turns[0]!.id).not.toBe(active.activeTurn!.id);
      expect(page.turns[0]!.messages.map(item => item.role)).not.toContain("user");
    }, { timeout: 10_000 });
    const tool = createThreadMessagesToolDefinition({
      messages, conversations: new AgentThreadControlService(h.mutations, h.inventoryRepository), forks: { forkAgent: vi.fn(), forkPrincipalClient: vi.fn() },
      inventory: { archive: vi.fn(), restore: vi.fn(), setState: vi.fn(), setPinned: vi.fn(), setGroup: vi.fn(), createGroup: vi.fn() },
    });
    const authority = grant(caller);
    const toolPage = await tool.execute({ threadId: target, afterOperationId: first.operationId }, {
      ...h.scope, subject: { kind: "thread_agent", sourceThreadId: caller, backendKind: "pi" },
      defaults: authority.defaults, environmentAuthority: authority, policyIdentity: authority.policyIdentity,
      adapter: "http", invocationId: randomUUID(), requestId: randomUUID(), mutationId: randomUUID(),
      effectiveCapabilities: [], hasCapability: () => false, abortSignal: new AbortController().signal, reportProgress: () => {},
    });
    expect(toolPage).toMatchObject({ turns: [{ id: active.activeTurn!.id }], nextCursor: null, activeTurn: null });
    await expect(read(first.operationId, target)).rejects.toMatchObject({ code: "not_found" });
  } finally {
    await h.close();
  }
});
