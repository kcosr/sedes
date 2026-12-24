import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { expect } from "vitest";
import minimum from "../../protocol/codex-app-server/0.180.0/runtime-compatibility/0.177.1.json" with { type: "json" };
import previous from "../../protocol/codex-app-server/0.180.0/runtime-compatibility/0.179.0.json" with { type: "json" };
import testedThrough from "../../protocol/codex-app-server/0.180.0/runtime-compatibility/0.180.0.json" with { type: "json" };
import { probeEnvironment } from "../../scripts/codex-probes/raw-app-server-client.mjs";
import {
  CODEX_APP_SERVER_RELEASE,
  CODEX_RUNTIME_MINIMUM_SUPPORTED_RELEASE,
  CODEX_RUNTIME_TESTED_THROUGH_RELEASE,
} from "../../src/server/backends/codex/codex-release-guard.js";

/** Only execute a reviewed stock artifact in the offline native suites. */
export async function verifyCodexTestRuntime(candidate: string) {
  expect(path.isAbsolute(candidate)).toBe(true);
  expect(minimum.release).toBe(CODEX_RUNTIME_MINIMUM_SUPPORTED_RELEASE);
  expect(testedThrough.release).toBe(CODEX_RUNTIME_TESTED_THROUGH_RELEASE);
  const sha256 = createHash("sha256").update(await readFile(candidate)).digest("hex");
  const metadata = [minimum, previous, testedThrough].find(record => record.platforms.some(
    entry => entry.nodePlatform === process.platform && entry.nodeArch === process.arch &&
      entry.executableSha256 === sha256,
  ));
  if (!metadata) throw new Error(`Unreviewed native Codex executable: ${sha256}`);
  expect(metadata.protocolRelease).toBe(CODEX_APP_SERVER_RELEASE);
  const versionHome = await mkdtemp(path.join(homedir(), ".sedes-codex-version-"));
  try {
    expect(execFileSync(candidate, ["--version"], {
      env: probeEnvironment(versionHome), encoding: "utf8", timeout: 10_000,
    }).trim()).toBe(`codex-cli ${metadata.release}`);
  } finally { await rm(versionHome, { recursive: true, force: true }); }
  process.stdout.write(`Offline Codex qualification: ${JSON.stringify({
    version: metadata.release, sha256, platform: process.platform, arch: process.arch, authenticatedProvider: false,
  })}\n`);
  return metadata;
}
