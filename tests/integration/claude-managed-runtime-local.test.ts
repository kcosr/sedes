import { configureDeliveryDiagnosticOutput } from "../../src/server/diagnostics/delivery-diagnostic-output.js";
import { CLAUDE_RUNTIME_WORKER_MINIMUM_NODE_VERSION } from "../../src/server/backends/claude/worker/claude-runtime-host-support.js";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ClaudeManagedRuntimeOwner } from "../../src/server/backends/claude/claude-managed-runtime-owner.js";
import {
  CLAUDE_RUNTIME_WORKER_ARTIFACT_ID,
  CLAUDE_RUNTIME_WORKER_FILENAME,
  loadClaudeRuntimeWorkerArtifact,
} from "../../src/server/backends/claude/worker/claude-runtime-worker-artifact.js";
import { LocalEnvironmentChannelProvider } from "../../src/server/execution/local-environment-channel.js";
import {
  createSidecarLaunchLedger,
  createSidecarLaunchProof,
  sidecarLaunchLedgerDirectory,
} from "../../src/server/sidecar/sidecar-launch-ledger.js";
import { sidecarProcessOwnership } from "../../src/server/sidecar/sidecar-process-ownership.js";
import { readProcessEntrySync } from "../../src/server/runtime/process-table.js";

const { chmod, mkdir, mkdtemp, readFile, readdir, rm, realpath, writeFile } = fs;
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("local managed Claude runtime", () => {
  it.each(["explicit", "home", "environment"] as const)("runs the release worker with the %s native config directory", async selection => {
    const root = await mkdtemp(path.join(tmpdir(), "sedes-claude-local-"));
    roots.push(root);
    const configDirectory = path.join(root, selection === "home" ? ".claude" : "claude-config");
    const workspace = path.join(root, "workspace");
    await Promise.all([
      mkdir(configDirectory, { mode: 0o700 }),
      mkdir(workspace, { mode: 0o700 }),
    ]);

    const artifact = await buildWorker(root);
    const requestScope = {
      tenantId: "tenant-local",
      principalId: "principal-local",
    };
    const executionEnvironmentId = "environment-local";
    const channels = new LocalEnvironmentChannelProvider({
      scope: requestScope,
      executionEnvironmentId,
    });
    const stopDiagnostics = configureDeliveryDiagnosticOutput({ enabled: selection === "explicit", filePath: path.join(root, "owner.jsonl") });
    const previousConfig = process.env.CLAUDE_CONFIG_DIR;
    const previousHome = process.env.HOME;
    process.env.HOME = root;
    if (selection === "home") delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = selection === "environment" ? configDirectory : "/not/the/selected/native/store";
    const owner = new ClaudeManagedRuntimeOwner({
      scope: {
        ...requestScope,
        backendInstanceId: "claude-local",
        executionEnvironmentId,
      },
      environmentKind: "local",
      artifact,
      channels,
      workingDirectory: "/",
      executablePath: process.execPath,
      ...(selection === "explicit" ? { configDirectory } : {}),
      initializationTimeoutMs: 10_000,
    });
    try {
      await expect(
        owner.listSessions(
          {
            dir: workspace,
            limit: 20,
            offset: 0,
            includeWorktrees: false,
            includeProgrammatic: true,
          },
          {},
        ),
      ).resolves.toEqual([]);
    } finally {
      await owner.close();
      await stopDiagnostics();
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig;
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    }
    const files = (await readdir(root)).filter(name => /^delivery-\d+\.jsonl$/u.test(name));
    if (selection === "explicit") {
      expect(files).toHaveLength(2);
      const records = (await Promise.all(files.map(file => readFile(path.join(root, file), "utf8"))))
        .flatMap(text => text.trim().split("\n").map(line => JSON.parse(line.replace("[delivery-attachment] ", ""))));
      expect(records).toContainEqual(expect.objectContaining({ event: "claude_worker_lifecycle", role: "supervise", stage: "started", backendInstanceId: "claude-local", executionEnvironmentId }));
      expect(records).toContainEqual(expect.objectContaining({ event: "claude_worker_lifecycle", role: "internal", stage: "started" }));
      expect(new Set(records.map(record => record.pid)).size).toBe(2);
      expect(JSON.stringify(records)).not.toContain(configDirectory);
      expect(JSON.stringify(records)).not.toMatch(/sessionNonce|parentToken/u);
    } else expect(files).toEqual([]);
  }, 30_000);

  it.runIf(process.platform === "linux").each(["SIGKILL", "SIGSTOP"] as const)(
    "records and reaps nested probe groups when the inner worker receives %s", async signal => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "sedes-claude-nested-")));
    roots.push(root);
    const scope = {
      tenantId: "tenant", principalId: "principal", executionEnvironmentId: "host", installationId: "test",
    };
    const service = {
      scope, serviceIncarnation: randomUUID(), process: (await sidecarProcessOwnership.readProcess(process.pid))!,
      lifetime: await sidecarProcessOwnership.readTargetLifetime(),
    };
    const launchRecorder = await createSidecarLaunchLedger(root, service);
    const directory = sidecarLaunchLedgerDirectory(root, service.serviceIncarnation);
    const evidence = createSidecarLaunchProof(fs, path, createHash, sidecarProcessOwnership);
    const channels = new LocalEnvironmentChannelProvider({
      scope: { tenantId: scope.tenantId, principalId: scope.principalId },
      executionEnvironmentId: scope.executionEnvironmentId, launchRecorder,
    });
    const executablePath = path.join(root, "fixture-cli");
    const marker = path.join(root, "probe.json");
    await writeFile(executablePath, [
      "#!" + process.execPath,
      "process.on('SIGTERM',()=>{})",
      "setTimeout(()=>process.exit(1),30000)",
      "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",JSON.stringify({pid:process.pid, worker:process.ppid, args:process.argv.slice(2)}))",
    ].join("\n"), { mode: 0o700 });
    const owner = new ClaudeManagedRuntimeOwner({
      scope: { tenantId: scope.tenantId, principalId: scope.principalId, executionEnvironmentId: scope.executionEnvironmentId, backendInstanceId: "test" },
      environmentKind: "local", artifact: await buildWorker(root), channels,
      workingDirectory: root, executablePath, configDirectory: root, initializationTimeoutMs: 20_000,
    });
    const probing = expect(owner.probe({ executablePath, timeoutMs: 20_000, environment: {}, cwd: root })).rejects.toThrow();
    try {
      const launched = await vi.waitFor(async () => JSON.parse(await readFile(marker, "utf8")), { timeout: 10_000 });
      expect(launched.args).toEqual(["--version"]);
      const worker = (await evidence.readInventory(directory, service, null)).launches[0]!;
      expect(worker).toMatchObject({ kind: "worker", state: "identified" });
      if (worker.state !== "identified") throw new Error("worker identity missing");
      const cli = (await evidence.readInventory(directory, service, worker.id)).launches;
      expect(cli).toMatchObject([{ kind: "group", state: "identified", groupId: launched.pid }]);
      expect(readProcessEntrySync(launched.pid)).toMatchObject({ parentPid: launched.worker, processGroupId: launched.pid });
      expect(readProcessEntrySync(launched.worker)).toMatchObject({ parentPid: worker.process.pid, processGroupId: worker.process.pid });
      process.kill(launched.worker, signal);
      // A stopped worker cannot read EOF or act on TERM. The outer owner
      // must escalate against it and then against its separate, stubborn CLI.
      if (signal === "SIGSTOP") await owner.close();
      await probing;
      await owner.close();
      expect(() => process.kill(-launched.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect((await evidence.readInventory(directory, service, null)).launches).toEqual([]);
      await launchRecorder.finish();
    } finally {
      await owner.close();
      await probing;
    }
  }, 30_000);
});

async function buildWorker(root: string) {
  const releaseDirectory = path.join(root, "release");
  await mkdir(releaseDirectory, { mode: 0o700 });
  const buildId = "claude-managed-local-test";
  const outputPath = path.join(releaseDirectory, CLAUDE_RUNTIME_WORKER_FILENAME);
  const result = await build({
    entryPoints: [
      path.resolve(
        "src/server/backends/claude/worker/claude-runtime-worker-main.ts",
      ),
    ],
    outfile: outputPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    packages: "bundle",
    sourcemap: false,
    legalComments: "none",
    define: {
      __SEDES_CLAUDE_RUNTIME_WORKER_BUILD_ID__: JSON.stringify(buildId),
    },
    write: false,
  });
  const output = result.outputFiles?.find(
    (candidate) => path.resolve(candidate.path) === outputPath,
  );
  if (!output) throw new Error("claude_runtime_test_worker_missing");
  await writeFile(outputPath, output.contents, { mode: 0o500 });
  await chmod(outputPath, 0o500);
  const manifestPath = path.join(releaseDirectory, "manifest.json");
  await writeFile(
    manifestPath,
    `${JSON.stringify({
      schemaVersion: 1,
      artifactId: CLAUDE_RUNTIME_WORKER_ARTIFACT_ID,
      filename: CLAUDE_RUNTIME_WORKER_FILENAME,
      modes: ["claude_runtime"],
      sha256: createHash("sha256").update(output.contents).digest("hex"),
      bytes: output.contents.byteLength,
      buildId,
      minimumNodeVersion: CLAUDE_RUNTIME_WORKER_MINIMUM_NODE_VERSION,
    })}\n`,
    { mode: 0o400 },
  );
  await chmod(manifestPath, 0o400);

  return loadClaudeRuntimeWorkerArtifact(manifestPath);
}
