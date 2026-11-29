import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadRuntimeCoordinator } from "../../src/server/events/thread-runtime-coordinator.js";
import { ViewedImageCaptureService } from "../../src/server/output-artifacts/viewed-image-capture.js";
import { acceptHostRegistrationResultSchema } from "../../src/shared/protocol/host-pairing.js";
import { cleanups, OutboundFixture, runOutboundCleanups } from "../support/outbound-production-fixture.js";

afterEach(runOutboundCleanups, 60_000);

// These tests start real disposable connector/daemon processes with offline providers.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("outbound production composition", () => {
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
    expect((await summary(running))?.attention.unseenCompletion).toBe(false);
    codex.completeTurn();
    await fixture.waitFor(async () => {
      const thread = await summary(running);
      return thread?.runState === "idle" && thread.attention.unseenCompletion;
    });
    expect(turnStarts()).toHaveLength(1);

    // A turn that ends while main is away becomes an unread completion.
    const ended = await fixture.submit(workspace.id, targetId, "Finish while main is down.");
    await fixture.waitFor(async () => (await fixture.thread(ended)).runState === "running");
    await fixture.stopMain();
    expect(codex.activeTurnConnected).toBe(true);
    codex.completeTurn();
    await fixture.startMain();
    await fixture.waitFor(async () => (await summary(ended))?.attention.unseenCompletion === true);
    expect(await summary(ended)).toMatchObject({ runState: "idle", attention: { unseenCompletion: true } });
    expect(await summary(running)).toMatchObject({ runState: "idle", attention: { unseenCompletion: true } });
    // Recovery observes the provider; it never resubmits or reconnects it.
    expect(turnStarts()).toHaveLength(2);
    expect(codex.requests.filter(request => request.method === "initialize")).toHaveLength(1);
    expect(codex.errors).toEqual([]);
  }, 120_000);
});
