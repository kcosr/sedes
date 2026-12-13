import path from "node:path";
import { createOpenCodeRuntimeOwnershipLifecycle } from "../../src/server/backends/opencode/opencode-runtime-ownership.js";

/** Standalone probe or daemon isolated from any production owner directory. */
export function openCodeFixtureLaunchLease(root: string, backendInstanceId = "fixture") {
  return createOpenCodeRuntimeOwnershipLifecycle({
    authority: { tenantId: "test", principalId: "test", executionEnvironmentId: "local", backendInstanceId },
    ownershipDirectory: path.join(root, "fixture-owners"), label: "OpenCode test", ownership: "owned", hostIncarnation: "fixture",
  }).acquire();
}
