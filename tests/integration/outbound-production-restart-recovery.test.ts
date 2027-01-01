import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadMutationGateway } from "../../src/server/conversations/thread-mutation-gateway.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { ThreadCompletionCallbackRepository } from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import * as retainedWork from "../../src/server/runtime/retained-provider-work.js";
import { ThreadRuntimeCoordinator } from "../../src/server/events/thread-runtime-coordinator.js";
import { ViewedImageCaptureService } from "../../src/server/output-artifacts/viewed-image-capture.js";
import { acceptHostRegistrationResultSchema } from "../../src/shared/protocol/host-pairing.js";
import { cleanups, OutboundFixture, runOutboundCleanups } from "../support/outbound-production-fixture.js";

afterEach(runOutboundCleanups, 60_000);

// These tests start real disposable connector/daemon processes with offline providers.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("outbound production composition", () => {
  it("can pause an offline outbound host without revoking its pairing", async () => {
    const fixture = await OutboundFixture.create("offline");
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound");
    // The freshly paired connector can attach before the first maintenance
    // pass records its service incarnation. Refresh it before issuing commands.
    await fixture.json("/api/configuration/lifecycle/impact", "POST", {
      resourceKind: "environment", resourceId: fixture.environmentId, action: "disconnect",
      expectedRevision: (await fixture.configuration()).revision,
    });
    const act = async (action: "disconnect" | "connect") => {
      const current = await fixture.configuration();
      const environment = current.runtimes.find(runtime => runtime.resourceId === fixture.environmentId)!;
      expect(environment.supportedActions).toContain(action);
      const result = await fixture.json("/api/configuration/lifecycle", "POST", {
        resourceKind: "environment", resourceId: fixture.environmentId, action,
        expectedRevision: current.revision, mutationId: randomUUID(), expectedIncarnation: environment.incarnation, impactToken: null,
      });
      expect(result, JSON.stringify(result)).toMatchObject({ state: "applied" });
      return result;
    };
    const available = async () => (await fixture.snapshot()).environments.find(host => host.id === fixture.environmentId)?.available;
    await act("disconnect");
    expect(await available()).toBe(false);
    await act("connect");
    expect(await available()).toBe(true);

    await fixture.stopConnector();
    await fixture.waitFor(async () => !(await fixture.pairings()).pairings[0]!.connected);
    expect(await act("disconnect")).toMatchObject({ state: "applied", runtime: {
      preference: "disconnected", connectionState: "unreachable", supportedActions: [], lastError: expect.stringContaining("select Connect"),
    } });
    fixture.startConnector();
    await fixture.waitFor(async () => (await fixture.pairings()).pairings[0]!.connected);
    const after = await fixture.configuration();
    expect(after.runtimes.find(runtime => runtime.resourceId === fixture.environmentId)).toMatchObject({
      preference: "disconnected", supportedActions: expect.arrayContaining(["connect"]),
    });
    expect(await available()).toBe(false);
    await act("connect");
    expect(await available()).toBe(true);

    const pairing = (await fixture.pairings()).pairings[0]!;
    await fixture.json("/api/host-pairings/revoke", "POST", {
      mutationId: randomUUID(), pairingId: pairing.id, expectedPairingRevision: pairing.revision,
      expectedConfigurationRevision: (await fixture.configuration()).revision,
    });
    expect((await fixture.configuration()).runtimes.find(runtime => runtime.resourceId === fixture.environmentId))
      .toMatchObject({ supportedActions: [], lastError: expect.stringContaining("Reapprove") });
  }, 60_000);

  it("keeps the same Claude worker and pending permission through outbound reconnect and main restart", async () => {
    const fixture = await OutboundFixture.create("offline");
    cleanups.push(() => fixture.close());
    await fixture.startMain();
    fixture.startConnector();
    await fixture.waitFor(async () => (await fixture.pairings()).registrations.length === 1);
    const pending = (await fixture.pairings()).registrations[0]!;
    expect(pending).toMatchObject({ state: "pending", connected: true });
    const accepted = acceptHostRegistrationResultSchema.parse(await fixture.json("/api/host-registrations/accept", "POST", {
      mutationId: randomUUID(), registrationId: pending.id, expectedRegistrationRevision: pending.revision,
      expectedConfigurationRevision: (await fixture.configuration()).revision, label: "Outbound Claude host", workspaceRoots: [fixture.workspace],
      operations: { kind: "sidecar", enabledCapabilities: ["directory_browser", "workspace_files", "workspace_tools", "workspace_context", "workspace_skills", "composer_attachments", "agent_tools_cli"] },
    }));
    fixture.environmentId = accepted.pairing.executionEnvironmentId;
    await fixture.waitFor(async () => { try { await fixture.readBinding(); return true; } catch { return false; } });
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.some(environment => environment.id === fixture.environmentId && environment.available));
    const original = await fixture.serviceStatus();
    const targetId = await fixture.addClaudeBackend();
    const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId, project: { kind: "new", name: "workspace" } }) as { id: string };
    const created = await fixture.json("/api/threads", "POST", { workspaceId: workspace.id, title: "Outbound Claude permission", executionWorkspace: { kind: "direct" }, configuration: { kind: "custom", targetId } }) as { threadId: string };
    let snapshot = await fixture.thread(created.threadId);
    expect(snapshot.thread.targetId).toBe(targetId);
    expect(snapshot.thread.backend.brand).toBe("claude");
    for (const settingId of ["model", "thinking_level"] as const) {
      const option = snapshot.capabilities.settings.find(setting => setting.id === settingId)?.options.find(option => option.available);
      expect(option, `Missing available ${settingId}`).toBeDefined();
      await fixture.json(`/api/threads/${created.threadId}/operations`, "POST", { kind: "perform", mutationId: randomUUID(), expectedThreadRevision: snapshot.thread.threadRevision, expectedSettingsRevision: snapshot.settings.revision, operation: { action: "set_setting", settingId, value: option!.value } });
      snapshot = await fixture.thread(created.threadId);
    }
    await fixture.json(`/api/threads/${created.threadId}/draft`, "PUT", { text: "[outbound-permission]", contextExcerpts: [], attachmentIds: [], taskReferenceIds: [], expectedRevision: snapshot.draft.revision });
    snapshot = await fixture.thread(created.threadId);
    await fixture.openThreadEvents(created.threadId);
    const delivery = await fixture.json(`/api/threads/${created.threadId}/operations`, "POST", { kind: "deliver", mode: "submit", mutationId: randomUUID(), expectedThreadRevision: snapshot.thread.threadRevision, expectedDraftRevision: snapshot.draft.revision });
    expect(delivery).toMatchObject({ status: "delivery_accepted" });
    // Open the bound runtime stream while the original draft viewer remains.
    await fixture.openThreadEvents(created.threadId);
    await fixture.waitFor(async () => (await fixture.thread(created.threadId)).interactions.length === 1, 250);
    const interaction = (await fixture.thread(created.threadId)).interactions[0]!;
    expect(interaction.kind).toBe("decision");
    const send = (await fixture.claudeEvents()).find(event => event.event === "send")!;
    expect(send).toBeDefined();
    expect((await fixture.claudeEvents()).filter(event => event.event === "permission_pending")).toHaveLength(1);

    await fixture.stopConnector();
    await fixture.waitFor(async () => !(await fixture.pairings()).pairings[0]!.connected);
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);
    process.kill(send.pid, 0);
    // Cross the client's one-second retry boundary: transient loss must not
    // acquire the meaning of an explicit operator Disconnect.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    process.kill(send.pid, 0);
    fixture.startConnector();
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.some(environment => environment.id === fixture.environmentId && environment.available));
    await fixture.waitFor(async () => (await fixture.thread(created.threadId)).interactions.some(value => value.id === interaction.id), 250);
    expect((await fixture.claudeEvents()).filter(event => event.event === "send")).toEqual([send]);

    await fixture.stopMain();
    process.kill(send.pid, 0);
    await fixture.startMain();
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.some(environment => environment.id === fixture.environmentId && environment.available));
    await fixture.openThreadEvents(created.threadId);
    await fixture.waitFor(async () => (await fixture.thread(created.threadId)).interactions.length === 1, 250);
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);
    expect((await fixture.pairings()).pairings[0]!.id).toBe(accepted.pairing.id);
    snapshot = await fixture.thread(created.threadId);
    // Browser decision IDs are scoped to the current broker; the provider's
    // query/PID and one send marker prove recovery of the same native request.
    const restored = snapshot.interactions[0]!;
    expect(restored).toMatchObject({ kind: interaction.kind, title: interaction.title });
    if (restored.kind !== "decision") throw new Error("fixture_permission_not_decision");
    const allow = restored.actions.find(action => action.role === "primary")!;
    expect(allow).toBeDefined();
    await fixture.json(`/api/threads/${created.threadId}/operations`, "POST", { kind: "respond", operationId: randomUUID(), interactionId: restored.id, response: { kind: "decision", selectedActionId: allow.id } });
    await fixture.waitFor(async () => (await fixture.thread(created.threadId)).runState === "idle" && (await fixture.claudeEvents()).some(event => event.event === "result" && event.queryId === send.queryId), 250);
    expect(JSON.stringify((await fixture.thread(created.threadId)).itemsById)).toContain("Offline permission approved.");
    const events = await fixture.claudeEvents();
    expect(events.filter(event => event.event === "send")).toEqual([send]);
    expect(events.filter(event => event.event === "permission_resolved")).toEqual([expect.objectContaining({ pid: send.pid, queryId: send.queryId, sessionId: send.sessionId, behavior: "allow" })]);
    expect(events.filter(event => event.event === "query_close" && event.queryId === send.queryId)).toHaveLength(0);
    expect(fixture.threadStreamErrors).toEqual([]);
    const cancelThread = vi.spyOn(ViewedImageCaptureService.prototype, "cancelThread");
    const stopRuntimes = vi.spyOn(ThreadRuntimeCoordinator.prototype, "runWithRuntimesStopped");
    cleanups.push(async () => { cancelThread.mockRestore(); stopRuntimes.mockRestore(); });
    await fixture.stopBackend("outbound-claude-backend");
    // Stop fences the thread's viewed-image captures before its provider effect runs.
    const fencedAt = cancelThread.mock.invocationCallOrder.find((_order, index) =>
      cancelThread.mock.calls[index]![1] === created.threadId);
    expect(fencedAt).toBeLessThan(stopRuntimes.mock.invocationCallOrder[0]!);
  }, 120_000);

  it("shows Codex turns that ran or ended while main was down without a client opening their threads", async () => {
    const fixture = await OutboundFixture.create("offline");
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound");
    const targetId = await fixture.addCodexBackend();
    const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId,
      project: { kind: "new", name: "Restart recovery" } }) as { id: string };
    const codex = fixture.codex!;
    // After each restart only the application snapshot is read: a sidebar
    // read never opens a thread, so any running or unread state comes from
    // main's own recovery of the unresolved submission.
    const summary = async (threadId: string) => (await fixture.snapshot()).threads.find(thread => thread.id === threadId);
    const turnStarts = () => codex.requests.filter(request => request.method === "turn/start");

    // A turn still running in the retained provider shows as running again.
    const running = await fixture.submit(workspace.id, targetId, "Keep running while main restarts.");
    await fixture.waitFor(async () => (await fixture.thread(running)).runState === "running");
    await fixture.stopMain();
    expect(codex.activeTurnConnected).toBe(true);
    await fixture.startMain();
    await fixture.waitFor(async () => (await summary(running))?.runState === "running");
    expect((await summary(running))?.attention.unseenCompletion).toBeNull();
    codex.completeTurn();
    await fixture.waitFor(async () => {
      const thread = await summary(running);
      return thread?.runState === "idle" && thread.attention.unseenCompletion !== null;
    });
    expect(turnStarts()).toHaveLength(1);

    // A turn that ends while main is away becomes an unread completion.
    const ended = await fixture.submit(workspace.id, targetId, "Finish while main is down.");
    await fixture.waitFor(async () => (await fixture.thread(ended)).runState === "running");
    await fixture.stopMain();
    expect(codex.activeTurnConnected).toBe(true);
    codex.completeTurn();
    await fixture.startMain();
    await fixture.waitFor(async () => Boolean((await summary(ended))?.attention.unseenCompletion));
    const unread = { runState: "idle", attention: { unseenCompletion: { operationId: expect.any(String) } } };
    expect(await summary(ended)).toMatchObject(unread);
    expect(await summary(running)).toMatchObject(unread);
    // Recovery observes the provider; it never resubmits or reconnects it.
    expect(turnStarts()).toHaveLength(2);
    expect(codex.requests.filter(request => request.method === "initialize")).toHaveLength(1);
    expect(codex.errors).toEqual([]);
  }, 120_000);

  it("delivers one Codex callback with both views closed after reconnecting to a running turn whose history is temporarily unavailable", async () => {
    // Use the same gateway and scope as the running application's thread.send tool.
    const startup = vi.spyOn(ThreadMutationGateway.prototype, "recoverUncertain");
    cleanups.push(async () => { startup.mockRestore(); });
    const fixture = await OutboundFixture.create("offline");
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound");
    const gateway = startup.mock.contexts[0];
    if (!(gateway instanceof ThreadMutationGateway)) throw new Error("fixture_thread_mutation_gateway_missing");
    const scope = startup.mock.calls[0]![0];
    const { completions, bindings, runtimes } = gateway.input;
    const callbacks = new ThreadCompletionCallbackRepository(completions.database);
    const queue = new QueuedInputRepository(completions.database);
    const target = await fixture.addCodexBackend();
    const codex = fixture.codex!;
    const workspace = await fixture.json("/api/workspaces/open", "POST", {
      path: fixture.workspace, environmentId: fixture.environmentId, project: { kind: "new", name: "Callback recovery" },
    }) as { id: string };
    const callerId = await fixture.submit(workspace.id, target, "Bind the caller.");
    codex.completeTurn();
    await fixture.waitFor(async () => (await fixture.thread(callerId)).runState === "idle");
    const workerId = await fixture.createThread(workspace.id, target, "Broker");
    await fixture.openThreadEvents(workerId);
    const send = await gateway.sendDirect(scope, {
      mutationId: randomUUID(), message: "Finish the review.", targetThreadId: workerId, callback: true,
      initiator: { kind: "thread_agent", sourceWorkspaceId: workspace.id, sourceThreadId: callerId },
    });
    expect(send).toMatchObject({ status: "delivery_accepted", callbackId: expect.any(String) });
    if (send.status !== "delivery_accepted" || !send.callbackId) throw new Error("fixture_callback_not_registered");
    const callbackId = send.callbackId;
    const observation = () => completions.get(scope, workerId, send.operationId);
    const callerResults = () => queue.list(scope, callerId).filter(row => row.completionCallbackId === callbackId);
    const nativeId = bindings.getBinding(scope, workerId)!.backendConversationId;
    await fixture.waitFor(async () => Boolean((await fixture.thread(workerId)).activeTurnId));
    const turnId = (await fixture.thread(workerId)).activeTurnId!;
    const runtime = await runtimes.acquire(scope, workerId);
    runtime.release();

    // A backend impact preview lets the normal background pass visit the unresolved
    // submission successfully while the worker is running. Nothing is stopped.
    const attach = vi.spyOn(retainedWork, "attachRetainedThreads");
    cleanups.push(async () => { attach.mockRestore(); });
    await fixture.json("/api/configuration/lifecycle/impact", "POST", {
      resourceKind: "backend", resourceId: "outbound-codex-backend", action: "stop",
      expectedRevision: (await fixture.configuration()).revision,
    });
    await vi.waitFor(async () => {
      const results = await Promise.all(attach.mock.results.map(call => call.value));
      expect(results.some(result => result.attachedThreadIds.includes(workerId))).toBe(true);
    });
    await fixture.closeThreadEvents();
    await vi.waitFor(() => expect(runtime.hub.subscriberCount).toBe(0));
    codex.overloadedThreadId = nativeId;
    await fixture.stopConnector();
    await fixture.waitFor(async () => !(await fixture.pairings()).pairings[0]!.connected);
    const atReconnect = codex.requests.length;
    fixture.startConnector();
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.some(e => e.id === fixture.environmentId && e.available));
    await vi.waitFor(() => {
      expect(codex.requests.slice(atReconnect).some(r => r.method === "thread/read" && r.params?.threadId === nativeId)).toBe(true);
      expect(runtime.actor.projectionRecoveryRequired).toBe(true);
    }, { timeout: 10_000 });

    codex.overloadedThreadId = undefined;
    // Reading these in-memory properties cannot acquire an actor or initiate a repair.
    await vi.waitFor(() => {
      expect(runtime.actor.projectionRecoveryRequired).toBe(false);
      expect(runtime.actor.timeline).toMatchObject({ runState: "running", activeTurnId: turnId });
    }, { timeout: 15_000 });
    const answer = codex.startAnswer("final_answer");
    codex.announceIdle();
    answer.append("Broker review complete.");
    answer.complete();
    // This item follows the idle hint on the same stream. Wait for its live
    // projection so the pending assertions cannot race ahead of that hint.
    await vi.waitFor(() => expect(Object.values(runtime.actor.timeline.itemsById)).toContainEqual(
      expect.objectContaining({ kind: "assistant_message", markdown: expect.objectContaining({ text: "Broker review complete." }) }),
    ));
    expect(observation().completionObservedAt).toBeNull();
    expect(callbacks.get(scope, callbackId).state).toBe("registered");
    expect(callerResults()).toEqual([]);
    codex.completeTurn();

    // Only the database is inspected until the caller has accepted the result.
    await vi.waitFor(() => expect(callerResults()).toEqual([
      expect.objectContaining({ state: "accepted", text: expect.stringContaining("Broker review complete.") }),
    ]), { timeout: 15_000 });
    const terminal = observation();
    expect(terminal).toMatchObject({ applicationTurnId: turnId, completionOutcome: "completed", completionObservedAt: expect.any(Number) });
    expect(callbacks.get(scope, callbackId)).toMatchObject({ state: "materialized", completionIdentity: terminal.lastCompletionIdentity });
    await fixture.openThreadEvents(workerId);
    const reopened = await runtimes.acquire(scope, workerId);
    try {
      await reopened.actor.replayAuthoritativeCompletions();
    } finally { reopened.release(); }
    await fixture.thread(workerId);
    expect(observation()).toEqual(terminal);
    expect(callerResults()).toHaveLength(1);
    expect(codex.requests.filter(request => request.method === "turn/start")).toHaveLength(3);
  }, 120_000);
});
