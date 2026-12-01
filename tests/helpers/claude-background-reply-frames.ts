import type {
  SDKResultSuccess,
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
} from "@anthropic-ai/claude-agent-sdk";

export interface BackgroundAgentRun {
  readonly taskId: string;
  readonly runId: string;
  readonly toolUseId: string;
}

export function backgroundAgentTool(run: BackgroundAgentRun) {
  return {
    type: "tool_use" as const,
    name: "Agent",
    id: run.toolUseId,
    input: {
      description: "Background review",
      prompt: "Review this request.",
      run_in_background: true,
    },
  };
}

export function backgroundAgentStarted(sessionId: string, run: BackgroundAgentRun): SDKTaskStartedMessage {
  return {
    type: "system",
    subtype: "task_started",
    session_id: sessionId,
    uuid: crypto.randomUUID(),
    task_type: "local_agent",
    is_backgrounded: true,
    spawn_depth: 1,
    task_id: run.taskId,
    tool_use_id: run.toolUseId,
    run_id: run.runId,
    description: "Background review",
  };
}

export function backgroundAgentNotice(sessionId: string, run: BackgroundAgentRun): SDKTaskNotificationMessage {
  return {
    type: "system",
    subtype: "task_notification",
    session_id: sessionId,
    uuid: crypto.randomUUID(),
    task_id: run.taskId,
    tool_use_id: run.toolUseId,
    run_id: run.runId,
    status: "completed",
    summary: "Background review complete",
    output_file: "/tmp/fixture-review.txt",
  };
}

export function backgroundAgentResult(sessionId: string, run: BackgroundAgentRun, text: string): SDKResultSuccess {
  return {
    type: "result",
    subtype: "success",
    session_id: sessionId,
    uuid: crypto.randomUUID(),
    origin: { kind: "task-notification", runId: run.runId },
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    is_error: false,
    num_turns: 1,
    result: text,
    stop_reason: "end_turn",
    terminal_reason: "completed",
    usage: {
      input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
      cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
      fallback_credit: null, inference_geo: "global", iterations: [], output_tokens_details: { thinking_tokens: 0 },
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 }, service_tier: "standard", speed: "standard",
    },
    modelUsage: {},
    permission_denials: [],
  };
}
