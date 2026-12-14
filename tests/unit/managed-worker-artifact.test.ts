import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_RUNTIME_WORKER_KIND } from "../../src/server/backends/claude/worker/claude-runtime-worker-artifact.js";
import { launchLocalManagedWorker } from "../../src/server/managed-workers/local-launcher.js";
import {
  assertManagedWorkerArtifact,
  loadManagedWorkerArtifact,
  managedWorkerLaunchArguments,
  registerManagedWorkerKind,
  type ManagedWorkerArtifactRegistration,
} from "../../src/server/managed-workers/artifact.js";

const directories: string[] = [];
const kind = registerManagedWorkerKind({
  artifactId: "openai.sedes.test-worker",
  filename: "test-worker.mjs",
  modes: ["test_stdio"],
  stateNamespace: "test-worker",
  minimumNodeVersion: "24.18.0",
  maximumArtifactBytes: 1024,
  launchArguments: ({ carrierGeneration, sessionNonce }) => [
    "serve", "--stdio", "--session-nonce", sessionNonce,
    "--carrier-generation", String(carrierGeneration),
  ],
});

afterEach(async () => {
  await Promise.all(directories.splice(0).map((value) =>
    rm(value, { recursive: true, force: true })));
});

describe("managed worker artifact", () => {
  it("loads only an exact owner-mode digest-verified manifest", async () => {
    const artifact = await fixture();
    expect(artifact).toMatchObject({
      kind,
      artifactBytes: 20,
      buildId: "sedes-test",
    });
    expect(() => assertManagedWorkerArtifact(artifact)).not.toThrow();
  });

  it("rejects structurally forged registrations", () => {
    expect(() => assertManagedWorkerArtifact({} as ManagedWorkerArtifactRegistration))
      .toThrow("managed_worker_artifact_unregistered");
  });

  it("derives closed launch arguments only from generation identity", () => {
    expect(managedWorkerLaunchArguments(kind, {
      carrierGeneration: 7,
      sessionNonce: "abcdefghijklmnopqrstuvwxyz_0123456789",
    })).toEqual([
      "serve", "--stdio", "--session-nonce",
      "abcdefghijklmnopqrstuvwxyz_0123456789", "--carrier-generation", "7",
    ]);
  });

  it.each([
    { workerKind: kind, grace: 12_000 },
    { workerKind: CLAUDE_RUNTIME_WORKER_KIND, grace: 16_000 },
  ])("budgets worker shutdown before escalation for $workerKind.stateNamespace", async ({ workerKind, grace }) => {
    const openOwnedProcess = vi.fn().mockRejectedValue(new Error("launch_captured"));
    await expect(launchLocalManagedWorker({
      scope: { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "host", backendInstanceId: "provider" },
      artifact: await fixture(workerKind),
      channels: { prepareOwnedProcess: vi.fn(), openOwnedProcess },
      workingDirectory: "/",
      identity: { carrierGeneration: 1, sessionNonce: "n".repeat(32) },
      signal: new AbortController().signal,
    })).rejects.toThrow("launch_captured");
    expect(openOwnedProcess.mock.calls[0]![1].cleanup).toEqual({
      gracefulCloseMilliseconds: grace, terminateMilliseconds: 2_000, killMilliseconds: 2_000,
    });
  });

  it("rejects digest drift", async () => {
    const artifact = await fixture();
    await chmod(artifact.executablePath, 0o600);
    await writeFile(artifact.executablePath, "changed");
    await chmod(artifact.executablePath, 0o500);
    await expect(loadManagedWorkerArtifact(
      kind,
      path.join(artifact.executableDirectory, "manifest.json"),
    )).rejects.toThrow(/managed_worker_artifact_(invalid|digest_mismatch)/u);
  });
});

async function fixture(workerKind = kind): Promise<ManagedWorkerArtifactRegistration> {
  const directory = await mkdtemp(path.join(tmpdir(), "managed-worker-"));
  directories.push(directory);
  const bytes = Buffer.from("#!/usr/bin/env node\n");
  const executablePath = path.join(directory, workerKind.filename);
  await writeFile(executablePath, bytes, { mode: 0o500 });
  await chmod(executablePath, 0o500);
  const manifestPath = path.join(directory, "manifest.json");
  await writeFile(manifestPath, `${JSON.stringify({
    schemaVersion: 1,
    artifactId: workerKind.artifactId,
    filename: workerKind.filename,
    modes: workerKind.modes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.byteLength,
    buildId: "sedes-test",
    minimumNodeVersion: workerKind.minimumNodeVersion,
  })}\n`, { mode: 0o400 });
  await chmod(manifestPath, 0o400);
  return await loadManagedWorkerArtifact(workerKind, manifestPath);
}
