import { describe, expect, it, vi } from "vitest";
import { SourceScopedAgentToolService } from "../../src/server/agent-tools/application/source-scoped-agent-tool-service.js";
import type { TrustedAgentToolSource } from "../../src/server/agent-tools/adapters/backend-facade.js";
import type { AgentToolAdapter } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import {
  AgentToolEnvironmentAuthorityResolver,
  type AgentToolEnvironmentAuthorityReader,
} from "../../src/server/agent-tools/environment/environment-authority.js";
import { CanonicalInlineAgentToolService } from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import type { ThreadAgentToolPolicyRepository } from "../../src/server/db/repositories/thread-agent-tool-policy-repository.js";
import { DomainError } from "../../src/server/domain/errors.js";
import {
  MAX_PENDING_VOICE_REQUESTS,
  MAX_VOICE_RESULT_TEXT_LENGTH,
  REALTIME_VOICE_REPLY_TOOL_IDS,
  type RealtimeVoiceReplyTools,
} from "../../src/server/domain/realtime-voice-reply-tools-port.js";
import { testAgentToolExecutionAuthority } from "../support/agent-tool-execution-authority.js";

const [listId, submitId] = REALTIME_VOICE_REPLY_TOOL_IDS;
const updateId = "voice.send_update";
const requestIds = ["voice-request-1", "voice-request-2"];
const pendingRequests = [
  { requestId: requestIds[0]!, text: "How is the build going?" },
  { requestId: requestIds[1]!, text: "Did the Android package finish too?" },
];
const answer = { requestIds, text: "The build finished, including Android." };
const notice = { text: "The build finished." };

const voiceToolPresentations = [
  ["pi", "pi_sdk"],
  ["pi_native", "pi_rpc"],
  ["codex_app_server", "mcp"],
  ["claude_agent_sdk", "mcp"],
  ["opencode", "mcp"],
  ["antigravity", "mcp"],
  ["grok_build", "cli"],
] as const;

const authorityReader: AgentToolEnvironmentAuthorityReader = {
  resolveConfiguredEnvironment: () => undefined,
  resolveBackend: () => undefined,
  resolveTarget: () => undefined,
  resolveConfigurationTarget: () => undefined,
  resolveThreadTemplate: () => undefined,
  resolveRuntimeReceipt: () => undefined,
  resolveConfigurationMutation: () => undefined,
  resolveEnvironment: () => undefined,
  resolveWorkspace: () => undefined,
  resolveWorkspaceProject: () => "project",
  resolveProject: () => undefined,
  resolveAutomation: () => undefined,
  resolveThread: () => undefined,
  resolveThreadFamily: () => undefined,
  resolveSavedAgent: () => undefined,
  resolveWorkpad: () => undefined,
  resolveTask: () => undefined,
  listEnvironments: () => [],
};

function fixture(backendKind: TrustedAgentToolSource["backendKind"] = "pi", adapter: AgentToolAdapter = "pi_sdk", sourceThreadId = "default-thread") {
  const source: TrustedAgentToolSource = {
    scope: { tenantId: "tenant", principalId: "principal" },
    sourceThreadId,
    sourceWorkspaceId: "workspace",
    sourceEnvironmentId: "environment",
    backendKind,
  };
  const listPendingVoiceRequests = vi.fn<RealtimeVoiceReplyTools["listPendingVoiceRequests"]>(() => ({ requests: pendingRequests }));
  const submitVoiceResult = vi.fn<RealtimeVoiceReplyTools["submitVoiceResult"]>(async () => ({ status: "submitted" }));
  const sendVoiceUpdate = vi.fn<RealtimeVoiceReplyTools["sendVoiceUpdate"]>(async () => ({ status: "accepted" }));
  const canonical = new CanonicalInlineAgentToolService({
    application: { readThreadStatus: async () => undefined },
    realtimeVoiceReplies: { listPendingVoiceRequests, submitVoiceResult, sendVoiceUpdate },
  });
  const policy = {
    enabled: true,
    revision: 1,
    presentation: { surface: adapter === "cli" ? "cli" : "native", mode: "progressive" },
    resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false },
    enabledToolIds: [...REALTIME_VOICE_REPLY_TOOL_IDS] as string[],
  };
  const executionAuthority = {
    acquireAgentToolExecutionAuthority: vi.fn(testAgentToolExecutionAuthority.acquireAgentToolExecutionAuthority),
  };
  const tools = new SourceScopedAgentToolService(
    canonical,
    { get: () => policy } as unknown as ThreadAgentToolPolicyRepository,
    new AgentToolEnvironmentAuthorityResolver(authorityReader),
    { resolveInScope: () => source },
    executionAuthority,
  );
  const acquireTurnAuthority = vi.fn(async () => {
    throw new Error("Voice results must be callable from later turns.");
  });
  const invoke = (toolId: string, input: unknown, signal = new AbortController().signal) =>
    tools.invoke({
      source,
      adapter,
      signal,
      request: { toolId, schemaVersion: 1, requestId: "invocation-1", input },
      accessDecisionAuthority: { acquire: acquireTurnAuthority },
    });
  return {
    source, canonical, policy, tools, invoke, executionAuthority, acquireTurnAuthority, listPendingVoiceRequests, submitVoiceResult, sendVoiceUpdate,
  };
}

describe("Realtime voice reply tools", () => {
  it.each(voiceToolPresentations)("lists and answers delivered requests for %s through %s using the authenticated thread", async (backend, adapter) => {
    const f = fixture(backend, adapter);
    expect(f.tools.catalogSummaries(f.source, adapter).map(({ id }) => id)).toEqual(REALTIME_VOICE_REPLY_TOOL_IDS);
    await expect(f.invoke(listId, {})).resolves.toMatchObject({
      state: "completed",
      output: { requests: pendingRequests },
    });
    await expect(f.invoke(submitId, answer)).resolves.toMatchObject({
      state: "completed",
      output: { status: "submitted" },
    });
    expect(f.listPendingVoiceRequests).toHaveBeenCalledExactlyOnceWith(f.source.scope, f.source.sourceThreadId);
    expect(f.submitVoiceResult).toHaveBeenCalledExactlyOnceWith(
      f.source.scope, f.source.sourceThreadId, requestIds, answer.text, expect.any(AbortSignal),
    );
    expect(f.acquireTurnAuthority).not.toHaveBeenCalled();
  });

  it("requires a current exact tool grant on the source thread and excludes standalone clients", async () => {
    const f = fixture();
    f.policy.enabledToolIds = [listId];
    expect(f.tools.catalogSummaries(f.source, "pi_sdk").map(({ id }) => id)).toEqual([listId]);
    expect(f.canonical.catalog("mcp", "principal_client").map(({ id }) => id)).toEqual(["thread.status"]);
    expect(() => f.canonical.prepareInlineInvocation("http", "principal_client", {
      toolId: submitId, schemaVersion: 1, requestId: "standalone", input: answer,
    })).toThrow(expect.objectContaining({ code: "permission_denied" }));
    await expect(f.invoke(submitId, answer)).rejects.toMatchObject({ toolError: { code: "permission_denied" } });

    f.executionAuthority.acquireAgentToolExecutionAuthority.mockImplementationOnce(async (...args) => {
      f.policy.enabledToolIds = [];
      return testAgentToolExecutionAuthority.acquireAgentToolExecutionAuthority(...args);
    });
    await expect(f.invoke(listId, {})).rejects.toMatchObject({ toolError: { code: "permission_denied" } });
    expect(f.listPendingVoiceRequests).not.toHaveBeenCalled();
    expect(f.submitVoiceResult).not.toHaveBeenCalled();
  });

  it("rejects explicit thread IDs, invalid groups, and overlong or blank answers", async () => {
    const f = fixture();
    for (const input of [
      { ...answer, threadId: "another-thread" },
      { ...answer, requestIds: [] },
      { ...answer, requestIds: ["same", "same"] },
      { ...answer, requestIds: Array.from({ length: MAX_PENDING_VOICE_REQUESTS + 1 }, (_, index) => String(index)) },
      { ...answer, text: "a".repeat(MAX_VOICE_RESULT_TEXT_LENGTH + 1) },
      { ...answer, text: "  \n  " },
    ]) {
      await expect(f.invoke(submitId, input)).rejects.toMatchObject({ toolError: { code: "invalid_input" } });
    }
    await expect(f.invoke(listId, { threadId: "another-thread" })).rejects.toMatchObject({
      toolError: { code: "invalid_input" },
    });
    expect(f.submitVoiceResult).not.toHaveBeenCalled();
    expect(f.listPendingVoiceRequests).not.toHaveBeenCalled();
  });

  it("aborts result processing when the trusted invocation is cancelled", async () => {
    const f = fixture();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    f.submitVoiceResult.mockImplementationOnce(async (_scope, _threadId, _ids, _text, signal) => {
      receivedSignal = signal;
      controller.abort();
      signal?.throwIfAborted();
      return { status: "submitted" };
    });
    await expect(f.invoke(submitId, answer, controller.signal)).rejects.toMatchObject({
      toolError: { code: "cancelled" },
    });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("explains when a fast result needs to wait for the input delivery record", async () => {
    const f = fixture();
    const message = "Voice request delivery is not confirmed yet. Try again after delivery is confirmed.";
    f.submitVoiceResult.mockRejectedValueOnce(new DomainError("invalid_transition", message, true));
    await expect(f.invoke(submitId, answer)).rejects.toMatchObject({
      toolError: { code: "conflict", message, retryable: true },
    });
    await expect(f.invoke(submitId, answer)).resolves.toMatchObject({ state: "completed" });
  });
});

describe("Send voice update tool", () => {
  it.each(voiceToolPresentations)("sends a granted notice for %s through %s from an independent thread", async (backend, adapter) => {
    const f = fixture(backend, adapter, "build-thread");
    f.policy.enabledToolIds = [updateId];
    expect(f.tools.catalogSummaries(f.source, adapter).map(({ id }) => id)).toEqual([updateId]);
    await expect(f.invoke(updateId, notice)).resolves.toMatchObject({
      state: "completed", output: { result: { status: "accepted" } },
    });
    expect(f.sendVoiceUpdate).toHaveBeenCalledExactlyOnceWith(f.source.scope, notice.text, expect.any(AbortSignal));
    expect(f.listPendingVoiceRequests).not.toHaveBeenCalled();
    expect(f.submitVoiceResult).not.toHaveBeenCalled();
    expect(f.acquireTurnAuthority).not.toHaveBeenCalled();
  });

  it("requires its own current grant and excludes standalone tool clients", async () => {
    const f = fixture();
    expect(f.tools.catalogSummaries(f.source, "pi_sdk").map(({ id }) => id)).toEqual(REALTIME_VOICE_REPLY_TOOL_IDS);
    expect(() => f.canonical.prepareInlineInvocation("http", "principal_client", {
      toolId: updateId, schemaVersion: 1, requestId: "standalone", input: notice,
    })).toThrow(expect.objectContaining({ code: "permission_denied" }));
    await expect(f.invoke(updateId, notice)).rejects.toMatchObject({ toolError: { code: "permission_denied" } });

    f.policy.enabledToolIds = [updateId];
    f.executionAuthority.acquireAgentToolExecutionAuthority.mockImplementationOnce(async (...args) => {
      f.policy.enabledToolIds = [];
      return testAgentToolExecutionAuthority.acquireAgentToolExecutionAuthority(...args);
    });
    await expect(f.invoke(updateId, notice)).rejects.toMatchObject({ toolError: { code: "permission_denied" } });
    expect(f.sendVoiceUpdate).not.toHaveBeenCalled();
  });

  it("accepts only one nonblank bounded text field", async () => {
    const f = fixture();
    f.policy.enabledToolIds = [updateId];
    for (const input of [
      {},
      { ...notice, threadId: "another-thread" },
      { ...notice, clientId: "another-client" },
      { ...notice, callId: "another-call" },
      { ...notice, requestIds },
      { text: "a".repeat(MAX_VOICE_RESULT_TEXT_LENGTH + 1) },
      { text: "  \n  " },
    ]) {
      await expect(f.invoke(updateId, input)).rejects.toMatchObject({ toolError: { code: "invalid_input" } });
    }
    expect(f.sendVoiceUpdate).not.toHaveBeenCalled();
  });

  it.each(["no_call", "not_ready"] as const)("returns %s as a definite non-delivery", async reason => {
    const f = fixture();
    f.policy.enabledToolIds = [updateId];
    f.sendVoiceUpdate.mockResolvedValueOnce({ status: "noop", reason });
    await expect(f.invoke(updateId, notice)).resolves.toMatchObject({
      state: "completed", output: { result: { status: "noop", reason } },
    });
  });

  it.each([
    ["bad_request", "invalid_input", "Limit the voice update to 500 tokens."],
    ["runtime_unavailable", "unavailable", "GPT-Live rejected the voice update."],
    ["operation_outcome_uncertain", "uncertain_outcome", "GPT-Live did not confirm the voice update."],
  ] as const)("preserves the notice service's %s explanation", async (domainCode, code, message) => {
    const f = fixture();
    f.policy.enabledToolIds = [updateId];
    f.sendVoiceUpdate.mockRejectedValueOnce(new DomainError(domainCode, message));
    await expect(f.invoke(updateId, notice)).rejects.toMatchObject({ toolError: { code, message, retryable: false } });
  });
});
