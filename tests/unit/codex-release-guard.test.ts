import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyPreparedCodexRuntime } from "../../src/server/backends/codex/codex-runtime-config.js";
import { CodexNativeStoreOwnershipGate } from "../../src/server/backends/codex/codex-native-store-ownership.js";
import { LocalEnvironmentChannelProvider } from "../../src/server/execution/local-environment-channel.js";
import {
  assertCodexRuntimePlatformSupported,
  CODEX_APP_SERVER_RELEASE,
  CODEX_RUNTIME_MINIMUM_SUPPORTED_RELEASE,
  CODEX_RUNTIME_TESTED_THROUGH_RELEASE,
  haveSameCodexRuntimeVersionPrecedence,
  isCodexRuntimeReleaseExcluded,
  verifyCodexRuntimeVersion,
} from "../../src/server/backends/codex/codex-release-guard.js";

const temporaryRoots: string[] = [];

const scope = { tenantId: "tenant", principalId: "principal", backendInstanceId: "codex", executionEnvironmentId: "local" };

async function probe(executablePath: string, options?: Parameters<typeof verifyPreparedCodexRuntime>[4],
  channels = new LocalEnvironmentChannelProvider({ scope, executionEnvironmentId: scope.executionEnvironmentId })) {
  const workingDirectory = path.dirname(executablePath);
  try {
    const prepared = await channels.prepareOwnedProcess(scope, { executablePath, workingDirectory });
    return await verifyPreparedCodexRuntime(channels, scope, prepared, { PATH: "/usr/bin:/bin", HOME: workingDirectory }, options);
  } finally {
    await channels.close();
  }
}

afterEach(async () => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

async function writeProbeScript(body: string): Promise<string> {
  const root = await mkdtemp(path.join(os.homedir(), ".sedes-codex-version-"));
  temporaryRoots.push(root);
  const filename = path.join(root, "codex");
  await writeFile(filename, body, { mode: 0o755 });
  return filename;
}

describe("Codex runtime version policy", () => {
  it("admits the reviewed Linux, macOS, and Windows runtime platforms", () => {
    expect(() =>
      assertCodexRuntimePlatformSupported("linux", "x64"),
    ).not.toThrow();
    expect(() =>
      assertCodexRuntimePlatformSupported("darwin", "arm64"),
    ).not.toThrow();
    expect(() =>
      assertCodexRuntimePlatformSupported("darwin", "x64"),
    ).not.toThrow();
    expect(() =>
      assertCodexRuntimePlatformSupported("win32", "x64"),
    ).not.toThrow();
    expect(() =>
      assertCodexRuntimePlatformSupported("win32", "arm64"),
    ).not.toThrow();
    expect(() => assertCodexRuntimePlatformSupported("linux", "arm64")).toThrow(
      "codex_executable_architecture_mismatch",
    );
    expect(() => assertCodexRuntimePlatformSupported("darwin", "ia32")).toThrow(
      "codex_executable_architecture_mismatch",
    );
    expect(() => assertCodexRuntimePlatformSupported("win32", "ia32")).toThrow(
      "codex_executable_architecture_mismatch",
    );
  });

  it("publishes independent runtime floor and tested-through thresholds", () => {
    expect(CODEX_RUNTIME_MINIMUM_SUPPORTED_RELEASE).toBe("0.177.1");
    expect(CODEX_RUNTIME_TESTED_THROUGH_RELEASE).toBe("0.180.0");
  });

  it("accepts the exact generated runtime version", async () => {
    const executable = await writeProbeScript(
      `#!/bin/sh\necho 'codex-cli ${CODEX_APP_SERVER_RELEASE}'\n`,
    );
    const verified = await probe(executable);
    expect(verified).toEqual({
      path: expect.stringContaining("codex"),
      version: CODEX_APP_SERVER_RELEASE,
      newerThanTested: false,
    });
  });

  it("retains the minimum and assesses tested evidence by precedence", () => {
    for (const version of [
      "0.177.1",
      "0.177.1+vendor.7",
      "0.177.4",
      "0.178.0",
      "0.178.0+vendor.7",
      "0.179.0",
      "0.179.0+vendor.7",
      "0.180.0",
      "0.180.0+vendor.7",
    ]) {
      expect(verifyCodexRuntimeVersion(version)).toEqual({
        version,
        newerThanTested: false,
      });
    }
    for (const version of ["0.180.1", "0.181.0", "0.999.999+build.1", "1.0.0"]) {
      expect(verifyCodexRuntimeVersion(version)).toEqual({
        version,
        newerThanTested: true,
      });
    }
  });

  it("compares semantic precedence without treating build metadata as identity", () => {
    expect(
      haveSameCodexRuntimeVersionPrecedence(
        "0.179.0+owned.1",
        "0.179.0+daemon.2",
      ),
    ).toBe(true);
    expect(haveSameCodexRuntimeVersionPrecedence("0.179.0", "0.154.0")).toBe(
      false,
    );
  });

  it("does not allow build metadata to bypass a known-bad exclusion", () => {
    expect(isCodexRuntimeReleaseExcluded("0.152.0", ["0.152.0"])).toBe(true);
    expect(isCodexRuntimeReleaseExcluded("0.152.0+vendor.7", ["0.152.0"])).toBe(
      true,
    );
    expect(isCodexRuntimeReleaseExcluded("0.152.1+vendor.7", ["0.152.0"])).toBe(
      false,
    );
  });

  it("rejects runtimes below the stable compatibility floor", async () => {
    for (const version of [
      "0.147.0",
      "0.150.1",
      "0.152.1",
      "0.153.0",
      "0.154.0+vendor.7",
      "0.160.0",
      "0.162.0",
      "0.162.1",
      "0.163.0",
      "0.167.0",
      "0.168.0",
      "0.168.0+vendor.7",
      "0.169.0",
      "0.171.0",
      "0.172.0",
      "0.177.0",
      "0.177.0+vendor.7",
      "0.177.1-rc.1",
      "0.179.0-rc.1",
    ] as const) {
      const executable = await writeProbeScript(
        `#!/bin/sh\necho 'codex-cli ${version}'\n`,
      );
      await expect(probe(executable)).rejects.toThrow(
        "codex_executable_version_unsupported",
      );
    }
  });

  it("rejects an older version", async () => {
    const executable = await writeProbeScript(
      "#!/bin/sh\necho 'codex-cli 0.145.0'\n",
    );
    await expect(probe(executable)).rejects.toThrow(
      "codex_executable_version_unsupported",
    );
  });

  it("rejects malformed, multi-line, nonzero, timeout, and oversized probes", async () => {
    await expect(
      probe(
        await writeProbeScript("#!/bin/sh\necho 'not-a-version'\n"),
      ),
    ).rejects.toThrow("codex_executable_version_malformed");

    await expect(
      probe(
        await writeProbeScript(
          "#!/bin/sh\necho 'codex-cli 0.179.0'\necho 'extra'\n",
        ),
      ),
    ).rejects.toThrow("codex_executable_version_malformed");

    await expect(
      probe(
        await writeProbeScript("#!/bin/sh\necho 'codex-cli 0.179.0'\nexit 2\n"),
      ),
    ).rejects.toThrow("codex_executable_version_probe_nonzero_exit");

    await expect(
      probe(
        await writeProbeScript("#!/bin/sh\nsleep 2\n"),
        { timeoutMilliseconds: 50 },
      ),
    ).rejects.toThrow("codex_executable_version_probe_timeout");

    const oversized = "x".repeat(5_000);
    await expect(
      probe(
        await writeProbeScript(`#!/bin/sh\necho '${oversized}'\n`),
      ),
    ).rejects.toThrow("codex_executable_version_probe_output_too_large");

    await expect(
      probe(
        await writeProbeScript("#!/bin/sh\necho 'codex-cli 01.147.0'\n"),
      ),
    ).rejects.toThrow("codex_executable_version_invalid");

    await expect(
      probe(
        await writeProbeScript("#!/bin/sh\necho 'codex-cli 0.179.0'\n"),
        { timeoutMilliseconds: 0 },
      ),
    ).rejects.toThrow("codex_executable_version_probe_timeout_invalid");
  });

  it("kills and reaps the complete probe process group after timeout", async () => {
    const executable = await writeProbeScript(
      [
        "#!/bin/sh",
        'pid_file="$(dirname "$0")/descendant.pid"',
        "sleep 30 &",
        'echo "$!" > "$pid_file"',
        "wait",
        "",
      ].join("\n"),
    );
    await expect(
      probe(executable, {
        timeoutMilliseconds: 100,
      }),
    ).rejects.toThrow("codex_executable_version_probe_timeout");

    const descendantPid = Number(
      await readFile(
        path.join(path.dirname(executable), "descendant.pid"),
        "utf8",
      ),
    );
    expect(Number.isSafeInteger(descendantPid)).toBe(true);
    await expectProcessGone(descendantPid);
  });

  it("requires a runnable regular file", async () => {
    const root = await mkdtemp(
      path.join(os.homedir(), ".sedes-codex-missing-"),
    );
    temporaryRoots.push(root);
    await expect(
      probe(path.join(root, "missing")),
    ).rejects.toThrow();

    const directory = path.join(root, "dir");
    await writeFile(path.join(root, "placeholder"), "");
    // Directory path as executable must fail as not a regular file after realpath.
    const { mkdir } = await import("node:fs/promises");
    await mkdir(directory);
    await expect(probe(directory)).rejects.toThrow(
      "environment_channel_executable_invalid",
    );
  });

  it("closes stdin and retires the owned group when the probe exits before a pipe-holding member", async () => {
    const executable = await writeProbeScript([
      "#!/bin/sh",
      '[ "$1" = "--version" ] || exit 2',
      "read unused && exit 3",
      "sleep 30 &",
      'echo "$!" > descendant.pid',
      "echo 'codex-cli 0.179.0'",
    ].join("\n"));
    const ownership = new CodexNativeStoreOwnershipGate();
    await expect(probe(executable, { nativeStoreOwnership: ownership })).resolves.toMatchObject({ version: "0.179.0" });
    const pid = Number(await readFile(path.join(path.dirname(executable), "descendant.pid"), "utf8"));
    expect(pid).toBeGreaterThan(1);
    await expectProcessGone(pid);
    expect(ownership.snapshot().releaseSafety).toBe("safe");
  });

  it.skipIf(process.platform === "win32")("accepts a complete version line when a detached helper holds both pipes", async () => {
    const executable = await writeProbeScript(`#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync("hold", "");
const helper = require("node:child_process").spawn(process.execPath,
  ["-e", 'setInterval(() => { if (!require("node:fs").existsSync("hold")) process.exit(0); }, 20); setTimeout(() => process.exit(0), 10000);'],
  { detached: true, stdio: ["ignore", "inherit", "inherit"] });
helper.unref();
fs.writeFileSync("helper.pid", String(helper.pid));
console.log("codex-cli 0.179.0");
`);
    const root = path.dirname(executable);
    let pid: number | undefined;
    try {
      const ownership = new CodexNativeStoreOwnershipGate();
      const result = await probe(executable, { nativeStoreOwnership: ownership, timeoutMilliseconds: 3000 });
      expect(result.version).toBe("0.179.0");
      expect(ownership.snapshot().releaseSafety).toBe("safe");
      pid = Number(await readFile(path.join(root, "helper.pid"), "utf8"));
      expect(pid).toBeGreaterThan(1);
      expect(process.kill(pid, 0)).toBe(true);
    } finally {
      await rm(path.join(root, "hold"), { force: true });
      if (pid) await expectProcessGone(pid);
    }
  });

  it.each(["open", "close"])("retains the native store after unproved probe %s cleanup", async phase => {
    const executable = await writeProbeScript("#!/bin/sh\necho 'codex-cli 0.179.0'\n");
    const ownership = new CodexNativeStoreOwnershipGate();
    const channels = new LocalEnvironmentChannelProvider({ scope, executionEnvironmentId: scope.executionEnvironmentId });
    const open = channels.openOwnedProcess.bind(channels);
    vi.spyOn(channels, "openOwnedProcess").mockImplementation(async (...args) => {
      if (phase === "open") throw new Error("environment_owned_process_group_survived");
      const channel = await open(...args);
      const close = channel.close.bind(channel);
      vi.spyOn(channel, "close").mockImplementation(async reason => {
        await close(reason);
        throw new Error("cleanup_failed");
      });
      return channel;
    });
    await expect(probe(executable, { nativeStoreOwnership: ownership }, channels)).rejects.toThrow("environment_owned_process");
    expect(ownership.snapshot()).toMatchObject({ state: "cleanup_failed", releaseSafety: "blocked" });
  });

  it("does not reject a group-writable owner path for version verification", async () => {
    const root = await mkdtemp(
      path.join(os.homedir(), ".sedes-codex-group-writable-"),
    );
    temporaryRoots.push(root);
    const executable = path.join(root, "codex");
    await writeFile(executable, "#!/bin/sh\necho 'codex-cli 0.179.0'\n", {
      mode: 0o755,
    });
    await chmod(root, 0o775);
    const verified = await probe(executable);
    expect(verified.version).toBe("0.179.0");
    expect(verified.newerThanTested).toBe(false);
  });
});

async function expectProcessGone(pid: number): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`probe_descendant_still_running:${String(pid)}`);
}
