import codexUdsConfiguration from "../../config/legacy-import/server.codex-uds.example.json";
import { importLegacyDatabaseConfigurationFixture } from "../support/database-configuration-fixture.js";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { BackendConfigurationRepository } from "../../src/server/db/repositories/backend-configuration-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { launchAdmission } from "../../src/server/backends/provider-policy-admission.js";
import { EnvironmentEndpointUnreachableError } from "../../src/server/execution/environment-channel.js";
import { SidecarClientSession } from "../../src/server/sidecar/sidecar-client-session.js";
import {attachFixturePolicy, installFixturePolicy} from "../helpers/execution-policy-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SIDECAR_WIRE_VERSION } from "../../src/internal/sidecar-protocol/envelopes.js";
import { SidecarFrameWriteError, SidecarOperationRegistry, SidecarProtocolPeer, controlHelloOperation, registerControlV3Operations, type SidecarFrame, type SidecarFrameSendOptions, type SidecarFrameTransport, type SidecarTransportClosure } from "../../src/internal/sidecar-protocol/index.js";
import { SidecarRuntimeChannel } from "../../src/server/sidecar/runtime-channel.js";
import { PersistentSidecarServiceRegistry } from "../../src/server/sidecar/persistent-sidecar-service-registry.js";
import { CodexRuntimeHost } from "../../src/server/backends/codex/runtime/codex-runtime-host.js";
import type { CodexRuntimeHostRegistry } from "../../src/server/backends/codex/runtime/codex-runtime-host-registry.js";
import { runtimeLaunchDigest } from "../../src/server/backends/provider-launch-digest.js";
import { CodexSidecarRuntimeConnection, codexRuntimeEnsureOperation, codexRuntimeLookupOperation, registerCodexRuntimeHost } from "../../src/server/backends/codex/runtime/codex-sidecar-runtime.js";
import { recoverCodexRuntimeAdministration } from "../../src/server/backends/codex/runtime/codex-runtime-administration.js";
import { BackendRuntimeControlRejectedError } from "../../src/server/backends/runtime-control.js";
import { CodexRuntimeClient } from "../../src/server/backends/codex/runtime/codex-runtime-client.js";
import { CodexInteractionBridge } from "../../src/server/backends/codex/codex-interaction-bridge.js";
import { codexC2NotificationSchemas, codexThreadStartMethod } from "../../src/server/backends/codex/codex-c2-protocol.js";
import Database from "better-sqlite3";
import { initializeEmptyBackendNormalizedDatabase } from "../../src/server/db/migrate.js";
import { CodexRuntimeReceiptStore } from "../../src/server/backends/codex/runtime/codex-runtime-receipt-store.js";
import { CodexRpcDeliveryError, CodexRpcProtocolError, CodexRpcRemoteError } from "../../src/server/backends/codex/rpc/errors.js";
import { CodexSharedClientFacade } from "../../src/server/backends/codex/codex-client-facade.js";
import type { CodexRpcRequestReceipt } from "../../src/server/backends/codex/rpc/codex-rpc-client.js";
import { decodeCodexServerRequestParams, type OfficialCodexClientRequestResult } from "../../src/server/provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import type { CodexRuntimeEvent } from "../../src/server/backends/codex/runtime/codex-runtime-protocol.js";

const scope = { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "remote", backendInstanceId: "backend" };
const configuration = { environmentRevision: 1, operationsRevision: 1 };
const request = { operationId: "operation", generation: 1, method: "thread/name/set" as const, params: { threadId: "thread", name: "renamed" }, timeoutMilliseconds: 1000 };

it.each([1, 2, 3, 4, 5])("reports protocol %s mismatch through the actual sidecar wire path", async protocolVersion => {
  const f = await threadFixture();
  const attach = f.host.attach.bind(f.host);
  vi.spyOn(f.host, "attach").mockImplementationOnce(async (...args) => {
    const snapshot = await attach(...args);
    return { ...snapshot, protocolVersion: protocolVersion as typeof snapshot.protocolVersion };
  });
  const proxy = new CodexRuntimeClient({ connection: f.connection, authority: f.authority,
    receipts: { reserve: () => { throw new Error("unused"); }, recordOutcome: () => "untracked", pending: () => [], reconcileRecordedApplicationState: () => 0, reconcileReleasedThread: () => true, compactRetiredRuntime: () => 0, releaseRejected: () => false } });
  try {
    await expect(proxy.start()).rejects.toThrow("codex_runtime_protocol_mismatch");
    expect(proxy.client.lifecycleSnapshot().state).not.toBe("ready");
  } finally { await proxy.close(); await f.close(); }
});

it.each([codexRuntimeEnsureOperation, codexRuntimeLookupOperation])(
  "rejects the previous Codex profile on the wire for $operation",
  async (operation) => {
    const fixture = await diagnosticAttachment();
    try {
      // An older controller can encode its own profile at this operation version.
      const previousControllerOperation = { ...operation, requestSchema: z.unknown() };
      await expect(fixture.channel.call(previousControllerOperation, {
        configuration: {
          ...runtimeConfiguration,
          instance: { ...runtimeConfiguration.instance, protocolRelease: "0.179.0" },
        },
      })).rejects.toMatchObject({ code: "sidecar_request_payload_invalid", retryable: false });
      await expect(fixture.connection.lookup(runtimeConfiguration)).resolves.toBe(fixture.host.runtimeId);
    } finally {
      await fixture.close();
      fixture.host.dispose();
    }
  },
);

it("rejects unadvertised human approvals before sidecar retention while preserving unowned commands", async () => {
  const f = await threadFixture();
  const proxy = new CodexRuntimeClient({ connection: f.connection, authority: f.authority, generationOffset: 41,
    receipts: { reserve: () => { throw new Error("unused"); }, recordOutcome: () => "untracked", pending: () => [], reconcileRecordedApplicationState: () => 0, reconcileReleasedThread: () => true, compactRetiredRuntime: () => 0, releaseRejected: () => false } });
  const controller = new AbortController();
  const handler = f.host.serverRequests.handlersForGeneration(1)["item/commandExecution/requestApproval"]!;
  const invoke = (id: string, kind: "command" | "humanCommand") => Promise.resolve(handler({
    generation: 1, sequence: 1, id, method: "item/commandExecution/requestApproval", signal: controller.signal,
    params: decodeCodexServerRequestParams("item/commandExecution/requestApproval", {
      threadId: "thread-b", turnId: "turn", itemId: "item", kind, startedAtMs: 1,
      command: "pwd", cwd: "/workspace", availableDecisions: ["accept", "decline", "cancel"],
    }),
  }));
  let ordinary: Promise<unknown> | undefined;
  try {
    await proxy.start();
    ordinary = invoke("ordinary", "command");
    void ordinary.catch(() => {});
    let ordinarySettled = false;
    void ordinary.then(() => { ordinarySettled = true; }, () => { ordinarySettled = true; });
    await expect(invoke("human-attached", "humanCommand")).rejects.toThrow("codex_human_command_approval_unadvertised");
    expect(f.host.pendingInteractionCount()).toBe(1);
    expect(ordinarySettled).toBe(false);

    await proxy.close();
    await expect(invoke("human-detached", "humanCommand")).rejects.toThrow("codex_human_command_approval_unadvertised");
    const replay = await f.connection.attach(f.authority, () => {});
    expect(replay.pendingRequests.map(({ id }) => id)).toEqual(["ordinary"]);
    expect(ordinarySettled).toBe(false);
    await expect(f.connection.respond({ ...f.authority, scope: { ...scope, principalId: "other" } }, {
      generation: 1, requestId: "ordinary", result: { decision: "accept" },
    })).rejects.toThrow();
    expect(ordinarySettled).toBe(false);
    await f.connection.respond(f.authority, { generation: 1, requestId: "ordinary", result: { decision: "cancel" } });
    await expect(ordinary).resolves.toEqual({ decision: "cancel" });
    expect(f.host.pendingInteractionCount()).toBe(0);
  } finally {
    controller.abort();
    await ordinary?.catch(() => {});
    await proxy.close();
    await f.close();
  }
});

it("rejects unsupported or invalid MCP elicitation before retention and replays valid pending requests", async () => {
  const f = await threadFixture();
  const proxy = new CodexRuntimeClient({
    connection: f.connection, authority: f.authority, generationOffset: 41,
    receipts: {
      reserve: () => { throw new Error("unused"); },
      recordOutcome: () => "untracked",
      pending: () => [],
      reconcileRecordedApplicationState: () => 0, reconcileReleasedThread: () => true,
      compactRetiredRuntime: () => 0,
      releaseRejected: () => false,
    },
  });
  const controller = new AbortController();
  const method = "mcpServer/elicitation/request";
  const handler = f.host.serverRequests.handlersForGeneration(1)[method]!;
  const base = { threadId: "thread-b", turnId: "turn", serverName: "catalog", environmentId: "executor-1" };
  const form = { mode: "form", message: "Allow catalog?", requestedSchema: { type: "object", properties: {} } };
  const url = { mode: "url", message: "Open catalog?", url: "https://example.invalid/", elicitationId: "external" };
  const rejected = [
    { params: { ...form, mode: "openaiForm" }, code: "codex_mcp_openai_elicitation_unadvertised" },
    { params: { ...form, mode: "openai/form" }, code: "codex_mcp_openai_elicitation_unadvertised" },
    {
      params: { mode: "openai/userVerification", title: "Verify", description: "Verification", challenge: "challenge" },
      code: "codex_mcp_openai_elicitation_unadvertised",
    },
    { params: { ...form, environmentId: "x".repeat(513) }, code: "native_id_bound" },
  ];
  const invoke = (id: string, params: object) => {
    const response = Promise.resolve(handler({
      generation: 1, sequence: 1, id, method, signal: controller.signal,
      params: decodeCodexServerRequestParams(method, { ...base, ...params }),
    }));
    void response.catch(() => {});
    return response;
  };
  const valid: Promise<unknown>[] = [];
  try {
    await proxy.start();
    valid.push(invoke("form", form), invoke("url", url));
    expect(f.host.pendingInteractionCount()).toBe(2);
    for (const connectionState of ["attached", "detached"]) {
      if (connectionState === "detached") await proxy.close();
      for (const [index, { params, code }] of rejected.entries()) {
        const response = invoke(`${connectionState}-${index}`, params);
        expect(f.host.pendingInteractionCount()).toBe(2);
        await expect(response).rejects.toThrow(code);
      }
    }

    const replay = await f.connection.attach(f.authority, () => {});
    expect(replay.pendingRequests.map(({ id }) => id)).toEqual(["form", "url"]);
    const result = { action: "decline", content: null, _meta: null };
    for (const requestId of ["form", "url"]) {
      await f.connection.respond(f.authority, { generation: 1, requestId, result });
    }
    await expect(Promise.all(valid)).resolves.toEqual([result, result]);
    expect(f.host.pendingInteractionCount()).toBe(0);
  } finally {
    controller.abort();
    await Promise.allSettled(valid);
    await proxy.close();
    await f.close();
  }
});

it.each((["mcp", "command"] as const).flatMap(kind =>
  (["confirmed", "disconnected", "timed_out", "unanswered"] as const).map(ending => ({ kind, ending })),
))("handles $ending after remote $kind response settlement", async ({ kind, ending }) => {
  const f = await threadFixture();
  const proxy = new CodexRuntimeClient({ connection: f.connection, authority: f.authority, generationOffset: 41,
    receipts: { reserve: () => { throw new Error("unused"); }, recordOutcome: () => "untracked", pending: () => [], reconcileRecordedApplicationState: () => 0, reconcileReleasedThread: () => true, compactRetiredRuntime: () => 0, releaseRejected: () => false } });
  let settled = false;
  const attach = f.connection.attach.bind(f.connection);
  vi.spyOn(f.connection, "attach").mockImplementation((authority, listener) => attach(authority, event => {
    listener(event);
    if (event.type === "server_request_settled") settled = true;
  }));
  const bridge = new CodexInteractionBridge({ router: proxy.serverRequests, nativeNamespace: "fixture-store", nativeThreadId: "thread-b", ownsRoute: () => true, emit: () => {}, responseConfirmationTimeoutMilliseconds: ending === "timed_out" ? 1000 : 10_000 });
  const unsubscribeLifecycle = proxy.client.subscribeLifecycle(lifecycle => {
    if (lifecycle.state !== "ready") bridge.deactivate();
  });
  const unsubscribe = proxy.client.subscribeNotifications(notification => {
    if (notification.kind === "decoded_notification" && notification.method === "serverRequest/resolved") {
      bridge.observeProviderResolved(notification.generation, codexC2NotificationSchemas["serverRequest/resolved"].parse(notification.params).requestId);
    }
  });
  const controller = new AbortController();
  try {
    await proxy.start();
    bridge.activate(42);
    const handlers = f.host.serverRequests.handlersForGeneration(1);
    const providerResponse = kind === "mcp"
      ? handlers["mcpServer/elicitation/request"]!({ generation: 1, sequence: 1, id: "approval", method: "mcpServer/elicitation/request", signal: controller.signal,
          params: decodeCodexServerRequestParams("mcpServer/elicitation/request", { threadId: "thread-b", turnId: "turn", serverName: "catalog", mode: "form", message: "Allow catalog?", requestedSchema: { type: "object", properties: {} } }) })
      : handlers["item/commandExecution/requestApproval"]!({ generation: 1, sequence: 1, id: "approval", method: "item/commandExecution/requestApproval", signal: controller.signal,
          params: decodeCodexServerRequestParams("item/commandExecution/requestApproval", { threadId: "thread-b", turnId: "turn", itemId: "item", kind: "command", startedAtMs: 1, environmentId: null, command: "pwd", cwd: "/workspace" }) });
    await vi.waitFor(() => expect(bridge.pendingCount()).toBe(1));
    if (ending === "unanswered") {
      const rejection = expect(providerResponse).rejects.toThrow();
      controller.abort();
      await rejection;
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(bridge.pendingCount()).toBe(0);
      return;
    }
    const interactionId = bridge.pendingInteractions()[0]!.backendInteractionId;
    const response = kind === "mcp"
      ? { applicationOperationId: "respond", interactionId, kind: "confirmation" as const, confirmed: true }
      : { applicationOperationId: "respond", interactionId, kind: "decision" as const, selectedActionId: "accept" };
    let outcome = "pending";
    let failure: unknown;
    const confirmation = bridge.respond(response).then(() => { outcome = "accepted"; }, error => { failure = error; outcome = "rejected"; });
    await expect(providerResponse).resolves.toEqual(kind === "mcp" ? { action: "accept", content: {}, _meta: null } : { decision: "accept" });
    await vi.waitFor(() => expect(settled).toBe(true));
    // The host has forwarded the response, but Codex has not acknowledged it.
    expect(outcome).toBe("pending");
    expect(bridge.pendingCount()).toBe(1);
    if (ending !== "confirmed") {
      if (ending === "disconnected") proxy.disconnected();
      await vi.waitFor(() => expect(outcome).toBe("rejected"), { timeout: 2000 });
      await confirmation;
      expect(failure).toMatchObject({ outcomeUnknown: true, code: ending === "disconnected"
        ? "codex_interaction_response_confirmation_lost" : "codex_interaction_response_confirmation_timeout" });
      expect(bridge.reconcile(response)).toEqual({ outcome: "unknown" });
      return;
    }
    f.native.forwardNotification(1, { kind: "decoded_notification", generation: 1, sequence: 2,
      method: "serverRequest/resolved", params: { threadId: "thread-b", requestId: "approval" } });
    await vi.waitFor(() => expect(outcome).toBe("accepted"));
    await confirmation;
    expect(bridge.reconcile(response)).toEqual({ outcome: "accepted" });
    expect(bridge.pendingCount()).toBe(0);
  } finally { controller.abort(); unsubscribe(); unsubscribeLifecycle(); bridge.close(); await proxy.close(); await f.close(); }
});

it("requires explicit eviction of every remote thread and wakes the same host after idle teardown", async () => {
  let generation = 1;
  let created = 0;
  let sequence = 0;
  const native = new CodexSharedClientFacade({
    current: () => ({ generation, request: async () => undefined as never,
      requestWithReceipt: async method => ({ generation, inboundSequence: ++sequence,
        result: method.decodeResult({
          ...metadata(`thread-${++created}`), model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", cwd: "/workspace",
          runtimeWorkspaceRoots: ["/workspace"], instructionSources: [], approvalPolicy: "never", approvalsReviewer: "user",
          sandbox: { type: "readOnly", networkAccess: false }, activePermissionProfile: { id: ":read-only", extends: null },
          reasoningEffort: "low", multiAgentMode: "explicitRequestOnly",
        }),
      }),
    }), latestGeneration: () => generation, retireGeneration: async () => {},
  });
  native.updateLifecycle({ state: "ready", generation });
  const host = new CodexRuntimeHost({ scope, runtimeId: "eviction-runtime" });
  host.bind(native);
  const park = vi.fn(async () => { native.updateLifecycle({ state: "idle", generation }); });
  const wake = vi.fn(async () => { native.updateLifecycle({ state: "ready", generation: ++generation }); });
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" },
    buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION, configuration });
  const overrides = {
    getRuntime: () => ({ supervisor: { park, wake } }),
    managedTui: { activity: () => ({ state: "idle", revision: "0", blockers: [] }),
      admissionFrozen: () => false, freezeAdmission: () => () => {} },
  } as unknown as Partial<CodexRuntimeHostRegistry>;
  const first = await attachment(host, services, overrides);
  const authority = { scope, runtimeId: host.runtimeId, controllerId: String(first.epoch) };
  await first.connection.attach(authority, () => {});
  for (const id of ["a", "b"]) {
    await first.connection.submit(authority, { ...request, operationId: id, method: "thread/start", params: {} });
    await vi.waitFor(async () => expect((await first.connection.outcome(authority, id)).status).toBe("completed"));
    await first.connection.acknowledge(authority, id);
  }
  await first.connection.evictThread(authority, "thread-1", 1);
  expect(await first.connection.idle(authority, 1)).toBe(false);
  expect(park).not.toHaveBeenCalled();
  await first.close();
  expect(park).not.toHaveBeenCalled();
  const second = await attachment(host, services, overrides);
  const replacement = { ...authority, controllerId: String(second.epoch) };
  const events: CodexRuntimeEvent[] = [];
  try {
    await second.connection.attach(replacement, event => events.push(event));
    expect(await second.connection.idle(replacement, 1)).toBe(false);
    await second.connection.evictThread(replacement, "thread-2", 1);
    expect(await second.connection.idle(replacement, 1)).toBe(true);
    expect(park).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ type: "lifecycle", lifecycle: { state: "idle", generation: 1 } });
    await second.connection.wake(replacement);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ type: "lifecycle", lifecycle: { state: "ready", generation: 2 } });
    await expect(second.connection.evictThread(authority, "thread-2", 1)).rejects.toThrow();
  } finally { await second.close(); }
});

it.each([
  { error: new CodexRpcRemoteError({ code: -32600, message: "thread thread is not materialized yet; thread/turns/list is unavailable before first user message", generation: 1, method: "thread/turns/list" }), expected: { name: "CodexRpcRemoteError", code: -32600, method: "thread/turns/list", message: expect.stringContaining("not materialized yet") } },
  { error: new CodexRpcDeliveryError({ code: "codex_rpc_timeout", delivery: "sent_outcome_unknown", generation: 1, method: "thread/read" }), expected: { name: "CodexRpcDeliveryError", message: "codex_rpc_timeout", delivery: "sent_outcome_unknown", method: "thread/read" } },
  { error: new CodexRpcProtocolError("codex_rpc_invalid_response", 1), expected: { name: "CodexRpcProtocolError", message: "codex_rpc_invalid_response" } },
  { error: new Error("thread not materialized yet"), expected: { name: "CodexRpcDeliveryError", message: "codex_runtime_reattach_unavailable", delivery: "sent_outcome_unknown" } },
  { error: new CodexRpcRemoteError({ code: -32600, message: "thread not materialized yet", generation: 0, method: "thread/turns/list" }), expected: { name: "CodexRpcDeliveryError", message: "codex_runtime_reattach_unavailable", delivery: "sent_outcome_unknown" } },
])("preserves reattach read errors and maps the presentation generation: $error.name", async ({ error, expected }) => {
  const native = new CodexSharedClientFacade({ current: () => undefined, latestGeneration: () => 1, retireGeneration: async () => {} });
  native.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId: "runtime" });
  host.bind(native);
  vi.spyOn(host, "reattachThread").mockRejectedValue(error);
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const f = await attachment(host, services);
  const database = new Database(":memory:");
  initializeEmptyBackendNormalizedDatabase(database);
  const receipts = new CodexRuntimeReceiptStore(database);
  const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
  const remote = new CodexRuntimeClient({ connection: f.connection, authority, receipts, generationOffset: 41 });
  try {
    await remote.start();
    const received = await remote.client.persistentSessions!.reattachThread("thread", { timeoutMilliseconds: 1000 }).catch(value => value);
    expect(received).toBeInstanceOf(expected.name === "CodexRpcDeliveryError" ? CodexRpcDeliveryError : error.constructor);
    expect(received).toMatchObject({ ...expected, generation: 42 });
    expect(receipts.pending(authority)).toEqual([]);
    expect(remote.client.lifecycleSnapshot()).toEqual({ state: "ready", generation: 42 });
  } finally { await remote.close(); await f.close(); database.close(); }
});

it("preserves a newly started session's native history rejection through its real sidecar owner", async () => {
  const generation = 7;
  const calls: string[] = [];
  let sequence = 0;
  const rejection = new CodexRpcRemoteError({
    code: -32600,
    message: "thread new-thread is not materialized yet; thread/turns/list is unavailable before first user message",
    generation,
    method: "thread/turns/list",
    data: { threadId: "new-thread" },
  });
  const native = new CodexSharedClientFacade({
    current: () => ({
      generation,
      request: async () => undefined as never,
      requestWithReceipt: async (method, params) => {
        calls.push(method.method);
        if (method.method === "thread/turns/list") throw rejection;
        const result = method.method === "thread/start" ? {
          ...metadata("new-thread"), model: "gpt-5.6", modelProvider: "openai", serviceTier: "default",
          cwd: "/workspace", runtimeWorkspaceRoots: ["/workspace"], instructionSources: [],
          approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false },
          activePermissionProfile: { id: ":read-only", extends: null }, reasoningEffort: "low",
          multiAgentMode: "explicitRequestOnly",
        } : method.method === "thread/read" ? metadata((params as { threadId: string }).threadId) : undefined;
        if (!result) throw new Error(`unexpected native method: ${method.method}`);
        return { result: method.decodeResult(result), generation, inboundSequence: ++sequence };
      },
    }),
    latestGeneration: () => generation,
    retireGeneration: async () => {},
  });
  native.updateLifecycle({ state: "ready", generation });
  const host = new CodexRuntimeHost({ scope, runtimeId: "runtime" });
  host.bind(native);
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const f = await attachment(host, services);
  const database = new Database(":memory:");
  initializeEmptyBackendNormalizedDatabase(database);
  const receipts = new CodexRuntimeReceiptStore(database);
  const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
  const remote = new CodexRuntimeClient({ connection: f.connection, authority, receipts, generationOffset: 41 });
  try {
    await remote.start();
    await expect(remote.client.persistentSessions!.reattachThread("unknown-thread", { timeoutMilliseconds: 1000 })).resolves.toBeUndefined();
    expect(calls).toEqual([]);
    const created = await remote.client.request(codexThreadStartMethod, {
      model: "gpt-5.6", cwd: "/workspace", approvalPolicy: "never", sandbox: "read-only", historyMode: "paginated",
    }, { timeoutMilliseconds: 1000, runtimeCorrelation: { kind: "create", applicationOperationId: "create-new-thread", applicationThreadId: "application-thread" } });
    const pendingBeforeRead = receipts.pending(authority);
    const received = await remote.client.persistentSessions!.reattachThread(created.thread.id, { timeoutMilliseconds: 1000 }).catch(error => error);
    expect(received).toBeInstanceOf(CodexRpcRemoteError);
    expect(received).toMatchObject({ code: rejection.code, message: rejection.message, method: rejection.method, data: rejection.data, generation: 48 });
    expect(rejection.generation).toBe(7);
    expect(calls).toEqual(["thread/start", "thread/read", "thread/turns/list"]);
    expect(receipts.pending(authority)).toEqual(pendingBeforeRead);
    expect(host.pendingOutcomeCount()).toBe(0);
    expect(remote.client.lifecycleSnapshot()).toEqual({ state: "ready", generation: 48 });
  } finally { await remote.close(); await f.close(); host.dispose(); database.close(); }
});

it("keeps the native operation alive across complete carrier replacement and fences the old controller", async () => {
  let settle!: (receipt: CodexRpcRequestReceipt<unknown>) => void;
  const result = new Promise<CodexRpcRequestReceipt<unknown>>(resolve => { settle = resolve; });
  const dispatch = vi.fn(async () => result);
  const client = new CodexSharedClientFacade({ current: () => ({ generation: 1, request: async () => undefined as never, requestWithReceipt: dispatch as never }), latestGeneration: () => 1, retireGeneration: async () => {} });
  client.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId: "runtime" });
  host.bind(client);
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const first = await attachment(host, services);
  const firstAuthority = { scope, runtimeId: host.runtimeId, controllerId: String(first.epoch) };
  await first.connection.attach(firstAuthority, () => {});
  await expect(first.connection.submit(firstAuthority, request)).resolves.toMatchObject({ status: "pending" });
  await first.close();
  settle({ result: {}, generation: 1, inboundSequence: 9 });
  const second = await attachment(host, services);
  try {
    const authority = { ...firstAuthority, controllerId: String(second.epoch) };
    const events: CodexRuntimeEvent[] = [];
    const snapshot = await second.connection.attach(authority, event => events.push(event));
    expect(snapshot.outcomes).toContainEqual({ operationId: "operation", method: "thread/name/set", status: "completed" });
    await expect(second.connection.outcome(authority, "operation")).resolves.toMatchObject({ status: "completed", receipt: { inboundSequence: 9 } });
    await second.connection.submit(authority, request);
    expect(dispatch).toHaveBeenCalledOnce();
    await expect(second.connection.acknowledge(firstAuthority, "operation")).rejects.toThrow();
    await expect(second.connection.outcome({ ...authority, scope: { ...scope, principalId: "intruder" } }, "operation")).rejects.toThrow();
    await second.connection.acknowledge(authority, "operation");
    await expect(second.connection.submit(authority, request)).resolves.toMatchObject({ status: "failed", failure: { delivery: "sent_outcome_unknown" } });
    expect(dispatch).toHaveBeenCalledOnce();
  } finally { await second.close(); }
});

it.each(["explicit stop", "retired elsewhere"])("detaches safely after an attached runtime was %s", async retirement => {
  const host = new CodexRuntimeHost({ scope, runtimeId: "runtime" });
  const client = new CodexSharedClientFacade({ current: () => undefined, latestGeneration: () => 1, retireGeneration: async () => {} });
  host.bind(client);
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  let present = true;
  const get = vi.fn(() => { if (!present) throw new Error("codex_runtime_unknown"); return host; });
  const f = await attachment(host, services, { get, stop: async () => { present = false; } });
  try {
    const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
    await f.connection.attach(authority, () => {});
    if (retirement === "explicit stop") await f.connection.stop(authority, "revision", false);
    else present = false;
    const lookups = get.mock.calls.length;
    expect(() => f.detach()).not.toThrow();
    if (retirement === "explicit stop") expect(get).toHaveBeenCalledTimes(lookups);
    expect(() => f.detach()).not.toThrow();
  } finally { await f.close(); }
});

it("keeps another runtime and acknowledgements responsive while preserving same-runtime notification order", async () => {
  const native = new CodexSharedClientFacade({ current: () => undefined, latestGeneration: () => 1, retireGeneration: async () => {} });
  native.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId: "busy" });
  host.bind(native);
  const otherScope = { ...scope, backendInstanceId: "sibling" };
  const other = new CodexRuntimeHost({ scope: otherScope, runtimeId: "other" });
  other.bind(new CodexSharedClientFacade({ current: () => undefined, latestGeneration: () => 1, retireGeneration: async () => {} }));
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const f = await attachment(host, services, { get: id => id === host.runtimeId ? host : other,
    lookup: async config => config.instance.id === otherScope.backendInstanceId ? other : host,
    inspect: async id => ({ state: "idle", startupEnvironmentFingerprint: "a".repeat(64), incarnation: id, revision: "revision", blockers: [] }) });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
  const otherAuthority = { ...authority, scope: otherScope, runtimeId: other.runtimeId };
  try {
    await f.connection.attach(authority, () => {});
    await expect(f.connection.attach(otherAuthority, () => {})).rejects.toMatchObject({ code: "codex_runtime_not_attached" });
    expect(await f.connection.lookup({ ...runtimeConfiguration, instance: { ...runtimeConfiguration.instance, id: otherScope.backendInstanceId },
      connections: runtimeConfiguration.connections.map(connection => ({ ...connection, backendInstanceId: otherScope.backendInstanceId })) })).toBe(other.runtimeId);
    await f.connection.attach(otherAuthority, () => {});
    const encode = f.hostChannel.encodeBody.bind(f.hostChannel);
    let entered = false;
    vi.spyOn(f.hostChannel, "encodeBody").mockImplementation(async value => {
      if ((value as { type?: string }).type === "lifecycle") { entered = true; await held; }
      return encode(value);
    });
    native.updateLifecycle({ state: "ready", generation: 2 });
    await vi.waitFor(() => expect(entered).toBe(true));
    // This command has an ordering fence; it must still wait for its own
    // runtime's preceding lifecycle notification.
    let busyDone = false;
    const busy = f.connection.attach(authority, () => {}).then(() => { busyDone = true; });
    void busy.catch(() => undefined);
    const otherResult = f.connection.attach(otherAuthority, () => {});
    const ack = f.connection.acknowledge(authority, "already-acknowledged");
    const inspect = f.connection.inspect(authority);
    let ready = false;
    const responsive = Promise.all([otherResult, ack, inspect]).then(() => { ready = true; });
    void responsive.catch(() => undefined);
    await vi.waitFor(() => expect(ready).toBe(true));
    await responsive;
    expect(busyDone).toBe(false);
    release();
    await busy;
    expect(busyDone).toBe(true);
  } finally { release(); await f.close(); }
});

function metadata(threadId: string): OfficialCodexClientRequestResult<"thread/read"> {
  return { readState: null, thread: {
    environments: null, originator: null, daybreakEnabled: null, daybreakProgramPropagationEnrolled: null,
    id: threadId, extra: {}, sessionId: "session", forkedFromId: null, attachedToThreadId: null, parentThreadId: null,
    preview: "A thread", ephemeral: false, section: null, sectionEnteredAt: null,
    projectId: null, historyMode: "paginated", modelProvider: "openai", model: null,
    reasoningEffort: null, createdAt: 1_700_000_000, updatedAt: 1_700_000_100,
    recencyAt: 1_700_000_100, status: { type: "idle" },
    path: "/provider/rollout.jsonl", cwd: "/workspace", cliVersion: "0.153.0",
    source: "appServer", canAcceptDirectInput: true, threadSource: null,
    agentNickname: null, agentRole: null, gitInfo: null, name: "Fixture", turns: [],
  } };
}

async function threadFixture() {
  let sequence = 0;
  const native = new CodexSharedClientFacade({ current: () => ({ generation: 1,
    request: async () => undefined as never,
    requestWithReceipt: async (method, params) => ({ generation: 1, inboundSequence: ++sequence,
      result: method.decodeResult(method.method === "thread/read" ? metadata((params as { threadId: string }).threadId) : method.method === "model/list" ? { data: [], nextCursor: null } : {}) }),
  }), latestGeneration: () => 1, retireGeneration: async () => {} });
  native.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId: "shared-backend" });
  host.bind(native);
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const f = await attachment(host, services);
  const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
  const notify = (threadId: string, delta: string) => native.forwardNotification(1, {
    kind: "decoded_notification", generation: 1, sequence: ++sequence,
    method: "item/agentMessage/delta", params: { threadId, turnId: "turn", itemId: "item", delta },
  });
  let counter = 0;
  const read = (threadId: string) => f.connection.submit(authority, { operationId: `read-${++counter}`, generation: 1,
    method: "thread/read", params: { threadId, includeTurns: false }, timeoutMilliseconds: 1000 });
  const catalog = () => f.connection.submit(authority, { operationId: `catalog-${++counter}`, generation: 1,
    method: "model/list", params: {}, timeoutMilliseconds: 1000 });
  const holdThread = (threadId: string) => {
    let release!: () => void;
    let entered = false;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const encode = f.hostChannel.encodeBody.bind(f.hostChannel);
    vi.spyOn(f.hostChannel, "encodeBody").mockImplementation(async value => {
      const event = value as CodexRuntimeEvent;
      if (event.type === "notification" && event.notification.kind === "decoded_notification" &&
        (event.notification.params as { threadId?: string }).threadId === threadId) { entered = true; await hold; }
      return encode(value);
    });
    return { release, entered: () => entered };
  };
  return { ...f, authority, host, native, notify, read, catalog, holdThread };
}

it("multiplexes threads in one backend while preserving each snapshot's notification fence", async () => {
  const f = await threadFixture();
  const received: CodexRuntimeEvent[] = [];
  await f.connection.attach(f.authority, event => received.push(event));
  const held = f.holdThread("thread-a");
  const pending: Promise<unknown>[] = [];
  try {
    f.notify("thread-a", "before-a-snapshot");
    await vi.waitFor(() => expect(held.entered()).toBe(true));
    let aReadFinished = false;
    const aRead = f.read("thread-a").then(value => { aReadFinished = true; return value; });
    pending.push(aRead);
    let aReattachFinished = false;
    vi.spyOn(f.host, "reattachThread").mockResolvedValue({ generation: 1, inboundSequence: 2, result: {
      disabledPluginIds: [], collaborationMode: null,
      ...metadata("thread-a"), model: "gpt-5.6", modelProvider: "openai", serviceTier: "default",
      cwd: "/workspace", runtimeWorkspaceRoots: ["/workspace"], instructionSources: [],
      approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false },
      activePermissionProfile: { id: ":read-only", extends: null }, reasoningEffort: "low",
      multiAgentMode: "explicitRequestOnly", initialTurnsPage: { data: [], nextCursor: null, backwardsCursor: null },
      turnsBackwardsCursor: null, itemsBackwardsCursor: null,
    } });
    const aReattach = f.connection.reattachThread(f.authority, "thread-a", 1000).then(value => { aReattachFinished = true; return value; });
    pending.push(aReattach);
    f.notify("thread-b", "before-b-snapshot");
    let bReadFinished = false;
    const bPending = f.read("thread-b").then(value => { bReadFinished = true; return value; });
    pending.push(bPending);
    await vi.waitFor(() => expect(bReadFinished).toBe(true));
    const bRead = await bPending;
    expect(bRead).toMatchObject({ status: "completed", receipt: { result: { thread: { id: "thread-b" } } } });
    expect(received).toContainEqual(expect.objectContaining({ type: "notification", notification: expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-b", delta: "before-b-snapshot" }) }) }));
    expect(aReadFinished).toBe(false);
    expect(aReattachFinished).toBe(false);
    await expect(f.catalog()).resolves.toMatchObject({ status: "completed", receipt: { result: { data: [] } } });
    // A later live delta must still be delivered once after B's snapshot.
    f.notify("thread-b", "after-b-snapshot");
    const renamed = await f.connection.submit(f.authority, { ...request, operationId: "rename-b", params: { threadId: "thread-b", name: "Renamed" } });
    expect(["pending", "completed"]).toContain(renamed.status);
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({ type: "outcome", outcome: expect.objectContaining({ operationId: "rename-b", status: "completed" }) })));
    await expect(f.connection.outcome(f.authority, "rename-b")).resolves.toMatchObject({ status: "completed" });
    const deltas = received.filter(event => event.type === "notification").map(event => event.notification.kind === "decoded_notification" ? (event.notification.params as { delta: string }).delta : "invalid");
    expect(deltas).toEqual(["before-b-snapshot", "after-b-snapshot"]);
    expect(aReadFinished).toBe(false);
    held.release();
    await Promise.all(pending);
    expect(aReattachFinished).toBe(true);
    expect(received.filter(event => event.type === "notification")).toHaveLength(3);
    await f.connection.acknowledge(f.authority, "rename-b");
  } finally { held.release(); await Promise.allSettled(pending); await f.close(); }
});

it("routes recovered asynchronous question replies around another thread's slow event", async () => {
  const f = await threadFixture();
  const params = decodeCodexServerRequestParams("item/tool/requestUserInput", { threadId: "thread-b", turnId: "turn", itemId: "item", questions: [], isBlocking: false });
  const controller = new AbortController();
  const response = Promise.resolve(f.host.serverRequests.handlersForGeneration(1)["item/tool/requestUserInput"]!({ generation: 1, sequence: 1,
    id: "question", method: "item/tool/requestUserInput", params, signal: controller.signal }));
  void response.catch(() => undefined);
  const held = f.holdThread("thread-a");
  let reply: Promise<void> | undefined;
  try {
    const received: CodexRuntimeEvent[] = [];
    const snapshot = await f.connection.attach(f.authority, event => received.push(event));
    expect(snapshot.pendingRequests).toHaveLength(1);
    f.notify("thread-a", "unrelated-output");
    await vi.waitFor(() => expect(held.entered()).toBe(true));
    let replied = false;
    reply = f.connection.respond(f.authority, { generation: 1, requestId: "question", result: { answers: {} } }).then(() => { replied = true; });
    await vi.waitFor(() => expect(replied).toBe(true));
    await reply;
    await expect(response).resolves.toEqual({ answers: {} });
    expect(received).toContainEqual({ type: "server_request_settled", generation: 1, requestId: "question" });
  } finally { held.release(); await reply; controller.abort(); await f.close(); }
});

it("keeps lifecycle transitions as a fence across every thread", async () => {
  const f = await threadFixture();
  const received: CodexRuntimeEvent[] = [];
  await f.connection.attach(f.authority, event => received.push(event));
  const held = f.holdThread("thread-a");
  let pending: Promise<unknown> | undefined;
  try {
    f.notify("thread-a", "old-generation-output");
    await vi.waitFor(() => expect(held.entered()).toBe(true));
    f.native.updateLifecycle({ state: "reconciling", generation: 1 });
    f.native.updateLifecycle({ state: "ready", generation: 1 });
    let finished = false;
    let catalogFinished = false;
    pending = Promise.all([
      f.read("thread-b").then(() => { finished = true; }),
      f.catalog().then(() => { catalogFinished = true; }),
    ]);
    // Inspection has no transcript fence and gives the carrier time to handle
    // both requests without releasing A's held notification.
    await f.connection.acknowledge(f.authority, "already-acknowledged");
    expect(finished).toBe(false);
    expect(catalogFinished).toBe(false);
    expect(received).toEqual([]);
    held.release();
    await pending;
    expect(received.map(event => event.type)).toEqual(["notification", "lifecycle", "lifecycle"]);
    expect(finished).toBe(true);
    expect(catalogFinished).toBe(true);
  } finally { held.release(); await pending; await f.close(); }
});

it.each([
  { stage: "event_body_decode", enabled: true },
  { stage: "event_schema_decode", enabled: true },
  { stage: "event_listener", enabled: true },
  { stage: "event_schema_decode", enabled: false },
])("identifies $stage before closing the carrier without leaking content (enabled=$enabled)", async ({ stage, enabled }) => {
  const f = await diagnosticAttachment();
  const authority = { scope, runtimeId: f.host.runtimeId, controllerId: String(f.epoch) };
  const records: Record<string, unknown>[] = [];
  const listener = vi.fn();
  let closeCompleted = false;
  try {
    await f.connection.attach(authority, listener);
    vi.stubEnv("SEDES_DEBUG_DELIVERY", enabled ? "1" : "");
    vi.spyOn(console, "error").mockImplementation((line: string) => {
      if (!line.startsWith("[delivery-attachment] ")) return;
      records.push(JSON.parse(line.slice("[delivery-attachment] ".length)));
      // Logging failure must not prevent the requested transport closure.
      throw new Error("private-logger-failure");
    });
    if (stage === "event_body_decode") vi.spyOn(f.channel, "decodeBody").mockRejectedValue(new Error("sidecar_runtime_body_unknown", { cause: new Error("private-provider-body") }));
    if (stage === "event_schema_decode") vi.spyOn(f.channel, "decodeBody").mockResolvedValue({ type: "private-provider-body" });
    if (stage === "event_listener") listener.mockImplementation(() => { throw new Error("private-provider-body"); });
    const close = f.channel.peer.close.bind(f.channel.peer);
    vi.spyOn(f.channel.peer, "close").mockImplementation(async reason => {
      if (enabled) expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ event: "runtime_event_failed", stage })]));
      await close(reason);
      closeCompleted = true;
      throw new Error("sidecar_transport_cleanup_failed", { cause: new Error("private-close-error") });
    });
    f.native.updateLifecycle({ state: "reconciling", generation: 1 });
    await expect(f.closed).resolves.toMatchObject({ reason: "codex_runtime_event_invalid" });
    await vi.waitFor(() => {
      expect(closeCompleted).toBe(true);
      if (enabled) expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "runtime_event_failed", stage, backendInstanceId: scope.backendInstanceId,
          executionEnvironmentId: scope.executionEnvironmentId, controllerEpoch: f.epoch, requestedClose: true }),
        expect.objectContaining({ event: "runtime_event_close_failed", stage: "event_close" }),
      ]));
    });
    expect(JSON.stringify(records)).not.toMatch(/private-|runtimeId|sessionNonce/u);
    if (!enabled) expect(records).toEqual([]);
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); await f.close(); f.host.dispose(); }
});

it.each(["encodeBody", "call", "decodeBody"] as const)("retains a command failure and diagnoses its %s stage", async method => {
  const f = await diagnosticAttachment();
  const authority = { scope, runtimeId: f.host.runtimeId, controllerId: String(f.epoch) };
  try {
    await f.connection.attach(authority, () => {});
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("sidecar_runtime_body_expired", { cause: new Error("private-provider-result") });
    vi.spyOn(f.channel, method).mockRejectedValueOnce(error);
    await expect(f.connection.reattachThread(authority, "private-native-thread", 1000)).rejects.toBe(error);
    const stage = method === "encodeBody" ? "body_encode" : method === "call" ? "rpc_wait" : "body_decode";
    const records = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[delivery-attachment] "));
    expect(records.map(line => JSON.parse(line.slice("[delivery-attachment] ".length)))).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "runtime_command_failed", stage: `command_reattach_thread_${stage}`,
        executionEnvironmentId: scope.executionEnvironmentId, controllerEpoch: f.epoch }),
    ]));
    expect(records.join("\n")).not.toContain("private-");
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); await f.close(); f.host.dispose(); }
});

it.each(["encodeBody", "sendEvent"] as const)("diagnoses the first host %s failure before detaching without retiring native work", async method => {
  const f = await diagnosticAttachment();
  const authority = { scope, runtimeId: f.host.runtimeId, controllerId: String(f.epoch) };
  try {
    await f.connection.attach(authority, () => {});
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const detach = vi.spyOn(f.host, "detach");
    const failure = new Error("sidecar_runtime_body_capacity_exceeded", { cause: new Error("private-payload") });
    if (method === "encodeBody") vi.spyOn(f.hostChannel, "encodeBody").mockRejectedValueOnce(failure);
    else vi.spyOn(f.hostChannel.peer, "sendEvent").mockRejectedValueOnce(failure);
    f.native.updateLifecycle({ state: "ready", generation: 2 });
    await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
    const records = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[delivery-attachment] "))
      .map(line => JSON.parse(line.slice("[delivery-attachment] ".length)));
    expect(records).toEqual([expect.objectContaining({ event: "codex_runtime_host_event_failed",
      stage: method === "encodeBody" ? "event_body_encode" : "event_send", controllerEpoch: f.epoch,
      frameBytes: expect.any(Number), queuedEventBytes: expect.any(Number), queuedEventCount: 1, requestedClose: true,
      errors: [{ name: "Error", code: "sidecar_runtime_body_capacity_exceeded" }, { name: "Error" }] })]);
    expect(JSON.stringify(records)).not.toMatch(/private-|runtimeId|sessionNonce/u);
    expect(f.native.lifecycleSnapshot()).toMatchObject({ state: "ready", generation: 2 });
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); await f.close(); f.host.dispose(); }
});

it("records queue pressure before rejecting an event backlog", async () => {
  const f = await diagnosticAttachment();
  const authority = { scope, runtimeId: f.host.runtimeId, controllerId: String(f.epoch) };
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  try {
    await f.connection.attach(authority, () => {});
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const encode = f.hostChannel.encodeBody.bind(f.hostChannel);
    vi.spyOn(f.hostChannel, "encodeBody").mockImplementationOnce(async value => { await blocked; return encode(value); });
    const detach = vi.spyOn(f.host, "detach");
    for (let generation = 2; generation <= 1026; generation++) f.native.updateLifecycle({ state: "ready", generation });
    await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
    const records = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[delivery-attachment] "))
      .map(line => JSON.parse(line.slice("[delivery-attachment] ".length)));
    expect(records).toEqual([expect.objectContaining({ event: "codex_runtime_host_event_failed", stage: "event_admission",
      reason: "codex_runtime_event_backlog_limit", queuedEventCount: 1024, queuedEventBytes: expect.any(Number), requestedClose: true })]);
    expect(f.native.lifecycleSnapshot()).toMatchObject({ state: "ready", generation: 1026 });
  } finally { release(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await f.close(); f.host.dispose(); }
});

it("separates slow response-body decoding from the command RPC wait", async () => {
  const f = await diagnosticAttachment();
  const authority = { scope, runtimeId: f.host.runtimeId, controllerId: String(f.epoch) };
  try {
    await f.connection.attach(authority, () => {});
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const decode = f.channel.decodeBody.bind(f.channel);
    vi.spyOn(f.channel, "decodeBody").mockImplementation(async body => { now += 1500; return await decode(body); });
    await expect(f.connection.reattachThread(authority, "private-native-thread", 1000)).resolves.toBeUndefined();
    const records = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[delivery-attachment] "))
      .map(line => JSON.parse(line.slice("[delivery-attachment] ".length)));
    expect(records).toEqual([expect.objectContaining({ event: "runtime_command_slow", stage: "command_reattach_thread_body_decode", durationMs: 1500 })]);
    expect(JSON.stringify(records)).not.toContain("private-");
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); await f.close(); f.host.dispose(); }
});

it.each(["normal", "borrowed recovery view", "cold recovery epoch"] as const)(
  "inspects a retained target through the framed %s channel without authorizing a launch", async mode => {
  const host = new CodexRuntimeHost({ scope, runtimeId: "archive-runtime" });
  const inspect = vi.spyOn(host, "prepareThreadArchive").mockResolvedValue("released");
  const attach = vi.spyOn(host, "attach"), ensure = vi.fn();
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" },
    buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const blocked = vi.fn(() => false), parked = vi.fn(() => false);
  const overrides = {
    ensure, getRuntime: () => ({ supervisor: { snapshot: () => ({ cleanupUncertainty: false }) } }),
    managedTui: { threadBlocksArchive: blocked }, canReplaceParkedLaunch: parked,
  } as unknown as Partial<CodexRuntimeHostRegistry>;
  if (mode === "cold recovery epoch") {
    const original = await attachment(host, services, overrides);
    await original.close();
  }
  const f = await attachment(host, services, overrides, mode === "cold recovery epoch" ? "recovery" : "normal");
  const channel = mode === "borrowed recovery view" ? SidecarClientSession.prototype.recoveryView.call({
    runtimeChannel: f.channel,
  } as SidecarClientSession).runtimeChannel : f.channel;
  const connection = new CodexSidecarRuntimeConnection(channel);
  const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
  const request = { applicationThreadId: "app", targetId: "template", threadId: "native", workspace: "/workspace" };
  const signal = AbortSignal.timeout(5000);
  try {
    await expect(connection.prepareThreadArchive(authority, { ...request, targetId: "unauthorized" }, signal))
      .rejects.toMatchObject({ code: "backend_policy_denied" });
    expect(inspect).not.toHaveBeenCalled();
    await expect(connection.prepareThreadArchive(authority, request, signal)).resolves.toBe("released");
    expect(inspect).toHaveBeenCalledWith("native", "/workspace", expect.any(AbortSignal), expect.any(Function));
    blocked.mockReturnValue(true);
    await expect(connection.prepareThreadArchive(authority, request, signal)).resolves.toBe("busy");
    expect(inspect).toHaveBeenCalledOnce();
    expect(attach).not.toHaveBeenCalled();
    if (mode !== "normal") await expect(connection.ensure(runtimeConfiguration)).rejects.toBeDefined();
    expect(ensure).not.toHaveBeenCalled();
  } finally { await f.close(); host.dispose(); }
});

it.each(["borrowed recovery view", "cold recovery epoch"] as const)(
  "checks the exact external endpoint and target grants before probing on a %s", async mode => {
  const external = { ...runtimeConfiguration, instance: { ...runtimeConfiguration.instance, enabled: true },
    connections: runtimeConfiguration.connections.map(profile => ({ ...profile, enabled: true })) };
  const host = new CodexRuntimeHost({ scope, runtimeId: "unregistered" });
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId,
    executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64),
    runtimeWireVersion: 1, configuration });
  const probe = vi.fn<CodexRuntimeHostRegistry["inspectUnregisteredExternalArchive"]>(async (_config, _target, _epoch, _signal, check) => {
    check(); return "busy";
  });
  const ensure = vi.fn();
  const overrides = { lookup: async () => undefined, inspectUnregisteredExternalArchive: probe, ensure };
  const digest = runtimeLaunchDigest.codex_app_server(external);
  if (mode === "cold recovery epoch") {
    const original = await attachment(host, services, overrides, "normal", digest);
    await original.close();
  }
  const f = await attachment(host, services, overrides, mode === "cold recovery epoch" ? "recovery" : "normal", digest);
  const channel = mode === "borrowed recovery view" ? SidecarClientSession.prototype.recoveryView.call({
    runtimeChannel: f.channel,
  } as SidecarClientSession).runtimeChannel : f.channel;
  const connection = new CodexSidecarRuntimeConnection(channel);
  const inspect = (config = external, profile = "connection") => connection.inspectUnregisteredExternalArchive(config, profile, "native", "/workspace", AbortSignal.timeout(2_000));
  try {
    await expect(inspect({ ...external, connection: { ...external.connection,
      channel: { ...external.connection.channel, socketPath: "/different.sock" } } })).rejects.toMatchObject({ code: "backend_policy_denied" });
    await expect(inspect(external, "ungranted")).rejects.toMatchObject({ code: "backend_policy_denied" });
    expect(probe).not.toHaveBeenCalled();
    await expect(inspect()).resolves.toBe("busy");
    expect(probe).toHaveBeenCalledWith(external, { threadId: "native", workspace: "/workspace" }, f.epoch, expect.any(AbortSignal), expect.any(Function));
    await expect(connection.ensure(external)).rejects.toBeDefined();
    expect(ensure).not.toHaveBeenCalled();
  } finally { await f.close(); host.dispose(); }
});

it("reports a parked external daemon offline only with both exact endpoint refusal and clean host evidence", async () => {
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId,
    executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test",
    artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const host = new CodexRuntimeHost({ scope, runtimeId: "parked-runtime" });
  const clean = vi.spyOn(host, "canReleaseParkedProcess").mockReturnValue(true);
  const openPrivateUnixStream = vi.fn(async () => { throw new EnvironmentEndpointUnreachableError("refused"); });
  const overrides = { getRuntime: () => ({
    supervisor: { snapshot: () => ({ state: "idle", generation: 3, cleanupUncertainty: false }) },
    configuration: runtimeConfiguration, environmentChannel: { openPrivateUnixStream },
  }), managedTui: { threadBlocksArchive: () => false } } as unknown as Partial<CodexRuntimeHostRegistry>;
  const f = await attachment(host, services, overrides, "normal", runtimeLaunchDigest.codex_app_server(runtimeConfiguration));
  const recovery = SidecarClientSession.prototype.recoveryView.call({ runtimeChannel: f.channel } as SidecarClientSession);
  const connection = new CodexSidecarRuntimeConnection(recovery.runtimeChannel);
  const inspect = () => connection.prepareThreadArchive({ scope, controllerId: String(f.epoch), runtimeId: host.runtimeId },
    { applicationThreadId: "app", targetId: "template", threadId: "native", workspace: "/workspace" }, AbortSignal.timeout(5_000));
  try {
    await expect(inspect()).resolves.toBe("offline");
    expect(openPrivateUnixStream).toHaveBeenCalledWith(scope, runtimeConfiguration.connection.channel.socketPath, expect.any(AbortSignal));
    clean.mockReturnValue(false);
    await expect(inspect()).rejects.toBeDefined();
    expect(openPrivateUnixStream).toHaveBeenCalledOnce();
    clean.mockReturnValue(true);
    const replacement = { connection: { ...runtimeConfiguration.connection,
      channel: { ...runtimeConfiguration.connection.channel, socketPath: "/provider/replacement.sock" } } };
    let entered!: () => void, proceed!: () => void;
    const connecting = new Promise<void>(resolve => { entered = resolve; });
    const refused = new Promise<void>(resolve => { proceed = resolve; });
    openPrivateUnixStream.mockImplementationOnce(async () => {
      entered();
      await refused;
      throw new EnvironmentEndpointUnreachableError("refused");
    });
    const pending = inspect();
    await connecting;
    try {
      installFixturePolicy(services, f.epoch, configuration, { roots: [], capabilities: [], backends: [
        { id: scope.backendInstanceId, kind: "codex_app_server", generation: 1, launchDigest: runtimeLaunchDigest.codex_app_server(replacement),
          targets: [{ id: "template", generation: 1 }] },
      ] });
    } finally { proceed(); }
    await expect(pending).rejects.toMatchObject({ code: "backend_inspection_authority_changed" });
    await expect(inspect()).rejects.toMatchObject({ code: "backend_policy_denied" });
    expect(openPrivateUnixStream).toHaveBeenCalledTimes(2);
  } finally { await f.close(); host.dispose(); }
});

it.each(["ready", "idle"] as const)("inspects the original %s owner after a next-launch edit and a new target grant", async state => {
  const host = new CodexRuntimeHost({ scope, runtimeId: "resident" });
  const inspect = vi.spyOn(host, "prepareThreadArchive").mockResolvedValue("released");
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId,
    executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test",
    artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const overrides = { getRuntime: () => ({ supervisor: { snapshot: () => ({ state, generation: 3 }) },
    configuration: { connection: { ownership: "owned" } } }), managedTui: { threadBlocksArchive: () => false },
    canReplaceParkedLaunch: () => state === "idle" } as unknown as Partial<CodexRuntimeHostRegistry>;
  const f = await attachment(host, services, overrides);
  const connection = new CodexSidecarRuntimeConnection(SidecarClientSession.prototype.recoveryView.call({
    runtimeChannel: f.channel,
  } as SidecarClientSession).runtimeChannel);
  const request = (targetId: string) => connection.prepareThreadArchive({ scope, controllerId: String(f.epoch), runtimeId: host.runtimeId },
    { applicationThreadId: "app", targetId, threadId: "native", workspace: "/workspace" }, AbortSignal.timeout(5_000));
  const update = (generation: number) => installFixturePolicy(services, f.epoch, configuration, { roots: [], capabilities: [], backends: [
    { id: scope.backendInstanceId, kind: "codex_app_server", generation, launchDigest: "b".repeat(64),
      targets: [{ id: "template", generation: 1 }, { id: "new", generation: 7 }] },
  ] });
  try {
    update(1);
    await expect(request("template")).resolves.toBe("released");
    await expect(request("new")).resolves.toBe("released");
    update(2);
    await expect(request("new")).rejects.toMatchObject({ code: "backend_policy_denied" });
    expect(inspect).toHaveBeenCalledTimes(state === "ready" ? 2 : 0);
  } finally { await f.close(); host.dispose(); }
});

it("rechecks the exact installed target generation before releasing native residency", async () => {
  const host = new CodexRuntimeHost({ scope, runtimeId: "archive-runtime" });
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId,
    executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test",
    artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  let entered!: () => void, proceed!: () => void;
  const inspecting = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { proceed = resolve; });
  const unsubscribe = vi.fn();
  vi.spyOn(host, "prepareThreadArchive").mockImplementation(async (_id, _workspace, _signal, assertCurrent) => {
    entered();
    await released;
    assertCurrent();
    unsubscribe();
    return "released";
  });
  const overrides = { getRuntime: () => ({ supervisor: { snapshot: () => ({ cleanupUncertainty: false }) } }),
    managedTui: { threadBlocksArchive: () => false }, canReplaceParkedLaunch: () => false } as unknown as Partial<CodexRuntimeHostRegistry>;
  const f = await attachment(host, services, overrides);
  const channel = SidecarClientSession.prototype.recoveryView.call({ runtimeChannel: f.channel } as SidecarClientSession).runtimeChannel;
  const connection = new CodexSidecarRuntimeConnection(channel);
  const request = () => connection.prepareThreadArchive({ scope, controllerId: String(f.epoch), runtimeId: host.runtimeId },
    { applicationThreadId: "app", targetId: "template", threadId: "native", workspace: "/workspace" }, AbortSignal.timeout(5_000));
  try {
    const inspection = request();
    await inspecting;
    installFixturePolicy(services, f.epoch, configuration, { roots: [], capabilities: [], backends: [
      { id: scope.backendInstanceId, kind: "codex_app_server", generation: 1, launchDigest: "a".repeat(64),
        targets: [{ id: "template", generation: 2 }] },
    ] });
    proceed();
    await expect(inspection).rejects.toMatchObject({ code: "backend_inspection_authority_changed" });
    expect(unsubscribe).not.toHaveBeenCalled();
    await expect(request()).resolves.toBe("released");
    expect(unsubscribe).toHaveBeenCalledOnce();
  } finally { proceed(); await f.close(); host.dispose(); }
});

async function diagnosticAttachment() {
  const native = new CodexSharedClientFacade({ current: () => undefined, latestGeneration: () => 1, retireGeneration: async () => {} });
  native.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId: "private-native-runtime" });
  host.bind(native);
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId,
    executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  return { ...await attachment(host, services), native, host };
}

const runtimeConfiguration = {
    instance: { id: scope.backendInstanceId, tenantId: scope.tenantId, kind: "codex_app_server" as const, label: "Codex", enabled: false, configurationRevision: 0, protocolRelease: "0.180.0" as const },
    connections: [{ id: "connection", tenantId: scope.tenantId, ownerPrincipalId: scope.principalId, templateId: "template", kind: "codex_app_server" as const, backendInstanceId: scope.backendInstanceId, executionEnvironmentId: scope.executionEnvironmentId, label: "Codex", enabled: false, configurationRevision: 0 }],
    connection: { ownership: "external" as const, channel: { type: "unix_websocket" as const, socketPath: "/provider/codex.sock" } },
  };

async function attachment(host: CodexRuntimeHost, services: PersistentSidecarServiceRegistry, overrides: Partial<CodexRuntimeHostRegistry> = {}, mode: "normal" | "recovery" = "normal", digest = "a".repeat(64)) {
  const pair = transportPair();
  const epoch = attachFixturePolicy(services, configuration, mode, { roots: [], capabilities: [], backends: [
    { id: scope.backendInstanceId, kind: "codex_app_server", generation: 1, launchDigest: digest, targets: [{ id: "template", generation: 1 }] },
  ] });
  const getExecutionPolicy = () => services.executionPolicy(epoch);
  if (mode === "normal") launchAdmission({ getExecutionPolicy }, "codex_app_server", scope.backendInstanceId, digest).bind(host);
  const leftRegistry = new SidecarOperationRegistry();
  const rightRegistry = new SidecarOperationRegistry();
  const sedes = new SidecarProtocolPeer({ role: "sedes", transport: pair.left, sessionNonce: "n".repeat(48), registry: leftRegistry });
  const sidecar = new SidecarProtocolPeer({ role: "sidecar", transport: pair.right, sessionNonce: "n".repeat(48), registry: rightRegistry });
  const left = new SidecarRuntimeChannel(sedes, leftRegistry);
  const right = new SidecarRuntimeChannel(sidecar, rightRegistry);
  const detach = registerCodexRuntimeHost({ getExecutionPolicy, registry: rightRegistry, channel: right, hosts: { lookup: async config => config.instance.id === scope.backendInstanceId ? host : undefined, get: (id: string) => { if (id !== host.runtimeId) throw new Error("unknown"); return host; }, ...overrides } as CodexRuntimeHostRegistry, services, controllerEpoch: epoch, onDetach: () => {} });
  const capabilities = rightRegistry.capabilities().map(({ capabilityId, majorVersion }) => ({ capabilityId, majorVersion }));
  registerControlV3Operations(rightRegistry, { buildId: "test", artifactSha256: "a".repeat(64), enabledSidecarCapabilities: capabilities, enabledSedesCapabilities: leftRegistry.capabilities() });
  sedes.start(); sidecar.start();
  await sedes.call(controlHelloOperation, { compression: "none", expectedBuildId: "test", expectedArtifactSha256: "a".repeat(64), supportedSidecarCapabilities: capabilities, offeredSedesCapabilities: leftRegistry.capabilities() });
  const connection = new CodexSidecarRuntimeConnection(left);
  await connection.lookup(runtimeConfiguration);
  return { detach, epoch, hostChannel: right, channel: left, closed: pair.left.closed, connection, close: async () => { detach(); services.detach(epoch); left.close(); right.close(); await sedes.close("test_complete"); } };
}

it("recovers administration after proxy close without ensuring a provider, and distinguishes absent from unavailable", async () => {
  const database = new Database(":memory:");
  initializeEmptyBackendNormalizedDatabase(database);
  const receipts = new CodexRuntimeReceiptStore(database);
  const native = new CodexSharedClientFacade({ current: () => ({ generation: 1, request: async () => undefined as never,
    requestWithReceipt: async () => { throw new CodexRpcRemoteError({ code: -32000, message: "native refused", generation: 1, method: "turn/start" }); } }), latestGeneration: () => 1, retireGeneration: async () => {} });
  native.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId: "retained" });
  host.bind(native);
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  let present = true;
  const ensure = vi.fn(async () => { throw new Error("recovery_must_not_ensure"); });
  const stop = vi.fn(async (_id: string, revision: string) => { expect(revision).toBe("confirmed"); present = false; });
  const f = await attachment(host, services, {
    ensure,
    lookup: async config => {
      if (config.connection.ownership !== "external" || config.connection.channel.type !== "unix_websocket" || config.connection.channel.socketPath !== "/provider/codex.sock") throw new Error("configuration_mismatch");
      return present ? host : undefined;
    },
    inspect: async () => ({ state: "idle", startupEnvironmentFingerprint: "a".repeat(64), incarnation: host.runtimeId, revision: "confirmed", blockers: [] }),
    stop,
  });
  const context = { database, scope: { tenantId: scope.tenantId, principalId: scope.principalId }, instance: runtimeConfiguration.instance, connections: runtimeConfiguration.connections,
    sidecarRuntime: { acquireRecovery: vi.fn(async () => ({ channel: f.channel, closed: f.closed, controllerEpoch: f.epoch, serviceIncarnation: services.serviceIncarnation, release: () => {} })) },
  };
  try {
    expect(() => codexRuntimeEnsureOperation.requestSchema.parse({ configuration: { ...runtimeConfiguration, instance: { ...runtimeConfiguration.instance, enabled: true } } })).not.toThrow();
    const proxy = new CodexRuntimeClient({ connection: f.connection, authority: { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) }, receipts: { reserve: () => { throw new Error("unused"); }, recordOutcome: () => "untracked", pending: () => [], reconcileRecordedApplicationState: () => 0, reconcileReleasedThread: () => true, compactRetiredRuntime: () => 0, releaseRejected: () => false } });
    await proxy.start();
    await proxy.close();
    const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
    receipts.reserve(authority, { operationId: "critical", method: "turn/start", requestFingerprint: "a".repeat(64), correlation: { kind: "start", applicationOperationId: "app-operation", applicationThreadId: "app-thread" } });
    await f.connection.attach(authority, () => {});
    await f.connection.submit(authority, { operationId: "critical", generation: 1, method: "turn/start", params: { threadId: "native-thread", input: [{ type: "text", text: "hello", text_elements: [] }] }, timeoutMilliseconds: 1000 });
    await f.connection.detach(authority);
    const admin = await recoverCodexRuntimeAdministration({ context, configuration: runtimeConfiguration });
    expect(host.pendingOutcomeCount()).toBe(0);
    expect(receipts.pending(authority)).toMatchObject([{ state: "recorded", outcome: { status: "failed" } }]);
    await expect(admin!.inspect()).resolves.toMatchObject({ state: "idle", incarnation: "retained" });
    const observed: CodexRuntimeEvent[] = [];
    await f.connection.attach(authority, event => observed.push(event));
    await admin!.inspect();
    native.updateLifecycle({ state: "ready", generation: 2 });
    await vi.waitFor(() => expect(observed).toContainEqual({ type: "lifecycle", lifecycle: { state: "ready", generation: 2 } }));
    await expect(recoverCodexRuntimeAdministration({ context, configuration: { ...runtimeConfiguration, connection: { ownership: "external", channel: { type: "unix_websocket", socketPath: "/wrong.sock" } } } })).rejects.toThrow();
    const staleContext = { ...context, sidecarRuntime: { acquireRecovery: async () => ({ ...await context.sidecarRuntime.acquireRecovery(), controllerEpoch: f.epoch - 1 }) } };
    await expect(recoverCodexRuntimeAdministration({ context: staleContext, configuration: runtimeConfiguration })).rejects.toThrow();
    for (const [code, reason] of [
      ["codex_runtime_confirmation_stale", "confirmation_stale"],
      ["codex_runtime_restart_blocked", "blocked"],
      ["codex_runtime_outcomes_unacknowledged", "blocked"],
      ["codex_runtime_cleanup_unproven", "cleanup_unproven"],
    ]) {
      stop.mockRejectedValueOnce(new Error(code));
      await expect(f.connection.stop(authority, "confirmed", false)).rejects.toMatchObject({
        name: "BackendRuntimeControlRejectedError", reason, cause: { code },
      });
      stop.mockRejectedValueOnce(new Error(code));
      await expect(admin!.stop({ expectedRevision: "confirmed", force: false })).rejects.toMatchObject({
        name: "BackendRuntimeControlRejectedError", reason, cause: { code },
      });
    }
    stop.mockRejectedValueOnce(new Error("native_child_exit_unproven"));
    const cleanupError = await admin!.stop({ expectedRevision: "confirmed", force: false }).catch(error => error);
    expect(cleanupError).toBeInstanceOf(Error);
    expect(cleanupError).not.toBeInstanceOf(BackendRuntimeControlRejectedError);
    stop.mockClear();
    await admin!.stop({ expectedRevision: "confirmed", force: false });
    expect(receipts.pending(authority)).toMatchObject([{ state: "recorded", outcome: { status: "failed" } }]);
    expect(database.prepare("SELECT runtime_id FROM codex_retired_runtime_receipt_fences").all()).toEqual([]);
    expect(stop).toHaveBeenCalledOnce();
    await expect(recoverCodexRuntimeAdministration({ context, configuration: runtimeConfiguration })).resolves.toBeUndefined();
    await admin!.stop({ expectedRevision: "confirmed", force: false });
    expect(stop).toHaveBeenCalledOnce();
    await expect(recoverCodexRuntimeAdministration({ context: { ...context, sidecarRuntime: { acquireRecovery: async () => { throw new Error("host_unavailable"); } } }, configuration: runtimeConfiguration })).rejects.toThrow("host_unavailable");
    expect(ensure).not.toHaveBeenCalled();
  } finally { await f.close(); database.close(); }
});

it("transfers a start first recovered during detached Stop before fencing the retired runtime", async () => {
  const database = new Database(":memory:");
  try {
    initializeEmptyBackendNormalizedDatabase(database);
    const config = parseResolvedBackendConfiguration(codexUdsConfiguration);
    const { scope: owner } = importLegacyDatabaseConfigurationFixture(database,
      { configuration: config, localWorkspaceRoots: ["/tmp"], sourceLabel: "detached-stop-fixture" }, 200);
    const profile = new BackendConfigurationRepository(database).listProfiles(owner)[0]!;
    const inventory = new InventoryRepository(database);
    const environment = inventory.updateEnvironmentAvailability(owner, profile.executionEnvironmentId, { available: true, now: 210 });
    const workspace = inventory.upsertWorkspace(owner, { environmentId: profile.executionEnvironmentId,
      canonicalPath: "/tmp/stop-fixture", displayName: "Stop fixture", project: { kind: "new", name: "Stop fixture" },
      available: true, trustState: "trusted", environmentConfigurationRevision: environment.configurationRevision, now: 211 });
    const bindings = new ConversationBindingRepository(database);
    const thread = bindings.createUnboundThread(owner, { id: "app", connectionProfileId: profile.id, workspaceId: workspace.id, title: "Recovered start", now: 220 });
    bindings.bindDiscoveredConversation(owner, thread.id, { backendConversationId: "native-thread", now: 221 });
    new SubmissionCompletionRepository(database).recordAccepted(owner, thread.id,
      { operationId: "submission", backendCorrelation: "submission", acceptedAt: 230 });
    const authority = { scope: { ...owner, executionEnvironmentId: profile.executionEnvironmentId, backendInstanceId: profile.backendInstanceId },
      runtimeId: "retained", controllerId: "1" };
    const receipts = new CodexRuntimeReceiptStore(database);
    receipts.reserve(authority, { operationId: "wire", method: "turn/start", requestFingerprint: "a".repeat(64),
      correlation: { kind: "start", applicationOperationId: "submission", applicationThreadId: thread.id } });
    const configuration = { ...runtimeConfiguration, instance: { ...runtimeConfiguration.instance, id: profile.backendInstanceId, tenantId: owner.tenantId },
      connections: [{ ...profile, enabled: profile.enabled === 1 }] };
    const acquireRecovery = async () => ({ channel: {} as SidecarRuntimeChannel, controllerEpoch: 1,
      serviceIncarnation: "service", closed: new Promise<void>(() => {}), release: () => {} });
    const connection = CodexSidecarRuntimeConnection.prototype;
    vi.spyOn(connection, "lookup").mockResolvedValue(authority.runtimeId);
    // Construction inspects once. The host retains the outcome on the subsequent Stop request.
    vi.spyOn(connection, "recoverOutcomes").mockResolvedValueOnce([]).mockResolvedValueOnce([{ status: "completed", operationId: "wire", method: "turn/start" }]);
    vi.spyOn(connection, "recoverOutcome").mockResolvedValue({ status: "completed", operationId: "wire", method: "turn/start",
      receipt: { generation: 1, inboundSequence: 2, result: { turn: { id: "native-turn" } } } });
    vi.spyOn(connection, "acknowledgeRecoveredOutcome").mockResolvedValue();
    vi.spyOn(connection, "stop").mockImplementation(async () => {
      expect(receipts.pending(authority)).toMatchObject([{ operationId: "wire", state: "recorded", outcome: { nativeTurnId: "native-turn" } }]);
    });
    const administration = await recoverCodexRuntimeAdministration({ configuration,
      context: { database, scope: owner, instance: configuration.instance, connections: configuration.connections, sidecarRuntime: { acquireRecovery } } });
    await administration!.stop({ expectedRevision: "confirmed", force: false });
    expect(receipts.pending(authority)).toEqual([]);
    expect(database.prepare(`SELECT json_extract(codex_runtime_receipts_json, '$.start.operationId') FROM submission_completion_observations`).pluck().get()).toBe("wire");
    expect(database.prepare("SELECT runtime_id FROM codex_retired_runtime_receipt_fences").pluck().all()).toEqual([authority.runtimeId]);
  } finally { vi.restoreAllMocks(); database.close(); }
});

class Queue implements AsyncIterable<SidecarFrame> {
  readonly values: SidecarFrame[] = [];
  readonly waiters: ((result: IteratorResult<SidecarFrame>) => void)[] = [];
  ended = false;
  push(value: SidecarFrame) {
    const waiter = this.waiters.shift();
    waiter ? waiter({ value, done: false }) : this.values.push(value);
  }
  end() {
    this.ended = true;
    for (const waiter of this.waiters.splice(0))
      waiter({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SidecarFrame> {
    return {
      next: async () => {
        const value = this.values.shift();
        return value
          ? { value, done: false }
          : this.ended
            ? { value: undefined, done: true }
            : await new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

class Transport implements SidecarFrameTransport {
  commitCompression(_mode: "none" | "zstd"): void {}
  readonly sizes: number[] = [];
  readonly assurance = { kind: "memory", carrierGeneration: 1 };
  readonly queue = new Queue();
  readonly frames = this.queue;
  readonly closed: Promise<SidecarTransportClosure>;
  resolve!: (closure: SidecarTransportClosure) => void;
  peer?: Transport;
  constructor() {
    this.closed = new Promise((resolve) => {
      this.resolve = resolve;
    });
  }
  async send(bytes: Uint8Array, _options: SidecarFrameSendOptions) {
    if (!this.peer) throw new SidecarFrameWriteError("closed", "not_sent");
    this.sizes.push(bytes.byteLength);
    this.peer.queue.push({ bytes: Uint8Array.from(bytes) });
    return { disposition: "sent" as const };
  }
  async close(reason: string) {
    this.queue.end();
    this.resolve({ reason });
    if (this.peer) {
      this.peer.queue.end();
      this.peer.resolve({ reason });
    }
  }
}
function transportPair() {
  const left = new Transport();
  const right = new Transport();
  left.peer = right;
  right.peer = left;
  return { left, right };
}

it("permits existing Codex reads and exact pending replies during recovery while rejecting new work", async () => {
  let sequence = 0;
  const calls: string[] = [];
  const retainedMetadata = { thread: { ...metadata("retained").thread, historyMode: "legacy" } };
  const native = new CodexSharedClientFacade({ current: () => ({ generation: 1,
    request: async () => undefined as never,
    requestWithReceipt: async (method) => {
      calls.push(method.method);
      const result = method.method === "thread/start" ? {
        ...retainedMetadata, model: "gpt-5.6", modelProvider: "openai", serviceTier: "default", cwd: "/workspace",
        runtimeWorkspaceRoots: ["/workspace"], instructionSources: [], approvalPolicy: "never", approvalsReviewer: "user",
        sandbox: { type: "readOnly", networkAccess: false }, activePermissionProfile: { id: ":read-only", extends: null },
        reasoningEffort: "low", multiAgentMode: "explicitRequestOnly",
      } : retainedMetadata;
      return { generation: 1, inboundSequence: ++sequence, result: method.decodeResult(result) };
    },
  }), latestGeneration: () => 1, retireGeneration: async () => {} });
  native.updateLifecycle({ state: "ready", generation: 1 });
  const host = new CodexRuntimeHost({ scope, runtimeId: "retained-runtime" }); host.bind(native);
  const original = { scope, runtimeId: host.runtimeId, controllerId: "original" };
  await host.attach(original, () => {});
  await host.submit(original, { operationId: "start-existing", generation: 1, method: "thread/start", params: {}, timeoutMilliseconds: 1000 });
  await vi.waitFor(async () => expect(await host.outcome(original, "start-existing")).toMatchObject({ status: "completed" }));
  const services = new PersistentSidecarServiceRegistry({ scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration });
  const f = await attachment(host, services, {}, "recovery");
  const authority = { scope, runtimeId: host.runtimeId, controllerId: String(f.epoch) };
  try {
    await f.connection.attach(authority, () => {});
    expect(await f.connection.reattachThread(authority, "retained", 1000)).toBeDefined();
    expect(await f.connection.reattachThread(authority, "unknown", 1000)).toBeUndefined();
    await expect(f.connection.submit(authority, { operationId: "retained-read", generation: 1, method: "thread/read", params: { threadId: "retained", includeTurns: false }, timeoutMilliseconds: 1000 })).resolves.toMatchObject({ status: "completed" });
    await expect(f.connection.submit(authority, { ...request, method: "thread/read", params: { threadId: "unknown", includeTurns: false } })).rejects.toThrow();
    await expect(f.connection.submit(authority, request)).rejects.toThrow();
    const params = decodeCodexServerRequestParams("item/tool/requestUserInput", { threadId: "retained", turnId: "turn", itemId: "item", questions: [], isBlocking: false });
    const response = Promise.resolve(host.serverRequests.handlersForGeneration(1)["item/tool/requestUserInput"]!({ generation: 1, sequence: 1,
      id: "question", method: "item/tool/requestUserInput", params, signal: new AbortController().signal }));
    await expect(f.connection.respond(authority, { generation: 1, requestId: "question", result: { answers: { prompt: { answers: ["go"] } } } })).rejects.toThrow();
    await f.connection.respond(authority, { generation: 1, requestId: "question", result: { answers: {} } });
    const approvalMethod = "item/commandExecution/requestApproval";
    const approval = Promise.resolve(host.serverRequests.handlersForGeneration(1)[approvalMethod]!({
      generation: 1, sequence: 2, id: "approval", method: approvalMethod, signal: new AbortController().signal,
      params: decodeCodexServerRequestParams(approvalMethod, { threadId: "retained", turnId: "turn", itemId: "item", kind: "command",
        startedAtMs: 1, command: "pwd", cwd: "/workspace", availableDecisions: ["accept", "decline"] }),
    }));
    await expect(f.connection.respond(authority, { generation: 1, requestId: "approval", result: { decision: "accept" } })).rejects.toThrow();
    await f.connection.respond(authority, { generation: 1, requestId: "approval", result: { decision: "decline" } });
    await expect(approval).resolves.toEqual({ decision: "decline" });
    await expect(response).resolves.toEqual({ answers: {} });
    await expect(f.connection.respond(authority, { generation: 1, requestId: "unknown", result: { answers: {} } })).rejects.toThrow();
    expect(calls.every(method => method === "thread/start" || method === "thread/read")).toBe(true);
    expect(calls.filter(method => method === "thread/start")).toHaveLength(1);
  } finally { await f.close(); }
});
