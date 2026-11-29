import { productionOpenSshAvailable } from "../support/production-carrier-fixture.js";
import { PrincipalBackendRuntimeCollection } from "../../src/server/runtime/principal-backend-runtime-collection.js";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { OutboundClaudeFixtureEvent } from "../support/outbound-claude-sdk-fixture.js";
import { CodexAccountUsageSource } from "../../src/server/backends/codex/codex-account-usage.js";
import { terminalMutationResultSchema, terminalResourceSchema } from "../../src/shared/protocol/terminals.js";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OUTBOUND_CONTROL_PATH, OUTBOUND_CONTROL_PROTOCOL } from "../../src/internal/outbound-protocol.js";
import { ThreadRuntimeCoordinator } from "../../src/server/events/thread-runtime-coordinator.js";
import { HostPairingRepository } from "../../src/server/host-pairing/host-pairing-repository.js";
import { OutboundConnectionRegistry } from "../../src/server/outbound/outbound-connection-registry.js";
import { ViewedImageCaptureService } from "../../src/server/output-artifacts/viewed-image-capture.js";
import { persistentSidecarPaths } from "../../src/server/sidecar/persistent-sidecar-paths.js";
import { normalizedApplicationSessionSchema } from "../../src/shared/protocol/application.js";
import { configurationSnapshotSchema, configurationLifecycleImpactSchema } from "../../src/shared/protocol/configuration-admin.js";
import { acceptHostRegistrationResultSchema } from "../../src/shared/protocol/host-pairing.js";
import { workspaceFileContentResultSchema, workspaceFileListResultSchema, workspaceFileWriteResultSchema } from "../../src/shared/protocol/workspace-files.js";
import { cleanups, OutboundFixture, parseCompleteClaudeEvents, rejectUnissuedRuntime, runOutboundCleanups, TerminalViewer } from "../support/outbound-production-fixture.js";

afterEach(runOutboundCleanups, 60_000);

describe("outbound fixture event framing", () => {
  it("waits for the trailing newline before parsing an appended event", () => {
    const event: OutboundClaudeFixtureEvent = {
      event: "send", pid: 42, queryId: "query", sessionId: "session", sendCount: 1,
    };
    const record = JSON.stringify(event);
    expect(parseCompleteClaudeEvents(`${record}\n${record.slice(0, 18)}`)).toEqual([event]);
    expect(parseCompleteClaudeEvents(`${record}\n${record}`)).toEqual([event]);
    expect(parseCompleteClaudeEvents(`${record}\n${record}\n`)).toEqual([event, event]);
  });

  it("still rejects malformed records that have a terminating newline", () => {
    expect(() => parseCompleteClaudeEvents('{"event":"send\n')).toThrow(SyntaxError);
  });
});

// These tests start real disposable connector/daemon processes with offline providers.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("outbound production composition", () => {
  it("pairs through HTTP, serves Files and terminals, preserves processes across reconnects, and revokes/reapproves access", async () => {
    const fixture = await OutboundFixture.create();
    cleanups.push(() => fixture.close());
    await fixture.startMain();
    fixture.startConnector();
    await fixture.waitFor(async () => (await fixture.pairings()).registrations.length === 1);
    const pending = (await fixture.pairings()).registrations[0]!;
    const identity = JSON.parse(await readFile(path.join(fixture.hostHome, "connector", "identity.json"), "utf8")) as { credential: string };
    expect((await fetch(`${fixture.url}/api/application/snapshot`)).status).toBe(401);
    expect((await fetch(`${fixture.url}/api/configuration`, { headers: { Authorization: `Bearer ${identity.credential}` } })).status).toBe(403);
    const impostor = new WebSocket(fixture.url.replace("http:", "ws:") + OUTBOUND_CONTROL_PATH, OUTBOUND_CONTROL_PROTOCOL, { headers: { Authorization: `Bearer ${identity.credential}` } });
    await once(impostor, "open");
    const impostorClosed = once(impostor, "close");
    impostor.send(JSON.stringify({ type: "hello", protocolVersion: 1, connectorId: randomUUID(), registrationAttemptId: randomUUID(), metadata: { hostname: "wrong", platform: process.platform, architecture: process.arch, account: "fixture", connectorVersion: "test" } }));
    expect((await impostorClosed)[1].toString()).toBe("outbound_authenticated_connector_mismatch");
    expect(pending).toMatchObject({ state: "pending", connected: true });
    expect((await fixture.configuration()).configuration.executionEnvironments).toHaveLength(0);
    expect(await lstat(path.join(fixture.hostHome, ".local/state/sedes/sidecar")).catch(() => undefined)).toBeUndefined();
    const forbidden = await fixture.request("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: pending.connectorId, project: { kind: "new", name: "workspace" } });
    expect(forbidden.status).not.toBe(200);
    expect(await rejectUnissuedRuntime(fixture.url, identity.credential)).toBe(true);

    const before = await fixture.configuration();
    const accepted = acceptHostRegistrationResultSchema.parse(await fixture.json("/api/host-registrations/accept", "POST", {
      mutationId: randomUUID(), registrationId: pending.id, expectedRegistrationRevision: pending.revision,
      expectedConfigurationRevision: before.revision, label: "Outbound production host", workspaceRoots: [fixture.workspace],
      operations: { kind: "sidecar", enabledCapabilities: ["directory_browser", "workspace_files", "workspace_tools", "workspace_context", "workspace_skills", "composer_attachments", "agent_tools_cli", "interactive_terminal"] },
    }));
    fixture.environmentId = accepted.pairing.executionEnvironmentId;
    await fixture.waitFor(async () => { try { await fixture.readBinding(); return true; } catch { return false; } });
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.some(environment => environment.id === fixture.environmentId && environment.available));
    await fixture.readBinding();
    const original = await fixture.serviceStatus();
    expect(original?.state).toBe("ready");
    const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId, project: { kind: "new", name: "workspace" } }) as { id: string };
    const fileUrl = `/api/workspaces/${workspace.id}/files`;
    const listed = workspaceFileListResultSchema.parse(await fixture.json(`${fileUrl}?rootId=primary`));
    expect(JSON.stringify(listed)).toContain("example.txt");
    const first = workspaceFileContentResultSchema.parse(await fixture.json(`${fileUrl}/content?rootId=primary&path=example.txt`));
    expect(first).toMatchObject({ availability: "available", content: "before\n" });
    if (first.availability !== "available" || !("revision" in first)) throw new Error("fixture_file_not_readable");
    const saved = workspaceFileWriteResultSchema.parse(await fixture.json(`${fileUrl}/content`, "PUT", {
      rootId: "primary", path: "example.txt", content: "after\n", expectedRevision: first.revision,
    }));
    expect(saved.availability).toBe("available");
    if (saved.availability !== "available") throw new Error("fixture_write_unavailable");
    expect(await readFile(path.join(fixture.workspace, "example.txt"), "utf8")).toBe("after\n");
    const downloaded = await fixture.request(`${fileUrl}/download?rootId=primary&path=example.txt&expectedRevision=${encodeURIComponent(saved.revision)}`);
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe("after\n");

    const browsing = await fixture.json(`/api/execution-environments/${fixture.environmentId}/directories/browse`, "POST", { location: { kind: "directory", path: fixture.workspace } });
    expect(JSON.stringify(browsing)).toContain(fixture.workspace);
    const roots = await fixture.json(`/api/workspaces/${workspace.id}/file-roots`, "POST", { mutationId: randomUUID(), path: path.join(fixture.workspace, "extra"), displayLabel: "Extra" }) as { root: { rootId: string; revision: number } };
    expect(await fixture.json(`${fileUrl}/content?rootId=${roots.root.rootId}&path=nested.txt`)).toMatchObject({ availability: "available", content: "supplemental\n" });
    await fixture.json(`/api/workspaces/${workspace.id}/file-roots/${roots.root.rootId}`, "DELETE", { mutationId: randomUUID(), expectedRevision: roots.root.revision });
    expect(JSON.stringify(await fixture.json(`${fileUrl}/status`))).toContain("example.txt");

    const targetId = await fixture.addCodexBackend();
    await fixture.waitFor(async () => (await fixture.snapshot()).accountUsages.length === 1);
    expect((await fixture.snapshot()).accountUsages).toEqual([
      expect.objectContaining({
        backendInstanceId: "outbound-codex-backend",
        executionEnvironmentId: fixture.environmentId,
        accountId: "account-1",
        plan: "Pro Max",
        windows: [{ scope: { kind: "account" }, remainingPercent: 28, durationMinutes: 10_080, resetsAt: 1_800_000_000_000 }],
      }),
    ]);
    const created = await fixture.json("/api/threads", "POST", { workspaceId: workspace.id, title: "Outbound terminal fixture", executionWorkspace: { kind: "direct" }, configuration: { kind: "custom", targetId } }) as { threadId: string };
    const terminal = terminalMutationResultSchema.parse(await fixture.json(`/api/threads/${created.threadId}/terminals`, "POST", { mutationId: randomUUID(), displayName: "Retained shell", rows: 24, columns: 80 })).terminal!;
    fixture.terminalIds.push(terminal.terminalId);
    expect(terminal.lifecycle).toBe("running");
    let viewer = await TerminalViewer.open(fixture, terminal);
    await viewer.command("printf 'OUTBOUND_PID=%s\\n' \"$$\"\n");
    await fixture.waitFor(async () => /OUTBOUND_PID=[0-9]+/.test(viewer.output));
    const shellPid = /OUTBOUND_PID=([0-9]+)/.exec(viewer.output)![1]!;
    const attached = await fixture.serviceStatus();
    for (const connectionCompression of [false, true]) {
      const beforePolicy = await fixture.configuration();
      const configured = beforePolicy.configuration.executionEnvironments.find(environment => environment.id === fixture.environmentId)!;
      if (configured.kind !== "outbound") throw new Error("Expected outbound fixture");
      configured.connectionCompression = connectionCompression;
      const afterPolicy = configurationSnapshotSchema.parse(await fixture.json("/api/configuration", "PUT", {
        mutationId: randomUUID(), expectedRevision: beforePolicy.revision, configuration: beforePolicy.configuration,
      }));
      expect(afterPolicy.runtimes.find(runtime => runtime.resourceId === fixture.environmentId)?.effects).toContainEqual(
        expect.objectContaining({ component: "connection_compression", state: "next_attachment", desiredRevision: afterPolicy.revision }));
      expect(afterPolicy.runtimes.filter(runtime => runtime.resourceKind === "backend"))
        .toEqual(beforePolicy.runtimes.filter(runtime => runtime.resourceKind === "backend"));
      expect(await fixture.serviceStatus()).toMatchObject({ serviceIncarnation: attached!.serviceIncarnation, controllerEpoch: attached!.controllerEpoch });
      await viewer.command(`printf 'COMPRESSION_${connectionCompression}=%s\\n' "$$"\n`);
      await fixture.waitFor(async () => viewer.output.includes(`COMPRESSION_${connectionCompression}=${shellPid}`));
    }
    await viewer.close();

    const attachmentId = randomUUID();
    const csrf = normalizedApplicationSessionSchema.parse(await fixture.json("/api/application/session")).csrfToken;
    const upload = await fetch(`${fixture.url}/api/threads/${created.threadId}/composer-attachments/${attachmentId}?fileName=fixture.txt`, { method: "PUT", headers: { Authorization: `Bearer ${fixture.credential}`, "X-CSRF-Token": csrf, "Content-Type": "application/octet-stream" }, body: "outbound attachment" });
    expect(upload.status, await upload.text()).toBe(201);
    await fixture.json(`/api/threads/${created.threadId}/draft`, "PUT", { text: "", contextExcerpts: [], attachmentIds: [attachmentId], taskReferenceIds: [], expectedRevision: 0 });
    const attachment = await fixture.request(`/api/threads/${created.threadId}/composer-attachments/${attachmentId}/content`);
    expect(attachment.status).toBe(200);
    expect(await attachment.text()).toBe("outbound attachment");

    await fixture.stopConnector();
    await fixture.waitFor(async () => !(await fixture.pairings()).pairings[0]!.connected);
    await fixture.waitFor(async () => !(await fixture.snapshot()).environments.find(environment => environment.id === fixture.environmentId)?.available);
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);
    const offline = workspaceFileContentResultSchema.parse(await fixture.json(`${fileUrl}/content?rootId=primary&path=example.txt`));
    expect(offline.availability).toBe("unavailable");
    fixture.startConnector();
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.find(environment => environment.id === fixture.environmentId)?.available === true);
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);
    expect((await fixture.pairings()).registrations).toHaveLength(1);
    viewer = await TerminalViewer.open(fixture, terminal);
    await viewer.command("printf 'RECONNECTED_PID=%s\\n' \"$$\"\n");
    await fixture.waitFor(async () => viewer.output.includes(`RECONNECTED_PID=${shellPid}`));
    await viewer.close();

    await fixture.stopMain();
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);
    await fixture.startMain();
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.find(environment => environment.id === fixture.environmentId)?.available === true);
    expect((await fixture.pairings()).pairings[0]!.id).toBe(accepted.pairing.id);
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);
    expect(await fixture.json(`${fileUrl}/content?rootId=primary&path=example.txt`)).toMatchObject({ availability: "available", content: "after\n" });


    const restored = terminalResourceSchema.parse(await fixture.json(`/api/terminals/${terminal.terminalId}`));
    expect(restored.incarnationId).toBe(terminal.incarnationId);
    viewer = await TerminalViewer.open(fixture, restored);
    await viewer.command("printf 'MAIN_RESTART_PID=%s\\n' \"$$\"\n");
    await fixture.waitFor(async () => viewer.output.includes(`MAIN_RESTART_PID=${shellPid}`));
    await viewer.close();
    await fixture.json(`/api/terminals/${terminal.terminalId}/actions/end`, "POST", { mutationId: randomUUID(), expectedRevision: restored.lifecycleRevision });
    expect(fixture.codex?.requests.filter(request => request.method === "initialize")).toHaveLength(1);
    expect(fixture.codex?.errors).toEqual([]);
    expect(fixture.codex?.requests.some(request => request.method === "turn/start")).toBe(false);

    const activePairing = (await fixture.pairings()).pairings[0]!;
    const revoke = vi.spyOn(HostPairingRepository.prototype, "revoke");
    const refresh = vi.spyOn(OutboundConnectionRegistry.prototype, "refresh");
    const cancelEnvironment = vi.spyOn(ViewedImageCaptureService.prototype, "cancelEnvironment");
    cleanups.push(async () => { revoke.mockRestore(); refresh.mockRestore(); cancelEnvironment.mockRestore(); });
    await fixture.json("/api/host-pairings/revoke", "POST", { mutationId: randomUUID(), pairingId: activePairing.id,
      expectedPairingRevision: activePairing.revision, expectedConfigurationRevision: (await fixture.configuration()).revision });
    // Viewed-image captures are fenced in the revoke commit, before carriers are refreshed.
    const revokedAt = revoke.mock.invocationCallOrder[0]!;
    const fencedAt = cancelEnvironment.mock.invocationCallOrder.find((order, index) =>
      order > revokedAt && cancelEnvironment.mock.calls[index]![1] === fixture.environmentId);
    expect(fencedAt).toBeLessThan(refresh.mock.invocationCallOrder.find(order => order > revokedAt)!);
    await fixture.waitFor(async () => (await fixture.pairings()).pairings[0]!.state === "revoked" && !(await fixture.pairings()).pairings[0]!.connected);
    await fixture.waitFor(async () => !(await fixture.snapshot()).environments.find(environment => environment.id === fixture.environmentId)?.available);
    const revoked = workspaceFileContentResultSchema.parse(await fixture.json(`${fileUrl}/content?rootId=primary&path=example.txt`));
    expect(revoked.availability).toBe("unavailable");
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);

    await fixture.stopConnector();
    const revokedPairing = (await fixture.pairings()).pairings[0]!;
    await fixture.json("/api/host-pairings/reapprove", "POST", { mutationId: randomUUID(), pairingId: revokedPairing.id, expectedPairingRevision: revokedPairing.revision, expectedConfigurationRevision: (await fixture.configuration()).revision });
    expect(fixture.authentication.authenticate(identity.credential)).toBeUndefined();
    const copiedIdentityPairing = fixture.authentication.createPairing({ kind: "sidecar" });
    const copiedIdentity = await fetch(`${fixture.url}/api/auth/pair`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: copiedIdentityPairing.token, kind: "sidecar", connectorId: pending.connectorId, clientName: "Copied public identity" }) });
    expect(copiedIdentity.status).toBe(401);
    fixture.startConnector(true);
    await fixture.waitFor(async () => (await fixture.snapshot()).environments.some(environment => environment.id === fixture.environmentId && environment.available));
    expect((await fixture.pairings()).pairings[0]!.executionEnvironmentId).toBe(fixture.environmentId);
    expect((await fixture.serviceStatus())?.serviceIncarnation).toBe(original!.serviceIncarnation);
    expect(await fixture.json(`${fileUrl}/content?rootId=primary&path=example.txt`)).toMatchObject({ availability: "available", content: "after\n" });
    const closeQuota = vi.spyOn(CodexAccountUsageSource.prototype, "close");
    const stopActors = vi.spyOn(ThreadRuntimeCoordinator.prototype, "runWithRuntimesStopped");
    cleanups.push(async () => { closeQuota.mockRestore(); stopActors.mockRestore(); });
    await fixture.stopBackend();
    // Independent polling is cancelled before actor cleanup can await remote
    // shutdown, while transport retirement retains its existing order.
    expect(closeQuota.mock.invocationCallOrder[0]).toBeLessThan(stopActors.mock.invocationCallOrder[0]!);
    const retiredBackend = await fixture.configuration();
    await fixture.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: retiredBackend.revision, configuration: { ...retiredBackend.configuration, backends: [], targets: [], defaultTargetId: null } });
    const reapproved = (await fixture.pairings()).pairings[0]!;
    await fixture.json("/api/host-pairings/revoke", "POST", { mutationId: randomUUID(), pairingId: reapproved.id, expectedPairingRevision: reapproved.revision, expectedConfigurationRevision: (await fixture.configuration()).revision });
    await fixture.waitFor(async () => !(await fixture.pairings()).pairings[0]!.connected);
    const removal = await fixture.configuration();
    await fixture.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: removal.revision, configuration: { ...removal.configuration, executionEnvironments: [], backends: [], targets: [], defaultTargetId: null } });
    await fixture.waitFor(async () => (await fixture.configuration()).runtimes.every(runtime => runtime.resourceId !== fixture.environmentId));
    expect((await fixture.configuration()).configuration.executionEnvironments).toHaveLength(0);
    expect((await fixture.pairings()).pairings[0]!.state).toBe("revoked");
  }, 120_000);

  for (const carrier of ["outbound", "ssh"] as const) {
    it.skipIf(carrier === "ssh" && !productionOpenSshAvailable)(`adds Claude during a streaming Codex turn and a live terminal over ${carrier}`, async () => {
      const fixture = await OutboundFixture.create("offline");
      cleanups.push(() => fixture.close());
      await fixture.startBusyHost(carrier);
      const codexTarget = await fixture.addCodexBackend();
      const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId,
        project: { kind: "new", name: "Live settings" } }) as { id: string };
      const codexThread = await fixture.submit(workspace.id, codexTarget, "Hold this Codex turn during settings apply.");
      await fixture.waitFor(async () => (await fixture.thread(codexThread)).runState === "running");
      fixture.codex!.appendOutput("Before settings update.");
      await fixture.waitFor(async () => JSON.stringify((await fixture.thread(codexThread)).itemsById).includes("Before settings update."));

      const terminal = terminalMutationResultSchema.parse(await fixture.json(`/api/threads/${codexThread}/terminals`, "POST", {
        mutationId: randomUUID(), displayName: "Settings continuity", rows: 24, columns: 80,
      })).terminal!;
      fixture.terminalIds.push(terminal.terminalId);
      const viewer = await TerminalViewer.open(fixture, terminal);
      await viewer.command(`printf 'BEFORE_PID=%s\\n' "$$"\n`);
      await fixture.waitFor(async () => /BEFORE_PID=\d+/.test(viewer.output));
      const shellPid = /BEFORE_PID=(\d+)/.exec(viewer.output)![1]!;
      const attached = await fixture.serviceStatus();
      expect(attached).toMatchObject({ state: "ready", attached: true });
      const descriptor = persistentSidecarPaths(fixture.hostHome, process.getuid!(), fixture.serviceScope!).descriptorPath;
      const originalProcess = JSON.parse(await readFile(descriptor, "utf8")).process;
      const providerId = attached!.resources.find(resource => resource.kind === "provider" && resource.state === "active")?.resourceId;
      expect(providerId).toBeTruthy();
      const before = await fixture.configuration();
      const impact = configurationLifecycleImpactSchema.parse(await fixture.json("/api/configuration/lifecycle/impact", "POST", {
        resourceKind: "backend", resourceId: "outbound-codex-backend", action: "stop", expectedRevision: before.revision,
      }));
      expect(impact.incarnation).toBe(providerId);
      const remove = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, "remove");
      cleanups.push(async () => { remove.mockRestore(); });
      const files = `/api/workspaces/${workspace.id}/files/content?rootId=primary&path=example.txt`;
      expect(await fixture.json(files)).toMatchObject({ availability: "unavailable" });
      const newTarget = await fixture.addClaudeBackend();
      const claudeThread = await fixture.submit(workspace.id, newTarget, "Confirm that the new backend is ready.");
      await fixture.waitFor(async () => JSON.stringify((await fixture.thread(claudeThread)).itemsById).includes("Offline outbound Claude response."));
      const backendId = (await fixture.snapshot()).executionTargets.find(target => target.id === newTarget)!.backendInstanceId;
      const readQuota = async () => (await fixture.snapshot()).accountUsages.find(usage => usage.backendInstanceId === backendId);
      await fixture.waitFor(async () => (await readQuota()) !== undefined);
      const quota = (await readQuota())!;
      expect(quota).toMatchObject({
        executionEnvironmentId: fixture.environmentId, eligibleThreadIds: [claudeThread], windows: [
          { scope: { kind: "account" }, remainingPercent: 47 },
          { scope: { kind: "model", label: "Fable" }, remainingPercent: 35 },
        ],
      });
      expect((await fixture.claudeEvents()).filter(event => event.event === "send")).toHaveLength(1);
      const nextClaudeThread = await fixture.submit(workspace.id, newTarget, "Verify quota on the next Claude thread.");
      await fixture.waitFor(async () => (await readQuota())?.eligibleThreadIds?.includes(nextClaudeThread) === true);
      expect(await readQuota()).toEqual({ ...quota, eligibleThreadIds: expect.arrayContaining([claudeThread, nextClaudeThread]) });
      expect((await fixture.claudeEvents()).filter(event => event.event === "account_usage")).toHaveLength(1);
      const secondTarget = await fixture.addCodexBackend("second-codex");
      const second = await fixture.json("/api/threads", "POST", { workspaceId: workspace.id, title: "Second Codex", executionWorkspace: { kind: "direct" },
        configuration: { kind: "custom", targetId: secondTarget } }) as { threadId: string };
      expect((await fixture.thread(second.threadId)).thread.targetId).toBe(secondTarget);
      const document = await fixture.configuration();
      const existing = document.configuration.targets.find(target => target.id === "outbound-codex")!;
      const host = document.configuration.executionEnvironments.find(environment => environment.id === fixture.environmentId)!;
      if (host.kind === "local" || host.operations.kind !== "sidecar") throw new Error("expected_remote_sidecar");
      host.operations.enabledCapabilities.push("workspace_files");
      document.configuration.targets.push({ ...existing, id: "named-codex", label: "Named Codex connection" });
      await fixture.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: document.revision, configuration: document.configuration });
      await fixture.waitFor(async () => (await fixture.snapshot()).executionTargets.some(target => target.label.text === "Named Codex connection" && target.available));
      await fixture.waitFor(async () => workspaceFileContentResultSchema.parse(await fixture.json(files)).availability === "available");
      expect(await fixture.json(files)).toMatchObject({ availability: "available", content: "before\n" });
      expect((await fixture.thread(claudeThread)).agentTools.runtimeAvailability.availability).toBe("unavailable");
      const tools = await fixture.configuration();
      const toolHost = tools.configuration.executionEnvironments.find(environment => environment.id === fixture.environmentId)!;
      if (toolHost.kind === "local" || toolHost.operations.kind !== "sidecar") throw new Error("expected_remote_sidecar");
      toolHost.operations.enabledCapabilities.push("agent_tools_cli");
      await fixture.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: tools.revision, configuration: tools.configuration });
      await fixture.waitFor(async () => (await fixture.configuration()).runtimes.some(runtime => runtime.resourceId === "outbound-claude-backend"
        && runtime.effects?.some(effect => effect.subjectId === "route:outbound-claude-backend" && effect.state === "applied")));
      await fixture.waitFor(async () => (await fixture.thread(claudeThread)).agentTools.runtimeAvailability.availability === "available");
      expect((await fixture.thread(codexThread)).runState).toBe("running");
      expect(await fixture.serviceStatus()).toMatchObject({
        serviceIncarnation: attached!.serviceIncarnation, controllerEpoch: attached!.controllerEpoch, attached: true, attachmentMode: "normal",
      });
      expect(JSON.parse(await readFile(descriptor, "utf8")).process).toEqual(originalProcess);
      expect((await fixture.serviceStatus())?.resources).toContainEqual(expect.objectContaining({ kind: "provider", resourceId: providerId, state: "active" }));
      expect((await fixture.configuration()).runtimes.find(runtime => runtime.resourceId === "outbound-codex-backend"))
        .toMatchObject({ incarnation: providerId, connectionState: "connected" });
      expect(remove).not.toHaveBeenCalled();
      await viewer.command(`printf 'AFTER_PID=%s\\n' "$$"\n`);
      await fixture.waitFor(async () => viewer.output.includes(`AFTER_PID=${shellPid}`));
      const output = viewer.frames.filter(frame => frame.type === "output").map(frame => frame.seq);
      expect(output).toEqual([...new Set(output)].sort((a, b) => a - b));
      fixture.codex!.appendOutput("After settings update.");
      fixture.codex!.completeTurn();
      await fixture.waitFor(async () => (await fixture.thread(codexThread)).runState === "idle");
      const history = await fixture.thread(codexThread);
      const messages = history.orderedTurnIds.flatMap(id => history.turnsById[id]!.orderedItemIds)
        .map(id => history.itemsById[id]!).filter(item => item.kind === "assistant_message");
      expect(messages.map(message => message.markdown.text)).toEqual(["Before settings update.", "After settings update."]);
      expect(fixture.codex!.requests.filter(request => request.method === "initialize")).toHaveLength(1);
      expect(fixture.codex!.requests.filter(request => request.method === "turn/start")).toHaveLength(1);
      expect(fixture.codex!.errors).toEqual([]);
      expect(fixture.threadStreamErrors).toEqual([]);
      await viewer.close();
    }, 120_000);
  }

  it.skipIf(process.env.SEDES_LIVE_EXECUTION_SETTINGS !== "1" || !productionOpenSshAvailable)(
    "adds the first Claude backend while authenticated Luna streams over disposable SSH", async () => {
      const socket = process.env.SEDES_REAL_CODEX_UDS_SOCKET;
      expect(process.env.SEDES_REAL_CODEX_UDS_MODEL).toBe("gpt-5.6-luna");
      if (!socket || !path.isAbsolute(socket) || path.resolve(socket) !== socket) throw new Error("live_settings_socket_invalid");
      const existing = await stat(socket, { bigint: true });
      expect(existing.isSocket()).toBe(true);
      expect(existing.mode & 0o777n).toBe(0o600n);
      const executablePath = process.env.SEDES_REAL_CLAUDE_EXECUTABLE;
      if (!executablePath || !path.isAbsolute(executablePath)) throw new Error("live_settings_claude_executable_required");
      const configDirectory = process.env.SEDES_REAL_CLAUDE_CONFIG_DIRECTORY ?? path.join(homedir(), ".claude");
      if (!path.isAbsolute(configDirectory)) throw new Error("live_settings_claude_config_directory_invalid");
      const fixture = await OutboundFixture.create("live");
      cleanups.push(() => fixture.close());
      await fixture.startBusyHost("ssh");
      const target = await fixture.addCodexBackend("live-luna", socket);
      const service = await fixture.serviceStatus();
      const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId,
        project: { kind: "new", name: "Live settings canary" } }) as { id: string };
      const marker = `LIVE_SETTINGS_${randomUUID().replaceAll("-", "")}`;
      const threadId = await fixture.submit(workspace.id, target,
        `Write 192 numbered lines. Each line must include ${marker} and its line number. End with ${marker}_DONE. Do not use tools.`, "luna");
      await fixture.waitFor(async () => {
        const thread = await fixture.thread(threadId);
        return thread.runState === "running" && Object.values(thread.itemsById).some(item => item.kind === "assistant_message" && item.markdown.text.includes(marker));
      }, 50, 120_000);
      const claudeTarget = await fixture.addClaudeBackend({ executablePath: await realpath(executablePath), configDirectory: await realpath(configDirectory) });
      const claudeThread = await fixture.submit(workspace.id, claudeTarget, `Reply with exactly ${marker}_CLAUDE. Use no tools.`, "haiku");
      await fixture.waitFor(async () => {
        const thread = await fixture.thread(claudeThread);
        return thread.runState === "idle" && Object.values(thread.itemsById).some(item => item.kind === "assistant_message" && item.markdown.text.includes(`${marker}_CLAUDE`));
      }, 150, 120_000);
      expect((await fixture.thread(threadId)).runState).toBe("running");
      await fixture.waitFor(async () => (await fixture.thread(threadId)).runState === "idle", 300, 180_000);
      const history = await fixture.thread(threadId);
      expect(Object.values(history.itemsById).some(item => item.kind === "assistant_message" && item.markdown.text.includes(`${marker}_DONE`))).toBe(true);
      expect(await fixture.serviceStatus()).toMatchObject({ serviceIncarnation: service!.serviceIncarnation, controllerEpoch: service!.controllerEpoch });
      expect((await stat(socket, { bigint: true })).ino).toBe(existing.ino);
    }, 360_000);
});
