import path from "node:path";
import { pathToFileURL } from "node:url";

const modulePath = path.resolve(
  "dist/server/provider-protocol/bindings/codex-app-server/codex-app-server-binding.js",
);
const binding = await import(pathToFileURL(modulePath).href);

if (binding.CODEX_APP_SERVER_RELEASE !== "0.180.0") {
  throw new Error("Built Codex binding selected the wrong release.");
}
if (binding.CODEX_CLIENT_REQUEST_METHODS.length !== 28) {
  throw new Error("Built Codex client-request registry is incomplete.");
}
if (binding.CODEX_SERVER_REQUEST_METHODS.length !== 10) {
  throw new Error("Built Codex server-request registry is incomplete.");
}
if (binding.CODEX_ADOPTED_SERVER_NOTIFICATION_METHODS.length !== 41) {
  throw new Error("Built Codex adopted notification registry is incomplete.");
}
if (binding.CODEX_SERVER_NOTIFICATION_METHODS.length !== 90) {
  throw new Error(
    "Built Codex notification admission registry is incomplete.",
  );
}

const settings = binding.defineCodexAppServerMethod({
  method: "thread/settings/update",
  refineParams: (value) => value,
  refineResult: (value) => value,
});
const encodedSettings = settings.encodeParams({
  threadId: "thread-1",
  effort: "high",
});
if (encodedSettings.threadId !== "thread-1") {
  throw new Error(
    "Built experimental Codex request codec rejected its fixture.",
  );
}
settings.decodeResult({});

const quota = binding.defineCodexAppServerMethod({
  method: "account/rateLimits/read",
  refineParams: value => value,
  refineResult: value => value,
});
if (quota.encodeParams({ excludeResetCreditDetails: true }).excludeResetCreditDetails !== true) {
  throw new Error("Built Codex account quota request codec rejected its fixture.");
}
const limits = {
  limitId: "codex", limitName: null, normalModelSlug: null,
  primary: null,
  secondary: { usedPercent: 72, windowDurationMins: 10080, resetsAt: null },
  credits: null, individualLimit: null, spendControlReached: null,
  planType: "promax", rateLimitReachedType: null,
};
quota.decodeResult({
  ordinaryUsageAllowed: true, rateLimits: limits, rateLimitsByLimitId: { codex: limits },
  rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null,
});

for (const method of ["thread/archive", "thread/unarchive"]) {
  const codec = binding.defineCodexAppServerMethod({
    method,
    refineParams: (value) => value,
    refineResult: (value) => value,
  });
  if (codec.encodeParams({ threadId: "thread-1" }).threadId !== "thread-1") {
    throw new Error("Built Codex archive codec rejected its fixture.");
  }
}
for (const method of ["thread/archived", "thread/unarchived"]) {
  binding.decodeCodexServerNotificationParams(method, { threadId: "thread-1" });
}

binding.encodeCodexClientNotification("initialized");
binding.decodeCodexServerRequestParams("attestation/generate", {});
binding.encodeCodexServerRequestResult("attestation/generate", {
  token: "opaque",
});
binding.decodeCodexServerNotificationParams("skills/changed", {});
for (const planType of ["sci", "sci_plus", "hc_consumption", "law", "finserv"]) {
  binding.decodeCodexServerNotificationEnvelope("account/updated", {
    authMode: "chatgpt", planType,
  });
}
for (const item of [
  { type: "agentMessage", id: "reply", text: "Done", fileEnvironment: {
    environmentId: "remote", cwd: null, workspaceRoots: ["/project"],
  } },
  { type: "functionCallOutput", id: "result", name: "tool", output: "ok",
    kind: "toolResult", isSteer: true },
  { type: "plan", id: "item-1", text: "Plan", startedAtMs: 1, completedAtMs: null },
  { type: "imageGeneration", id: "item-1", status: "in_progress", revisedPrompt: null,
    result: "", failure: null, generationId: null, startedAtMs: 1, completedAtMs: null },
]) {
  binding.decodeCodexServerNotificationEnvelope("item/started", {
    threadId: "thread-1", turnId: "turn-1", item, startedAtMs: 1,
  });
}
binding.decodeCodexServerNotificationParams("thread/prediction/updated", {
  threadId: "thread-1",
  sourceTurnId: "turn-1",
  result: { type: "completed", text: null },
});
for (const [method, params] of [
  ["thread/section/changed", { threadId: "thread-1", sectionId: "section-1" }],
  ["thread/section/changed", { threadId: "thread-1", sectionId: null }],
  ["thread/readState/changed", { threadId: "thread-1", readState: { firstUnread: { type: "turn", turnId: "turn-1" }, revision: "opaque-1" } }],
  ["turn/moderationMetadata", { threadId: "thread-1", turnId: "turn-1", metadata: null }],
  ["item/commandExecution/terminalInteraction", { threadId: "thread-1", turnId: "turn-1", itemId: "command-1", processId: "4242", stdin: "" }],
  ["model/verification", { threadId: "thread-1", turnId: "turn-1", verifications: [] }],
  ["model/safetyBuffering/updated", { threadId: "thread-1", turnId: "turn-1", model: "gpt-5.6", useCases: [], reasons: [], showBufferingUi: false, fasterModel: null }],
]) {
  const decoded = binding.decodeCodexServerNotificationParams(method, params);
  binding.assertCodexAttestedServerNotificationParams(method, decoded);
}
if (!binding.isCodexServerNotificationMethod("thread/readState/changed")) {
  throw new Error("Built Codex binding did not admit the reviewed receipt notification.");
}
if (binding.isCodexServerNotificationMethod("unreviewed/experimental")) {
  throw new Error("Built Codex binding admitted an unknown notification.");
}
if (
  !binding.validateCodexServerNotificationEnvelope(
    "mcpServer/oauthLogin/completed",
    { name: "server-1", threadId: null, success: true },
  )
) {
  throw new Error(
    "Built Codex stable notification admission rejected its fixture.",
  );
}

let rejected = false;
try {
  binding.encodeCodexServerRequestResult("attestation/generate", { token: 3 });
} catch (error) {
  rejected =
    error instanceof binding.CodexAppServerBindingError &&
    error.cause === undefined;
}
if (!rejected) {
  throw new Error(
    "Built Codex binding did not emit a bounded validation error.",
  );
}

console.log(
  "Built Codex 0.180.0 production binding executes stable and experimental profiles as ESM.",
);
