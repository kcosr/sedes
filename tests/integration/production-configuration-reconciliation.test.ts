import { attachFixturePolicy } from "../helpers/execution-policy-fixture.js";
import { runtimeLaunchDigest } from "../../src/server/backends/provider-launch-digest.js";
import { createSidecarFramedCarrier } from "../helpers/persistent-sidecar-framed-fixture.js";
import { authenticatedProductionFetch } from "../helpers/authenticated-production-client.js";
import { writeFreshStateDatabase } from "../support/database-snapshot.js";
import { randomUUID } from "node:crypto";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { DomainError } from "../../src/server/domain/errors.js";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigurationProjection } from "../../src/server/configuration-admin/configuration-projection.js";
import { ConfigurationAdminService } from "../../src/server/configuration-admin/configuration-admin-service.js";
import { ApplicationSnapshotPublicationBoundary } from "../../src/server/application/application-snapshot-service.js";
import { DatabaseExecutionTargetReader } from "../../src/server/application/execution-target-reader.js";
import { ThreadRuntimeCoordinator } from "../../src/server/events/thread-runtime-coordinator.js";
import { ConversationActor } from "../../src/server/conversations/conversation-actor.js";
import { PrincipalBackendRuntimeCollection } from "../../src/server/runtime/principal-backend-runtime-collection.js";
import { startProductionApplication, type RunningApplication } from "../../src/server/production-application.js";
import { configurationDocumentSchema, type ConfigurationDocument } from "../../src/shared/protocol/configuration-admin.js";
import { SidecarRuntimeOwner, SidecarUnavailableError } from "../../src/server/sidecar/sidecar-runtime.js";
import { SidecarServiceManagementError, SidecarServiceStagingError } from "../../src/server/sidecar/sidecar-provisioner.js";
import { SIDECAR_WIRE_VERSION } from "../../src/internal/sidecar-protocol/envelopes.js";
import type { SidecarServiceStatus } from "../../src/internal/sidecar-protocol/service-management-v1.js";
import type { InstalledExecutionPolicy } from "../../src/internal/sidecar-protocol/execution-policy.js";
import { compiledBackendModuleCatalog } from "../../src/server/backends/compiled-module-catalog.js";
import { BackendRuntimeControlRejectedError } from "../../src/server/backends/runtime-control.js";
import { configurationFingerprint } from "../../src/server/config/configuration-fingerprint.js";
import * as retainedWork from "../../src/server/runtime/retained-provider-work.js";
import type { BackendModuleRuntime, BackendModuleRuntimeContext } from "../../src/server/backends/module.js";
import { OpenCodeBackendModule } from "../../src/server/backends/opencode/opencode-backend-module.js";
import { OpenCodeRuntimeError } from "../../src/server/backends/opencode/opencode-release.js";
import { openCodeRuntimeNamespaceKey } from "../../src/server/backends/opencode/opencode-runtime.js";
import * as environmentRuntime from "../../src/server/runtime/execution-environment-runtime.js";
import * as agentToolCliAvailability from "../../src/server/runtime/agent-tool-cli-availability.js";
import { PersistentSidecarServiceRegistry } from "../../src/server/sidecar/persistent-sidecar-service-registry.js";
import { SshSidecarArtifactInstaller } from "../../src/server/sidecar/ssh-sidecar-artifact-installer.js";
import { LocalEnvironmentChannelProvider } from "../../src/server/execution/local-environment-channel.js";
import { AntigravityHost } from "../../src/server/backends/antigravity/host/native-host.js";
import { AntigravityHostRegistry } from "../../src/server/backends/antigravity/host/host-registry.js";
import { registerAntigravityHost } from "../../src/server/backends/antigravity/sidecar/register-host.js";
import { AntigravityRemotePort } from "../../src/server/backends/antigravity/sidecar/remote-port.js";
import { AntigravityDriver } from "../../src/server/backends/antigravity/driver.js";
import { PiNativeHost } from "../../src/server/backends/pi/native/host/native-host.js";
import { PiNativeHostRegistry } from "../../src/server/backends/pi/native/host/host-registry.js";
import { registerPiNativeHost } from "../../src/server/backends/pi/native/sidecar/register-host.js";
import type { ExecutionEnvironmentChannelProvider } from "../../src/server/execution/environment-channel.js";
import type { PiNativeSessionLauncher } from "../../src/server/backends/pi/native/host/native-host.js";
import { assessPiRuntimeVersion } from "../../src/server/backends/pi/native/runtime-release.js";
import { piManagedConfigurationDigest } from "../../src/server/backends/pi/native/rpc/pi-managed-protocol.js";
import { serializePiNativeBindingDetail } from "../../src/server/backends/pi/native/driver/driver.js";
import { PiNativeThreadRepository } from "../../src/server/backends/pi/native/pi-native-thread-repository.js";
import { PiConversationRepository } from "../../src/server/backends/pi/pi-conversation-repository.js";
import { serializePiBindingDetail } from "../../src/server/backends/pi/pi-session-store.js";
import { createPiSubmissionMarker, piSubmissionMarkerType } from "../../src/server/backends/pi/pi-submission-marker.js";
import { createPiSubmissionAttestation, piSubmissionAttestationType } from "../../src/server/backends/pi/pi-submission-attestation.js";
import { PiConversationBackendDriver } from "../../src/server/backends/pi/pi-conversation-driver.js";
import { loadOrCreateToolProvenanceKey } from "../../src/server/security/installation-secret.js";
import { applicationTurnIdForBackendTurn } from "../../src/server/conversations/conversation-projector.js";
import * as turnActionRecovery from "../../src/server/conversations/turn-action-recovery.js";
import { RemoteExecutionEnvironment } from "../../src/server/execution/remote-execution-environment.js";
import { acquirePiSessionWriterLock } from "../../src/server/backends/pi/pi-session-writer-lock.js";
import { lockIdentity } from "../../src/server/security/locks.js";
import { readBootIdentity } from "../../src/server/runtime/process-table.js";
import { openCodeRuntimeCommandSchema, openCodeRuntimeOperations, type OpenCodeRuntimeInfo } from "../../src/server/backends/opencode/opencode-runtime-wire.js";

let application: RunningApplication | undefined;
let directory: string | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await application?.close();
  application = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

async function openApplication(piSessionDirectory?: string) {
  const get = vi.spyOn(ConfigurationAdminService.prototype, "get");
  application = await startProductionApplication({
    ...process.env, APP_STATE_DIR: directory!, SEDES_CONFIG_FILE: path.join(directory!, "server.json"), PORT: "0",
    PI_CODING_AGENT_DIR: path.join(directory!, "pi"), XDG_RUNTIME_DIR: path.join(directory!, "runtime"),
    ...(piSessionDirectory ? { PI_CODING_AGENT_SESSION_DIR: piSessionDirectory } : {}),
  });
  const address = application.server.address();
  if (!address || typeof address === "string") throw new Error("test_server_not_listening");
  const authenticatedFetch = await authenticatedProductionFetch(application);
  const response = await authenticatedFetch(`http://127.0.0.1:${address.port}/api/configuration`);
  expect(response.status).toBe(200);
  const service = get.mock.contexts.at(-1) as ConfigurationAdminService;
  const scope = get.mock.calls.at(-1)![0];
  get.mockRestore();
  return { service, scope };
}

async function fixture() {
  directory = await mkdtemp(path.join(tmpdir(), "sedes-config-reconcile-"));
  await writeFile(path.join(directory, "server.json"), JSON.stringify({ schemaVersion: 11, packagedClients: [] }));
  writeFreshStateDatabase(directory);
  const { service, scope } = await openApplication();
  const environmentId = randomUUID();
  const document = configurationDocumentSchema.parse({
    executionEnvironments: [{ id: environmentId, kind: "local", label: "Local", workspaceRoots: [directory], workspaceIsolation: { kind: "bubblewrap", networkProfiles: ["isolated"] } }],
    backends: [
      { id: "idle-pi", kind: "pi", label: "Pi", enabled: true, modelPolicy: { type: "catalog" } },
      { id: "busy-claude", kind: "claude_agent_sdk", label: "Claude", enabled: true, modelPolicy: { type: "catalog" },
        moduleConfiguration: { executablePath: path.join(directory, "uninstalled-claude"), configDirectory: path.join(directory, "claude"), initializationTimeoutMs: 1000, permissionPolicy: { allowedModes: ["default"] } } },
    ],
    targets: [
      { id: "idle-pi-target", backendInstanceId: "idle-pi", executionEnvironmentId: environmentId, kind: "pi_sdk", label: "Pi", enabled: true },
      { id: "busy-claude-target", backendInstanceId: "busy-claude", executionEnvironmentId: environmentId, kind: "claude_agent_sdk", label: "Claude", enabled: true,
        moduleConfiguration: { defaults: { permissionMode: "default" } } },
    ],
    defaultTargetId: "idle-pi-target", webSearch: null,
  });
  await service.save(scope, { mutationId: randomUUID(), expectedRevision: 0, configuration: document });
  await vi.waitFor(async () => {
    const current = await service.get(scope);
    expect(current.runtimes.map(runtime => ({ id: runtime.resourceId, applyState: runtime.applyState }))).toEqual(expect.arrayContaining([
      { id: environmentId, applyState: "applied" }, { id: "idle-pi", applyState: "applied" }, { id: "busy-claude", applyState: "applied" },
    ]));
  }, { timeout: 5000 });
  const snapshot = await service.get(scope);
  return { service, scope, environmentId, snapshot };
}

function installOpenCodeFixture(observedStorePath: string, start: (signal?: AbortSignal) => Promise<void> = async () => {}, close = async () => {}) {
  const created: { runtime: BackendModuleRuntime; context: BackendModuleRuntimeContext }[] = [];
  const module = new OpenCodeBackendModule(input => {
    let ready = false;
    return {
      get nativeNamespaceKey() {
        if (!ready) throw new Error("fixture_opencode_not_started");
        return openCodeRuntimeNamespaceKey(input.authority.executionEnvironmentId, observedStorePath);
      },
      start: async (signal?: AbortSignal) => { await start(signal); ready = true; },
      health: async () => ({ available: ready, checkedAt: new Date().toISOString() }),
      snapshot: () => ({ state: ready ? "ready" : "stopped", ownership: "owned", references: 0,
        ...(ready ? { generation: "fixture-opencode", runtimeVersion: "2.3.0" } : {}) }),
      acquire: (): never => { throw new Error("unexpected_conversation_acquisition"); },
      assertCurrent: async () => { if (!ready) throw new Error("fixture_opencode_not_started"); },
      admitToolSession: async (): Promise<never> => { throw new Error("unexpected_tool_admission"); },
      releaseToolSession: () => {},
      stop: async () => { ready = false; return { cleanup: "proved", nativeInterrupts: "not_owned" }; },
      close: async () => { ready = false; return { cleanup: "proved", nativeInterrupts: "not_owned" }; },
    };
  });
  vi.spyOn(compiledBackendModuleCatalog.requireModule("opencode"), "prepare").mockImplementation(input => {
    const prepared = module.prepare(input);
    return { ...prepared, createRuntime(context) {
      const runtime = prepared.createRuntime(context);
      created.push({ runtime, context });
      const runtimeClose = runtime.close.bind(runtime);
      runtime.close = async () => { await close(); await runtimeClose(); };
      return runtime;
    } };
  });
  return created;
}

function addBackgroundOpenCode(configuration: ConfigurationDocument, environmentId: string) {
  configuration.backends.push({ id: "background-opencode", kind: "opencode", label: "Background", enabled: true, modelPolicy: { type: "catalog" },
    moduleConfiguration: { connection: { ownership: "owned", channel: { type: "process_stdio" } } } });
  configuration.targets.push({ id: "background-opencode-target", kind: "opencode_http", backendInstanceId: "background-opencode",
    executionEnvironmentId: environmentId, label: "Background", enabled: true,
    moduleConfiguration: { defaults: { model: { type: "catalogDefault" }, variant: { type: "modelDefault" } } } });
}

describe("production configuration reconciliation", () => {
  function addAntigravity(document: ConfigurationDocument, environmentId: string, id: string, enabled: boolean, executablePath?: string) {
    document.backends.push({
      id, kind: "antigravity", label: id, enabled, modelPolicy: { type: "catalog" },
      moduleConfiguration: { initializationTimeoutMs: 30_000, ...(executablePath ? { executablePath } : {}) },
    });
    document.targets.push({
      id: id + "-target", kind: "antigravity_acp", label: id, enabled,
      executionEnvironmentId: environmentId, backendInstanceId: id, moduleConfiguration: { defaults: {} },
    });
  }

  function retainMigrationCandidates(service: ConfigurationAdminService, scope: Parameters<typeof service.get>[0], hostId: string) {
    const insert = service.repository.database.prepare(`INSERT INTO execution_configuration_ownership_conflicts
      (tenant_id, owner_principal_id, environment_id, backend_id, target_ids_json) VALUES (?, ?, ?, ?, ?)`);
    for (const id of ["legacy-a", "legacy-b"]) insert.run(scope.tenantId, scope.principalId, hostId, id, JSON.stringify([id + "-target"]));
  }

  it("requires independent scoped retirement confirmations for two migrated local Antigravity candidates", async () => {
    const { service, scope, environmentId, snapshot } = await fixture();
    const configuration = structuredClone(snapshot.configuration);
    for (const id of ["legacy-a", "legacy-b"]) addAntigravity(configuration, environmentId, id, false);
    const { revision } = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    retainMigrationCandidates(service, scope, environmentId);
    const current = await service.get(scope);
    for (const id of ["legacy-a", "legacy-b"]) {
      expect(current.runtimes.find(r => r.resourceId === id)).toMatchObject({ connectionState: "unknown", supportedActions: ["confirm_retirement"] });
    }
    const removed = structuredClone(configuration);
    removed.backends = removed.backends.filter(b => b.id !== "legacy-a");
    removed.targets = removed.targets.filter(t => t.backendInstanceId !== "legacy-a");
    await expect(service.save(scope, { mutationId: randomUUID(), expectedRevision: revision, configuration: removed })).rejects.toThrow(/confirm retirement/i);
    await expect(service.save(scope, { mutationId: randomUUID(), expectedRevision: revision, configuration: {
      ...configuration, targets: removed.targets,
    } })).rejects.toThrow(/requires a target that fixes its execution environment/);
    const third = structuredClone(configuration);
    addAntigravity(third, environmentId, "replacement", true);
    const saveReplacement = () => service.save(scope, { mutationId: randomUUID(), expectedRevision: service.repository.get(scope).revision, configuration: third });
    await expect(saveReplacement()).rejects.toThrow(/retained Antigravity/);

    const action = (resourceId: string) => ({
      expectedRevision: service.repository.get(scope).revision, resourceKind: "backend" as const, resourceId, action: "confirm_retirement" as const,
    });
    const command = async (id: string) => {
      const impact = await service.impact(scope, action(id));
      expect(impact.interruptions.join(" ")).toContain(id);
      expect(impact.interruptions.join(" ")).toContain(environmentId);
      return { ...action(id), mutationId: randomUUID(), expectedIncarnation: impact.incarnation, impactToken: impact.token };
    };
    const orphan = await command("legacy-a");
    // Simulate main dying after durable admission and before the atomic confirmation.
    expect(service.repository.beginLifecycle(scope, orphan).result.state).toBe("pending");
    expect((await service.lifecycle(scope, orphan)).state).toBe("rejected");
    expect(service.repository.unresolvedAntigravityCandidates(scope, environmentId)).toEqual(["legacy-a", "legacy-b"]);

    const first = await command("legacy-a");
    await expect(service.lifecycle(scope, { ...first, impactToken: null })).rejects.toThrow(/confirmation/);
    await expect(service.lifecycle(scope, { ...first, resourceId: "legacy-b" })).rejects.toThrow(/confirmation/);
    expect(() => service.repository.confirmLocalAntigravityRetirement(scope, randomUUID(), "legacy-a")).toThrow(/no longer/);
    const confirmed = await service.lifecycle(scope, first);
    expect(confirmed).toMatchObject({ state: "applied", runtime: { connectionState: "stopped" } });
    expect(service.repository.unresolvedAntigravityCandidates(scope, environmentId)).toEqual(["legacy-b"]);
    await expect(saveReplacement()).rejects.toThrow(/retained Antigravity/);
    expect(await service.lifecycle(scope, first)).toEqual(confirmed);
    expect((await service.lifecycleReceipt(scope, orphan.mutationId)).state).toBe("rejected");

    const last = await command("legacy-b");
    expect((await service.lifecycle(scope, last)).state).toBe("applied");
    expect(service.repository.unresolvedAntigravityCandidates(scope, environmentId)).toEqual([]);
    await expect(saveReplacement()).resolves.toMatchObject({ revision: last.expectedRevision + 2 });
  });

  it("preserves a positively identified local Antigravity incumbent when an earlier retirement impact is confirmed", async () => {
    const { service, scope, environmentId, snapshot } = await fixture();
    const configuration = structuredClone(snapshot.configuration);
    for (const id of ["legacy-a", "legacy-b"]) addAntigravity(configuration, environmentId, id, false);
    const { revision } = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    retainMigrationCandidates(service, scope, environmentId);
    const action = { expectedRevision: revision, resourceKind: "backend" as const, resourceId: "legacy-a", action: "confirm_retirement" as const };
    const impact = await service.impact(scope, action);
    service.repository.confirmNativeOwner(scope, environmentId, "antigravity", "legacy-b");
    const result = await service.lifecycle(scope, { ...action, mutationId: randomUUID(), expectedIncarnation: impact.incarnation, impactToken: impact.token });
    expect(result.state).toBe("rejected");
    expect(service.repository.retainedAntigravityOwner(scope, environmentId)).toBe("legacy-b");
    expect(() => service.repository.confirmLocalAntigravityRetirement(scope, environmentId, "legacy-b")).toThrow(/no longer/);
  });

  it("looks up the original remote Antigravity instances after their saved definitions were removed", async () => {
    const { service, scope, snapshot } = await fixture();
    const hostId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: hostId, kind: "ssh", hostAlias: "remote-legacy", label: "Legacy SSH",
      workspaceRoots: ["/workspace"], connectionCompression: true, operations: { kind: "sidecar", enabledCapabilities: ["workspace_context", "workspace_tools"] } });
    const services = new PersistentSidecarServiceRegistry({
      scope: { ...scope, installationId: "installation", executionEnvironmentId: hostId },
      buildId: "legacy-inspection", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      configuration: { environmentRevision: 0, operationsRevision: 0 },
    });
    services.attach({ environmentRevision: 0, operationsRevision: 0 });
    const carrier = await createSidecarFramedCarrier();
    try {
      const inspect = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(services.status());
      vi.spyOn(SidecarRuntimeOwner.prototype, "synchronizePolicy").mockResolvedValue();
      const retry = vi.spyOn(SidecarRuntimeOwner.prototype, "retryPolicy").mockResolvedValue();
      vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockResolvedValue(services.status());
      const recover = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireRecovery").mockImplementation(async () => ({
        session: { runtimeChannel: carrier.mainChannel, closed: carrier.mainTransport.closed, negotiatedCapabilities: [], close: async () => {} },
        serviceStatus: services.status(), carrierGeneration: 1, release() {},
      }));
      const module = compiledBackendModuleCatalog.requireModule("antigravity");
      const lookup = vi.spyOn(module, "inspectRetainedOwner").mockImplementation(async (_lease, id) => id === "legacy-b");
      const { revision } = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await vi.waitFor(() => expect(retry).toHaveBeenCalled());
      retainMigrationCandidates(service, scope, hostId);
      addAntigravity(configuration, hostId, "replacement", true);
      const save = () => service.save(scope, { mutationId: randomUUID(), expectedRevision: revision, configuration });

      inspect.mockRejectedValue(new SidecarUnavailableError());
      await expect(save()).rejects.toThrow();
      expect(service.repository.unresolvedAntigravityCandidates(scope, hostId)).toEqual(["legacy-a", "legacy-b"]);
      inspect.mockResolvedValue(services.status());
      await expect(save()).rejects.toThrow(/retained Antigravity/);
      expect(service.repository.retainedAntigravityOwner(scope, hostId)).toBe("legacy-b");
      expect(lookup.mock.calls.map(([,id]) => id)).toEqual(["legacy-a", "legacy-b"]);
      expect(recover).toHaveBeenCalledWith(scope, hostId, expect.any(AbortSignal));
      lookup.mockRejectedValueOnce(new Error("Lost retained inspection response"));
      await expect(save()).rejects.toThrow();
      expect(service.repository.retainedAntigravityOwner(scope, hostId)).toBe("legacy-b");
      lookup.mockResolvedValue(false);
      await expect(save()).resolves.toMatchObject({ revision: revision + 1 });
      expect(lookup.mock.lastCall?.[1]).toBe("legacy-b");
    } finally { await carrier.close(); }
  });

  it("publishes the bound ephemeral listener to local backend tool runtimes", async () => {
    vi.spyOn(agentToolCliAvailability, "resolveLocalAgentToolCliAvailability").mockResolvedValue({
      availability: "available", endpoint: "http://127.0.0.1:0", executableDirectory: "/fixture/bin", inheritedPath: "/usr/bin",
    });
    const contexts: BackendModuleRuntimeContext[] = [];
    const endpoints: string[] = [];
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => ({
      ...prepared,
      createRuntime(context) {
        contexts.push(context);
        // Runtime consumers may eagerly snapshot available CLI metadata, as
        // Codex does. Do not defer this read until the assertion after listen.
        if (context.agentToolCli.availability === "available") endpoints.push(({ ...context.agentToolCli }).endpoint);
        return prepared.createRuntime(context);
      },
    })));
    await fixture();
    const assertBoundEndpoints = async () => {
      const address = application!.server.address();
      if (!address || typeof address === "string") throw new Error("test_server_not_listening");
      expect(address.port).toBeGreaterThan(0);
      await vi.waitFor(() => expect(contexts.map(context => context.instance.id)).toEqual(expect.arrayContaining(["idle-pi", "busy-claude"])));
      expect(endpoints).toHaveLength(contexts.length);
      const authenticatedFetch = await authenticatedProductionFetch(application!);
      for (const [index, context] of contexts.entries()) {
        expect(context.agentToolCli.availability).toBe("available");
        if (context.agentToolCli.availability !== "available") throw new Error("test_cli_unavailable");
        expect(context.agentToolCli.endpoint).toBe(`http://127.0.0.1:${address.port}`);
        expect(endpoints[index]).toBe(context.agentToolCli.endpoint);
        const health = await authenticatedFetch(`${endpoints[index]}/api/health`);
        expect(health.status).toBe(200);
        expect(await health.json()).toMatchObject({ status: "ok" });
      }
    };
    await assertBoundEndpoints();
    await application!.close(); application = undefined;
    contexts.length = 0; endpoints.length = 0;
    await openApplication();
    await assertBoundEndpoints();
  }, 15_000);

  it.each([
    "confirmed", "failed probe", "backend restart", "environment restart", "backend stop", "environment stop", "refused", "handoff",
  ] as const)("recovers Antigravity after sidecar control (%s)", async scenario => {
    const stop = scenario === "backend stop" || scenario === "environment stop";
    const confirmed = scenario === "confirmed" || scenario === "failed probe";
    const retained = scenario === "refused" || scenario === "handoff";
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID(), backendId = "remote-agy", sibling = "remote-pi";
    const cwd = await realpath(directory!);
    const executablePath = path.join(cwd, "agy");
    await copyFile(new URL("../fixtures/antigravity/fake-antigravity-acp-peer.mjs", import.meta.url), executablePath);
    await chmod(executablePath, 0o755);
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Remote", hostAlias: "test-target",
      connectionCompression: true, workspaceRoots: [cwd], operations: { kind: "none" } });
    addAntigravity(configuration, environmentId, backendId, true, executablePath);
    configuration.backends.push({ id: sibling, kind: "pi_native", label: "Pi", enabled: true, modelPolicy: { type: "catalog" },
      moduleConfiguration: { projectTrusted: false, initializationTimeoutMs: 30_000 } });
    configuration.targets.push({ id: "remote-pi-target", kind: "pi_rpc", backendInstanceId: sibling, executionEnvironmentId: environmentId,
      label: "Pi", enabled: true, moduleConfiguration: { defaults: {} } });

    const modules = new Map<string, {runtime: BackendModuleRuntime; context: BackendModuleRuntimeContext}>();
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => {
        const runtime = create(context);
        modules.set(context.instance.id, {runtime, context});
        return runtime;
      };
      return prepared;
    }));
    const environment = { HOME: cwd, PATH: process.env.PATH };
    const channels = new LocalEnvironmentChannelProvider({ scope, executionEnvironmentId: environmentId, environment });
    const database = service.repository.database;
    const projection = new ConfigurationProjection(database, {});
    const peers: Awaited<ReturnType<typeof createPeer>>[] = [];
    async function createPeer() {
      const carrier = await createSidecarFramedCarrier();
      const policy = projection.hostPolicy(scope, environmentId)!;
      const services = new PersistentSidecarServiceRegistry({ scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
        buildId: "persistent-runtime-test", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION, configuration: policy.configuration });
      const controllerEpoch = attachFixturePolicy(services, policy.configuration, "normal", policy.snapshot);
      const registration = { registry: carrier.hostRegistry, channel: carrier.hostChannel, services, controllerEpoch,
        getExecutionPolicy: () => services.executionPolicy(controllerEpoch), isRecoveryController: () => services.recoveryController };
      const hostInput = { scope, executionEnvironmentId: environmentId, channels, environment, services };
      const agy = new AntigravityHostRegistry({ ...hostInput, createHost: config => new AntigravityHost({
        configuration: config, channels, environment, observationWaitMs: 15, history: {
          read: async identity => ({ ...identity, native: { steps: [], executions: [], revision: "b".repeat(64) } }),
          forget: async () => {}, close: async () => {},
        },
      }) });
      const pi = new PiNativeHostRegistry({ ...hostInput, serviceDirectory: path.join(cwd, randomUUID()),
        createHost: (config, authenticationKey) => new PiNativeHost({ configuration: config, authenticationKey, channels, environment,
          launch: async () => { throw new Error("unexpected_native_process_launch"); } }) });
      const detachAgy = registerAntigravityHost({ ...registration, hosts: agy });
      const detachPi = registerPiNativeHost({ ...registration, hosts: pi });
      await carrier.start();
      return { services, policy: () => services.readPolicy(controllerEpoch, () => "ready", (id, kind) =>
        kind === "antigravity" ? agy.observedLaunchDigest(id) : pi.observedLaunchDigest(id)),
        lease: () => ({ session: { runtimeChannel: carrier.mainChannel, closed: carrier.mainTransport.closed,
        negotiatedCapabilities: carrier.hostRegistry.capabilities(), close: async () => {} },
        serviceStatus: services.status(), carrierGeneration: 1, release() {} }),
        async close() {
          const status = services.status();
          if (status.state !== "stopped") await services.stop({ expectedServiceIncarnation: status.serviceIncarnation,
            controllerEpoch, expectedConfiguration: status.desiredConfiguration, expectedResourcesFingerprint: status.resourcesFingerprint,
            force: true, reason: "test_complete" });
          detachAgy(); detachPi(); await carrier.close();
        } };
    }
    try {
      let current: Awaited<ReturnType<typeof createPeer>>;
      let offline = false, absent = false;
      vi.spyOn(SidecarRuntimeOwner.prototype, "retryPolicy").mockResolvedValue();
      vi.spyOn(SidecarRuntimeOwner.prototype, "synchronizePolicy").mockResolvedValue();
      vi.spyOn(SidecarRuntimeOwner.prototype, "policyStatus").mockImplementation(() => absent ? undefined : current?.policy());
      vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockImplementation(async function(this: typeof SidecarRuntimeOwner.prototype) {
        if (offline) throw new Error("test_offline");
        if (absent) return undefined;
        return current && { ...current.services.status(), artifactSha256: peers.length === 1 ? "a".repeat(64) : this.artifact.artifactSha256 };
      });
      vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockImplementation(async () => current.services.status());
      vi.spyOn(SidecarRuntimeOwner.prototype, "inspectServiceReceipt").mockResolvedValue(undefined);
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation").mockImplementation(async () => current.lease());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireRecovery").mockImplementation(async () => current.lease());
      const existing = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireExisting").mockImplementation(async function(this: typeof SidecarRuntimeOwner.prototype, ...args) {
        if (offline) throw new Error("test_offline");
        if (absent) throw new Error("sidecar_service_absent");
        await this.assertAutomaticRecoveryActive(args[0], args[1]);
        return current.lease();
      });
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquirableTargetGeneration").mockReturnValue(1);
      vi.spyOn(SidecarRuntimeOwner.prototype, "withTargetAuthorization").mockImplementation(async (_backend, _target, _generation, operation) => operation());
      vi.spyOn(SidecarRuntimeOwner.prototype, "confirmTargetSelection").mockResolvedValue(true);
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireAgentTools").mockImplementation(async () =>
        ({ release() {}, closed: new Promise<void>(() => {}) }) as never);
      vi.spyOn(RemoteExecutionEnvironment.prototype, "acquireLease").mockImplementation(async function(this: RemoteExecutionEnvironment, leaseScope, request) {
        return { scope: leaseScope, environment: this.environment, workspace: request.workspace, release: async () => {} };
      });
      // Keep the production owner's disconnect and the actor cleanup gate. Only
      // the SSH management transport is simulated during the control command.
      const control = vi.spyOn(SshSidecarArtifactInstaller.prototype, "control").mockImplementation(async (input, _signal, boundary) =>
        boundary!(async () => {
          if (scenario === "refused") throw new SidecarServiceManagementError("sidecar_service_confirmation_stale", current.services.status(), "rejected");
          if (scenario === "handoff") throw new SidecarServiceManagementError("sidecar_service_stop_unconfirmed", { ...current.services.status(), state: "handoff_pending" });
          await current.services.stop({ ...input, reason: input.operation });
          await current.close();
          if (stop) absent = true;
          else { current = await createPeer(); peers.push(current); }
          existing.mockClear();
          if (!confirmed && control.mock.calls.length === 1) { offline = true; throw new Error("control_reply_lost"); }
          return current.services.status();
        }));
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      current = await createPeer(); peers.push(current);
      await vi.waitFor(() => expect(modules.has(backendId) && modules.has(sibling)).toBe(true), { timeout: 5_000 });
      const original = modules.get(backendId)!, peer = modules.get(sibling)!;
      const connection = original.context.connections[0]!;
      const sessionId = randomUUID(), driver = original.runtime.driverFactory.create(connection) as AntigravityDriver;
      const port = driver.input.port as AntigravityRemotePort;
      if (scenario === "failed probe") {
        // Borrowing a lease on A did not bind this port. The thread will
        // attach on B before the next reconciliation pass.
        expect(await port.attachExisting({ sessionId, cwd })).toBeNull();
        expect(existing).toHaveBeenCalled();
        await current.close();
        current = await createPeer(); peers.push(current);
      }
      const previousPi = await peer.runtime.administration!.inspect();
      const inventory = new InventoryRepository(database), now = Date.now();
      inventory.updateEnvironmentAvailability(scope, environmentId, { available: true, now });
      const root = projection.hostPolicy(scope, environmentId)!.snapshot.roots[0]!;
      const workspace = inventory.upsertWorkspace(scope, { environmentId, canonicalPath: cwd, authorityRootId: root.id,
        displayName: "Remote", project: { kind: "new", name: "Remote" }, available: true, trustState: "trusted", environmentConfigurationRevision: root.generation, now });
      const bindings = new ConversationBindingRepository(database);
      const threadId = bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: connection.id, title: "Antigravity", now }).id;
      bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: peer.context.connections[0]!.id, title: "Pi", now });
      original.runtime.threadPersistence.initializeThread(scope, threadId, connection);
      bindings.bindDiscoveredConversation(scope, threadId, { backendConversationId: sessionId, now });
      original.runtime.threadPersistence.saveBoundBindingDetail(scope, threadId, JSON.stringify(driver.nativeBinding(sessionId, cwd)));
      const address = application!.server.address();
      if (!address || typeof address === "string") throw new Error("test_server_not_listening");
      const request = await authenticatedProductionFetch(application!);
      const open = async () => {
        const response = await request(`http://127.0.0.1:${address.port}/api/threads/${threadId}?activityDetail=full`);
        expect(await response.json()).toMatchObject({ thread: { runState: "idle" } });
      };
      await open();
      const release = vi.spyOn(port, "release");
      expect(driver.handles.size).toBe(1);
      const lifecycle = async (resourceKind: "environment" | "backend", resourceId: string, action: "upgrade" | "restart" | "stop") => {
        const command = { resourceKind, resourceId, action, expectedRevision: service.repository.get(scope).revision };
        const impact = await service.impact(scope, command);
        return service.lifecycle(scope, { ...command, expectedIncarnation: impact.incarnation, impactToken: impact.token, mutationId: randomUUID() });
      };
      if (retained) release.mockRejectedValueOnce(new Error("release_reply_lost"));
      const initial = await lifecycle("environment", environmentId, stop ? "stop" : scenario === "failed probe" ? "restart" : "upgrade");
      expect(control).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      if (retained) {
        expect(initial).toMatchObject({ state: "rejected", runtime: { lastError: expect.stringContaining("Local cleanup remains unconfirmed") } });
        expect(driver.handles.size).toBe(1);
        expect(port.serviceReplaced).toBe(false);
        expect((await lifecycle("backend", backendId, "stop")).state).toBe("applied");
        expect(port.serviceReplaced).toBe(false);
        expect(driver.handles.size).toBe(0);
        return;
      }
      if (!confirmed) {
        expect(initial.state).toBe("unknown");
        expect(port.serviceReplaced).toBe(false);
        expect(driver.handles.size).toBe(1);
        offline = false;
        expect((await service.lifecycleReceipt(scope, initial.mutationId)).state).toBe("applied");
        await vi.advanceTimersByTimeAsync(30_000);
        const backend = scenario === "backend restart" || scenario === "backend stop";
        if (backend) existing.mockRejectedValue(new Error("sidecar_intentionally_disconnected"));
        const retry = await lifecycle(backend ? "backend" : "environment", backend ? backendId : environmentId, stop ? "stop" : "restart");
        expect(retry.state).toBe("applied");
        expect(release).toHaveBeenCalledTimes(2);
      } else {
        expect(initial.state).toBe("applied");
        expect(existing).not.toHaveBeenCalled();
      }
      expect(port.serviceReplaced).toBe(true);
      expect(driver.handles.size).toBe(0);
      expect(control).toHaveBeenCalledTimes(scenario === "environment restart" ? 2 : 1);
      if (stop) { expect(peers).toHaveLength(1); return; }
      expect(modules.get(backendId)).not.toBe(original);
      expect(modules.get(sibling)).not.toBe(peer);
      expect((await modules.get(sibling)!.runtime.administration!.inspect()).incarnation).not.toBe(previousPi.incarnation);
      await open();
      for (const id of [backendId, sibling]) {
        await service.impact(scope, { resourceKind: "backend", resourceId: id, action: "restart", expectedRevision: service.repository.get(scope).revision });
        expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === id)).toMatchObject({ connectionState: "connected", applyState: "applied" });
      }
    } finally {
      const main = application; application = undefined;
      try { await main?.close(); }
      finally {
        for (const peer of peers) await peer.close();
        await channels.close();
      }
    }
  }, 20_000);

  it.each(["idle", "active", "cleanup_unproven", "carrier", "unreachable"] as const)("refreshes a replaced Pi sidecar only after %s retirement is safe", async disposition => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID(), backendId = "replaced-native-pi";
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Pi host", hostAlias: "test-target",
      connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: backendId, kind: "pi_native", label: "Pi", enabled: true, modelPolicy: { type: "catalog" },
      moduleConfiguration: { projectTrusted: false, initializationTimeoutMs: 30_000 } });
    configuration.targets.push({ id: "replaced-native-target", kind: "pi_rpc", backendInstanceId: backendId, executionEnvironmentId: environmentId,
      label: "Pi", enabled: true, moduleConfiguration: { defaults: {} } });
    const modules: BackendModuleRuntime[] = [];
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== backendId) return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => { const runtime = create(context); modules.push(runtime); return runtime; };
      return prepared;
    }));
    const nativeLaunch = vi.fn(async (): Promise<never> => { throw new Error("unexpected_native_process_launch"); });
    const carriers: Awaited<ReturnType<typeof createPeer>>[] = [];
    async function createPeer(previous?: { services: PersistentSidecarServiceRegistry; hosts: PiNativeHost[]; registry: PiNativeHostRegistry }) {
      const carrier = await createSidecarFramedCarrier();
      const services = previous?.services ?? new PersistentSidecarServiceRegistry({ scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
        buildId: "persistent-runtime-test", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
        configuration: { environmentRevision: 0, operationsRevision: 0 } });
      const hosts: PiNativeHost[] = previous?.hosts ?? [];
      const registry = previous?.registry ?? new PiNativeHostRegistry({ scope, executionEnvironmentId: environmentId,
        channels: {} as ExecutionEnvironmentChannelProvider, environment: {}, serviceDirectory: path.join(directory!, randomUUID()), services,
        createHost: (configuration, authenticationKey) => {
          const host = new PiNativeHost({ configuration, authenticationKey, channels: {} as ExecutionEnvironmentChannelProvider,
            environment: {}, launch: nativeLaunch });
          hosts.push(host); return host;
        } });
      const controllerEpoch = attachFixturePolicy(services, { environmentRevision: 0, operationsRevision: 0 }, "normal", {
        roots: [], capabilities: [], backends: [{ id: backendId, kind: "pi_native", generation: 1,
          launchDigest: runtimeLaunchDigest.pi_native({ initializationTimeoutMs: 30_000, projectTrusted: false }),
          targets: [{ id: "replaced-native-target", generation: 1 }] }],
      });
      const detach = registerPiNativeHost({ registry: carrier.hostRegistry, channel: carrier.hostChannel, hosts: registry, services, controllerEpoch, getExecutionPolicy: () => services.executionPolicy(controllerEpoch), isRecoveryController: () => services.recoveryController });
      await carrier.start();
      return { carrier, services, hosts, registry,
        lease: () => ({ session: { runtimeChannel: carrier.mainChannel, closed: carrier.mainTransport.closed,
          negotiatedCapabilities: carrier.hostRegistry.capabilities(), close: async () => {} },
          serviceStatus: services.status(), carrierGeneration: 1, release() {} }),
        async close() { detach(); for (const host of hosts) await host.close(); await carrier.close(); } };
    }
    try {
      let current = await createPeer(); carriers.push(current);
      // createPeer already installed the host policy on the framed service.
      // Scope saved and periodic policy delivery to that same fixture.
      vi.spyOn(SidecarRuntimeOwner.prototype, "retryPolicy").mockResolvedValue();
      vi.spyOn(SidecarRuntimeOwner.prototype, "synchronizePolicy").mockResolvedValue();
      const inspectService = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockImplementation(async () => current.services.status());
      vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockImplementation(async () => current.services.status());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation").mockImplementation(async () => current.lease());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireExisting").mockImplementation(async () => current.lease());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireRecovery").mockImplementation(async () => current.lease());
      const stop = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService");
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await vi.waitFor(() => expect(modules).toHaveLength(1));
      const first = modules[0]!;
      // A metadata read pins the real Pi port to this authenticated service;
      // there is no native child or active thread to require a manual restart.
      const initial = await first.administration!.inspect();
      // Production maintenance notices replacement outside a settings save. The
      // impact read on the same host queue provides a completion barrier.
      const reconcile = async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "restart", expectedRevision: service.repository.get(scope).revision });
      };
      await reconcile();
      expect(modules).toHaveLength(1);
      const close = vi.spyOn(first, "close");
      if (disposition === "cleanup_unproven") close.mockRejectedValue(new Error("fixture_cleanup_unproven"));
      const original = current;
      current = await createPeer(disposition === "carrier" ? original : undefined); carriers.push(current);
      if (disposition === "carrier") await original.carrier.close();
      else await original.close();
      if (disposition === "unreachable") inspectService.mockRejectedValue(new Error("fixture_host_unreachable"));
      let settleActive = () => {};
      if (disposition === "active") {
        const host = await current.registry.ensure({ ...scope, backendInstanceId: backendId, executionEnvironmentId: environmentId,
          initializationTimeoutMs: 30_000, projectTrusted: false, startupEnvironmentVariables: {} }, current.services.controllerEpoch);
        const inspect = host.inspect.bind(host);
        const inspection = vi.spyOn(host, "inspect").mockImplementation(async (...args) => ({ ...await inspect(...args), state: "active", blockers: ["unsettled_outcome"] }));
        settleActive = () => inspection.mockRestore();
      }
      await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "restart",
        expectedRevision: service.repository.get(scope).revision });
      await reconcile();
      if (disposition === "idle") {
        expect(modules).toHaveLength(2);
        expect(close).toHaveBeenCalledOnce();
        expect((await modules[1]!.administration!.inspect()).incarnation).not.toBe(initial.incarnation);
        await expect(first.administration!.inspect()).rejects.toThrow("pi_native_remote_port_closed");
        await reconcile();
        expect(modules).toHaveLength(2);
      } else {
        expect(modules).toHaveLength(1);
        if (disposition === "cleanup_unproven") expect(close).toHaveBeenCalled();
        else expect(close).not.toHaveBeenCalled();
        if (disposition === "carrier") expect((await first.administration!.inspect()).incarnation).toBe(initial.incarnation);
        if (disposition === "active") {
          settleActive();
          await reconcile();
          expect(modules).toHaveLength(2);
          expect(close).toHaveBeenCalledOnce();
          await expect(modules[1]!.administration!.inspect()).resolves.toMatchObject({ state: "idle" });
        }
      }
      expect(nativeLaunch).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await application?.close(); application = undefined;
      for (const carrier of carriers) await carrier.close();
    }
  }, 15_000);

  it.each(["idle", "active", "uncertain_receipt", "stale_writer", "carrier"] as const)("recovers a loaded Pi thread after abrupt sidecar replacement only when nothing is unresolved (%s)", async disposition => {
    // Periodic host maintenance retries replacement after the successor is observed.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID(), backendId = "loaded-native-pi", targetId = "loaded-native-target";
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Pi host", hostAlias: "test-target",
      connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: backendId, kind: "pi_native", label: "Pi", enabled: true, modelPolicy: { type: "catalog" },
      moduleConfiguration: { projectTrusted: false, initializationTimeoutMs: 30_000 } });
    configuration.targets.push({ id: targetId, kind: "pi_rpc", backendInstanceId: backendId, executionEnvironmentId: environmentId,
      label: "Pi", enabled: true, moduleConfiguration: { defaults: {} } });
    const modules: BackendModuleRuntime[] = [];
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== backendId) return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => { const runtime = create(context); modules.push(runtime); return runtime; };
      return prepared;
    }));
    const identity = { sessionId: randomUUID(), sessionFile: path.join(directory!, "pi-sessions", "loaded.jsonl"), cwd: "/workspace" };
    await mkdir(path.dirname(identity.sessionFile), { recursive: true });
    const timestamp = new Date().toISOString();
    // An active native turn is cut by the replacement. Its outcome stays unresolved.
    const busy = disposition === "active";
    const entries = busy ? [{ id: "user-entry", parentId: null, type: "message", timestamp,
      message: { role: "user", timestamp: Date.parse(timestamp), content: [{ type: "text", text: "Keep working" }] } }] : [];
    const history = () => ({ ...identity, entries: structuredClone(entries), leafId: busy ? "user-entry" : null, operations: [], toolCalls: [],
      toolResults: [], inheritedEntryIds: [], inheritance: "none" as const });
    const writers: string[] = [], sessionLaunches: string[] = [];
    let catalogLaunches = 0;
    const launch: PiNativeSessionLauncher = async input => {
      if (input.session) sessionLaunches.push(input.session.sessionId); else catalogLaunches++;
      input.onRuntimeVersion?.(assessPiRuntimeVersion("1.4.0"));
      let end!: () => void;
      const closed = new Promise<void>(resolve => { end = resolve; });
      const recorded = history();
      const state: Record<string, unknown> = { sessionId: recorded.sessionId, sessionFile: recorded.sessionFile, entries: recorded.entries,
        leafId: recorded.leafId, operations: [], toolCalls: [], toolResults: [],
        tools: ["read", "write", "bash"].map(name => ({ name, sourceInfo: { source: "builtin", path: `builtin:${name}` } })),
        activeTools: [], isIdle: !busy, model: { provider: "provider", id: "model" }, thinkingLevel: "low" };
      const rpc = async (command: Record<string, unknown>) => {
        if (command.type === "get_state") return { sessionId: state.sessionId, sessionFile: state.sessionFile, thinkingLevel: "low", isStreaming: busy,
          isCompacting: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true,
          messageCount: entries.length, pendingMessageCount: 0, model: { provider: "provider", id: "model" } };
        if (command.type === "get_available_models") return { models: [{ provider: "provider", id: "model", reasoning: true }] };
        if (command.type === "get_commands") return { commands: [{ name: "skill:review", source: "skill", description: "Review" }] };
        return {};
      };
      const bridge = async (command: Record<string, unknown>) => {
        if (command.type === "snapshot") return structuredClone(state);
        if (command.type === "configure_agent_tools") state.manifestDigest = piManagedConfigurationDigest({ tools: command.tools, instructions: command.instructions });
        if (command.type === "set_policy") state.policyDigest = piManagedConfigurationDigest(command.policy);
        if (command.type === "set_active_tools") state.activeTools = command.names;
        if (command.type === "confirm_configuration") return { configurationToken: randomUUID() };
        return { ok: true };
      };
      return { rpc: { request: rpc, respondUI: async () => {}, closed }, bridge: { request: bridge, closed },
        close: async () => { end(); }, version: "1.4.0" } as unknown as Awaited<ReturnType<PiNativeSessionLauncher>>;
    };
    const launchDigest = runtimeLaunchDigest.pi_native({ projectTrusted: false, initializationTimeoutMs: 30_000 });
    const policy = { roots: [], capabilities: [], backends: [{ id: backendId, kind: "pi_native" as const, generation: 1, launchDigest,
      targets: [{ id: targetId, generation: 1 }] }] };
    const peers: Awaited<ReturnType<typeof createPeer>>[] = [];
    async function createPeer(previous?: { services: PersistentSidecarServiceRegistry; hosts: PiNativeHost[]; registry: PiNativeHostRegistry }, realWriter = false) {
      const carrier = await createSidecarFramedCarrier();
      const services = previous?.services ?? new PersistentSidecarServiceRegistry({ scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
        buildId: "persistent-runtime-test", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
        configuration: { environmentRevision: 0, operationsRevision: 0 } });
      const hosts: PiNativeHost[] = previous?.hosts ?? [];
      const registry = previous?.registry ?? new PiNativeHostRegistry({ scope, executionEnvironmentId: environmentId,
        channels: {} as ExecutionEnvironmentChannelProvider, environment: {}, serviceDirectory: path.join(directory!, randomUUID()), services,
        createHost: (runtime, authenticationKey) => {
          const host = new PiNativeHost({ configuration: runtime, authenticationKey, channels: {} as ExecutionEnvironmentChannelProvider,
            environment: {}, launch, observationWaitMs: 1,
            // Native writer protection stays on the successor's attach path.
            acquireWriter: async (sessionFile, options) => {
              writers.push(sessionFile);
              return realWriter ? acquirePiSessionWriterLock(sessionFile, options) : { release: async () => {} };
            },
            store: { resolveSessionDirectory: async () => "/workspace/.pi/sessions", create: async () => identity, fork: async () => identity,
              reconcileFork: async () => null, listSessions: async () => ({ sessions: [] }), readHistory: async () => history() } });
          hosts.push(host); return host;
        } });
      const controllerEpoch = attachFixturePolicy(services, { environmentRevision: 0, operationsRevision: 0 }, "normal", policy);
      const detach = registerPiNativeHost({ registry: carrier.hostRegistry, channel: carrier.hostChannel, hosts: registry, services, controllerEpoch,
        getExecutionPolicy: () => services.executionPolicy(controllerEpoch), isRecoveryController: () => services.recoveryController });
      await carrier.start();
      return { carrier, services, hosts, registry,
        lease: () => ({ session: { runtimeChannel: carrier.mainChannel, closed: carrier.mainTransport.closed,
          negotiatedCapabilities: carrier.hostRegistry.capabilities(), close: async () => {} },
          serviceStatus: services.status(), carrierGeneration: 1, release() {} }),
        // The container restart ends the carrier before the service's processes.
        async crash() { await carrier.close(); detach(); for (const host of hosts) await host.close(); },
        async close() { detach(); for (const host of hosts) await host.close(); await carrier.close(); } };
    }
    try {
      let current = await createPeer(); peers.push(current);
      const inspectService = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockImplementation(async () => current.services.status());
      vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockImplementation(async () => current.services.status());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation").mockImplementation(async () => current.lease());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireExisting").mockImplementation(async () => current.lease());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireRecovery").mockImplementation(async () => current.lease());
      // Target admission needs host policy confirmed over the management carrier, a fixture here.
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquirableTargetGeneration").mockReturnValue(1);
      vi.spyOn(SidecarRuntimeOwner.prototype, "withTargetAuthorization").mockImplementation(async (_backend, _target, _generation, operation) => operation());
      vi.spyOn(SidecarRuntimeOwner.prototype, "confirmTargetSelection").mockResolvedValue(true);
      // This host offers no Sedes CLI endpoint; Pi launches with a scrubbed tool environment.
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireAgentTools").mockImplementation(async () =>
        ({ release() {}, closed: new Promise<void>(() => {}) }) as never);
      // Remote workspace validation has its own coverage; lease the bound workspace directly.
      vi.spyOn(RemoteExecutionEnvironment.prototype, "acquireLease").mockImplementation(async function(this: RemoteExecutionEnvironment, leaseScope, request) {
        return { scope: leaseScope, environment: this.environment, workspace: request.workspace, release: async () => {} };
      });
      const stop = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService");
      const blockers = vi.spyOn(ThreadRuntimeCoordinator.prototype, "providerReplacementBlockers");
      const capture = vi.spyOn(ThreadRuntimeCoordinator.prototype, "captureLoadedRuntime");
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      // Module startup can exceed the default wait under full-suite load.
      await vi.waitFor(() => expect(modules).toHaveLength(1), { timeout: 5_000 });

      const database = service.repository.database;
      const now = Date.now();
      const inventory = new InventoryRepository(database);
      // The connected host's attachment reports availability; its management carrier is a fixture here.
      inventory.updateEnvironmentAvailability(scope, environmentId, { available: true, now });
      const root = new ConfigurationProjection(database, {}).hostPolicy(scope, environmentId)!.snapshot.roots[0]!;
      const workspace = inventory.upsertWorkspace(scope, { environmentId, canonicalPath: identity.cwd, authorityRootId: root.id,
        displayName: "Pi", project: { kind: "new", name: "Pi" }, available: true, trustState: "trusted", environmentConfigurationRevision: root.generation, now });
      const profile = database.prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND template_id = ?")
        .get(scope.tenantId, scope.principalId, targetId) as { id: string };
      const bindings = new ConversationBindingRepository(database);
      const threadId = bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: profile.id, title: "Loaded Pi", now }).id;
      bindings.bindDiscoveredConversation(scope, threadId, { backendConversationId: identity.sessionId, now });
      const piThreads = new PiNativeThreadRepository(database);
      piThreads.saveBindingDetails(scope, threadId, { backendConversationId: identity.sessionId,
        opaqueBindingDetail: serializePiNativeBindingDetail(identity), nativeSessionPath: identity.sessionFile });
      piThreads.initializeSettings(scope, threadId, { modelProvider: "provider", modelId: "model", thinkingLevel: "low", toolMode: "read_only" });
      if (disposition === "uncertain_receipt") {
        // An earlier Send lost its reply; no native evidence has settled it.
        piThreads.prepareOperation(scope, threadId, { operationId: "uncertain-send", kind: "submission", requestHash: "c".repeat(64) });
        piThreads.completeOperation(scope, threadId, "uncertain-send", { state: "unknown" });
      }

      const address = application!.server.address();
      if (!address || typeof address === "string") throw new Error("test_server_not_listening");
      const request = await authenticatedProductionFetch(application!);
      const api = (route: string) => request(`http://127.0.0.1:${address.port}/api/threads/${threadId}${route}`);
      const skills = async () => {
        const response = await api("/skills?refresh=true");
        return { status: response.status, body: await response.json() as { skills?: { reference: string }[]; error?: { code: string } } };
      };
      const open = async () => {
        const response = await api("?activityDetail=full");
        expect(response.status).toBe(200);
        return (await response.json() as { thread: { runState: string } }).thread.runState;
      };
      const starts = disposition === "carrier" ? vi.spyOn(ConversationActor.prototype, "start") : undefined;
      expect(await open()).toBe(busy ? "running" : "idle");
      // Provider inventory reports the retained session, so impact keeps its thread loaded.
      const inspectBackend = () => service.impact(scope, { resourceKind: "backend", resourceId: backendId, action: "restart",
        expectedRevision: service.repository.get(scope).revision });
      await inspectBackend();
      const runtimes = capture.mock.contexts.at(-1) as ThreadRuntimeCoordinator;
      const loaded = () => runtimes.captureLoadedRuntime(scope, threadId);
      await vi.waitFor(async () => expect((await loaded())?.runState).toBe(busy ? "running" : "idle"));
      expect(sessionLaunches).toEqual([identity.sessionId]);
      expect(writers).toEqual([identity.sessionFile]);
      const runtime = (await modules[0]!.administration!.inspect()).incarnation;

      const first = modules[0]!, close = vi.spyOn(first, "close");
      const original = current;
      current = await createPeer(disposition === "carrier" ? original : undefined, disposition === "stale_writer"); peers.push(current);
      const sessionDirectory = await realpath(path.dirname(identity.sessionFile));
      const marker = path.join(sessionDirectory, `${path.basename(identity.sessionFile)}.sedes-native-writer`);
      if (disposition === "stale_writer") {
        // The killed native writer left its marker; the kernel boot is unchanged.
        const bootId = await readBootIdentity();
        await writeFile(marker, `${JSON.stringify({ version: 1, identity: lockIdentity(path.join(sessionDirectory, path.basename(identity.sessionFile))),
          ownerToken: randomUUID(), hostPid: 4_194_000, bootId: bootId ? bootId.toLowerCase() : null })}\n`, { mode: 0o600 });
      }
      const observe = () => service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "restart",
        expectedRevision: service.repository.get(scope).revision });
      // An explicit impact waits on the host queue behind the maintenance pass.
      const reconcile = async () => { await vi.advanceTimersByTimeAsync(30_000); await observe(); };
      if (disposition === "uncertain_receipt") {
        // Management can observe the successor before the old observer fails.
        await observe();
        await reconcile();
        expect((await loaded())?.runState).toBe("idle");
        expect(blockers).toHaveLastReturnedWith([threadId]);
        expect(modules).toHaveLength(1);
      }
      if (disposition === "carrier") {
        await original.carrier.close();
        // Wait for the observer to report that the idle handle retired.
        // A cached idle timeline or a transient disconnect can precede it.
        const actor = starts!.mock.contexts[0] as ConversationActor;
        await vi.waitFor(() => expect(actor.replacementRequired).toBe(true));
      } else {
        await original.crash();
        // The retained handle stays bound to the replaced service, so a fresh
        // catalog read fails as in the original incident.
        await vi.waitFor(async () => expect((await loaded())?.runState).toBe("disconnected"));
        expect(await skills()).toMatchObject({ status: 409, body: { error: { code: "backend_submission_unknown" } } });
      }
      await observe();
      await reconcile();
      const review = { status: 200, body: { skills: [expect.objectContaining({ reference: "/skill:review" })] } };
      if (disposition === "idle") {
        expect(blockers).toHaveLastReturnedWith([]);
        expect(modules).toHaveLength(2);
        expect(close).toHaveBeenCalledOnce();
        expect(await loaded()).toBeUndefined();
        // Fresh requests reach the successor without a backend restart.
        expect(await skills()).toMatchObject(review);
        expect(await open()).toBe("idle");
        expect((await modules[1]!.administration!.inspect()).incarnation).not.toBe(runtime);
        // Native writer protection admits the successor's attachment.
        expect(sessionLaunches).toEqual([identity.sessionId, identity.sessionId]);
        expect(writers).toEqual([identity.sessionFile, identity.sessionFile]);
        await reconcile();
        expect(modules).toHaveLength(2);
      } else if (disposition === "stale_writer") {
        // The backend recovers, but writer protection still fences this session.
        expect(blockers).toHaveLastReturnedWith([]);
        expect(modules).toHaveLength(2);
        expect(close).toHaveBeenCalledOnce();
        expect(await skills()).toMatchObject(review);
        expect(await open()).toBe("disconnected");
        expect(writers).toEqual([identity.sessionFile, identity.sessionFile]);
        expect(sessionLaunches).toEqual([identity.sessionId]);
        await expect(readFile(marker, "utf8")).resolves.toContain("ownerToken");
      } else if (disposition === "active" || disposition === "uncertain_receipt") {
        // Interrupted or unverified work is unresolved: keep the fence for an explicit restart.
        expect(blockers).toHaveLastReturnedWith([threadId]);
        expect(modules).toHaveLength(1);
        expect(close).not.toHaveBeenCalled();
        expect((await loaded())?.runState).toBe("disconnected");
        expect(sessionLaunches).toEqual([identity.sessionId]);
      } else {
        // A carrier reconnect to the same service keeps the module and runtime.
        // The host retired the detached idle session, so the thread reattaches.
        expect(blockers).not.toHaveBeenCalled();
        expect(modules).toHaveLength(1);
        expect(close).not.toHaveBeenCalled();
        expect(await skills()).toMatchObject(review);
        expect(await open()).toBe("idle");
        expect((await first.administration!.inspect()).incarnation).toBe(runtime);
        expect(sessionLaunches).toEqual([identity.sessionId, identity.sessionId]);
      }
      expect(inspectService).toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    } finally {
      // Loaded actors release through the fixture owner before mocks are restored.
      await application?.close(); application = undefined;
      vi.restoreAllMocks();
      for (const peer of peers) await peer.close();
    }
  }, 30_000);

  it("refreshes a remote OpenCode module whose service identity was captured during deferred startup", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID(), backendId = "background-opencode";
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Deferred provider host", hostAlias: "test-target",
      connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    addBackgroundOpenCode(configuration, environmentId);
    const created: BackendModuleRuntime[] = [];
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== backendId) return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => { const runtime = create(context); created.push(runtime); return runtime; };
      return prepared;
    }));
    const ensures = vi.fn(), commands: string[] = [];
    let release!: () => void;
    const initialStartup = new Promise<void>(resolve => { release = resolve; });
    async function createPeer(incarnation: string, deferred = false) {
      const carrier = await createSidecarFramedCarrier();
      const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
        serviceIncarnation: incarnation, buildId: "persistent-runtime-test", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
        controllerEpoch: 1, attached: true, attachmentMode: "normal", state: "ready", configurationState: "applied",
        desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
        resources: [], resourcesFingerprint: "b".repeat(64) };
      const store = "/workspace/opencode.db";
      const info: OpenCodeRuntimeInfo = { runtimeId: randomUUID(), nativeNamespaceKey: openCodeRuntimeNamespaceKey(environmentId, store),
        snapshot: { state: "ready", ownership: "owned", generation: randomUUID(), references: 0, runtimeVersion: "2.3.0",
          identity: { pid: 123, startTime: incarnation, uid: 1000, executablePath: "/bin/opencode2", executable: { device: "1", inode: "2" },
            nativeStorePath: store, store: { device: "1", inode: "3" }, storeObservation: "open_file" } } };
      let present = false;
      for (const operation of openCodeRuntimeOperations) carrier.hostRegistry.register(operation, async body => {
        const command = openCodeRuntimeCommandSchema.parse(await carrier.hostChannel.decodeBody(body));
        expect(command.serviceIncarnation).toBe(incarnation);
        expect(command.controllerEpoch).toBe(status.controllerEpoch);
        commands.push(command.action);
        let value: unknown;
        if (command.action === "ensure") {
          ensures();
          if (deferred) await initialStartup;
          present = true; value = info;
        } else if (["lookup", "lookup_recovery", "lookup_retained", "info"].includes(command.action)) value = present ? info : null;
        else if (command.action === "inspect") value = { state: "idle", incarnation: info.runtimeId, revision: info.runtimeId, blockers: [], retainedThreadIds: [] };
        else if (command.action === "assert_current") value = { ok: true };
        else throw new Error(`Unexpected provider operation: ${command.action}`);
        return carrier.hostChannel.encodeBody({ status: "ok", value });
      });
      await carrier.start();
      return { carrier, status, lease: () => ({ session: { runtimeChannel: carrier.mainChannel, closed: carrier.mainTransport.closed,
        negotiatedCapabilities: carrier.hostRegistry.capabilities(), close: async () => {} },
        serviceStatus: status, carrierGeneration: 1, release() {} }) };
    }
    const peers: Awaited<ReturnType<typeof createPeer>>[] = [];
    try {
      let current = await createPeer("first-service", true); peers.push(current);
      vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockImplementation(async () => current.status);
      vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockImplementation(async () => current.status);
      const acquire = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation").mockImplementation(async () => current.lease());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireRecovery").mockImplementation(async () => current.lease());
      vi.spyOn(SidecarRuntimeOwner.prototype, "acquireExisting").mockImplementation(async () => current.lease());
      const stop = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService");
      const reserve = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, "reserveStartup");
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await vi.waitFor(() => expect(ensures).toHaveBeenCalledOnce());
      const collection = reserve.mock.contexts.at(-1) as PrincipalBackendRuntimeCollection;
      expect(collection.runtimes.has(backendId)).toBe(false);
      expect(acquire).toHaveBeenCalledOnce();
      release();
      await vi.waitFor(() => expect(collection.runtimes.get(backendId)).toBe(created[0]));
      const first = created[0]!, close = vi.spyOn(first, "close");
      const observe = () => service.impact(scope, { resourceKind: "environment", resourceId: environmentId,
        action: "restart", expectedRevision: service.repository.get(scope).revision });
      const reconcile = async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        await observe();
      };
      await reconcile();
      expect(created).toHaveLength(1);
      expect(close).not.toHaveBeenCalled();
      const original = current;
      current = await createPeer("replacement-service"); peers.push(current);
      await original.carrier.close();
      // Observe the replacement identity before maintenance decides whether to retire the original module.
      await observe();
      await reconcile();
      await vi.waitFor(() => {
        expect(created).toHaveLength(2);
        expect(collection.runtimes.get(backendId)).toBe(created[1]);
      });
      expect(ensures).toHaveBeenCalledTimes(2);
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
      await reconcile();
      expect(created).toHaveLength(2);
      expect(commands).not.toContain("mutate");
      expect(commands).not.toContain("stop");
      expect(stop).not.toHaveBeenCalled();
    } finally {
      release(); vi.restoreAllMocks();
      await application?.close(); application = undefined;
      for (const peer of peers) await peer.carrier.close();
    }
  }, 15_000);

  it("keeps the environment owner and backend when only the next connection's compression changes", async () => {
    directory = await mkdtemp(path.join(tmpdir(), "sedes-compression-reconcile-"));
    await writeFile(path.join(directory, "server.json"), JSON.stringify({ schemaVersion: 11, packagedClients: [] }));
    writeFreshStateDatabase(directory);
    const { service, scope } = await openApplication();
    const snapshot = await service.get(scope);
    const environmentId = randomUUID();
    const originalFactory = environmentRuntime.createExecutionEnvironmentRuntime;
    let captured: environmentRuntime.ExecutionEnvironmentRuntimeInput | undefined;
    let runtime: environmentRuntime.ExecutionEnvironmentRuntime | undefined;
    let creations = 0;
    vi.spyOn(environmentRuntime, "createExecutionEnvironmentRuntime").mockImplementation(async input => {
      const result = await originalFactory(input);
      if (input.configured.id === environmentId) { captured = input; runtime = result; creations++; }
      return result;
    });
    vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(undefined);
    vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockRejectedValue(new Error("unexpected_sidecar_connect"));
    const apply = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, "apply");
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Compression host", hostAlias: "compression-host",
      connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "sidecar", enabledCapabilities: ["workspace_tools", "workspace_context"] } });
    configuration.backends.push({ id: "compression-pi", kind: "pi", label: "Remote workspace Pi", enabled: true, modelPolicy: { type: "catalog" } });
    configuration.targets.push({ id: "compression-pi-target", kind: "pi_sdk", label: "Remote workspace Pi", enabled: true,
      backendInstanceId: "compression-pi", executionEnvironmentId: environmentId });
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await vi.waitFor(() => expect(apply.mock.contexts.some(collection => (collection as PrincipalBackendRuntimeCollection).runtimes.has("compression-pi"))).toBe(true));
    expect(creations).toBe(1);
    const collection = apply.mock.contexts[0] as PrincipalBackendRuntimeCollection;
    const backend = collection.runtimes.get("compression-pi");
    expect(backend).toBeDefined();
    const initial = await service.get(scope);
    const initialBackend = initial.runtimes.find(item => item.resourceId === "compression-pi");
    const close = vi.spyOn(runtime!, "close");
    const remove = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, "remove");
    const policy = captured!.connectionCompression;
    expect(policy()).toBe(true);
    for (const connectionCompression of [false, true]) {
      const remote = configuration.executionEnvironments.find(item => item.id === environmentId)!;
      if (remote.kind !== "ssh") throw new Error("Expected SSH fixture");
      remote.connectionCompression = connectionCompression;
      const before = await service.get(scope);
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: before.revision, configuration });
      const after = await service.get(scope);
      expect(after.revision).toBe(before.revision + 1);
      expect(after.runtimes.find(item => item.resourceId === environmentId)?.effects).toContainEqual(
        expect.objectContaining({ component: "connection_compression", state: "next_attachment", desiredRevision: after.revision }));
      expect(after.runtimes.find(item => item.resourceId === "compression-pi")).toEqual(initialBackend);
      expect(policy()).toBe(connectionCompression);
      expect(creations).toBe(1);
      expect(collection.runtimes.get("compression-pi")).toBe(backend);
      expect(close).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    }
    configuration.executionEnvironments.find(item => item.id === environmentId)!.workspaceRoots.push("/additional-root");
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration });
    expect(creations).toBe(1);
    expect(close).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect((await service.get(scope)).runtimes.find(item => item.resourceId === environmentId)?.effects).toContainEqual(
      expect.objectContaining({ component: "host_policy", subjectLabel: "/additional-root", state: "awaiting_host" }));
  });

  it("recovers ended and Sedes-owned Pi SDK turn actions after restarting main without an accepted submission record", async () => {
    const { service, scope, environmentId } = await fixture();
    const database = service.repository.database;
    const now = Date.now();
    const cwd = await realpath(directory!);
    const sessions = path.join(cwd, "external-pi-sessions");
    await mkdir(sessions);
    const backendInstanceId = "idle-pi";
    const backendTurnId = "parked-user";
    const inventory = new InventoryRepository(database, (_scope, threadId) =>
      applicationTurnIdForBackendTurn({ backendInstanceId, sourceApplicationThreadId: threadId, backendTurnId }));
    const root = new ConfigurationProjection(database, {}).hostPolicy(scope, environmentId)!.snapshot.roots[0]!;
    const workspace = inventory.upsertWorkspace(scope, { environmentId, canonicalPath: cwd, authorityRootId: root.id,
      displayName: "External Pi sessions", project: { kind: "new", name: "External Pi" }, available: true,
      trustState: "trusted", environmentConfigurationRevision: root.generation, now });
    const profile = database.prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND template_id = ?")
      .get(scope.tenantId, scope.principalId, "idle-pi-target") as { id: string };
    const bindings = new ConversationBindingRepository(database);
    const pi = new PiConversationRepository(database);
    const installationKey = await loadOrCreateToolProvenanceKey(cwd);
    const seed = async (evidence: "answered" | "superseded" | "failed" | "interrupted" | "user only" | "other turn" | "signed root" | "wrong session", settle = false) => {
      const sessionId = randomUUID(), sessionFile = path.join(sessions, `${sessionId}.jsonl`);
      const userId = evidence === "other turn" ? "other-user" : backendTurnId;
      const timestamp = new Date(now).toISOString();
      const text = "Review the result";
      const marker = evidence === "signed root" || evidence === "wrong session" ? createPiSubmissionMarker({
        applicationOperationId: randomUUID(), reconciliationToken: randomUUID(), mutationId: randomUUID(), mode: "submit",
        text, contextExcerpts: [], taskContexts: [], attachments: [],
      }) : undefined;
      const entries = [
        { type: "session", version: 3, id: sessionId, cwd, timestamp },
        ...(marker ? [{ type: "custom", id: "intent", parentId: null, timestamp, customType: piSubmissionMarkerType, data: marker }] : []),
        { type: "message", id: userId, parentId: marker ? "intent" : null, timestamp, message: { role: "user", content: text, timestamp: now } },
        ...(marker ? [{
          type: "custom", id: "attestation", parentId: userId, timestamp, customType: piSubmissionAttestationType,
          data: createPiSubmissionAttestation({
            applicationOperationId: marker.applicationOperationId, requestFingerprint: marker.requestFingerprint, userEntryId: userId,
          }, { conversationId: evidence === "wrong session" ? randomUUID() : sessionId, installationKey }),
        }] : []),
        ...(evidence === "answered" || evidence === "superseded" || evidence === "other turn" || evidence === "failed" || evidence === "interrupted" ? [
          { type: "message", id: "answer", parentId: userId, timestamp, message: {
            role: "assistant", content: [{ type: "text", text: "Review finished." }], stopReason: evidence === "failed" ? "error" : evidence === "interrupted" ? "aborted" : "stop", timestamp: now,
          } },
        ] : []),
        // Move the answered turn outside the SDK's ten-turn snapshot. Recovery
        // must locate the original turn by its application identity.
        ...(evidence === "superseded" ? Array.from({ length: 12 }, (_, index) => ({
          type: "message", id: `later-${index}`, parentId: index ? `later-${index - 1}` : "answer", timestamp,
          message: { role: "user", content: "Later work", timestamp: now },
        })) : []),
      ];
      await writeFile(sessionFile, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
      const { id } = bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: profile.id, title: evidence, now });
      bindings.bindDiscoveredConversation(scope, id, { backendConversationId: sessionId, now });
      pi.saveBindingDetails(scope, id, { backendConversationId: sessionId, opaqueBindingDetail: serializePiBindingDetail(sessionId, sessionFile), nativeSessionPath: sessionFile });
      inventory.transitionInventory(scope, id, {
        change: { action: settle ? "settle" : "park" },
        mutationId: randomUUID(), expectedRevision: inventory.getInventory(scope, id).inventoryRevision, now,
      });
      return id;
    };
    const superseded = await seed("superseded", true);
    const answered = await seed("answered"), pending = await seed("user only"), other = await seed("other turn");
    const signed = await seed("signed root", true), wrongSession = await seed("wrong session");
    const selfSuccess = await seed("answered", true), selfFailure = await seed("failed", true), selfInterrupted = await seed("interrupted", true);
    expect(database.prepare("SELECT count(*) AS count FROM submission_completion_observations").get()).toEqual({ count: 0 });
    await application!.close();
    application = undefined;

    const recover = vi.spyOn(turnActionRecovery, "recoverTurnActions");
    const attach = vi.spyOn(PiConversationBackendDriver.prototype, "attach");
    const restarted = await openApplication(sessions);
    await vi.waitFor(() => expect(recover.mock.calls.some(([pass]) => pass.backendInstanceId === backendInstanceId)).toBe(true));
    const pass = recover.mock.calls.findIndex(([input]) => input.backendInstanceId === backendInstanceId);
    expect(await recover.mock.results[pass]!.value).toBe(true);
    const recovered = new InventoryRepository(restarted.service.repository.database);
    for (const id of [signed, selfFailure, selfInterrupted]) expect(recovered.getInventory(scope, id)).toMatchObject({
      inventoryState: "active", turnActionNotice: expect.stringContaining("Settle canceled"),
    });
    for (const id of [pending, other, wrongSession]) expect(recovered.getInventory(scope, id)).toMatchObject({
      inventoryState: "active", pendingAction: "park",
    });
    expect(recovered.getInventory(scope, superseded)).toMatchObject({
      inventoryState: "active", turnActionNotice: "Settle canceled · newer work",
    });
    expect(recovered.getInventory(scope, answered).inventoryState).toBe("parked");
    expect(recovered.getInventory(scope, selfSuccess).inventoryState).toBe("settled");
    expect(restarted.service.repository.database.prepare(
      "SELECT inventory_turn_id AS target, turn_action AS action FROM thread_principal_state WHERE thread_id = ?",
    ).get(selfSuccess)).toEqual({ target: null, action: null });
    expect(attach).not.toHaveBeenCalled();
  }, 15_000);

  it("opens unresolved recent submissions in the background once main serves requests", async () => {
    const { service, scope, environmentId } = await fixture();
    const database = service.repository.database;
    const now = Date.now();
    const workspace = new InventoryRepository(database).upsertWorkspace(scope, { environmentId, canonicalPath: directory!,
      displayName: "Recovery", project: { kind: "new", name: "Recovery" }, available: true, trustState: "trusted", environmentConfigurationRevision: 1, now });
    const profile = (templateId: string) => (database.prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND template_id = ?")
      .get(scope.tenantId, scope.principalId, templateId) as { id: string }).id;
    const bindings = new ConversationBindingRepository(database);
    const completions = new SubmissionCompletionRepository(database);
    const unresolved = (templateId: string, title: string, acceptedAt: number) => {
      const thread = bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: profile(templateId), title, now });
      bindings.bindDiscoveredConversation(scope, thread.id, { backendConversationId: `native-${title}`, now });
      completions.recordAccepted(scope, thread.id, { operationId: `${title}-operation`, acceptedAt, backendCorrelation: `${title}-operation` });
      return thread.id;
    };
    const recent = unresolved("busy-claude-target", "recent", now - 60_000);
    const broken = unresolved("busy-claude-target", "broken", now - 120_000);
    const expired = unresolved("busy-claude-target", "expired", now - 25 * 60 * 60 * 1000);
    // Pi SDK history cannot tell a restart-cut turn from a completed one.
    const piThread = unresolved("idle-pi-target", "pi", now - 60_000);
    await application!.close();
    application = undefined;

    const events: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (String(chunk).startsWith("Sedes listening")) events.push("listening");
      return (write as (...values: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
    const list = SubmissionCompletionRepository.prototype.listUnresolvedSubmissionThreads;
    const listed = vi.spyOn(SubmissionCompletionRepository.prototype, "listUnresolvedSubmissionThreads")
      .mockImplementation(function(this: SubmissionCompletionRepository, ...args) {
        events.push(`list:${args[1].backendInstanceId}`);
        return list.apply(this, args);
      });
    const releases: (() => void)[] = [];
    const attach = vi.spyOn(retainedWork, "attachRetainedThreads").mockImplementation(input => new Promise(resolve => {
      events.push(`attach:${input.threadIds.join(",")}`);
      releases.push(() => resolve(attach.mock.calls.length === 1
        // The provider connection can still be coming up: a retryable
        // unavailability is retried, while a permanent failure is not.
        ? { complete: true, attachedThreadIds: [], failures: [
          { threadId: recent, error: new DomainError("runtime_unavailable", "The target is no longer available.", true) },
          { threadId: broken, error: new Error("thread_history_unreadable") },
        ] }
        : { complete: true, attachedThreadIds: [...input.threadIds], failures: [] }));
    }));
    try {
      // Startup returns and serves requests while the attachment is still held.
      await openApplication();
      await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
      expect(attach.mock.calls[0]![0].threadIds).toEqual([recent, broken]);
      expect(events.indexOf("listening")).toBeGreaterThanOrEqual(0);
      expect(events.findIndex(event => event.startsWith("list:"))).toBeGreaterThan(events.indexOf("listening"));
      expect(listed.mock.calls.map(([, input]) => input.backendInstanceId)).not.toContain("idle-pi");
      expect(attach.mock.calls.flatMap(([input]) => input.threadIds)).not.toContain(piThread);
      expect(attach.mock.calls.flatMap(([input]) => input.threadIds)).not.toContain(expired);
      releases.shift()!();
      await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(attach.mock.calls[1]![0].threadIds).toEqual([recent]);
      releases.shift()!();
      // Neither an opened nor a permanently failed thread is reopened.
      const passes = listed.mock.calls.length;
      await new Promise<void>(resolve => setTimeout(resolve, 1_500));
      expect(listed.mock.calls.length).toBe(passes);
      expect(attach).toHaveBeenCalledTimes(2);
    } finally { for (const release of releases) release(); }
  }, 30_000);

  it("opens provider-retained work before unresolved submission candidates on the same module", async () => {
    const modules: BackendModuleRuntime[] = [];
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== "busy-claude") return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => { const runtime = create(context); modules.push(runtime); return runtime; };
      return prepared;
    }));
    const releases: (() => void)[] = [];
    const attach = vi.spyOn(retainedWork, "attachRetainedThreads").mockImplementation(input => new Promise(resolve => {
      releases.push(() => resolve({ complete: true, attachedThreadIds: [...input.threadIds], failures: [] }));
    }));
    try {
      const { service, scope, environmentId } = await fixture();
      // Seed after the startup sweep so one inspection triggers both passes.
      const database = service.repository.database;
      const now = Date.now();
      const workspace = new InventoryRepository(database).upsertWorkspace(scope, { environmentId, canonicalPath: directory!,
        displayName: "Priority", project: { kind: "new", name: "Priority" }, available: true, trustState: "trusted", environmentConfigurationRevision: 1, now });
      const connection = database.prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND template_id = ?")
        .get(scope.tenantId, scope.principalId, "busy-claude-target") as { id: string };
      const bindings = new ConversationBindingRepository(database);
      const candidate = bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: connection.id, title: "Candidate", now }).id;
      bindings.bindDiscoveredConversation(scope, candidate, { backendConversationId: "native-candidate", now });
      new SubmissionCompletionRepository(database).recordAccepted(scope, candidate, { operationId: "candidate", acceptedAt: now, backendCorrelation: "candidate" });
      Object.defineProperty(modules.at(-1)!, "administration", { value: {
        inspect: async () => ({ state: "idle", incarnation: "claude-module", revision: "claude-module", blockers: [], retainedThreadIds: ["retained-thread"] }),
        stop: async () => undefined, restart: async () => undefined,
      } });
      await service.impact(scope, { resourceKind: "backend", resourceId: "busy-claude", action: "stop", expectedRevision: (await service.get(scope)).revision });
      await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
      expect(attach.mock.calls[0]![0].threadIds).toEqual(["retained-thread"]);
      // The recovery candidate cannot take a runtime slot first.
      await new Promise<void>(resolve => setTimeout(resolve, 200));
      expect(attach).toHaveBeenCalledOnce();
      releases.shift()!();
      await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
      expect(attach.mock.calls[1]![0].threadIds).toEqual([candidate]);
    } finally { for (const release of releases) release(); }
  }, 30_000);

  it("inspects provider-retained work before startup recovery opens candidates", async () => {
    let installOnCreate = false;
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== "busy-claude") return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => {
        const runtime = create(context);
        if (installOnCreate) Object.defineProperty(runtime, "administration", { value: {
          inspect: async () => ({ state: "active", incarnation: "claude-module", revision: "claude-module", blockers: [], retainedThreadIds: ["retained-thread"] }),
          stop: async () => undefined, restart: async () => undefined,
        } });
        return runtime;
      };
      return prepared;
    }));
    const { service, scope, environmentId } = await fixture();
    const database = service.repository.database;
    const now = Date.now();
    const workspace = new InventoryRepository(database).upsertWorkspace(scope, { environmentId, canonicalPath: directory!,
      displayName: "Startup priority", project: { kind: "new", name: "Startup priority" }, available: true, trustState: "trusted", environmentConfigurationRevision: 1, now });
    const connection = database.prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND template_id = ?")
      .get(scope.tenantId, scope.principalId, "busy-claude-target") as { id: string };
    const bindings = new ConversationBindingRepository(database);
    const candidate = bindings.createUnboundThread(scope, { workspaceId: workspace.id, connectionProfileId: connection.id, title: "Candidate", now }).id;
    bindings.bindDiscoveredConversation(scope, candidate, { backendConversationId: "native-candidate", now });
    new SubmissionCompletionRepository(database).recordAccepted(scope, candidate, { operationId: "candidate", acceptedAt: now, backendCorrelation: "candidate" });
    await application!.close();
    application = undefined;

    installOnCreate = true;
    const releases: (() => void)[] = [];
    const attach = vi.spyOn(retainedWork, "attachRetainedThreads").mockImplementation(input => new Promise(resolve => {
      releases.push(() => resolve({ complete: true, attachedThreadIds: [...input.threadIds], failures: [] }));
    }));
    try {
      await openApplication();
      await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
      expect(attach.mock.calls[0]![0].threadIds).toEqual(["retained-thread"]);
      // The recovery candidate cannot take a runtime slot before retained work.
      await new Promise<void>(resolve => setTimeout(resolve, 200));
      expect(attach).toHaveBeenCalledOnce();
      releases.shift()!();
      await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
      expect(attach.mock.calls[1]![0].threadIds).toEqual([candidate]);
    } finally { for (const release of releases) release(); }
  }, 30_000);

  it("attaches a replacement module's retained work before the old pass settles", async () => {
    const modules: BackendModuleRuntime[] = [];
    const installAdministration = (runtime: BackendModuleRuntime) => {
      const incarnation = `retained-module-${modules.indexOf(runtime)}`;
      Object.defineProperty(runtime, "administration", { value: {
        inspect: async () => ({ state: "idle", incarnation, revision: incarnation, blockers: [], retainedThreadIds: ["retained-thread"] }),
        stop: async () => undefined, restart: async () => undefined,
      } });
    };
    let installOnCreate = false;
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== "idle-pi") return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => {
        const runtime = create(context); modules.push(runtime);
        if (installOnCreate) installAdministration(runtime);
        return runtime;
      };
      return prepared;
    }));
    const releases: (() => void)[] = [];
    const attach = vi.spyOn(retainedWork, "attachRetainedThreads").mockImplementation(() => new Promise(resolve => {
      releases.push(() => resolve({ complete: false, attachedThreadIds: [], failures: [] }));
    }));
    try {
      const { service, scope } = await fixture();
      installOnCreate = true; installAdministration(modules[0]!);
      const impact = async (action: "start" | "stop") => service.impact(scope, {
        resourceKind: "backend", resourceId: "idle-pi", action, expectedRevision: (await service.get(scope)).revision,
      });
      const apply = async (action: "start" | "stop") => {
        const preview = await impact(action);
        return service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "idle-pi", action,
          expectedRevision: (await service.get(scope)).revision, expectedIncarnation: preview.incarnation, impactToken: preview.token });
      };
      expect((await apply("stop")).state).toBe("applied");
      await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
      expect((await apply("start")).state).toBe("applied");
      expect(modules).toHaveLength(2);
      await impact("stop");
      // The replacement can attach without waiting for old hydration.
      await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
      releases[0]!();
      // Let the old admission/finalizer finish, then inspect the replacement
      // again while its own pass is still held. No duplicate is admitted.
      await new Promise<void>(resolve => setImmediate(resolve));
      await impact("stop");
      expect(attach).toHaveBeenCalledTimes(2);
    } finally { for (const release of releases) release(); }
  });

  it("keeps unrelated saves and lifecycle commands available during provider startup", async () => {
    const { service, scope, snapshot, environmentId } = await fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let startupSignal: AbortSignal | undefined;
    const start = vi.fn(async (signal?: AbortSignal) => { startupSignal = signal; await held; });
    installOpenCodeFixture(path.join(directory!, "background-opencode.db"), start);
    try {
      const configuration = structuredClone(snapshot.configuration);
      addBackgroundOpenCode(configuration, environmentId);
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode"))
        .toMatchObject({ applyState: "pending", connectionState: "reconciling", effectiveRevision: null });
      configuration.backends.find(backend => backend.id === "idle-pi")!.label = "Unrelated edit";
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration });
      const impact = await service.impact(scope, { resourceKind: "backend", resourceId: "idle-pi", action: "stop",
        expectedRevision: (await service.get(scope)).revision });
      const stopped = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "idle-pi", action: "stop",
        expectedRevision: impact.configurationRevision, expectedIncarnation: impact.incarnation, impactToken: impact.token });
      expect(stopped.state).toBe("applied");
      expect(startupSignal?.aborted).toBe(false);
      expect(start).toHaveBeenCalledOnce();
      release();
      await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode"))
        .toMatchObject({ applyState: "applied", connectionState: "connected" }));
    } finally { release(); }
  });

  it("cancels a superseded startup and publishes only the current configuration", async () => {
    const { service, scope, snapshot, environmentId } = await fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const signals: AbortSignal[] = [];
    const start = vi.fn(async (signal?: AbortSignal) => { signals.push(signal!); if (signals.length === 1) await held; });
    installOpenCodeFixture(path.join(directory!, "background-opencode.db"), start);
    try {
      const configuration = structuredClone(snapshot.configuration);
      addBackgroundOpenCode(configuration, environmentId);
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      configuration.backends.find(backend => backend.id === "background-opencode")!.environmentVariables = {
        startup: { FIXTURE_REVISION: { kind: "literal", value: "second" } }, execution: {},
      };
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration });
      expect(signals[0]!.aborted).toBe(true);
      const pending = (await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode")!;
      expect(pending).toMatchObject({ applyState: "pending", effectiveRevision: null });
      release();
      await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode"))
        .toMatchObject({ applyState: "applied", effectiveRevision: pending.desiredRevision }));
      expect(start).toHaveBeenCalledTimes(2);
      expect(signals[1]!.aborted).toBe(false);
    } finally { release(); }
  });

  it.each(["backend", "environment"] as const)("keeps a pending %s definition when cancellation cannot prove cleanup", async resource => {
    const { service, scope, snapshot, environmentId } = await fixture();
    let cleanupPending = true;
    const start = vi.fn(async (signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
      const abort = () => reject(signal?.reason ?? new Error("fixture_cancelled"));
      if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    }));
    installOpenCodeFixture(path.join(directory!, "background-opencode.db"), start,
      async () => { if (cleanupPending) throw new OpenCodeRuntimeError("opencode_owned_cleanup_unproved"); });
    try {
      const configuration = structuredClone(snapshot.configuration);
      const backgroundEnvironmentId = environmentId;
      addBackgroundOpenCode(configuration, backgroundEnvironmentId);
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      if (resource === "backend") {
        configuration.backends = configuration.backends.filter(backend => backend.id !== "background-opencode");
        configuration.targets = configuration.targets.filter(target => target.backendInstanceId !== "background-opencode");
      } else {
        const replacementEnvironmentId = randomUUID();
        configuration.executionEnvironments = [{ id: replacementEnvironmentId, kind: "ssh", label: "Replacement host",
          hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "sidecar", enabledCapabilities: ["workspace_tools", "workspace_context"] } }];
        configuration.targets = configuration.targets.map(target => ({ ...target, executionEnvironmentId: replacementEnvironmentId }));
      }
      await expect(service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration }))
        .rejects.toThrow(resource === "backend" ? "Backend shutdown could not be confirmed" : "Execution host shutdown could not be confirmed");
      expect((await service.get(scope)).configuration.backends.some(backend => backend.id === "background-opencode")).toBe(true);
      expect((await service.get(scope)).configuration.executionEnvironments.some(host => host.id === backgroundEnvironmentId)).toBe(true);
      await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode")?.lastError)
        .toContain("Use backend Stop to retry cleanup before using Start"));
      // Once the in-flight attempt has settled, the retained collection entry
      // still owns its original host and must keep both definitions available.
      await expect(service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration }))
        .rejects.toThrow(resource === "backend" ? "Backend shutdown could not be confirmed" : "Execution host shutdown could not be confirmed");
      expect((await service.get(scope)).configuration.executionEnvironments.some(host => host.id === backgroundEnvironmentId)).toBe(true);
    } finally { cleanupPending = false; }
  });

  it.each(["opencode_executable_unavailable", "opencode_owned_cleanup_unproved"])("backs off %s startup failures while permitting initial attachment and explicit retries after proved cleanup", async code => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot, environmentId } = await fixture();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let unavailable = true;
    const start = vi.fn(async () => { if (unavailable) throw new OpenCodeRuntimeError(code); });
    installOpenCodeFixture(path.join(directory!, "background-opencode.db"), start);
    const configuration = structuredClone(snapshot.configuration);
    addBackgroundOpenCode(configuration, environmentId);
    const save = async () => service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration });
    await save();
    await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode")?.applyState).toBe("unavailable"));
    expect(start).toHaveBeenCalledOnce();
    if (code === "opencode_owned_cleanup_unproved") {
      expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode"))
        .toMatchObject({ connectionState: "unknown", lastError: expect.stringContaining("cleanup of its local owned resources completed") });
    }
    // A retained main-side observation is not authority to block initial
    // attachment when this collection has no published runtime to replace.
    const database = service.repository.database;
    const workspace = new InventoryRepository(database).upsertWorkspace(scope, { environmentId, canonicalPath: directory!,
      displayName: "Retained", project: { kind: "new", name: "Retained" }, available: true, trustState: "trusted", environmentConfigurationRevision: 1, now });
    const connection = database.prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND template_id = ?")
      .get(scope.tenantId, scope.principalId, "background-opencode-target") as { id: string };
    const thread = new ConversationBindingRepository(database).createUnboundThread(scope, { workspaceId: workspace.id,
      connectionProfileId: connection.id, title: "Retained", now });
    const capture = ThreadRuntimeCoordinator.prototype.captureLoadedRuntime;
    vi.spyOn(ThreadRuntimeCoordinator.prototype, "captureLoadedRuntime").mockImplementation(function(this: ThreadRuntimeCoordinator, candidate, id) {
      return id === thread.id ? Promise.resolve({ kind: "conversation_runtime", threadId: id, generation: "retained", runState: "starting" })
        : capture.call(this, candidate, id);
    });
    for (const label of ["Edit one", "Edit two"]) {
      configuration.backends.find(backend => backend.id === "idle-pi")!.label = label;
      await save();
    }
    expect(start).toHaveBeenCalledOnce();
    now += 5_000;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "background-opencode")?.applyState).toBe("unavailable"));
    unavailable = false;
    const impact = await service.impact(scope, { resourceKind: "backend", resourceId: "background-opencode", action: "start",
      expectedRevision: (await service.get(scope)).revision });
    const result = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "background-opencode", action: "start",
      expectedRevision: impact.configurationRevision, expectedIncarnation: impact.incarnation, impactToken: impact.token });
    expect(result).toMatchObject({ state: "applied", runtime: { applyState: "applied", connectionState: "connected" } });
    expect(start).toHaveBeenCalledTimes(3);
  });

  it.each(["connect", "start"] as const)("retries a repaired failed backend immediately on explicit %s", async action => {
    const { service, scope, snapshot, environmentId } = await fixture();
    let fenced = true;
    const start = vi.fn(async () => { if (fenced) throw new OpenCodeRuntimeError("opencode_runtime_owner_already_owned"); });
    installOpenCodeFixture(path.join(directory!, "observed-opencode.db"), start);
    const configuration = structuredClone(snapshot.configuration);
    configuration.backends.push({ id: "repair-opencode", kind: "opencode", label: "Repair", enabled: true, modelPolicy: { type: "catalog" },
      moduleConfiguration: { connection: { ownership: "owned", channel: { type: "process_stdio" } } } });
    configuration.targets.push({ id: "repair-opencode-target", kind: "opencode_http", backendInstanceId: "repair-opencode",
      executionEnvironmentId: environmentId, label: "Repair", enabled: true,
      moduleConfiguration: { defaults: { model: { type: "catalogDefault" }, variant: { type: "modelDefault" } } } });
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    const current = () => service.get(scope);
    await vi.waitFor(async () => expect((await current()).runtimes.find(runtime => runtime.resourceId === "repair-opencode"))
      .toMatchObject({ applyState: "unavailable", connectionState: "recovery_required" }));
    const retry = async () => {
      const impact = await service.impact(scope, { resourceKind: "backend", resourceId: "repair-opencode", action,
        expectedRevision: (await current()).revision });
      return service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "repair-opencode", action,
        expectedRevision: impact.configurationRevision, expectedIncarnation: impact.incarnation, impactToken: impact.token });
    };
    const failedStarts = start.mock.calls.length;
    expect((await retry()).state).toBe("unavailable");
    expect(start.mock.calls.length).toBeGreaterThan(failedStarts);
    fenced = false;
    const repairedStarts = start.mock.calls.length;
    const result = await retry();
    expect(result).toMatchObject({ state: "applied", runtime: { applyState: "applied", connectionState: "connected", lastError: null } });
    expect(start.mock.calls.length).toBeGreaterThan(repairedStarts);
    expect(result.runtime.effectiveRevision).toBe(result.runtime.desiredRevision);
  });

  it("allows Stop for a published backend whose health reports unproved cleanup", async () => {
    const { service, scope, snapshot, environmentId } = await fixture();
    let cleanupRequired = false;
    const created = installOpenCodeFixture(path.join(directory!, "published-cleanup.db"), async () => {
      if (cleanupRequired) throw new OpenCodeRuntimeError("opencode_owned_cleanup_unproved");
    });
    const configuration = structuredClone(snapshot.configuration);
    addBackgroundOpenCode(configuration, environmentId);
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(item => item.resourceId === "background-opencode"))
      .toMatchObject({ connectionState: "connected", applyState: "applied" }));
    cleanupRequired = true;
    expect(await created[0]!.runtime.driverFactory.create(created[0]!.context.connections[0]!).health()).toMatchObject({ available: false });
    expect((await service.get(scope)).runtimes.find(item => item.resourceId === "background-opencode"))
      .toMatchObject({ connectionState: "recovery_required", lastError: expect.stringContaining("Use backend Stop") });
    for (const action of ["connect", "start", "stop"] as const) {
      const impact = await service.impact(scope, { resourceKind: "backend", resourceId: "background-opencode", action,
        expectedRevision: (await service.get(scope)).revision });
      const result = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "background-opencode", action,
        expectedRevision: impact.configurationRevision, expectedIncarnation: impact.incarnation, impactToken: impact.token });
      expect(result).toMatchObject(action === "stop" ? { state: "applied", runtime: { connectionState: "stopped" } } :
        { state: "unavailable", runtime: { connectionState: "recovery_required" } });
    }
  });

  it("retries remote native cleanup with Stop after the failed main runtime has closed", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Cleanup host", hostAlias: "test-target",
      connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    addBackgroundOpenCode(configuration, environmentId);
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "retained-service", buildId: "test-build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: true, attachmentMode: "recovery", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [], resourcesFingerprint: "b".repeat(64) };
    const inspectService = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    const acquire = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation")
      .mockRejectedValue(new OpenCodeRuntimeError("opencode_owned_cleanup_unproved"));
    let stopped = false;
    const stop = vi.fn(async () => { stopped = true; });
    const control = { inspect: async () => ({ state: "active" as const, incarnation: "retained-provider", revision: "retained-revision", blockers: ["cleanup_unproven" as const] }),
      stop, restart: stop };
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId === "background-opencode") prepared.recoverAdministration = async () => stopped ? undefined : control;
      return prepared;
    }));
    const reserve = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, "reserveStartup");
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(item => item.resourceId === "background-opencode"))
      .toMatchObject({ connectionState: "recovery_required", lastError: expect.stringContaining("Use backend Stop") }));
    const collection = reserve.mock.contexts[0] as PrincipalBackendRuntimeCollection;
    expect(collection.failures.get("background-opencode")).toMatchObject({ cleanupPending: false });
    const lifecycle = async (action: "start" | "stop") => {
      const impact = await service.impact(scope, { resourceKind: "backend", resourceId: "background-opencode", action,
        expectedRevision: (await service.get(scope)).revision });
      return service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "background-opencode", action,
        expectedRevision: impact.configurationRevision, expectedIncarnation: impact.incarnation, impactToken: impact.token });
    };
    const starts = acquire.mock.calls.length;
    expect((await lifecycle("start")).state).toBe("unavailable");
    expect(acquire).toHaveBeenCalledTimes(starts);
    inspectService.mockRejectedValue(new Error("fixture_host_unreachable"));
    expect((await lifecycle("stop")).state).toBe("unavailable");
    expect(stop).not.toHaveBeenCalled();
    inspectService.mockResolvedValue(status);
    expect(await lifecycle("stop")).toMatchObject({ state: "applied", runtime: { connectionState: "stopped" } });
    expect(stop).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledTimes(starts);
  });

  it("keeps explicit backend retry blocked while startup cleanup remains unproved", async () => {
    const { service, scope, snapshot, environmentId } = await fixture();
    let cleanupPending = true;
    let fenced = true;
    const start = vi.fn(async () => { if (fenced) throw new OpenCodeRuntimeError("opencode_runtime_owner_already_owned"); });
    installOpenCodeFixture(path.join(directory!, "observed-opencode.db"), start,
      async () => { if (cleanupPending) throw new OpenCodeRuntimeError("opencode_owned_cleanup_unproved"); });
    try {
      const configuration = structuredClone(snapshot.configuration);
      configuration.backends.push({ id: "repair-opencode", kind: "opencode", label: "Repair", enabled: true, modelPolicy: { type: "catalog" },
        moduleConfiguration: { connection: { ownership: "owned", channel: { type: "process_stdio" } } } });
      configuration.targets.push({ id: "repair-opencode-target", kind: "opencode_http", backendInstanceId: "repair-opencode",
        executionEnvironmentId: environmentId, label: "Repair", enabled: true,
        moduleConfiguration: { defaults: { model: { type: "catalogDefault" }, variant: { type: "modelDefault" } } } });
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "repair-opencode"))
        .toMatchObject({ connectionState: "recovery_required", lastError: expect.stringContaining("Use backend Stop to retry cleanup before using Start") }));
      configuration.backends.find(backend => backend.id === "idle-pi")!.label = "Unrelated cleanup edit";
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration });
      expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "repair-opencode")?.lastError)
        .toContain("Use backend Stop to retry cleanup before using Start");
      const failedStarts = start.mock.calls.length;
      expect(failedStarts).toBeGreaterThan(0);
      const impact = await service.impact(scope, { resourceKind: "backend", resourceId: "repair-opencode", action: "connect",
        expectedRevision: (await service.get(scope)).revision });
      const result = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "repair-opencode", action: "connect",
        expectedRevision: impact.configurationRevision, expectedIncarnation: impact.incarnation, impactToken: impact.token });
      expect(result).toMatchObject({ state: "unavailable", runtime: { applyState: "unavailable", connectionState: "recovery_required" } });
      expect(start).toHaveBeenCalledTimes(failedStarts);
      cleanupPending = false;
      fenced = false;
      for (const action of ["stop", "start"] as const) {
        const retryImpact = await service.impact(scope, { resourceKind: "backend", resourceId: "repair-opencode", action,
          expectedRevision: (await service.get(scope)).revision });
        const retry = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: "repair-opencode", action,
          expectedRevision: retryImpact.configurationRevision, expectedIncarnation: retryImpact.incarnation, impactToken: retryImpact.token });
        expect(retry.state).toBe("applied");
      }
      expect(start.mock.calls.length).toBeGreaterThan(failedStarts);
    } finally { cleanupPending = false; }
  });

  it.each(["pi", "claude", "codex", "opencode"])("restarts %s after removing a connection without reusing its historical profile", async kind => {
    const { service, scope, environmentId, snapshot } = await fixture();
    const configuration = structuredClone(snapshot.configuration);
    const backendId = kind === "pi" ? "idle-pi" : kind === "claude" ? "busy-claude" : `removed-target-${kind}`;
    if (kind === "codex") {
      await mkdir(path.join(directory!, "removed-target-codex"));
      configuration.backends.push({ id: backendId, kind: "codex_app_server", label: "Codex", enabled: true, modelPolicy: { type: "catalog" },
        moduleConfiguration: {
          connection: { ownership: "owned", channel: { type: "process_stdio", executablePath: process.execPath,
            workingDirectory: directory!, codexHome: path.join(directory!, "removed-target-codex") } },
          policy: { allowedSandboxModes: ["read-only"], allowedNetworkAccess: ["disabled"], allowedApprovalPolicies: ["on-request"], allowedApprovalReviewers: ["user"] },
        } });
      configuration.targets.push({ id: `${backendId}-target`, kind: "codex_app_server", label: "Codex", enabled: true, backendInstanceId: backendId, executionEnvironmentId: environmentId,
        moduleConfiguration: { defaults: { sandboxMode: "read-only", networkAccess: "disabled", approvalPolicy: "on-request", approvalReviewer: "user", model: { type: "catalogDefault" } } } });
    }
    if (kind === "opencode") {
      // Exercise production profile reconciliation with an observed native
      // identity; this configuration test does not launch a provider binary.
      const observedStorePath = path.join(directory!, "native-default-opencode.db");
      installOpenCodeFixture(observedStorePath);
      configuration.backends.push({ id: backendId, kind: "opencode", label: "OpenCode", enabled: true, modelPolicy: { type: "catalog" },
        moduleConfiguration: { connection: { ownership: "owned", channel: { type: "process_stdio" } } } });
      configuration.targets.push({ id: `${backendId}-target`, kind: "opencode_http", label: "OpenCode", enabled: true,
        backendInstanceId: backendId, executionEnvironmentId: environmentId,
        moduleConfiguration: { defaults: { model: { type: "catalogDefault" }, variant: { type: "modelDefault" } } } });
    }
    const original = configuration.targets.find(target => target.backendInstanceId === backendId)!;
    const removedId = `${backendId}-removed`;
    const disabledId = `${backendId}-disabled`;
    configuration.targets.push({ ...structuredClone(original), id: removedId });
    configuration.targets.push({ ...structuredClone(original), id: disabledId, enabled: false });
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === backendId)?.connectionState).toBe("connected"));
    const lifecycle = async (action: "stop" | "start") => {
      const current = await service.get(scope);
      const impact = await service.impact(scope, { resourceKind: "backend", resourceId: backendId, action, expectedRevision: current.revision });
      return service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: backendId, action,
        expectedRevision: impact.configurationRevision, expectedIncarnation: impact.incarnation, impactToken: impact.token });
    };
    expect((await lifecycle("stop")).state).toBe("applied");
    configuration.targets = configuration.targets.filter(target => target.id !== removedId);
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: (await service.get(scope)).revision, configuration });
    const applied = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, kind === "opencode" ? "reserveStartup" : "apply");
    expect((await lifecycle("start")).state).toBe("applied");
    const assertConnections = () => {
      const plan = applied.mock.calls.filter(([value]) => value.context.instance.id === backendId).at(-1)![0];
      expect(plan.context.connections.map(connection => connection.templateId).sort()).toEqual([original.id, disabledId].sort());
      expect(plan.context.connections.find(connection => connection.templateId === disabledId)?.enabled).toBe(false);
    };
    assertConnections();
    expect(service.repository.database.prepare("SELECT enabled FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ? AND template_id = ?")
      .get(scope.tenantId, scope.principalId, removedId)).toEqual({ enabled: 0 });
    await application!.close(); application = undefined;
    applied.mockClear();
    const reopened = await openApplication();
    if (kind === "codex") {
      const results = await Promise.all(applied.mock.calls.flatMap(([plan], index) => plan.context.instance.id === backendId
        ? [applied.mock.results[index]!.value] : []));
      expect(results.flatMap(result => result.status === "failed" ? [result.error instanceof Error ? result.error.message : "unknown_startup_failure"] : []))
        .toEqual([]);
    }
    await vi.waitFor(async () => expect((await reopened.service.get(reopened.scope)).runtimes.find(runtime => runtime.resourceId === backendId)?.applyState).toBe("applied"));
    assertConnections();
    // Two full production boots plus configuration saves and runtime stop/start
    // need headroom when this integration test shares the suite's workers.
  }, 15_000);

  it("serves HTTP and Settings while an initial SSH provider connection is pending and cancels it on close", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Held host", hostAlias: "held-test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: "held-opencode", kind: "opencode", label: "Held", enabled: true, modelPolicy: { type: "catalog" },
      moduleConfiguration: { connection: { ownership: "owned", channel: { type: "process_stdio" } } } });
    configuration.targets.push({ id: "held-opencode-target", kind: "opencode_http", backendInstanceId: "held-opencode",
      executionEnvironmentId: environmentId, label: "Held", enabled: true,
      moduleConfiguration: { defaults: { model: { type: "catalogDefault" }, variant: { type: "modelDefault" } } } });
    const acquire = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation").mockRejectedValue(new Error("fixture_host_offline"));
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await application!.close(); application = undefined;
    let pendingSignal: AbortSignal | undefined;
    let cancelPending: (() => void) | undefined;
    acquire.mockImplementation(async (_scope, _id, signal) => {
      pendingSignal = signal;
      await new Promise<never>((_resolve, reject) => {
        cancelPending = () => reject(signal?.reason ?? new Error("fixture_cancelled"));
        if (signal?.aborted) cancelPending();
        else signal?.addEventListener("abort", cancelPending, { once: true });
      });
      throw new Error("unreachable");
    });
    try {
      const reopened = await openApplication();
      await vi.waitFor(() => expect(pendingSignal).toBeDefined());
      expect(pendingSignal!.aborted).toBe(false);
      expect((await reopened.service.get(reopened.scope)).runtimes.find(runtime => runtime.resourceId === "held-opencode"))
        .toMatchObject({ applyState: "pending", effectiveRevision: null });
      await application!.close(); application = undefined;
      expect(pendingSignal!.aborted).toBe(true);
    } finally { cancelPending?.(); }
  }, 15_000);

  it.each([false, true])("recovers retained startup settings after main restarts (transient inspection failure: %s)", async failFirstInspection => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const backendId = "retained-startup-claude";
    const configuration = structuredClone(snapshot.configuration);
    const appliedStartup = { BUILD_STAGE: { kind: "literal" as const, value: "A" } };
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Retained host", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: backendId, kind: "claude_agent_sdk", label: "Retained Claude", enabled: true, modelPolicy: { type: "catalog" },
      environmentVariables: { execution: {}, startup: appliedStartup },
      moduleConfiguration: { executablePath: "/bin/claude", configDirectory: "/config/claude", initializationTimeoutMs: 1000, permissionPolicy: { allowedModes: ["default"] } } });
    configuration.targets.push({ id: "retained-startup-target", backendInstanceId: backendId, executionEnvironmentId: environmentId, kind: "claude_agent_sdk", label: "Retained Claude", enabled: true,
      moduleConfiguration: { defaults: { permissionMode: "default" } } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "retained-service", buildId: "test-build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: true, attachmentMode: "recovery", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [], resourcesFingerprint: "b".repeat(64) };
    const inspectService = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    const connect = vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockRejectedValue(new Error("unexpected_provider_launch"));
    const acquire = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation").mockRejectedValue(new Error("unexpected_provider_launch"));
    const stop = vi.fn(async () => undefined);
    const inspect = vi.fn(async () => ({ state: "idle" as const, incarnation: "retained-provider", revision: "provider-revision", blockers: [],
      startupEnvironmentFingerprint: configurationFingerprint(appliedStartup) }));
    const recover = vi.fn(async () => ({ inspect, stop, restart: stop }));
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId === backendId) prepared.recoverAdministration = recover;
      return prepared;
    }));
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(item => item.resourceId === backendId))
      .toMatchObject({ connectionState: "connected", incarnation: "retained-provider", startupEnvironmentPending: false }));
    configuration.backends.find(item => item.id === backendId)!.environmentVariables!.startup = { BUILD_STAGE: { kind: "literal", value: "B" } };
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: saved.revision, configuration });
    await vi.waitFor(async () => expect((await service.get(scope)).runtimes.find(item => item.resourceId === backendId))
      .toMatchObject({ connectionState: "connected", applyState: "pending", startupEnvironmentPending: true }));
    await application!.close();
    application = undefined;
    inspect.mockClear(); recover.mockClear(); inspectService.mockClear();
    if (failFirstInspection) inspect.mockRejectedValueOnce(new Error("transient_observation_failure"));
    const restarted = await openApplication();
    await vi.waitFor(async () => expect((await restarted.service.get(restarted.scope)).runtimes.find(item => item.resourceId === backendId))
      .toMatchObject({ connectionState: "connected", applyState: "pending", startupEnvironmentPending: true, incarnation: "retained-provider" }));
    await restarted.service.get(restarted.scope);
    expect(inspect).toHaveBeenCalledTimes(failFirstInspection ? 2 : 1);
    expect(recover).toHaveBeenCalledTimes(failFirstInspection ? 2 : 1);
    expect(inspectService).toHaveBeenCalledTimes(failFirstInspection ? 2 : 1);
    expect(connect).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    // Two production boots, persisted settings edits, and retained-runtime
    // recovery need the same bounded budget as the other restart cases.
  }, 15_000);

  it.each([false, true])("applies a natural remote relaunch without replacing its module (park observed before launch: %s)", async observeInitialPark => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID(), backendId = "remote-launch-claude";
    const configuration = structuredClone(snapshot.configuration);
    const hostStartup = { HOST_STAGE: { kind: "literal" as const, value: "A" }, BUILD_STAGE: { kind: "literal" as const, value: "host" } };
    const backendStartup = { BUILD_STAGE: { kind: "literal" as const, value: "A" } };
    const moduleConfiguration = { executablePath: "/bin/claude", configDirectory: "/config/claude", initializationTimeoutMs: 1000,
      permissionPolicy: { allowedModes: ["default" as const] } };
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Remote host", hostAlias: "test-target",
      connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" },
      environmentVariables: { execution: {}, startup: hostStartup } });
    configuration.backends.push({ id: backendId, kind: "claude_agent_sdk", label: "Claude", enabled: true,
      modelPolicy: { type: "catalog" }, environmentVariables: { execution: {}, startup: backendStartup }, moduleConfiguration });
    configuration.targets.push({ id: "remote-launch-target", backendInstanceId: backendId, executionEnvironmentId: environmentId,
      kind: "claude_agent_sdk", label: "Claude", enabled: true, moduleConfiguration: { defaults: { permissionMode: "default" } } });

    const firstStartup = structuredClone({ ...hostStartup, ...backendStartup });
    const firstDigest = runtimeLaunchDigest.claude_agent_sdk(moduleConfiguration, firstStartup);
    let observedDigest: string | null = firstDigest;
    const incumbent = { state: "active" as const, incarnation: "first-provider", revision: "first-revision",
      blockers: ["active_work" as const], startupEnvironmentFingerprint: configurationFingerprint(firstStartup) };
    const inspect = vi.fn<NonNullable<BackendModuleRuntime["administration"]>["inspect"]>().mockResolvedValue(incumbent);
    const contexts: BackendModuleRuntimeContext[] = [];
    const stop = vi.fn();
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== backendId) return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => {
        contexts.push(context);
        const runtime = create(context);
        vi.spyOn(runtime, "startupEnvironmentState").mockResolvedValue("started");
        return runtime;
      };
      prepared.recoverAdministration = async () => ({ stop, restart: stop, inspect });
      return prepared;
    }));
    let notifyHost!: () => void;
    let replaceController!: () => void;
    const createEnvironment = environmentRuntime.createExecutionEnvironmentRuntime;
    vi.spyOn(environmentRuntime, "createExecutionEnvironmentRuntime").mockImplementation(async input => {
      const runtime = await createEnvironment(input);
      if (runtime.environmentId !== environmentId) return runtime;
      const owner = runtime.sidecarRuntime!;
      const host = new PersistentSidecarServiceRegistry({ scope: { ...scope, installationId: input.installationId, executionEnvironmentId: environmentId },
        buildId: "remote-launch", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
        configuration: input.readDesiredPolicy!().configuration });
      replaceController = () => { host.attach(input.readDesiredPolicy!().configuration); };
      replaceController();
      notifyHost = input.onPolicyChanged!;
      vi.spyOn(owner, "inspectService").mockImplementation(async () => host.status());
      let installed: InstalledExecutionPolicy | undefined;
      const synchronize = async () => { installed = input.readDesiredPolicy!(); };
      vi.spyOn(owner, "retryPolicy").mockImplementation(synchronize);
      vi.spyOn(owner, "synchronizePolicy").mockImplementation(synchronize);
      vi.spyOn(owner, "policyStatus").mockImplementation(() => installed && ({
        installed: { revision: installed.revision, digest: installed.digest }, configuration: installed.configuration,
        incarnation: host.serviceIncarnation, controllerEpoch: host.controllerEpoch,
        readiness: installed.snapshot.backends.map(backend => ({ id: `backend:${backend.id}`, generation: backend.generation,
          state: "ready" as const, observedLaunchDigest: observedDigest })),
      }));
      return runtime;
    });
    const settings = async () => (await service.get(scope)).runtimes.find(runtime => runtime.resourceId === backendId)!;
    const initial = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await vi.waitFor(async () => expect(await settings()).toMatchObject({ applyState: "applied", effectiveRevision: initial.revision,
      incarnation: incumbent.incarnation, activeResources: 1, startupEnvironmentPending: false }));
    const readLaunch = contexts[0]!.readCurrentLaunchConfiguration!;
    expect(readLaunch()?.startupEnvironmentVariables).toEqual(firstStartup);

    hostStartup.HOST_STAGE.value = "B";
    backendStartup.BUILD_STAGE.value = "B";
    moduleConfiguration.executablePath = "/opt/claude";
    const edited = await service.save(scope, { mutationId: randomUUID(), expectedRevision: initial.revision, configuration });
    const nextStartup = { ...hostStartup, ...backendStartup };
    const nextDigest = runtimeLaunchDigest.claude_agent_sdk(moduleConfiguration, nextStartup);
    await vi.waitFor(async () => expect(await settings()).toMatchObject({ applyState: "pending", effectiveRevision: initial.revision,
      startupEnvironmentPending: true, effects: expect.arrayContaining([expect.objectContaining({ component: "provider_launch",
        state: "restart_backend", providerLaunch: { owner: "host", desiredDigest: nextDigest, confirmedDigest: firstDigest } })]) }));
    const launch = readLaunch();
    expect(launch?.backend).toMatchObject({ id: backendId, moduleConfiguration: { executablePath: "/opt/claude" } });
    expect(launch?.startupEnvironmentVariables).toEqual(nextStartup);

    // Management sees a new controller on the same service. The next ordinary
    // Settings poll starts an asynchronous inventory read of the original process.
    replaceController();
    await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "restart", expectedRevision: edited.revision });
    function pendingInspection() {
      type Inventory = Awaited<ReturnType<typeof inspect>>;
      let resolve!: (value: Inventory) => void;
      const promise = new Promise<Inventory>(done => { resolve = done; });
      return {promise, resolve};
    }
    const superseded = pendingInspection();
    const inspectOld = vi.fn(() => superseded.promise);
    inspect.mockImplementation(inspectOld);
    await vi.waitFor(async () => {
      expect(await settings()).toMatchObject({ incarnation: incumbent.incarnation, activeResources: 1 });
      expect(inspectOld).toHaveBeenCalled();
    });

    if (observeInitialPark) {
      observedDigest = null;
      notifyHost();
      await vi.waitFor(async () => expect(await settings()).toMatchObject({ applyState: "pending", effectiveRevision: initial.revision,
        startupEnvironmentPending: false, effects: expect.arrayContaining([expect.objectContaining({ component: "provider_launch",
          state: "next_launch", providerLaunch: { owner: "host", desiredDigest: nextDigest, confirmedDigest: null } })]) }));
    }

    // B launches while the old inventory read is in flight. Hold the new read
    // too, so only the host's launch evidence can establish B's status.
    const current = pendingInspection();
    const replacement = { state: "idle" as const, incarnation: "second-provider", revision: "second-revision", blockers: [],
      startupEnvironmentFingerprint: configurationFingerprint(nextStartup) };
    const inspectNew = vi.fn(() => current.promise);
    inspect.mockImplementation(inspectNew);
    const applied = (resident: string | null) => ({ applyState: "applied", effectiveRevision: edited.revision,
      startupEnvironmentPending: false, effects: expect.arrayContaining([expect.objectContaining({ component: "provider_launch",
        state: "applied", effectiveRevision: edited.revision, providerLaunch: { owner: "host", desiredDigest: nextDigest, confirmedDigest: resident } })]) });
    observedDigest = nextDigest;
    notifyHost();
    try {
      await vi.waitFor(async () => {
        expect(await settings()).toMatchObject({ ...applied(nextDigest), incarnation: null, activeResources: 0 });
        expect(inspectNew).toHaveBeenCalled();
      });
      superseded.resolve(incumbent);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await settings()).toMatchObject({ ...applied(nextDigest), incarnation: null, activeResources: 0 });

      // B parks on the same service before its fresh administrative read completes.
      observedDigest = null;
      notifyHost();
      await vi.waitFor(async () => expect(await settings()).toMatchObject(applied(null)));
      for (let poll = 0; poll < 2; poll++) {
        expect(await settings()).toMatchObject({ ...applied(null), incarnation: null, activeResources: 0 });
      }
      current.resolve(replacement);
      await vi.waitFor(async () => expect(await settings()).toMatchObject({ ...applied(null), incarnation: "second-provider", activeResources: 0 }));
    } finally {
      superseded.resolve(incumbent);
      current.resolve(replacement);
    }
    expect(contexts).toHaveLength(1);
    expect(stop).not.toHaveBeenCalled();

    configuration.backends.find(backend => backend.id === backendId)!.enabled = false;
    configuration.targets.find(target => target.backendInstanceId === backendId)!.enabled = false;
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: edited.revision, configuration });
    expect(readLaunch()).toBeUndefined();
  }, 15_000);

  it("keeps owned startup changes pending until an explicit backend restart", async () => {
    const { service, scope, environmentId, snapshot } = await fixture();
    const backendId = "owned-startup-codex";
    await mkdir(path.join(directory!, "startup-codex"));
    const configuration = structuredClone(snapshot.configuration);
    configuration.backends.push({ id: backendId, kind: "codex_app_server", label: "Owned Codex", enabled: true,
      modelPolicy: { type: "catalog" }, environmentVariables: { execution: {}, startup: { BUILD_STAGE: { kind: "literal", value: "A" } } },
      moduleConfiguration: {
        connection: { ownership: "owned", channel: { type: "process_stdio", executablePath: process.execPath,
          workingDirectory: directory!, codexHome: path.join(directory!, "startup-codex") } },
        policy: { allowedSandboxModes: ["read-only"], allowedNetworkAccess: ["disabled"], allowedApprovalPolicies: ["on-request"], allowedApprovalReviewers: ["user"] },
      } });
    configuration.targets.push({ id: "owned-startup-target", kind: "codex_app_server", label: "Owned Codex", enabled: true,
      backendInstanceId: backendId, executionEnvironmentId: environmentId,
      moduleConfiguration: { defaults: { sandboxMode: "read-only", networkAccess: "disabled", approvalPolicy: "on-request", approvalReviewer: "user", model: { type: "catalogDefault" } } } });
    const launches: unknown[] = [];
    const stops = vi.fn(async () => undefined);
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    // Keep the real module and composition; substitute only provider launch evidence
    // so this lifecycle test never starts a live Codex process.
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId !== backendId) return prepared;
      const create = prepared.createRuntime.bind(prepared);
      prepared.createRuntime = context => {
        const runtime = create(context);
        const incarnation = `fixture-provider-${launches.length + 1}`;
        launches.push(structuredClone(input.backends.find(item => item.id === backendId)!.environmentVariables!.startup));
        vi.spyOn(runtime, "startupEnvironmentState").mockResolvedValue("started");
        Object.defineProperty(runtime, "administration", { value: {
          inspect: async () => ({ state: "idle" as const, incarnation, revision: incarnation, blockers: [] }),
          stop: stops, restart: stops,
        } });
        return runtime;
      };
      return prepared;
    }));
    const initial = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await service.impact(scope, { resourceKind: "backend", resourceId: backendId, action: "restart", expectedRevision: initial.revision });
    const before = (await service.get(scope)).runtimes.find(item => item.resourceId === backendId)!;
    expect(before).toMatchObject({ connectionState: "connected", applyState: "applied", startupEnvironmentPending: false });
    expect(launches).toEqual([{ BUILD_STAGE: { kind: "literal", value: "A" } }]);
    configuration.backends.find(item => item.id === backendId)!.environmentVariables!.startup.BUILD_STAGE = { kind: "literal", value: "B" };
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: initial.revision, configuration });
    const pending = (await service.get(scope)).runtimes.find(item => item.resourceId === backendId)!;
    expect(pending).toMatchObject({ connectionState: "connected", applyState: "pending", startupEnvironmentPending: true, incarnation: before.incarnation });
    expect(launches).toHaveLength(1);
    expect(stops).not.toHaveBeenCalled();
    const impact = await service.impact(scope, { resourceKind: "backend", resourceId: backendId, action: "restart", expectedRevision: saved.revision });
    const restarted = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: backendId,
      action: "restart", expectedRevision: saved.revision, expectedIncarnation: pending.incarnation, impactToken: impact.token });
    expect(restarted).toMatchObject({ state: "applied", runtime: { connectionState: "connected", startupEnvironmentPending: false } });
    expect(restarted.runtime.incarnation).not.toBe(before.incarnation);
    expect(stops).toHaveBeenCalledOnce();
    expect(launches).toEqual([{ BUILD_STAGE: { kind: "literal", value: "A" } }, { BUILD_STAGE: { kind: "literal", value: "B" } }]);
  });

  it.each(["stop", "restart"] as const)("keeps the remote %s control handle while Settings reads a new controller epoch", async action => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID(), backendId = "controlled-claude";
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Controlled host", hostAlias: "test-target",
      connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: backendId, kind: "claude_agent_sdk", label: "Controlled Claude", enabled: true, modelPolicy: { type: "catalog" },
      moduleConfiguration: { initializationTimeoutMs: 1000, permissionPolicy: { allowedModes: ["default"] } } });
    configuration.targets.push({ id: "controlled-target", backendInstanceId: backendId, executionEnvironmentId: environmentId,
      kind: "claude_agent_sdk", label: "Controlled Claude", enabled: true, moduleConfiguration: { defaults: { permissionMode: "default" } } });

    const serviceConfiguration = { environmentRevision: 1, operationsRevision: 1 };
    const host = new PersistentSidecarServiceRegistry({ scope: { ...scope, installationId: "test-installation", executionEnvironmentId: environmentId },
      buildId: "controlled", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION, configuration: serviceConfiguration });
    host.attach(serviceConfiguration);
    const inspectService = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockImplementation(async () => host.status());
    vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockImplementation(async () => host.status());
    vi.spyOn(SidecarRuntimeOwner.prototype, "retryPolicy").mockResolvedValue();
    vi.spyOn(SidecarRuntimeOwner.prototype, "synchronizePolicy").mockResolvedValue();

    let running = true;
    const stop = vi.fn(async () => {
      if (action === "restart") throw new BackendRuntimeControlRejectedError("blocked");
      running = false;
    });
    const owner = { inspect: async () => ({ state: "idle" as const, incarnation: "controlled-provider", revision: "controlled-revision", blockers: [] }),
      stop, restart: stop };
    const recover = vi.fn(async () => running ? owner : undefined);
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId === backendId) prepared.recoverAdministration = recover;
      return prepared;
    }));
    const { revision } = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    const settings = async () => (await service.get(scope)).runtimes.find(runtime => runtime.resourceId === backendId);
    await vi.waitFor(async () => expect(await settings()).toMatchObject({ incarnation: "controlled-provider", connectionState: "connected" }));
    const target = { action, resourceKind: "backend" as const, resourceId: backendId, expectedRevision: revision };
    const impact = await service.impact(scope, target);
    expect(impact.incarnation).toBe("controlled-provider");

    // The command first learns the new service epoch from management. Pause
    // recovery before it returns the provider handle, then let Settings read.
    const epoch = host.attach(serviceConfiguration);
    let releaseRecovery!: () => void;
    const gate = new Promise<void>(resolve => { releaseRecovery = resolve; });
    const heldRecovery = vi.fn(async () => { await gate; return owner; });
    recover.mockImplementationOnce(heldRecovery);
    const mutationId = randomUUID();
    const operation = service.lifecycle(scope, { ...target, mutationId, expectedIncarnation: impact.incarnation, impactToken: impact.token });
    try {
      await vi.waitFor(() => expect(heldRecovery).toHaveBeenCalledOnce());
      expect(await inspectService.mock.results.at(-1)!.value).toMatchObject({ controllerEpoch: epoch });
      await settings();
      expect(stop).not.toHaveBeenCalled();
    } finally { releaseRecovery(); }
    const receipt = await operation;
    expect(stop).toHaveBeenCalledExactlyOnceWith({ expectedRevision: "controlled-revision", force: true });
    expect(await service.lifecycleReceipt(scope, mutationId)).toEqual(receipt);
    if (action === "stop") {
      expect(running).toBe(false);
      expect(receipt).toMatchObject({ state: "applied", runtime: { connectionState: "stopped" } });
    } else {
      expect(running).toBe(true);
      expect(receipt).toMatchObject({ state: "rejected", runtime: { lastError: expect.stringContaining("refused shutdown") } });
    }
  }, 15_000);

  it("allows another backend Stop after a confirmed provider refusal but fences uncertain transport outcomes", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const backendId = "retained-claude";
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Retained host", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: backendId, kind: "claude_agent_sdk", label: "Retained Claude", enabled: false, modelPolicy: { type: "catalog" },
      moduleConfiguration: { executablePath: "/bin/claude", configDirectory: "/config/claude", initializationTimeoutMs: 1000, permissionPolicy: { allowedModes: ["default"] } } });
    configuration.targets.push({ id: "retained-claude-target", backendInstanceId: backendId, executionEnvironmentId: environmentId, kind: "claude_agent_sdk", label: "Retained Claude", enabled: false,
      moduleConfiguration: { defaults: { permissionMode: "default" } } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "retained-service", buildId: "test-build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: true, attachmentMode: "recovery", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [], resourcesFingerprint: "b".repeat(64) };
    vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockResolvedValue(status);
    const environmentStop = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService");
    let present = true;
    let refusal: Error | undefined;
    const stop = vi.fn(async () => { if (refusal) throw refusal; present = false; });
    const administration = { inspect: async () => ({state: "idle" as const, incarnation: "retained-provider", revision: "provider-revision", blockers: []}), stop, restart: stop };
    const prepare = compiledBackendModuleCatalog.prepare.bind(compiledBackendModuleCatalog);
    vi.spyOn(compiledBackendModuleCatalog, "prepare").mockImplementation(input => prepare(input).map(prepared => {
      if (prepared.backendInstanceId === backendId) prepared.recoverAdministration = async () => present ? administration : undefined;
      return prepared;
    }));
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    const requestStop = async () => {
      const revision = (await service.get(scope)).revision;
      const impact = await service.impact(scope, { resourceKind: "backend", resourceId: backendId, action: "stop", expectedRevision: revision });
      return service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "backend", resourceId: backendId,
        action: "stop", expectedRevision: revision, expectedIncarnation: "retained-provider", impactToken: impact.token });
    };
    for (const reason of ["confirmation_stale", "blocked", "cleanup_unproven"] as const) {
      present = true;
      refusal = new BackendRuntimeControlRejectedError(reason);
      const rejected = await requestStop();
      expect(rejected).toMatchObject({state: "rejected", runtime: {connectionState: "disconnected", lastError: expect.stringContaining("retry Stop")}});
      expect(await service.lifecycleReceipt(scope, rejected.mutationId)).toEqual(rejected);
      expect(service.repository.pendingLifecycle(scope)).toEqual([]);
      refusal = undefined;
      const beforeRetry = stop.mock.calls.length;
      expect(await requestStop()).toMatchObject({state: "applied", runtime: {connectionState: "stopped"}});
      expect(stop).toHaveBeenCalledTimes(beforeRetry + 1);
    }
    present = true;
    refusal = new Error("transport_response_lost");
    const uncertain = await requestStop();
    expect(uncertain.state).toBe("unknown");
    expect((await service.lifecycleReceipt(scope, uncertain.mutationId)).state).toBe("unknown");
    const attempts = stop.mock.calls.length;
    expect((await requestStop()).state).toBe("rejected");
    expect(stop).toHaveBeenCalledTimes(attempts);
    expect(environmentStop).not.toHaveBeenCalled();
  });

  it("retains underlying attachment errors in main logs for manual and automatic connection attempts", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Failing host", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(undefined);
    const connect = vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockRejectedValue(new SidecarUnavailableError({
      cause: new Error("sidecar_hello_build_mismatch", { cause: new Error("expected fixture digest") }),
    }));
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "connect", expectedRevision: saved.revision });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const result = await service.lifecycle(scope, { mutationId: randomUUID(), expectedRevision: saved.revision,
      resourceKind: "environment", resourceId: environmentId, action: "connect", expectedIncarnation: null, impactToken: null });
    expect(result.state).toBe("unavailable");
    const manual = `Execution environment ${environmentId} attachment (connect)`;
    expect(write.mock.calls.map(([chunk]) => chunk)).toEqual(expect.arrayContaining([
      `${manual} failed: sidecar_unavailable\n`,
      `${manual} cause: sidecar_hello_build_mismatch\n`,
      `${manual} cause: expected fixture digest\n`,
    ]));
    await vi.advanceTimersByTimeAsync(30_001);
    const automatic = `Execution environment ${environmentId} attachment (automatic)`;
    await vi.waitFor(() => expect(write.mock.calls.map(([chunk]) => chunk)).toEqual(expect.arrayContaining([
      `${automatic} failed: sidecar_unavailable\n`,
      `${automatic} cause: sidecar_hello_build_mismatch\n`,
      `${automatic} cause: expected fixture digest\n`,
    ])));
    expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === environmentId))
      .toMatchObject({ connectionState: "unreachable" });

    // An absent outbound carrier is an expected presence state. Maintenance
    // still observes it, but must not emit the same attachment failure each tick.
    connect.mockClear();
    connect.mockRejectedValue(new SidecarUnavailableError({ cause: new Error("sidecar_transport_unavailable") }));
    write.mockClear();
    await vi.advanceTimersByTimeAsync(30_001);
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    expect(write.mock.calls.some(([chunk]) => String(chunk).includes(automatic))).toBe(false);
  });

  it("observes and removes a disabled bound Claude backend when the admitted daemon has no Claude host", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Older Node host", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: "unsupported-claude", kind: "claude_agent_sdk", label: "Retained Claude", enabled: false, modelPolicy: { type: "catalog" },
      moduleConfiguration: { executablePath: "/bin/claude", configDirectory: "/config/claude", initializationTimeoutMs: 1000, permissionPolicy: { allowedModes: ["default"] } } });
    configuration.targets.push({ id: "unsupported-claude-target", backendInstanceId: "unsupported-claude", executionEnvironmentId: environmentId, kind: "claude_agent_sdk", label: "Retained Claude", enabled: false,
      moduleConfiguration: { defaults: { permissionMode: "default" } } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "live-service-without-claude", buildId: "test-build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: true, attachmentMode: "recovery", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [], resourcesFingerprint: "b".repeat(64) };
    // Negotiate a real framed daemon handshake with no Claude host registered,
    // as supported Windows or older-Node daemons truthfully advertise.
    const carrier = await createSidecarFramedCarrier();
    try {
      await carrier.start();
      const release = vi.fn();
      const session = { runtimeChannel: carrier.mainChannel, negotiatedCapabilities: [],
        closed: new Promise(() => {}), close: async () => {} };
      vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
      vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockResolvedValue(status);
      const acquire = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireRecovery")
        .mockResolvedValue({ session, serviceStatus: status, carrierGeneration: 1, release });
      const control = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService");
      const commit = vi.spyOn(service.options.runtime!, "commitConfiguration");
      const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
      await service.impact(scope, { resourceKind: "backend", resourceId: "unsupported-claude", action: "stop", expectedRevision: saved.revision });
      expect((await service.get(scope)).runtimes.find(runtime => runtime.resourceId === "unsupported-claude"))
        .toMatchObject({ connectionState: "stopped", incarnation: null, lastError: null });
      const discoveries = acquire.mock.calls.length;
      expect(discoveries).toBeGreaterThan(0);
      const removed = structuredClone(saved.configuration);
      removed.backends = removed.backends.filter(backend => backend.id !== "unsupported-claude");
      removed.targets = removed.targets.filter(target => target.backendInstanceId !== "unsupported-claude");
      await service.save(scope, { mutationId: randomUUID(), expectedRevision: saved.revision, configuration: removed });
      expect(commit).toHaveBeenCalledTimes(2);
      expect(acquire.mock.calls.length).toBeGreaterThan(discoveries);
      expect(release).toHaveBeenCalledTimes(acquire.mock.calls.length);
      expect(service.repository.get(scope).configuration.backends.some(backend => backend.id === "unsupported-claude")).toBe(false);
      expect(control).not.toHaveBeenCalled();
    } finally { await carrier.close(); }
  });

  it("settles an upgrade staging failure so refresh and a new upgrade remain available", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "SSH target", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "live-old-service", buildId: "old-build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: false, attachmentMode: "none", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [], resourcesFingerprint: "b".repeat(64) };
    const inspect = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockResolvedValue(status);
    const control = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService").mockRejectedValue(new SidecarServiceStagingError(new Error("sidecar_install_timeout")));
    const receipt = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectServiceReceipt");
    const stopActors = vi.spyOn(ThreadRuntimeCoordinator.prototype, "runWithRuntimesStopped");
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    for (let attempt = 0; attempt < 2; attempt++) {
      const revision = (await service.get(scope)).revision;
      const impact = await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "upgrade", expectedRevision: revision });
      const result = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "environment", resourceId: environmentId,
        expectedRevision: revision, expectedIncarnation: status.serviceIncarnation, action: "upgrade", impactToken: impact.token });
      expect(result).toMatchObject({ state: "unavailable", runtime: { incarnation: status.serviceIncarnation,
        lastError: expect.stringContaining("No shutdown command was sent") } });
      expect(await service.lifecycleReceipt(scope, result.mutationId)).toEqual(result);
      expect(service.repository.pendingLifecycle(scope)).toEqual([]);
    }
    expect(control).toHaveBeenCalledTimes(2);
    expect(stopActors).not.toHaveBeenCalled();
    expect(receipt).not.toHaveBeenCalled();
    for (const state of ["failed", "handoff_pending"] as const) {
      inspect.mockResolvedValue(status);
      control.mockRejectedValue(new Error("shutdown response was lost"));
      const revision = (await service.get(scope)).revision;
      const impact = await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "upgrade", expectedRevision: revision });
      const result = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "environment", resourceId: environmentId,
        expectedRevision: revision, expectedIncarnation: status.serviceIncarnation, action: "upgrade", impactToken: impact.token });
      expect(result.state).toBe("unknown");
      receipt.mockResolvedValue({ mutationId: result.mutationId, serviceIncarnation: status.serviceIncarnation,
        requestFingerprint: "c".repeat(64), state, code: state === "failed" ? "sidecar_service_cleanup_unproven" : "sidecar_resource_handoff_pending" });
      inspect.mockRejectedValue(new Error("status probe unavailable"));
      const recovered = await service.lifecycleReceipt(scope, result.mutationId);
      expect(recovered).toMatchObject({ state: "rejected", runtime: { lastError: expect.stringContaining(state === "failed" ? "sidecar_service_cleanup_unproven" : "Recover retained work") } });
      expect(service.repository.pendingLifecycle(scope)).toEqual([]);
    }
  });

  it("withdraws an unacknowledged lifecycle command remotely before reporting that nothing changed", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "SSH target", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "live-service", buildId: "build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: false, attachmentMode: "none", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [], resourcesFingerprint: "b".repeat(64) };
    const inspect = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockResolvedValue(status);
    vi.spyOn(SidecarRuntimeOwner.prototype, "controlService").mockRejectedValue(new Error("shutdown response was lost"));
    const receipt = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectServiceReceipt").mockResolvedValue(undefined);
    const withdraw = vi.spyOn(SidecarRuntimeOwner.prototype, "withdrawServiceReceipt");
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    const lose = async (action: "restart" | "stop") => {
      const revision = (await service.get(scope)).revision;
      const impact = await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action, expectedRevision: revision });
      const result = await service.lifecycle(scope, { mutationId: randomUUID(), resourceKind: "environment", resourceId: environmentId,
        expectedRevision: revision, expectedIncarnation: status.serviceIncarnation, action, impactToken: impact.token });
      expect(result.state).toBe("unknown");
      return result.mutationId;
    };
    const start = Date.now();
    const unreached = await lose("restart");
    // A missing receipt on an unchanged service stays pending within the
    // in-flight window; nothing is withdrawn yet.
    expect((await service.lifecycleReceipt(scope, unreached)).state).toBe("unknown");
    expect(withdraw).not.toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start + 61_000);
    withdraw.mockResolvedValueOnce({ mutationId: unreached, requestFingerprint: "d".repeat(64), serviceIncarnation: status.serviceIncarnation, state: "withdrawn" });
    expect(await service.lifecycleReceipt(scope, unreached)).toMatchObject({ state: "rejected", runtime: { incarnation: status.serviceIncarnation,
      lastError: expect.stringContaining("never reached the sidecar; nothing changed") } });
    expect(withdraw).toHaveBeenCalledWith(unreached, status.serviceIncarnation, expect.anything());
    expect(service.repository.pendingLifecycle(scope)).toEqual([]);

    // An admission that raced ahead of the withdrawal is returned instead; the
    // command stays pending and settles through its receipt like any other.
    const raced = await lose("stop");
    expect((await service.lifecycleReceipt(scope, raced)).state).toBe("unknown");
    vi.setSystemTime(start + 130_000);
    withdraw.mockResolvedValueOnce({ mutationId: raced, requestFingerprint: "e".repeat(64), serviceIncarnation: status.serviceIncarnation, state: "accepted" });
    expect((await service.lifecycleReceipt(scope, raced)).state).toBe("unknown");
    expect(withdraw).toHaveBeenCalledTimes(2);
    expect(service.repository.pendingLifecycle(scope).map(entry => entry.request.mutationId)).toEqual([raced]);
    receipt.mockResolvedValue({ mutationId: raced, requestFingerprint: "e".repeat(64), serviceIncarnation: status.serviceIncarnation, state: "completed" });
    inspect.mockResolvedValue(undefined);
    expect(await service.lifecycleReceipt(scope, raced)).toMatchObject({ state: "applied", runtime: { connectionState: "stopped", incarnation: null } });
    expect(withdraw).toHaveBeenCalledTimes(2);
    expect(service.repository.pendingLifecycle(scope)).toEqual([]);
  });

  it("reports a refused attachment as blocked rather than an unreachable host", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "SSH target", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "older-build-service", buildId: "older-build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: false, attachmentMode: "none", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [{ resourceId: "terminal-1", kind: "terminal", state: "active", revision: "1", blockers: ["live_terminal"] }], resourcesFingerprint: "b".repeat(64) };
    vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockRejectedValue(new SidecarUnavailableError({ cause: new SidecarServiceManagementError("sidecar_service_upgrade_blocked", status) }));
    const control = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService");
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "connect", expectedRevision: saved.revision });
    const result = await service.lifecycle(scope, { mutationId: randomUUID(), expectedRevision: saved.revision, resourceKind: "environment", resourceId: environmentId, action: "connect", expectedIncarnation: status.serviceIncarnation, impactToken: null });
    expect(result).toMatchObject({ state: "rejected", runtime: { connectionState: "disconnected", upgradeState: "pending", lastError: expect.stringContaining("Upgrade and restart") } });
    expect(result.runtime.lastError).not.toContain("unreachable");
    expect(control).not.toHaveBeenCalled();
    const observed = (await service.get(scope)).runtimes.find(value => value.resourceKind === "environment" && value.resourceId === environmentId);
    expect(observed).toMatchObject({ connectionState: "disconnected", upgradeState: "pending", supportedActions: expect.arrayContaining(["upgrade"]) });
  });

  it("identifies the blocking provider and operation while a compatible outdated service stays connected", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "SSH target", hostAlias: "test-target", connectionCompression: true,
      workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "older-service", buildId: "previous", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 1, attached: true, attachmentMode: "normal", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [
        { resourceId: "opencode:resident", kind: "provider", state: "active", revision: "1", blockers: ["active_work"] },
        { resourceId: "workspace-files", kind: "operation", state: "unknown", revision: "1", blockers: ["unsettled_outcome"] },
      ], resourcesFingerprint: "b".repeat(64) };
    const inspect = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    const impact = () => service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "upgrade", expectedRevision: saved.revision });
    await impact();
    const row = async () => (await service.get(scope)).runtimes.find(value => value.resourceKind === "environment" && value.resourceId === environmentId);
    expect(await row()).toMatchObject({ connectionState: "connected", upgradeState: "pending",
      lastError: expect.stringMatching(/opencode:resident.*active_work.*workspace-files.*unsettled_outcome/u) });
    inspect.mockResolvedValue({ ...status, resources: [] });
    await impact();
    expect(await row()).toMatchObject({ connectionState: "connected", lastError: null });
  });

  it.each(["stop", "upgrade"] as const)("uses stable management to %s an incompatible runtime with active work", async action => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "SSH target", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "old-protocol-service", buildId: "old-build", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION + 1,
      controllerEpoch: 1, attached: false, attachmentMode: "none", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 0, operationsRevision: 0 }, effectiveConfiguration: { environmentRevision: 0, operationsRevision: 0 },
      resources: [{ resourceId: "terminal-1", kind: "terminal", state: "active", revision: "1", blockers: ["live_terminal"] }], resourcesFingerprint: "b".repeat(64) };
    vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockRejectedValue(new SidecarUnavailableError({ cause: new SidecarServiceManagementError("sidecar_runtime_upgrade_required", status) }));
    const control = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService").mockResolvedValue(undefined);
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    const impact = await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action, expectedRevision: saved.revision });
    expect(impact.activeResources).toBeGreaterThan(0);
    const result = await service.lifecycle(scope, { mutationId: randomUUID(), expectedRevision: saved.revision, resourceKind: "environment", resourceId: environmentId,
      action, expectedIncarnation: status.serviceIncarnation, impactToken: impact.token });
    expect(result.state).toBe("applied");
    expect(control).toHaveBeenCalledWith(expect.objectContaining({ operation: action, force: true,
      expectedServiceIncarnation: status.serviceIncarnation }), expect.any(AbortSignal), expect.any(Function));
    expect(service.repository.pendingLifecycle(scope)).toEqual([]);
  });

  it.each(["restart", "stop", "ownership lost"] as const)("requires current impact and proved ownership for policy conflict recovery: %s", async scenario => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "Build host", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    const status: SidecarServiceStatus = { scope: { ...scope, installationId: "installation", executionEnvironmentId: environmentId },
      serviceIncarnation: "restored-policy-service", buildId: "current", artifactSha256: "a".repeat(64), runtimeWireVersion: SIDECAR_WIRE_VERSION,
      controllerEpoch: 3, attached: true, attachmentMode: "normal", state: "ready", configurationState: "applied",
      desiredConfiguration: { environmentRevision: 5, operationsRevision: 5 }, effectiveConfiguration: { environmentRevision: 5, operationsRevision: 5 },
      resources: [{ resourceId: "dev-shell", kind: "terminal", state: "active", revision: "1", blockers: ["live_terminal"] }], resourcesFingerprint: "b".repeat(64) };
    const replacement = { ...status, serviceIncarnation: "replacement", resources: [], resourcesFingerprint: "c".repeat(64) };
    const inspect = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(status);
    const connect = vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockResolvedValue(replacement);
    const deliverPolicy = vi.spyOn(SidecarRuntimeOwner.prototype, "retryPolicy").mockResolvedValue();
    vi.spyOn(SidecarRuntimeOwner.prototype, "synchronizePolicy").mockResolvedValue();
    const control = vi.spyOn(SidecarRuntimeOwner.prototype, "controlService").mockImplementation(async ({ operation }) => {
      inspect.mockResolvedValue(operation === "stop" ? undefined : replacement);
      return undefined;
    });
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    // Saving starts the new host on its own queue. Use the fixture's policy carrier
    // and wait for that owner before introducing the restored-host conflict.
    await vi.waitFor(() => expect(deliverPolicy).toHaveBeenCalled(), { timeout: 5_000 });
    const projection = new ConfigurationProjection(service.repository.database, {});
    projection.policyRecovery(scope, environmentId).requireRecovery(status.serviceIncarnation,
      { revision: 4, digest: "a".repeat(64) }, { revision: 5, digest: "b".repeat(64) });
    const action = scenario === "stop" ? "stop" : "restart";
    const request = { resourceKind: "environment", resourceId: environmentId, action, expectedRevision: saved.revision } as const;
    const impact = await service.impact(scope, request);
    expect(impact.interruptions).toContain("terminal dev-shell (active): live_terminal");
    expect(impact.incarnation).toBe(status.serviceIncarnation);
    expect((await service.get(scope)).runtimes.find(item => item.resourceId === environmentId))
      .toMatchObject({ connectionState: "policy_conflict", applyState: "unavailable", supportedActions: ["restart", "stop", "disconnect"] });
    await expect(service.impact(scope, { ...request, action: "start" })).rejects.toMatchObject({ code: "bad_request" });
    const command = { ...request, mutationId: randomUUID(), expectedIncarnation: impact.incarnation };
    await expect(service.lifecycle(scope, { ...command, impactToken: null })).rejects.toMatchObject({ code: "conflict" });
    if (scenario === "ownership lost") inspect.mockRejectedValue(new SidecarServiceManagementError("sidecar_service_target_identity_unavailable"));
    const result = await service.lifecycle(scope, { ...command, impactToken: impact.token });
    if (scenario === "ownership lost") {
      expect(result).toMatchObject({ state: "rejected", runtime: { connectionState: "recovery_required" } });
      const next = await service.impact(scope, { ...request, expectedRevision: (await service.get(scope)).revision });
      expect(await service.lifecycle(scope, { ...command, expectedRevision: next.configurationRevision, impactToken: next.token, mutationId: randomUUID() }))
        .toMatchObject({ state: "unavailable", runtime: { connectionState: "recovery_required" } });
      expect(control).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ state: "applied", runtime: { connectionState: action === "stop" ? "stopped" : "connected" } });
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ operation: action, force: true,
        expectedServiceIncarnation: status.serviceIncarnation, controllerEpoch: status.controllerEpoch, expectedResourcesFingerprint: status.resourcesFingerprint }), expect.any(AbortSignal), expect.any(Function));
      expect(projection.policyRecovery(scope, environmentId).blocked(status.serviceIncarnation)).toBe(true);
    }
  });

  it("keeps a confirmed SSH Stop quiet across maintenance and main restart until Start", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "SSH target", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    const inspect = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockResolvedValue(undefined);
    const connect = vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockRejectedValue(new Error("offline"));
    vi.spyOn(SidecarRuntimeOwner.prototype, "controlService").mockResolvedValue(undefined);
    vi.spyOn(SidecarRuntimeOwner.prototype, "synchronizePolicy").mockResolvedValue();
    vi.spyOn(SidecarRuntimeOwner.prototype, "retryPolicy").mockResolvedValue();
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    const act = async (admin: ConfigurationAdminService, action: "stop" | "start" | "disconnect") => {
      const request = { resourceKind: "environment" as const, resourceId: environmentId, action, expectedRevision: (await admin.get(scope)).revision };
      const impact = await admin.impact(scope, request);
      return admin.lifecycle(scope, { ...request, mutationId: randomUUID(), expectedIncarnation: impact.incarnation, impactToken: impact.token });
    };
    const tick = async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      await new Promise(resolve => setImmediate(resolve));
    };
    const inventory = new InventoryRepository(service.repository.database);
    inventory.updateEnvironmentAvailability(scope, environmentId, { available: true, now: Date.now() });
    expect(await act(service, "disconnect")).toMatchObject({ state: "applied" });
    expect(inventory.getEnvironment(scope, environmentId).availability).toBe("unavailable");
    inspect.mockClear();
    await tick();
    expect(inspect).toHaveBeenCalled();

    // A preference alone cannot establish that the host stopped.
    inspect.mockRejectedValue(new Error("offline"));
    expect(await act(service, "stop")).toMatchObject({ state: "unavailable", runtime: { connectionState: "unreachable" } });
    inspect.mockClear();
    await tick();
    expect(inspect).toHaveBeenCalled();
    // Impact, preflight and the admission fence confirm absence. The host
    // goes offline before the post-command inspection.
    inventory.updateEnvironmentAvailability(scope, environmentId, { available: true, now: Date.now() });
    inspect.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    expect(await act(service, "stop")).toMatchObject({
      state: "applied", runtime: { connectionState: "stopped", applyState: "unavailable" },
    });
    expect(inventory.getEnvironment(scope, environmentId).availability).toBe("unavailable");
    inspect.mockResolvedValue(undefined);
    inspect.mockClear();
    connect.mockClear();

    // Even an enabled backend that normally connects on startup must wait.
    const acquire = vi.spyOn(SidecarRuntimeOwner.prototype, "acquireOperation").mockRejectedValue(new Error("offline"));
    const stopped = await service.get(scope);
    const updated = structuredClone(stopped.configuration);
    addBackgroundOpenCode(updated, environmentId);
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: stopped.revision, configuration: updated });
    await tick();
    await application!.close();
    const next = await openApplication();
    await tick();
    expect((await next.service.get(scope)).runtimes.find(item => item.resourceId === environmentId))
      .toMatchObject({ preference: "stopped", connectionState: "stopped" });
    expect(inspect).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    // Previewing a restart without confirming it must not re-enable polling.
    inspect.mockRejectedValue(new Error("offline"));
    await next.service.impact(scope, { resourceKind: "environment", resourceId: environmentId,
      action: "restart", expectedRevision: (await next.service.get(scope)).revision });
    expect(inspect).toHaveBeenCalled();
    expect((await next.service.get(scope)).runtimes.find(item => item.resourceId === environmentId))
      .toMatchObject({ preference: "stopped", connectionState: "stopped", applyState: "unavailable", lastError: expect.stringContaining("unreachable") });
    inspect.mockClear();
    await tick();
    expect(inspect).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    inspect.mockResolvedValue(undefined);
    await act(next.service, "start");
    expect(inspect).toHaveBeenCalled();
    expect(connect).toHaveBeenCalled();
    await vi.waitFor(() => expect(acquire).toHaveBeenCalled());

    // An unconfirmed Stop can settle later through maintenance.
    const reopened = new InventoryRepository(next.service.repository.database);
    reopened.updateEnvironmentAvailability(scope, environmentId, { available: true, now: Date.now() });
    inspect.mockRejectedValue(new Error("offline"));
    expect(await act(next.service, "stop")).toMatchObject({ state: "unavailable" });
    expect(reopened.getEnvironment(scope, environmentId).availability).toBe("available");
    inspect.mockResolvedValue(undefined);
    await tick();
    expect(reopened.getEnvironment(scope, environmentId).availability).toBe("unavailable");
    expect((await next.service.get(scope)).runtimes.find(runtime => runtime.resourceId === environmentId))
      .toMatchObject({ preference: "stopped", connectionState: "stopped" });
  }, 30_000);

  it("distinguishes stale sidecar ownership from host connectivity and blocks duplicate startup", async () => {
    const { service, scope, snapshot } = await fixture();
    const environmentId = randomUUID();
    const configuration = structuredClone(snapshot.configuration);
    configuration.executionEnvironments.push({ id: environmentId, kind: "ssh", label: "SSH target", hostAlias: "test-target", connectionCompression: true, workspaceRoots: ["/workspace"], operations: { kind: "none" } });
    configuration.backends.push({ id: "remote-codex", kind: "codex_app_server", label: "Remote Codex", enabled: false, modelPolicy: { type: "catalog" }, moduleConfiguration: {
      connection: { ownership: "external", channel: { type: "unix_websocket", socketPath: "/tmp/codex.sock" } },
      policy: { allowedSandboxModes: ["read-only"], allowedNetworkAccess: ["disabled"], allowedApprovalPolicies: ["on-request"], allowedApprovalReviewers: ["user"] },
    } });
    configuration.targets.push({ id: "remote-codex-target", kind: "codex_app_server", label: "Remote", enabled: false, backendInstanceId: "remote-codex", executionEnvironmentId: environmentId,
      moduleConfiguration: { defaults: { sandboxMode: "read-only", networkAccess: "disabled", approvalPolicy: "on-request", approvalReviewer: "user", model: { type: "catalogDefault" } } } });
    const inspect = vi.spyOn(SidecarRuntimeOwner.prototype, "inspectService").mockRejectedValue(new SidecarServiceManagementError("sidecar_service_recovery_required"));
    const connect = vi.spyOn(SidecarRuntimeOwner.prototype, "connect").mockRejectedValue(new Error("unexpected startup"));
    const saved = await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    for (const [resourceKind, resourceId] of [["environment", environmentId], ["backend", "remote-codex"]] as const) {
      await service.impact(scope, { resourceKind, resourceId, action: "stop", expectedRevision: saved.revision });
      const runtime = (await service.get(scope)).runtimes.find(value => value.resourceKind === resourceKind && value.resourceId === resourceId)!;
      expect(runtime).toMatchObject({ connectionState: "recovery_required", applyState: "unavailable", lastError: expect.stringContaining("cannot validate this environment's saved sidecar ownership") });
    }
    const blocked = await service.lifecycle(scope, { mutationId: randomUUID(), expectedRevision: saved.revision, resourceKind: "environment", resourceId: environmentId, action: "start", expectedIncarnation: null, impactToken: null });
    expect(blocked).toMatchObject({ state: "unavailable", runtime: { connectionState: "recovery_required" } });
    expect(connect).not.toHaveBeenCalled();
    const revision = (await service.get(scope)).revision;
    inspect.mockRejectedValue(new SidecarServiceManagementError("sidecar_service_target_identity_unavailable"));
    await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "stop", expectedRevision: revision });
    expect((await service.get(scope)).runtimes.find(value => value.resourceKind === "environment" && value.resourceId === environmentId)).toMatchObject({ connectionState: "recovery_required", lastError: expect.stringContaining("cannot read the host's process identity") });
    for (const [code, message] of [
      ["sidecar_service_owner_unreachable", "process is still running"],
      ["sidecar_service_orphan_cleanup_unproven", "process has exited"],
    ] as const) {
      inspect.mockRejectedValue(new Error("wrapped attachment", { cause: new SidecarServiceManagementError(code) }));
      await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "stop", expectedRevision: revision });
      expect((await service.get(scope)).runtimes.find(value => value.resourceKind === "environment" && value.resourceId === environmentId))
        .toMatchObject({ connectionState: "recovery_required", lastError: expect.stringContaining(message) });
    }
    inspect.mockRejectedValue(new SidecarServiceManagementError("sidecar_service_replacement_ready"));
    await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "start", expectedRevision: revision });
    expect((await service.get(scope)).runtimes.find(value => value.resourceKind === "environment" && value.resourceId === environmentId))
      .toMatchObject({ connectionState: "disconnected", supportedActions: ["connect", "disconnect", "start"], lastError: expect.stringContaining("permit replacement") });
    expect(connect).not.toHaveBeenCalled();
    inspect.mockRejectedValue(new Error("connection refused"));
    await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "stop", expectedRevision: revision });
    expect((await service.get(scope)).runtimes.find(value => value.resourceKind === "environment" && value.resourceId === environmentId)).toMatchObject({ connectionState: "unreachable", lastError: expect.stringContaining("host is unreachable") });
    inspect.mockResolvedValue(undefined);
    await service.impact(scope, { resourceKind: "environment", resourceId: environmentId, action: "stop", expectedRevision: revision });
    expect((await service.get(scope)).runtimes.find(value => value.resourceKind === "environment" && value.resourceId === environmentId)).toMatchObject({ connectionState: "disconnected", lastError: null });
  });

  it("keeps unchanged maintenance passes silent and local disconnect unavailable", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { service, scope, snapshot } = await fixture();
    for (const runtime of snapshot.runtimes.filter(runtime => runtime.resourceKind === "backend")) {
      expect(runtime.supportedActions).toEqual(["connect", "start", "stop", "restart"]);
      await expect(service.lifecycle(scope, {
        mutationId: randomUUID(), expectedRevision: snapshot.revision,
        resourceKind: "backend", resourceId: runtime.resourceId, action: "disconnect",
        expectedIncarnation: runtime.incarnation, impactToken: null,
      })).rejects.toMatchObject({ code: "bad_request" });
    }
    const publish = vi.spyOn(ApplicationSnapshotPublicationBoundary.prototype, "publishAuthoritativeReplacement");
    const invalidate = vi.spyOn(DatabaseExecutionTargetReader.prototype, "invalidateHealth");
    for (let pass = 0; pass < 3; pass++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await service.impact(scope, { resourceKind: "backend", resourceId: "idle-pi", action: "stop", expectedRevision: snapshot.revision });
    }
    expect(publish).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("publishes environment metadata without inspecting or disturbing sibling work", async () => {
    const { service, scope, environmentId, snapshot } = await fixture();
    const capture = vi.spyOn(ThreadRuntimeCoordinator.prototype, "captureLoadedRuntime");
    const remove = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, "remove");
    const apply = vi.spyOn(PrincipalBackendRuntimeCollection.prototype, "apply");
    const updated = structuredClone(snapshot.configuration);
    updated.executionEnvironments[0]!.label = "Changed local environment";
    await service.save(scope, { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration: updated });
    for (let pass = 0; pass < 3; pass++) await service.options.runtime!.reconcile(scope, service.repository.get(scope));
    expect(remove).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    const updatedState = await service.get(scope);
    expect(updatedState.configuration.executionEnvironments[0]?.label).toBe("Changed local environment");
    expect(updatedState.runtimes.find(runtime => runtime.resourceId === environmentId)).toMatchObject({
      applyState: "applied", desiredRevision: updatedState.revision, effectiveRevision: updatedState.revision,
    });
    for (const id of ["idle-pi", "busy-claude"]) {
      expect(updatedState.runtimes.find(runtime => runtime.resourceId === id))
        .toEqual(snapshot.runtimes.find(runtime => runtime.resourceId === id));
    }
  });
});
