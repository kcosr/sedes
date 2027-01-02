import type {
  Query,
  NonNullableUsage,
  SDKAssistantMessage,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKSessionInfo,
  SDKUserMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { backgroundAgentNotice, backgroundAgentResult, backgroundAgentStarted, backgroundAgentTool } from "../helpers/claude-background-reply-frames.js";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { ClaudeInputQueue } from "../../src/server/backends/claude/claude-input-queue.js";
import {
  parseClaudeCliAuthStatus,
  type ClaudeQueryInput,
  type ClaudeSdkFacade,
} from "../../src/server/backends/claude/claude-sdk-facade.js";

// The esbuild override must match ONLY worker-main's facade import. Re-exporting
// the real module preserves release constants/types for other worker imports.
export * from "../../src/server/backends/claude/claude-sdk-facade.js";
export { FakeOutboundClaudeSdkFacade as OfficialClaudeSdkFacade };

export const OUTBOUND_CLAUDE_FIXTURE_LOG = ".outbound-claude-events.jsonl";
export const OUTBOUND_CLAUDE_PERMISSION_PROMPT = "[outbound-permission]";
export const DELEGATED_LAUNCH = "Launch a review on fixture target ";
export const DELEGATED_RELEASE = "request-review-permission";
export const DELEGATED_FINISH = "finish-delegated-review";
const DELEGATED_WORKER = "Offline review worker";
const DELEGATED_PROMPT = OUTBOUND_CLAUDE_PERMISSION_PROMPT + " Check the review checkout.";
export const BACKGROUND_LAUNCH = "Launch the two fixture subagents.";
export const BACKGROUND_STATUS = "Report while the two fixture subagents run.";
export const BACKGROUND_RELEASE = "complete-fixture-subagents";
export const BACKGROUND_QUEUE_BOTH = "queue-both-fixture-notices";
export const BACKGROUND_STEER_FIRST = "steer-first-parent-answer";
export const BACKGROUND_STEER = "Keep the first review brief.";
export const BACKGROUND_START_SECOND = "start-second-parent-answer";
export const BACKGROUND_FINISH_SECOND = "finish-second-parent-answer";
export const BACKGROUND_REPLIES = ["Both subagents launched.", "Both subagents are running.", "First subagent finished.", "Second subagent finished."] as const;
export const OUTBOUND_CLAUDE_AUTH_STATUS = {
  loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "Claude Max",
  email: "outbound-quota@example.test", orgName: "Outbound quota fixture", orgId: "5503a3bf-8edf-4741-9659-5aaed621e042",
};

export interface OutboundClaudeFixtureEvent {
  readonly event: "query_open" | "startup_probe" | "account_usage" | "send" | "permission_pending" |
    "permission_resolved" | "result" | "interrupt" | "query_close" | "query_error";
  readonly pid: number;
  readonly queryId: string;
  readonly sessionId: string;
  readonly sendCount: number;
  readonly operationId?: string;
  readonly behavior?: string;
}

/** Offline SDK facade loaded inside the real owned worker by test-only esbuild. */
export class FakeOutboundClaudeSdkFacade implements ClaudeSdkFacade {
  readonly #sessions = new Map<string, { info: SDKSessionInfo; messages: SessionMessage[] }>();
  #queryCount = 0;

  async readCliRelease(): Promise<string> { return "2.1.287"; }
  async readCliAuthStatus() { return parseClaudeCliAuthStatus(JSON.stringify(OUTBOUND_CLAUDE_AUTH_STATUS)); }
  async listSessions() { return [...this.#sessions.values()].map((value) => value.info); }
  async getSessionInfo(sessionId: string) { return this.#sessions.get(sessionId)?.info; }
  async getSessionMessages(sessionId: string) { return [...(this.#sessions.get(sessionId)?.messages ?? [])]; }
  async hasSessionTranscript(sessionId: string) { return this.#sessions.has(sessionId); }
  async renameSession(sessionId: string, title: string) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error("outbound_claude_fixture_session_missing");
    session.info = { ...session.info, customTitle: title, summary: title };
  }

  createQuery(input: ClaudeQueryInput): Query {
    if (++this.#queryCount > 128) throw new Error("outbound_claude_fixture_query_limit");
    if (typeof input.prompt === "string") throw new Error("outbound_claude_fixture_streaming_input_required");
    const sessionId = input.options.sessionId ?? input.options.resume ?? randomUUID();
    const queryId = randomUUID();
    const cwd = input.options.cwd;
    if (!cwd || !path.isAbsolute(cwd)) throw new Error("outbound_claude_fixture_cwd_invalid");
    const directory = input.options.env?.CLAUDE_CONFIG_DIR ?? cwd;
    if (!path.isAbsolute(directory)) throw new Error("outbound_claude_fixture_log_directory_invalid");
    const filename = path.join(directory, OUTBOUND_CLAUDE_FIXTURE_LOG);
    const messages = new ClaudeInputQueue<SDKMessage>(32);
    const iterator = input.prompt[Symbol.asyncIterator]();
    const controller = new AbortController();
    let currentTurn: AbortController | undefined;
    let sendCount = 0;
    let closed = false;
    let finishClose!: () => void;
    const didClose = new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
      finishClose = () => resolve({ done: true, value: undefined });
    });
    const log = (event: OutboundClaudeFixtureEvent["event"], extra: { operationId?: string; behavior?: string } = {}) => {
      appendFileSync(filename, `${JSON.stringify({ event, pid: process.pid, queryId, sessionId, sendCount, ...extra })}\n`, { mode: 0o600 });
    };
    const emit = (message: SDKMessage) => {
      if (closed) return;
      messages.push(message);
      if ((message.type === "user" || message.type === "assistant") && input.options.persistSession !== false) {
        const session = this.#sessions.get(sessionId);
        if (session) {
          if (!message.uuid) throw new Error("outbound_claude_fixture_message_identity_missing");
          session.messages.push({
            type: message.type,
            uuid: message.uuid,
            session_id: sessionId,
            message: message.message,
            parent_tool_use_id: message.parent_tool_use_id,
            parent_agent_id: null,
          });
          session.info = { ...session.info, lastModified: Date.now() };
        }
      }
    };
    const close = () => {
      if (closed) return;
      log("query_close");
      closed = true;
      controller.abort(new Error("outbound_claude_fixture_closed"));
      currentTurn?.abort(controller.signal.reason);
      finishClose();
      messages.close();
      input.options.abortController?.signal.removeEventListener("abort", close);
      void iterator.return?.();
    };
    log("query_open");
    emit({
      type: "system", subtype: "init", apiKeySource: "oauth", claude_code_version: "2.1.287",
      cwd, tools: input.options.persistSession === false ? [] : ["Bash"], mcp_servers: [],
      model: "claude-sonnet-5", permissionMode: input.options.permissionMode ?? "default",
      slash_commands: [], output_style: "default", skills: [], plugins: [], uuid: randomUUID(), session_id: sessionId,
    });
    input.options.abortController?.signal.addEventListener("abort", close, { once: true });
    if (input.options.abortController?.signal.aborted) close();

    const children = [1, 2].map(index => ({
      taskId: `agent-fixture-${index}`, runId: randomUUID(), toolUseId: `toolu_launch-${index}`,
    }));
    const waitForGate = async (gate: string) => {
      while (!closed && !existsSync(path.join(cwd, gate))) await delay(10);
      return !closed;
    };
    const run = async () => {
      while (!closed) {
        const next = await Promise.race([iterator.next(), didClose]);
        if (next.done || closed) return;
        const prompt = next.value;
        if (prompt.shouldQuery === false || prompt.isSynthetic === true) {
          log("startup_probe", { ...(prompt.uuid ? { operationId: prompt.uuid } : {}) });
          continue;
        }
        if (++sendCount > 32) throw new Error("outbound_claude_fixture_send_limit");
        const operationId = prompt.uuid;
        if (!operationId) throw new Error("outbound_claude_fixture_operation_missing");
        log("send", { operationId });
        if (input.options.persistSession !== false && !this.#sessions.has(sessionId)) {
          this.#sessions.set(sessionId, {
            info: { sessionId, summary: "Offline outbound Claude conversation", cwd, lastModified: Date.now() },
            messages: [],
          });
        }
        currentTurn = new AbortController();
        let response = "Offline outbound Claude response.";
        const text = typeof prompt.message.content === "string" ? prompt.message.content : JSON.stringify(prompt.message.content);
        const backgroundNotice = text.startsWith('{"deliveryId":') && text.includes('"sourceThreadTitle":"Two background reviews"');
        const delegatedLaunch = text.startsWith(DELEGATED_LAUNCH);
        const requestNotice = text.startsWith("Agent needs input\n") && text.includes(DELEGATED_WORKER);
        const delegatedWorker = text.endsWith(DELEGATED_PROMPT);
        const nativeLifecycle = backgroundNotice || text === BACKGROUND_LAUNCH || text === BACKGROUND_STATUS ||
          delegatedLaunch || delegatedWorker || requestNotice;
        const lifecycle = (state: "queued" | "started" | "completed") => emit({ type: "command_lifecycle",
          command_uuid: operationId, state, uuid: randomUUID(), session_id: sessionId } as unknown as SDKMessage);
        if (nativeLifecycle) {
          lifecycle("queued");
          lifecycle("started");
          emit({ type: "system", subtype: "session_state_changed", state: "running", uuid: randomUUID(), session_id: sessionId });
        }
        emit({ ...prompt, session_id: sessionId });
        if (delegatedLaunch || requestNotice) {
          const invoke = async (name: string, body: object) => {
            const { stdout } = await promisify(execFile)("sedes",
              ["tool", "invoke", name, "--input-json", JSON.stringify(body), "--json"],
              { env: input.options.env, cwd, timeout: 15_000 });
            return JSON.parse(stdout);
          };
          if (delegatedLaunch) {
            const { threadId } = await invoke("thread.create", {
              title: DELEGATED_WORKER,
              configuration: { kind: "custom", targetId: text.slice(DELEGATED_LAUNCH.length),
                backendOverrides: [{ id: "model", value: "claude-sonnet-5" }, { id: "reasoning_effort", value: "low" }] },
            });
            const { callbackId } = await invoke("thread.send", { threadId, message: DELEGATED_PROMPT, callback: true });
            response = "Started review " + threadId + " with callback " + callbackId + ".";
          } else {
            const { threadId, requests } = JSON.parse(text.split("\n")[1]!);
            const result = await invoke("thread.requests", { threadId, noticeId: requests[0].noticeId });
            const request = result.requests[0];
            if (request?.kind !== "approval" || request.command !== "printf outbound-fixture") {
              throw new Error("outbound_claude_fixture_unexpected_approval");
            }
            const { status } = await invoke("thread.approval.decide", {
              threadId, handle: request.handle, decision: "allow_once", mutationId: randomUUID(),
              reason: "The offline command prints a fixed test string.",
            });
            response = "Reviewed fixture command. Decision " + status + ".";
          }
        }
        // Make the caller finish its own turn before this approval opens.
        if (delegatedWorker && !await waitForGate(DELEGATED_RELEASE)) return;
        if (text.includes(OUTBOUND_CLAUDE_PERMISSION_PROMPT)) {
          if (!input.options.canUseTool) throw new Error("outbound_claude_fixture_permission_callback_missing");
          const toolUseID = `outbound-tool-${randomUUID()}`;
          const requestId = `outbound-permission-${randomUUID()}`;
          const toolInput = { command: "printf outbound-fixture", description: "Offline fixture permission request" };
          emit(assistant(sessionId, [{ type: "tool_use", id: toolUseID, name: "Bash", input: toolInput }], "tool_use"));
          log("permission_pending", { operationId });
          const permission = await input.options.canUseTool("Bash", toolInput, {
            signal: AbortSignal.any([controller.signal, currentTurn.signal]), toolUseID, requestId,
          });
          if (closed) return;
          if (!permission) throw new Error("outbound_claude_fixture_permission_result_missing");
          log("permission_resolved", { operationId, behavior: permission.behavior });
          if (delegatedWorker && !await waitForGate(DELEGATED_FINISH)) return;
          response = permission.behavior === "allow" ? "Offline permission approved." : "Offline permission denied.";
          emit({ type: "user", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseID, content: response, is_error: permission.behavior !== "allow" }] } });
        }
        if (text === BACKGROUND_LAUNCH) {
          response = BACKGROUND_REPLIES[0];
          for (const child of children) {
            emit(assistant(sessionId, [backgroundAgentTool(child)], "tool_use"));
            emit(backgroundAgentStarted(sessionId, child));
            emit({ type: "user", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
              message: { role: "user", content: [{ type: "tool_result", tool_use_id: child.toolUseId, content: "Subagent running." }] } });
          }
        }
        if (text === BACKGROUND_STATUS) response = BACKGROUND_REPLIES[1];
        if (backgroundNotice) {
          const notice = JSON.parse(text);
          if (notice.event === "turn.completed" && BACKGROUND_REPLIES.some(reply => reply === notice.reply?.text)) {
            await promisify(execFile)("sedes", ["tool", "invoke", "turn.publish_summary", "--input-json",
              JSON.stringify({ deliveryId: notice.deliveryId, result: { kind: "summary", text: `Summary of: ${notice.reply.text}` } }), "--json"],
              { env: input.options.env, cwd, timeout: 15_000 });
          }
        }
        if (closed) return;
        emit(assistant(sessionId, [{ type: "text", text: response, citations: null }], "end_turn"));
        emit({
          type: "result", subtype: "success", duration_ms: 1, duration_api_ms: 0,
          is_error: false, num_turns: 1, result: response, stop_reason: "end_turn", total_cost_usd: 0,
          usage: usage(), modelUsage: {}, permission_denials: [], user_message_uuid: operationId,
          uuid: randomUUID(), session_id: sessionId,
        });
        if (nativeLifecycle) {
          lifecycle("completed");
          emit({ type: "system", subtype: "session_state_changed", state: "idle", uuid: randomUUID(), session_id: sessionId });
        }
        log("result", { operationId });
        currentTurn = undefined;
        if (text === BACKGROUND_STATUS) {
          // The test releases both jobs only after the two submitted replies reach the recipient.
          if (!await waitForGate(BACKGROUND_RELEASE)) return;
          const queuedTogether = existsSync(path.join(cwd, BACKGROUND_QUEUE_BOTH));
          emit(backgroundAgentNotice(sessionId, children[0]!));
          if (queuedTogether) emit(backgroundAgentNotice(sessionId, children[1]!));
          for (const [index, child] of children.entries()) {
            if (queuedTogether && index === 1 && !await waitForGate(BACKGROUND_START_SECOND)) return;
            const reply = BACKGROUND_REPLIES[index + 2]!;
            const origin = { kind: "task-notification" as const, runId: child.runId };
            // Claude persists the consumed input; it only streams the notice at enqueue.
            const consumed = { type: "user" as const, uuid: randomUUID(), session_id: sessionId,
              parent_tool_use_id: null, parent_agent_id: null, origin,
              message: { role: "user", content: `<task-notification><task-id>${child.taskId}</task-id><tool-use-id>${child.toolUseId}</tool-use-id><status>completed</status></task-notification>` } };
            this.#sessions.get(sessionId)!.messages.push(consumed);
            let steerId: SDKUserMessage["uuid"];
            if (index === 0 && existsSync(path.join(cwd, BACKGROUND_STEER_FIRST))) {
              const toolUseId = "toolu-review-status";
              emit(assistant(sessionId, [{ type: "tool_use", name: "Bash", id: toolUseId, input: { command: "true" } }], "tool_use"));
              emit({ type: "user", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
                message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Done." }] } });
              const nextInput = await Promise.race([iterator.next(), didClose]);
              if (nextInput.done || closed) return;
              const steer = nextInput.value;
              if (steer.message.content !== BACKGROUND_STEER || !steer.uuid) throw new Error("fixture_expected_background_steer");
              for (const state of ["queued", "started"]) {
                emit({ type: "command_lifecycle", command_uuid: steer.uuid, state, uuid: randomUUID(), session_id: sessionId } as unknown as SDKMessage);
              }
              const queuedSteer = { type: "user" as const, uuid: steer.uuid, session_id: sessionId,
                parent_tool_use_id: null, parent_agent_id: null, message: steer.message, isQueuedCommand: true };
              this.#sessions.get(sessionId)!.messages.push(queuedSteer);
              steerId = steer.uuid;
            }
            const stamp = steerId ? { user_message_uuid: steerId, user_message_uuids: [steerId] } : {};
            emit({ ...assistant(sessionId, [{ type: "text", text: reply, citations: null }], "end_turn"), ...stamp });
            if (!queuedTogether && index === 0) emit(backgroundAgentNotice(sessionId, children[1]!));
            if (queuedTogether && index === 1 && !await waitForGate(BACKGROUND_FINISH_SECOND)) return;
            emit({ ...backgroundAgentResult(sessionId, child, reply), ...stamp });
          }
        }
      }
    };
    void run().catch((error: unknown) => {
      if (closed) return;
      log("query_error");
      messages.fail(error);
    });
    return Object.assign(messages[Symbol.asyncIterator](), {
      [Symbol.asyncIterator]() { return this; },
      initializationResult: async () => initialization(),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (options: { skipBehaviors?: boolean }) => {
        if (options.skipBehaviors !== true || input.options.persistSession !== false || cwd !== "/" || sendCount !== 0) {
          throw new Error("outbound_claude_fixture_account_query_invalid");
        }
        log("account_usage");
        const reset = new Date(Date.now() + 7 * 86_400_000).toISOString();
        return {
          subscription_type: "max", behaviors: null, rate_limits_available: true,
          rate_limits: {
            seven_day: { utilization: 53, resets_at: reset },
            model_scoped: [{ display_name: "Fable", utilization: 65, resets_at: reset }],
          },
        };
      },
      interrupt: async () => {
        log("interrupt");
        currentTurn?.abort(new Error("outbound_claude_fixture_interrupted"));
        return { still_queued: [] };
      },
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      applyFlagSettings: async () => undefined,
      close,
    }) as unknown as Query;
  }
}

function initialization(): SDKControlInitializeResponse {
  return {
    commands: [], agents: [], output_style: "default", available_output_styles: ["default"],
    models: [{ value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Claude Sonnet 5",
      description: "Offline deterministic fixture", supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }],
    account: { apiProvider: "firstParty", subscriptionType: "Claude Max", tokenSource: "oauth",
      email: OUTBOUND_CLAUDE_AUTH_STATUS.email, organization: OUTBOUND_CLAUDE_AUTH_STATUS.orgName },
  };
}

function usage(): NonNullableUsage {
  return { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard", inference_geo: "not_available", iterations: [], speed: "standard",
    fallback_credit: { status: { type: "not_applied", reason: "not_enabled" } },
    output_tokens_details: { thinking_tokens: 0 },
  };
}

function assistant(
  sessionId: string,
  content: SDKAssistantMessage["message"]["content"],
  stopReason: SDKAssistantMessage["message"]["stop_reason"],
): SDKAssistantMessage {
  return { type: "assistant", uuid: randomUUID(), session_id: sessionId, parent_tool_use_id: null,
    message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-sonnet-5",
      content, stop_reason: stopReason, stop_sequence: null, usage: usage(),
      container: null, context_management: null, diagnostics: null, stop_details: null,
    },
  };
}
