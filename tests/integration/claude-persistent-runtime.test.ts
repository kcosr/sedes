import Database from "better-sqlite3";
import { claudeTaskLifecycleMigration } from "../../src/server/db/migrations/100-claude-task-lifecycle.js";
import { ClaudeThreadRepository } from "../../src/server/backends/claude/claude-thread-repository.js";
import type { PrepareConversationArchiveInput } from "../../src/server/backends/contracts.js";
import type { ClaudePersistentConfiguration } from "../../src/server/backends/claude/runtime/claude-persistent-runtime-wire.js";
import { attachFixturePolicy, installFixturePolicy } from "../helpers/execution-policy-fixture.js";
import { runtimeLaunchDigest } from "../../src/server/backends/provider-launch-digest.js";
import { SidecarProtocolDeliveryError } from "../../src/internal/sidecar-protocol/contracts.js";
import * as socketStreams from "../../src/server/sidecar/sidecar-socket-byte-stream.js";
import { createSidecarFramedCarrier } from "../helpers/persistent-sidecar-framed-fixture.js";
import { ClaudeConversationBackendDriver } from "../../src/server/backends/claude/claude-conversation-driver.js";
import { ThreadMutationGateway } from "../../src/server/conversations/thread-mutation-gateway.js";
import { ScopedThreadEventHubRegistry, ThreadRuntimeCoordinator } from "../../src/server/events/thread-runtime-coordinator.js";
import { runWithArchivedThreadRuntimesRetired } from "../../src/server/domain/thread-runtime-archive-retirement.js";
import { compileBackendModelPolicy } from "../../src/server/backends/model-policy.js";
import { NO_USAGE_SINK } from "../../src/server/usage/contracts.js";
import type { EnvironmentVariableOverrides } from "../../src/shared/protocol/environment-variables.js";
import { configurationFingerprint } from "../../src/server/config/configuration-fingerprint.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CanUseTool, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaudeRuntimeSessionOptions } from "../../src/server/backends/claude/claude-runtime-client.js";
import { CLAUDE_PERSISTENT_PIPELINED_ACKNOWLEDGEMENTS, ClaudePersistentRuntimeClient } from "../../src/server/backends/claude/runtime/claude-remote-runtime-client.js";
import { ClaudePersistentRuntimeRegistry } from "../../src/server/backends/claude/runtime/claude-persistent-runtime-registry.js";
import { CLAUDE_PERSISTENT_RETAINED_EVENT_LIMIT } from "../../src/server/backends/claude/runtime/claude-persistent-runtime-host.js";
import { claudePersistentAttachmentSchema, type ClaudePersistentEvent } from "../../src/server/backends/claude/runtime/claude-persistent-runtime-wire.js";
import { ClaudeSidecarRuntimeConnection, registerClaudePersistentRuntimeHost } from "../../src/server/backends/claude/runtime/claude-sidecar-runtime.js";
import type { ExecutionEnvironmentChannelProvider } from "../../src/server/execution/environment-channel.js";
import { PersistentSidecarServiceRegistry } from "../../src/server/sidecar/persistent-sidecar-service-registry.js";
import { createSidecarAbandonmentArchive, type SidecarAbandonmentRecord } from "../../src/server/sidecar/sidecar-abandonment-archive.js";
import type { SidecarRuntimeLease, SidecarRuntimeProvider } from "../../src/server/sidecar/runtime-channel.js";
import { createFakePersistentClaudeRuntime, FakePersistentClaudeSession } from "../helpers/persistent-claude-fixture.js";
import { ClaudeRuntimeCompactError, type ClaudeRuntimeCompactResult } from "../../src/server/backends/claude/claude-compact-operation.js";

const scope = { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "ssh-environment", backendInstanceId: "claude-remote" };
const configuration = { ...scope, executablePath: "/provider/claude", configDirectory: "/provider/.claude", initializationTimeoutMs: 5_000 };
const serviceConfiguration = { environmentRevision: 1, operationsRevision: 1 };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type ArchiveObserver = NonNullable<ConstructorParameters<typeof ClaudePersistentRuntimeClient>[0]["archiveObserver"]>;

async function fixture(options: {
  readonly emptyWorker?: () => boolean;
  readonly readLaunchConfiguration?: () => ClaudePersistentConfiguration | undefined;
  readonly validateAgentToolMcp?: (agentToolMcp: NonNullable<ClaudeRuntimeSessionOptions["agentToolMcp"]>) => void;
  readonly detachedSessionTtlMs?: number;
  readonly maximumCompactReceiptBytes?: number;
  readonly maximumJournaledOperations?: number;
} = {}) {
  const native = createFakePersistentClaudeRuntime();
  const archive = vi.fn(async (_record: unknown) => {});
  const services = new PersistentSidecarServiceRegistry({
    scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64),
    runtimeWireVersion: 1, configuration: serviceConfiguration, recordAbandonment: archive,
  });
  const disposeEmpty = vi.fn();
  const createRuntime = vi.fn((_config: ClaudePersistentConfiguration) => options.emptyWorker
    ? { ...native.runtime, emptyAfterCleanup: options.emptyWorker, disposeEmpty } : native.runtime);
  const hosts = new ClaudePersistentRuntimeRegistry({
    scope, executionEnvironmentId: scope.executionEnvironmentId,
    environmentChannel: {} as ExecutionEnvironmentChannelProvider, environment: {}, services,
    artifact: async () => { throw new Error("test_provider_must_not_launch_artifact"); },
    createRuntime,
    ...(options.validateAgentToolMcp ? { validateAgentToolMcp: options.validateAgentToolMcp } : {}),
    ...(options.detachedSessionTtlMs !== undefined ? { detachedSessionTtlMs: options.detachedSessionTtlMs } : {}),
    ...(options.maximumCompactReceiptBytes !== undefined ? { maximumCompactReceiptBytes: options.maximumCompactReceiptBytes } : {}),
    ...(options.maximumJournaledOperations !== undefined ? { maximumJournaledOperations: options.maximumJournaledOperations } : {}),
  });
  let current: SidecarRuntimeLease | undefined;
  const sidecarRuntime: SidecarRuntimeProvider = {
    acquireExisting: vi.fn(async signal => {
      signal?.throwIfAborted();
      if (!current) throw new Error("sidecar_service_absent");
      return current;
    }),
    acquire: vi.fn(async signal => {
      signal?.throwIfAborted();
      if (!current) throw new Error("test_carrier_unavailable");
      return current;
    }),
  };
  const clients: ClaudePersistentRuntimeClient[] = [];
  const carriers: { close(): Promise<void> }[] = [];
  async function attach(startup: EnvironmentVariableOverrides = {}) {
    const carrier = await createSidecarFramedCarrier();
    const controllerEpoch = attachFixturePolicy(services, serviceConfiguration, "normal", {
      roots: [{id:"workspace-root", path:"/workspace", generation:1}],
      capabilities: options.validateAgentToolMcp ? [{id:"agent_tools_cli",generation:2}] : [],
      backends: [{id:scope.backendInstanceId,kind:"claude_agent_sdk",generation:3,
        launchDigest:runtimeLaunchDigest.claude_agent_sdk(configuration, startup), targets:[{id:"profile", generation:4}]}],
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
  function client(startupEnvironmentVariables?: EnvironmentVariableOverrides, archiveObserver?: ArchiveObserver) {
    const value = new ClaudePersistentRuntimeClient({ ...configuration, scope, sidecarRuntime, startupEnvironmentVariables, archiveObserver, readLaunchConfiguration: options.readLaunchConfiguration });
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
  return { ...native, services, hosts, attach, client, stop, archive, createRuntime, disposeEmpty, sidecarRuntime };
}

function queryGeneration(f: Pick<Awaited<ReturnType<typeof fixture>>, "sessions">, sessionId: string) {
  const native = f.sessions.findLast(session => session.options.sessionId === sessionId);
  if (!native) throw new Error("test_query_missing");
  return { sessionId, startupProbeUuid: native.startupProbeUuid };
}

function sessionOptions(sessionId: string, overrides: Partial<ClaudeRuntimeSessionOptions> = {}): ClaudeRuntimeSessionOptions {
  return { executablePath: configuration.executablePath, initializationTimeoutMs: 5_000,
    sessionId, cwd: "/workspace", launch: "new", environment: {}, onMessage: vi.fn(), ...overrides };
}
function conversationTarget(client: ClaudePersistentRuntimeClient, sessionId: string, settings: Partial<ClaudeThreadRepository>) {
  const threadId = "policy-thread";
  const binding = { tenantId: scope.tenantId, ownerPrincipalId: scope.principalId,
    applicationThreadId: threadId, backendInstanceId: scope.backendInstanceId,
    connectionProfileId: "profile", executionEnvironmentId: scope.executionEnvironmentId,
    backendConversationId: sessionId };
  const workspace = { authorityRevision: 1, canonicalPath: "/workspace",
    summary: { id: "workspace", environmentId: scope.executionEnvironmentId } };
  const driver = new ClaudeConversationBackendDriver({
    usage: NO_USAGE_SINK, nativeNamespace: "test", runtimeClient: client,
    instance: { id: scope.backendInstanceId, tenantId: scope.tenantId, enabled: true, kind: "claude_agent_sdk" },
    connection: { id: "profile", tenantId: scope.tenantId, ownerPrincipalId: scope.principalId,
      enabled: true, kind: "claude_agent_sdk", backendInstanceId: scope.backendInstanceId, executionEnvironmentId: scope.executionEnvironmentId },
    executablePath: configuration.executablePath, initializationTimeoutMs: 5_000, probeDirectory: "/workspace",
    settings, permissionPolicy: { allowedModes: ["default"] },
    modelPolicy: compileBackendModelPolicy({ type: "catalog" }, "model_effort"),
    attachmentProvenanceKey: new Uint8Array(32).fill(1), toolProvenanceKey: new Uint8Array(32).fill(2),
    outputArtifacts: {}, agentToolSourceCapabilities: {}, agentTools: {}, childEnvironment: {},
  } as unknown as ConstructorParameters<typeof ClaudeConversationBackendDriver>[0]);
  return { threadId, binding, workspace, driver };
}

/** No Sedes actor is loaded: policy maintenance must reach the retained host query. */
function policyRefreshGateway(client: ClaudePersistentRuntimeClient, sessionId: string,
  initial: { enabled: boolean; enabledToolIds: readonly string[]; presentation: { surface: "native" | "cli"; mode: "individual" | "progressive" } }) {
  const { threadId, binding, workspace, driver } = conversationTarget(client, sessionId, {});
  const coordinator = new ThreadRuntimeCoordinator({
    actors: { captureUnprojectedGeneration: () => undefined, runWithRuntimeRetired: async (input: Parameters<import("../../src/server/conversations/conversation-actor-manager.js").ConversationActorManager["runWithRuntimeRetired"]>[0]) => { await input.detachCoordinatorRuntime(); return input.operation(); } },
    targets: { resolve: async () => ({ scope, binding, workspace, driver,
      opaqueBindingDetail: JSON.stringify({ version: 1, sessionId }) }) },
    bridge: {}, interactions: {}, hubs: new ScopedThreadEventHubRegistry(), retentionMilliseconds: 60_000,
  } as unknown as ConstructorParameters<typeof ThreadRuntimeCoordinator>[0]);
  let policy = { ...initial, resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true }, revision: 1 };
  const database = { prepare: () => ({ get: () => undefined }) };
  const update = vi.fn((_scope, _threadId, input) => {
    expect(input.expectedRevision).toBe(policy.revision);
    policy = { ...policy, enabled: input.enabled, enabledToolIds: input.enabledToolIds,
      presentation: input.presentation, revision: policy.revision + 1 };
    return policy;
  });
  const gateway = new ThreadMutationGateway({
    bindings: { database }, inventory: { database, assertWorkspaceActive: () => {},
      getThread: () => ({ thread: { availability: "available", backingState: "bound" }, inventory: { inventoryState: "active" } }) },
    lifecycle: {}, forks: { recoverActive: () => undefined }, queue: {},
    operations: { database, findUncertainThreadOperation: () => undefined, expireInterrupts: () => [] }, completions: { database },
    queueGateway: {}, runtimes: coordinator, interactions: {}, presentation: {},
    agentToolPolicies: { database, get: () => policy, update }, actionPersistence: new Map(), publishThreadSnapshot: async () => {},
  } as unknown as ConstructorParameters<typeof ThreadMutationGateway>[0]);
  cleanups.push(async () => { await coordinator.close(); await driver.close(); });
  return { update, policy: () => policy, mutate: async (next: typeof initial) => gateway.mutate(scope, threadId, {
    kind: "set_agent_tool_policy", mutationId: randomUUID(), expectedPolicyRevision: policy.revision,
    ...next, enabledToolIds: [...next.enabledToolIds], resourceScope: { allowOtherEnvironments: false, allowOtherProjects: true },
  }) };
}

function delta(sessionId: string, text: string): SDKMessage {
  return { type: "stream_event", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
}
/** Claude stamps the first stream event of the turn that consumed an input. */
function firstDelta(sessionId: string, text: string, operationId: string): SDKMessage {
  return { ...delta(sessionId, text), user_message_uuid: operationId, user_message_uuids: [operationId] } as SDKMessage;
}
function lifecycle(sessionId: string, operationId: string, state: "queued" | "started" | "completed" | "cancelled" | "refused"): SDKMessage {
  return { type: "command_lifecycle", command_uuid: operationId, state, uuid: randomUUID(), session_id: sessionId } as unknown as SDKMessage;
}
function acceptedInput(sessionId: string, operation: { operationId: string; content: string }) {
  return { type: "user", uuid: operation.operationId, session_id: sessionId,
    parent_tool_use_id: null, message: { role: "user", content: operation.content } };
}

describe("Claude persistent runtime through framed replacement carriers", () => {
  it.each(["encodeBody", "sendEvent"] as const)("captures host %s failure before detaching and retains native work", async method => {
    const f = await fixture(); const carrier = await f.attach();
    const sessionId = randomUUID();
    await f.client().createSession(sessionOptions(sessionId)).start();
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("sidecar_runtime_body_capacity_exceeded", { cause: new Error("private-payload") });
    if (method === "encodeBody") vi.spyOn(carrier.hostChannel, "encodeBody").mockRejectedValueOnce(failure);
    else vi.spyOn(carrier.hostChannel.peer, "sendEvent").mockRejectedValueOnce(failure);
    await f.sessions[0]!.emit(delta(sessionId, "private-payload"));
    await vi.waitFor(() => expect(f.services.status().attached).toBe(false));
    const records = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[delivery-attachment] "))
      .map(line => JSON.parse(line.slice("[delivery-attachment] ".length)));
    expect(records).toEqual([expect.objectContaining({ event: "claude_runtime_host_event_failed",
      stage: method === "encodeBody" ? "event_body_encode" : "event_send", controllerEpoch: carrier.lease.controllerEpoch,
      frameBytes: expect.any(Number), queuedEventBytes: expect.any(Number), queuedEventCount: 1, requestedClose: true,
      errors: [{ name: "Error", code: "sidecar_runtime_body_capacity_exceeded" }, { name: "Error" }] })]);
    expect(JSON.stringify(records)).not.toMatch(/private-|sessionId|sessionNonce/u);
    expect(f.sessions[0]!.closed).toBe(false);
    await carrier.close();
  });

  it("uses a scoped temporary lease for explicit quota without attaching a conversation", async () => {
    const f = await fixture();
    const { lease } = await f.attach();
    const client = f.client();
    const report = {
      observationId: randomUUID(), verifiedSessions: [],
      usage: { capturedAt: 123, accountId: null, plan: "Max", includedUsageAllowed: null,
        windows: [{ scope: { kind: "account" as const }, remainingPercent: 47, durationMinutes: 10_080, resetsAt: null }] },
    };
    f.runtime.readAccountUsage.mockResolvedValue({ ...report, verifiedSessions: [{ sessionId: randomUUID(), startupProbeUuid: randomUUID() }] });
    const signal = new AbortController().signal;
    const refresh = () => client.readAccountUsage(signal, undefined, { onDemand: true });
    await expect(refresh()).resolves.toEqual(report);
    expect(f.runtime.readAccountUsage).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), undefined, {
      onDemand: true, assertAdmission: expect.any(Function),
    });
    expect(lease.release).toHaveBeenCalledOnce();
    expect(client.current()).toBeUndefined();
    expect(f.sessions).toHaveLength(0);
    expect(await client.readAccountUsage(signal)).toBeNull();

    const policy = f.services.executionPolicy(lease.controllerEpoch);
    installFixturePolicy(f.services, lease.controllerEpoch, serviceConfiguration, {
      ...policy, backends: policy.backends.map(backend => ({ ...backend, generation: backend.generation + 1 })),
    });
    await expect(refresh()).rejects.toThrow("backend_policy_denied");
    expect(f.runtime.readAccountUsage).toHaveBeenCalledOnce();
    expect(lease.release).toHaveBeenCalledTimes(2);
  });

  it.each(["service", "runtime", "missing"] as const)("refuses to replace a retained Claude owner for quota (%s)", async mismatch => {
    const f = await fixture();
    const { lease } = await f.attach();
    const client = f.client();
    const retained = await client.attachment();
    const lookup = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "lookup");
    const ensure = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "ensure");
    const execute = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "execute");
    if (mismatch === "service") {
      vi.mocked(f.sidecarRuntime.acquire).mockResolvedValueOnce({ ...lease, serviceIncarnation: randomUUID() });
    } else lookup.mockResolvedValueOnce(mismatch === "runtime" ? randomUUID() : undefined);
    const refresh = () => client.readAccountUsage(new AbortController().signal, undefined, { onDemand: true });
    await expect(refresh()).resolves.toBeNull();
    if (mismatch === "service") expect(lookup).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledOnce();
    expect(client.current()).toBe(retained);
    // The original owner can still serve a subsequent check without a new launch.
    await refresh();
    expect(f.runtime.readAccountUsage).toHaveBeenCalledOnce();
    expect(ensure).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledTimes(2);
  });

  it.each(["lookup", "ensure", "execute"] as const)("drains a cancelled quota %s under its lease without interrupting other sessions", async stage => {
    const f = await fixture();
    const { lease } = await f.attach();
    const session = f.client().createSession(sessionOptions(randomUUID()));
    await session.start();
    const client = f.client();
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const lookup = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "lookup");
    const ensure = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "ensure");
    const execute = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "execute");
    if (stage === "lookup") lookup.mockImplementationOnce(async () => { await gate; return undefined; });
    else if (stage === "ensure") {
      lookup.mockResolvedValueOnce(undefined);
      ensure.mockImplementationOnce(async () => { await gate; return randomUUID(); });
    } else f.runtime.readAccountUsage.mockImplementationOnce(async () => { await gate; return null; });
    const read = client.readAccountUsage(controller.signal, undefined, { onDemand: true });
    try {
      const inFlight = { lookup, ensure, execute: f.runtime.readAccountUsage };
      await vi.waitFor(() => expect(inFlight[stage]).toHaveBeenCalledOnce());
      expect(lookup).toHaveBeenCalledWith(expect.anything(), lease.controllerEpoch, { deadlineMilliseconds: 10_000 });
      if (stage === "ensure") expect(ensure).toHaveBeenCalledWith(expect.anything(), 10_000);
      if (stage === "execute") expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ action: "account_usage" }), { deadlineMilliseconds: 10_000 },
      );
      controller.abort(new Error("cancelled"));
      await expect(read).rejects.toThrow("cancelled");
      expect(lease.release).not.toHaveBeenCalled();
    } finally {
      release();
      await client.close();
    }
    expect(lease.release).toHaveBeenCalledOnce();
    if (stage === "lookup") expect(ensure).not.toHaveBeenCalled();
    if (stage !== "execute") expect(f.runtime.readAccountUsage).not.toHaveBeenCalled();
    lease.channel.assertReady();
    expect(f.sessions[0]!.closed).toBe(false);
    await session.close();
  });

  it("refuses a quota wake before acquiring a carrier if the backend has been disabled", async () => {
    const f = await fixture({ readLaunchConfiguration: () => undefined });
    const client = f.client();
    await expect(client.readAccountUsage(new AbortController().signal, undefined, { onDemand: true })).rejects.toThrow("backend_policy_denied");
    expect(f.sidecarRuntime.acquire).not.toHaveBeenCalled();
    expect(f.runtime.readAccountUsage).not.toHaveBeenCalled();
  });

  it("drops an explicit reading if the configured launch changes while probing", async () => {
    const f = await fixture();
    const { lease } = await f.attach();
    const client = f.client();
    const policy = f.services.executionPolicy(lease.controllerEpoch);
    f.runtime.readAccountUsage.mockImplementationOnce(async () => {
      installFixturePolicy(f.services, lease.controllerEpoch, serviceConfiguration, {
        ...policy, backends: policy.backends.map(backend => ({ ...backend,
          launchDigest: runtimeLaunchDigest.claude_agent_sdk({ ...configuration, executablePath: "/new/claude" }, {}),
        })),
      });
      return { observationId: randomUUID(), verifiedSessions: [],
        usage: { capturedAt: 123, accountId: null, plan: "Max", includedUsageAllowed: null,
          windows: [{ scope: { kind: "account" }, remainingPercent: 47, durationMinutes: 10_080, resetsAt: null }] } };
    });
    await expect(client.readAccountUsage(new AbortController().signal, undefined, { onDemand: true }))
      .rejects.toThrow("claude_persistent_launch_configuration_expired");
    expect(lease.release).toHaveBeenCalledOnce();
    expect(f.runtime.readAccountUsage).toHaveBeenCalledOnce();
  });

  it("reads passive quota only for an attached conversation and never reconnects for telemetry", async () => {
    const f = await fixture();
    const client = f.client();
    const signal = new AbortController().signal;
    expect(await client.readAccountUsage(signal)).toBeNull();
    expect(f.createRuntime).not.toHaveBeenCalled();
    const carrier = await f.attach();
    await client.listSessions({}, {});
    expect(await client.readAccountUsage(signal)).toBeNull();
    expect(f.runtime.readAccountUsage).not.toHaveBeenCalled();
    const sessionId = randomUUID();
    const session = client.createSession(sessionOptions(sessionId));
    await session.start();
    const usage = {
      capturedAt: 123, accountId: null, plan: "Max", includedUsageAllowed: null,
      windows: [{ scope: { kind: "account" as const }, remainingPercent: 47, durationMinutes: 10_080, resetsAt: null }],
    };
    const current = { sessionId, startupProbeUuid: session.startupProbeUuid! };
    const observationId = randomUUID();
    const report = { observationId, usage, verifiedSessions: [current] };
    f.runtime.readAccountUsage.mockResolvedValue({ ...report, verifiedSessions: [
      { sessionId, startupProbeUuid: randomUUID() }, { sessionId: randomUUID(), startupProbeUuid: randomUUID() }, current,
    ] });
    expect(await client.readAccountUsage(signal)).toEqual(report);
    expect(f.runtime.readAccountUsage).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), undefined);
    const secondId = randomUUID();
    const second = client.createSession(sessionOptions(secondId));
    await second.start();
    const extended = { ...report, verifiedSessions: [current, { sessionId: secondId, startupProbeUuid: second.startupProbeUuid! }] };
    f.runtime.readAccountUsage.mockResolvedValue(extended);
    expect(await client.readAccountUsage(signal, observationId)).toEqual(extended);
    expect(f.runtime.readAccountUsage).toHaveBeenLastCalledWith(expect.any(AbortSignal), observationId);
    // A mismatch across the host/client boundary must not adopt another observation.
    expect(await client.readAccountUsage(signal, randomUUID())).toBeNull();
    await second.close();
    f.runtime.readAccountUsage.mockRejectedValueOnce(new Error("quota_unavailable"));
    await expect(client.readAccountUsage(signal)).rejects.toThrow("sidecar_operation_failed");
    expect(f.sessions[0]!.closed).toBe(false);
    await session.close();
    expect(await client.readAccountUsage(signal)).toBeNull();
    await carrier.close();
    expect(await client.readAccountUsage(signal)).toBeNull();
    expect(f.runtime.readAccountUsage).toHaveBeenCalledTimes(4);
  });

  it("reads the resident worker quota across a pending launch change and revokes it when the backend grant changes", async () => {
    const f = await fixture();
    const { lease } = await f.attach();
    const client = f.client();
    const sessionId = randomUUID();
    const session = client.createSession(sessionOptions(sessionId));
    await session.start();
    const report = {
      observationId: randomUUID(), verifiedSessions: [{ sessionId, startupProbeUuid: session.startupProbeUuid! }],
      usage: { capturedAt: 123, accountId: null, plan: "Max", includedUsageAllowed: null,
        windows: [{ scope: { kind: "account" as const }, remainingPercent: 47, durationMinutes: 10_080, resetsAt: null }] },
    };
    const policy = f.services.executionPolicy(lease.controllerEpoch);
    const pending = { ...policy, backends: policy.backends.map(backend => ({ ...backend,
      launchDigest: runtimeLaunchDigest.claude_agent_sdk({ ...configuration, executablePath: "/updated/claude" }, {}),
    })) };
    installFixturePolicy(f.services, lease.controllerEpoch, serviceConfiguration, pending);
    const signal = new AbortController().signal;
    f.runtime.readAccountUsage.mockResolvedValue(report);
    await expect(client.readAccountUsage(signal)).resolves.toEqual(report);
    expect(f.createRuntime).toHaveBeenCalledOnce();

    let finish!: (result: typeof report) => void;
    f.runtime.readAccountUsage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const inFlight = client.readAccountUsage(signal, report.observationId);
    await vi.waitFor(() => expect(f.runtime.readAccountUsage).toHaveBeenCalledTimes(2));
    installFixturePolicy(f.services, lease.controllerEpoch, serviceConfiguration, { ...pending,
      backends: pending.backends.map(backend => ({ ...backend, generation: backend.generation + 1 })),
    });
    finish(report);
    await expect(inFlight).rejects.toThrow("backend_policy_denied");
    await expect(client.readAccountUsage(signal)).rejects.toThrow("backend_policy_denied");
    expect(f.runtime.readAccountUsage).toHaveBeenCalledTimes(2);
    expect(f.createRuntime).toHaveBeenCalledOnce();
  });

  it("round-trips bounded context telemetry and refuses a stale query generation", async () => {
    const f = await fixture(); const carrier = await f.attach(); const client = f.client();
    const id = randomUUID(); const session = client.createSession(sessionOptions(id));
    await session.start();
    const native = f.sessions[0]!;
    const context = { usedTokens: 123, windowTokens: 1_000, percent: 12.3 };
    native.contextUsage.mockResolvedValue(context);
    expect(await session.contextUsage()).toEqual(context);
    expect(native.contextUsage).toHaveBeenCalledOnce();
    const runtimeId = await carrier.connection.ensure(configuration);
    await expect(carrier.connection.execute({ action: "context_usage", runtimeId, controllerEpoch: carrier.lease.controllerEpoch,
      request: { queryId: id, startupProbeUuid: randomUUID() } })).rejects.toThrow("sidecar_operation_failed");
    expect(native.contextUsage).toHaveBeenCalledOnce();
    native.contextUsage.mockRejectedValueOnce(new Error("telemetry_failed"));
    await expect(session.contextUsage()).rejects.toThrow("sidecar_operation_failed");
    expect(native.closed).toBe(false);
    expect(await session.contextUsage()).toEqual(context);
  });

  it("replays one exact compaction receipt after carrier loss and replacement main without sending a user turn", async () => {
    const f = await fixture(); const carrier = await f.attach(); const client = f.client();
    const id = randomUUID(); const session = client.createSession(sessionOptions(id));
    await session.start();
    const native = f.sessions[0]!;
    let finish!: (result: ClaudeRuntimeCompactResult) => void;
    native.compact.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const input = { operationId: randomUUID(), instructions: "Keep the pending investigation." };
    const lost = expect(session.compact(input)).rejects.toThrow();
    await vi.waitFor(() => expect(native.compact).toHaveBeenCalledExactlyOnceWith(input));
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    expect(host.snapshot().blockers).toContain("active_work");
    await carrier.close();
    await lost;
    const boundary = { type: "system", subtype: "compact_boundary", uuid: randomUUID(), session_id: id,
      compact_metadata: { trigger: "manual", pre_tokens: 40_000 } } as SDKMessage;
    const summary = { type: "user", uuid: randomUUID(), session_id: id, parent_tool_use_id: null,
      isSynthetic: true, isCompactSummary: true, message: { role: "user", content: "Retained investigation summary." } } as SDKMessage;
    await native.emit(boundary); await native.emit(summary);
    const result: ClaudeRuntimeCompactResult = { outcome: "compacted" };
    finish(result);
    await vi.waitFor(() => expect(host.snapshot().blockers).not.toContain("active_work"));
    const nextCarrier = await f.attach(); const messages = vi.fn();
    const restored = f.client().createSession(sessionOptions(id, { launch: "resume", onMessage: messages }));
    await restored.start();
    expect(await restored.reconcileCompact(input)).toEqual({ outcome: "accepted", pending: false });
    expect(await restored.compact(input)).toEqual(result);
    expect(messages.mock.calls.map(([message]) => message)).toEqual([boundary, summary]);
    expect(native.compact).toHaveBeenCalledOnce();
    expect(native.send).not.toHaveBeenCalled();
    expect(f.sessions).toHaveLength(1);
    await expect(nextCarrier.connection.execute({ action: "compact", runtimeId: host.runtimeId,
      controllerEpoch: nextCarrier.lease.controllerEpoch, request: { queryId: id, startupProbeUuid: native.startupProbeUuid,
        ...input, instructions: "Changed operation payload" } })).resolves.toMatchObject({ response: { outcome: "failed", code: "claude_compact_operation_conflict", crossedSubmissionBoundary: true } });
    expect(await restored.reconcileCompact({ ...input, instructions: "Changed operation payload" })).toEqual({ outcome: "unknown", pending: true });
    expect(native.compact).toHaveBeenCalledOnce();
  });

  it("retains a no-op and its spend across idle query retirement and rejects wrong owner authority", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id));
    await session.start(); const native = f.sessions[0]!;
    const input = { operationId: randomUUID() };
    const nativeResult: NonNullable<ClaudeRuntimeCompactResult["nativeResult"]> = { type: "result", subtype: "success", uuid: randomUUID(), session_id: id,
      user_message_uuid: input.operationId, user_message_uuids: [input.operationId], is_error: false, num_turns: 0,
      total_cost_usd: 0.001, modelUsage: {}, usage: { input_tokens: 12, output_tokens: 3,
        cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
    native.compact.mockResolvedValueOnce({ outcome: "noop", message: "Not enough history to compact.", nativeResult });
    const result = await session.compact(input);
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: carrier.lease.controllerEpoch };
    await expect(carrier.connection.execute({ ...authority, action: "compact", request: {
      queryId: id, startupProbeUuid: randomUUID(), operationId: randomUUID(),
    } })).resolves.toMatchObject({ response: { outcome: "failed", code: "claude_compact_owner_changed", crossedSubmissionBoundary: false } });
    await expect(carrier.connection.execute({ ...authority, action: "compact_disposition", request: {
      queryId: id, startupProbeUuid: randomUUID(), ...input,
    } })).resolves.toMatchObject({ outcome: "unknown" });
    expect(() => f.hosts.ensure({ ...configuration, principalId: "another-principal" }, carrier.lease.controllerEpoch)).toThrow("claude_persistent_configuration_scope_denied");
    await session.close({ reason: "evicted" });
    expect(native.closed).toBe(true);
    await expect(carrier.connection.execute({ ...authority, action: "compact", request: {
      queryId: id, startupProbeUuid: native.startupProbeUuid, ...input,
    } })).resolves.toMatchObject({ response: result, throughSequence: 0 });
    await expect(carrier.connection.execute({ ...authority, action: "compact_disposition", request: {
      queryId: id, startupProbeUuid: native.startupProbeUuid, ...input,
    } })).resolves.toMatchObject({ outcome: "accepted", pending: false, nativeResult });
    await expect(carrier.connection.execute({ ...authority, action: "compact", request: {
      queryId: id, startupProbeUuid: randomUUID(), ...input,
    } })).resolves.toMatchObject({ response: { outcome: "failed", crossedSubmissionBoundary: true } });
    expect(f.sessions).toHaveLength(1); expect(native.compact).toHaveBeenCalledOnce();
    const restored = f.client().createSession(sessionOptions(id, { launch: "resume" }));
    await restored.start();
    expect(f.sessions).toHaveLength(2);
    host.freezeAdmission();
    await expect(carrier.connection.execute({ ...authority, action: "compact", request: {
      queryId: id, startupProbeUuid: native.startupProbeUuid, ...input,
    } })).resolves.toMatchObject({ response: result });
    await expect(carrier.connection.execute({ ...authority, action: "compact_disposition", request: {
      queryId: id, startupProbeUuid: native.startupProbeUuid, ...input,
    } })).resolves.toMatchObject({ outcome: "accepted", pending: false, nativeResult });
    await expect(carrier.connection.execute({ ...authority, action: "compact", request: {
      queryId: id, startupProbeUuid: randomUUID(), ...input,
    } })).resolves.toMatchObject({ response: { outcome: "failed", crossedSubmissionBoundary: true } });
    host.restoreAdmission();
    expect(await restored.reconcileCompact(input)).toEqual({ outcome: "accepted", pending: false, nativeResult });
    expect(await restored.compact(input)).toEqual(result);
    expect(native.compact).toHaveBeenCalledOnce();
    expect(f.sessions[1]!.compact).not.toHaveBeenCalled();
    expect(f.sessions.every(query => query.send.mock.calls.length === 0)).toBe(true);
  });

  it("fences an uncertain compaction without converting owner failure into non-admission", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id));
    await session.start(); const native = f.sessions[0]!;
    native.compact.mockRejectedValueOnce(new ClaudeRuntimeCompactError("claude_compact_owner_lost", true));
    const input = { operationId: randomUUID() };
    await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(await session.reconcileCompact(input)).toEqual({ outcome: "unknown", pending: true });
    await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(native.compact).toHaveBeenCalledOnce();
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    expect(host.snapshot().blockers).toEqual(expect.arrayContaining(["active_work", "unsettled_outcome"]));
    await expect(session.compact({ operationId: randomUUID() })).rejects.toMatchObject({ backendCode: "claude_compact_busy", crossedSubmissionBoundary: false });
    await expect(session.send({ operationId: randomUUID(), content: "Do not resend while uncertain." })).rejects.toMatchObject({ crossedSubmissionBoundary: false, backendCode: "claude_persistent_query_busy" });
    expect(native.compact).toHaveBeenCalledOnce(); expect(native.send).not.toHaveBeenCalled();
    await session.close({ reason: "evicted" });
    expect(native.closed).toBe(false);
  });

  it("remembers a positively refused compaction as not applied", async () => {
    const f = await fixture(); await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id));
    await session.start(); const native = f.sessions[0]!;
    await session.send({ operationId: randomUUID(), content: "An active native turn" });
    const input = { operationId: randomUUID() };
    await expect(session.compact(input)).rejects.toMatchObject({ backendCode: "claude_compact_busy", crossedSubmissionBoundary: false });
    expect(await session.reconcileCompact(input)).toEqual({ outcome: "not_applied", pending: false });
    expect(native.compact).not.toHaveBeenCalled();
  });

  it("recovers late exact completion after losing the managed worker response without dispatching again", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id));
    await session.start(); const native = f.sessions[0]!;
    const input = { operationId: randomUUID(), instructions: "Keep the accepted plan." };
    let retained: ClaudeRuntimeCompactResult | undefined;
    const dispatched: string[] = [];
    native.compact.mockImplementation(async request => {
      if (retained) return retained;
      dispatched.push(request.operationId);
      throw new Error("managed_worker_response_lost");
    });
    native.reconcileCompact.mockImplementation(async () => ({ outcome: retained ? "accepted" : "unknown", pending: !retained }));
    await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true });
    expect(await session.reconcileCompact(input)).toEqual({ outcome: "unknown", pending: true });
    expect(dispatched).toEqual([input.operationId]);
    await native.emit({ type: "system", subtype: "compact_boundary", uuid: randomUUID(), session_id: id,
      compact_metadata: { trigger: "manual", pre_tokens: 30_000 } } as SDKMessage);
    await native.emit({ type: "user", uuid: randomUUID(), session_id: id, parent_tool_use_id: null,
      isSynthetic: true, isCompactSummary: true, message: { role: "user", content: "Accepted plan summary." } } as SDKMessage);
    retained = { outcome: "compacted" };
    expect(await session.reconcileCompact(input)).toEqual({ outcome: "accepted", pending: false });
    expect(await session.compact(input)).toEqual(retained);
    await session.flushMessages!();
    expect(dispatched).toEqual([input.operationId]);
    expect(native.compact).toHaveBeenCalledTimes(2); // native admission, then exact retained-result read
    expect(native.send).not.toHaveBeenCalled();
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    expect(host.snapshot().blockers).toEqual([]);
  });

  it("releases the live fence after exact terminal-unknown evidence while preserving failed spend across retirement", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id));
    await session.start(); const native = f.sessions[0]!;
    const input = { operationId: randomUUID() };
    const nativeResult: NonNullable<ClaudeRuntimeCompactResult["nativeResult"]> = { type: "result", subtype: "error_during_execution",
      is_error: true, num_turns: 0, uuid: randomUUID(), session_id: id, user_message_uuid: input.operationId,
      total_cost_usd: 0.001, modelUsage: {}, usage: { input_tokens: 12, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
    native.compact.mockRejectedValueOnce(new ClaudeRuntimeCompactError("claude_compact_failed", true, nativeResult));
    native.reconcileCompact.mockResolvedValue({ outcome: "unknown", pending: false, nativeResult });
    await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true, nativeResult });
    expect(await session.reconcileCompact(input)).toEqual({ outcome: "unknown", pending: false, nativeResult });
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    expect(host.snapshot().blockers).toEqual([]);
    expect(await session.compact({ operationId: randomUUID() })).toEqual({ outcome: "compacted" });
    await session.close({ reason: "evicted" }); expect(native.closed).toBe(true);
    const restored = f.client().createSession(sessionOptions(id, { launch: "resume" })); await restored.start();
    expect(await restored.reconcileCompact(input)).toEqual({ outcome: "unknown", pending: false, nativeResult });
    await expect(restored.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: true, nativeResult });
    expect(f.sessions[1]!.compact).not.toHaveBeenCalled(); expect(native.compact).toHaveBeenCalledTimes(2);
  });

  it("remembers a scoped frozen-admission refusal and never redispatches its operation after admission resumes", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id)); await session.start();
    const native = f.sessions[0]!; const host = f.hosts.get(await carrier.connection.ensure(configuration));
    const input = { operationId: randomUUID() };
    host.freezeAdmission();
    await expect(session.compact(input)).rejects.toMatchObject({ backendCode: "claude_persistent_admission_frozen", crossedSubmissionBoundary: false });
    expect(await session.reconcileCompact(input)).toEqual({ outcome: "not_applied", pending: false });
    host.restoreAdmission();
    await expect(session.compact(input)).rejects.toMatchObject({ crossedSubmissionBoundary: false });
    expect(native.compact).not.toHaveBeenCalled();
    await expect(host.execute({ action: "compact", runtimeId: randomUUID(), controllerEpoch: carrier.lease.controllerEpoch,
      request: { queryId: id, startupProbeUuid: native.startupProbeUuid, operationId: randomUUID() } }, () => {})).rejects.toThrow("claude_persistent_runtime_unknown");
    await expect(host.execute({ action: "compact", runtimeId: host.runtimeId, controllerEpoch: carrier.lease.controllerEpoch + 1,
      request: { queryId: id, startupProbeUuid: native.startupProbeUuid, operationId: randomUUID() } }, () => {})).rejects.toThrow("sidecar_controller_stale");
    expect(native.compact).not.toHaveBeenCalled();
    expect(await session.compact({ operationId: randomUUID() })).toEqual({ outcome: "compacted" });
  });

  it.each(["cwd", "authority"] as const)("cannot use an ended receipt from another %s to bypass frozen admission", async scopeChange => {
    const f = await fixture(); const carrier = await f.attach(); const id = randomUUID();
    const first = f.client().createSession(sessionOptions(id)); await first.start();
    const original = f.sessions[0]!; const input = { operationId: randomUUID(), instructions: "Retain the original scope." };
    expect(await first.compact(input)).toEqual({ outcome: "compacted" });
    await first.close({ reason: "evicted" });
    const restored = f.client().createSession(sessionOptions(id, { launch: "resume", ...(scopeChange === "cwd"
      ? { cwd: "/another-workspace" }
      : { canUseTool: async () => ({ behavior: "deny" as const, message: "Scoped test policy" }) }) }));
    await restored.start(); const current = f.sessions[1]!;
    const host = f.hosts.get(await carrier.connection.ensure(configuration)); host.freezeAdmission();
    const authority = { runtimeId: host.runtimeId, controllerEpoch: carrier.lease.controllerEpoch };
    const request = { queryId: id, startupProbeUuid: current.startupProbeUuid, ...input };
    await expect(carrier.connection.execute({ ...authority, action: "compact", request })).resolves.toMatchObject({
      response: { outcome: "failed", crossedSubmissionBoundary: true, code: "claude_persistent_admission_frozen" } });
    expect(await restored.reconcileCompact(input)).toEqual({ outcome: "unknown", pending: true });
    host.restoreAdmission();
    await expect(carrier.connection.execute({ ...authority, action: "compact", request })).resolves.toMatchObject({
      response: { outcome: "failed", crossedSubmissionBoundary: true, code: "claude_compact_owner_changed" } });
    expect(current.compact).not.toHaveBeenCalled(); expect(original.compact).toHaveBeenCalledOnce();
    expect(await restored.compact({ operationId: randomUUID() })).toEqual({ outcome: "compacted" });
    expect(current.compact).toHaveBeenCalledOnce();
  });

  it("classifies missing-query and scoped stopped-runtime refusals as pre-native failures", async () => {
    const f = await fixture(); const carrier = await f.attach(); const host = f.hosts.get(await carrier.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: carrier.lease.controllerEpoch };
    const request = { queryId: randomUUID(), startupProbeUuid: randomUUID(), operationId: randomUUID() };
    await expect(carrier.connection.execute({ ...authority, action: "compact", request })).resolves.toMatchObject({
      response: { outcome: "failed", code: "claude_persistent_session_not_found", crossedSubmissionBoundary: false } });
    await host.stop();
    await expect(host.execute({ ...authority, action: "compact", request: { ...request, operationId: randomUUID() } }, () => {})).resolves.toMatchObject({
      response: { outcome: "failed", code: "claude_persistent_runtime_unavailable", crossedSubmissionBoundary: false } });
    expect(f.sessions).toHaveLength(0);
  });

  it("admits idle foreground compaction while native background agents remain active", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id)); await session.start();
    const native = f.sessions[0]!;
    await native.emit({ type: "system", subtype: "background_tasks_changed", uuid: randomUUID(), session_id: id,
      tasks: [{ task_id: "background-child", task_type: "local_agent", description: "Independent investigation" }] } as SDKMessage);
    await session.flushMessages!();
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    expect(host.snapshot().blockers).toContain("active_work");
    const input = { operationId: randomUUID() };
    expect(await session.compact(input)).toEqual({ outcome: "compacted" });
    expect(native.compact).toHaveBeenCalledExactlyOnceWith(input);
    expect(host.snapshot().blockers).toContain("active_work");
  });

  it("keeps background-agent permission waits separate from idle foreground compaction admission", async () => {
    const f = await fixture(); const carrier = await f.attach();
    let decide!: (value: { behavior: "deny"; message: string }) => void;
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id, {
      canUseTool: async () => new Promise(resolve => { decide = resolve; }),
    })); await session.start();
    const native = f.sessions[0]!; const abort = new AbortController();
    const permission = native.options.canUseTool!("Read", {}, { requestId: "child-permission", toolUseID: "child-tool",
      agentID: "background-child", signal: abort.signal });
    await vi.waitFor(() => expect(decide).toBeTypeOf("function"));
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    expect(host.snapshot().blockers).toContain("pending_interaction");
    const input = { operationId: randomUUID() };
    expect(await session.compact(input)).toEqual({ outcome: "compacted" });
    expect(native.compact).toHaveBeenCalledExactlyOnceWith(input);
    decide({ behavior: "deny", message: "Test completed." }); await permission;
    await native.options.onPermissionResponseDelivered!({ requestId: "child-permission", toolUseID: "child-tool" });
    await session.flushMessages!();
  });

  it("keeps lightweight refused identities without consuming the full terminal-receipt capacity", async () => {
    const f = await fixture(); await f.attach();
    const id = randomUUID(); const session = f.client().createSession(sessionOptions(id)); await session.start();
    const native = f.sessions[0]!; const sendId = randomUUID();
    await session.send({ operationId: sendId, content: "Foreground work" });
    const first = { operationId: randomUUID(), instructions: "Keep the accepted plan." };
    for (let index = 0; index < 300; index++) {
      await expect(session.compact(index ? { ...first, operationId: randomUUID() } : first)).rejects.toMatchObject({ crossedSubmissionBoundary: false, backendCode: "claude_compact_busy" });
    }
    expect(native.compact).not.toHaveBeenCalled();
    await native.emit({ type: "result", subtype: "success", uuid: randomUUID(), session_id: id,
      user_message_uuid: sendId, user_message_uuids: [sendId], result: "Complete", num_turns: 1 } as unknown as SDKMessage);
    await session.flushMessages!();
    expect(await session.compact({ operationId: randomUUID() })).toEqual({ outcome: "compacted" });
    await expect(session.compact(first)).rejects.toMatchObject({ crossedSubmissionBoundary: false, backendCode: "claude_compact_busy" });
    expect(native.compact).toHaveBeenCalledOnce();
  });

  it("reserves aggregate terminal-receipt capacity before a second session can dispatch", async () => {
    const f = await fixture({ maximumCompactReceiptBytes: 256 * 1024 }); await f.attach();
    const first = f.client().createSession(sessionOptions(randomUUID())); await first.start();
    const second = f.client().createSession(sessionOptions(randomUUID())); await second.start();
    let finish!: (value: ClaudeRuntimeCompactResult) => void;
    f.sessions[0]!.compact.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const result = first.compact({ operationId: randomUUID() });
    await vi.waitFor(() => expect(f.sessions[0]!.compact).toHaveBeenCalledOnce());
    await expect(second.compact({ operationId: randomUUID() })).rejects.toMatchObject({ crossedSubmissionBoundary: false, backendCode: "claude_compact_receipt_capacity" });
    expect(f.sessions[1]!.compact).not.toHaveBeenCalled();
    finish({ outcome: "compacted" }); expect(await result).toEqual({ outcome: "compacted" });
    expect(await second.compact({ operationId: randomUUID() })).toEqual({ outcome: "compacted" });
    expect(f.sessions[1]!.compact).toHaveBeenCalledOnce();
  });

  const agentToolMcp: NonNullable<ClaudeRuntimeSessionOptions["agentToolMcp"]> = {
    command: "/remote/sedes/sidecar/sedes",
    mode: "individual",
    endpoint: "unix:///run/user/1000/sedes/agent-tools.sock",
    sourceCapability: "m".repeat(48),
  };

  it.each([
    { name: "enabling Native tools", before: { enabled: false, enabledToolIds: [] as string[], presentation: { surface: "native", mode: "individual" } }, after: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "native", mode: "individual" } } },
    { name: "changing Native tool IDs", before: { enabled: true, enabledToolIds: ["agent.context"], presentation: { surface: "native", mode: "individual" } }, after: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "native", mode: "individual" } } },
    { name: "switching Native to CLI", before: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "native", mode: "individual" } }, after: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "cli", mode: "individual" } } },
    { name: "switching CLI to Native", before: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "cli", mode: "individual" } }, after: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "native", mode: "individual" } } },
    { name: "changing Native mode", before: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "native", mode: "individual" } }, after: { enabled: true, enabledToolIds: ["thread.status"], presentation: { surface: "native", mode: "progressive" } } },
  ] as const)("retires a detached persistent query before $name", async ({ before, after }) => {
    const f = await fixture({ validateAgentToolMcp: () => {} });
    const carrier = await f.attach();
    const first = f.client();
    const id = randomUUID();
    const options = (policy: typeof before | typeof after) => sessionOptions(id, policy.presentation.surface === "native"
      ? { agentToolMcp: { ...agentToolMcp, mode: policy.presentation.mode } }
      : { environment: { SEDES_AGENT_TOOL_CLI_MODE: policy.presentation.mode, SEDES_AGENT_TOOL_ENDPOINT: agentToolMcp.endpoint, SEDES_AGENT_TOOL_SOURCE_CAPABILITY: agentToolMcp.sourceCapability, PATH: "/remote/sedes/sidecar:/usr/bin" } });
    await first.createSession(options(before)).start();
    const original = f.sessions[0]!;
    await carrier.close();
    expect(original.closed).toBe(false);
    await f.attach();
    const replacement = f.client();
    const refresh = policyRefreshGateway(replacement, id, before);
    await refresh.mutate(after);
    expect(original.close).toHaveBeenCalledOnce();
    expect(original.close.mock.invocationCallOrder[0]).toBeLessThan(refresh.update.mock.invocationCallOrder[0]!);
    await replacement.createSession(options(after)).start();
    expect(f.sessions).toHaveLength(2);
    expect(f.sessions[1]!.options.agentToolMcp?.mode).toBe(after.presentation.surface === "native" ? after.presentation.mode : undefined);
    expect(refresh.policy()).toMatchObject({ ...after, revision: 2 });
  });

  it.each(["busy", "failure"] as const)("keeps policy unchanged when a detached persistent query release reports %s", async failure => {
    const f = await fixture({ validateAgentToolMcp: () => {} });
    const carrier = await f.attach();
    const id = randomUUID();
    const active = f.client().createSession(sessionOptions(id, { agentToolMcp }));
    await active.start();
    if (failure === "busy") await active.send({ operationId: randomUUID(), content: "Still running" });
    await carrier.close();
    await f.attach();
    const replacement = f.client();
    if (failure === "failure") vi.spyOn(replacement, "retireSession").mockRejectedValueOnce(new Error("lost release response"));
    const before = { enabled: false, enabledToolIds: [], presentation: { surface: "native", mode: "individual" } } as const;
    const refresh = policyRefreshGateway(replacement, id, before);
    await expect(refresh.mutate({ ...before, enabled: true, enabledToolIds: ["thread.status"] })).rejects.toMatchObject({
      code: failure === "busy" ? "invalid_transition" : "runtime_unavailable",
      ...(failure === "failure" ? { retryable: true, message: expect.stringContaining("policy was not changed") } : {}),
    });
    expect(refresh.update).not.toHaveBeenCalled();
    expect(refresh.policy()).toMatchObject({ ...before, revision: 1 });
    expect(f.sessions[0]!.closed).toBe(false);
    if (failure === "failure") {
      // Proven local retirement leaves admission usable: retry directly,
      // without a server restart or changing the expected policy revision.
      await refresh.mutate({ ...before, enabled: true, enabledToolIds: ["thread.status"] });
      expect(refresh.update).toHaveBeenCalledOnce();
      expect(refresh.policy()).toMatchObject({ enabled: true, revision: 2 });
      expect(f.sessions[0]!.closed).toBe(true);
    }
  });

  it("reattaches the original application query when the controller's tool endpoint changes or is unavailable", async () => {
    const validate = vi.fn();
    const f = await fixture({ validateAgentToolMcp: validate });
    const original = await f.attach();
    const applicationThreadId = randomUUID(), sessionId = randomUUID();
    const options = sessionOptions(sessionId, { applicationThreadId, agentToolMcp });
    await f.client().createSession(options).start();
    const worker = f.sessions[0]!;
    await original.close();
    const current = await f.attach();
    const runtimeId = f.services.status().resources[0]!.resourceId;
    const request = { queryId: sessionId, sessionId, cwd: "/workspace", launch: "resume" as const,
      enableCanUseTool: false, environment: {} };
    const open = (threadId: string, mcp?: typeof agentToolMcp, cwd = request.cwd) =>
      current.connection.execute({ action: "open", runtimeId, controllerEpoch: current.lease.controllerEpoch,
        applicationThreadId: threadId, replay: "full", request: { ...request, cwd, agentToolMcp: mcp } });
    await expect(open(applicationThreadId)).rejects.toThrow("claude_persistent_runtime_not_attached");
    expect(await current.connection.lookup(configuration, current.lease.controllerEpoch)).toBe(runtimeId);
    const sibling = new ClaudeSidecarRuntimeConnection(current.mainChannel, "sibling-backend");
    await expect(sibling.execute({ runtimeId, controllerEpoch: current.lease.controllerEpoch, action: "attach", replay: "full", request: { sessionId } }))
      .rejects.toMatchObject({ code: "claude_persistent_runtime_not_attached" });
    await expect(open(applicationThreadId)).resolves.toMatchObject({ reattached: true });
    await expect(open(applicationThreadId, { ...agentToolMcp, endpoint: "unix:///run/user/1000/sedes/new.sock" }))
      .resolves.toMatchObject({ reattached: true });
    await expect(open(randomUUID(), agentToolMcp)).rejects.toThrow("claude_persistent_session_configuration_conflict");
    await expect(open(applicationThreadId, agentToolMcp, "/different-workspace")).rejects.toThrow("claude_persistent_session_configuration_conflict");
    expect(f.sessions).toEqual([worker]);
    expect(f.sessions[0]!.options.agentToolMcp).toEqual(agentToolMcp);
    expect(validate).toHaveBeenCalledOnce();
  });

  it("admits a Native MCP server only through the sidecar's own validator", async () => {
    const open = (
      attached: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["attach"]>>,
      runtimeId: string,
      request: Record<string, unknown>,
    ) => attached.connection.execute({ action: "open", runtimeId,
      controllerEpoch: attached.lease.controllerEpoch, replay: "full", request } as never);
    const validate = vi.fn((candidate: NonNullable<ClaudeRuntimeSessionOptions["agentToolMcp"]>) => {
      if (candidate.command !== agentToolMcp.command) throw new Error("claude_persistent_agent_tool_mcp_denied");
    });
    const f = await fixture({ validateAgentToolMcp: validate });
    const attached = await f.attach();
    const sessionId = randomUUID();
    await f.client().createSession(sessionOptions(sessionId, { agentToolMcp })).start();
    expect(validate).toHaveBeenCalledWith(agentToolMcp, scope.backendInstanceId);
    expect(f.runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentToolMcp, environment: {} }),
    );
    const runtimeId = f.services.status().resources[0]!.resourceId;
    const request = { queryId: sessionId, sessionId, cwd: "/workspace", launch: "resume",
      enableCanUseTool: false, environment: {}, agentToolMcp };
    // A reattach must present the same MCP authority as the retained query.
    await expect(open(attached, runtimeId, {
      ...request, agentToolMcp: { ...agentToolMcp, mode: "progressive" },
    })).rejects.toThrow();
    await expect(open(attached, runtimeId, { ...request, agentToolMcp: undefined }))
      .rejects.toThrow();
    const other = randomUUID();
    await expect(open(attached, runtimeId, {
      ...request, queryId: other, sessionId: other, launch: "new",
      agentToolMcp: { ...agentToolMcp, command: "/tmp/other/sedes" },
    })).rejects.toThrow();
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);

    const unvalidated = await fixture();
    const unvalidatedCarrier = await unvalidated.attach();
    await unvalidated.client().createSession(sessionOptions(randomUUID())).start();
    const unvalidatedRuntime = unvalidated.services.status().resources[0]!.resourceId;
    const denied = randomUUID();
    await expect(open(unvalidatedCarrier, unvalidatedRuntime, {
      ...request, queryId: denied, sessionId: denied, launch: "new",
    })).rejects.toThrow();
    expect(unvalidated.runtime.createSession).toHaveBeenCalledTimes(1);
  });

  it("a freshly constructed Claude client adopts its saved contract on an empty owner found by existing-only lookup", async () => {
    const changed = { MODE:{kind:"literal" as const,value:"new"} };
    const f = await fixture({ emptyWorker: () => true, readLaunchConfiguration: () => ({...configuration,startupEnvironmentVariables:changed}) });
    const carrier = await f.attach();
    const id = await carrier.connection.ensure(configuration);
    const originalPolicy = f.services.executionPolicy(carrier.lease.controllerEpoch);
    installFixturePolicy(f.services, carrier.lease.controllerEpoch, serviceConfiguration,
      {...originalPolicy, backends:originalPolicy.backends.map(backend => ({...backend,launchDigest:runtimeLaunchDigest.claude_agent_sdk(configuration,changed)}))});
    const next = f.client(changed);
    await expect(next.listSessions({dir:"/workspace"}, {})).resolves.toEqual([]);
    expect(f.hosts.get(id).input.configuration.startupEnvironmentVariables).toEqual(changed);
    expect(f.runtime.listSessions).toHaveBeenCalledOnce();
    expect(f.disposeEmpty).toHaveBeenCalledOnce();
  });

  it("wakes an evicted Claude worker with saved launch settings and preserves its settled compact journal", async () => {
    let desired: ClaudePersistentConfiguration | undefined = configuration;
    let provedEmpty = false;
    const f = await fixture({ emptyWorker: () => provedEmpty, readLaunchConfiguration: () => desired });
    const carrier = await f.attach();
    const client = f.client();
    const id = randomUUID();
    const query = client.createSession(sessionOptions(id));
    await query.start();
    const runtimeId = f.services.status().resources[0]!.resourceId;
    const native = f.sessions[0]!;
    const operation = { operationId: randomUUID(), instructions:"summarize" };
    native.compact.mockResolvedValueOnce({ outcome:"compacted" });
    const compact = await query.compact!(operation);
    const originalPolicy = f.services.executionPolicy(carrier.lease.controllerEpoch);
    const update = (config: ClaudePersistentConfiguration) => installFixturePolicy(f.services, carrier.lease.controllerEpoch, serviceConfiguration,
      {...originalPolicy,backends:originalPolicy.backends.map(backend => ({ ...backend,launchDigest:runtimeLaunchDigest.claude_agent_sdk(config,config.startupEnvironmentVariables) }))});
    const next = { ...configuration, executablePath:"/new/claude", initializationTimeoutMs:8000, startupEnvironmentVariables:{ MODE:{kind:"literal" as const,value:"updated"} } };
    desired = next;
    update(next);
    await expect(carrier.connection.ensure(next)).rejects.toThrow("claude_persistent_configuration_restart_required");
    await query.close({ reason:"evicted" });
    expect(native.closed).toBe(true);
    await expect(carrier.connection.ensure(next)).rejects.toThrow("claude_persistent_configuration_restart_required");
    provedEmpty = true;
    const wrongStore = {...next,configDirectory:"/another/store"};
    update(wrongStore);
    await expect(carrier.connection.ensure(wrongStore)).rejects.toThrow("claude_persistent_configuration_restart_required");
    update(next);
    await expect(client.listSessions({dir:"/workspace"}, {})).resolves.toEqual([]);
    expect(f.createRuntime.mock.calls.map(([config]) => config.executablePath)).toEqual([configuration.executablePath,next.executablePath]);
    expect(f.createRuntime.mock.calls[1]![0]).toEqual(next);
    expect(f.disposeEmpty).toHaveBeenCalledOnce();
    await expect(carrier.connection.execute({runtimeId,controllerEpoch:carrier.lease.controllerEpoch,action:"compact",request:{
      queryId:id,startupProbeUuid:native.startupProbeUuid,...operation,
    }})).resolves.toMatchObject({response:compact});
    desired = undefined;
    await expect(client.listSessions({dir:"/workspace"}, {})).rejects.toThrow();
  });

  it("reattaches after main restart with pending startup edits and applies them only after explicit restart", async () => {
    const f = await fixture();
    const applied: EnvironmentVariableOverrides = { PATH: { kind: "literal", value: "/applied/bin" } };
    const desired: EnvironmentVariableOverrides = { PATH: { kind: "literal", value: "/pending/bin" } };
    const firstCarrier = await f.attach(applied);
    const first = f.client(applied);
    const sessionId = randomUUID();
    await first.createSession(sessionOptions(sessionId)).start();
    const runtimeId = f.services.status().resources[0]!.resourceId;
    expect(f.createRuntime).toHaveBeenCalledOnce();
    const appliedFingerprint = f.hosts.inspect(runtimeId).startupEnvironmentFingerprint;
    expect(appliedFingerprint).toBe(configurationFingerprint(applied));
    await first.close(); await firstCarrier.close();
    expect(f.runtime.close).not.toHaveBeenCalled();

    const secondCarrier = await f.attach(desired);
    await expect(secondCarrier.connection.ensure({ ...configuration, startupEnvironmentVariables: desired })).rejects.toMatchObject({ code: "claude_persistent_configuration_restart_required" });
    const replacement = f.client(desired);
    await replacement.createSession(sessionOptions(sessionId, { launch: "resume" })).start();
    await expect(replacement.listSessions({ dir: "/workspace" }, {})).resolves.toEqual([]);
    await replacement.createSession(sessionOptions(randomUUID())).start();
    expect(f.runtime.listSessions).toHaveBeenCalledOnce();
    expect(f.createRuntime).toHaveBeenCalledOnce();
    expect(f.runtime.createSession).toHaveBeenCalledTimes(2);
    expect(f.hosts.get(runtimeId).input.configuration.startupEnvironmentVariables).toEqual(applied);
    expect(f.hosts.inspect(runtimeId).startupEnvironmentFingerprint).toBe(appliedFingerprint);
    await expect(secondCarrier.connection.ensure({ ...configuration, startupEnvironmentVariables: desired, executablePath: "/changed/claude" })).rejects.toThrow();
    await replacement.close();
    await secondCarrier.connection.stop({ configuration: { ...configuration, startupEnvironmentVariables: desired }, runtimeId, controllerEpoch: secondCarrier.lease.controllerEpoch, expectedRevision: f.hosts.inspect(runtimeId).revision, force: false });
    const restarted = f.client(desired);
    await restarted.createSession(sessionOptions(randomUUID())).start();
    const newId = f.services.status().resources[0]!.resourceId;
    expect(newId).not.toBe(runtimeId);
    expect(f.createRuntime).toHaveBeenCalledTimes(2);
    expect(f.hosts.get(newId).input.configuration.startupEnvironmentVariables).toEqual(desired);
    expect(f.hosts.inspect(newId).startupEnvironmentFingerprint).toBe(configurationFingerprint(desired));
  });

  it("waits for explicit eviction cleanup before reopening and never attaches to the departing query", async () => {
    const f = await fixture();
    const carrier = await f.attach();
    const client = f.client();
    const sessionId = randomUUID();
    const session = client.createSession(sessionOptions(sessionId));
    await session.start();
    const native = f.sessions[0]!;
    const close = native.close.getMockImplementation()!;
    let finish!: () => void;
    const cleanup = new Promise<void>(resolve => { finish = resolve; });
    native.close.mockImplementationOnce(async () => { await cleanup; await close(); });
    const evicting = session.close({ reason: "evicted" });
    await vi.waitFor(() => expect(native.close).toHaveBeenCalledOnce());
    const authority = { runtimeId: f.services.status().resources[0]!.resourceId, controllerEpoch: carrier.lease.controllerEpoch };
    const execute = vi.spyOn(f.hosts.get(authority.runtimeId), "execute");
    const attaching = expect(carrier.connection.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } })).rejects.toThrow("sidecar_operation_failed");
    await vi.waitFor(() => expect(execute.mock.calls.some(([command]) => command.action === "attach")).toBe(true));
    const restored = f.client().createSession(sessionOptions(sessionId, { launch: "resume" }));
    const opening = restored.start();
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([evicting, attaching, opening]);
    expect(f.runtime.createSession).toHaveBeenCalledTimes(2);
    expect(f.sessions[1]!.closed).toBe(false);
    await restored.close({ reason: "evicted" });
  });

  function forkOptions(sessionId: string, overrides: Partial<Parameters<ClaudePersistentRuntimeClient["forkSession"]>[0]> = {}) {
    return { executablePath: configuration.executablePath, initializationTimeoutMs: 5_000, sessionId,
      sourceSessionId: randomUUID(), resumeSessionAt: randomUUID(), cwd: "/workspace", title: "Source",
      model: "claude-sonnet-4-6", effort: "low" as const, environment: {}, ...overrides };
  }

  it("runs a fork launch to its proven exit on the host, then attaches the child as its own runtime", async () => {
    const f = await fixture();
    await f.attach();
    const client = f.client();
    const childId = randomUUID();
    await expect(client.forkSession(forkOptions(childId))).resolves.toEqual({ cliRelease: "2.1.287" });
    const launch = f.sessions[0]!;
    // Locked down, confirmed, and closed before the host answered.
    expect(launch.options).toMatchObject({ launch: "fork", sessionId: childId, model: "claude-sonnet-4-6", effort: "low", environment: {} });
    for (const key of ["canUseTool", "permissionMode", "allowDangerouslySkipPermissions", "agentToolMcp"]) expect(launch.options).not.toHaveProperty(key);
    expect(launch.setEffort).toHaveBeenCalledWith("low");
    expect(launch.closed).toBe(true);
    const runtimeId = f.services.status().resources[0]!.resourceId;
    const host = f.hosts.get(runtimeId);
    expect(host.abandonmentEvidence()).toMatchObject({ sessionCount: 0, state: "idle" });

    const bridge = vi.fn<CanUseTool>(async () => ({ behavior: "deny", message: "no" }));
    const child = client.createSession(sessionOptions(childId, { launch: "resume", canUseTool: bridge, permissionMode: "acceptEdits" }));
    await expect(child.start()).resolves.toMatchObject({ cliRelease: "2.1.287" });
    expect(f.runtime.createSession).toHaveBeenCalledTimes(2);
    expect(f.sessions[1]!.options).toMatchObject({ launch: "resume", sessionId: childId, permissionMode: "acceptEdits" });
    expect(f.sessions[1]!.options.canUseTool).toBeTypeOf("function");
    await child.close({ reason: "evicted" });
    expect(host.abandonmentEvidence()).toMatchObject({ sessionCount: 0 });
  });

  it("reports a failed fork launch by code after closing it, and holds child reads until its exit", async () => {
    const f = await fixture();
    await f.attach();
    const client = f.client();
    const mismatch = randomUUID();
    await expect(client.forkSession(forkOptions(mismatch, { model: "claude-opus-5" }))).rejects.toMatchObject({
      name: "SidecarOperationError", code: "claude_fork_effective_settings_mismatch",
    });
    expect(f.sessions[0]!.closed).toBe(true);

    const childId = randomUUID();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.runtime.createSession.mockImplementationOnce((options) => {
      const session = new FakePersistentClaudeSession(options);
      session.start.mockImplementation(async () => { await gate; return session.initialization; });
      f.sessions.push(session);
      return session;
    });
    const forking = client.forkSession(forkOptions(childId));
    await vi.waitFor(() => expect(f.sessions).toHaveLength(2));
    // A running fork launch is never a session a replacement main should attach.
    const host = f.hosts.get(f.services.status().resources[0]!.resourceId);
    expect(host.retainedWork().retainedSessionIds).not.toContain(childId);
    expect(host.abandonmentEvidence().sessions.map(session => session.sessionId)).not.toContain(childId);
    expect(host.snapshot().blockers).toContain("active_work");
    const read = client.hasSessionTranscript(childId, { dir: "/workspace" }, {});
    const settled = vi.fn();
    void read.then(settled);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(settled).not.toHaveBeenCalled();
    expect(f.runtime.hasSessionTranscript).not.toHaveBeenCalled();
    // Nothing else can open the identity while its launch runs.
    const early = client.createSession(sessionOptions(childId, { launch: "resume" }));
    await expect(early.start()).rejects.toThrow();
    await early.close().catch(() => undefined);
    release();
    await forking;
    await expect(read).resolves.toBe(false);
    expect(f.sessions[1]!.closed).toBe(true);
  });

  it("counts fork launches against the host's session cap and refuses beyond it", async () => {
    const f = await fixture();
    await f.attach();
    const client = f.client();
    const sessions = Array.from({ length: 32 }, () => client.createSession(sessionOptions(randomUUID())));
    await Promise.all(sessions.map(session => session.start()));
    await expect(client.forkSession(forkOptions(randomUUID()))).rejects.toMatchObject({ code: "claude_fork_launch_refused_capacity" });
    const refused = client.createSession(sessionOptions(randomUUID()));
    await expect(refused.start()).rejects.toMatchObject({ backendCode: "claude_persistent_session_capacity_exceeded", retryable: true });
    await refused.close().catch(() => undefined);
    expect(f.runtime.createSession).toHaveBeenCalledTimes(32);
    await Promise.all(sessions.map(session => session.close({ reason: "evicted" })));
  });

  it("preserves idle queries across detach and closes only the deliberately evicted query", async () => {
    const f = await fixture();
    const carrier = await f.attach();
    const client = f.client();
    const a = client.createSession(sessionOptions(randomUUID()));
    const b = client.createSession(sessionOptions(randomUUID()));
    await Promise.all([a.start(), b.start()]);
    await a.close({ reason: "evicted" });
    expect(f.sessions[0]!.closed).toBe(true);
    expect(f.sessions[1]!.closed).toBe(false);
    await carrier.close();
    expect(f.sessions[1]!.closed).toBe(false);
    await f.attach();
    await client.attachment();
    await b.close({ reason: "evicted" });
    expect(f.sessions[1]!.closed).toBe(true);
  });

  it("withdraws on Stop, before interrupting, only inputs Claude has not started, and records only those Claude withdrew", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const client = f.client();
    const sessionId = randomUUID();
    const roots = new Map<string, string>();
    const remote = client.createSession(sessionOptions(sessionId, { onMessage: (message, evidence) => {
      if (evidence?.consumedTurnRootUuid && message.type === "user") roots.set(String(message.uuid), evidence.consumedTurnRootUuid);
    } }));
    await remote.start();
    // The owner withdraws; main sends no request of its own.
    expect(remote.cancelQueuedInput).toBeUndefined();
    const native = f.sessions[0]!;
    const turn = { operationId: randomUUID(), content: "Run the long task." };
    const folded = { operationId: randomUUID(), content: "Use tabs.", priority: "next" as const };
    const withdrawn = { operationId: randomUUID(), content: "Also check the lexer.", priority: "next" as const };
    const unconfirmed = { operationId: randomUUID(), content: "Mention the tests.", priority: "next" as const };
    const failing = { operationId: randomUUID(), content: "Keep it short.", priority: "next" as const };
    await remote.send(turn);
    await native.emit(lifecycle(sessionId, turn.operationId, "started"));
    for (const steer of [folded, withdrawn, unconfirmed, failing]) {
      await remote.send(steer);
      await native.emit(lifecycle(sessionId, steer.operationId, "queued"));
    }
    // Claude folded one steer into the running turn before the Stop landed;
    // the owner places it in that turn at once and no longer holds it.
    await native.emit(lifecycle(sessionId, folded.operationId, "started"));
    await remote.flushMessages?.();
    await vi.waitFor(() => expect(roots.get(folded.operationId)).toBe(turn.operationId));
    native.cancelQueuedInput.mockImplementation(async operationId => {
      if (operationId === failing.operationId) throw new Error("claude_control_request_failed");
      // Claude's answer alone records nothing; only the lifecycle frame does.
      if (operationId === withdrawn.operationId) await native.emit(lifecycle(sessionId, withdrawn.operationId, "cancelled"));
      return true;
    });
    await remote.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000 });
    // A failed request does not block the interrupt, which comes last.
    expect(native.cancelQueuedInput.mock.calls.map(([operationId]) => [operationId])).toEqual([[withdrawn.operationId], [unconfirmed.operationId], [failing.operationId]]);
    expect(native.interrupt).toHaveBeenCalledOnce();
    expect(Math.max(...native.cancelQueuedInput.mock.invocationCallOrder)).toBeLessThan(native.interrupt.mock.invocationCallOrder[0]!);
    // The interrupted turn closes the inputs it started with `cancelled` too.
    await native.emit(lifecycle(sessionId, folded.operationId, "cancelled"));
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({
      pendingInputIds: [unconfirmed.operationId, failing.operationId] });
    expect(host.abandonmentEvidence().sessions[0]!.activeOperationIds).not.toContain(withdrawn.operationId);
    const query = { sessionId, cwd: "/workspace" };
    await expect(client.submissionDisposition({ ...query, operationId: withdrawn.operationId })).resolves.toBe("cancelled");
    for (const input of [turn, folded, unconfirmed, failing]) {
      await expect(client.submissionDisposition({ ...query, operationId: input.operationId })).resolves.toBe("submitted");
    }
    // The withdrawal outlives the query: it is proof, not tracking state.
    native.options.onFailure?.(new Error("claude_test_query_lost"));
    await expect(client.submissionDisposition({ ...query, operationId: withdrawn.operationId })).resolves.toBe("cancelled");
    await expect(client.submissionDisposition({ ...query, operationId: folded.operationId })).resolves.toBe("session_ended");
  });

  it("withdraws on Stop a steer an earlier main attachment sent, which the replacement main never saw", async () => {
    const f = await fixture();
    const first = await f.attach();
    const firstClient = f.client();
    const sessionId = randomUUID();
    const original = firstClient.createSession(sessionOptions(sessionId));
    await original.start();
    const native = f.sessions[0]!;
    const turn = { operationId: randomUUID(), content: "Run the long task." };
    const steer = { operationId: randomUUID(), content: "Also check the lexer.", priority: "next" as const };
    await original.send(turn);
    await native.emit(lifecycle(sessionId, turn.operationId, "started"));
    await original.send(steer);
    await native.emit(lifecycle(sessionId, steer.operationId, "queued"));
    // Main restarts while Claude still holds the steer.
    await firstClient.close();
    await first.close();
    expect(native.close).not.toHaveBeenCalled();

    const second = await f.attach();
    const host = f.hosts.get(await second.connection.ensure(configuration));
    const client = f.client();
    const replacement = client.createSession(sessionOptions(sessionId, { launch: "resume" }));
    await replacement.start();
    expect(replacement.reattached).toBe(true);
    await expect(client.submissionDisposition({ sessionId, cwd: "/workspace", operationId: steer.operationId })).resolves.toBe("submitted");
    native.cancelQueuedInput.mockImplementation(async operationId => {
      await native.emit(lifecycle(sessionId, operationId, "cancelled"));
      return true;
    });
    await replacement.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000 });
    expect(native.cancelQueuedInput.mock.calls.map(([operationId]) => [operationId])).toEqual([[steer.operationId]]);
    expect(native.cancelQueuedInput.mock.invocationCallOrder[0]).toBeLessThan(native.interrupt.mock.invocationCallOrder[0]!);
    // It no longer counts as work Claude can still run after the Stop.
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({ pendingInputIds: [] });
    expect(host.abandonmentEvidence().sessions[0]!.activeOperationIds).not.toContain(steer.operationId);
    await expect(client.submissionDisposition({ sessionId, cwd: "/workspace", operationId: steer.operationId })).resolves.toBe("cancelled");
    await expect(client.submissionDisposition({ sessionId, cwd: "/workspace", operationId: turn.operationId })).resolves.toBe("submitted");
  });

  it("retains an operation-specific Stop acknowledgement across main replacement without redispatch", async () => {
    const f = await fixture();
    const first = await f.attach();
    const firstClient = f.client();
    const sessionId = randomUUID();
    const original = firstClient.createSession(sessionOptions(sessionId));
    await original.start();
    const native = f.sessions[0]!;
    const input = { applicationOperationId: "api-client-stop-operation", deadlineAt: Date.now() + 30_000 };
    await original.interrupt(input);
    await firstClient.close();
    await first.close();
    await f.attach();
    const secondClient = f.client();
    const replacement = secondClient.createSession(sessionOptions(sessionId, { launch: "resume" }));
    await replacement.start();
    expect(replacement.reattached).toBe(true);
    await expect(replacement.reconcileInterrupt!(input)).resolves.toBe("accepted");
    await replacement.interrupt(input);
    expect(native.interrupt).toHaveBeenCalledOnce();
    expect(f.runtime.createSession).toHaveBeenCalledOnce();
  });

  it("recovers the native Stop acknowledgement lost with the old main carrier", async () => {
    const f = await fixture();
    const first = await f.attach();
    const firstClient = f.client();
    const sessionId = randomUUID();
    const original = firstClient.createSession(sessionOptions(sessionId));
    await original.start();
    const native = f.sessions[0]!;
    let acknowledge!: () => void;
    native.interrupt.mockImplementationOnce(() => new Promise<undefined>(resolve => { acknowledge = () => resolve(undefined); }));
    const input = { applicationOperationId: randomUUID(), deadlineAt: Date.now() + 30_000 };
    const failed = expect(original.interrupt(input)).rejects.toBeDefined();
    await vi.waitFor(() => expect(native.interrupt).toHaveBeenCalledOnce());
    await first.close();
    await failed;
    acknowledge();
    await firstClient.close();
    await f.attach();
    const replacement = f.client().createSession(sessionOptions(sessionId, { launch: "resume" }));
    await replacement.start();
    await vi.waitFor(async () => expect(await replacement.reconcileInterrupt!(input)).toBe("accepted"));
    expect(native.interrupt).toHaveBeenCalledOnce();
    expect(f.runtime.createSession).toHaveBeenCalledOnce();
  });

  it("retains a late native Stop acknowledgement as unknown and never redispatches it", async () => {
    const f = await fixture();
    await f.attach();
    const client = f.client();
    const sessionId = randomUUID();
    const remote = client.createSession(sessionOptions(sessionId));
    await remote.start();
    const native = f.sessions[0]!;
    let acknowledge!: () => void;
    native.interrupt.mockImplementationOnce(() => new Promise<undefined>(resolve => { acknowledge = () => resolve(undefined); }));
    const input = { applicationOperationId: randomUUID(), deadlineAt: Date.now() + 100 };
    const failed = expect(remote.interrupt(input)).rejects.toBeDefined();
    await vi.waitFor(() => expect(native.interrupt).toHaveBeenCalledOnce());
    await failed;
    acknowledge();
    // A new translated remote duration must not reopen the retained owner entry.
    await expect(remote.reconcileInterrupt!({ ...input, deadlineAt: Date.now() + 30_000 })).resolves.toBe("unknown");
    await expect(remote.interrupt({ ...input, deadlineAt: Date.now() + 30_000 })).rejects.toBeDefined();
    expect(native.interrupt).toHaveBeenCalledOnce();
  });

  it("reattaches the same active native query after main client replacement and replays disconnected output once", async () => {
    const f = await fixture();
    const first = await f.attach();
    const originalClient = f.client();
    const sessionId = randomUUID();
    const originalMessages = vi.fn();
    const original = originalClient.createSession(sessionOptions(sessionId, { onMessage: originalMessages }));
    await original.start();
    const native = f.sessions[0]!;
    const operation = { operationId: randomUUID(), content: "Keep working remotely." };
    original.send(operation);
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledTimes(1));
    const beforeDisconnect = firstDelta(sessionId, "Started before the connection was lost.", operation.operationId);
    await native.emit(beforeDisconnect);
    await vi.waitFor(() => expect(originalMessages.mock.calls.map(([message]) => message)).toEqual([acceptedInput(sessionId, operation), beforeDisconnect]));
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual(["active_work"]));
    const originalRuntimeId = f.services.status().resources[0]!.resourceId;
    const incarnation = f.services.serviceIncarnation;

    await originalClient.close();
    await first.close();
    expect(native.close).not.toHaveBeenCalled();
    expect(f.runtime.close).not.toHaveBeenCalled();
    expect(f.services.status().resources[0]!.blockers).toContain("active_work");
    const buffered = [delta(sessionId, "Still "), delta(sessionId, "running remotely.")];
    for (const message of buffered) await native.emit(message);
    expect(originalMessages).toHaveBeenCalledTimes(2);

    const second = await f.attach();
    expect(second.lease.controllerEpoch).toBeGreaterThan(first.lease.controllerEpoch);
    expect(second.lease.serviceIncarnation).toBe(incarnation);
    const restoredMessages = vi.fn();
    const restoredClient = f.client();
    await expect(restoredClient.submissionDisposition({ sessionId, operationId: operation.operationId, cwd: "/workspace" })).resolves.toBe("submitted");
    await expect(restoredClient.submissionDisposition({ sessionId, operationId: operation.operationId, cwd: "/other-workspace" })).resolves.toBe("unknown");
    await expect(restoredClient.submissionDisposition({ sessionId, operationId: randomUUID(), cwd: "/workspace" })).resolves.toBe("unknown");
    await expect(restoredClient.submissionDisposition({ sessionId: randomUUID(), operationId: operation.operationId, cwd: "/workspace" })).resolves.toBe("unknown");
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
    const restored = restoredClient.createSession(sessionOptions(sessionId, { launch: "resume", onMessage: restoredMessages }));
    await restored.start();
    // Deltas no main was offered fold into one frame; the offered one stays exact.
    const replay = [acceptedInput(sessionId, operation), beforeDisconnect,
      { ...buffered[1]!, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Still running remotely." } } }];
    await vi.waitFor(() => expect(restoredMessages.mock.calls.map(([message]) => message)).toEqual(replay));
    expect(restored.startupProbeUuid).toBe(original.startupProbeUuid);
    expect(f.services.status().resources[0]!.resourceId).toBe(originalRuntimeId);
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
    expect(native.start).toHaveBeenCalledTimes(1);

    restored.send(operation);
    await restored.setModel("claude-sonnet-4-6");
    expect(native.send).toHaveBeenCalledTimes(1);
    await expect(second.connection.execute({ action: "send", runtimeId: originalRuntimeId, controllerEpoch: second.lease.controllerEpoch,
      request: { queryId: sessionId, operationId: operation.operationId, content: "Conflicting replacement input." } })).rejects.toThrow();
    expect(native.send).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual(["active_work"]));
    const subsequent = delta(sessionId, " Continuing.");
    await native.emit(subsequent);
    await vi.waitFor(() => expect(restoredMessages.mock.calls.map(([message]) => message)).toEqual([...replay, subsequent]));
  });

  it("automatically replaces an interrupted carrier without reopening the provider query or resending input", async () => {
    const f = await fixture();
    const first = await f.attach();
    const received = vi.fn();
    const sessionId = randomUUID();
    const session = f.client().createSession(sessionOptions(sessionId, { onMessage: received }));
    await session.start();
    const operation = { operationId: randomUUID(), content: "Continue across disconnect." };
    session.send(operation);
    const native = f.sessions[0]!;
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledTimes(1));
    const beforeDisconnect = firstDelta(sessionId, "Already delivered.", operation.operationId);
    await native.emit(beforeDisconnect);
    await vi.waitFor(() => expect(received.mock.calls.map(([message]) => message)).toEqual([acceptedInput(sessionId, operation), beforeDisconnect]));
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual(["active_work"]));
    await first.close();
    const message = delta(sessionId, "Retained while the SSH carrier was absent.");
    await native.emit(message);
    await f.attach();
    await vi.waitFor(() => expect(received.mock.calls.map(([message]) => message)).toEqual([acceptedInput(sessionId, operation), beforeDisconnect, message]), { timeout: 3_000 });
    expect(native.send).toHaveBeenCalledTimes(1);
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
    expect(native.close).not.toHaveBeenCalled();
  });

  it("retains a pending permission for a replacement client and confirms delivery to that client", async () => {
    const f = await fixture();
    const first = await f.attach();
    const originalClient = f.client();
    const sessionId = randomUUID();
    let originalSignal: AbortSignal | undefined;
    const originalPermission = vi.fn<CanUseTool>((_name, _input, options) => {
      originalSignal = options.signal;
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    });
    await originalClient.createSession(sessionOptions(sessionId, { canUseTool: originalPermission })).start();
    const native = f.sessions[0]!;
    const permission = native.options.canUseTool!(
      "Read",
      { file_path: "/workspace/example.txt" },
      {
        requestId: "permission-1",
        toolUseID: "tool-1",
        signal: new AbortController().signal,
        defaultToNo: true,
        suppressAlwaysAllowRule: true,
        mcpServer: { name: "fixture-mcp", source: "sdk" },
      },
    ).then(async (response) => {
      await native.options.onPermissionResponseDelivered?.({
        requestId: "permission-1",
        toolUseID: "tool-1",
      });
      return response;
    });
    await vi.waitFor(() => expect(originalPermission).toHaveBeenCalledTimes(1));
    await originalClient.close();
    await first.close();
    expect(originalSignal?.aborted).toBe(true);
    expect(native.close).not.toHaveBeenCalled();
    expect(f.services.status().resources[0]!.blockers).toContain("pending_interaction");

    await f.attach();
    const response = { behavior: "allow" as const, updatedInput: { file_path: "/workspace/example.txt" }, toolUseID: "tool-1" };
    const restoredPermission = vi.fn<CanUseTool>(async () => response);
    const delivered = vi.fn();
    await f.client().createSession(sessionOptions(sessionId, {
      launch: "resume", canUseTool: restoredPermission, onPermissionResponseDelivered: delivered,
    })).start();
    await expect(permission).resolves.toEqual(response);
    expect(restoredPermission).toHaveBeenCalledExactlyOnceWith(
      "Read",
      { file_path: "/workspace/example.txt" },
      expect.objectContaining({
        requestId: "permission-1",
        toolUseID: "tool-1",
        signal: expect.any(AbortSignal),
        defaultToNo: true,
        suppressAlwaysAllowRule: true,
        mcpServer: { name: "fixture-mcp", source: "sdk" },
      }),
    );
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledExactlyOnceWith({ requestId: "permission-1", toolUseID: "tool-1" }));
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual([]));
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
  });

  it.each(["tenantId", "principalId", "executionEnvironmentId"] as const)("denies a wrong %s before creating a provider runtime", async axis => {
    const f = await fixture();
    const attached = await f.attach();
    await expect(attached.connection.ensure({ ...configuration, [axis]: "intruder" })).rejects.toThrow();
    expect(f.runtime.createSession).not.toHaveBeenCalled();
    expect(f.services.status().resources).toEqual([]);
    expect(await attached.connection.ensure(configuration)).toEqual(expect.any(String));
  });

  it("fences stale controllers and refuses a changed runtime configuration", async () => {
    const f = await fixture();
    const first = await f.attach();
    const runtimeId = await first.connection.ensure(configuration);
    const second = await f.attach();
    await expect(first.connection.execute({ action: "probe", runtimeId, controllerEpoch: first.lease.controllerEpoch,
      request: { cwd: "/workspace" } })).rejects.toThrow();
    await expect(second.connection.ensure({ ...configuration, configDirectory: "/other/account" })).rejects.toThrow();
    expect(f.runtime.probe).not.toHaveBeenCalled();
    expect(await second.connection.ensure(configuration)).toBe(runtimeId);
  });

  it("rejects stale eviction without detaching the replacement controller", async () => {
    const f = await fixture();
    const first = await f.attach();
    const original = f.client();
    const sessionId = randomUUID();
    await original.createSession(sessionOptions(sessionId)).start();
    const runtimeId = f.services.status().resources[0]!.resourceId;
    await first.close();
    await original.close();
    const second = await f.attach();
    const received = vi.fn();
    const restored = f.client().createSession(sessionOptions(sessionId, { launch: "resume", onMessage: received }));
    await restored.start();
    const native = f.sessions[0]!;
    await expect(f.hosts.get(runtimeId).execute({ action: "evict", runtimeId,
      controllerEpoch: first.lease.controllerEpoch, request: queryGeneration(f, sessionId) }, vi.fn()))
      .rejects.toThrow("controller_stale");
    await expect(second.connection.execute({ action: "evict", runtimeId,
      controllerEpoch: first.lease.controllerEpoch, request: queryGeneration(f, sessionId) })).rejects.toThrow();
    expect(native.close).not.toHaveBeenCalled();
    const message = delta(sessionId, "Replacement attachment is still live.");
    await native.emit(message);
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith(message));
    await restored.close({ reason: "evicted" });
    expect(native.closed).toBe(true);
  });

  it("rejects changed query authority when reopening an existing native session", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const sessionId = randomUUID();
    await f.client().createSession(sessionOptions(sessionId)).start();
    const runtimeId = f.services.status().resources[0]!.resourceId;
    const request = { queryId: sessionId, sessionId, cwd: "/workspace", launch: "resume" as const,
      enableCanUseTool: false, environment: {} };
    for (const changed of [
      { ...request, cwd: "/other-workspace" },
      { ...request, enableCanUseTool: true },
      { ...request, allowDangerouslySkipPermissions: true as const },
    ]) {
      await expect(attached.connection.execute({ action: "open", runtimeId,
        controllerEpoch: attached.lease.controllerEpoch, replay: "full", request: changed })).rejects.toThrow();
    }
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
    expect(f.sessions[0]!.start).toHaveBeenCalledTimes(1);
    expect(f.sessions[0]!.close).not.toHaveBeenCalled();
  });

  it("keeps active work on client disposal and terminates it only on an explicit forced service stop", async () => {
    const f = await fixture();
    await f.attach();
    const client = f.client();
    const session = client.createSession(sessionOptions(randomUUID()));
    await session.start();
    const native = f.sessions[0]!;
    session.send({ operationId: randomUUID(), content: "Remain active." });
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledTimes(1));
    await client.close();
    expect(native.close).not.toHaveBeenCalled();
    await expect(f.stop(false)).rejects.toThrow("sidecar_service_upgrade_blocked");
    expect(native.close).not.toHaveBeenCalled();
    await f.stop(true);
    expect(native.closed).toBe(true);
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(f.services.status()).toMatchObject({ state: "stopped", resources: [] });
  });

  it("archives unacknowledged output and forces shutdown without native history or replacement-client adoption", async () => {
    const f = await fixture();
    const first = await f.attach();
    const originalClient = f.client();
    const sessionId = randomUUID();
    const original = originalClient.createSession(sessionOptions(sessionId));
    await original.start();
    const native = f.sessions[0]!;
    const operation = { operationId: randomUUID(), content: "Keep the remote query active." };
    original.send(operation);
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledTimes(1));
    await originalClient.close();
    await first.close();
    const buffered = firstDelta(sessionId, "This output must survive until main adopts it.", operation.operationId);
    await native.emit(buffered);

    const host = f.hosts.get(f.services.status().resources[0]!.resourceId);
    await expect(host.stop()).rejects.toThrow("sidecar_resource_handoff_pending");
    expect(native.close).not.toHaveBeenCalled();
    f.runtime.getSessionInfo.mockRejectedValue(new Error("native_history_unavailable"));
    f.runtime.getSessionMessages.mockRejectedValue(new Error("native_history_unavailable"));
    await f.stop(true);
    expect(native.closed).toBe(true);
    expect(f.runtime.getSessionInfo).not.toHaveBeenCalled();
    expect(f.archive).toHaveBeenCalledTimes(2);
    expect(f.archive).toHaveBeenNthCalledWith(1, expect.objectContaining({ kind: "claude_agent_sdk",
      evidence: expect.objectContaining({ phase: "before_shutdown", sessions: [expect.objectContaining({ sessionId, activeOperationIds: [operation.operationId], retainedEventCount: 2 })] }) }));
    expect(JSON.stringify(f.archive.mock.calls)).not.toContain("This output must survive");
    expect(f.services.status()).toMatchObject({ state: "stopped", resources: [] });
  });

  it.each(["success", "error_during_execution"] as const)(
    "keeps pending input, active work and replay across unrelated background receipts until a foreground %s",
    async (subtype) => {
      const f = await fixture();
      const attached = await f.attach();
      const host = f.hosts.get(await attached.connection.ensure(configuration));
      const authority = {
        runtimeId: host.runtimeId,
        controllerEpoch: attached.lease.controllerEpoch,
      };
      const sessionId = randomUUID();
      const delivered: ClaudePersistentEvent[] = [];
      const listener = (event: ClaudePersistentEvent) => {
        delivered.push(event);
      };
      await host.execute(
        {
          ...authority,
          action: "open",
          replay: "full",
          request: {
            queryId: sessionId,
            sessionId,
            cwd: "/workspace",
            launch: "new",
            enableCanUseTool: false,
            environment: {},
          },
        },
        listener,
      );
      const operation = {
        operationId: randomUUID(),
        content: "Do not accept another task's receipt.",
      };
      await host.execute(
        {
          ...authority,
          action: "send",
          request: { queryId: sessionId, ...operation },
        },
        listener,
      );
      const native = f.sessions[0]!;
      const result = (overrides: Record<string, unknown> = {}): SDKMessage =>
        ({
          type: "result",
          subtype: "success",
          duration_ms: 0,
          duration_api_ms: 0,
          is_error: false,
          num_turns: 0,
          result: "",
          stop_reason: null,
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
          permission_denials: [],
          uuid: randomUUID(),
          session_id: sessionId,
          ...overrides,
        }) as unknown as SDKMessage;
      const drain = result({
        origin: { kind: "task-notification" },
        user_message_uuid: randomUUID(),
      });
      await native.emit(drain);
      expect(delivered.map((event) => event.payload)).toEqual([
        { kind: "message", message: drain },
      ]);
      expect(host.abandonmentEvidence().sessions[0]).toMatchObject({
        pendingInputIds: [operation.operationId],
        activeOperationIds: [operation.operationId],
      });
      await host.execute(
        {
          ...authority,
          action: "acknowledge",
          request: { ...queryGeneration(f, sessionId), sequence: delivered[0]!.sequence },
        },
        listener,
      );
      await native.emit(firstDelta(sessionId, "Working", operation.operationId));
      const accepted = delivered.find(
        (event) =>
          event.payload.kind === "message" &&
          event.payload.message.type === "user",
      )!;
      expect(accepted.payload).toEqual({
        kind: "message",
        message: acceptedInput(sessionId, operation),
      });
      for (const event of delivered.splice(0)) {
        await host.execute(
          {
            ...authority,
            action: "acknowledge",
            request: { ...queryGeneration(f, sessionId), sequence: event.sequence },
          },
          listener,
        );
      }
      const unrelated = result({
        num_turns: 1,
        result: "Another task finished",
        user_message_uuid: randomUUID(),
      });
      await native.emit(unrelated);
      await native.emit(result({ origin: { kind: "task-notification" } }));
      for (const metadata of [
        { stop_reason: "end_turn" },
        { terminal_reason: "completed" },
        { stop_reason: "end_turn", terminal_reason: "completed" },
      ]) {
        await native.emit(
          result({ origin: { kind: "task-notification" }, ...metadata }),
        );
      }
      for (const event of delivered.splice(0)) {
        await host.execute(
          {
            ...authority,
            action: "acknowledge",
            request: { ...queryGeneration(f, sessionId), sequence: event.sequence },
          },
          listener,
        );
      }
      const replay = claudePersistentAttachmentSchema.parse(
        await host.execute(
          {
            ...authority,
            action: "attach",
            replay: "full",
            request: { sessionId },
          },
          listener,
        ),
      );
      expect(
        replay.events.some(
          (event) =>
            event.payload.kind === "message" &&
            event.payload.message.type === "user",
        ),
      ).toBe(true);
      expect(
        replay.events.some(
          (event) =>
            event.payload.kind === "message" &&
            event.payload.message.type === "stream_event",
        ),
      ).toBe(true);
      expect(host.snapshot().blockers).toEqual(["active_work"]);
      // A correlated foreground zero-turn result remains a valid terminal receipt.
      await native.emit(
        result({
          user_message_uuids: [operation.operationId],
          subtype,
          is_error: subtype !== "success",
          errors: ["foreground failed"],
        }),
      );
      for (const event of delivered.splice(0)) {
        await host.execute(
          {
            ...authority,
            action: "acknowledge",
            request: { ...queryGeneration(f, sessionId), sequence: event.sequence },
          },
          listener,
        );
      }
      const completed = claudePersistentAttachmentSchema.parse(
        await host.execute(
          {
            ...authority,
            action: "attach",
            replay: "full",
            request: { sessionId },
          },
          listener,
        ),
      );
      expect(completed.events).toEqual([]);
      expect(host.snapshot().blockers).toEqual([]);
    },
  );

  it("reattaches a never-active query with authoritative empty activity instead of unknown", async () => {
    const f = await fixture();
    const carrier = await f.attach();
    const sessionId = randomUUID();
    const first = f.client().createSession(sessionOptions(sessionId));
    await first.start();
    await first.close();
    await carrier.close();
    await f.attach();
    const replacement = f.client().createSession(sessionOptions(sessionId));
    await replacement.start();
    expect(replacement.reattached).toBe(true);
    expect(replacement.backgroundActivity).toEqual({ state: "known", agents: 0, commands: 0, other: 0 });
    await replacement.close({ reason: "evicted" });
    expect(f.sessions[0]!.closed).toBe(true);
  });

  it.each([false, true])("retains inventory and outcome holds across replacement and eviction with initially backgrounded=%s", async (is_backgrounded) => {
    const f = await fixture();
    const carrier = await f.attach();
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    let authority = { runtimeId: host.runtimeId, controllerEpoch: carrier.lease.controllerEpoch };
    const sessionId = randomUUID();
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {},
    } }, listener);
    const native = f.sessions[0]!;
    const operationId = randomUUID();
    await host.execute({ ...authority, action: "send", request: { queryId: sessionId, operationId, content: "Background work" } }, listener);
    const inventory = (tasks: unknown[]) => ({ type: "system", subtype: "background_tasks_changed",
      uuid: randomUUID(), session_id: sessionId, tasks }) as SDKMessage;
    const active = inventory([{ task_id: "child", task_type: "local_agent", description: "Audit" },
      { task_id: "shell", task_type: "local_bash", description: "Tests" }]);
    await native.emit({ type: "system", subtype: "task_started", task_id: "child", task_type: "local_agent",
      tool_use_id: "call", spawn_depth: 1, is_backgrounded, description: "Audit", uuid: randomUUID(), session_id: sessionId });
    if (!is_backgrounded) await native.emit({ type: "system", subtype: "task_updated", task_id: "child",
      patch: { is_backgrounded: true }, uuid: randomUUID(), session_id: sessionId });
    await native.emit(active);
    await native.emit({ type: "result", subtype: "success", user_message_uuid: operationId,
      num_turns: 1, result: "Started", stop_reason: "end_turn", uuid: randomUUID(), session_id: sessionId } as unknown as SDKMessage);
    for (const event of delivered.splice(0)) await host.execute({ ...authority, action: "acknowledge",
      request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, listener);
    expect(host.snapshot().blockers).toContain("active_work");
    await host.execute({ ...authority, action: "evict", request: queryGeneration(f, sessionId) }, listener);
    expect(native.closed).toBe(false);
    await carrier.close();
    const replacement = await f.attach();
    authority = { runtimeId: host.runtimeId, controllerEpoch: replacement.lease.controllerEpoch };
    const restored = claudePersistentAttachmentSchema.parse(await host.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }, listener));
    expect(restored.events.map(event => event.payload)).toEqual([{ kind: "message", message: active }]);
    const empty = inventory([{ task_id: "ambient", task_type: "local_agent", description: "Watcher", ambient: true }]);
    await native.emit(empty);
    for (const event of delivered.splice(0)) await host.execute({ ...authority, action: "acknowledge",
      request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, listener);
    const settled = claudePersistentAttachmentSchema.parse(await host.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }, listener));
    expect(settled.events.map(event => event.payload)).toEqual([{ kind: "message", message: empty }]);
    expect(settled.backgroundActivity).toMatchObject({ state: "known", agents: 0, commands: 0, other: 0 });
    expect(settled.pendingBackgroundTaskIds).toEqual(["child"]);
    expect(host.snapshot().blockers).toContain("active_work");
    await host.execute({ ...authority, action: "evict", request: queryGeneration(f, sessionId) }, listener);
    expect(native.closed).toBe(false);
    const waiting = claudePersistentAttachmentSchema.parse(await host.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }, listener));
    expect(waiting.pendingBackgroundTaskIds).toEqual(["child"]);
    await native.emit({ type: "system", subtype: "task_updated", task_id: "child", patch: { status: "completed" }, uuid: randomUUID(), session_id: sessionId });
    // A terminal update releases the edge hold, but its receipt must still be acknowledged.
    expect(host.snapshot().blockers).toContain("unsettled_outcome");
    await host.execute({ ...authority, action: "evict", request: queryGeneration(f, sessionId) }, listener);
    expect(native.closed).toBe(false);
    for (const event of delivered.splice(0)) await host.execute({ ...authority, action: "acknowledge",
      request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, listener);
    // The acknowledgement returns at once; retiring the evicted query follows.
    await vi.waitFor(() => expect(host.snapshot().blockers).not.toContain("active_work"));
    await host.execute({ ...authority, action: "evict", request: queryGeneration(f, sessionId) }, listener);
    expect(native.closed).toBe(true);
  });

  it("compacts an acknowledged stream beyond the wire event limit and reattaches its complete text", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {},
    } }, listener);
    const operation = { operationId: randomUUID(), content: "Produce a long stream." };
    await host.execute({ ...authority, action: "send", request: { queryId: sessionId, ...operation } }, listener);
    const native = f.sessions[0]!;
    // Direct host acknowledgments keep the bound test deterministic and fast;
    // the final response still traverses the production framed wire and codec.
    for (let index = 0; index < 8_200; index++) {
      await native.emit(index === 0 ? firstDelta(sessionId, "x", operation.operationId) : delta(sessionId, "x"));
      for (const event of delivered.splice(0)) {
        await host.execute({ ...authority, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, listener);
      }
    }
    const replay = claudePersistentAttachmentSchema.parse(await attached.connection.execute({
      ...authority, action: "attach", replay: "full", request: { sessionId },
    }));
    expect(replay.events).toHaveLength(2);
    expect(replay.events[0]!.payload).toEqual({ kind: "message", message: acceptedInput(sessionId, operation) });
    expect(replay.events[1]!.payload).toMatchObject({ kind: "message", message: {
      type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(8_200) } },
    } });
    expect(host.snapshot().blockers).toEqual(["active_work"]);
    expect(native.close).not.toHaveBeenCalled();
    await f.stop(true);
  });

  it("archives output emitted during native cleanup without requiring replacement-client delivery", async () => {
    const f = await fixture();
    const first = await f.attach();
    const originalClient = f.client();
    const sessionId = randomUUID();
    const original = originalClient.createSession(sessionOptions(sessionId));
    await original.start();
    const native = f.sessions[0]!;
    const operation = { operationId: randomUUID(), content: "Work until service stop." };
    original.send(operation);
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledTimes(1));
    await originalClient.close();
    await first.close();
    const finalOutput = delta(sessionId, "Last output flushed by provider cleanup.");
    f.runtime.close.mockImplementationOnce(async () => {
      await native.emit(finalOutput);
      await native.close();
    });

    await f.stop(true);
    expect(native.closed).toBe(true);
    expect(f.archive).toHaveBeenLastCalledWith(expect.objectContaining({ evidence: expect.objectContaining({
      phase: "after_shutdown", sessions: [expect.objectContaining({ sessionId, events: expect.arrayContaining([expect.objectContaining({ kind: "message", messageType: "stream_event" })]) })],
    }) }));
    expect(f.runtime.close).toHaveBeenCalledTimes(1);
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
    expect(f.services.status()).toMatchObject({ state: "stopped", resources: [] });
  });

  it("retires an answered permission request before its response or delivery acknowledgement can be lost", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", environment: {}, enableCanUseTool: true,
    } });
    const native = f.sessions[0]!;
    const pending = native.options.canUseTool!("Read", {}, { requestId: "ask", toolUseID: "tool", signal: new AbortController().signal });
    expect(f.hosts.get(runtimeId).snapshot().blockers).toEqual(["pending_interaction"]);
    const response = { behavior: "allow" as const, updatedInput: {}, toolUseID: "tool" };
    await attached.connection.execute({ ...authority, action: "respond_permission", request: { sessionId, requestId: "ask", toolUseID: "tool", response } });
    await expect(pending).resolves.toEqual(response);
    // Simulate replacement after response acceptance but before either the
    // old request ACK or worker delivery acknowledgement reaches main.
    const replacement = await f.attach();
    replacement.connection.onEvent(runtimeId, () => {});
    const current = { runtimeId, controllerEpoch: replacement.lease.controllerEpoch };
    expect(await replacement.connection.lookup(configuration, current.controllerEpoch)).toBe(runtimeId);
    installFixturePolicy(f.services, current.controllerEpoch, serviceConfiguration, { roots: [], backends: [], capabilities: [] });
    const answered = claudePersistentAttachmentSchema.parse(await replacement.connection.execute({ ...current, action: "attach", replay: "full", request: { sessionId } }));
    expect(answered.events).toEqual([]);
    await native.options.onPermissionResponseDelivered!({ requestId: "ask", toolUseID: "tool" });
    const delivered = claudePersistentAttachmentSchema.parse(await replacement.connection.execute({ ...current, action: "attach", replay: "full", request: { sessionId } }));
    expect(delivered.events.map(event => event.payload.kind)).toEqual(["permission_delivered"]);
    expect(f.hosts.get(runtimeId).snapshot().blockers).toEqual(["unsettled_outcome"]);
    await replacement.connection.execute({ ...current, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: delivered.events[0]!.sequence } });
    expect(f.hosts.get(runtimeId).snapshot().blockers).toEqual([]);
  });

  it("forces an unanswered permission to terminate without manufacturing an adoption obligation", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", environment: {}, enableCanUseTool: true,
    } });
    const native = f.sessions[0]!;
    const abort = new AbortController();
    const pending = native.options.canUseTool!("Read", {}, { requestId: "ask", toolUseID: "tool", signal: abort.signal });
    expect(f.hosts.get(runtimeId).snapshot().blockers).toEqual(["pending_interaction"]);
    await expect(f.stop(false)).rejects.toThrow("sidecar_service_upgrade_blocked");
    f.runtime.close.mockImplementationOnce(async () => { abort.abort(); await native.close(); });
    await f.stop(true);
    await expect(pending).resolves.toMatchObject({ behavior: "deny" });
    expect(native.closed).toBe(true);
    expect(f.runtime.close).toHaveBeenCalledTimes(1);
    expect(f.services.status()).toMatchObject({ state: "stopped", resources: [] });
  });

  it.each(["frozen", "withdrawn"])("allows denial but never a new permission grant after admission is %s", async reason => {
    const f = await fixture();
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", environment: {}, enableCanUseTool: true,
    } });
    const native = f.sessions[0]!;
    const pending = native.options.canUseTool!("Read", {}, { requestId: "ask", toolUseID: "tool", signal: new AbortController().signal });
    if (reason === "frozen") f.hosts.get(runtimeId).freezeAdmission();
    else installFixturePolicy(f.services, attached.lease.controllerEpoch, serviceConfiguration, { roots: [], backends: [], capabilities: [] });
    await expect(attached.connection.execute({ ...authority, action: "respond_permission", request: {
      sessionId, requestId: "ask", toolUseID: "tool", response: { behavior: "allow", updatedInput: {} },
    } })).rejects.toThrow(reason === "frozen" ? "sidecar_operation_failed" : "backend_policy_denied");
    const response = { behavior: "deny" as const, message: "Stopping this runtime." };
    await attached.connection.execute({ ...authority, action: "respond_permission", request: { sessionId, requestId: "ask", toolUseID: "tool", response } });
    await expect(pending).resolves.toEqual(response);
    await native.options.onPermissionResponseDelivered!({ requestId: "ask", toolUseID: "tool" });
    const snapshot = claudePersistentAttachmentSchema.parse(await attached.connection.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }));
    expect(snapshot.events.map(event => event.payload.kind)).toEqual(["permission_delivered"]);
    await attached.connection.execute({ ...authority, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: snapshot.events[0]!.sequence } });
    expect(f.hosts.get(runtimeId).snapshot().blockers).toEqual([]);
  });

  it("resolves a healthy retired query's inputs from its journal, and lets a resumed query answer first without ever proving not sent", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    const request = { queryId: sessionId, sessionId, cwd: "/workspace", launch: "new" as const, environment: {}, enableCanUseTool: false };
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request });
    const operation = { queryId: sessionId, operationId: randomUUID(), content: "A completed turn." };
    await attached.connection.execute({ ...authority, action: "send", request: operation });
    const host = f.hosts.get(runtimeId);
    const seen: ClaudePersistentEvent[] = [];
    await host.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }, event => seen.push(event));
    await f.sessions[0]!.emit({ type: "result", session_id: sessionId, uuid: randomUUID(), user_message_uuid: operation.operationId } as SDKMessage);
    for (const event of seen) await host.execute({ ...authority, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, () => {});
    await attached.connection.execute({ ...authority, action: "evict", request: queryGeneration(f, sessionId) });
    expect(f.sessions[0]!.closed).toBe(true);
    const disposition = (operationId: string) => attached.connection.execute({ ...authority, action: "submission_disposition",
      request: { sessionId, operationId, cwd: "/workspace" } });
    // The healthy query's complete journal outlives it.
    await expect(disposition(operation.operationId)).resolves.toEqual({ disposition: "session_ended" });
    const absent = randomUUID();
    await expect(disposition(absent)).resolves.toEqual({ disposition: "not_sent" });
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: { ...request, launch: "resume" } });
    expect(f.runtime.createSession).toHaveBeenCalledTimes(2);
    // The resumed query could still admit an absent input.
    await expect(disposition(absent)).resolves.toEqual({ disposition: "unknown" });
    await expect(disposition(operation.operationId)).resolves.toEqual({ disposition: "session_ended" });
    // The newest incarnation answers first for an identity it admitted.
    await attached.connection.execute({ ...authority, action: "send", request: { ...operation, priority: "next" } });
    await expect(disposition(operation.operationId)).resolves.toEqual({ disposition: "submitted" });
    // Even after this replacement fails, its resumed admission journal cannot
    // prove that an earlier incarnation never submitted an input.
    f.sessions[1]!.closed = true;
    await expect(disposition(absent)).resolves.toEqual({ disposition: "session_ended" });
    await expect(disposition(operation.operationId)).resolves.toEqual({ disposition: "session_ended" });
  });

  it("retains provider-initiated permission cancellation outside an intentional shutdown", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", environment: {}, enableCanUseTool: true,
    } });
    const native = f.sessions[0]!;
    const abort = new AbortController();
    const pending = native.options.canUseTool!("Read", {}, { requestId: "ask", toolUseID: "tool", signal: abort.signal });
    abort.abort();
    await expect(pending).resolves.toMatchObject({ behavior: "deny" });
    await native.options.onPermissionResponseDeliveryFailed!({ requestId: "ask", toolUseID: "tool", error: new Error("provider_cancelled") });
    const snapshot = claudePersistentAttachmentSchema.parse(await attached.connection.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }));
    expect(snapshot.events.map(event => event.payload.kind)).toEqual(["permission_failed"]);
    expect(f.hosts.inspect(runtimeId).blockers).toEqual(["unsettled_outcome"]);
    await attached.connection.execute({ ...authority, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: snapshot.events[0]!.sequence } });
    expect(f.hosts.inspect(runtimeId).blockers).toEqual([]);
  });

  it("keeps answering permissions past the journal bound, retaining undelivered and the newest delivered responses", async () => {
    const f = await fixture({ maximumJournaledOperations: 2 });
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", environment: {}, enableCanUseTool: true,
    } });
    const native = f.sessions[0]!;
    const response = { behavior: "allow" as const, updatedInput: {} };
    const respond = (index: number) => attached.connection.execute({ ...authority, action: "respond_permission",
      request: { sessionId, requestId: `ask-${index}`, toolUseID: `tool-${index}`, response } });
    const ask = (index: number) => native.options.canUseTool!("Read", {},
      { requestId: `ask-${index}`, toolUseID: `tool-${index}`, signal: new AbortController().signal });
    // Three answered permissions still await delivery: none may be forgotten.
    const undelivered = [0, 1, 2].map(ask);
    for (const index of [0, 1, 2]) await expect(respond(index)).resolves.toEqual({ responded: true });
    await expect(Promise.all(undelivered)).resolves.toEqual([response, response, response]);
    await expect(respond(0)).resolves.toEqual({ responded: true });
    for (const index of [0, 1, 2]) {
      await native.options.onPermissionResponseDelivered!({ requestId: `ask-${index}`, toolUseID: `tool-${index}` });
    }
    // A long-lived query keeps answering beyond the bound.
    for (const index of [3, 4, 5]) {
      const pending = ask(index);
      await expect(respond(index)).resolves.toEqual({ responded: true });
      await expect(pending).resolves.toEqual(response);
      await native.options.onPermissionResponseDelivered!({ requestId: `ask-${index}`, toolUseID: `tool-${index}` });
    }
    // The newest delivered responses still replay exactly; the oldest are gone.
    await expect(respond(5)).resolves.toEqual({ responded: true });
    await expect(respond(4)).resolves.toEqual({ responded: true });
    await expect(f.hosts.get(runtimeId).execute({ ...authority, action: "respond_permission",
      request: { sessionId, requestId: "ask-0", toolUseID: "tool-0", response } }, () => {}))
      .rejects.toThrow("claude_persistent_permission_not_found");
  });

  it("preserves the same input ID for an ordinary send after a full journal refuses a Steer", async () => {
    const f = await fixture({ maximumJournaledOperations: 1 });
    await f.attach();
    const sessionId = randomUUID(), first = randomUUID();
    const input = { operationId: randomUUID(), content: "Review completed" };
    const session = f.client().createSession(sessionOptions(sessionId));
    await session.start();
    await session.send({ operationId: first, content: "First" });
    const native = f.sessions[0]!;
    await expect(session.send({ ...input, priority: "next" })).rejects.toMatchObject({
      backendCode: "claude_persistent_operation_capacity_exceeded", crossedSubmissionBoundary: false,
      delivery: "not_sent", steerRejectionReason: "queue_fallback_available",
    });
    expect(native.send).toHaveBeenCalledOnce();
    await native.emit(lifecycle(sessionId, first, "cancelled"));
    await session.send(input);
    await session.send(input);
    expect(native.send).toHaveBeenCalledTimes(2);
    expect(native.send).toHaveBeenLastCalledWith(expect.objectContaining(input));
    expect(native.send.mock.calls[1]![0].priority).toBeUndefined();
  });

  it("keeps admitting sends past the journal bound and stops proving non-admission once it forgets one", async () => {
    const f = await fixture({ maximumJournaledOperations: 2 });
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", environment: {}, enableCanUseTool: false,
    } });
    const host = f.hosts.get(runtimeId);
    const seen: ClaudePersistentEvent[] = [];
    await host.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }, event => seen.push(event));
    const disposition = (operationId: string) => attached.connection.execute({ ...authority, action: "submission_disposition",
      request: { sessionId, operationId, cwd: "/workspace" } });
    const operations = [0, 1, 2, 3].map(index => ({ queryId: sessionId, operationId: randomUUID(), content: `Turn ${index}` }));
    for (const operation of operations) {
      await expect(attached.connection.execute({ ...authority, action: "send", request: operation })).resolves.toEqual({ accepted: true });
      await f.sessions[0]!.emit({ type: "result", session_id: sessionId, uuid: randomUUID(), user_message_uuid: operation.operationId } as SDKMessage);
    }
    for (const event of seen) await host.execute({ ...authority, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, () => {});
    await expect(disposition(operations[3]!.operationId)).resolves.toEqual({ disposition: "submitted" });
    await expect(disposition(operations[2]!.operationId)).resolves.toEqual({ disposition: "submitted" });
    await expect(disposition(operations[0]!.operationId)).resolves.toEqual({ disposition: "unknown" });
    await attached.connection.execute({ ...authority, action: "evict", request: queryGeneration(f, sessionId) });
    expect(f.sessions[0]!.closed).toBe(true);
    // A forgotten send means an absent ID no longer proves it was never sent.
    await expect(disposition(randomUUID())).resolves.toEqual({ disposition: "session_ended" });
    await expect(disposition(operations[3]!.operationId)).resolves.toEqual({ disposition: "session_ended" });
  });

  it("forgets the oldest withdrawn inputs with their sends past the journal bound", async () => {
    const f = await fixture({ maximumJournaledOperations: 2 });
    const attached = await f.attach();
    const runtimeId = await attached.connection.ensure(configuration);
    attached.connection.onEvent(runtimeId, () => {});
    const authority = { runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await attached.connection.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", environment: {}, enableCanUseTool: false,
    } });
    const disposition = (operationId: string) => attached.connection.execute({ ...authority, action: "submission_disposition",
      request: { sessionId, operationId, cwd: "/workspace" } });
    const operations = [0, 1, 2, 3].map(index => ({ queryId: sessionId, operationId: randomUUID(), content: `Queued ${index}` }));
    // Each input is admitted, then withdrawn by Claude before it starts.
    for (const operation of operations) {
      await expect(attached.connection.execute({ ...authority, action: "send", request: operation })).resolves.toEqual({ accepted: true });
      await f.sessions[0]!.emit(lifecycle(sessionId, operation.operationId, "cancelled"));
    }
    await expect(disposition(operations[3]!.operationId)).resolves.toEqual({ disposition: "cancelled" });
    await expect(disposition(operations[2]!.operationId)).resolves.toEqual({ disposition: "cancelled" });
    // The withdrawal left the journal with its send, so the set stays bounded.
    await expect(disposition(operations[0]!.operationId)).resolves.toEqual({ disposition: "unknown" });
  });
});


describe("Claude rejected sends and retained query failure", () => {
  it("captures the original scoped failure before retained-query normalization", async () => {
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const f = await fixture(); await f.attach();
      const client = f.client(); const sessionId = randomUUID();
      const session = client.createSession(sessionOptions(sessionId));
      await session.start();
      f.sessions[0]!.options.onFailure?.(new Error("claude_runtime_worker_child_cleanup_unproven", { cause: new Error("private provider message credential-secret") }));
      const records = log.mock.calls.map(([line]) => JSON.parse(String(line).replace("[delivery-attachment] ", "")));
      expect(records).toContainEqual(expect.objectContaining({ event: "claude_retained_session_failed", nativeSessionId: sessionId,
        backendInstanceId: scope.backendInstanceId, executionEnvironmentId: scope.executionEnvironmentId,
        errors: [{ name: "Error", code: "claude_runtime_worker_child_cleanup_unproven" }, { name: "Error" }] }));
      expect(JSON.stringify(records)).not.toContain("credential-secret");
    } finally { log.mockRestore(); vi.unstubAllEnvs(); }
  });

  it.each(["failed", "closed"] as const)("proves an unseen input was not sent only after its complete owner journal is %s", async ended => {
    const f = await fixture(); const carrier = await f.attach();
    const client = f.client(); const sessionId = randomUUID();
    const session = client.createSession(sessionOptions(sessionId));
    await session.start();
    const native = f.sessions[0]!;
    const admittedId = randomUUID(); const absentId = randomUUID();
    await session.send({ operationId: admittedId, content: "Already admitted" });
    const query = { sessionId, operationId: absentId, cwd: "/workspace" };
    await expect(client.submissionDisposition(query)).resolves.toBe("unknown");
    if (ended === "failed") native.options.onFailure?.(new Error("fixture_failed"));
    else native.closed = true;
    await expect(client.submissionDisposition(query)).resolves.toBe("not_sent");
    await expect(client.submissionDisposition({ ...query, operationId: admittedId })).resolves.toBe("session_ended");
    await expect(client.submissionDisposition({ ...query, cwd: "/other" })).resolves.toBe("unknown");
    const authority = { runtimeId: f.services.status().resources[0]!.resourceId, controllerEpoch: carrier.lease.controllerEpoch };
    await expect(carrier.connection.execute({ ...authority, action: "send", request: {
      queryId: sessionId, operationId: absentId, content: "Delayed input", priority: "next",
    } })).resolves.toEqual({ accepted: false, code: "claude_persistent_query_closed" });
    expect(native.send).toHaveBeenCalledTimes(1);
    await expect(client.submissionDisposition(query)).resolves.toBe("not_sent");
  });

  it("keeps a busy query attached and proves rejection before native delivery", async () => {
    const f = await fixture(); await f.attach();
    const onFailure = vi.fn();
    const sessionId = randomUUID();
    const session = f.client().createSession(sessionOptions(sessionId, { onFailure }));
    await session.start();
    const firstId = randomUUID(); const second = { operationId: randomUUID(), content: "second" };
    await session.send({ operationId: firstId, content: "first" });
    await expect(session.send(second)).rejects.toMatchObject({
      category: "invalid_state", crossedSubmissionBoundary: false,
      backendCode: "claude_persistent_query_busy",
    });
    expect(onFailure).not.toHaveBeenCalled();
    expect(f.sessions[0]!.closed).toBe(false);
    expect(f.sessions[0]!.send).toHaveBeenCalledTimes(1);
    expect(session.closed).toBe(false);
    await f.sessions[0]!.emit({ type: "result", session_id: sessionId, uuid: randomUUID(), user_message_uuid: firstId } as SDKMessage);
    await session.send(second);
    expect(f.sessions[0]!.send).toHaveBeenCalledTimes(2);
  });

  it("detects an unexpectedly closed query on reattachment without a failure callback", async () => {
    const f = await fixture();
    await f.attach();
    const sessionId = randomUUID();
    const original = f.client().createSession(sessionOptions(sessionId));
    await original.start();
    await original.close();
    f.sessions[0]!.closed = true;

    const onFailure = vi.fn();
    const restored = f.client().createSession(sessionOptions(sessionId, { launch: "resume", onFailure }));
    await restored.start();
    await expect(restored.flushMessages!()).rejects.toMatchObject({
      category: "unavailable", backendCode: "claude_persistent_query_closed",
    });
    expect(onFailure).toHaveBeenCalledOnce();
    expect(f.runtime.createSession).toHaveBeenCalledTimes(1);
  });

  it("retains query failure after its event was acknowledged and main was replaced", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const sessionId = randomUUID(); const onFailure = vi.fn();
    const session = f.client().createSession(sessionOptions(sessionId, { onFailure }));
    await session.start();
    const native = f.sessions[0]!;
    native.closed = true;
    native.options.onFailure?.(new Error("simulated_native_exit"));
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    await expect(session.flushMessages!()).rejects.toMatchObject({ backendCode: "claude_persistent_query_failed" });
    await session.close();
    const runtimeId = f.services.status().resources[0]!.resourceId;
    const retained = claudePersistentAttachmentSchema.parse(await carrier.connection.execute({
      runtimeId, controllerEpoch: carrier.lease.controllerEpoch,
      action: "attach", replay: "full", request: { sessionId },
    }));
    expect(retained.events).toEqual([]);
    expect(retained.failureCode).toBe("claude_persistent_query_failed");
    const replacementFailure = vi.fn();
    const restored = f.client().createSession(sessionOptions(sessionId, { launch: "resume", onFailure: replacementFailure }));
    await restored.start();
    await expect(restored.flushMessages!()).rejects.toMatchObject({
      category: "unavailable", backendCode: "claude_persistent_query_failed",
      safeMessage: expect.stringContaining("Reopen the thread to start a new Claude session"),
    });
    expect(replacementFailure).toHaveBeenCalled();
    expect(f.sessions).toHaveLength(1);
    expect(native.send).not.toHaveBeenCalled();
  });
});

describe("archive of an unattended Claude query", () => {
  async function archiveFixture(archiveObserver?: ArchiveObserver) {
    const f = await fixture();
    const carrier = await f.attach();
    const client = f.client(undefined, archiveObserver);
    const sessionId = randomUUID();
    const db = new Database(":memory:");
    cleanups.push(async () => { db.close(); });
    db.exec("CREATE TABLE claude_thread_settings(tenant_id TEXT, owner_principal_id TEXT, application_thread_id TEXT, PRIMARY KEY(tenant_id,owner_principal_id,application_thread_id));");
    db.exec(claudeTaskLifecycleMigration.sql);
    db.exec(`CREATE TABLE claude_turn_terminal_receipts (
      tenant_id TEXT, owner_principal_id TEXT, application_thread_id TEXT, backend_turn_id TEXT, status TEXT,
      provider_terminal_reason TEXT, provider_result_uuid TEXT, terminal_at INTEGER, created_at INTEGER, updated_at INTEGER,
      failure_message TEXT, PRIMARY KEY(tenant_id, owner_principal_id, application_thread_id, backend_turn_id));`);
    const settings = new ClaudeThreadRepository(db);
    const { threadId, workspace, binding, driver } = conversationTarget(client, sessionId, {
      get: vi.fn(() => ({ model: null, effort: null, permissionMode: "default", revision: 0 })) as unknown as ClaudeThreadRepository["get"],
      markEffectiveUnknown: vi.fn(), confirmEffectiveModel: vi.fn(), confirmEffectiveEffort: vi.fn(), confirmEffectivePermissionMode: vi.fn(),
      findForkChild: vi.fn(), listSteerOperations: () => new Map(), hasOperationSnapshot: () => true, associateSteerOperation: () => false, findSkillInvocation: vi.fn(),
      listTerminalReceipts: settings.listTerminalReceipts.bind(settings), findTerminalReceipt: settings.findTerminalReceipt.bind(settings),
      writeTerminalReceipt: settings.writeTerminalReceipt.bind(settings),
      listTaskLifecycleReceipts: settings.listTaskLifecycleReceipts.bind(settings),
      writeTaskStarted: settings.writeTaskStarted.bind(settings), writeTaskTerminal: settings.writeTaskTerminal.bind(settings),
    });
    db.prepare("INSERT INTO claude_thread_settings VALUES(?,?,?)").run(scope.tenantId, scope.principalId, threadId);
    const input: PrepareConversationArchiveInput = { scope, workspace: workspace as PrepareConversationArchiveInput["workspace"],
      binding: binding as PrepareConversationArchiveInput["binding"], opaqueBindingDetail: JSON.stringify({ version: 1, sessionId }),
      signal: AbortSignal.timeout(10_000), retainedOwner: undefined, markRetained: vi.fn(), markSettled: vi.fn(), markObserved: vi.fn(), settle: vi.fn(async () => {}) };
    cleanups.push(() => driver.close());
    const host = f.hosts.get(await carrier.connection.ensure(configuration));
    const addNotices = async () => {
      const handle = await driver.attach(input);
      await handle.close();
      const native = f.sessions.at(-1)!;
      for (const id of ["one", "two"]) {
        settings.writeTaskStarted(scope, threadId, sessionId, { nativeTaskId: id, nativeToolUseId: id, description: id, now: 1 });
        await native.emit({ type: "system", subtype: "task_notification", task_id: id, tool_use_id: id, status: "completed",
          output_file: "", summary: "Finished", uuid: randomUUID(), session_id: sessionId });
      }
    };
    return { ...f, client, sessionId, input, host, driver, carrier, addNotices,
      rows: () => db.prepare("SELECT native_task_id, terminal_status, terminal_at FROM claude_task_lifecycle_receipts ORDER BY native_task_id").all() };
  }

  it("checks a missing service or runtime without creating either", async () => {
    const f = await fixture();
    const client = f.client();
    const request = { sessionId: randomUUID(), applicationThreadId: "thread", cwd: "/workspace",
      signal: new AbortController().signal, retainedOwner: undefined, markObserved: vi.fn(), markRetained: vi.fn(), markSettled: vi.fn(), apply: vi.fn() };
    await expect(client.prepareArchive(request)).resolves.toBe("released");
    await f.attach();
    await expect(client.prepareArchive(request)).resolves.toBe("released");
    expect(f.createRuntime).not.toHaveBeenCalled();
    expect(f.sidecarRuntime.acquire).not.toHaveBeenCalled();
    expect(request.apply).not.toHaveBeenCalled();
  });

  it("logs the active Claude connection wait once when the archive deadline expires", async () => {
    const f = await archiveFixture();
    const threadId = f.input.binding.applicationThreadId;
    const coordinator = new ThreadRuntimeCoordinator({
      actors: { captureUnprojectedGeneration: () => undefined,
        runWithRuntimeRetired: ({ operation }: { operation: () => Promise<unknown> }) => operation() },
      targets: { resolve: async () => {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        return { ...f.input, driver: f.driver };
      } },
      bridge: {}, interactions: {}, hubs: new ScopedThreadEventHubRegistry(), retentionMilliseconds: 60_000,
    } as unknown as ConstructorParameters<typeof ThreadRuntimeCoordinator>[0]);
    vi.stubEnv("SEDES_DEBUG_DELIVERY", "1");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      vi.mocked(f.sidecarRuntime.acquireExisting).mockImplementationOnce(() =>
        new Promise(resolve => setTimeout(() => resolve(f.carrier.lease), 20_000)));
      const commit = vi.fn(async () => {});
      const archive = runWithArchivedThreadRuntimesRetired({ scope, threadIds: [threadId], runtimes: coordinator,
        purpose: "archive", operation: commit });
      const refused = expect(archive).rejects.toMatchObject({ code: "invalid_transition", retryable: true });
      await vi.advanceTimersByTimeAsync(15_000);
      await refused;
      await vi.advanceTimersByTimeAsync(7_000); // The original acquisition finishes after both deadlines.
      const records = log.mock.calls.flat().map(String).filter(line => line.startsWith("[delivery-attachment] "))
        .map(line => JSON.parse(line.slice("[delivery-attachment] ".length)));
      expect(records.filter(record => record.event === "archive_preparation_timed_out")).toEqual([
        expect.objectContaining({ applicationThreadId: threadId, stage: "acquire_connection", durationMs: 15_000, stageDurationMs: 13_000 }),
      ]);
      expect(commit).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); await coordinator.close(); }
  });

  it.each(["retained output", "running query"] as const)("rechecks %s on the next controller when a cancelled write closes the archive transport", async state => {
    const streams = vi.spyOn(socketStreams, "sidecarSocketByteStream");
    const f = await archiveFixture();
    await f.addNotices();
    if (state === "running query") {
      await f.sessions[0]!.emit({ type: "system", subtype: "session_state_changed", state: "running",
        uuid: randomUUID(), session_id: f.sessionId } as SDKMessage);
    }

    // Hold the competing session read in the socket write so cancellation
    // closes this real framed carrier with the archive lookup still queued.
    const stream = streams.mock.results[0]!.value as ReturnType<typeof socketStreams.sidecarSocketByteStream>;
    const write = vi.spyOn(stream, "write").mockImplementationOnce((_bytes, options) =>
      new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true })));
    const load = new AbortController();
    const read = expect(f.carrier.connection.execute({ runtimeId: f.host.runtimeId, controllerEpoch: f.carrier.lease.controllerEpoch,
      action: "info", request: { sessionId: f.sessionId } }, { signal: load.signal })).rejects.toThrow("sidecar_request_cancelled");
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());

    const existing = vi.mocked(f.sidecarRuntime.acquireExisting).mockResolvedValueOnce(f.carrier.lease)
      .mockImplementationOnce(async () => (await f.attach()).lease);
    const archive = f.driver.prepareArchive(f.input).catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.carrier.mainTransport.diagnosticSnapshot().queuedWriteFrames).toBe(1));
    load.abort();
    await read;
    await expect(f.carrier.mainTransport.closed).resolves.toMatchObject({ reason: "sidecar_active_write_aborted" });
    expect(existing).toHaveBeenCalledTimes(1);
    await f.carrier.close(); // Deliver lease loss after the failed provider request.

    expect(await archive).toEqual({ outcome: state === "running query" ? "busy" : "released" });
    expect(existing).toHaveBeenCalledTimes(2);
    expect(f.createRuntime).toHaveBeenCalledOnce();
    if (state === "running query") {
      expect(f.input.settle).not.toHaveBeenCalled();
      expect(f.host.abandonmentEvidence().sessions[0]).toMatchObject({ liveWork: true, retainedEventCount: 3 });
    } else {
      expect(f.input.markSettled).toHaveBeenCalledWith(vi.mocked(f.input.markRetained).mock.calls[0]![0]);
      expect(f.host.abandonmentEvidence().sessionCount).toBe(0);
    }
  });

  it.each(["body channel closes", "socket write fails"] as const)("rechecks an initial archive probe when its %s", async failure => {
    const streams = vi.spyOn(socketStreams, "sidecarSocketByteStream");
    const f = await archiveFixture();
    const lookup = ClaudeSidecarRuntimeConnection.prototype.lookup;
    vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "lookup").mockImplementationOnce(async function(this: ClaudeSidecarRuntimeConnection, ...args) {
      const runtimeId = await lookup.call(this, ...args);
      if (failure === "body channel closes") await f.carrier.close();
      else vi.spyOn(streams.mock.results[0]!.value, "write").mockRejectedValueOnce(new Error("socket closed"));
      return runtimeId;
    });
    const existing = vi.mocked(f.sidecarRuntime.acquireExisting).mockResolvedValueOnce(f.carrier.lease)
      .mockImplementationOnce(async () => (await f.attach()).lease);
    const archive = f.driver.prepareArchive(f.input).catch((error: unknown) => error);
    if (failure === "socket write fails") {
      await expect(f.carrier.mainTransport.closed).resolves.toMatchObject({ reason: "sidecar_stream_write_failed" });
      await f.carrier.close();
    }
    expect(await archive).toEqual({ outcome: "released" });
    expect(existing).toHaveBeenCalledTimes(2);
    expect(f.sidecarRuntime.acquire).not.toHaveBeenCalled();
  });

  it.each(["service absent", "service replaced", "runtime absent", "runtime replaced", "carrier closes again"] as const)(
    "refuses archive when the initial prepare loses its reply and the recheck finds %s", async failure => {
      const f = await archiveFixture();
      const closed = new SidecarProtocolDeliveryError("sidecar_transport_closed", "sent_outcome_unknown");
      const prepare = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "execute").mockImplementationOnce(async () => {
        await f.carrier.close();
        throw closed;
      });
      const existing = vi.mocked(f.sidecarRuntime.acquireExisting).mockResolvedValueOnce(f.carrier.lease).mockImplementationOnce(async () => {
        if (failure === "service absent") throw new Error("sidecar_service_absent");
        const fresh = await f.attach();
        if (failure === "service replaced") return { ...fresh.lease, serviceIncarnation: randomUUID() };
        if (failure === "runtime absent" || failure === "runtime replaced") {
          vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "lookup").mockResolvedValueOnce(failure === "runtime absent" ? undefined : randomUUID());
        }
        if (failure === "carrier closes again") prepare.mockRejectedValueOnce(closed);
        return fresh.lease;
      });
      const reason = failure === "service absent" ? "sidecar_service_absent" :
        failure === "carrier closes again" ? "sidecar_transport_closed" : "claude_archive_owner_changed";
      await expect(f.driver.prepareArchive(f.input)).rejects.toThrow(reason);
      expect(existing).toHaveBeenCalledTimes(2);
      expect(prepare).toHaveBeenCalledTimes(failure === "carrier closes again" ? 2 : 1);
      expect(f.input.markSettled).not.toHaveBeenCalled();
      expect(f.sidecarRuntime.acquire).not.toHaveBeenCalled();
    });

  it("keeps the known runtime pinned when another attachment adopts its successor during archive recovery", async () => {
    const f = await archiveFixture();
    const { runtimeId } = await f.client.attachment();
    vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "lookup").mockImplementationOnce(async () => {
      await f.carrier.close();
      throw new SidecarProtocolDeliveryError("sidecar_transport_closed", "sent_outcome_unknown");
    });
    vi.mocked(f.sidecarRuntime.acquireExisting).mockResolvedValueOnce(f.carrier.lease).mockImplementationOnce(async () => {
      const fresh = await f.attach();
      await fresh.connection.stop({ configuration, runtimeId, controllerEpoch: fresh.lease.controllerEpoch,
        expectedRevision: f.hosts.inspect(runtimeId).revision, force: false });
      const successor = await fresh.connection.ensure(configuration);
      expect(successor).not.toBe(runtimeId);
      expect((await f.client.attachment()).runtimeId).toBe(successor);
      return fresh.lease;
    });

    await expect(f.driver.prepareArchive(f.input)).rejects.toThrow("claude_archive_owner_changed");
    expect(f.input.markSettled).not.toHaveBeenCalled();
  });

  it("aborts archive while waiting for a closing carrier to detach", async () => {
    const f = await archiveFixture();
    await f.carrier.mainTransport.close("sidecar_active_write_aborted");
    const controller = new AbortController();
    const reason = new Error("archive_cancelled");
    const outcome = expect(f.driver.prepareArchive({ ...f.input, signal: controller.signal })).rejects.toBe(reason);
    await vi.waitFor(() => expect(f.carrier.lease.release).toHaveBeenCalledOnce());
    controller.abort(reason);
    await outcome;
    expect(f.sidecarRuntime.acquireExisting).toHaveBeenCalledOnce();
    expect(f.input.markObserved).not.toHaveBeenCalled();
  });

  it("leaves a cut retained when new work starts during application", async () => {
    const f = await archiveFixture();
    await f.addNotices();
    const settle = async () => {
      await f.sessions[0]!.emit({ type: "system", subtype: "session_state_changed", state: "running",
        uuid: randomUUID(), session_id: f.sessionId } as SDKMessage);
    };
    await expect(f.driver.prepareArchive({ ...f.input, settle })).resolves.toEqual({ outcome: "busy" });
    expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBeGreaterThanOrEqual(2);
    expect(f.input.markSettled).not.toHaveBeenCalled();
  });

  it("pins the owning generation and cut before retained data or a history error can be observed", async () => {
    const f = await archiveFixture();
    await f.addNotices();
    const run = ClaudeSidecarRuntimeConnection.prototype.execute;
    vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "execute").mockImplementation(function(this: ClaudeSidecarRuntimeConnection, command, options) {
      if (command.action === "archive_prepare" && command.request.expectedGeneration) {
        expect(f.input.markRetained).toHaveBeenCalledOnce();
        throw new SidecarProtocolDeliveryError("sidecar_transport_closed", "not_sent");
      }
      return run.call(this, command, options);
    });
    await expect(f.driver.prepareArchive(f.input)).rejects.toThrow("sidecar_transport_closed");
    expect(f.sidecarRuntime.acquireExisting).toHaveBeenCalledOnce();
    expect(f.input.markSettled).not.toHaveBeenCalled();
    expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(2);
  });

  it("settles a pinned failed archive during ordinary open before releasing its generation", async () => {
    let retained: string | undefined;
    const onControlReady = vi.fn();
    const settle = vi.fn(() => { expect(onControlReady).not.toHaveBeenCalled(); });
    const release = vi.fn((_thread: string, owner: string) => {
      expect(owner).toBe(retained);
      retained = undefined;
    });
    const f = await archiveFixture({ retained: () => retained, settle, release });
    await f.addNotices();
    await expect(f.driver.prepareArchive({ ...f.input, markRetained: owner => { retained = owner; },
      settle: async () => { throw new Error("temporarily_unavailable"); } })).rejects.toThrow();
    const original = retained;
    expect(original).toBeTruthy();
    const live = await f.driver.attach({ ...f.input, onControlReady });
    await live.establishProjection({ signal: f.input.signal });
    expect(onControlReady).toHaveBeenCalledOnce();
    expect(onControlReady).toHaveBeenCalledWith(expect.objectContaining({ lifetime: expect.objectContaining({ aborted: false }) }));
    expect(settle).toHaveBeenCalledWith(f.input.binding.applicationThreadId, original, expect.any(Object), []);
    expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(0);
    expect(release).toHaveBeenCalledOnce();
    // Losing the original carrier and its eventual ended journal can no longer strand the pin.
    await f.carrier.close();
    expect(retained).toBeUndefined();
    await live.close({ reason: "evicted" });
  });

  it("preserves the original events and pin when ordinary recovery cannot persist application effects", async () => {
    let retained: string | undefined;
    const release = vi.fn();
    const settle = vi.fn(() => { throw new Error("database_unavailable"); });
    const f = await archiveFixture({ retained: () => retained, settle, release });
    await f.addNotices();
    await expect(f.driver.prepareArchive({ ...f.input, markRetained: owner => { retained = owner; },
      settle: async () => { throw new Error("database_unavailable"); } })).rejects.toThrow();
    const live = await f.driver.attach(f.input);
    await expect(live.establishProjection({ signal: f.input.signal })).resolves.toBeDefined();
    const beforeNewWork = settle.mock.calls.length;
    const operationId = randomUUID();
    const messages: unknown[] = [];
    const active = await live.establishProjection({ signal: new AbortController().signal });
    active.subscribeFromNext(({ event }) => { messages.push(event); });
    await f.sessions[0]!.emit({ type: "user", uuid: operationId, session_id: f.sessionId, parent_tool_use_id: null,
      message: { role: "user", content: "A new live prompt" } } as SDKMessage);
    await f.sessions[0]!.emit({ type: "result", subtype: "success", duration_ms: 0, duration_api_ms: 0,
      is_error: false, num_turns: 1, result: "New answer", total_cost_usd: 0, terminal_reason: "completed",
      usage: {}, modelUsage: {}, permission_denials: [], uuid: randomUUID(), session_id: f.sessionId,
      user_message_uuid: operationId, user_message_uuids: [operationId] } as unknown as SDKMessage);
    await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: "turn_completed" })));
    await vi.waitFor(() => expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(2));
    expect(settle.mock.calls.length).toBe(beforeNewWork);
    expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(2);
    expect(release).not.toHaveBeenCalled();
    expect(retained).toBeTruthy();
    await live.close();
  });

  it("settles the full correlated assistant result for a retained terminal outside the display window", async () => {
    const f = await archiveFixture();
    const handle = await f.driver.attach(f.input);
    await handle.close();
    const ids = Array.from({ length: 16 }, () => randomUUID());
    f.runtime.getSessionMessages.mockResolvedValue(ids.flatMap((uuid, i) => [
      { uuid, type: "user" as const, session_id: f.sessionId, parent_tool_use_id: null, parent_agent_id: null,
        message: { role: "user", content: `Input ${i}` } },
      { uuid: randomUUID(), type: "assistant" as const, session_id: f.sessionId, parent_tool_use_id: null, parent_agent_id: null,
        message: { id: randomUUID(), role: "assistant", content: [{ type: "text", text: `Complete reply ${i}` }], stop_reason: "end_turn" } },
    ]));
    const operationId = ids[0]!;
    await f.sessions[0]!.emit({ type: "result", subtype: "success", duration_ms: 0, duration_api_ms: 0,
      is_error: false, num_turns: 1, result: "Complete reply 0", terminal_reason: "completed", total_cost_usd: 0,
      usage: {}, modelUsage: {}, permission_denials: [], uuid: randomUUID(), session_id: f.sessionId,
      user_message_uuid: operationId, user_message_uuids: [operationId] } as unknown as SDKMessage);
    let applied = false;
    await expect(f.driver.prepareArchive({ ...f.input, settle: async (snapshot, completed) => {
      for (const turnId of completed) {
        const turn = snapshot.turnsById[turnId]!;
        if (!turn.completionCorrelations?.includes(operationId)) continue;
        expect(JSON.stringify(snapshot.itemsById)).toContain("Complete reply 0");
        expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(1);
        applied = true;
      }
    } })).resolves.toEqual({ outcome: "released" });
    expect(applied).toBe(true);
  });

  it("settles two detached task completions and the application snapshot before acknowledging either", async () => {
    const f = await archiveFixture();
    await f.addNotices();
    const snapshot = async () => {
      expect(f.rows()).toEqual(["one", "two"].map(id => ({ native_task_id: id, terminal_status: "completed", terminal_at: expect.any(Number) })));
      expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(2);
    };
    const ensure = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "ensure");
    const calls = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "execute");
    await expect(f.driver.prepareArchive({ ...f.input, settle: snapshot })).resolves.toEqual({ outcome: "released" });
    expect(f.input.markRetained).toHaveBeenCalled();
    expect(f.input.markSettled).toHaveBeenCalledWith(vi.mocked(f.input.markRetained).mock.calls[0]![0]);
    expect(f.host.abandonmentEvidence().sessionCount).toBe(0);
    expect(f.sessions).toHaveLength(1);
    expect(ensure).not.toHaveBeenCalled();
    const actions = calls.mock.calls.map(([cmd]) => cmd.action);
    expect(actions.filter(action => action !== "archive_prepare")).toEqual(["archive_history"]);
    expect(actions.indexOf("archive_history")).toBeGreaterThan(0);
    expect(actions.at(-1)).toBe("archive_prepare");
  });

  it.each(["settlement", "acknowledgement"] as const)("retains an unacknowledged cut after a failed %s and applies its receipts idempotently", async stage => {
    const f = await archiveFixture();
    await f.addNotices();
    const execute = ClaudeSidecarRuntimeConnection.prototype.execute;
    const call = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "execute").mockImplementation(function(this: ClaudeSidecarRuntimeConnection, command, options) {
      if (stage === "acknowledgement" && command.action === "archive_prepare" && command.request.applied) throw new Error("lost_ack");
      return execute.call(this, command, options);
    });
    const settle = vi.fn(async () => { if (stage === "settlement") throw new Error("settlement_failed"); });
    await expect(f.driver.prepareArchive({ ...f.input, settle })).rejects.toThrow();
    expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(2);
    const committed = f.rows();
    call.mockRestore();
    await expect(f.driver.prepareArchive(f.input)).resolves.toEqual({ outcome: "released" });
    expect(f.rows()).toEqual(committed);
    expect(f.host.abandonmentEvidence().sessionCount).toBe(0);
  });

  it("finishes previously settled cuts after native retirement and rechecks even a replaced or missing owner", async () => {
    const f = await archiveFixture();
    await f.addNotices();
    const execute = ClaudeSidecarRuntimeConnection.prototype.execute;
    const call = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "execute").mockImplementation(async function(this: ClaudeSidecarRuntimeConnection, command, options) {
      const reply = await execute.call(this, command, options);
      if (command.action === "archive_prepare" && command.request.applied) throw new Error("lost_retirement_reply");
      return reply;
    });
    await expect(f.driver.prepareArchive(f.input)).rejects.toThrow("lost_retirement_reply");
    const firstOwner = vi.mocked(f.input.markRetained).mock.calls[0]![0];
    expect(f.input.markSettled).not.toHaveBeenCalled();
    expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(0);
    call.mockRestore();
    const runtime = { sessionId: f.sessionId, cwd: "/workspace" };
    await expect(f.client.retireSession(runtime)).resolves.toBe("retired");
    for (let i = 0; i < 2; i++) {
      const handle = await f.driver.attach(f.input);
      await handle.close();
      await expect(f.client.retireSession(runtime)).resolves.toBe("retired");
    }
    expect(f.host.abandonmentEvidence().sessionCount).toBe(0);
    await f.addNotices();
    await expect(f.driver.prepareArchive({ ...f.input, retainedOwner: firstOwner })).resolves.toEqual({ outcome: "released" });
    expect(f.input.markSettled).toHaveBeenCalledWith(firstOwner);
    expect(vi.mocked(f.input.markSettled).mock.calls.length).toBe(2);
    expect(f.host.abandonmentEvidence().sessionCount).toBe(0);
  });

  it("does not archive historical completions outside the bound provider cut", async () => {
    const f = await archiveFixture();
    await f.addNotices();
    f.runtime.getSessionMessages.mockResolvedValue([
      { session_id: f.sessionId, uuid: randomUUID(), type: "user", parent_tool_use_id: null, parent_agent_id: null,
        message: { role: "user", content: "This turn was visible before the archive." } },
      { session_id: f.sessionId, uuid: randomUUID(), type: "assistant", parent_tool_use_id: null, parent_agent_id: null,
        message: { role: "assistant", id: randomUUID(), content: [{ type: "text", text: "Already complete." }], stop_reason: "end_turn" } },
    ]);
    const settle = vi.fn<PrepareConversationArchiveInput["settle"]>(async () => {});
    await expect(f.driver.prepareArchive({ ...f.input, settle })).resolves.toEqual({ outcome: "released" });
    expect(settle).toHaveBeenCalledOnce();
    expect(settle.mock.calls[0]?.[1]).toEqual([]);
  });

  it("drains terminal output produced by a stopped upgrade worker without creating a successor", async () => {
    const f = await archiveFixture();
    const first = await f.driver.attach(f.input);
    await first.close();
    const native = f.sessions[0]!;
    f.runtime.close.mockImplementationOnce(async () => {
      await native.emit(delta(f.sessionId, "final progress"));
      await native.close();
    });
    await expect(f.host.stop()).rejects.toThrow("sidecar_resource_handoff_pending");
    expect(native.closed).toBe(true);
    await expect(f.driver.prepareArchive(f.input)).resolves.toEqual({ outcome: "released" });
    expect(f.sessions).toHaveLength(1);
    expect(f.host.abandonmentEvidence().sessionCount).toBe(0);
  });

  it("refuses a changed binding or query generation and never starts an absent query", async () => {
    const f = await archiveFixture();
    const authority = { runtimeId: f.host.runtimeId, controllerEpoch: f.carrier.lease.controllerEpoch };
    const binding = { sessionId: f.sessionId, cwd: "/workspace", applicationThreadId: f.input.binding.applicationThreadId };
    const ensure = vi.spyOn(ClaudeSidecarRuntimeConnection.prototype, "ensure");
    await expect(f.driver.prepareArchive(f.input)).resolves.toEqual({outcome:"released"});
    expect(f.sessions).toHaveLength(0);
    expect(ensure).not.toHaveBeenCalled();
    await f.addNotices();
    for (const changed of [{ cwd: "/other" }, { applicationThreadId: "other-thread" }]) {
      await expect(f.host.execute({ ...authority, action: "archive_prepare", request: { ...binding, ...changed } }, () => {})).rejects.toThrow("claude_archive_owner_changed");
    }
    await expect(f.host.execute({ ...authority, action: "archive_prepare", request: { ...binding,
      applied: { startupProbeUuid: randomUUID(), throughSequence: 2, sequences: [1,2] } } }, () => {})).rejects.toThrow("claude_archive_owner_changed");
    for (const action of ["evict", "detach"] as const) {
      await expect(f.host.execute({ ...authority, action, request: { sessionId: f.sessionId, startupProbeUuid: randomUUID() } }, () => {}))
        .rejects.toThrow("claude_persistent_query_generation_changed");
    }
    expect(f.host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(2);
  });
});

describe("remote query residency", () => {
  it("retires a failed query main evicts once its events are acknowledged, keeping its admission journal", async () => {
    const f = await fixture(); await f.attach();
    const client = f.client(); const sessionId = randomUUID(); const onFailure = vi.fn();
    const session = client.createSession(sessionOptions(sessionId, { onFailure }));
    await session.start();
    const native = f.sessions[0]!;
    const admittedId = randomUUID();
    await session.send({ operationId: admittedId, content: "Sent before the failure" });
    native.closed = true;
    native.options.onFailure?.(new Error("simulated_native_exit"));
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
    await session.close({ reason: "evicted" });
    const runtimeId = f.services.status().resources[0]!.resourceId;
    const host = f.hosts.get(runtimeId);
    await vi.waitFor(() => expect(host.abandonmentEvidence().sessionCount).toBe(0));
    // Inputs of the retired query still resolve from its journal.
    await expect(client.submissionDisposition({ sessionId, operationId: admittedId, cwd: "/workspace" })).resolves.toBe("session_ended");
    await expect(client.submissionDisposition({ sessionId, operationId: randomUUID(), cwd: "/workspace" })).resolves.toBe("not_sent");
    // Reopening starts a fresh query; no backend restart is needed.
    const reopened = client.createSession(sessionOptions(sessionId, { launch: "resume" }));
    await expect(reopened.start()).resolves.toBeDefined();
    await expect(reopened.flushMessages!()).resolves.toBeUndefined();
    expect(f.sessions).toHaveLength(2);
    expect(f.sessions[1]!.options.launch).toBe("resume");
    await expect(client.submissionDisposition({ sessionId, operationId: admittedId, cwd: "/workspace" })).resolves.toBe("session_ended");
    await reopened.close({ reason: "evicted" });
  });

  it("retires an unattended query on request only when nothing is outstanding", async () => {
    const f = await fixture();
    const carrier = await f.attach();
    const client = f.client();
    const idleId = randomUUID(); const busyId = randomUUID();
    const idle = client.createSession(sessionOptions(idleId));
    const busy = client.createSession(sessionOptions(busyId));
    await Promise.all([idle.start(), busy.start()]);
    await busy.send({ operationId: randomUUID(), content: "Still running" });
    // A thread main still attends is not retired from under it.
    await expect(client.retireSession({ sessionId: idleId, cwd: "/workspace" })).resolves.toBe("busy");
    await carrier.close();
    await f.attach();
    const other = f.client();
    await expect(other.retireSession({ sessionId: idleId, cwd: "/other" })).rejects.toThrow();
    await expect(other.retireSession({ sessionId: idleId, cwd: "/workspace" })).resolves.toBe("retired");
    expect(f.sessions[0]!.closed).toBe(true);
    await expect(other.retireSession({ sessionId: busyId, cwd: "/workspace" })).resolves.toBe("busy");
    expect(f.sessions[1]!.closed).toBe(false);
    await expect(other.retireSession({ sessionId: randomUUID(), cwd: "/workspace" })).resolves.toBe("absent");
  });

  it.each(["the residency limit", "eviction", "retire"] as const)("keeps a withdrawal main acknowledged but never reconciled after %s retires its settled query", async path => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const f = await fixture({ detachedSessionTtlMs: 1_000 });
      const carrier = await f.attach();
      const client = f.client();
      const sessionId = randomUUID();
      const remote = client.createSession(sessionOptions(sessionId));
      await remote.start();
      const native = f.sessions[0]!;
      const turn = { operationId: randomUUID(), content: "Run the long task." };
      const steer = { operationId: randomUUID(), content: "Also check the lexer.", priority: "next" as const };
      await remote.send(turn);
      await native.emit(lifecycle(sessionId, turn.operationId, "started"));
      await remote.send(steer);
      await native.emit(lifecycle(sessionId, steer.operationId, "queued"));
      native.cancelQueuedInput.mockImplementation(async operationId => {
        await native.emit(lifecycle(sessionId, operationId, "cancelled"));
        return true;
      });
      await remote.interrupt({ applicationOperationId: crypto.randomUUID(), deadlineAt: Date.now() + 30_000 });
      await native.emit({ type: "result", session_id: sessionId, uuid: randomUUID(), user_message_uuid: turn.operationId } as SDKMessage);
      // Main applied and acknowledged the cancellation, then detached before
      // its queue reconciliation committed.
      await remote.flushMessages!();
      const host = f.hosts.get(f.services.status().resources[0]!.resourceId);
      await vi.waitFor(() => expect(host.snapshot().blockers).toEqual([]));
      if (path === "eviction") await remote.close({ reason: "evicted" });
      await client.close();
      await carrier.close();
      const replacement = f.client();
      await f.attach();
      if (path === "the residency limit") await vi.advanceTimersByTimeAsync(2_000);
      if (path === "retire") await expect(replacement.retireSession({ sessionId, cwd: "/workspace" })).resolves.toBe("retired");
      await vi.waitFor(() => expect(host.abandonmentEvidence().sessionCount).toBe(0));
      expect(native.closed).toBe(true);
      const query = { sessionId, cwd: "/workspace" };
      await expect(replacement.submissionDisposition({ ...query, operationId: steer.operationId })).resolves.toBe("cancelled");
      await expect(replacement.submissionDisposition({ ...query, operationId: turn.operationId })).resolves.toBe("session_ended");
      await expect(replacement.submissionDisposition({ ...query, operationId: randomUUID() })).resolves.toBe("not_sent");
      await expect(replacement.submissionDisposition({ ...query, cwd: "/other", operationId: steer.operationId })).resolves.toBe("unknown");
      // A later incarnation that also retires keeps the earlier evidence.
      const resumed = replacement.createSession(sessionOptions(sessionId, { launch: "resume" }));
      await resumed.start();
      await expect(replacement.submissionDisposition({ ...query, operationId: steer.operationId })).resolves.toBe("cancelled");
      await resumed.close({ reason: "evicted" });
      await vi.waitFor(() => expect(host.abandonmentEvidence().sessionCount).toBe(0));
      await expect(replacement.submissionDisposition({ ...query, operationId: steer.operationId })).resolves.toBe("cancelled");
      await expect(replacement.submissionDisposition({ ...query, operationId: turn.operationId })).resolves.toBe("session_ended");
      // The resumed incarnation's journal is incomplete, so absence proves nothing.
      await expect(replacement.submissionDisposition({ ...query, operationId: randomUUID() })).resolves.toBe("session_ended");
    } finally { vi.useRealTimers(); }
  });

  it("retires a detached query after the residency limit only once nothing is outstanding", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const f = await fixture({ detachedSessionTtlMs: 1_000 });
      const carrier = await f.attach();
      const client = f.client();
      const idle = client.createSession(sessionOptions(randomUUID()));
      const busy = client.createSession(sessionOptions(randomUUID()));
      const working = client.createSession(sessionOptions(randomUUID()));
      await Promise.all([idle.start(), busy.start(), working.start()]);
      await busy.send({ operationId: randomUUID(), content: "Still running" });
      await f.sessions[2]!.emit({ type: "system", subtype: "session_state_changed", state: "running",
        uuid: randomUUID(), session_id: f.sessions[2]!.options.sessionId } as SDKMessage);
      await working.flushMessages!();
      await carrier.close();
      await vi.advanceTimersByTimeAsync(999);
      expect(f.sessions.map(({ closed }) => closed)).toEqual([false, false, false]);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(f.sessions[0]!.closed).toBe(true));
      expect(f.sessions[1]!.closed).toBe(false);
      expect(f.sessions[2]!.closed).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

describe("native next over persistent replacement carriers", () => {
  it("does not materialize parent inputs or retain replay from explicitly child-owned frames", async () => {
    const f = await fixture(); await f.attach();
    const sessionId = randomUUID(); const firstId = randomUUID(); const steerId = randomUUID();
    const seen: SDKMessage[] = []; const roots: string[] = [];
    const session = f.client().createSession(sessionOptions(sessionId, { onMessage: (message, evidence) => {
      seen.push(message); if (evidence?.consumedTurnRootUuid) roots.push(evidence.consumedTurnRootUuid);
    } }));
    await session.start();
    await session.send({ operationId: firstId, content: "Parent input" });
    await session.send({ operationId: steerId, priority: "next", content: "Parent correction" });
    const native = f.sessions[0]!;
    const host = f.hosts.get(f.services.status().resources[0]!.resourceId);
    for (const childIdentity of [{ parent_tool_use_id: "child-agent-launch" }, { parent_tool_use_id: null, subagent_type: "Explore" }, { parent_tool_use_id: null, agent_id: "resumed-child-agent" }]) {
      await native.emit({ type: "assistant", uuid: randomUUID(), session_id: sessionId, ...childIdentity,
        message: { role: "assistant", content: [{ type: "tool_use", id: "child-read", name: "Read", input: {} }], stop_reason: "tool_use", usage: {} },
      } as unknown as SDKMessage);
      await native.emit({ type: "user", uuid: randomUUID(), session_id: sessionId, ...childIdentity,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "child-read", content: "Child result" }] },
      } as unknown as SDKMessage);
      await native.emit({ ...delta(sessionId, "Child output"), ...childIdentity,
        user_message_uuid: steerId, user_message_uuids: [firstId, steerId] } as SDKMessage);
    }
    await session.flushMessages?.();
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({
      pendingInputIds: [firstId, steerId], activeOperationIds: [firstId, steerId], retainedEventCount: 0,
    });
    expect(seen).toEqual([]);
    expect(roots).toEqual([]);
    await native.emit({ ...delta(sessionId, "Main output"),
      user_message_uuid: steerId, user_message_uuids: [firstId, steerId] } as SDKMessage);
    await session.flushMessages?.();
    await vi.waitFor(() => expect(seen.filter(message => message.type === "user").map(message => message.uuid)).toEqual([firstId, steerId]));
    expect(roots).toEqual([firstId]);
    expect(host.abandonmentEvidence().sessions[0]?.pendingInputIds).toEqual([]);
    expect(native.send).toHaveBeenCalledTimes(2);
  });

  it("releases previously consumed inputs when the terminal UUID list is capped", async () => {
    const f = await fixture(); await f.attach();
    const sessionId = randomUUID();
    const session = f.client().createSession(sessionOptions(sessionId));
    await session.start();
    const native = f.sessions[0]!;
    const consumed: string[] = [];
    for (let index = 0; index < 66; index++) {
      const operationId = randomUUID(); consumed.push(operationId);
      await session.send({ operationId, content: `Input ${index}`, ...(index ? { priority: "next" as const } : {}) });
      await native.emit({ ...delta(sessionId, `Reply ${index}`),
        user_message_uuid: operationId, user_message_uuids: consumed.slice(-64),
      } as SDKMessage);
    }
    await native.emit({ type: "result", subtype: "success", uuid: randomUUID(), session_id: sessionId,
      user_message_uuid: consumed.at(-1), user_message_uuids: consumed.slice(-64),
      num_turns: 1, result: "Done", is_error: false, queued_turn_count: 0,
    } as SDKMessage);
    await session.flushMessages?.();
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual([]));
    await session.send({ operationId: randomUUID(), content: "Another turn" });
    expect(native.send).toHaveBeenCalledTimes(67);
  });

  it("places each steer where Claude starts it, and a replacement main replays the same placement", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const sessionId = randomUUID();
    const first = randomUUID(), s1 = randomUUID(), s2 = randomUUID(), s3 = randomUUID(), s4 = randomUUID(), s5 = randomUUID();
    const collect = (into: { uuid: string; root?: string }[]): ClaudeRuntimeSessionOptions["onMessage"] => (message, evidence) => {
      if (message.type === "user") into.push({ uuid: String(message.uuid), ...(evidence?.consumedTurnRootUuid ? { root: evidence.consumedTurnRootUuid } : {}) });
    };
    const seen: { uuid: string; root?: string }[] = [];
    const session = f.client().createSession(sessionOptions(sessionId, { onMessage: collect(seen) }));
    await session.start();
    const native = f.sessions[0]!;
    const host = f.hosts.get(f.services.status().resources[0]!.resourceId);
    await session.send({ operationId: first, content: "Run the long task." });
    await native.emit(lifecycle(sessionId, first, "started"));
    await native.emit(firstDelta(sessionId, "Working", first));
    for (const operationId of [s1, s2]) {
      await session.send({ operationId, content: `Correction ${operationId}`, priority: "next" });
      await native.emit(lifecycle(sessionId, operationId, "queued"));
    }
    await native.emit(delta(sessionId, "Still working"));
    await session.flushMessages?.();
    // Queued is not taken: the owner still holds both.
    expect(seen.map(({ uuid }) => uuid)).toEqual([first]);
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({ pendingInputIds: [s1, s2] });
    // Claude folds both into the running turn at a tool boundary.
    await native.emit(lifecycle(sessionId, s1, "started"));
    await native.emit(lifecycle(sessionId, s2, "started"));
    await session.flushMessages?.();
    await vi.waitFor(() => expect(seen).toEqual([{ uuid: first }, { uuid: s1, root: first }, { uuid: s2, root: first }]));
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({ pendingInputIds: [], activeOperationIds: [first, s1, s2] });

    // A replacement main replays the steers where Claude started them.
    await carrier.close(); await f.attach();
    const replayed: { uuid: string; root?: string }[] = [];
    const restored = f.client().createSession(sessionOptions(sessionId, { launch: "resume", onMessage: collect(replayed) }));
    await restored.start();
    await restored.flushMessages?.();
    await vi.waitFor(() => expect(replayed).toEqual([{ uuid: first }, { uuid: s1, root: first }, { uuid: s2, root: first }]));
    const terminal = (ids: string[]) => ({ type: "result", subtype: "success", uuid: randomUUID(), session_id: sessionId,
      user_message_uuid: ids.at(-1), user_message_uuids: ids, num_turns: 1, terminal_reason: "completed",
      result: "Done", is_error: false, usage: {}, modelUsage: {}, permission_denials: [] }) as unknown as SDKMessage;
    await native.emit(terminal([first, s1, s2]));
    // After the turn's result, a steer Claude starts begins the next turn,
    // and a later steer joins that one.
    await restored.send({ operationId: s3, content: "Next", priority: "next" });
    await native.emit(lifecycle(sessionId, s3, "started"));
    await native.emit(firstDelta(sessionId, "Next turn", s3));
    await restored.send({ operationId: s4, content: "Also", priority: "next" });
    await native.emit(lifecycle(sessionId, s4, "started"));
    await native.emit(terminal([s3, s4]));
    // A steer Claude starts during a turn it started itself takes that turn over.
    await native.emit({ type: "system", subtype: "session_state_changed", state: "running", uuid: randomUUID(), session_id: sessionId } as SDKMessage);
    await native.emit(delta(sessionId, "Notification work"));
    await restored.send({ operationId: s5, content: "Steer the notification turn", priority: "next" });
    await native.emit(lifecycle(sessionId, s5, "started"));
    await restored.flushMessages?.();
    await vi.waitFor(() => expect(replayed.slice(3)).toEqual([{ uuid: s3, root: s3 }, { uuid: s4, root: s3 }, { uuid: s5, root: s5 }]));
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({ pendingInputIds: [] });
    // Consumption is still a submission the owner admitted.
    await expect(f.client().submissionDisposition({ sessionId, cwd: "/workspace", operationId: s1 })).resolves.toBe("submitted");
  });

  it("admits steer while busy, waits for its exact stamp, retains it across the older result and reconnect", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const sessionId = randomUUID(); const firstId = randomUUID(); const steerId = randomUUID();
    const seen: SDKMessage[] = [];
    const session = f.client().createSession(sessionOptions(sessionId, { onMessage: message => { seen.push(message); } }));
    await session.start();
    await session.send({ operationId: firstId, content: "First" });
    const native = f.sessions[0]!;
    await native.options.onMessage(firstDelta(sessionId, "First output", firstId));
    await vi.waitFor(() => expect(seen.some(message => message.type === "user" && message.uuid === firstId)).toBe(true));
    await session.send({ operationId: steerId, content: "Correction", priority: "next" });
    await native.options.onMessage(acceptedInput(sessionId, { operationId: steerId, content: "Correction" }) as SDKMessage);
    await native.options.onMessage(delta(sessionId, "Old output"));
    await session.flushMessages?.();
    // Native echo may be delivered, but only the later owner event carries
    // consumption evidence. The handle ignores this first pending echo.
    await vi.waitFor(() => expect(seen.filter(message => message.type === "user" && message.uuid === steerId)).toHaveLength(1));
    const terminal = (ids: string[]) => ({ type: "result", subtype: "success", uuid: randomUUID(), session_id: sessionId,
      user_message_uuid: ids.at(-1), user_message_uuids: ids, num_turns: 1, terminal_reason: "completed",
      result: "Done", is_error: false, queued_turn_count: 0, usage: {}, modelUsage: {}, permission_denials: [] }) as unknown as SDKMessage;
    await native.options.onMessage(terminal([firstId]));
    await session.flushMessages?.();
    // Native echo may be delivered, but only the later owner event carries
    // consumption evidence. The handle ignores this first pending echo.
    await vi.waitFor(() => expect(seen.filter(message => message.type === "user" && message.uuid === steerId)).toHaveLength(1));
    await carrier.close(); await f.attach();
    const restoredSeen: SDKMessage[] = []; const consumedRoots: string[] = [];
    const restored = f.client().createSession(sessionOptions(sessionId, { launch: "resume", onMessage: (message, evidence) => {
      restoredSeen.push(message); if (evidence?.consumedTurnRootUuid) consumedRoots.push(evidence.consumedTurnRootUuid);
    } }));
    await restored.start();
    await restored.send({ operationId: steerId, content: "Correction", priority: "next" });
    expect(native.send).toHaveBeenCalledTimes(2);
    expect(native.send).toHaveBeenLastCalledWith(expect.objectContaining({ operationId: steerId, priority: "next" }));
    await native.options.onMessage(terminal([steerId]));
    await vi.waitFor(() => expect(consumedRoots).toEqual([steerId]));
    await restored.flushMessages?.();
    expect(restoredSeen.filter(message => message.type === "result" && message.user_message_uuid === steerId)).toHaveLength(1);
  });
});

describe("persistent owner run-state evidence", () => {
  it("materializes an ordinary input only at Claude's exact dequeue, never from unstamped output", async () => {
    const f = await fixture(); await f.attach();
    const sessionId = randomUUID(); const operationId = randomUUID();
    const seen: SDKMessage[] = [];
    const session = f.client().createSession(sessionOptions(sessionId, { onMessage: message => { seen.push(message); } }));
    await session.start();
    await session.send({ operationId, content: "Queued behind Claude's own turn" });
    const native = f.sessions[0]!;
    const host = f.hosts.get(f.services.status().resources[0]!.resourceId);
    // Claude finishes a turn it started itself before dequeuing the input.
    const providerOutput = delta(sessionId, "Notification turn output");
    await native.emit(lifecycle(sessionId, operationId, "queued"));
    await native.emit(providerOutput);
    await native.emit({ type: "result", subtype: "success", uuid: randomUUID(), session_id: sessionId,
      origin: { kind: "task-notification" }, num_turns: 1, result: "Notified", is_error: false } as unknown as SDKMessage);
    await session.flushMessages?.();
    expect(seen.some(message => message.type === "user")).toBe(false);
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({ pendingInputIds: [operationId], activeOperationIds: [operationId] });
    const started = lifecycle(sessionId, operationId, "started");
    await native.emit(started);
    await session.flushMessages?.();
    await vi.waitFor(() => expect(seen.map(message => message.type)).toEqual([
      "command_lifecycle", "stream_event", "result", "user", "command_lifecycle",
    ]));
    expect(seen[3]).toEqual(acceptedInput(sessionId, { operationId, content: "Queued behind Claude's own turn" }));
    expect(host.abandonmentEvidence().sessions[0]?.pendingInputIds).toEqual([]);
  });

  it("counts Claude's own running state as active work for upgrade and idle retirement", async () => {
    const f = await fixture(); const carrier = await f.attach();
    const sessionId = randomUUID();
    const session = f.client().createSession(sessionOptions(sessionId));
    await session.start();
    const native = f.sessions[0]!;
    const state = (value: "idle" | "running") => ({ type: "system", subtype: "session_state_changed", state: value,
      uuid: randomUUID(), session_id: sessionId }) as SDKMessage;
    await native.emit(state("running"));
    await session.flushMessages?.();
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual(["active_work"]));
    const runtimeId = f.services.status().resources[0]!.resourceId;
    await carrier.connection.execute({ runtimeId, controllerEpoch: carrier.lease.controllerEpoch,
      action: "evict", request: queryGeneration(f, sessionId) });
    // A turn Claude started itself must not be killed by idle retirement.
    expect(native.closed).toBe(false);
    await session.close();
    const restored = f.client().createSession(sessionOptions(sessionId, { launch: "resume" }));
    await restored.start();
    await native.emit(state("idle"));
    await restored.flushMessages?.();
    await vi.waitFor(() => expect(f.services.status().resources[0]!.blockers).toEqual([]));
    await restored.close({ reason: "evicted" });
    await vi.waitFor(() => expect(native.closed).toBe(true));
  });
});

describe("persistent event acknowledgement pipelining", () => {
  it("applies events in order without waiting one acknowledgement round trip each, within a bounded window", async () => {
    const f = await fixture(); await f.attach();
    const sessionId = randomUUID();
    const seen: string[] = [];
    const session = f.client().createSession(sessionOptions(sessionId, { onMessage: message => {
      if (message.type === "stream_event" && message.event.type === "content_block_delta" && message.event.delta.type === "text_delta") {
        seen.push(message.event.delta.text);
      }
    } }));
    await session.start();
    const host = f.hosts.get(f.services.status().resources[0]!.resourceId);
    let releaseAcknowledgements!: () => void;
    const acknowledgementsHeld = new Promise<void>(resolve => { releaseAcknowledgements = resolve; });
    const execute = host.execute.bind(host);
    vi.spyOn(host, "execute").mockImplementation(async (command, listener) => {
      if (command.action === "acknowledge") await acknowledgementsHeld;
      return await execute(command, listener);
    });
    const texts = Array.from({ length: CLAUDE_PERSISTENT_PIPELINED_ACKNOWLEDGEMENTS + 4 }, (_, index) => `chunk-${index}`);
    for (const text of texts) await f.sessions[0]!.emit(delta(sessionId, text));
    // Every in-window event is applied while all acknowledgements are held;
    // the next event is applied and then waits for an acknowledgement slot.
    await vi.waitFor(() => expect(seen).toEqual(texts.slice(0, CLAUDE_PERSISTENT_PIPELINED_ACKNOWLEDGEMENTS + 1)));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(seen).toHaveLength(CLAUDE_PERSISTENT_PIPELINED_ACKNOWLEDGEMENTS + 1);
    expect(host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(texts.length);
    releaseAcknowledgements();
    await session.flushMessages?.();
    expect(seen).toEqual(texts);
    expect(host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(0);
  });
});

describe("persistent retained-event accounting", () => {
  async function openDirect() {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {},
    } }, listener);
    const replay = async () => claudePersistentAttachmentSchema.parse(await host.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }, listener));
    const detach = async () => { await host.execute({ ...authority, action: "detach", request: queryGeneration(f, sessionId) }, listener); };
    return { f, host, authority, sessionId, delivered, listener, replay, detach, native: f.sessions[0]! };
  }
  const texts = (events: readonly ClaudePersistentEvent[]) => events.map(event => {
    const message = event.payload.kind === "message" ? event.payload.message as unknown as { event?: { delta?: { text?: string } } } : undefined;
    return message?.event?.delta?.text;
  });

  it("counts each unacknowledged message once, so a disconnected main can fall behind by the full bound", async () => {
    const { host, sessionId, native, f } = await openDirect();
    // Main receives these but never acknowledges them. Before, each counted in
    // both the journal and the replay map and the query failed at 4,095.
    for (let index = 0; index < CLAUDE_PERSISTENT_RETAINED_EVENT_LIMIT; index++) await native.emit(delta(sessionId, `${index} `));
    expect(host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(CLAUDE_PERSISTENT_RETAINED_EVENT_LIMIT);
    expect(native.close).not.toHaveBeenCalled();
    await expect(native.emit(delta(sessionId, "overflow"))).rejects.toThrow("claude_persistent_event_capacity_exceeded");
    expect(native.close).toHaveBeenCalledTimes(1);
    await f.stop(true);
  });

  it("folds deltas no main was offered, keeping offered, stamped and non-adjacent frames exact", async () => {
    const { host, sessionId, native, delivered, replay, detach, f } = await openDirect();
    await native.emit(delta(sessionId, "offered "));
    expect(delivered).toHaveLength(1);
    await detach();
    // The offered frame may already be applied without its acknowledgement.
    for (const text of ["a", "b", "c"]) await native.emit(delta(sessionId, text));
    await native.emit({ type: "tool_progress", tool_use_id: "tool-1", tool_name: "Bash", parent_tool_use_id: null,
      elapsed_time_seconds: 1, uuid: randomUUID(), session_id: sessionId } as SDKMessage);
    await native.emit(delta(sessionId, "d"));
    await native.emit(firstDelta(sessionId, "e", randomUUID()));
    await native.emit(delta(sessionId, "f"));
    for (let index = 0; index < 20_000; index++) await native.emit(delta(sessionId, "g"));
    expect(delivered).toHaveLength(1);
    const attachment = await replay();
    expect(texts(attachment.events)).toEqual(["offered ", "abc", undefined, "d", "e", `f${"g".repeat(20_000)}`]);
    expect(attachment.events[0]!.sequence).toBe(delivered[0]!.sequence);
    expect(host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(6);
    // Everything retained was offered by that attachment; live frames stay exact.
    for (const text of ["h", "i"]) await native.emit(delta(sessionId, text));
    expect(texts(delivered.slice(1))).toEqual(["h", "i"]);
    expect(host.abandonmentEvidence().sessions[0]?.retainedEventCount).toBe(8);
    await f.stop(true);
  });
});

describe("persistent host shutdown evidence", () => {
  const result = (sessionId: string, operationId: string): SDKMessage => ({ type: "result", subtype: "success", duration_ms: 0, duration_api_ms: 0,
    is_error: false, num_turns: 1, result: "Done.", stop_reason: "end_turn", total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [],
    uuid: randomUUID(), session_id: sessionId, user_message_uuid: operationId, user_message_uuids: [operationId] }) as unknown as SDKMessage;
  const running = (sessionId: string) => ({ type: "system", subtype: "session_state_changed", state: "running",
    uuid: randomUUID(), session_id: sessionId }) as SDKMessage;
  type Evidence = { phase: string; startedAfterConfirmation?: boolean;
    sessions: { sessionId: string; liveWork: boolean; events: { kind: string; messageType?: string; code?: string }[] }[] };
  const evidence = (archive: ReturnType<typeof vi.fn>) => archive.mock.calls.map(([record]) => (record as { evidence: Evidence }).evidence);

  it.each(["submit", "steer"])("does not hold a refused Claude %s as outstanding work", async kind => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const listener = (_event: ClaudePersistentEvent) => undefined;
    const sessionId = randomUUID(), operationId = randomUUID();
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, listener);
    await host.execute({ ...authority, action: "send", request: {
      queryId: sessionId, operationId, content: "Refused.", ...(kind === "steer" ? { priority: "next" as const } : {}),
    } }, listener);
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({ liveWork: true, pendingInputIds: [operationId] });
    await f.sessions.find(session => session.options.sessionId === sessionId)!.emit(lifecycle(sessionId, operationId, "refused"));
    expect(host.abandonmentEvidence().sessions[0]).toMatchObject({ liveWork: false, pendingInputIds: [] });
    if (kind === "steer") {
      await expect(f.client().submissionDisposition({ sessionId, cwd: "/workspace", operationId })).resolves.toBe("cancelled");
    }
  });

  it("tells a retire request apart when only undelivered output holds the query", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    const sessionId = randomUUID();
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, listener);
    const native = f.sessions.find(session => session.options.sessionId === sessionId)!;
    await native.emit(delta(sessionId, "unapplied output"));
    await host.execute({ ...authority, action: "detach", request: queryGeneration(f, sessionId) }, listener);
    const retire = () => host.execute({ ...authority, action: "retire", request: { sessionId, cwd: "/workspace" } }, listener);
    await expect(retire()).resolves.toEqual({ outcome: "undelivered" });
    expect(native.closed).toBe(false);
    await native.emit(running(sessionId));
    await expect(retire()).resolves.toEqual({ outcome: "busy" });
  });

  it("acknowledges an evicted query's last event without waiting for its retirement", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    const sessionId = randomUUID();
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, listener);
    const native = f.sessions.find(session => session.options.sessionId === sessionId)!;
    await native.emit(delta(sessionId, "last output"));
    await host.execute({ ...authority, action: "evict", request: queryGeneration(f, sessionId) }, listener);
    // Closing the Claude process can take seconds; retirement runs on its own.
    let finishClose!: () => void;
    native.close.mockImplementationOnce(() => new Promise<void>(resolve => { finishClose = () => { native.closed = true; resolve(); }; }));
    const acknowledged = host.execute({ ...authority, action: "acknowledge",
      request: { ...queryGeneration(f, sessionId), sequence: delivered.at(-1)!.sequence } }, listener);
    await expect(Promise.race([acknowledged, new Promise(resolve => setTimeout(() => resolve("pending"), 200))]))
      .resolves.toEqual({ acknowledged: true });
    await vi.waitFor(() => expect(native.close).toHaveBeenCalled());
    finishClose();
    await vi.waitFor(() => expect(host.abandonmentEvidence().sessions).toEqual([]));
  });

  it("replays Claude's running state after pruning a result Claude chained into a turn of its own", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    const sessionId = randomUUID(), operationId = randomUUID();
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, listener);
    await host.execute({ ...authority, action: "send", request: { queryId: sessionId, operationId, content: "Work." } }, listener);
    const native = f.sessions.find(session => session.options.sessionId === sessionId)!;
    await native.emit(running(sessionId));
    await native.emit(lifecycle(sessionId, operationId, "started"));
    await native.emit(result(sessionId, operationId));
    // Claude goes straight on to a turn of its own: no idle edge follows.
    for (const event of [...delivered]) {
      await host.execute({ ...authority, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, listener);
    }
    const replayed = await host.execute({ ...authority, action: "attach", replay: "full", request: { sessionId } }, listener) as
      { events: ClaudePersistentEvent[] };
    const states = replayed.events.flatMap(event => {
      const message = event.payload.kind === "message" ? event.payload.message as { type?: string; subtype?: string; state?: string } : undefined;
      return message?.type === "system" && message.subtype === "session_state_changed" ? [message.state] : [];
    });
    // The result's pruning keeps Claude's current state for a new main.
    expect(states).toEqual(["running"]);
    expect(replayed.events.some(event => event.payload.kind === "message" &&
      (event.payload.message as { type?: string }).type === "result")).toBe(false);
  });

  it("keeps an unforced stop within its baseline budget by leaving out idle sessions' full histories", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    const [idle, working] = [randomUUID(), randomUUID()];
    for (const sessionId of [idle, working]) {
      await host.execute({ ...authority, action: "open", replay: "full", request: {
        queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, listener);
    }
    const operationId = randomUUID();
    await host.execute({ ...authority, action: "send", request: { queryId: working, operationId, content: "Work." } }, listener);
    const native = f.sessions.find(session => session.options.sessionId === working)!;
    await native.emit(lifecycle(working, operationId, "started"));
    for (const event of delivered.splice(0)) {
      await host.execute({ ...authority, action: "acknowledge", request: { sessionId: event.sessionId, startupProbeUuid: f.sessions.find(session => session.options.sessionId === event.sessionId)!.startupProbeUuid, sequence: event.sequence } }, listener);
    }
    // Earlier compaction segments make each full history large.
    f.runtime.hasSessionTranscript.mockResolvedValue(true);
    f.runtime.getSessionMessages.mockImplementation(async (sessionId) => Array.from({ length: 10 }, () => ({ type: "user",
      uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null, parent_agent_id: null,
      message: { role: "user", content: "x".repeat(4 * 1024 * 1024) } })) as never);
    // The working session's result lands while the worker closes: a main must drain it.
    const close = f.runtime.close.getMockImplementation()!;
    f.runtime.close.mockImplementationOnce(async () => { await native.emit(result(working, operationId)); await close(); });
    await expect(host.stop()).rejects.toThrow("sidecar_resource_handoff_pending");
    const read = (sessionId: string) => host.execute({ ...authority, action: "messages",
      request: { sessionId, dir: "/workspace" } }, listener) as Promise<{ messages: unknown[] }>;
    await expect(read(working)).resolves.toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ session_id: working })]) });
    // The idle session has nothing to drain; its history is read once the replacement runtime runs.
    await expect(read(idle)).rejects.toThrow("claude_persistent_recovery_history_unavailable");
    await expect(host.execute({ ...authority, action: "transcript", request: { sessionId: idle, dir: "/workspace" } }, listener))
      .resolves.toEqual({ present: true });
  });

  it("ends every session on a forced stop but marks a settled session's unacknowledged result as its outcome", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const delivered: ClaudePersistentEvent[] = [];
    const listener = (event: ClaudePersistentEvent) => { delivered.push(event); };
    const [settled, interrupted] = [randomUUID(), randomUUID()];
    const operations = new Map<string, string>();
    for (const sessionId of [settled, interrupted]) {
      await host.execute({ ...authority, action: "open", replay: "full", request: {
        queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, listener);
      const operationId = randomUUID();
      operations.set(sessionId, operationId);
      await host.execute({ ...authority, action: "send", request: { queryId: sessionId, operationId, content: "Work." } }, listener);
      await f.sessions.find(session => session.options.sessionId === sessionId)!.emit(lifecycle(sessionId, operationId, "started"));
    }
    // Main never acknowledges this result, as when it restarted meanwhile.
    await f.sessions.find(session => session.options.sessionId === settled)!.emit(result(settled, operations.get(settled)!));
    await f.stop(true);
    const [before, after] = evidence(f.archive);
    expect(before!.phase).toBe("before_shutdown");
    expect(before!.sessions.map(({ sessionId, liveWork }) => [sessionId, liveWork])).toEqual([[settled, false], [interrupted, true]]);
    const kinds = (sessionId: string) => after!.sessions.find(session => session.sessionId === sessionId)!.events.map(event => event.messageType ?? event.code);
    expect(after!.phase).toBe("after_shutdown");
    expect(kinds(settled)).toEqual(["user", "command_lifecycle", "result", "claude_persistent_operator_stopped_settled"]);
    expect(kinds(interrupted)).toEqual(["user", "command_lifecycle", "claude_persistent_operator_stopped"]);
    // An attached main learns that both queries ended.
    expect(delivered.flatMap(event => event.payload.kind === "failed" ? [[event.sessionId, event.payload.code]] : [])).toEqual([
      [settled, "claude_persistent_operator_stopped_settled"], [interrupted, "claude_persistent_operator_stopped"],
    ]);
  });

  it("records a hard handover when Claude starts work after an unforced stop was confirmed", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, () => {});
    await host.execute({ ...authority, action: "detach", request: queryGeneration(f, sessionId) }, () => {});
    expect(host.snapshot().blockers).toEqual([]);
    const native = f.sessions[0]!;
    // A task notification wakes Claude while the idle stop reads its history.
    f.runtime.getSessionInfo.mockImplementationOnce(async () => { await native.emit(running(sessionId)); return undefined; });
    await expect(host.stop(false, "sidecar_service_replacement")).rejects.toThrow("sidecar_resource_handoff_pending");
    expect(native.closed).toBe(true);
    expect(evidence(f.archive)).toEqual([expect.objectContaining({ phase: "before_shutdown", startedAfterConfirmation: true,
      sessions: [expect.objectContaining({ sessionId, liveWork: true })] })]);
    // Its retained frame is recovery evidence; once applied, the stop completes.
    const retained = claudePersistentAttachmentSchema.parse(await host.execute({ ...authority, action: "attach", replay: "unacknowledged", request: { sessionId } }, () => {}));
    for (const event of retained.events) await host.execute({ ...authority, action: "acknowledge", request: { ...queryGeneration(f, sessionId), sequence: event.sequence } }, () => {});
    await host.stop(false, "sidecar_service_replacement");
    expect(evidence(f.archive).at(-1)).toMatchObject({ phase: "after_shutdown", startedAfterConfirmation: true });
  });

  it("writes no abandonment record for an unforced stop that ended nothing", async () => {
    const f = await fixture();
    const attached = await f.attach();
    const host = f.hosts.get(await attached.connection.ensure(configuration));
    const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
    const sessionId = randomUUID();
    await host.execute({ ...authority, action: "open", replay: "full", request: {
      queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, () => {});
    await host.stop(false, "sidecar_service_replacement");
    expect(f.archive).not.toHaveBeenCalled();
  });

  it("archives a forced stop's evidence only when it interrupts work", async () => {
    const archived = async (records: readonly unknown[]) => {
      const root = await mkdtemp(path.join(tmpdir(), "claude-abandonment-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const directory = path.join(root, "abandoned-work");
      const archive = createSidecarAbandonmentArchive({ directory, scope: { tenantId: scope.tenantId, principalId: scope.principalId,
        executionEnvironmentId: scope.executionEnvironmentId, installationId: "installation" }, serviceIncarnation: () => "service", onError: vi.fn() });
      for (const record of records) await archive(record as SidecarAbandonmentRecord);
      return await readdir(directory).catch(() => []);
    };
    const stopped = async (work: boolean) => {
      const f = await fixture();
      const attached = await f.attach();
      const host = f.hosts.get(await attached.connection.ensure(configuration));
      const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
      const sessionId = randomUUID();
      await host.execute({ ...authority, action: "open", replay: "full", request: {
        queryId: sessionId, sessionId, cwd: "/workspace", launch: "new", enableCanUseTool: false, environment: {} } }, () => {});
      if (work) {
        const operationId = randomUUID();
        await host.execute({ ...authority, action: "send", request: { queryId: sessionId, operationId, content: "Work." } }, () => {});
        await f.sessions.find(session => session.options.sessionId === sessionId)!.emit(lifecycle(sessionId, operationId, "started"));
      }
      await f.stop(true);
      return f.archive.mock.calls.map(([record]) => record);
    };
    // The idle session's own stop marker afterwards is residue, not abandoned work.
    const idle = await stopped(false);
    expect(idle.map(record => (record as { evidence: Evidence }).evidence.phase)).toEqual(["before_shutdown", "after_shutdown"]);
    expect(await archived(idle)).toEqual([]);
    expect(await archived(await stopped(true))).toHaveLength(2);
  });
});

it("a full Claude Stop journal cannot disable other sessions and is retired only with its native owner", async () => {
  const f = await fixture();
  const attached = await f.attach();
  const host = f.hosts.get(await attached.connection.ensure(configuration));
  const authority = { runtimeId: host.runtimeId, controllerEpoch: attached.lease.controllerEpoch };
  const listener = vi.fn();
  const first = randomUUID(), second = randomUUID();
  const open = (sessionId: string, launch: "new" | "resume" = "new") => host.execute({ ...authority,
    action: "open", replay: "full", request: { queryId: sessionId, sessionId, cwd: "/workspace", launch, enableCanUseTool: false, environment: {} } }, listener);
  await open(first);
  const native = f.sessions[0]!;
  const request = { queryId: first, startupProbeUuid: native.startupProbeUuid, operationId: "stop-0", timeoutMilliseconds: 30_000 };
  for (let index = 0; index < 16_384; index++) {
    await host.execute({ ...authority, action: "interrupt", request: { ...request, operationId: `stop-${index}` } }, listener);
  }
  await expect(host.execute({ ...authority, action: "interrupt", request: { ...request, operationId: "over-capacity" } }, listener)).rejects.toMatchObject({ backendCode: "claude_interrupt_capacity", crossedSubmissionBoundary: false });
  // Tombstones are still authoritative in a live owner; no expiration/pruning
  // lets an old operation acquire a new deadline and dispatch again.
  await expect(host.execute({ ...authority, action: "interrupt", request }, listener)).resolves.toEqual({ receipt: null });
  expect(native.interrupt).toHaveBeenCalledTimes(16_384);
  await open(second);
  const secondNative = f.sessions[1]!;
  await expect(host.execute({ ...authority, action: "interrupt", request: { ...request, queryId: second, startupProbeUuid: secondNative.startupProbeUuid } }, listener)).resolves.toEqual({ receipt: null });
  expect(secondNative.interrupt).toHaveBeenCalledOnce();
  await host.execute({ ...authority, action: "detach", request: queryGeneration(f, first) }, listener);
  await expect(host.execute({ ...authority, action: "retire", request: { sessionId: first, cwd: "/workspace" } }, listener)).resolves.toEqual({ outcome: "retired" });
  expect(native.closed).toBe(true);
  await open(first, "resume");
  const replacement = f.sessions[2]!;
  expect(replacement.startupProbeUuid).not.toBe(native.startupProbeUuid);
  await expect(host.execute({ ...authority, action: "interrupt", request }, listener)).rejects.toThrow("claude_persistent_interrupt_owner_changed");
  await expect(host.execute({ ...authority, action: "interrupt_disposition", request: { queryId: first, startupProbeUuid: native.startupProbeUuid, operationId: request.operationId } }, listener)).resolves.toEqual({ outcome: "unknown" });
  await expect(host.execute({ ...authority, action: "interrupt", request: { ...request, startupProbeUuid: replacement.startupProbeUuid, operationId: "new-owner-stop" } }, listener)).resolves.toEqual({ receipt: null });
  expect(replacement.interrupt).toHaveBeenCalledOnce();
});
