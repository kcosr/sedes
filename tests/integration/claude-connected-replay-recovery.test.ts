import { attachFixturePolicy } from "../helpers/execution-policy-fixture.js";
import { runtimeLaunchDigest } from "../../src/server/backends/provider-launch-digest.js";
import { createSidecarFramedCarrier } from "../helpers/persistent-sidecar-framed-fixture.js";
import { createInMemoryOutputArtifactPublisher } from "../helpers/output-artifact-publisher.js";
import { freshNormalizedDatabase } from "../support/database-snapshot.js";
import { ClaudeConversationHandle } from "../../src/server/backends/claude/claude-conversation-handle.js";
import { ClaudeThreadRepository } from "../../src/server/backends/claude/claude-thread-repository.js";
import { compileBackendModelPolicy } from "../../src/server/backends/model-policy.js";
import { NO_USAGE_SINK } from "../../src/server/usage/contracts.js";

import type { BackendProviderStartedReply } from "../../src/shared/protocol/backend.js";
import type { EnvironmentVariableOverrides } from "../../src/shared/protocol/environment-variables.js";
import { configurationFingerprint } from "../../src/server/config/configuration-fingerprint.js";
import { randomUUID } from "node:crypto";
import type { SDKMessage, SDKResultError, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeRuntimeClient, ClaudeRuntimeSessionOptions } from "../../src/server/backends/claude/claude-runtime-client.js";
import { ClaudePersistentRuntimeClient } from "../../src/server/backends/claude/runtime/claude-remote-runtime-client.js";
import { ClaudePersistentRuntimeRegistry } from "../../src/server/backends/claude/runtime/claude-persistent-runtime-registry.js";
import { claudePersistentAttachmentSchema, type ClaudePersistentEvent } from "../../src/server/backends/claude/runtime/claude-persistent-runtime-wire.js";
import { ClaudeSidecarRuntimeConnection, registerClaudePersistentRuntimeHost } from "../../src/server/backends/claude/runtime/claude-sidecar-runtime.js";
import type { ExecutionEnvironmentChannelProvider } from "../../src/server/execution/environment-channel.js";
import { PersistentSidecarServiceRegistry } from "../../src/server/sidecar/persistent-sidecar-service-registry.js";
import type { SidecarRuntimeLease, SidecarRuntimeProvider } from "../../src/server/sidecar/runtime-channel.js";
import { describeProviderStartedReplyConformance, historicalProviderReply } from "../support/provider-started-reply-conformance.js";
import { type BackgroundAgentRun, backgroundAgentTool, backgroundAgentStarted, backgroundAgentNotice, backgroundAgentResult } from "../helpers/claude-background-reply-frames.js";
import { createFakePersistentClaudeRuntime } from "../helpers/persistent-claude-fixture.js";

const scope = { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "ssh-environment", backendInstanceId: "claude-remote" };
const configuration = { ...scope, executablePath: "/provider/claude", configDirectory: "/provider/.claude", initializationTimeoutMs: 5_000 };
const serviceConfiguration = { environmentRevision: 1, operationsRevision: 1 };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const native = createFakePersistentClaudeRuntime();
  const archive = vi.fn(async (_record: unknown) => {});
  const services = new PersistentSidecarServiceRegistry({
    scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64),
    runtimeWireVersion: 1, configuration: serviceConfiguration, recordAbandonment: archive,
  });
  const createRuntime = vi.fn(() => native.runtime);
  const hosts = new ClaudePersistentRuntimeRegistry({
    scope, executionEnvironmentId: scope.executionEnvironmentId,
    environmentChannel: {} as ExecutionEnvironmentChannelProvider, environment: {}, services,
    artifact: async () => { throw new Error("test_provider_must_not_launch_artifact"); },
    createRuntime,
  });
  let current: SidecarRuntimeLease | undefined;
  const sidecarRuntime: SidecarRuntimeProvider = {
    acquireExisting: async () => { throw new Error("unused_existing_carrier_admission"); },
    acquire: vi.fn(async signal => {
      signal?.throwIfAborted();
      if (!current) throw new Error("test_carrier_unavailable");
      return current;
    }),
  };
  const clients: ClaudePersistentRuntimeClient[] = [];
  const carriers: { close(): Promise<void> }[] = [];
  async function attach() {
    const carrier = await createSidecarFramedCarrier();
    const controllerEpoch = attachFixturePolicy(services, serviceConfiguration, "normal", {
      roots: [{id:"workspace-root", path:"/workspace",generation:1}], capabilities:[],
      backends:[{id:scope.backendInstanceId, kind:"claude_agent_sdk",generation:2,
        launchDigest:runtimeLaunchDigest.claude_agent_sdk(configuration),targets:[{id:"profile",generation:3}]}],
    });
    const detach = registerClaudePersistentRuntimeHost({
      registry: carrier.hostRegistry, channel: carrier.hostChannel, hosts, controllerEpoch,
      getExecutionPolicy: () => services.executionPolicy(controllerEpoch),
      onDetach: () => services.detach(controllerEpoch),
    });
    await carrier.start();
    let disconnected!: () => void;
    const lease: SidecarRuntimeLease = {
      channel: carrier.mainChannel, controllerEpoch, serviceIncarnation: services.serviceIncarnation,
      closed: new Promise<void>(resolve => { disconnected = resolve; }), release: vi.fn(),
    };
    current = lease;
    const attached = {
      ...carrier, lease,
      connection: new ClaudeSidecarRuntimeConnection(carrier.mainChannel, scope.backendInstanceId),
      async close() {
        if (current === lease) current = undefined;
        detach();
        disconnected();
        await carrier.close();
      },
    };
    carriers.push(attached);
    return attached;
  }
  function client(startupEnvironmentVariables?: EnvironmentVariableOverrides) {
    const value = new ClaudePersistentRuntimeClient({ ...configuration, scope, sidecarRuntime, startupEnvironmentVariables });
    clients.push(value);
    return value;
  }
  async function stop(force: boolean) {
    const status = services.status();
    await services.stop({
      expectedServiceIncarnation: status.serviceIncarnation, controllerEpoch: status.controllerEpoch,
      expectedConfiguration: serviceConfiguration, expectedResourcesFingerprint: status.resourcesFingerprint,
      force, reason: "test_explicit_service_stop",
    });
  }
  cleanups.push(async () => {
    for (const client of clients) await client.close();
    for (const carrier of carriers) await carrier.close();
    await native.runtime.close();
  });
  return { ...native, services, hosts, attach, client, stop, archive, createRuntime };
}

function sessionOptions(sessionId: string, overrides: Partial<ClaudeRuntimeSessionOptions> = {}): ClaudeRuntimeSessionOptions {
  return { executablePath: configuration.executablePath, initializationTimeoutMs: 5_000,
    sessionId, cwd: "/workspace", launch: "new", environment: {}, onMessage: vi.fn(), ...overrides };
}
function delta(sessionId: string, text: string): SDKMessage {
  return { type: "stream_event", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
}
function acceptedInput(sessionId: string, operation: { operationId: string; content: string }) {
  return { type: "user", uuid: operation.operationId, session_id: sessionId,
    parent_tool_use_id: null, message: { role: "user", content: operation.content } };
}


function completed(sessionId: string, index: number): SDKMessage {
  return { type: "assistant", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
    message: { id: `assistant-${index}`, type: "message", role: "assistant", model: "claude-sonnet-4-6",
      content: [{ type: "text", text: `Completed work ${index}` }], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } } as SDKMessage;
}

function stream(sessionId: string, event: unknown): SDKMessage {
  return { type: "stream_event", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, event } as SDKMessage;
}

describe("connected Claude replay reclamation recovery", () => {
  it.each([false, true])("reads multiple history pages through the remote carrier (stopped=%s)", async stopped => {
    const f = await fixture();
    const carrier = await f.attach();
    const client = f.client();
    const sessionId = randomUUID();
    const runtimeId = await carrier.connection.ensure(configuration);
    carrier.connection.onEvent(runtimeId, () => {});
    await carrier.connection.execute({ runtimeId, controllerEpoch: carrier.lease.controllerEpoch,
      action: "open", replay: "full", request: { queryId: sessionId, sessionId, cwd: "/workspace",
        launch: "new", environment: {}, enableCanUseTool: false } });
    const history = Array.from({ length: 3 }, (_, index) => ({
      type: "assistant", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, parent_agent_id: null,
      message: { id: `paged-${index}`, role: "assistant", content: [{ type: "text", text: `${index}:` + "x".repeat(2 * 1024 * 1024) }] },
    } as SessionMessage));
    f.runtime.getSessionInfo.mockResolvedValue({ sessionId, lastModified: 1, fileSize: 1 } as never);
    f.runtime.getSessionMessages.mockResolvedValue(history);
    if (stopped) {
      const native = f.sessions[0]!;
      // A late unadopted output keeps the intentionally stopped host available
      // for the existing recovery handoff, after its worker is gone.
      f.runtime.close.mockImplementationOnce(async () => {
        await native.emit(delta(sessionId, "late output"));
        await native.close();
      });
      await expect(f.hosts.get(runtimeId).stop()).rejects.toThrow("sidecar_resource_handoff_pending");
      expect(native.closed).toBe(true);
      f.runtime.getSessionMessages.mockRejectedValue(new Error("worker has stopped"));
      f.runtime.getSessionMessagesPage.mockRejectedValue(new Error("worker has stopped"));
    }
    const changed = history.map((message, index) => ({ ...message,
      message: { ...(message.message as Record<string, unknown>), content: [{ type: "text", text: `rewritten-${index}` }] } }));
    const readPage = client.getSessionMessagesPage.bind(client);
    let rewritten = false;
    vi.spyOn(client, "getSessionMessagesPage").mockImplementation(async (...args) => {
      const page = await readPage(...args);
      if (!stopped && !rewritten && page.nextCursor) {
        rewritten = true;
        f.runtime.getSessionMessages.mockResolvedValue(changed);
      }
      return page;
    });
    // Even a native prefix rewrite after page one cannot splice the captured
    // acquisition. A later acquisition observes the new provider history.
    await expect(client.getSessionMessages(sessionId, { dir: "/workspace" }, {})).resolves.toEqual(history);
    if (!stopped) {
      expect(f.runtime.getSessionMessagesPage.mock.calls.length).toBeGreaterThan(1);
      await expect(client.getSessionMessages(sessionId, { dir: "/workspace" }, {})).resolves.toEqual(changed);
    }
  }, 30_000);

  it.each([false, true])("reports native transcript presence through the remote carrier (stopped=%s)", async stopped => {
    const f = await fixture();
    const carrier = await f.attach();
    const client = f.client();
    const sessionId = randomUUID();
    const runtimeId = await carrier.connection.ensure(configuration);
    carrier.connection.onEvent(runtimeId, () => {});
    await carrier.connection.execute({ runtimeId, controllerEpoch: carrier.lease.controllerEpoch,
      action: "open", replay: "full", request: { queryId: sessionId, sessionId, cwd: "/workspace",
        launch: "new", environment: {}, enableCanUseTool: false } });
    // Only Sedes' startup message was persisted, so the SDK reports no metadata.
    f.runtime.getSessionInfo.mockResolvedValue(undefined);
    f.runtime.hasSessionTranscript.mockResolvedValue(true);
    if (stopped) {
      const native = f.sessions[0]!;
      f.runtime.close.mockImplementationOnce(async () => {
        await native.emit(delta(sessionId, "late output"));
        await native.close();
      });
      await expect(f.hosts.get(runtimeId).stop()).rejects.toThrow("sidecar_resource_handoff_pending");
      f.runtime.hasSessionTranscript.mockRejectedValue(new Error("worker has stopped"));
    }
    await expect(client.hasSessionTranscript(sessionId, { dir: "/workspace" }, {})).resolves.toBe(true);
    expect(f.runtime.hasSessionTranscript).toHaveBeenCalledWith(sessionId, { dir: "/workspace" }, {});
    if (stopped) {
      await expect(client.hasSessionTranscript(sessionId, { dir: "/elsewhere" }, {}))
        .rejects.toThrow();
    } else {
      f.runtime.hasSessionTranscript.mockResolvedValue(false);
      await expect(client.hasSessionTranscript(randomUUID(), { dir: "/workspace" }, {})).resolves.toBe(false);
    }
  }, 30_000);

  it.each([false, true])("hydrates reclaimed history and an unfinished response after main replacement (usage=%s)", async enabled => {
    const f = await fixture();
    const firstCarrier = await f.attach();
    const firstClient = f.client();
    const sessionId = randomUUID();
    const received: SDKMessage[] = [];
    const first = firstClient.createSession(sessionOptions(sessionId, {
      applicationThreadId: "thread",
      canUseTool: async () => ({ behavior: "deny", message: "No tool request expected in this fixture." }),
      onMessage: message => { received.push(message); },
    }));
    await first.start();
    const native = f.sessions[0]!;
    const operation = { operationId: randomUUID(), content: "Continue working through many steps" };
    await first.send(operation);
    const user = acceptedInput(sessionId, operation) as SDKMessage;
    const history: SessionMessage[] = [{ ...user, parent_agent_id: null } as SessionMessage];
    f.runtime.getSessionMessages.mockImplementation(async () => [...history]);
    // Complete native content is available in history before each live frame,
    // but no foreground terminal result arrives during this whole test.
    for (let index = 0; index < 1100; index++) {
      const message = completed(sessionId, index);
      history.push({ ...message, parent_agent_id: null } as SessionMessage);
      await native.emit(message);
      if (index % 50 === 0) await vi.waitFor(() =>
        expect(received.filter(message => message.type === "assistant")).toHaveLength(index + 1),
      { timeout: 5000, interval: 5 });
    }
    await vi.waitFor(() => expect(received.filter(message => message.type === "assistant")).toHaveLength(1100), { timeout: 5000 });
    await vi.waitFor(() => expect(f.runtime.getSessionMessages).toHaveBeenCalled(), { timeout: 7000 });
    await native.emit(stream(sessionId, { type: "message_start", message: { id: "unfinished" } }));
    await native.emit(stream(sessionId, { type: "content_block_start", index: 0, content_block: { type: "text", text: "Unfinished " } }));
    await native.emit(delta(sessionId, "prefix"));
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual(["active_work"]));
    const runtimeId = f.services.status().resources[0]!.resourceId;
    await firstClient.close();
    await firstCarrier.close();
    expect(native.closed).toBe(false);

    const secondCarrier = await f.attach();
    expect(await secondCarrier.connection.lookup(configuration, secondCarrier.lease.controllerEpoch)).toBe(runtimeId);
    const attachment = claudePersistentAttachmentSchema.parse(await secondCarrier.connection.execute({
      runtimeId, controllerEpoch: secondCarrier.lease.controllerEpoch, action: "attach", replay: "full", request: { sessionId },
    }));
    expect(attachment.events.filter(event => event.payload.kind === "message" && event.payload.message.uuid === history[1]!.uuid)).toEqual([]);
    expect(attachment.events.some(event => event.payload.kind === "message" && event.payload.message.type === "stream_event")).toBe(true);

    const database = freshNormalizedDatabase();
    // Only provider settings are under test; application inventory is not used.
    database.pragma("foreign_keys = OFF");
    cleanups.push(async () => { database.close(); });
    const settings = new ClaudeThreadRepository(database);
    const binding = { ...scope, ownerPrincipalId: scope.principalId, applicationThreadId: "thread", connectionProfileId: "profile",
      backendConversationId: sessionId, createdAt: "2026-09-24T00:00:00.000Z" };
    settings.initialize(scope, binding.applicationThreadId, binding,
      { model: "claude-sonnet-4-6", effort: "low", permissionMode: "default" }, 1);
    const client = f.client();
    const handle = new ClaudeConversationHandle({
      usage: { ...NO_USAGE_SINK, enabled }, nativeNamespace: "test", binding, canonicalWorkspacePath: "/workspace", workspaceId: "workspace",
      opaqueBindingDetail: '{"version":1}', runtimeClient: client, executablePath: configuration.executablePath, initializationTimeoutMs: 5000,
      permissionPolicy: { allowedModes: ["default"] }, modelPolicy: compileBackendModelPolicy({ type: "catalog" }, "model_effort"),
      queryGeneration: 2, attachmentProvenanceKey: new Uint8Array(32).fill(1), outputArtifacts: createInMemoryOutputArtifactPublisher(), settings,
      forkBoundaryAuthentication: { installationKey: new Uint8Array(32).fill(2), ...scope }, childEnvironment: {},
      loadInitialMessages: () => client.getSessionMessages(sessionId, { dir: "/workspace" }, {}), resumeSession: true, releaseSession: () => {},
    });
    cleanups.push(async () => { await handle.close(); });
    const restored = await handle.establishProjection({ signal: new AbortController().signal });
    const items = Object.values(restored.snapshot.itemsById);
    expect(items.filter(item => item.semanticKind === "assistant_message" && item.markdown.text.startsWith("Completed work "))).toHaveLength(1100);
    expect(items.filter(item => "markdown" in item && item.markdown.text === "Completed work 0")).toHaveLength(1);
    expect(items.filter(item => "markdown" in item && item.markdown.text === "Unfinished prefix")).toHaveLength(1);
    expect(restored.snapshot.runState).toBe("running");
    await native.emit(delta(sessionId, " continues"));
    await vi.waitFor(async () => {
      const updated = await handle.establishProjection({ signal: new AbortController().signal });
      expect(Object.values(updated.snapshot.itemsById).filter(item => "markdown" in item && item.markdown.text === "Unfinished prefix continues")).toHaveLength(1);
    });
    // Same-main reconnect must replay only the missing suffix, preserving its
    // already-restored history and partial text without duplicating either.
    await secondCarrier.close();
    await native.emit(delta(sessionId, " after reconnect"));
    await f.attach();
    await client.attachment();
    await vi.waitFor(async () => {
      const updated = await handle.establishProjection({ signal: new AbortController().signal });
      const items = Object.values(updated.snapshot.itemsById);
      expect(items.filter(item => "markdown" in item && item.markdown.text === "Unfinished prefix continues after reconnect")).toHaveLength(1);
      expect(items.filter(item => item.semanticKind === "assistant_message" && item.markdown.text.startsWith("Completed work "))).toHaveLength(1100);
    }, { timeout: 5000 });
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
    expect(native.send).toHaveBeenCalledTimes(1);
    expect(native.closed).toBe(false);
  }, 30_000);
});

function lifecycle(sessionId: string, operationId: string, state: "queued" | "started" | "cancelled"): SDKMessage {
  return { type: "command_lifecycle", command_uuid: operationId, state, uuid: randomUUID(), session_id: sessionId } as unknown as SDKMessage;
}

describe("Stop after main replacement", () => {
  it("withdraws a steer only the replaced main sent, before interrupting, so it never runs after the Stop", async () => {
    const f = await fixture();
    const firstCarrier = await f.attach();
    const firstClient = f.client();
    const sessionId = randomUUID();
    // The same query authority a Claude handle opens with.
    const first = firstClient.createSession(sessionOptions(sessionId, {
      applicationThreadId: "thread",
      canUseTool: async () => ({ behavior: "deny", message: "No tool request expected in this fixture." }),
    }));
    await first.start();
    const native = f.sessions[0]!;
    const turn = { operationId: randomUUID(), content: "Run the long task." };
    const steer = { operationId: randomUUID(), content: "Also check the lexer.", priority: "next" as const };
    await first.send(turn);
    await native.emit({ type: "system", subtype: "session_state_changed", state: "running", uuid: randomUUID(), session_id: sessionId } as SDKMessage);
    await native.emit(lifecycle(sessionId, turn.operationId, "started"));
    await first.send(steer);
    await native.emit(lifecycle(sessionId, steer.operationId, "queued"));
    f.runtime.getSessionMessages.mockResolvedValue([{ ...acceptedInput(sessionId, turn), parent_agent_id: null } as SessionMessage]);
    // Main restarts while Claude still holds the steer.
    await firstClient.close();
    await firstCarrier.close();

    await f.attach();
    const database = freshNormalizedDatabase();
    // Only provider settings are under test; application inventory is not used.
    database.pragma("foreign_keys = OFF");
    cleanups.push(async () => { database.close(); });
    const settings = new ClaudeThreadRepository(database);
    const binding = { ...scope, ownerPrincipalId: scope.principalId, applicationThreadId: "thread", connectionProfileId: "profile",
      backendConversationId: sessionId, createdAt: "2026-09-26T00:00:00.000Z" };
    settings.initialize(scope, binding.applicationThreadId, binding,
      { model: "claude-sonnet-4-6", effort: "low", permissionMode: "default" }, 1);
    const client = f.client();
    const handle = new ClaudeConversationHandle({
      usage: NO_USAGE_SINK, nativeNamespace: "test", binding, canonicalWorkspacePath: "/workspace", workspaceId: "workspace",
      opaqueBindingDetail: '{"version":1}', runtimeClient: client, executablePath: configuration.executablePath, initializationTimeoutMs: 5000,
      permissionPolicy: { allowedModes: ["default"] }, modelPolicy: compileBackendModelPolicy({ type: "catalog" }, "model_effort"),
      queryGeneration: 2, attachmentProvenanceKey: new Uint8Array(32).fill(1), outputArtifacts: createInMemoryOutputArtifactPublisher(), settings,
      forkBoundaryAuthentication: { installationKey: new Uint8Array(32).fill(2), ...scope }, childEnvironment: {},
      loadInitialMessages: () => client.getSessionMessages(sessionId, { dir: "/workspace" }, {}), resumeSession: true, releaseSession: () => {},
    });
    cleanups.push(async () => { await handle.close(); });
    const restored = await handle.establishProjection({ signal: new AbortController().signal });
    expect(restored.snapshot.runState).toBe("running");
    native.cancelQueuedInput.mockImplementation(async operationId => {
      await native.emit(lifecycle(sessionId, operationId, "cancelled"));
      return true;
    });
    await handle.interrupt({ applicationOperationId: randomUUID(), deadlineAt: Date.now() + 30_000});
    // Claude's owner withdrew it exactly once; this handle never knew it.
    expect(native.cancelQueuedInput.mock.calls.map(([operationId]) => [operationId])).toEqual([[steer.operationId]]);
    expect(native.interrupt).toHaveBeenCalledOnce();
    expect(native.cancelQueuedInput.mock.invocationCallOrder[0]).toBeLessThan(native.interrupt.mock.invocationCallOrder[0]!);
    expect(handle.withdrewSubmission(steer.operationId)).toBe(false);
    await expect(client.submissionDisposition({ sessionId, cwd: "/workspace", operationId: steer.operationId })).resolves.toBe("cancelled");
    expect(f.runtime.createSession).toHaveBeenCalledOnce();
  }, 30_000);
});

function threadSettings(sessionId: string) {
  const database = freshNormalizedDatabase();
  // Only provider settings are under test; application inventory is not used.
  database.pragma("foreign_keys = OFF");
  cleanups.push(async () => { database.close(); });
  const settings = new ClaudeThreadRepository(database);
  const binding = { ...scope, ownerPrincipalId: scope.principalId, applicationThreadId: "thread", connectionProfileId: "profile",
    backendConversationId: sessionId, createdAt: "2026-09-26T00:00:00.000Z" };
  settings.initialize(scope, binding.applicationThreadId, binding,
    { model: "claude-sonnet-4-6", effort: "low", permissionMode: "default" }, 1);
  // This query generation already applied and confirmed every setting.
  settings.confirmEffectiveModel(scope, binding.applicationThreadId, { expectedRevision: 0, model: "claude-sonnet-4-6", queryGeneration: 2, now: 2 });
  settings.confirmEffectiveEffort(scope, binding.applicationThreadId, { expectedRevision: 1, effort: "low", queryGeneration: 2, now: 3 });
  settings.confirmEffectivePermissionMode(scope, binding.applicationThreadId, { expectedRevision: 2, permissionMode: "default",
    classification: "recognized", queryGeneration: 2, now: 4 });
  return { settings, binding };
}
function claudeHandle(client: ClaudeRuntimeClient, thread: ReturnType<typeof threadSettings>, resumeSession: boolean) {
  const handle = new ClaudeConversationHandle({
    usage: NO_USAGE_SINK, nativeNamespace: "test", binding: thread.binding, canonicalWorkspacePath: "/workspace", workspaceId: "workspace",
    opaqueBindingDetail: '{"version":1}', runtimeClient: client, executablePath: configuration.executablePath, initializationTimeoutMs: 5000,
    permissionPolicy: { allowedModes: ["default"] }, modelPolicy: compileBackendModelPolicy({ type: "catalog" }, "model_effort"),
    queryGeneration: 2, attachmentProvenanceKey: new Uint8Array(32).fill(1), outputArtifacts: createInMemoryOutputArtifactPublisher(), settings: thread.settings,
    forkBoundaryAuthentication: { installationKey: new Uint8Array(32).fill(2), ...scope }, childEnvironment: {},
    loadInitialMessages: () => client.getSessionMessages(thread.binding.backendConversationId, { dir: "/workspace" }, {}),
    resumeSession, releaseSession: () => {},
  });
  cleanups.push(async () => { await handle.close(); });
  return handle;
}

describe("steer placement over the persistent owner", () => {
  const snapshot = async (handle: ClaudeConversationHandle) => (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;
  const items = (value: Awaited<ReturnType<typeof snapshot>>) => value.orderedBackendTurnIds.map(turnId =>
    value.turnsById[turnId]!.orderedBackendItemIds.map(id => {
      const item = value.itemsById[id]!;
      return item.semanticKind === "user_message" ? `user:${item.deliveryOperationId}` : item.semanticKind;
    }));

  it("shows a steer in place when Claude starts it, and a replacement main keeps that placement", async () => {
    const f = await fixture();
    const firstCarrier = await f.attach();
    const sessionId = randomUUID();
    const thread = threadSettings(sessionId);
    const first = randomUUID(), steer = randomUUID();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => { warn.mockRestore(); });
    f.runtime.getSessionMessages.mockResolvedValue([]);
    const firstClient = f.client();
    const handle = claudeHandle(firstClient, thread, false);
    await snapshot(handle);
    const native = f.sessions[0]!;
    const submitted = handle.submit({ applicationOperationId: first, mutationId: "first", reconciliationToken: "first-receipt",
      source: { kind: "user" }, text: "Run the long task.", contextExcerpts: [], taskContexts: [], attachments: [] });
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledTimes(1));
    await native.emit({ type: "system", subtype: "session_state_changed", state: "running", uuid: randomUUID(), session_id: sessionId } as SDKMessage);
    await native.emit(lifecycle(sessionId, first, "started"));
    await submitted;
    const call = { type: "assistant", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
      message: { id: "msg-tool", type: "message", role: "assistant", model: "claude-sonnet-4-6",
        content: [{ type: "tool_use", id: "toolu-fold", name: "Bash", input: { command: "true" } }], stop_reason: "tool_use", stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 } } } as unknown as SDKMessage;
    const toolResult = { type: "user", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-fold", content: "done" }] } } as unknown as SDKMessage;
    const answer = { type: "assistant", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
      message: { id: "msg-final", type: "message", role: "assistant", model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "Done with the correction." }], stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 } } } as unknown as SDKMessage;
    await native.emit(call);
    await expect(handle.steer({ applicationOperationId: steer, mutationId: "steer", reconciliationToken: "steer-receipt",
      target: { kind: "conversation" }, text: "Use the revised approach", contextExcerpts: [], taskContexts: [], attachments: [] }))
      .resolves.toMatchObject({ status: "pending_materialization" });
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledTimes(2));
    await native.emit(lifecycle(sessionId, steer, "queued"));
    await native.emit(toolResult);
    await native.emit(lifecycle(sessionId, steer, "started"));
    // Shown where Claude took it, while the turn still runs.
    await vi.waitFor(async () => expect(items(await snapshot(handle))).toEqual([[`user:${first}`, "command", `user:${steer}`]]));
    const turnId = (await snapshot(handle)).orderedBackendTurnIds[0]!;
    expect(await snapshot(handle)).toMatchObject({ runState: "running", activeBackendTurnId: turnId });
    expect(handle.hasUnconfirmedSubmission(steer)).toBe(false);
    expect(thread.settings.listSteerOperations(scope, thread.binding.applicationThreadId).get(steer)).toBe(first);

    // Main is replaced before the turn ends; Claude answers meanwhile.
    await handle.close();
    await firstClient.close();
    await firstCarrier.close();
    await native.emit(answer);
    await f.attach();
    const history = [
      { ...acceptedInput(sessionId, { operationId: first, content: "Run the long task." }), parent_agent_id: null },
      { ...call, parent_agent_id: null }, { ...toolResult, parent_agent_id: null },
      { ...acceptedInput(sessionId, { operationId: steer, content: "Use the revised approach" }), parent_agent_id: null, isQueuedCommand: true },
      { ...answer, parent_agent_id: null },
    ] as unknown as SessionMessage[];
    f.runtime.getSessionMessages.mockResolvedValue(history);
    const replacement = claudeHandle(f.client(), thread, true);
    const restored = await snapshot(replacement);
    expect(items(restored)).toEqual([[`user:${first}`, "command", `user:${steer}`, "assistant_message"]]);
    expect(restored).toMatchObject({ runState: "running", activeBackendTurnId: turnId });
    await native.emit({ type: "result", subtype: "success", uuid: randomUUID(), session_id: sessionId,
      user_message_uuid: steer, user_message_uuids: [first, steer], num_turns: 2, terminal_reason: "completed",
      result: "Done", is_error: false, usage: {}, modelUsage: {}, permission_denials: [] } as unknown as SDKMessage);
    await vi.waitFor(async () => expect((await snapshot(replacement)).runState).toBe("idle"));
    const settled = await snapshot(replacement);
    expect(items(settled)).toEqual([[`user:${first}`, "command", `user:${steer}`, "assistant_message"]]);
    expect(settled.turnsById[turnId]).toMatchObject({ status: "completed", completionCorrelations: [first, steer] });
    expect(warn.mock.calls.filter(([code]) => code === "claude_steer_placement_conflict")).toEqual([]);
    expect(native.send).toHaveBeenCalledTimes(2);
  }, 30_000);
});

async function claudeReplyFixture(transport: "local" | "persistent", initial: "empty" | "historical") {
  const f = await fixture();
  const carrier = transport === "persistent" ? await f.attach() : undefined;
  const sessionId = randomUUID();
  const parent = randomUUID();
  const thread = threadSettings(sessionId);
  const run = (label: string) => ({ taskId: `task-${label}`, toolUseId: `toolu-${label}`, runId: randomUUID() });
  const first = run("first");
  const second = run("second");
  function assistant(id: string, content: unknown[], stopReason: string, operationId?: string): SDKMessage {
    return { type: "assistant", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
      ...(operationId ? { user_message_uuid: operationId, user_message_uuids: [operationId] } : {}),
      message: { type: "message", role: "assistant", id, model: "claude-sonnet-4-6", content,
        stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } } as SDKMessage;
  }
  if (initial === "historical") {
    const notice = { type: "user", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, parent_agent_id: null,
      origin: { kind: "task-notification", runId: first.runId },
      message: { role: "user", content: "<task-notification>Complete</task-notification>" } };
    const answer = assistant("msg-historical", [{ type: "text", text: historicalProviderReply }], "end_turn");
    // Finish the initial context telemetry request before tearing down a real framed carrier.
    const createSession = f.runtime.createSession.getMockImplementation()!;
    f.runtime.createSession.mockImplementation(opts => {
      const session = createSession(opts);
      session.contextUsage.mockResolvedValue({ usedTokens: 1, windowTokens: 100, percent: 1 });
      return session;
    });
    f.runtime.getSessionMessages.mockResolvedValue([notice, { ...answer, parent_agent_id: null }] as unknown as SessionMessage[]);
  }
  const client = transport === "persistent" ? f.client() : f.runtime;
  const handle = claudeHandle(client, thread, initial === "historical");
  const native = () => f.sessions[0]!;
  const emit = (message: SDKMessage) => native().emit(message);
  const state = (value: "idle" | "running") => emit({ type: "system", subtype: "session_state_changed",
    state: value, uuid: randomUUID(), session_id: sessionId } as SDKMessage);
  const settled = async (uuid: string) => {
    await vi.waitFor(() => expect(thread.settings.findTerminalResult(scope, thread.binding.applicationThreadId, uuid)).toBeDefined());
  };
  async function launch(absorbed: boolean, tasks: readonly BackgroundAgentRun[] = absorbed ? [first] : [first, second], operation = parent) {
    const submitted = handle.submit({ applicationOperationId: operation, mutationId: operation, reconciliationToken: operation,
      source: { kind: "user" }, text: "Review the work in the background", contextExcerpts: [], taskContexts: [], attachments: [] });
    await vi.waitFor(() => expect(native().send).toHaveBeenCalledWith(expect.objectContaining({ operationId: operation })));
    await state("running");
    await emit(lifecycle(sessionId, operation, "started"));
    await submitted;
    await emit(assistant(`msg-launch-${operation}`, tasks.map(backgroundAgentTool), "tool_use", operation));
    for (const task of tasks) await emit(backgroundAgentStarted(sessionId, task));
    await emit({ type: "user", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, message: {
      role: "user", content: tasks.map(task => ({ type: "tool_result", tool_use_id: task.toolUseId, content: "Background agent started." })),
    } } as SDKMessage);
    if (absorbed) await emit(backgroundAgentNotice(sessionId, first));
    await emit(assistant(`msg-launch-final-${operation}`, [{ type: "text", text: "The work is underway." }], "end_turn", operation));
    const { origin: _origin, ...parentResult } = backgroundAgentResult(sessionId, first, "The work is underway.");
    const result = { ...parentResult, user_message_uuid: operation, user_message_uuids: [operation] };
    await emit(result);
    await settled(result.uuid);
    return thread.settings.findTerminalResult(scope, thread.binding.applicationThreadId, result.uuid)!.backendTurnId;
  }
  async function queueSteer() {
    const steer = randomUUID();
    await emit(stream(sessionId, { type: "message_start", message: { id: "msg-opening" } }));
    await vi.waitFor(async () => expect((await handle.establishProjection({ signal: new AbortController().signal })).snapshot.runState).toBe("running"));
    await expect(handle.steer({ applicationOperationId: steer, mutationId: steer, reconciliationToken: steer,
      target: { kind: "conversation" }, text: "Update the first review.", contextExcerpts: [], taskContexts: [], attachments: [] }))
      .resolves.toMatchObject({ status: "pending_materialization" });
    await vi.waitFor(() => expect(native().send).toHaveBeenCalledWith(expect.objectContaining({ operationId: steer })));
    await emit(lifecycle(sessionId, steer, "queued"));
    return steer;
  }

  let lastResult: SDKMessage;
  return {
    f, client, carrier, thread, first, second, emit, assistant, launch, queueSteer, settled, state, sessionId,
    handle, binding: thread.binding,
    async close() {
      if (initial === "historical") {
        await vi.waitFor(async () => expect((await handle.usage()).context?.usedTokens).toBe(1));
      }
      await handle.close();
    },
    async answerTasks(texts: readonly [string, string]) {
      const launchId = await launch(false);
      await emit(backgroundAgentNotice(sessionId, first));
      for (const [index, task] of [first, second].entries()) {
        const text = texts[index]!;
        await state("running");
        const id = `msg-background-${index}`;
        await emit(stream(sessionId, { type: "message_start", message: { id, type: "message", role: "assistant",
          model: "claude-sonnet-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }));
        if (index === 0) await emit(backgroundAgentNotice(sessionId, second));
        await emit(assistant(id, [{ type: "text", text }], "end_turn"));
        lastResult = backgroundAgentResult(sessionId, task, text);
        await emit(lastResult);
        await settled(lastResult.uuid);
      }
      return launchId;
    },
    async duplicateTerminal() {
      await emit(lastResult);
      // A later native task receipt fences asynchronous framed transport delivery.
      const write = vi.spyOn(thread.settings, "writeTaskStarted");
      const barrier = { taskId: "barrier-task", runId: randomUUID(), toolUseId: "barrier-tool" };
      await emit(backgroundAgentStarted(sessionId, barrier));
      await vi.waitFor(() => expect(write).toHaveBeenCalledWith({ tenantId: scope.tenantId, principalId: scope.principalId }, thread.binding.applicationThreadId, sessionId,
        expect.objectContaining({ nativeTaskId: barrier.taskId })));
    },
    absorbTask: () => launch(true),
  };
}

for (const transport of ["local", "persistent"] as const) {
  describeProviderStartedReplyConformance(`Claude ${transport}`, initial => claudeReplyFixture(transport, initial));
}

const answeredTaskCases = (["local", "persistent"] as const).flatMap(transport =>
  (["background", "steered", "interrupted", "failed", "token-limited"] as const).map(firstReply => ({ transport, firstReply })));
it.each(answeredTaskCases)("preserves the $firstReply turn while a second armed task streams on $transport Claude", async ({ transport, firstReply }) => {
  const { handle, launch, queueSteer, emit, assistant, settled, sessionId, first, second } = await claudeReplyFixture(transport, "empty");
  const snapshot = async () => (await handle.establishProjection({ signal: new AbortController().signal })).snapshot;
  const initial = await handle.establishProjection({ signal: new AbortController().signal });
  const proofs: BackendProviderStartedReply[] = [];
  initial.subscribeFromNext(({ event }) => {
    if ("providerStartedReply" in event && event.providerStartedReply) proofs.push(event.providerStartedReply);
  });
  const root = await launch(false);
  await emit(backgroundAgentNotice(sessionId, first));
  await emit(backgroundAgentNotice(sessionId, second));
  const steer = firstReply === "background" ? undefined : await queueSteer();
  if (steer) {
    expect(proofs).toEqual([]);
    await emit(lifecycle(sessionId, steer, "started"));
  }
  const stamps = steer ? { user_message_uuid: steer, user_message_uuids: [steer] } : {};
  const status = firstReply === "interrupted" || firstReply === "failed" ? firstReply : "completed";
  const firstResult = backgroundAgentResult(sessionId, first, "First review complete.");
  if (status === "completed") {
    const stopReason = firstReply === "token-limited" ? "max_tokens" : "end_turn";
    await emit(assistant("msg-first", [{ type: "text", text: firstResult.result }], stopReason, steer));
    await emit({ ...firstResult, ...stamps, stop_reason: stopReason });
  } else {
    // The steer can end before any assistant answer, including before the first model round.
    const { result: _text, ...receipt } = firstResult;
    const failure: SDKResultError = { ...receipt, ...stamps, subtype: "error_during_execution", is_error: true, stop_reason: null,
      terminal_reason: status === "interrupted" ? "aborted_streaming" : "model_error",
      errors: status === "interrupted" ? [] : ["Model request failed"], num_turns: status === "interrupted" ? 0 : 1 };
    await emit(failure);
  }
  await settled(firstResult.uuid);
  const frozen = await snapshot();
  expect(frozen.orderedBackendTurnIds[0]).toBe(root);
  const firstTurnId = frozen.orderedBackendTurnIds.at(-1)!;
  expect(firstTurnId).not.toBe(root);
  const firstTurn = frozen.turnsById[firstTurnId]!;
  function expectFirstAnswerUnchanged(current: typeof frozen) {
    expect(current.turnsById[firstTurnId]).toEqual(firstTurn);
    for (const id of firstTurn.orderedBackendItemIds) expect(current.itemsById[id]).toEqual(frozen.itemsById[id]);
  }
  expect(firstTurn.status).toBe(status);
  expect(firstTurn.completionCorrelations ?? []).toEqual(steer ? [steer] : []);
  const firstProofs = steer ? [] : [{ backendTurnId: firstTurnId, backendItemIds: firstTurn.orderedBackendItemIds, launchBackendTurnIds: [root] }];
  expect(proofs).toEqual(firstProofs);

  await emit(stream(sessionId, { type: "message_start", message: { id: "msg-second" } }));
  await emit(stream(sessionId, { type: "content_block_start", index: 0, content_block: { type: "text", text: "Second review" } }));
  await emit(delta(sessionId, " in progress"));
  const secondTurnId = await vi.waitFor(async () => {
    const live = await snapshot();
    expect(live.orderedBackendTurnIds).toEqual([...frozen.orderedBackendTurnIds, live.activeBackendTurnId]);
    expect(Object.values(live.itemsById)).toContainEqual(expect.objectContaining({
      backendTurnId: live.activeBackendTurnId, semanticKind: "assistant_message", status: "streaming",
      markdown: { text: "Second review in progress" },
    }));
    expectFirstAnswerUnchanged(live);
    return live.activeBackendTurnId!;
  });
  expect(proofs).toEqual(firstProofs);
  await emit(assistant("msg-second", [{ type: "text", text: "Second review complete." }], "end_turn"));
  await vi.waitFor(async () => {
    const live = await snapshot();
    expect(Object.values(live.itemsById)).toContainEqual(expect.objectContaining({
      backendTurnId: secondTurnId, semanticKind: "assistant_message", markdown: { text: "Second review complete." },
    }));
    expectFirstAnswerUnchanged(live);
  });
  const secondResult = backgroundAgentResult(sessionId, second, "Second review complete.");
  await emit(secondResult);
  await settled(secondResult.uuid);
  const final = await snapshot();
  expect(proofs).toEqual([...firstProofs, { backendTurnId: secondTurnId,
    backendItemIds: final.turnsById[secondTurnId]!.orderedBackendItemIds, launchBackendTurnIds: [root] }]);
  expect(final.orderedBackendTurnIds).toEqual([...frozen.orderedBackendTurnIds, secondTurnId]);
  expectFirstAnswerUnchanged(final);
});

const ambiguousSteerCases = (["local", "persistent"] as const).flatMap(transport =>
  (["unidentified result", "coalesced drain"] as const).map(ambiguity => ({ transport, ambiguity })));
it.each(ambiguousSteerCases)("keeps queued job notices silent across a steered $ambiguity on $transport Claude", async ({ transport, ambiguity }) => {
  const { handle, launch, queueSteer, emit, assistant, settled, sessionId, first, second } = await claudeReplyFixture(transport, "empty");
  const initial = await handle.establishProjection({ signal: new AbortController().signal });
  const observed = vi.fn();
  initial.subscribeFromNext(({ event }) => {
    if ("providerStartedReply" in event && event.providerStartedReply) observed(event.providerStartedReply);
  });
  await launch(false);
  await emit(backgroundAgentNotice(sessionId, first));
  await emit(backgroundAgentNotice(sessionId, second));
  const steer = await queueSteer();
  expect(observed).not.toHaveBeenCalled();
  await emit(lifecycle(sessionId, steer, "started"));
  if (ambiguity === "coalesced drain") {
    const drain = backgroundAgentResult(sessionId, second, "");
    await emit({ ...drain, origin: { kind: "task-notification" }, num_turns: 0, stop_reason: null });
  }
  await emit(assistant("msg-steered", [{ type: "text", text: "Answered the steer." }], "end_turn", steer));
  const { origin, ...result } = backgroundAgentResult(sessionId, first, "Answered the steer.");
  await emit({ ...result, user_message_uuid: steer, user_message_uuids: [steer],
    ...(ambiguity === "coalesced drain" ? { origin } : {}) });
  await settled(result.uuid);
  const before = await handle.history({ limit: 10 });
  const steeredTurnId = before.orderedBackendTurnIds.at(-1)!;
  expect(before.turnsById[steeredTurnId]?.completionCorrelations).toEqual([steer]);
  // No result identified a separately consumed sibling. Subsequent uncorrelated
  // output keeps the existing native grouping until a real boundary is proved.
  await emit(assistant("msg-continuation", [{ type: "text", text: "One more detail." }], "end_turn"));
  await vi.waitFor(async () => {
    const after = await handle.history({ limit: 10 });
    expect(after.orderedBackendTurnIds).toEqual(before.orderedBackendTurnIds);
    expect(Object.values(after.itemsById)).toContainEqual(expect.objectContaining({
      backendTurnId: steeredTurnId, semanticKind: "assistant_message", markdown: { text: "One more detail." },
    }));
  });
  expect(observed).not.toHaveBeenCalled();
});

it.each(["local", "persistent"] as const)("carries the exact proof when a late task notice requires a %s Claude history correction", async transport => {
  const { handle, launch, emit, assistant, settled, sessionId, first } = await claudeReplyFixture(transport, "empty");
  const initial = await handle.establishProjection({ signal: new AbortController().signal });
  // A single result can supply a boundary after the parent has already begun
  // answering. The notice still precedes the definitive terminal receipt.
  const observed = vi.fn();
  initial.subscribeFromNext(({ event }) => {
    if ("providerStartedReply" in event && event.providerStartedReply) observed(event);
  });
  const root = await launch(false, [first]);
  await emit(assistant("msg-late", [{ type: "text", text: "Late notice reply." }], "end_turn"));
  await emit(backgroundAgentNotice(sessionId, first));
  const result = backgroundAgentResult(sessionId, first, "Late notice reply.");
  await emit(result);
  await settled(result.uuid);
  const history = await handle.history({ limit: 10 });
  expect(history.orderedBackendTurnIds).toHaveLength(2);
  const reply = history.turnsById[history.orderedBackendTurnIds[1]!]!;
  expect(reply.orderedBackendItemIds).toHaveLength(1);
  expect(history.itemsById[reply.orderedBackendItemIds[0]!]).toMatchObject({
    semanticKind: "assistant_message", status: "completed", markdown: { text: "Late notice reply." },
  });
  expect(observed).toHaveBeenCalledExactlyOnceWith({
    type: "resnapshot_required", reason: "history_changed",
    providerStartedReply: { backendTurnId: reply.backendTurnId, backendItemIds: reply.orderedBackendItemIds, launchBackendTurnIds: [root] },
  });
});

it.each(["before enqueue", "after enqueue"] as const)("invalidates a background Agent on disconnect %s and admits fresh work", async timing => {
  const fixture = await claudeReplyFixture("persistent", "empty");
  const { carrier, client, f, handle, thread, first, second, emit, assistant, launch, settled, state, sessionId } = fixture;
  if (!carrier || !(client instanceof ClaudePersistentRuntimeClient)) throw new Error("Expected persistent transport");
  const projection = await handle.establishProjection({ signal: new AbortController().signal });
  const launches: string[][] = [];
  projection.subscribeFromNext(({ event }) => {
    if ("providerStartedReply" in event && event.providerStartedReply) launches.push(event.providerStartedReply.launchBackendTurnIds);
  });
  const noticeWritten = vi.spyOn(thread.settings, "writeTaskTerminal");
  await launch(false, [first]);
  if (timing === "after enqueue") {
    await emit(backgroundAgentNotice(sessionId, first));
    await vi.waitFor(() => expect(noticeWritten).toHaveBeenCalledWith(
      expect.anything(), thread.binding.applicationThreadId, sessionId, expect.objectContaining({ nativeTaskId: first.taskId }),
    ));
  }
  await carrier.close();
  if (timing === "before enqueue") await emit(backgroundAgentNotice(sessionId, first));
  await f.attach();
  await client.attachment();
  // The carrier becomes ready before its session reattaches. Wait until the
  // handle adopts this retained frame before supplying a genuinely live reply.
  const replayed = vi.spyOn(thread.settings, "writeTaskStarted");
  const barrier = { taskId: "reattach-barrier", runId: randomUUID(), toolUseId: "unused-tool" };
  await emit(backgroundAgentStarted(sessionId, barrier));
  await vi.waitFor(() => expect(replayed).toHaveBeenCalledWith(expect.anything(), thread.binding.applicationThreadId, sessionId,
    expect.objectContaining({ nativeTaskId: barrier.taskId })), { timeout: 5000 });

  async function answer(run: BackgroundAgentRun, text: string) {
    await state("running");
    await emit(assistant(`msg-wake-${run.taskId}`, [{ type: "text", text }], "end_turn"));
    const result = backgroundAgentResult(sessionId, run, text);
    await emit(result);
    await settled(result.uuid);
  }
  await answer(first, "Work registered before disconnect finished.");
  expect(launches).toEqual([]);
  await state("idle");
  const freshLaunch = await launch(false, [second], randomUUID());
  await emit(backgroundAgentNotice(sessionId, second));
  await answer(second, "Work registered after reconnect finished.");
  expect(launches).toEqual([[freshLaunch]]);
});
