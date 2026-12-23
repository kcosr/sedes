import { createHash } from "node:crypto";
import { runtimeLaunchDigest } from "../../src/server/backends/provider-launch-digest.js";
import { attachFixturePolicy, installFixturePolicy } from "../helpers/execution-policy-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, chmod, copyFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SidecarFrameWriteError, SidecarOperationRegistry, SidecarProtocolPeer, controlHelloOperation, registerControlV3Operations,
  type SidecarFrame, type SidecarFrameSendOptions, type SidecarFrameTransport, type SidecarTransportClosure } from "../../src/internal/sidecar-protocol/index.js";
import { SidecarRuntimeChannel, type SidecarRuntimeLease } from "../../src/server/sidecar/runtime-channel.js";
import { PersistentSidecarServiceRegistry } from "../../src/server/sidecar/persistent-sidecar-service-registry.js";
import { LocalEnvironmentChannelProvider } from "../../src/server/execution/local-environment-channel.js";
import { AntigravityHost } from "../../src/server/backends/antigravity/host/native-host.js";
import { AntigravityHostRegistry } from "../../src/server/backends/antigravity/host/host-registry.js";
import { AntigravityRemotePort, inspectRetainedAntigravityOwner } from "../../src/server/backends/antigravity/sidecar/remote-port.js";
import { registerAntigravityHost } from "../../src/server/backends/antigravity/sidecar/register-host.js";
import { AntigravityAcpConnection } from "../../src/server/backends/antigravity/acp-connection.js";
import { antigravityHistorySchema, antigravityOutcomeSchema, antigravityRuntimeCapability } from "../../src/server/backends/antigravity/sidecar/wire.js";
import type { AntigravityCommand, AntigravityHistory, AntigravityIdentity, AntigravityRuntimeConfiguration } from "../../src/server/backends/antigravity/port.js";

const scope = { tenantId: "tenant", principalId: "principal" };
const serviceConfiguration = { environmentRevision: 1, operationsRevision: 1 };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(profileHome = false) {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "sedes-antigravity-sidecar-test-")));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  if (profileHome) {
    vi.stubEnv("HOME", cwd);
    const profile = path.join(cwd, ".gemini", "antigravity-cli");
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(profile, "antigravity-oauth-token"), "fixture token", { mode: 0o600 });
  }
  const executablePath = path.join(cwd, "agy");
  await copyFile(fileURLToPath(new URL("../fixtures/antigravity/fake-antigravity-acp-peer.mjs", import.meta.url)), executablePath); await chmod(executablePath, 0o755);
  const configuration: AntigravityRuntimeConfiguration = { ...scope, backendInstanceId: "backend", executionEnvironmentId: "remote",
    executablePath, initializationTimeoutMs: 1000 };
  const channels = new LocalEnvironmentChannelProvider({ scope, executionEnvironmentId: "remote", environment: process.env });
  cleanup.push(async () => channels.close());
  const services = new PersistentSidecarServiceRegistry({ scope: { ...scope, executionEnvironmentId: "remote", installationId: "installation" }, buildId: "test", artifactSha256: "a".repeat(64), runtimeWireVersion: 1, configuration: serviceConfiguration });
  let failCleanup = false;
  const launched = vi.fn();
  const readHistory = vi.fn(async (identity: AntigravityIdentity): Promise<AntigravityHistory> => ({ ...identity, native: { steps: [], executions: [], revision: "a".repeat(64) } }));
  const createHost = vi.fn((configuration: AntigravityRuntimeConfiguration) => {
    const host = new AntigravityHost({ configuration, channels, environment: process.env, observationWaitMs: 5,
      history: { read: readHistory, forget: async () => undefined, close: async () => undefined },
      launch: async input => {
        launched(); const peer = await AntigravityAcpConnection.open(input); const close = peer.close.bind(peer);
        vi.spyOn(peer, "close").mockImplementation(async () => { if (failCleanup) throw new Error("cleanup_uncertain"); await close(); }); return peer;
      } });
    cleanup.push(() => host.close()); return host;
  });
  const hosts = new AntigravityHostRegistry({ scope, executionEnvironmentId: "remote", channels, environment: process.env, services, createHost });
  return { cwd, configuration, services, hosts, launched, createHost, readHistory, failCleanup(value: boolean) { failCleanup = value; } };
}
async function attachment(f: Awaited<ReturnType<typeof fixture>>, mode: "normal" | "recovery" = "normal", supportedAntigravityMajor: number = antigravityRuntimeCapability.majorVersion, supportsQuota = true) {
  const left = new Transport(), right = new Transport(); left.peer = right; right.peer = left;
  const epoch = attachFixturePolicy(f.services, serviceConfiguration, mode, { roots: [], capabilities: [],
    backends: [{ id: f.configuration.backendInstanceId, kind: "antigravity", generation: 1, launchDigest: runtimeLaunchDigest.antigravity(f.configuration), targets: [{id:"target", generation:1}] }] });
  const leftRegistry = new SidecarOperationRegistry(), rightRegistry = new SidecarOperationRegistry();
  const sedes = new SidecarProtocolPeer({ role: "sedes", transport: left, sessionNonce: "n".repeat(48), registry: leftRegistry });
  const sidecar = new SidecarProtocolPeer({ role: "sidecar", transport: right, sessionNonce: "n".repeat(48), registry: rightRegistry });
  const channel = new SidecarRuntimeChannel(sedes, leftRegistry), hostChannel = new SidecarRuntimeChannel(sidecar, rightRegistry);
  const detach = registerAntigravityHost({ registry: rightRegistry, channel: hostChannel, hosts: f.hosts, services: f.services, controllerEpoch: epoch, getExecutionPolicy: () => f.services.executionPolicy(epoch), isRecoveryController: () => f.services.recoveryController });
  const capabilities = rightRegistry.capabilities().map(({ capabilityId, majorVersion }) => ({ capabilityId, majorVersion }));
  registerControlV3Operations(rightRegistry, { buildId: "test", artifactSha256: "a".repeat(64), enabledSidecarCapabilities: capabilities, enabledSedesCapabilities: leftRegistry.capabilities() });
  sedes.start(); sidecar.start();
  const supported = capabilities.filter(capability => supportsQuota || capability.capabilityId !== "antigravity_account_usage").map(capability => capability.capabilityId === "antigravity_runtime"
    ? { ...capability, majorVersion: supportedAntigravityMajor } : capability);
  await sedes.call(controlHelloOperation, { compression: "none", expectedBuildId: "test", expectedArtifactSha256: "a".repeat(64), supportedSidecarCapabilities: supported, offeredSedesCapabilities: leftRegistry.capabilities() });
  const release = vi.fn();
  const lease: SidecarRuntimeLease = { channel, controllerEpoch: epoch, serviceIncarnation: f.services.serviceIncarnation, closed: left.closed, release };
  let disconnected = false;
  const disconnect = async () => { if (disconnected) return; disconnected = true;
    detach(); f.services.detach(epoch); channel.close(); hostChannel.close(); await sedes.close("test_complete"); };
  cleanup.push(disconnect); return { lease, channel, disconnect, epoch, release };
}
function proxy(f: Awaited<ReturnType<typeof fixture>>, getLease: () => SidecarRuntimeLease) {
  const runtime = { acquire: vi.fn(async () => getLease()), acquireExisting: vi.fn(async () => getLease()) };
  const port = new AntigravityRemotePort({ configuration: f.configuration, sidecarRuntime: runtime }); cleanup.push(() => port.close()); return { port, runtime };
}
describe("Antigravity persistent sidecar", () => {
  it("keeps the same Steer reusable across an unreadable native store and carrier replacement", async () => {
    const f = await fixture(), first = await attachment(f), initial = proxy(f, () => first.lease);
    const identity = await initial.port.create({ cwd: f.cwd, operationId: "create" });
    const { handleId } = await initial.port.attach(identity);
    await initial.port.request({ handleId, operationId: "send", command: { type: "prompt", prompt: [{ type: "text", text: "wait" }] } });
    const steer = { handleId, operationId: "callback", command: { type: "steer" as const, prompt: [{ type: "text" as const, text: "result" }] } };
    f.readHistory.mockRejectedValueOnce(new Error("store unavailable"));
    await expect(initial.port.request(steer)).rejects.toMatchObject({ code: "antigravity_native_state_unavailable", delivery: "not_sent" });
    await initial.port.close(); await first.disconnect();
    const second = await attachment(f), resumed = proxy(f, () => second.lease);
    expect((await resumed.port.attachExisting(identity))?.retainedOperationIds).not.toContain("callback");
    await resumed.port.request(steer);
    await vi.waitFor(async () => expect(await resumed.port.outcome({ handleId, operationId: "callback" })).toMatchObject({ status: "completed" }));
    expect(f.launched).toHaveBeenCalledOnce();
  });
  it("distinguishes permission wait from lost foreground work across carrier replacement", async () => {
    const f = await fixture(), first = await attachment(f), initial = proxy(f, () => first.lease);
    const identity = await initial.port.create({ cwd: f.cwd, operationId: "create" });
    const { handleId } = await initial.port.attach(identity);
    await initial.port.request({ handleId, operationId: "send", command: { type: "prompt", prompt: [{ type: "text", text: "permission" }] } });
    await vi.waitFor(async () => expect((await initial.port.attachExisting(identity))?.pendingPermissions).toHaveLength(1));
    const steer = { handleId, operationId: "callback", command: { type: "steer" as const, prompt: [{ type: "text" as const, text: "result" }] } };
    await expect(initial.port.request(steer)).rejects.toMatchObject({ code: "antigravity_steering_permission_pending", delivery: "not_sent" });
    await initial.port.close(); await first.disconnect();
    const second = await attachment(f), resumed = proxy(f, () => second.lease);
    const retained = await resumed.port.attachExisting(identity);
    expect(retained?.retainedOperationIds).not.toContain("callback");
    await resumed.port.request({ handleId, operationId: "answer", command: { type: "permission",
      requestId: retained!.pendingPermissions[0]!.requestId, response: { outcome: { outcome: "selected", optionId: "allow" } } } });
    await vi.waitFor(async () => expect(await resumed.port.outcome({ handleId, operationId: "send" })).toMatchObject({ status: "completed" }));
    await expect(resumed.port.request(steer)).rejects.toMatchObject({ code: "antigravity_steering_foreground_ended", delivery: "not_sent" });
    await resumed.port.request({ ...steer, command: { ...steer.command, type: "prompt" } });
    await vi.waitFor(async () => expect(await resumed.port.outcome({ handleId, operationId: "callback" })).toMatchObject({ status: "completed" }));
    expect(f.launched).toHaveBeenCalledOnce();
  });
  it("applies the per-thread permission launch choice on the execution host", async () => {
    const f = await fixture(), carrier = await attachment(f);
    const { port } = proxy(f, () => carrier.lease);
    const identity = await port.create({ cwd: f.cwd, operationId: "flagged", skipToolPermissions: true });
    const flagged = await port.attach({ ...identity, skipToolPermissions: true });
    await port.acknowledgeCreation({ ...identity, operationId: "flagged" });
    expect(flagged.skipToolPermissions).toBe(true);
    await expect(port.attach(identity)).rejects.toMatchObject({ code: "antigravity_permission_launch_mismatch", delivery: "not_sent" });

    const command: AntigravityCommand = { type: "prompt", prompt: [{ type: "text", text: "permission" }] };
    await port.request({ handleId: flagged.handleId, operationId: "skip", command });
    await vi.waitFor(async () => expect(await port.outcome({ handleId: flagged.handleId, operationId: "skip" })).toMatchObject({
      status: "completed", result: { stopReason: "end_turn" },
    }));
    const observed = await port.observe({ handleId: flagged.handleId, afterSequence: flagged.retainedAfterSequence });
    expect(observed.events).not.toContainEqual(expect.objectContaining({ kind: "permission" }));
    await port.acknowledge({ handleId: flagged.handleId, throughSequence: observed.throughSequence });
    await port.acknowledgeOperation({ handleId: flagged.handleId, operationId: "skip" });
    expect(await port.retireSession(identity)).toBe("retired");

    const normal = await port.attach(identity);
    expect(normal).toMatchObject({ ...identity, skipToolPermissions: false });
    expect(normal.generation).not.toBe(flagged.generation);
    await port.request({ handleId: normal.handleId, operationId: "ordinary", command });
    await vi.waitFor(async () => expect((await port.attachExisting(identity))?.pendingPermissions).toHaveLength(1));
    expect(f.launched).toHaveBeenCalledTimes(2);
  });

  it("reconnects to the exact flagged peer after a startup edit and drains it without granting new work", async () => {
    const f = await fixture(), first = await attachment(f), initial = proxy(f, () => first.lease);
    const identity = await initial.port.create({ cwd: f.cwd, operationId: "create", skipToolPermissions: true });
    const flagged = await initial.port.attach({ ...identity, skipToolPermissions: true });
    await initial.port.acknowledgeCreation({ ...identity, operationId: "create" });
    await initial.port.request({ handleId: flagged.handleId, operationId: "running",
      command: { type: "prompt", prompt: [{ type: "text", text: "wait" }] } });
    await initial.port.close();
    await first.disconnect();

    const second = await attachment(f), resumed = proxy(f, () => second.lease);
    const grant = f.services.executionPolicy(second.epoch).backends[0]!;
    const edited = { ...f.configuration, initializationTimeoutMs: 2000 };
    installFixturePolicy(f.services, second.epoch, serviceConfiguration, {
      roots: [], capabilities: [], backends: [{ ...grant, launchDigest: runtimeLaunchDigest.antigravity(edited) }],
    });
    await expect(resumed.port.attach({ ...identity, skipToolPermissions: true })).resolves.toMatchObject({
      handleId: flagged.handleId, generation: flagged.generation, skipToolPermissions: true, activePromptIds: ["running"],
    });
    await expect(resumed.port.attach(identity)).rejects.toMatchObject({ code: "antigravity_permission_launch_mismatch", delivery: "not_sent" });
    await expect(resumed.port.attach({ ...identity, skipToolPermissions: true,
      executionEnvironment: { TEST_VARIABLE: { kind: "literal", value: "changed" } } }))
      .rejects.toMatchObject({ code: "antigravity_execution_environment_restart_required", delivery: "not_sent" });
    const staleLaunch = { code: "antigravity_configuration_restart_required", delivery: "not_sent" };
    await expect(resumed.port.create({ cwd: f.cwd, operationId: "denied", skipToolPermissions: true })).rejects.toMatchObject(staleLaunch);
    for (const type of ["prompt", "steer"] as const) {
      await expect(resumed.port.request({ handleId: flagged.handleId, operationId: type,
        command: { type, prompt: [{ type: "text", text: "fixture" }] } })).rejects.toMatchObject(staleLaunch);
    }
    expect(f.launched).toHaveBeenCalledOnce();

    await resumed.port.request({ handleId: flagged.handleId, operationId: "stop", command: { type: "cancel" } });
    await vi.waitFor(async () => {
      expect(await resumed.port.outcome({ handleId: flagged.handleId, operationId: "running" }))
        .toMatchObject({ status: "completed", result: { stopReason: "cancelled" } });
      expect(await resumed.port.outcome({ handleId: flagged.handleId, operationId: "stop" })).toMatchObject({ status: "completed" });
    });
    const observed = await resumed.port.observe({ handleId: flagged.handleId, afterSequence: flagged.retainedAfterSequence });
    await resumed.port.acknowledge({ handleId: flagged.handleId, throughSequence: observed.throughSequence });
    for (const operationId of ["running", "stop"])
      await resumed.port.acknowledgeOperation({ handleId: flagged.handleId, operationId });
    await expect(resumed.port.retireSession(identity)).resolves.toBe("retired");
    await expect(resumed.port.attach({ ...identity, skipToolPermissions: true }))
      .rejects.toMatchObject({ code: "antigravity_configuration_restart_required", delivery: "not_sent" });
    const native = await resumed.port.attach(identity);
    expect(native).toMatchObject({ ...identity, skipToolPermissions: false });
    expect(native.generation).not.toBe(flagged.generation);
    expect(f.launched).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "linux")("borrows and releases a normal lease for a cold profile probe without starting ACP", async () => {
    const f = await fixture(true), carrier = await attachment(f);
    const { port, runtime } = proxy(f, () => carrier.lease);
    const signal = AbortSignal.timeout(5000);
    const input = { scope: "profile" as const, handles: [] };
    expect(await port.readAccountUsage(input, signal)).toMatchObject({ handles: [], usage: { accountId: null,
      windows: expect.arrayContaining([expect.objectContaining({ remainingPercent: 74 })]) } });
    expect(runtime.acquire).toHaveBeenCalledOnce();
    expect(runtime.acquireExisting).not.toHaveBeenCalled();
    expect(carrier.release).toHaveBeenCalledOnce();
    expect(f.launched).not.toHaveBeenCalled();
    expect(f.readHistory).not.toHaveBeenCalled();
    expect(f.createHost).toHaveBeenCalledOnce();

    installFixturePolicy(f.services, carrier.epoch, serviceConfiguration, { roots: [], capabilities: [], backends: [] });
    await expect(port.readAccountUsage(input, signal)).rejects.toThrow();
    expect(runtime.acquire).toHaveBeenCalledTimes(2);
    expect(carrier.release).toHaveBeenCalledTimes(2);
    expect(f.launched).not.toHaveBeenCalled();
  });

  it("releases a late quota lease after caller cancellation without ensuring a host", async () => {
    const f = await fixture(), carrier = await attachment(f);
    const { port, runtime } = proxy(f, () => carrier.lease);
    let acquired!: (lease: SidecarRuntimeLease) => void;
    runtime.acquire.mockImplementationOnce(() => new Promise(resolve => { acquired = resolve; }));
    const controller = new AbortController();
    const read = port.readAccountUsage({ scope: "profile", handles: [] }, controller.signal);
    controller.abort(new Error("fixture cancelled"));
    await expect(read).rejects.toThrow("fixture cancelled");
    acquired(carrier.lease);
    await port.close();
    expect(carrier.release).toHaveBeenCalledOnce();
    expect(f.createHost).not.toHaveBeenCalled();
  });

  it("does not obtain new probe authority through a recovery port", async () => {
    const f = await fixture(true), carrier = await attachment(f, "recovery");
    const runtime = { acquire: vi.fn(async () => carrier.lease), acquireExisting: vi.fn(async () => carrier.lease) };
    const port = new AntigravityRemotePort({ configuration: f.configuration, sidecarRuntime: runtime, existingOnly: true });
    cleanup.push(() => port.close());
    expect(await port.readAccountUsage({ scope: "profile", handles: [] }, AbortSignal.timeout(5000))).toBeNull();
    expect(runtime.acquire).not.toHaveBeenCalled();
    expect(runtime.acquireExisting).not.toHaveBeenCalled();
    expect(f.createHost).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "linux")("reads the admitted host profile over the optional capability without opening a new runtime", async () => {
    const f = await fixture(true), carrier = await attachment(f);
    const { port, runtime } = proxy(f, () => carrier.lease);
    const signal = AbortSignal.timeout(5000);
    expect(await port.readAccountUsage({ scope: "attached", handles: [{ handleId: "missing", generation: "missing" }] }, signal)).toBeNull();
    expect(runtime.acquire).not.toHaveBeenCalled();
    const { handleId, generation } = await port.attach({ sessionId: "quota", cwd: f.cwd,
      executionEnvironment: { TMPDIR: { kind: "literal", value: f.cwd } } });
    const input = { scope: "attached" as const, handles: [{ handleId, generation }] };
    expect(await port.readAccountUsage(input, signal)).toMatchObject({ handles: input.handles,
      usage: { windows: expect.arrayContaining([expect.objectContaining({ remainingPercent: 74 })]) } });
    const original = f.services.executionPolicy(carrier.epoch).backends[0]!;
    installFixturePolicy(f.services, carrier.epoch, serviceConfiguration, { roots: [], capabilities: [],
      backends: [{ ...original, launchDigest: "b".repeat(64) }] });
    await expect(port.readAccountUsage(input, signal)).rejects.toThrow();
    installFixturePolicy(f.services, carrier.epoch, serviceConfiguration, { roots: [], capabilities: [], backends: [] });
    await expect(port.readAccountUsage(input, signal)).rejects.toThrow();
  });

  it("keeps conversations available when the sidecar does not negotiate profile quota", async () => {
    const f = await fixture(true), carrier = await attachment(f, "normal", antigravityRuntimeCapability.majorVersion, false);
    const { port } = proxy(f, () => carrier.lease);
    expect(await port.readAccountUsage({ scope: "profile", handles: [] }, AbortSignal.timeout(5000))).toBeNull();
    expect(carrier.release).toHaveBeenCalledOnce();
    expect(f.createHost).not.toHaveBeenCalled();
    const { handleId, generation } = await port.attach({ sessionId: "no-quota-capability", cwd: f.cwd });
    expect(await port.readAccountUsage({ scope: "attached", handles: [{ handleId, generation }] }, AbortSignal.timeout(5000))).toBeNull();
    expect(f.launched).toHaveBeenCalledTimes(1);
  });

  it("probes without a launch or claim and confines archive inspection to the retained generation", async () => {
    const f = await fixture(), connected = await attachment(f);
    const { port, runtime } = proxy(f, () => connected.lease);
    const identity = { cwd: f.cwd, sessionId: "missing" };
    expect(await port.probeArchiveOwner(identity)).toBeNull();
    expect(runtime.acquire).not.toHaveBeenCalled(); expect(f.launched).not.toHaveBeenCalled();
    const target = await port.create({ cwd: f.cwd, operationId: "created" });
    const existing = await port.probeArchiveOwner(target);
    expect(existing).toMatchObject({ retainedOutput: true });
    if (!existing || !("handleId" in existing)) throw new Error("expected native archive owner");
    const owner = { ...target, handleId: existing.handleId, generation: existing.generation };
    await port.releaseArchiveClaim(owner);
    expect(await port.probeArchiveOwner(target)).toMatchObject({ attached: false });
    await expect(port.attachExisting({ ...target, expected: { ...owner, generation: "replacement" } })).rejects.toMatchObject({ code: "antigravity_archive_owner_changed" });
    expect(await port.probeArchiveOwner(target)).toMatchObject({ attached: false });
    await port.attachExisting({ ...target, expected: owner });
    expect(await port.probeArchiveOwner(target)).toMatchObject({ attached: true });
    const state = await port.readArchiveState(owner);
    expect(state).toMatchObject({ state: "idle", pendingCreation: "created", operations: [] });
    await port.releaseArchiveClaim(owner);
    expect(await port.probeArchiveOwner(target)).toMatchObject({ attached: false });
    await port.acknowledgeCreation({ ...target, operationId: "created" });
    const prior = { index: 0, type: 15, status: 3, hasSubtrajectory: false, response: { text: "original", thinking: "", stopReason: 2, toolCalls: [] } };
    f.readHistory.mockResolvedValue({ ...target, native: { steps: [prior], executions: [], revision: "a".repeat(64) } });
    // A normal open can drain and retire this very owner after a refused archive.
    await port.attachExisting(target);
    const events = await port.observe({ handleId: owner.handleId, afterSequence: 0 });
    await port.acknowledge({ handleId: owner.handleId, throughSequence: events.throughSequence });
    await port.release({ handleId: owner.handleId });
    expect(await port.probeArchiveOwner(target)).toBeNull();
    const ownerKey = createHash("sha256").update(JSON.stringify([target.sessionId, target.cwd, owner.handleId, owner.generation])).digest("hex");
    await expect(port.readRetiredArchive({ ...target, ownerKey })).resolves.toMatchObject({ ownerKey, history: { native: { revision: "a".repeat(64) } } });
    expect(await port.readRetiredArchive({ ...target, ownerKey: "a".repeat(64) })).toBeNull();
    f.readHistory.mockResolvedValue({ ...target, native: { steps: [prior, { ...prior, index: 1 }], executions: [], revision: "b".repeat(64) } });
    expect((await port.readRetiredArchive({ ...target, ownerKey }))?.history.native).toMatchObject({ steps: [prior], revision: "a".repeat(64) });
    // Rewriting a fact inside the captured cut cannot be mistaken for an append.
    f.readHistory.mockResolvedValue({ ...target, native: { steps: [], executions: [], revision: "c".repeat(64) } });
    expect(await port.readRetiredArchive({ ...target, ownerKey })).toBeNull();
    expect(f.launched).toHaveBeenCalledOnce();
  });

  it("inspects a retained owner by its original ID without its saved definition or launch authority", async () => {
    const f = await fixture(), initial = await attachment(f);
    await proxy(f, () => initial.lease).port.create({ cwd: f.cwd, operationId: "original" });
    await initial.disconnect();
    const recovery = await attachment(f, "recovery");
    const signal = AbortSignal.timeout(5000);
    await expect(inspectRetainedAntigravityOwner(recovery.lease, "other", signal)).resolves.toBe(false);
    await expect(inspectRetainedAntigravityOwner(recovery.lease, f.configuration.backendInstanceId, signal)).resolves.toBe(true);
    expect(f.launched).toHaveBeenCalledOnce();
    expect(f.createHost).toHaveBeenCalledOnce();
  });

  it("delivers a cold-load approval and the resulting session settings through the sidecar", async () => {
    const f = await fixture(), connected = await attachment(f), { port } = proxy(f, () => connected.lease);
    const identity = { sessionId: "cold-load", cwd: f.cwd };
    const opening = await port.attach({ ...identity,
      executionEnvironment: { AGY_FIXTURE_LOAD_PERMISSION: { kind: "literal", value: "wait" } } });
    expect(opening.loading).toBe(true);
    expect(opening.pendingPermissions).toHaveLength(1);
    const permission = opening.pendingPermissions[0]!;
    expect(permission.request.sessionId).toBe(identity.sessionId);
    await port.request({ handleId: opening.handleId, operationId: "answer", command: {
      type: "permission", requestId: permission.requestId, response: { outcome: { outcome: "selected", optionId: "allow" } },
    } });
    await vi.waitFor(async () => {
      const observed = await port.observe({ handleId: opening.handleId, afterSequence: opening.throughSequence });
      expect(observed.events).toContainEqual(expect.objectContaining({ kind: "session_loaded" }));
    });
    const loaded = await port.attachExisting(identity);
    expect(loaded?.handleId).toBe(opening.handleId);
    expect(loaded?.loading).toBeUndefined();
    expect(loaded?.pendingPermissions).toEqual([]);
    expect(loaded?.setup.session.configOptions).toContainEqual(expect.objectContaining({ id: "model", currentValue: "fixture-model" }));
  });

  it.each([
    { outcome: "selected", concurrent: false }, { outcome: "selected", concurrent: true },
    { outcome: "selected", concurrent: "published" }, { outcome: "cancelled", concurrent: false },
  ] as const)("uses truthful carrier authority for a $outcome permission after reconnect (concurrent: $concurrent)", async ({ outcome, concurrent }) => {
    const f = await fixture(), first = await attachment(f), initial = proxy(f, () => first.lease);
    const identity = await initial.port.create({ cwd: f.cwd, operationId: "create" });
    const original = await initial.port.attach(identity);
    await initial.port.request({ handleId: original.handleId, operationId: "send", command: { type: "prompt", prompt: [{ type: "text", text: "permission" }] } });
    let requestId: string | undefined;
    await vi.waitFor(async () => { requestId = (await initial.port.attachExisting(identity))?.pendingPermissions[0]?.requestId; expect(requestId).toBeDefined(); });
    await initial.port.close(); await first.disconnect();
    const recovery = await attachment(f, "recovery");
    let answering: Promise<unknown> | undefined;
    const resumed = proxy(f, () => concurrent === "published" ? { ...recovery.lease, get closed() {
      // #open has published its attachment but its opening promise has not
      // settled yet. An approval must still join and promote that recovery.
      answering = answer();
      return recovery.lease.closed;
    } } : recovery.lease);
    const answer = () => resumed.port.request({ handleId: original.handleId, operationId: "answer", command: { type: "permission", requestId: requestId!,
      response: { outcome: outcome === "selected" ? { outcome: "selected", optionId: "allow" } : { outcome: "cancelled" } } } });
    let finish!: (lease: SidecarRuntimeLease) => void;
    if (concurrent === true) resumed.runtime.acquireExisting.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const reconnect = resumed.port.attachExisting(identity);
    if (concurrent === true) await vi.waitFor(() => expect(finish).toBeDefined());
    else if (!concurrent) expect(await reconnect).toMatchObject({ handleId: original.handleId });
    resumed.runtime.acquire.mockImplementationOnce(async () => {
      // Drain the old carrier's read before replacing its controller epoch.
      if (concurrent) await reconnect;
      return (await attachment(f)).lease;
    });
    if (concurrent !== "published") answering = answer();
    if (concurrent === true) finish(recovery.lease);
    await reconnect;
    expect(answering).toBeDefined();
    await answering;
    await vi.waitFor(async () => expect(await resumed.port.outcome({ handleId: original.handleId, operationId: "answer" })).toMatchObject({ status: "completed" }));
    expect(resumed.runtime.acquire).toHaveBeenCalledTimes(outcome === "selected" ? 1 : 0);
    expect(f.launched).toHaveBeenCalledOnce(); expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("returns retained create receipts after backend withdrawal without launching a second peer", async () => {
    const f = await fixture(), carrier = await attachment(f), { port } = proxy(f, () => carrier.lease);
    const request = { cwd: f.cwd, operationId: "original" };
    const identity = await port.create(request);
    installFixturePolicy(f.services, carrier.epoch, serviceConfiguration, { roots: [], capabilities: [], backends: [] });
    await expect(port.create(request)).resolves.toEqual(identity);
    await port.acknowledgeCreation({ operationId: request.operationId, ...identity });
    await expect(port.create(request)).resolves.toEqual(identity);
    await expect(port.create({ ...request, operationId: "new" })).rejects.toMatchObject({ delivery: "not_sent" });
    expect(f.launched).toHaveBeenCalledOnce();
  });

  it("uses one retained fallback when normal reconnect encounters configuration drift", async () => {
    const f = await fixture(), first = await attachment(f); let current = first.lease;
    const { port, runtime } = proxy(f, () => current);
    const identity = await port.create({ cwd: f.cwd, operationId: "create" });
    await first.disconnect();
    const recovery = await attachment(f, "recovery"); current = recovery.lease;
    runtime.acquire.mockClear();
    runtime.acquire.mockRejectedValueOnce(new Error("sidecar_revision_changed"));
    await expect(port.readHistory(identity)).resolves.toMatchObject({ sessionId: identity.sessionId });
    expect(runtime.acquire).toHaveBeenCalledTimes(2);
    expect(runtime.acquire).toHaveBeenNthCalledWith(2, expect.any(AbortSignal), { existingOnly: true });
    expect(runtime.acquireExisting).not.toHaveBeenCalled();
    expect(recovery.release).not.toHaveBeenCalled();
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("does not promote a proxy restricted to retained authority", async () => {
    const f = await fixture(), first = await attachment(f), initial = proxy(f, () => first.lease);
    const identity = await initial.port.create({ cwd: f.cwd, operationId: "create" });
    const original = await initial.port.attach(identity);
    await initial.port.close(); await first.disconnect();
    const recovery = await attachment(f, "recovery");
    const runtime = { acquire: vi.fn(async () => recovery.lease), acquireExisting: vi.fn(async () => recovery.lease) };
    const port = new AntigravityRemotePort({ configuration: f.configuration, sidecarRuntime: runtime, existingOnly: true });
    cleanup.push(() => port.close());
    expect(await port.attachExisting(identity)).toMatchObject({ handleId: original.handleId });
    await expect(port.request({ handleId: original.handleId, operationId: "send", command: { type: "prompt", prompt: [{ type: "text", text: "must not execute" }] } }))
      .rejects.toMatchObject({ code: "antigravity_recovery_read_only" });
    expect(runtime.acquire).not.toHaveBeenCalled();
    expect(runtime.acquireExisting).toHaveBeenCalledOnce();
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("transfers history only when the exact native revision changes", async () => {
    const f = await fixture(), connected = await attachment(f), { port } = proxy(f, () => connected.lease);
    const identity = { sessionId: "native-session", cwd: f.cwd };
    const first = await port.readHistory(identity);
    expect(first?.native.revision).toBe("a".repeat(64));
    const encoded = vi.spyOn(SidecarRuntimeChannel.prototype, "encodeBody");
    f.readHistory.mockClear();
    await expect(port.readHistory({ ...identity, knownRevision: "a".repeat(64) })).resolves.toBeNull();
    expect(f.readHistory).toHaveBeenCalledOnce();
    expect(encoded).toHaveBeenLastCalledWith({ status: "ok", runtimeVersion: null, value: null }, "antigravity_runtime/history");
    const childId = "ec2e00ac-87cb-48ab-9240-26e19de7e980";
    const updated: AntigravityHistory = { ...identity, native: { executions: [], executorReceiptsOmitted: true, revision: "b".repeat(64),
      steps: [
        { index: 0, type: 132, status: 3, hasSubtrajectory: false, executionId: "launch", subagents: [{ sessionId: childId, state: "failed" }] },
        { index: 1, type: 17, status: 3, hasSubtrajectory: false, standaloneSystemDiagnostic: true, error: "Individual quota reached." },
        { index: 2, type: 101, status: 3, hasSubtrajectory: false, executionId: "report", failedSubagentSessionId: childId },
      ] } };
    f.readHistory.mockResolvedValue(updated);
    await expect(port.readHistory({ ...identity, knownRevision: "a".repeat(64) })).resolves.toEqual(updated);
    await expect(port.readHistory(identity)).resolves.toEqual(updated);
    expect(f.launched).not.toHaveBeenCalled();
  });
  it("rejects an unchanged response without a caller revision", async () => {
    const f = await fixture(), connected = await attachment(f), { port } = proxy(f, () => connected.lease);
    await port.connect();
    const host = (await f.hosts.lookup(f.configuration, connected.epoch))!;
    vi.spyOn(host, "readHistory").mockResolvedValue(null);
    await expect(port.readHistory({ sessionId: "native-session", cwd: f.cwd }))
      .rejects.toMatchObject({ code: "antigravity_history_revision_unproven" });
  });
  it("carries stranded pending receipts and requires native executor evidence in its versioned contract", () => {
    expect(antigravityRuntimeCapability.majorVersion).toBe(10);
    const stranded = { status: "pending", strandedAfterPermissionRejection: true };
    expect(antigravityOutcomeSchema.parse(stranded)).toEqual(stranded);
    const history = { sessionId: "session", cwd: "/workspace", native: { steps: [], revision: "a".repeat(64) } };
    expect(antigravityHistorySchema.safeParse(history).success).toBe(false);
    expect(antigravityHistorySchema.safeParse({ ...history, native: { ...history.native, executions: [] } }).success).toBe(true);
  });
  it("publishes normalized provider ownership through service status", async () => {
    const f = await fixture(), connected = await attachment(f);
    const { port } = proxy(f, () => connected.lease);
    await port.connect();
    const host = (await f.hosts.lookup(f.configuration, connected.epoch))!;
    const resourceId = `antigravity:${host.runtimeId}`;
    const resource = () => f.services.status().resources.find(value => value.resourceId === resourceId);
    expect(resource()).toEqual({ resourceId, kind: "provider", state: "idle", revision: host.snapshot().revision, blockers: [] });
    await port.create({ cwd: f.cwd, operationId: "create" });
    const retained = host.snapshot();
    expect(retained.retainedSessions).toHaveLength(1);
    expect(retained.blockers).toContain("unsettled_outcome");
    expect(resource()).toEqual({ resourceId, kind: "provider", state: retained.state,
      revision: retained.revision, blockers: retained.blockers });
  });
  it("refreshes stale child work for replacement and waits for the exact child's terminal continuation", async () => {
    const f = await fixture(), connected = await attachment(f), { port } = proxy(f, () => connected.lease);
    const identity = await port.create({ cwd: f.cwd, operationId: "create" });
    await port.acknowledgeCreation({ ...identity, operationId: "create" });
    const child = "8a54e222-1000-4000-8000-000000000002";
    const launch = { index: 0, type: 132, status: 3, hasSubtrajectory: false };
    const read = (state: "active" | "terminal", remaining: AntigravityHistory["native"]["steps"], revision: string) =>
      f.readHistory.mockResolvedValue({ ...identity, native: { executions: [], revision: revision.repeat(64),
        steps: [{ ...launch, subagents: [{ sessionId: child, state }] }, ...remaining] } });
    const resource = () => f.services.status().resources[0]!;
    const stop = () => f.services.stop({ expectedServiceIncarnation: f.services.serviceIncarnation, controllerEpoch: connected.epoch,
      expectedConfiguration: serviceConfiguration, expectedResourcesFingerprint: f.services.status().resourcesFingerprint, force: false, reason: "upgrade" });
    read("active", [], "b");
    await port.inspect();
    expect(resource().blockers).toEqual(["active_work"]);
    await expect(stop()).rejects.toThrow("sidecar_service_upgrade_blocked");
    read("terminal", [], "c");
    expect((await f.services.refreshStatus()).resources[0]!.blockers).toContain("active_work");
    // A foreground terminal without the child's matching delivery is still busy.
    const terminal = { index: 2, type: 15, status: 3, hasSubtrajectory: false,
      response: { text: "Done", thinking: "", stopReason: 2, toolCalls: [] } };
    read("terminal", [terminal], "d");
    await expect(stop()).rejects.toThrow("sidecar_service_upgrade_blocked");
    read("terminal", [{ index: 1, type: 101, status: 3, hasSubtrajectory: false,
      continuation: { id: "child-finished", kind: "agent_message", sender: child, recipient: identity.sessionId, content: "Done" } }, terminal], "e");
    expect(resource().state).toBe("active");
    expect((await f.services.refreshStatus()).resources[0]).toMatchObject({ state: "idle", blockers: [] });
    await stop();
    expect(f.services.status()).toMatchObject({ state: "stopped", resources: [] });
  });
  it("keeps a turn alive across controller loss and resumes exact retained outcomes", async () => {
    const f = await fixture(); const first = await attachment(f); let current = first.lease;
    const { port } = proxy(f, () => current);
    const identity = await port.create({ cwd: f.cwd, operationId: "create" }); const original = await port.attach(identity);
    await port.request({ handleId: original.handleId, operationId: "send", command: { type: "prompt", prompt: [{ type: "text", text: "wait" }] } });
    await first.disconnect();
    const second = await attachment(f); current = second.lease;
    await port.release({ handleId: original.handleId });
    const restored = await port.attachExisting(identity);
    expect(restored).toMatchObject({ handleId: original.handleId, generation: original.generation }); expect(f.launched).toHaveBeenCalledOnce();
    expect(await port.outcome({ handleId: original.handleId, operationId: "send" })).toEqual({ status: "pending" });
    await port.request({ handleId: original.handleId, operationId: "cancel", command: { type: "cancel" } });
    await vi.waitFor(async () => expect(await port.outcome({ handleId: original.handleId, operationId: "send" })).toMatchObject({ status: "completed", result: { stopReason: "cancelled" } }));
    await port.close(); expect((await f.hosts.lookupRetained("backend", second.epoch))?.snapshot().retainedSessions).toHaveLength(1);
  });
  it("restores a new main-side proxy without launching a replacement or replaying input", async () => {
    const f = await fixture(), first = await attachment(f); const initial = proxy(f, () => first.lease);
    const identity = await initial.port.create({ cwd: f.cwd, operationId: "create" }); const original = await initial.port.attach(identity);
    await initial.port.close(); await first.disconnect();
    const second = await attachment(f); const resumed = proxy(f, () => second.lease);
    expect(await resumed.port.attachExisting(identity)).toMatchObject({ handleId: original.handleId, generation: original.generation });
    expect(resumed.runtime.acquire).not.toHaveBeenCalled(); expect(resumed.runtime.acquireExisting).toHaveBeenCalledOnce(); expect(f.launched).toHaveBeenCalledOnce();
    // The same retained owner can regain ordinary authority only after exact
    // current-configuration lookup; it never starts a competing runtime.
    await resumed.port.request({ handleId: original.handleId, operationId: "send", command: { type: "prompt", prompt: [{ type: "text", text: "hello" }] } });
    await vi.waitFor(async () => expect(await resumed.port.outcome({ handleId: original.handleId, operationId: "send" })).toMatchObject({ status: "completed" }));
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("refuses to inspect a different native profile for a fresh proxy during upgrade reconciliation", async () => {
    const f = await fixture(), connected = await attachment(f);
    const original = proxy(f, () => connected.lease);
    await original.port.create({ cwd: f.cwd, operationId: "create" });
    const configuration = { ...f.configuration, geminiDirectory: "/other-profile" };
    const runtime = { acquire: vi.fn(), acquireExisting: vi.fn(async () => connected.lease) };
    const current = new AntigravityRemotePort({ configuration, sidecarRuntime: runtime });
    cleanup.push(() => current.close());
    await expect(current.inspect()).rejects.toMatchObject({ code: "antigravity_configuration_scope_denied" });
    expect(runtime.acquire).not.toHaveBeenCalled();
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("fences a changed service incarnation rather than ensuring a replacement runtime", async () => {
    const f = await fixture(), first = await attachment(f); let lease = first.lease; const { port } = proxy(f, () => lease);
    const identity = await port.create({ cwd: f.cwd, operationId: "create" }); await first.disconnect();
    const second = await attachment(f); lease = { ...second.lease, serviceIncarnation: "replacement-service" };
    await expect(port.attachExisting(identity)).rejects.toMatchObject({ code: "antigravity_runtime_incarnation_changed", delivery: "sent_outcome_unknown" });
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("releases handles of a replaced service locally without contacting the successor", async () => {
    const f = await fixture(), first = await attachment(f); let lease = first.lease; const { port, runtime } = proxy(f, () => lease);
    const identity = await port.create({ cwd: f.cwd, operationId: "create" }); const { handleId } = await port.attach(identity);
    await first.disconnect();
    // The carrier alone does not prove replacement.
    expect(port.serviceReplaced).toBe(false);
    const second = await attachment(f); lease = { ...second.lease, serviceIncarnation: "replacement-service" };
    const call = vi.spyOn(second.lease.channel, "call");
    await expect(port.release({ handleId: "unknown-handle" })).rejects.toMatchObject({ code: "antigravity_runtime_incarnation_changed" });
    expect(port.serviceReplaced).toBe(true);
    await expect(port.release({ handleId })).resolves.toBeUndefined();
    await expect(port.release({ handleId })).resolves.toBeUndefined();
    await expect(port.inspect()).rejects.toMatchObject({ code: "antigravity_runtime_incarnation_changed" });
    expect(call).not.toHaveBeenCalled();
    // Once proven, release no longer needs any carrier.
    runtime.acquireExisting.mockRejectedValue(new Error("sidecar_unavailable"));
    await expect(port.release({ handleId })).resolves.toBeUndefined();
    await expect(port.release({ handleId: "unknown-handle" })).rejects.toMatchObject({ code: "antigravity_runtime_incarnation_changed" });
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("accepts only the pinned service's confirmed retirement for a handle owned by this port", async () => {
    const f = await fixture(), first = await attachment(f), { port, runtime } = proxy(f, () => first.lease);
    const identity = await port.create({ cwd: f.cwd, operationId: "create" });
    const { handleId } = await port.attach(identity);
    await first.disconnect();
    runtime.acquireExisting.mockRejectedValue(new Error("sidecar_intentionally_disconnected"));
    port.confirmServiceRetired("another-service");
    await expect(port.release({ handleId })).rejects.toThrow("sidecar_intentionally_disconnected");
    expect(port.serviceReplaced).toBe(false);
    const status = f.services.status();
    await f.services.stop({ expectedServiceIncarnation: status.serviceIncarnation, controllerEpoch: status.controllerEpoch,
      expectedConfiguration: status.desiredConfiguration, expectedResourcesFingerprint: status.resourcesFingerprint, force: true, reason: "upgrade" });
    port.confirmServiceRetired(status.serviceIncarnation);
    await expect(port.release({ handleId })).resolves.toBeUndefined();
    await expect(port.release({ handleId: "foreign" })).rejects.toMatchObject({ code: "antigravity_runtime_incarnation_changed" });
    expect(runtime.acquireExisting).toHaveBeenCalledOnce();
    await expect(port.probeArchiveOwner(identity)).rejects.toThrow("sidecar_intentionally_disconnected");
    expect(runtime.acquire).toHaveBeenCalledOnce();
  });
  it.each(["lost release", "host stopped"] as const)("recovers exact handle release across a carrier change on the same service (%s)", async scenario => {
    const f = await fixture(), first = await attachment(f), { port, runtime } = proxy(f, () => first.lease);
    const identity = await port.create({ cwd: f.cwd, operationId: "create" });
    const { handleId } = await port.attach(identity);
    await port.acknowledgeCreation({ ...identity, operationId: "create" });
    if (scenario === "lost release") {
      const call = first.channel.call.bind(first.channel);
      vi.spyOn(first.channel, "call").mockImplementationOnce(async (...args) => { await call(...args); throw new Error("reply lost"); });
      await expect(port.release({ handleId })).rejects.toMatchObject({ delivery: "sent_outcome_unknown" });
      expect((await port.inspect()).retainedSessions).toEqual([]);
    }
    const administration = proxy(f, () => first.lease).port;
    await administration.stop({ expectedRevision: (await administration.inspect()).revision, force: true });
    await first.disconnect();
    runtime.acquireExisting.mockRejectedValueOnce(new Error("carrier unavailable"));
    await expect(port.release({ handleId })).rejects.toThrow("carrier unavailable");
    expect(port.serviceReplaced).toBe(false);
    const next = await attachment(f, "recovery");
    runtime.acquireExisting.mockResolvedValue(next.lease);
    await expect(port.release({ handleId })).resolves.toBeUndefined();
    expect(next.release).toHaveBeenCalledOnce();
    await expect(port.release({ handleId: "foreign" })).rejects.toMatchObject({ code: "antigravity_session_unknown" });
    expect(port.serviceReplaced).toBe(false);
    expect(runtime.acquire).toHaveBeenCalledOnce();
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("reacquires normal service authority before promoting a retained recovery carrier", async () => {
    const f = await fixture(), first = await attachment(f), initial = proxy(f, () => first.lease);
    const identity = await initial.port.create({ cwd: f.cwd, operationId: "create" }); const original = await initial.port.attach(identity);
    await initial.port.close(); await first.disconnect();
    const recovery = await attachment(f, "recovery"), resumed = proxy(f, () => recovery.lease);
    expect(await resumed.port.attachExisting(identity)).toMatchObject({ handleId: original.handleId });
    resumed.runtime.acquire.mockImplementationOnce(async () => (await attachment(f)).lease);
    await resumed.port.request({ handleId: original.handleId, operationId: "send", command: { type: "prompt", prompt: [{ type: "text", text: "hello" }] } });
    await vi.waitFor(async () => expect(await resumed.port.outcome({ handleId: original.handleId, operationId: "send" })).toMatchObject({ status: "completed" }));
    expect(resumed.runtime.acquire).toHaveBeenCalledOnce(); expect(recovery.release).toHaveBeenCalledOnce(); expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("distinguishes a changed startup contract from exact retained lookup", async () => {
    const f = await fixture(), connected = await attachment(f);
    const host = await f.hosts.ensure(f.configuration, connected.epoch);
    const changed = { ...f.configuration, startupEnvironmentVariables: { NOTE: { kind: "literal" as const, value: "changed" } } };
    await expect(f.hosts.ensure(changed, connected.epoch)).rejects.toMatchObject({ code: "antigravity_configuration_restart_required" });
    await expect(f.hosts.lookup(changed, connected.epoch)).resolves.toBe(host);
    expect(f.createHost).toHaveBeenCalledOnce();
  });
  it("denies wrong scope and the previous capability before execution", async () => {
    const f = await fixture(), connected = await attachment(f, "normal", 9);
    await expect(f.hosts.ensure({ ...f.configuration, principalId: "wrong" }, connected.epoch)).rejects.toMatchObject({ code: "antigravity_configuration_scope_denied" });
    const { port } = proxy(f, () => connected.lease);
    await expect(port.create({ cwd: f.cwd, operationId: "create" })).rejects.toMatchObject({ code: "antigravity_remote_unsupported" });
    expect(f.createHost).not.toHaveBeenCalled();
  });
  it("retains ownership after uncertain cleanup and rejects a competing replacement", async () => {
    const f = await fixture(), connected = await attachment(f), { port } = proxy(f, () => connected.lease);
    await port.create({ cwd: f.cwd, operationId: "create" }); const before = await port.inspect();
    f.failCleanup(true);
    try {
      await expect(port.stop({ expectedRevision: before.revision, force: true })).rejects.toMatchObject({ code: "antigravity_cleanup_unproven" });
      const retained = await port.inspect(); expect(retained.blockers).toContain("cleanup_unproven");
      await expect(port.attach({ sessionId: "different", cwd: f.cwd })).rejects.toMatchObject({ code: "antigravity_cleanup_unproven", delivery: "not_sent" });
      expect(f.createHost).toHaveBeenCalledOnce();
    } finally { f.failCleanup(false); }
  });
});
class Queue implements AsyncIterable<SidecarFrame> {
  readonly values: SidecarFrame[] = []; readonly waiters: ((value: IteratorResult<SidecarFrame>) => void)[] = []; ended = false;
  push(value: SidecarFrame) { const waiter = this.waiters.shift(); waiter ? waiter({ value, done: false }) : this.values.push(value); }
  end() { this.ended = true; for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true }); }
  [Symbol.asyncIterator](): AsyncIterator<SidecarFrame> { return { next: async () => { const value = this.values.shift(); return value ? { value, done: false } : this.ended ? { value: undefined, done: true } : await new Promise(resolve => this.waiters.push(resolve)); } }; }
}
class Transport implements SidecarFrameTransport {
  readonly assurance = { kind: "memory", carrierGeneration: 1 }; readonly frames = new Queue(); readonly closed: Promise<SidecarTransportClosure>;
  resolve!: (value: SidecarTransportClosure) => void; peer?: Transport;
  constructor() { this.closed = new Promise(resolve => { this.resolve = resolve; }); }
  commitCompression(_mode: "none" | "zstd") {}
  async send(bytes: Uint8Array, _options: SidecarFrameSendOptions) {
    if (!this.peer || this.frames.ended) throw new SidecarFrameWriteError("closed", "not_sent"); this.peer.frames.push({ bytes: Uint8Array.from(bytes) }); return { disposition: "sent" as const };
  }
  async close(reason: string) { this.frames.end(); this.resolve({ reason }); if (this.peer) { this.peer.frames.end(); this.peer.resolve({ reason }); } }
}
