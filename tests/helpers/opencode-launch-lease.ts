import { createHash } from "node:crypto";
import path from "node:path";
import { createOpenCodeRuntimeOwnershipLifecycle } from "../../src/server/backends/opencode/opencode-runtime-ownership.js";

/** Encode an intentionally different, internally intact simulated owner. */
export function openCodeFixtureOwnerBytes({ digest: _digest, ...fields }: Record<string, unknown>): string {
  const digest = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  return JSON.stringify({ ...fields, digest });
}

/** Standalone probe or daemon isolated from any production owner directory. */
export function openCodeFixtureLaunchLease(root: string, backendInstanceId = "fixture") {
  return createOpenCodeRuntimeOwnershipLifecycle({
    authority: { tenantId: "test", principalId: "test", executionEnvironmentId: "local", backendInstanceId },
    ownershipDirectory: path.join(root, "fixture-owners"), label: "OpenCode test", ownership: "owned", installationId: "fixture", hostIncarnation: "fixture",
  }).acquire();
}
