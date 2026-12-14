import { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commandEnvironment,
  executePosixShellCommand,
  waitForPosixCommand,
} from "../../src/server/runtime/command-execution.js";
import * as groups from "../../src/server/runtime/owned-process-group.js";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("execution-environment shell commands", () => {
  it("accepts a queued close during the final poll after the drain deadline", async () => {
    const child = Object.assign(new ChildProcess(), { pid: 1234 });
    vi.spyOn(groups, "captureOwnedProcessGroup").mockReturnValue({
      identity: { pid: child.pid, startTime: "1" },
      gone: () => true,
      stopMonitoring: vi.fn(),
      signal: vi.fn(),
      stop: async () => {},
    });
    vi.useFakeTimers();
    try {
      const done = waitForPosixCommand(child, { timeoutMilliseconds: 5_000 });
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(250);
      child.emit("close", 0, null);
      await expect(done).resolves.toEqual({ reason: "exited", outputComplete: true });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs a shell command in the canonical workspace and bounds previews", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sedes-command-"));
    directories.push(directory);

    const execution = await executePosixShellCommand({
      command: "printf '%s' \"$PWD\" && printf error >&2",
      cwd: directory,
      timeoutMilliseconds: 2_000,
      environment: commandEnvironment({
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OPENAI_API_KEY: "must-not-pass",
      }),
    });

    expect(execution).toMatchObject({
      kind: "exited",
      exitCode: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    expect(Buffer.from(execution.stdoutPreview).toString("utf8")).toBe(
      directory,
    );
    expect(Buffer.from(execution.stderrPreview).toString("utf8")).toBe(
      "error",
    );
    expect(
      commandEnvironment({ OPENAI_API_KEY: "must-not-pass" }),
    ).not.toHaveProperty("OPENAI_API_KEY");
  });

  it.each(["EMFILE", "ENFILE", "EAGAIN"])(
    "reports %s on error without pipes, exit or close",
    async (code) => {
      vi.spyOn(ChildProcess.prototype as unknown as { spawn(): number }, "spawn")
        .mockImplementationOnce(function (this: ChildProcess) {
          process.nextTick(() =>
            this.emit("error", Object.assign(new Error("spawn failed"), { code })),
          );
          return -1;
        });
      const execution = executePosixShellCommand({
        command: "exit 0",
        cwd: process.cwd(),
        timeoutMilliseconds: 5_000,
        environment: commandEnvironment(process.env),
      });
      await expect(execution).resolves.toMatchObject({
        kind: "unavailable",
        diagnosticCode: "automation_precheck_unavailable",
      });
    },
  );

  it("terminates a timed-out process group", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sedes-timeout-"));
    directories.push(directory);

    const execution = await executePosixShellCommand({
      command: "/bin/sh -c 'trap \"\" TERM; sleep 5' & wait",
      cwd: directory,
      timeoutMilliseconds: 30,
      environment: commandEnvironment(process.env),
    });

    expect(execution).toMatchObject({
      kind: "timed_out",
      diagnosticCode: "automation_precheck_timed_out",
    });
    expect(execution.durationMilliseconds).toBeLessThan(2_000);
  });

  it("retires a cancelled job without a delayed signal to its former group", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sedes-cancel-"));
    directories.push(directory);
    const controller = new AbortController();
    const signal = vi.spyOn(process, "kill");
    const pending = executePosixShellCommand({
      command: "echo $$ > pid; exec sleep 5",
      cwd: directory,
      timeoutMilliseconds: 4_000,
      environment: commandEnvironment(process.env),
      signal: controller.signal,
    });
    const pid = await vi.waitFor(async () => {
      const value = Number(await readFile(path.join(directory, "pid"), "utf8"));
      expect(value).toBeGreaterThan(1);
      return value;
    }, { timeout: 3_000 });
    controller.abort();
    await expect(pending).resolves.toMatchObject({ kind: "cancelled" });
    // Observe past the old 250 ms KILL timer without forwarding any late signal.
    signal.mockReturnValue(true);
    await delay(300);
    expect(signal.mock.calls.filter(([target, action]) => target === -pid && action !== 0))
      .toEqual([[-pid, "SIGTERM"]]);
  });

  it("fails closed on incomplete precheck output held open outside the group", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sedes-escaped-pipe-"));
    directories.push(directory);
    await writeFile(path.join(directory, "detached.cjs"), `
      const fs = require('node:fs');
      const interval = setInterval(() => {
        if (fs.existsSync('done')) {
          fs.writeFileSync('survived', 'yes');
          clearInterval(interval);
        }
      }, 20);
      setTimeout(() => process.exit(0), 5000).unref();
    `);
    await writeFile(path.join(directory, "job.cjs"), `
      require('node:child_process').spawn(process.execPath, ['detached.cjs'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'ignore'],
      }).unref();
      process.stdout.write('partial');
    `);
    const execution = await executePosixShellCommand({
      command: `exec "${process.execPath}" job.cjs`,
      cwd: directory,
      timeoutMilliseconds: 2_000,
      environment: commandEnvironment(process.env),
    });
    await writeFile(path.join(directory, "done"), "");
    await vi.waitFor(() => readFile(path.join(directory, "survived")));
    expect(execution).toMatchObject({
      kind: "unavailable",
      diagnosticCode: "automation_precheck_unavailable",
      stdoutTruncated: true,
      stderrTruncated: false,
    });
    expect(Buffer.from(execution.stdoutPreview).toString()).toBe("partial");
  });

  it("uses browser-safe stdout and stderr preview limits", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sedes-preview-"));
    directories.push(directory);

    const execution = await executePosixShellCommand({
      command:
        "head -c 17000 /dev/zero | tr '\\0' x; " +
        "head -c 5000 /dev/zero | tr '\\0' y >&2",
      cwd: directory,
      timeoutMilliseconds: 2_000,
      environment: commandEnvironment(process.env),
    });

    expect(execution).toMatchObject({
      kind: "exited",
      exitCode: 0,
      stdoutBytes: 17_000,
      stderrBytes: 5_000,
      stdoutTruncated: true,
      stderrTruncated: true,
    });
    expect(execution.stdoutPreview).toHaveLength(16_384);
    expect(execution.stderrPreview).toHaveLength(4_096);
  });

  it("cancels immediately when the caller signal is already aborted", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "sedes-cancel-"));
    directories.push(directory);
    const controller = new AbortController();
    controller.abort();
    const marker = path.join(directory, "must-not-exist");

    const execution = await executePosixShellCommand({
      command: `printf side-effect > '${marker}'`,
      cwd: directory,
      timeoutMilliseconds: 5_000,
      environment: commandEnvironment(process.env),
      signal: controller.signal,
    });

    expect(execution).toMatchObject({
      kind: "cancelled",
      diagnosticCode: "automation_precheck_cancelled",
    });
    expect(execution.durationMilliseconds).toBeLessThan(2_000);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
