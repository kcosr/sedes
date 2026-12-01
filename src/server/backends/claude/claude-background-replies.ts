import type { SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { isRecord } from "../../../shared/json-guards.js";
import { claudeResultIsNotificationDrain, claudeResultUserMessageIds } from "./claude-result-lifecycle.js";

const MAXIMUM_RECORDS = 1024;
const MAXIMUM_AGE_MS = 24 * 60 * 60_000;
const MAXIMUM_ANCESTORS = 32;

type Launch = {
  readonly observedAt: number;
  readonly messageUuid: string;
  readonly owner: object | string;
  registered?: true;
  /** Filled only when the exact launching turn settles with verified ancestry. */
  ancestry?: string[];
};
type Registration = {
  readonly observedAt: number;
  readonly runId: string;
  readonly launch: Launch;
  readonly toolUseId: string;
  armed: boolean;
};

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 512;
}

function retain<T extends { observedAt: number }>(records: Map<string, T>, key: string, value: T): void {
  records.delete(key);
  for (const [id, record] of records) {
    if (records.size < MAXIMUM_RECORDS && value.observedAt - record.observedAt <= MAXIMUM_AGE_MS) break;
    records.delete(id);
  }
  records.set(key, value);
}

/** Evidence on a single, continuously observed parent query. History and task inventory never register work. */
export class ClaudeBackgroundReplies {
  readonly #launches = new Map<string, Launch>();
  readonly #tasks = new Map<string, Registration>();
  readonly #reported = new Set<"run_id_unavailable" | "observation_lost">();
  #unattributedDrain = false;
  #lastResultIndex: number | undefined;

  constructor(private readonly now: () => number) {}

  reset(): void {
    if (this.#launches.size || this.#tasks.size) this.#report("observation_lost");
    this.#launches.clear();
    this.#tasks.clear();
    this.#unattributedDrain = false;
    this.#lastResultIndex = undefined;
  }

  assistant(message: Extract<SDKMessage, { type: "assistant" }>, owner: object | string): void {
    for (const block of message.message.content) {
      if (block.type === "tool_use" && block.name === "Agent" && validId(block.id) &&
          isRecord(block.input) && block.input.run_in_background === true) {
        retain(this.#launches, block.id, { observedAt: this.now(), messageUuid: message.uuid, owner });
      }
    }
  }

  /** Use the settled projection, including any correction to a speculative provider boundary. */
  settleLaunches(owner: object | string, backendTurnId: string, ancestors: readonly string[],
    turnByMessage: ReadonlyMap<string, string>): void {
    if (ancestors.length >= MAXIMUM_ANCESTORS) return;
    for (const launch of this.#launches.values()) {
      if (launch.owner === owner && turnByMessage.get(launch.messageUuid) === backendTurnId) {
        launch.ancestry = [backendTurnId, ...ancestors];
      }
    }
  }

  started(message: Extract<SDKMessage, { type: "system"; subtype: "task_started" }>): void {
    if (!validId(message.task_id)) return;
    const prior = this.#tasks.get(message.task_id);
    // The SDK orders runs of a resumed task lexically. A late registration
    // must not displace a newer launch or reactivate an already armed run.
    if (prior && validId(message.run_id) && prior.runId >= message.run_id) return;
    this.#tasks.delete(message.task_id);
    if (message.task_type !== "local_agent" || message.is_backgrounded !== true ||
        message.ambient || message.skip_transcript || message.parent_task_id ||
        (message.spawn_depth !== undefined && message.spawn_depth !== 1) || !validId(message.tool_use_id)) return;
    const launch = this.#launches.get(message.tool_use_id);
    if (!launch || launch.registered) return;
    launch.registered = true;
    if (!validId(message.run_id)) {
      this.#report("run_id_unavailable");
      return;
    }
    retain(this.#tasks, message.task_id, { observedAt: this.now(), launch, runId: message.run_id, toolUseId: message.tool_use_id, armed: false });
  }

  updated(message: Extract<SDKMessage, { type: "system"; subtype: "task_updated" }>): void {
    const task = this.#tasks.get(message.task_id);
    if (task && (message.run_id === undefined || message.run_id === task.runId) &&
        (message.patch.status === "failed" || message.patch.status === "killed" || message.patch.is_backgrounded === false)) {
      this.#tasks.delete(message.task_id);
    }
  }

  notified(message: Extract<SDKMessage, { type: "system"; subtype: "task_notification" }>): void {
    const task = this.#tasks.get(message.task_id);
    if (!task) return;
    if (!validId(message.run_id)) {
      if (this.#launches.has(task.toolUseId)) this.#report("run_id_unavailable");
      this.#tasks.delete(message.task_id);
      return;
    }
    if (message.run_id !== task.runId) {
      if (message.run_id > task.runId) this.#tasks.delete(message.task_id);
      return;
    }
    if (message.ambient || message.skip_transcript || message.reason || message.status !== "completed" ||
        (message.tool_use_id !== undefined && task.toolUseId !== message.tool_use_id)) {
      this.#tasks.delete(message.task_id);
      return;
    }
    task.armed = true;
  }

  /** Consume even ineligible/absorbed results so a run cannot authorize a later turn. */
  consume(result: SDKResultMessage): string[] | undefined {
    // Numbered CLI results can reveal a missed drain even on a local stdio
    // stream. A fresh contiguous chain may start after this observed result.
    if (result.result_index !== undefined && this.#lastResultIndex !== undefined &&
        result.result_index !== this.#lastResultIndex + 1) this.reset();
    this.#lastResultIndex = result.result_index;
    if (result.origin?.kind !== "task-notification") {
      // Older or external inputs can lack even a typed notification origin.
      // An unidentified empty receipt keeps the batch ambiguous. An ordinary
      // result closes it, including when the batch answered a foreground input.
      this.#unattributedDrain = result.subtype === "success" && !result.is_error && result.num_turns === 0 &&
        result.result === "" && !claudeResultUserMessageIds(result).length;
      return;
    }
    const { runId, subkind } = result.origin;
    const drained = claudeResultIsNotificationDrain(result);
    // This SDK exposes separate zero-round receipts but no batch ID or
    // authoritative member list. Without the latter, fail closed for the
    // following task result, regardless of which known run the drain names.
    const ambiguous = this.#unattributedDrain;
    this.#unattributedDrain = drained;
    if (!validId(runId)) {
      if ([...this.#tasks.values()].some(task => task.armed)) this.#report("run_id_unavailable");
      return;
    }
    const matches = [...this.#tasks].filter(([, task]) => task.runId === runId);
    if (matches.length !== 1) return;
    const [taskId, task] = matches[0]!;
    const launch = this.#launches.get(task.toolUseId);
    this.#tasks.delete(taskId);
    if (launch !== task.launch) return;
    this.#launches.delete(task.toolUseId);
    if (ambiguous || drained || !task.armed || !launch.ancestry || subkind !== undefined ||
        ("producer" in result.origin && result.origin.producer !== undefined && result.origin.producer !== "session-task") ||
        (result.terminal_reason !== undefined && result.terminal_reason !== "completed") ||
        (result.stop_reason != null && result.stop_reason !== "end_turn" && result.stop_reason !== "stop_sequence") ||
        result.is_error || result.subtype !== "success" || result.resume_reason || !Number.isSafeInteger(result.num_turns) || result.num_turns < 1 ||
        claudeResultUserMessageIds(result).length || this.now() - Math.min(launch.observedAt, task.observedAt) > MAXIMUM_AGE_MS) return;
    return launch.ancestry;
  }

  #report(reason: "run_id_unavailable" | "observation_lost"): void {
    if (this.#reported.has(reason)) return;
    this.#reported.add(reason);
    console.info("claude_background_reply_suppressed", { reason });
  }
}
