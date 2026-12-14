import { describe, expect, it, vi } from "vitest";
import {
  createEnvironmentOwnedProcessIdentity,
  type EnvironmentProcessClosure,
} from "../../src/server/execution/environment-channel.js";
import { runOwnedProcessProbe } from "../../src/server/execution/owned-process-probe.js";

function probe(options: {
  output?: string;
  errorCode?: string;
  exitCode?: number;
  beforeExit?: boolean;
  failCleanup?: boolean;
  abortDuringCleanup?: boolean;
} = {}) {
  const scope = { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" };
  const executable = { kind: "executable", canonicalPath: process.execPath } as const;
  const controller = new AbortController();
  const closed = options.beforeExit ? new Promise<EnvironmentProcessClosure>(() => {})
    : Promise.resolve<EnvironmentProcessClosure>({ reason: "exit", exitCode: options.exitCode ?? 0, signal: null });
  const close = vi.fn(async () => {
    if (options.failCleanup) throw new Error("cleanup failed");
    if (options.abortDuringCleanup) controller.abort(new Error("cancelled"));
  });
  async function* output() {
    yield Buffer.from(options.output ?? "v1\n");
    throw Object.assign(new Error("read failed"), { code: options.errorCode ?? "ERR_STREAM_PREMATURE_CLOSE" });
  }
  async function* empty() {}
  const result = runOwnedProcessProbe({
    channels: { openOwnedProcess: async () => ({
      identity: createEnvironmentOwnedProcessIdentity({
        kind: "owned_process", scope, channelId: "probe", executable,
        providerProcessIdentity: { type: "local_process_group", processId: 1234, processGroupId: 1234 },
      }),
      stdout: output(), stderr: empty(), closed, closeStdin() {}, async writeStdin() {}, close,
    }) },
    scope,
    prepared: { kind: "owned_process", scope, executable, workingDirectory: { kind: "directory", canonicalPath: process.cwd() } },
    arguments: ["--version"], environment: {}, signal: controller.signal,
    outputLimitBytes: 8, outputLimitCode: "too_large",
  });
  return { result, close };
}

describe("bounded version probe pipe cleanup", () => {
  it("returns only completed lines after a clean exit and verified cleanup", async () => {
    const { result, close } = probe();
    await expect(result).resolves.toEqual({ exitCode: 0, stdout: Buffer.from("v1\n"), stderr: Buffer.alloc(0) });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    { output: "v1" },
    { beforeExit: true },
    { errorCode: "EIO" },
  ])("rejects a truncated line, premature interruption or real read failure %o", async options => {
    const { result, close } = probe(options);
    await expect(result).rejects.toThrow("read failed");
    expect(close).toHaveBeenCalledOnce();
  });

  it("preserves nonzero exit status without trusting truncated bytes", async () => {
    await expect(probe({ exitCode: 17, output: "v1" }).result).resolves.toMatchObject({ exitCode: 17, stdout: Buffer.alloc(0) });
  });

  it("does not admit output on overflow, cleanup failure or cancellation", async () => {
    await expect(probe({ output: "oversized\n" }).result).rejects.toThrow("too_large");
    await expect(probe({ failCleanup: true }).result).rejects.toThrow("environment_owned_process_cleanup_unconfirmed");
    await expect(probe({ abortDuringCleanup: true }).result).rejects.toThrow("cancelled");
  });
});
