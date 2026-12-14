import { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SidecarOutboundStream } from "../../src/internal/sidecar-protocol/index.js";
import type { SidecarLaunchRecorder } from "../../src/server/sidecar/sidecar-launch-ledger.js";
import { WorkspaceToolsShellHost } from "../../src/server/sidecar/workspace-tools-shell-host.js";

const supportsShell = process.platform === "linux" || process.platform === "darwin";

it.skipIf(supportsShell)("rejects workspace Bash before launch on unsupported hosts", async () => {
  const armOwnedProcess = vi.fn(async () => { throw new Error("must_not_launch"); });
  const fixture = shellFixture({ armOwnedProcess });
  await expect(fixture.host.handlers.start(request("exit 0"), context()))
    .rejects.toThrow("workspace_tools_shell_unsupported");
  expect(armOwnedProcess).not.toHaveBeenCalled();
  expect(fixture.openedStreams).toBe(0);
});

describe.skipIf(!supportsShell)("workspace tools shell host", () => {
  it("cannot start a shell when the service cannot record its launch intent", async () => {
    const fixture = shellFixture({ armOwnedProcess: async () => { throw new Error("coverage_write_failed"); } });
    await expect(fixture.host.handlers.start(request("exit 0"), context())).rejects.toThrow("coverage_write_failed");
    expect(fixture.openedStreams).toBe(0);
    expect(fixture.host.activeProcessCount()).toBe(0);
  });
  it("settles an unspawned intent when the attachment changes during admission", async () => {
    const recordSpawn = vi.fn(async () => {});
    const complete = vi.fn(async () => {});
    const fixture = shellFixture({
      armOwnedProcess: async () => {
        fixture.host.detach();
        return { recordSpawn, complete };
      },
    });
    await expect(fixture.host.handlers.start(request("exit 0"), context())).rejects.toThrow("sidecar_controller_stale");
    expect(fixture.openedStreams).toBe(0);
    expect(recordSpawn).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
  });

  it("settles a failed spawn without inventing a process identity", async () => {
    const recordSpawn = vi.fn(async () => {});
    const complete = vi.fn(async () => {});
    const fixture = shellFixture({
      cwd: `/tmp/missing-shell-cwd-${randomUUID()}`,
      armOwnedProcess: async () => ({ recordSpawn, complete }),
    });
    await fixture.host.handlers.start(request("exit 0"), context());
    await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1));
    expect(fixture.terminals[0]).toMatchObject({ outcome: "spawn_failed", exitCode: null });
    expect(recordSpawn).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    expect(fixture.releases).toBe(1);
  });

  it.each(["EMFILE", "ENFILE"])("settles %s without stdio, exit or close and preserves one failed job receipt", async code => {
    const recordSpawn = vi.fn(async () => {});
    const complete = vi.fn(async () => {});
    const fixture = shellFixture({ armOwnedProcess: async () => ({ recordSpawn, complete }) });
    const shell = request("exit 0");
    const spawn = vi.spyOn(ChildProcess.prototype as unknown as { spawn(): number }, "spawn")
      .mockImplementationOnce(function (this: ChildProcess) {
        process.nextTick(() => this.emit("error", Object.assign(new Error("spawn failed"), { code })));
        return -1;
      });
    try {
      await fixture.host.handlers.start(shell, context());
      await new Promise(resolve => setImmediate(resolve));
      await fixture.host.handlers.start(shell, context());
      expect(spawn).toHaveBeenCalledOnce();
      expect(fixture.terminals).toEqual([expect.objectContaining({ outcome: "spawn_failed", exitCode: null })]);
      expect(recordSpawn).not.toHaveBeenCalled();
      expect(complete).toHaveBeenCalledOnce();
      expect(fixture.releases).toBe(1);
      expect(fixture.host.activeProcessCount()).toBe(0);
      await expect(fixture.host.handlers.inspect({ streamId: shell.streamId }, context())).resolves.toMatchObject({
        state: "completed", terminal: { outcome: "spawn_failed" },
      });
    } finally {
      spawn.mockRestore();
      await fixture.host.close();
    }
  });

  it("notifies cleanup failure but keeps a failed spawn receipt when the no-spawn write fails", async () => {
    const recordSpawn = vi.fn(async () => {});
    const complete = vi.fn(async () => { throw new Error("no_spawn_write_failed"); });
    const fixture = shellFixture({ armOwnedProcess: async () => ({ recordSpawn, complete }) });
    const shell = request("exit 0");
    const spawn = vi.spyOn(ChildProcess.prototype as unknown as { spawn(): number }, "spawn")
      .mockImplementationOnce(() => { throw new Error("spawn failed"); });
    try {
      await expect(fixture.host.handlers.start(shell, context())).rejects.toThrow("workspace_tools_shell_cleanup_unproven");
      expect(recordSpawn).not.toHaveBeenCalled();
      expect(complete).toHaveBeenCalledOnce();
      expect(fixture.releases).toBe(1);
      expect(fixture.cleanupFailures).toHaveLength(1);
      expect(fixture.host.activeProcessCount()).toBe(0);
      await expect(fixture.host.handlers.inspect({ streamId: shell.streamId }, context())).resolves.toMatchObject({
        state: "completed", terminal: { outcome: "spawn_failed" },
      });
      await expect(fixture.host.handlers.acknowledge({ streamId: shell.streamId }, context())).resolves.toEqual({ acknowledged: true });
      expect(fixture.host.unsettledReceiptCount()).toBe(0);
    } finally { spawn.mockRestore(); }
  });

  it("keeps cancellation available during recording and settles only after cleanup and the write", async () => {
    let finish!: () => void;
    const durable = new Promise<void>(resolve => { finish = resolve; });
    const recordSpawn = vi.fn((_pid: number) => durable);
    const complete = vi.fn(async () => {});
    const fixture = shellFixture({ armOwnedProcess: async () => ({ recordSpawn, complete }) });
    const shell = request("sleep 8");
    try {
      await fixture.host.handlers.start(shell, context());
      expect(recordSpawn).toHaveBeenCalledOnce();
      const pid = recordSpawn.mock.calls[0]![0];
      await fixture.host.handlers.cancel({ streamId: shell.streamId }, context());
      await vi.waitFor(() => expect(() => process.kill(-pid, 0)).toThrow());
      expect(complete).not.toHaveBeenCalled();
      expect(fixture.terminals).toHaveLength(0);
      finish();
      await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1));
      expect(fixture.terminals[0]).toMatchObject({ outcome: "cancelled" });
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      finish();
      await fixture.host.close();
    }
  });

  it("keeps a real exit result when recording fails after reaping", async () => {
    let fail!: () => void;
    const durable = new Promise<void>((_, reject) => { fail = () => reject(new Error("record_failed")); });
    const recordSpawn = vi.fn((_pid: number) => durable);
    const complete = vi.fn(async () => {});
    const fixture = shellFixture({ armOwnedProcess: async () => ({ recordSpawn, complete }) });
    try {
      await fixture.host.handlers.start(request("exit 7"), context());
      const pid = recordSpawn.mock.calls[0]![0];
      await vi.waitFor(() => expect(() => process.kill(-pid, 0)).toThrow());
      expect(fixture.terminals).toHaveLength(0);
      fail();
      await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1));
      expect(fixture.terminals[0]).toMatchObject({ outcome: "exited", exitCode: 7 });
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      fail();
      await fixture.host.close();
    }
  });

  it("cancels only the failed launch if recording fails after Bash starts", async () => {
    const failed = vi.fn(async (_pid: number) => { throw new Error("record_failed"); });
    const completed = vi.fn(async () => {});
    const other = vi.fn(async (_pid: number) => {});
    const otherCompleted = vi.fn(async () => {});
    let first = true;
    const fixture = shellFixture({
      armOwnedProcess: async () => {
        if (!first) return { recordSpawn: other, complete: otherCompleted };
        first = false;
        return { recordSpawn: failed, complete: completed };
      },
    });
    const shell = request("sleep 8");
    try {
      await fixture.host.handlers.start(shell, context());
      await fixture.host.handlers.start(request("sleep 8"), context());
      await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1));
      expect(fixture.terminals[0]).toMatchObject({ outcome: "cancelled" });
      expect(() => process.kill(-failed.mock.calls[0]![0], 0)).toThrow();
      expect(completed).toHaveBeenCalledOnce();
      expect(process.kill(-other.mock.calls[0]![0], 0)).toBe(true);
      expect(otherCompleted).not.toHaveBeenCalled();
    } finally { await fixture.host.stop(true); }
    expect(otherCompleted).toHaveBeenCalledOnce();
  });

  it("applies per-shell variables and explicit unsets without leaking to another shell", async () => {
    const fixture = shellFixture();
    try {
      const first = { ...request('printf "%s|%s" "$TASK_VALUE" "${LANG-unset}"'), environmentIdentity: randomUUID(), environmentVariables: { TASK_VALUE: "first", LANG: null } };
      const second = { ...request('printf "%s|%s" "${TASK_VALUE-unset}" "$LANG"') };
      await Promise.all([fixture.host.handlers.start(first, context()), fixture.host.handlers.start(second, context())]);
      await vi.waitFor(() => expect(fixture.host.activeProcessCount()).toBe(0));
      const a = await fixture.host.handlers.inspect({ streamId: first.streamId }, context());
      const b = await fixture.host.handlers.inspect({ streamId: second.streamId }, context());
      expect(Buffer.from(a.stdoutBase64, "base64").toString()).toBe("first|unset");
      expect(Buffer.from(b.stdoutBase64, "base64").toString()).toBe("unset|C");
      expect(JSON.stringify(fixture.host.abandonmentEvidence())).not.toContain("TASK_VALUE");
      expect(fixture.admissionPayloads[0]).toMatchObject({ environmentIdentity: first.environmentIdentity, environmentNames: ["LANG", "TASK_VALUE"] });
      expect(fixture.admissionPayloads[0]).not.toHaveProperty("environmentVariables");
      expect(JSON.stringify(fixture.admissionPayloads)).not.toContain('"first"');
      // A repeated identity recovers its original operation without hashing rotated values.
      await fixture.host.handlers.start({ ...first, environmentVariables: { TASK_VALUE: "rotated-secret", LANG: null } }, context());
      await expect(fixture.host.handlers.start({ ...first, environmentIdentity: randomUUID() }, context())).rejects.toThrow("operation_id_reused");
    } finally { await fixture.host.close(); }
  });

  it("forced stop terminates admitted commands and preserves outcome identity without awaiting acknowledgement", async () => {
    const fixture = shellFixture();
    const shell = request("sleep 30");
    await fixture.host.handlers.start(shell, context());
    await fixture.host.stop(true);
    expect(fixture.host.activeProcessCount()).toBe(0);
    expect(fixture.host.abandonmentEvidence()).toMatchObject({ operations: [expect.objectContaining({ operationId: shell.operationId, streamId: shell.streamId,
      terminal: expect.objectContaining({ outcome: "cancelled" }) })] });
    expect(JSON.stringify(fixture.host.abandonmentEvidence())).not.toContain("sleep 30");
  });
  it("keeps the command alive and retains a bounded result after carrier loss without output credit", async () => {
    const fixture = shellFixture({ blockOutput: true });
    const controller = new AbortController();
    const shell = request(
      "printf before; sleep 0.05; printf after; head -c 100000 /dev/zero",
      1,
    );
    await fixture.host.handlers.start(shell, context(controller));
    await vi.waitFor(() => expect(fixture.sendStarted).toBe(true));
    fixture.host.detach();
    controller.abort(new Error("sidecar_protocol_peer_closed"));
    await vi.waitFor(() => expect(fixture.host.activeProcessCount()).toBe(0), {
      timeout: 2000,
    });
    const result = await fixture.host.handlers.inspect(
      { streamId: shell.streamId },
      context(),
    );
    expect(result).toMatchObject({
      state: "completed",
      terminal: { outcome: "exited", exitCode: 0, truncated: true },
    });
    expect(
      Buffer.from(result.stdoutBase64, "base64").subarray(0, 11).toString(),
    ).toBe("beforeafter");
    expect(Buffer.from(result.stdoutBase64, "base64").byteLength).toBe(65536);
    expect(result.previewOmittedBytes).toBe(100011 - 65536);
    expect(fixture.terminals).toHaveLength(0);
    expect(fixture.host.snapshot().blockers).toContain("unsettled_outcome");
    const revision = fixture.host.snapshot().revision;
    await expect(
      fixture.host.handlers.acknowledge(
        { streamId: shell.streamId },
        context(),
      ),
    ).resolves.toEqual({ acknowledged: true });
    expect(fixture.host.snapshot()).toMatchObject({
      state: "idle",
      blockers: [],
    });
    expect(fixture.host.snapshot().revision).not.toBe(revision);
    fixture.releaseOutput();
    await fixture.host.close();
  });

  it("does not acknowledge a running command and keeps explicit cancellation working after detach", async () => {
    const fixture = shellFixture();
    const shell = request("sleep 30");
    await fixture.host.handlers.start(shell, context());
    fixture.host.detach();
    await expect(
      fixture.host.handlers.acknowledge(
        { streamId: shell.streamId },
        context(),
      ),
    ).resolves.toEqual({ acknowledged: false });
    await fixture.host.handlers.cancel({ streamId: shell.streamId }, context());
    await vi.waitFor(() => expect(fixture.host.activeProcessCount()).toBe(0));
    await expect(
      fixture.host.handlers.inspect({ streamId: shell.streamId }, context()),
    ).resolves.toMatchObject({
      state: "completed",
      terminal: { outcome: "cancelled" },
    });
    await expect(fixture.host.stop()).rejects.toThrow(
      "sidecar_resource_handoff_pending",
    );
    await fixture.host.handlers.acknowledge(
      { streamId: shell.streamId },
      context(),
    );
    await expect(fixture.host.stop()).resolves.toBeUndefined();
  });

  it("rejects a stale admission after resolving the remote cwd without launching", async () => {
    let current = true;
    const host = new WorkspaceToolsShellHost({
      resolveWorkspace: async () => {
        current = false;
        return { cwd: "/tmp", assertCurrent() {} };
      },
      captureAdmission: () => () => {
        if (!current) throw new Error("sidecar_controller_stale");
      },
      openStream: () => {
        throw new Error("must_not_open_stream");
      },
      admitOperation: async (_workspace, _operation, _payload, operation) =>
        await operation(),
    });
    await expect(
      host.handlers.start(request("printf never"), context()),
    ).rejects.toThrow("sidecar_controller_stale");
    expect(host.activeProcessCount()).toBe(0);
  });
  it("cleans remaining process-group members before normal terminal", async () => {
    const fixture = shellFixture();
    await fixture.host.handlers.start(
      request("sleep 30 >/dev/null 2>&1 & child=$!; echo $child; exit 0"),
      context(),
    );
    await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1), {
      timeout: 2_000,
    });
    const pid = Number(Buffer.concat(fixture.bytes).toString("utf8").trim());
    expect(Number.isInteger(pid)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(fixture.terminals[0]).toMatchObject({ outcome: "exited" });
    expect(fixture.releases).toBe(1);
  });

  it("cleans a TERM-resistant member holding Bash output open after leader exit", async () => {
    const fixture = shellFixture();
    try {
      await fixture.host.handlers.start(request("trap '' TERM; sleep 8 & echo $!; exit 0"), context());
      await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1), { timeout: 2_000 });
      const pid = Number(Buffer.concat(fixture.bytes).toString().trim());
      expect(pid).toBeGreaterThan(1);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(fixture.terminals[0]).toMatchObject({ outcome: "exited", exitCode: 0, truncated: false });
    } finally { await fixture.host.close(); }
  });

  it("bounds the drain without killing an escaped process holding stdout and stderr", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "sedes-shell-drain-"));
    const fixture = shellFixture({ cwd });
    // Release the detached fixture via its own directory, without signalling
    // a numeric PID after the owning test process's direct child was reaped.
    const command = `exec "${process.execPath}" -e '
      const child = require("node:child_process").spawn("/bin/bash",
        ["-c", "while [[ -d $PWD && $SECONDS -lt 8 ]]; do sleep 0.05; done"],
        { detached: true, stdio: ["ignore", "inherit", "inherit"] });
      console.log(child.pid);
      child.unref();'`;
    try {
      await fixture.host.handlers.start(request(command), context());
      await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1), { timeout: 2_000 });
      const pid = Number(Buffer.concat(fixture.bytes).toString().trim());
      expect(pid).toBeGreaterThan(1);
      expect(process.kill(pid, 0)).toBe(true);
      expect(fixture.terminals[0]).toMatchObject({ outcome: "output_limited", exitCode: 0, truncated: true });
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await fixture.host.close();
    }
  });

  it("emits terminal without receive credit after cancellation", async () => {
    const fixture = shellFixture({ blockOutput: true });
    const shell = request("trap '' TERM; printf x; sleep 30", 1);
    await fixture.host.handlers.start(shell, context());
    await vi.waitFor(() => expect(fixture.sendStarted).toBe(true));
    await fixture.host.handlers.cancel({ streamId: shell.streamId }, context());
    await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1), {
      timeout: 2_000,
    });
    expect(fixture.terminals[0]).toMatchObject({
      outcome: "cancelled",
      truncated: true,
    });
    expect(fixture.releases).toBe(1);
  });

  it("flushes credit-paced output before a graceful terminal", async () => {
    const fixture = shellFixture({ blockOutput: true });
    await fixture.host.handlers.start(request("printf buffered"), context());
    await vi.waitFor(() => expect(fixture.sendStarted).toBe(true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fixture.terminals).toHaveLength(0);
    fixture.releaseOutput();
    await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1), {
      timeout: 2_000,
    });
    expect(Buffer.concat(fixture.bytes).toString("utf8")).toBe("buffered");
    expect(fixture.terminals[0]).toMatchObject({
      outcome: "exited",
      emittedBytes: 8,
      omittedBytes: 0,
    });
  });

  it("terminates and settles active processes on host close", async () => {
    const fixture = shellFixture();
    await fixture.host.handlers.start(request("sleep 30"), context());
    await fixture.host.close();
    expect(fixture.terminals).toHaveLength(1);
    expect(fixture.terminals[0]).toMatchObject({ outcome: "cancelled" });
    expect(fixture.host.activeProcessCount()).toBe(0);
  });

  it("deduplicates the same operation and rejects payload reuse", async () => {
    const fixture = shellFixture();
    const shell = request("printf once");
    const first = await fixture.host.handlers.start(shell, context());
    const duplicate = await fixture.host.handlers.start(shell, context());
    expect(duplicate).toEqual(first);
    expect(fixture.openedStreams).toBe(1);
    await expect(
      fixture.host.handlers.start(
        { ...shell, command: "printf different" },
        context(),
      ),
    ).rejects.toMatchObject({ code: "workspace_tools_operation_id_reused" });
    await fixture.host.close();
  });

  it("fails shell admission when the shared operation ledger is full", async () => {
    const fixture = shellFixture({ operationCapacity: 0 });
    await expect(
      fixture.host.handlers.start(request("printf never"), context()),
    ).rejects.toMatchObject({ code: "workspace_tools_unavailable" });
    expect(fixture.openedStreams).toBe(0);
  });

  it("retains the start abort signal through terminal settlement", async () => {
    const fixture = shellFixture();
    const controller = new AbortController();
    await fixture.host.handlers.start(
      request("trap '' TERM; sleep 30"),
      context(controller),
    );
    controller.abort();
    await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1), {
      timeout: 2_000,
    });
    expect(fixture.terminals[0]).toMatchObject({ outcome: "cancelled" });
    expect(fixture.releases).toBe(1);
  });

  it("cleans a process when abort races spawn admission", async () => {
    const controller = new AbortController();
    const fixture = shellFixture({ abortOnLease: controller });
    await fixture.host.handlers.start(
      request("trap '' TERM; sleep 30"),
      context(controller),
    );
    await vi.waitFor(() => expect(fixture.terminals).toHaveLength(1), {
      timeout: 2_000,
    });
    expect(fixture.terminals[0]).toMatchObject({ outcome: "cancelled" });
    expect(fixture.host.activeProcessCount()).toBe(0);
  });

  it("keeps the intent and receipt unresolved when the kernel cannot verify the owned group", async () => {
    let pid: number | undefined;
    const complete = vi.fn(async () => {});
    const fixture = shellFixture({
      armOwnedProcess: async () => ({
        async recordSpawn(leader) { pid = leader; },
        complete,
      }),
    });
    const kill = process.kill.bind(process);
    const probe = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (pid && target === -pid && signal === 0)
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      return kill(target, signal);
    });
    try {
      const shell = request("exit 0");
      await fixture.host.handlers.start(shell, context());
      await vi.waitFor(() => expect(fixture.cleanupFailures).toHaveLength(1));
      expect(fixture.terminals).toHaveLength(0);
      expect(complete).not.toHaveBeenCalled();
      await expect(fixture.host.stop(true)).rejects.toThrow("workspace_tools_shell_cleanup_unproven");
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    } finally { probe.mockRestore(); }
  });

  it("observes cleanup-proof rejection on every fire-and-forget path", async () => {
    const complete = vi.fn(async () => { throw new Error("ledger_write_failed"); });
    const fixture = shellFixture({
      armOwnedProcess: async () => ({ recordSpawn: async () => {}, complete }),
    });
    const unhandled = vi.fn();
    process.once("unhandledRejection", unhandled);
    const shell = request("trap '' TERM; sleep 30");
    await fixture.host.handlers.start(shell, context());
    await fixture.host.handlers.cancel({ streamId: shell.streamId }, context());
    await vi.waitFor(() => expect(fixture.cleanupFailures).toHaveLength(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
    expect(fixture.terminals).toHaveLength(0);
    expect(complete).toHaveBeenCalledOnce();
    expect(fixture.host.snapshot().blockers).toContain("cleanup_unproven");
    await expect(fixture.host.handlers.inspect({ streamId: shell.streamId }, context()))
      .resolves.toMatchObject({ state: "unknown", terminal: null });
    await expect(fixture.host.handlers.acknowledge({ streamId: shell.streamId }, context()))
      .resolves.toEqual({ acknowledged: false });
    await expect(fixture.host.close()).rejects.toThrow(
      "workspace_tools_shell_cleanup_unproven",
    );
    process.removeListener("unhandledRejection", unhandled);
  });
});

function shellFixture(options?: {
  readonly blockOutput?: boolean;
  readonly armOwnedProcess?: SidecarLaunchRecorder["armOwnedProcess"];
  readonly cwd?: string;
  readonly operationCapacity?: number;
  readonly abortOnLease?: AbortController;
}) {
  const bytes: Buffer[] = [];
  const terminals: unknown[] = [];
  const admissionPayloads: unknown[] = [];
  let releases = 0;
  let sendStarted = false;
  let openedStreams = 0;
  const cleanupFailures: Error[] = [];
  let releaseOutput!: () => void;
  const outputGate = new Promise<void>((resolve) => {
    releaseOutput = resolve;
  });
  const operations = new Map<
    string,
    { readonly fingerprint: string; readonly settlement: Promise<unknown> }
  >();
  const stream: SidecarOutboundStream = {
    streamId: "unused",
    send: async (_channel, chunk) => {
      sendStarted = true;
      if (options?.blockOutput) {
        await outputGate;
      }
      bytes.push(Buffer.from(chunk));
    },
    terminal: async (payload) => {
      terminals.push(payload);
    },
  };
  const host = new WorkspaceToolsShellHost({
    ...(options?.armOwnedProcess ? { launchRecorder: { armOwnedProcess: options.armOwnedProcess } } : {}),
    resolveWorkspace: () => ({ cwd: options?.cwd ?? "/tmp", assertCurrent() {} }),
    openStream: () => {
      openedStreams += 1;
      return stream;
    },
    admitOperation: async (
      workspaceHandle,
      operationId,
      payload,
      operation,
    ) => {
      admissionPayloads.push(payload);
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({ workspaceHandle, payload }))
        .digest("hex");
      const prior = operations.get(operationId);
      if (
        prior?.fingerprint !== undefined &&
        prior.fingerprint !== fingerprint
      ) {
        throw Object.assign(new Error("workspace_tools_operation_id_reused"), {
          code: "workspace_tools_operation_id_reused",
        });
      }
      if (prior)
        return (await prior.settlement) as Awaited<
          ReturnType<typeof operation>
        >;
      if (operations.size >= (options?.operationCapacity ?? 65_536)) {
        throw Object.assign(new Error("workspace_tools_unavailable"), {
          code: "workspace_tools_unavailable",
        });
      }
      const settlement = operation();
      operations.set(operationId, { fingerprint, settlement });
      return await settlement;
    },
    retainLease: () => {
      options?.abortOnLease?.abort();
      return () => {
        releases += 1;
      };
    },
    environment: { HOME: "/tmp", PATH: "/usr/bin:/bin", LANG: "C" },
    limits: {
      terminationGraceMilliseconds: 30,
      drainMilliseconds: 30,
    },
    onCleanupFailure: (error) => cleanupFailures.push(error),
  });
  return {
    host,
    bytes,
    terminals,
    admissionPayloads,
    cleanupFailures,
    get releases() {
      return releases;
    },
    get sendStarted() {
      return sendStarted;
    },
    get openedStreams() {
      return openedStreams;
    },
    releaseOutput,
  };
}

function request(command: string, initialCreditBytes = 1024) {
  return {
    workspaceHandle: randomUUID(),
    operationId: randomUUID(),
    streamId: randomUUID(),
    command,
    initialCreditBytes,
    timeoutMilliseconds: 5_000,
  };
}

function context(controller = new AbortController()) {
  return {
    requestId: randomUUID(),
    signal: controller.signal,
  };
}
