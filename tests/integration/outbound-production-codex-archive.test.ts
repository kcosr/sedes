import { resetReservedSteer } from "../support/codex-reset-steer-fixture.js";
import { productionOpenSshAvailable } from "../support/production-carrier-fixture.js";
import Database from "better-sqlite3";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ThreadArchiveObligationRepository } from "../../src/server/db/repositories/thread-archive-obligation-repository.js";
import { ThreadNativeArchiveService } from "../../src/server/domain/thread-native-archive-service.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { CodexRemoteRuntimeSupervisor } from "../../src/server/backends/codex/runtime/codex-remote-runtime-supervisor.js";
import { CodexRuntimeReceiptStore } from "../../src/server/backends/codex/runtime/codex-runtime-receipt-store.js";
import { CodexRuntimeClient } from "../../src/server/backends/codex/runtime/codex-runtime-client.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { CodexDaemonSupervisor } from "../../src/server/backends/codex/codex-daemon-supervisor.js";
import { UnixWebSocketTransportFactory } from "../../src/server/backends/codex/transport/unix-websocket-transport.js";
import { LocalEnvironmentChannelProvider } from "../../src/server/execution/local-environment-channel.js";
import { codexThreadReadMethod, codexThreadResumeMethod, codexThreadUnsubscribeMethod } from "../../src/server/backends/codex/codex-c1-protocol.js";
import { codexTurnStartMethod } from "../../src/server/backends/codex/codex-c2-protocol.js";
import { isCodexThreadArchived } from "../../src/server/backends/codex/codex-native-archive.js";
import { codexThreadGoalGetMethod } from "../../src/server/backends/codex/codex-goal-protocol.js";
import { CodexSidecarRuntimeConnection } from "../../src/server/backends/codex/runtime/codex-sidecar-runtime.js";
import { SidecarClientSession } from "../../src/server/sidecar/sidecar-client-session.js";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanups, OutboundFixture, runOutboundCleanups } from "../support/outbound-production-fixture.js";

afterEach(runOutboundCleanups, 60_000);

// These tests start real disposable connector/daemon processes with offline providers.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("outbound production composition", () => {
  it.skipIf(process.env.SEDES_REAL_CODEX_SSH_ARCHIVE !== "1" || !productionOpenSshAvailable)(
    "refuses a native running turn and archives its cold thread from the sidebar over authenticated SSH", async () => {
      const socket = process.env.SEDES_REAL_CODEX_UDS_SOCKET;
      const goals = process.env.SEDES_REAL_CODEX_ARCHIVE_GOALS;
      expect(process.env.SEDES_REAL_CODEX_UDS_MODEL).toBe("gpt-5.6-luna");
      expect(["enabled", "disabled"]).toContain(goals);
      if (!socket || !path.isAbsolute(socket) || path.resolve(socket) !== socket) throw new Error("live_archive_socket_invalid");
      const identity = await stat(socket, { bigint: true });
      expect(identity.isSocket() && (identity.mode & 0o777n) === 0o600n).toBe(true);
      const fixture = await OutboundFixture.create();
      cleanups.push(() => fixture.close());
      await fixture.startBusyHost("ssh");
      const target = await fixture.addCodexBackend("archive-luna", socket);
      const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId,
        project: { kind: "new", name: "Archive recovery" } }) as { id: string };
      const id = await fixture.submit(workspace.id, target, "Reply exactly READY. Use no tools.", "luna");
      await fixture.waitFor(async () => (await fixture.thread(id)).runState === "idle", 200, 120_000);
      const database = new Database(path.join(fixture.stateDirectory, "overlay.sqlite"), { readonly: true });
      const scope = new SingleUserIdentityProvider(database).getScope();
      const binding = new ConversationBindingRepository(database).getBinding(scope, id)!;
      const inventory = new InventoryRepository(database);
      const native = binding.backendConversationId;
      const runtimeScope = { ...scope, backendInstanceId: binding.backendInstanceId, executionEnvironmentId: binding.executionEnvironmentId };
      const channels = new LocalEnvironmentChannelProvider({ scope, executionEnvironmentId: runtimeScope.executionEnvironmentId });
      const observer = new CodexDaemonSupervisor({ scope: runtimeScope, transportFactory: new UnixWebSocketTransportFactory({
        scope: runtimeScope, channels, socketPath: socket,
      }) });
      const options = { timeoutMilliseconds: 15_000 };
      const marker = `COLD_ARCHIVE_${randomUUID().replaceAll("-", "")}`;
      try {
        await fixture.stopMain();
        await observer.start();
        const resumed = await observer.client.request(codexThreadResumeMethod, { threadId: native, excludeTurns: true }, options);
        expect(resumed.thread.id).toBe(native);
        expect(resumed.thread.cwd).toBe(fixture.workspace);
        const goal = observer.client.request(codexThreadGoalGetMethod, { threadId: native }, options);
        if (goals === "disabled") await expect(goal).rejects.toMatchObject({ code: -32600, method: "thread/goal/get", message: "goals feature is disabled" });
        else await expect(goal).resolves.toEqual({ goal: null });
        await observer.client.request(codexTurnStartMethod, { threadId: native, clientUserMessageId: randomUUID(), model: "gpt-5.6-luna",
          effort: "low", approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false },
          input: [{ type: "text", text: `Print 150 numbered lines including ${marker}. Use no tools.`, text_elements: [] }] }, options);
        await fixture.startMain();
        const prepare = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "prepareThreadArchive");
        const recovery = vi.spyOn(SidecarClientSession.prototype, "recoveryView");
        try {
          const read = () => observer.client.request(codexThreadReadMethod, { threadId: native, includeTurns: false }, options);
          await fixture.waitFor(async () => (await fixture.snapshot()).executionTargets.some(row => row.id === target && row.available));
          expect((await read()).thread.status.type).toBe("active");
          const refused = await fixture.archiveFromSidebar(id);
          const refusal = await refused.json();
          expect(refused.status, JSON.stringify(refusal)).toBe(400);
          expect(refusal).toMatchObject({ error: { code: "invalid_transition", message: expect.stringContaining("active work") } });
          expect(inventory.getInventory(scope, id).inventoryState).toBe("active");
          expect((await read()).thread.status.type).toBe("active");
          await fixture.waitFor(async () => (await read()).thread.status.type === "idle", 300, 180_000);
          await observer.client.request(codexThreadUnsubscribeMethod, { threadId: native }, options);
          const archive = await fixture.archiveFromSidebar(id);
          const receipt = await archive.json();
          expect(archive.status, JSON.stringify(receipt)).toBe(200);
          expect(receipt).toEqual({ archivedThreadIds: [id] });
          expect(inventory.getInventory(scope, id).inventoryState).toBe("archived");
          await fixture.waitFor(async () => isCodexThreadArchived((await read()).thread), 200, 15_000);
          expect(prepare.mock.calls.filter(([, params]) => params.threadId === native)).toHaveLength(2);
          expect(recovery).toHaveBeenCalled();
          expect((await stat(socket, { bigint: true })).ino).toBe(identity.ino);
        } finally { prepare.mockRestore(); recovery.mockRestore(); }
      } finally { database.close(); await observer.close(); channels.close(); }
    }, 360_000);

  it("archives a cold remote Codex thread through sidebar inventory and keeps an active native goal visible", async () => {
    const fixture = await OutboundFixture.create();
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound");
    const target = await fixture.addCodexBackend();
    const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId,
      project: { kind: "new", name: "Archive recovery" } }) as { id: string };
    const codex = fixture.codex!;
    const summary = async (id: string) => (await fixture.snapshot()).threads.find(thread => thread.id === id);
    const complete = async (title: string) => {
      const id = await fixture.submit(workspace.id, target, title);
      codex.completeTurn();
      await fixture.waitFor(async () => (await summary(id))?.runState === "idle");
      return id;
    };
    const busyId = await complete("Continue a goal in Codex");
    const idleId = await complete("Archive from the sidebar");
    await fixture.stopMain();
    // Leave the final submission's real receipts in their pre-reconnect state.
    // The ordinary runtime can catch up after the archive commits. The HTTP
    // request must first verify the native thread and its own SQLite evidence.
    let resumeNormal!: () => void;
    const reconnect = new Promise<void>(resolve => { resumeNormal = resolve; });
    const start = CodexRuntimeClient.prototype.start;
    const normal = vi.spyOn(CodexRuntimeClient.prototype, "start").mockImplementation(async function(this: CodexRuntimeClient) {
      await reconnect;
      return start.call(this);
    });
    cleanups.push(async () => { resumeNormal(); normal.mockRestore(); });
    await fixture.startMain();
    await fixture.waitFor(async () => (await fixture.snapshot()).executionTargets.some(row => row.id === target && row.available));

    const database = new Database(path.join(fixture.stateDirectory, "overlay.sqlite"), { readonly: true });
    try {
      const scope = new SingleUserIdentityProvider(database).getScope();
      const bindings = new ConversationBindingRepository(database);
      const inventory = new InventoryRepository(database);
      const obligations = new ThreadArchiveObligationRepository(database);
      const idleNative = bindings.getBinding(scope, idleId)!.backendConversationId;
      const busyNative = bindings.getBinding(scope, busyId)!.backendConversationId;
      const recorded = database.prepare(`SELECT kind FROM codex_runtime_receipts
        WHERE tenant_id = ? AND principal_id = ? AND application_thread_id = ?
          AND state = 'recorded' AND json_extract(outcome_json, '$.status') = 'completed' ORDER BY kind`);
      const idleReceipts = () => recorded.all(scope.tenantId, scope.principalId, idleId);
      expect(idleReceipts()).toEqual([{ kind: "create" }, { kind: "start" }]);
      let receiptsAtCommit: unknown[] | undefined;
      const nativeArchive = ThreadNativeArchiveService.prototype.archive;
      const postcommit = vi.spyOn(ThreadNativeArchiveService.prototype, "archive").mockImplementation(function(this: ThreadNativeArchiveService, requestScope, ids) {
        if (ids.includes(idleId)) {
          receiptsAtCommit = idleReceipts();
          resumeNormal();
        }
        return nativeArchive.call(this, requestScope, ids);
      });
      cleanups.push(async () => { postcommit.mockRestore(); });
      codex.activeGoalThreadId = busyNative;
      const offset = codex.requests.length;
      const success = await fixture.archiveFromSidebar(idleId);
      const receipt = await success.json();
      expect(success.status, JSON.stringify(receipt)).toBe(200);
      expect(receipt).toEqual({ archivedThreadIds: [idleId] });
      expect(receiptsAtCommit).toEqual([]);
      expect(inventory.getInventory(scope, idleId).inventoryState).toBe("archived");
      expect(obligations.read(scope, idleId)).toBeUndefined();

      const rejected = await fixture.archiveFromSidebar(busyId);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "invalid_transition", message: expect.stringContaining("active work") } });
      expect(inventory.getInventory(scope, busyId).inventoryState).toBe("active");
      expect(obligations.read(scope, busyId)).toBeDefined();
      const probes = codex.requests.slice(offset);
      for (const threadId of [idleNative, busyNative]) {
        expect(probes).toContainEqual(expect.objectContaining({ method: "thread/goal/get", params: { threadId } }));
        expect(probes).not.toContainEqual(expect.objectContaining({ method: "thread/resume", params: expect.objectContaining({ threadId }) }));
      }
      expect(probes).toContainEqual(expect.objectContaining({ method: "thread/archive", params: { threadId: idleNative } }));
      expect(probes).not.toContainEqual(expect.objectContaining({ method: "thread/archive", params: { threadId: busyNative } }));
      // A prior failed archive left a durable observation. An idle provider
      // on the next attempt clears it through the same sidebar request.
      delete codex.activeGoalThreadId;
      const recovered = await fixture.archiveFromSidebar(busyId);
      const recoveredReceipt = await recovered.json();
      expect(recovered.status, JSON.stringify(recoveredReceipt)).toBe(200);
      expect(recoveredReceipt).toEqual({ archivedThreadIds: [busyId] });
      expect(inventory.getInventory(scope, busyId).inventoryState).toBe("archived");
      expect(obligations.read(scope, busyId)).toBeUndefined();
      expect(codex.errors).toEqual([]);
    } finally { database.close(); }
  }, 120_000);

  it("archives after Force reset abandoned an old reserved steer and a replacement runtime confirms release", async () => {
    const fixture = await OutboundFixture.create();
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound");
    const target = await fixture.addCodexBackend();
    const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId,
      project: { kind: "new", name: "Abandoned steer" } }) as { id: string };
    const codex = fixture.codex!;
    const complete = async (title: string) => {
      const id = await fixture.submit(workspace.id, target, title);
      codex.completeTurn();
      await fixture.waitFor(async () => (await fixture.snapshot()).threads.some(thread => thread.id === id && thread.runState === "idle"));
      return id;
    };
    const id = await complete("Archive after reset");
    const lateId = await complete("Late outcome after reset");
    await fixture.stopMain();
    const database = new Database(path.join(fixture.stateDirectory, "overlay.sqlite"));
    cleanups.push(async () => { database.close(); });
    const scope = new SingleUserIdentityProvider(database).getScope();
    const { store, authority, binding } = resetReservedSteer(database, scope, id);
    const late = resetReservedSteer(database, scope, lateId);
    const pending = store.pending(authority);
    expect(pending).toMatchObject([{ state: "reserved", outcome: null }]);
    await fixture.startMain();
    await fixture.waitFor(async () => (await fixture.snapshot()).executionTargets.some(row => row.id === target && row.available));
    const offset = codex.requests.length;
    codex.activeGoalThreadId = binding.backendConversationId;
    expect((await fixture.archiveFromSidebar(id)).status).toBe(400);
    delete codex.activeGoalThreadId;
    const response = await fixture.archiveFromSidebar(id);
    expect(await response.json()).toEqual({ archivedThreadIds: [id] });
    expect(response.status).toBe(200);
    expect(store.pending(authority)).toEqual(pending);

    // Deliver a real receipt from another connection after the final async
    // check. The check inside SQLite must roll the inventory writes back.
    const archiveThreads = InventoryRepository.prototype.archiveThreads;
    const commit = vi.spyOn(InventoryRepository.prototype, "archiveThreads").mockImplementationOnce(function(this: InventoryRepository, owner, thread, input) {
      const { operationId, method } = late.reservation;
      store.recordOutcome(late.authority, { operationId, method, status: "completed",
        receipt: { result: { turnId: "late-turn" }, generation: 1, inboundSequence: 1 } });
      return archiveThreads.call(this, owner, thread, input);
    });
    try {
      const refused = await fixture.archiveFromSidebar(lateId);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: "invalid_transition", retryable: true } });
      expect(commit).toHaveBeenCalledOnce();
      const inventory = new InventoryRepository(database);
      expect(inventory.getInventory(scope, lateId).inventoryState).toBe("active");
      expect(inventory.findArchiveThreadsReplay(scope, lateId, commit.mock.calls[0]![2])).toBeUndefined();
      expect(store.pending(late.authority)).toMatchObject([{ state: "recorded", outcome: { nativeTurnId: "late-turn" } }]);
    } finally { commit.mockRestore(); }
    expect(codex.requests.slice(offset).filter(request => ["turn/start", "turn/steer"].includes(request.method))).toEqual([]);
  }, 120_000);

  it("recovers an old Codex start only for the released thread with matching application evidence", async () => {
    const fixture = await OutboundFixture.create();
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound");
    const ensure = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "ensure");
    cleanups.push(async () => { ensure.mockRestore(); });
    const target = await fixture.addCodexBackend();
    const workspace = await fixture.json("/api/workspaces/open", "POST", { path: fixture.workspace, environmentId: fixture.environmentId,
      project: { kind: "new", name: "Historical starts" } }) as { id: string };
    const complete = async (title: string) => {
      const id = await fixture.submit(workspace.id, target, title);
      fixture.codex!.completeTurn();
      await fixture.waitFor(async () => (await fixture.snapshot()).threads.some(thread => thread.id === id && thread.runState === "idle"));
      return id;
    };
    const externalId = await complete("Archive before the replacement runtime starts");
    const registeredId = await complete("Archive after the replacement runtime starts");
    const runtimeA = await ensure.mock.results[0]!.value;
    const database = new Database(path.join(fixture.stateDirectory, "overlay.sqlite"));
    cleanups.push(async () => { database.close(); });
    expect(database.pragma("foreign_keys", { simple: true })).toBe(1);
    const scope = new SingleUserIdentityProvider(database).getScope();
    const binding = new ConversationBindingRepository(database).getBinding(scope, externalId)!;
    const authorityScope = { ...scope, executionEnvironmentId: binding.executionEnvironmentId, backendInstanceId: binding.backendInstanceId };
    const receipts = new CodexRuntimeReceiptStore(database);
    const observations = new SubmissionCompletionRepository(database);
    const inventory = new InventoryRepository(database);
    const obligations = new ThreadArchiveObligationRepository(database);
    const start = (runtimeId: string, applicationThreadId: string) => {
      const authority = { scope: authorityScope, runtimeId };
      const applicationOperationId = randomUUID(), operationId = randomUUID(), nativeTurnId = randomUUID();
      const reservation = { operationId, method: "turn/start", requestFingerprint: "a".repeat(64),
        correlation: { kind: "start" as const, applicationThreadId, applicationOperationId } };
      receipts.reserve(authority, reservation);
      receipts.recordOutcome(authority, { method: reservation.method, operationId, status: "completed",
        receipt: { generation: 1, inboundSequence: 2, result: { turn: { id: nativeTurnId } } } });
      return {
        accept(completed: boolean) {
          observations.recordAccepted(scope, applicationThreadId, { operationId: applicationOperationId, backendCorrelation: applicationOperationId, acceptedAt: Date.now() });
          if (completed) observations.observeCompletion(scope, applicationThreadId, applicationOperationId, {
            completionIdentity: nativeTurnId, observedAt: Date.now(), createAttention: false,
            finalized: { applicationTurnId: randomUUID(), outcome: "completed", result: { text: "Done" }, classifiedResult: null },
          });
        },
        replay: () => receipts.reserve(authority, { ...reservation, operationId: randomUUID() }),
        operationId,
      };
    };
    receipts.reconcileRecordedApplicationState({ scope: authorityScope, runtimeId: runtimeA });
    const external = start(runtimeA, externalId);
    const sibling = start(runtimeA, registeredId);
    const missing = start(runtimeA, registeredId);
    // Retire the original service while Sedes still only has the native half
    // of these receipts. Its external Codex endpoint survives the replacement.
    await fixture.stopMain();
    await fixture.stopSidecar();
    external.accept(false);
    sibling.accept(true);

    // A cold controller can inspect the operator's endpoint before its usual
    // background attachment has started. Schedule that startup at local commit.
    const startSupervisor = CodexRemoteRuntimeSupervisor.prototype.start;
    let startColdSupervisor!: () => Promise<void>;
    const deferredStart = vi.spyOn(CodexRemoteRuntimeSupervisor.prototype, "start").mockImplementation(async function(this: CodexRemoteRuntimeSupervisor) {
      startColdSupervisor = () => startSupervisor.call(this);
    });
    cleanups.push(async () => { deferredStart.mockRestore(); });
    const externalProbe = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "inspectUnregisteredExternalArchive");
    const registeredProbe = vi.spyOn(CodexSidecarRuntimeConnection.prototype, "prepareThreadArchive");
    const archiveNative = ThreadNativeArchiveService.prototype.archive;
    const postcommit = vi.spyOn(ThreadNativeArchiveService.prototype, "archive").mockImplementation(async function(this: ThreadNativeArchiveService, requestScope, ids) {
      if (ids.includes(externalId)) await startColdSupervisor();
      return archiveNative.call(this, requestScope, ids);
    });
    cleanups.push(async () => { externalProbe.mockRestore(); registeredProbe.mockRestore(); postcommit.mockRestore(); });
    await fixture.startMain();
    await fixture.waitFor(async () => deferredStart.mock.calls.length > 0 &&
      (await fixture.snapshot()).environments.some(environment => environment.id === fixture.environmentId && environment.available));
    const configuration = await fixture.configuration();
    const environment = configuration.runtimes.find(row => row.resourceId === fixture.environmentId)!;
    if (environment.connectionState !== "connected") {
      await fixture.json("/api/configuration/lifecycle", "POST", { mutationId: randomUUID(), resourceKind: "environment",
        resourceId: fixture.environmentId, action: "connect", expectedRevision: configuration.revision,
        expectedIncarnation: environment.incarnation, impactToken: null });
    }
    const externalArchive = await fixture.archiveFromSidebar(externalId);
    expect(await externalArchive.json()).toEqual({ archivedThreadIds: [externalId] });
    expect(externalArchive.status).toBe(200);
    expect(externalProbe.mock.calls.map(([, , nativeId]) => nativeId)).toEqual([binding.backendConversationId]);
    expect(external.replay()).toMatchObject({ state: "reconciled", operationId: external.operationId });
    expect(sibling.replay()).toMatchObject({ state: "recorded", operationId: sibling.operationId });

    await fixture.waitFor(async () => ensure.mock.calls.length >= 2);
    const runtimeB = await ensure.mock.results[1]!.value;
    expect(runtimeB).not.toBe(runtimeA);
    const replacement = start(runtimeB, registeredId);
    replacement.accept(true);
    receipts.reconcileRecordedApplicationState({ scope: authorityScope, runtimeId: runtimeB });
    const replacementProof = replacement.replay();
    expect(replacementProof).toMatchObject({ state: "reconciled", operationId: replacement.operationId });
    expect(sibling.replay().state).toBe("recorded");
    const refused = await fixture.archiveFromSidebar(registeredId);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "invalid_transition", retryable: true } });
    expect(inventory.getInventory(scope, registeredId).inventoryState).toBe("active");
    expect(obligations.read(scope, registeredId)).toBeUndefined();
    expect(missing.replay().state).toBe("recorded");

    missing.accept(true);
    const recovered = await fixture.archiveFromSidebar(registeredId);
    expect(await recovered.json()).toEqual({ archivedThreadIds: [registeredId] });
    expect(recovered.status).toBe(200);
    expect(registeredProbe.mock.calls.map(([authority]) => authority.runtimeId)).toEqual([runtimeB, runtimeB]);
    expect(inventory.getInventory(scope, registeredId).inventoryState).toBe("archived");
    expect(obligations.read(scope, registeredId)).toBeUndefined();
    expect(missing.replay()).toMatchObject({ state: "reconciled", operationId: missing.operationId });
    expect(replacement.replay()).toEqual(replacementProof);
    expect(receipts.pending({ scope: authorityScope, runtimeId: runtimeA })).toEqual([]);
    expect(database.prepare("SELECT 1 FROM codex_retired_runtime_receipt_fences WHERE runtime_id = ?").get(runtimeA)).toBeUndefined();
  }, 120_000);
});
