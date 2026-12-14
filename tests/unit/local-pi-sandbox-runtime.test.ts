import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEnvironmentOwnedProcessIdentity } from "../../src/server/execution/environment-channel.js";
import { LocalEnvironmentChannelProvider } from "../../src/server/execution/local-environment-channel.js";
import type { PiSandboxAllocation } from "../../src/server/pi-sandbox/contracts.js";
import { LocalPiSandboxRuntime } from "../../src/server/pi-sandbox/local-pi-sandbox-runtime.js";
import { SidecarClientSession } from "../../src/server/sidecar/sidecar-client-session.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const action of cleanup.splice(0).reverse()) await action();
});

// Exercise the worker ownership contract without invoking Bubblewrap.
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "sedes-pi-worker-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  vi.stubEnv("HOME", root);
  const search = path.join(root, ".pi", "agent", "bin");
  await mkdir(search, { recursive: true });
  for (const name of ["rg", "fd"]) await writeFile(path.join(search, name), "fixture", { mode: 0o700 });
  const executablePath = path.join(root, "worker.mjs");
  await writeFile(executablePath, "fixture");
  const allocation: PiSandboxAllocation = {
    allocationId: "allocation",
    scope: { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "local", backendInstanceId: "pi" },
    applicationThreadId: "thread", sourceWorkspaceId: "source",
    hostHomePath: path.join(root, "home"), hostWorkspacePath: path.join(root, "home", "workspace"),
    serviceCwd: root, networkMode: "isolated", workspaceAccess: "writable_clone",
  };
  await mkdir(allocation.hostWorkspacePath, { recursive: true });
  const channels = new LocalEnvironmentChannelProvider({ scope: allocation.scope, executionEnvironmentId: allocation.scope.executionEnvironmentId });
  cleanup.push(() => channels.close());
  const open = vi.spyOn(channels, "openOwnedProcess").mockRejectedValue(new Error("unexpected_worker_launch"));
  const runtime = new LocalPiSandboxRuntime({
    channels, environmentLabel: "local", bubblewrapExecutablePath: process.execPath,
    workerNodePath: process.execPath, systemMounts: ["/usr"],
    workerArtifact: { executablePath, buildId: "test", sha256: createHash("sha256").update("fixture").digest("hex") },
  });
  return { allocation, open, runtime };
}

function mockWorker(open: Awaited<ReturnType<typeof fixture>>["open"]) {
  const close = vi.fn(async (_reason: string) => {});
  const writeStdin = vi.fn(async () => {});
  async function* emptyPipe() {}
  open.mockImplementation(async (scope, input) => ({
    identity: createEnvironmentOwnedProcessIdentity({
      kind: "owned_process", scope, channelId: "worker", executable: input.prepared.executable,
      providerProcessIdentity: { type: "local_process_group", processId: 1234, processGroupId: 1234 },
    }),
    stdout: emptyPipe(), stderr: emptyPipe(),
    closed: Promise.resolve({ reason: "exit", exitCode: 1, signal: null }),
    writeStdin, closeStdin() {}, close,
  }));
  return { close, writeStdin };
}

describe.runIf(process.platform === "linux")("local Pi SDK worker ownership", () => {
  it("blocks replacement and reports uncertainty if startup cleanup fails before handing out a channel", async () => {
    const { allocation, open, runtime } = await fixture();
    open.mockRejectedValueOnce(new Error("environment_owned_process_cleanup_unconfirmed"));
    await expect(runtime.acquire(allocation)).rejects.toThrow("environment_owned_process_cleanup_unconfirmed");
    await expect(runtime.acquire(allocation)).rejects.toThrow("environment_owned_process_cleanup_unconfirmed");
    expect(open).toHaveBeenCalledOnce();
    await expect(runtime.close()).rejects.toThrow("pi_sandbox_worker_cleanup_unproven");
    await expect(runtime.acquire(allocation)).rejects.toThrow("pi_sandbox_runtime_closed");
  });

  it("retains a failed handshake's channel and retries cleanup on shutdown before releasing ownership", async () => {
    const { allocation, open, runtime } = await fixture();
    const { close, writeStdin } = mockWorker(open);
    writeStdin.mockRejectedValueOnce(new Error("handshake failed"));
    close.mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(runtime.acquire(allocation)).rejects.toThrow("environment_owned_process_cleanup_unconfirmed");
    await expect(runtime.acquire(allocation)).rejects.toThrow("environment_owned_process_cleanup_unconfirmed");
    expect(open).toHaveBeenCalledOnce();
    await runtime.close();
    expect(close.mock.calls).toEqual([["pi_sandbox_worker_handshake_failed"], ["pi_sandbox_runtime_closed"]]);
  });

  it("retires the same scoped worker after its last operation finishes and permits a fresh generation", async () => {
    const { allocation, open, runtime } = await fixture();
    const { close } = mockWorker(open);
    let finishCleanup!: () => void;
    close.mockImplementationOnce(() => new Promise<void>(resolve => { finishCleanup = resolve; }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const call = vi.fn(() => pending);
    vi.spyOn(SidecarClientSession, "start").mockResolvedValue({ call, close: async () => {} } as unknown as SidecarClientSession);
    const lease = await runtime.acquire(allocation);
    await expect(runtime.acquire({ ...allocation, scope: { ...allocation.scope, backendInstanceId: "other" } }))
      .rejects.toThrow("pi_sandbox_allocation_identity_changed");
    const read = lease.contextReader.read();
    await lease.release();
    expect(call).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    finish();
    await read;
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    const replacement = runtime.acquire(allocation);
    await Promise.resolve();
    expect(open).toHaveBeenCalledOnce();
    finishCleanup();
    await (await replacement).release();
    expect(open).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    await runtime.close();
  });

  it("cancels a pending worker launch when shutdown begins", async () => {
    const { allocation, open, runtime } = await fixture();
    let started!: () => void;
    const opening = new Promise<void>(resolve => { started = resolve; });
    open.mockImplementationOnce(async (_scope, _input, signal) => {
      started();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw signal.reason;
    });
    const lease = runtime.acquire(allocation);
    await opening;
    const stopped = runtime.close();
    await expect(lease).rejects.toThrow("pi_sandbox_runtime_closed");
    await stopped;
    await expect(runtime.acquire(allocation)).rejects.toThrow("pi_sandbox_runtime_closed");
    expect(open).toHaveBeenCalledOnce();
  });
});
