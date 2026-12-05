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
const requestIds = ["voice-request-1", "voice-request-2"];
const pendingRequests = [
  { requestId: requestIds[0]!, text: "How is the build going?" },
  { requestId: requestIds[1]!, text: "Did the Android package finish too?" },
];
const answer = { requestIds, text: "The build finished, including Android." };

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

function fixture(backendKind: TrustedAgentToolSource["backendKind"] = "pi", adapter: AgentToolAdapter = "pi_sdk") {
  const source: TrustedAgentToolSource = {
    scope: { tenantId: "tenant", principalId: "principal" },
    sourceThreadId: "default-thread",
    sourceWorkspaceId: "workspace",
    sourceEnvironmentId: "environment",
    backendKind,
  };
  const listPendingVoiceRequests = vi.fn<RealtimeVoiceReplyTools["listPendingVoiceRequests"]>(() => ({ requests: pendingRequests }));
  const submitVoiceResult = vi.fn<RealtimeVoiceReplyTools["submitVoiceResult"]>(async () => ({ status: "submitted" }));
  const canonical = new CanonicalInlineAgentToolService({
    application: { readThreadStatus: async () => undefined },
    realtimeVoiceReplies: { listPendingVoiceRequests, submitVoiceResult },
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
    source, canonical, policy, tools, invoke, executionAuthority, acquireTurnAuthority, listPendingVoiceRequests, submitVoiceResult,
  };
}

describe("Realtime voice reply tools", () => {
  it.each([
    ["pi", "pi_sdk"],
    ["pi_native", "pi_rpc"],
    ["codex_app_server", "mcp"],
    ["claude_agent_sdk", "mcp"],
    ["opencode", "mcp"],
    ["antigravity", "mcp"],
    ["grok_build", "cli"],
  ] as const)("lists and answers delivered requests for %s through %s using the authenticated thread", async (backend, adapter) => {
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
