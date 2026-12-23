import { backendHistoryPageSchema, backendItemSchema, backendTurnSchema, type BackendConversationSnapshot, type BackendItem, type BackendTurn } from "../../../shared/protocol/backend.js";
import type { UsageSnapshot } from "../../../shared/protocol/conversation.js";
import { boundDisplayText, boundText, boundValue, preserveMessageText } from "../../conversations/payload-policy.js";
import type { BackendHistoryPage, HistoryPageInput, LocateTurnInput, LocateTurnResult } from "../contracts.js";
import type { AntigravityNativeHistory, AntigravityNativeStep } from "./native-schema.js";
import { inspectAntigravityInput, type AntigravitySubmissionScope } from "./submission.js";
import { antigravityNativeActivity } from "./host/native-activity.js";
import { MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES, serializedUtf8Bytes } from "../../../shared/protocol/payload.js";
import { antigravityTerminatedExecutionHeads, antigravityNativeTerminalOutcome, isAntigravityStandaloneDiagnostic } from "./native-execution.js";

export const antigravityTurnId = (index: number): string => `input:${index}`;
type NativeInput = ReturnType<typeof inspectAntigravityInput>;
interface InputEvidence {
  input: NativeInput;
  nextPlanner: number;
  nextTurnBoundary: number;
  nextContinuation: number;
}

// Index future evidence once per acquisition. A new ordinary input owns its
// planner even when agy writes a previously withdrawn steer with the same ID.
function indexInputs(native: AntigravityNativeHistory, scope: AntigravitySubmissionScope,
  terminated: ReturnType<typeof antigravityTerminatedExecutionHeads>) {
  const inputs = new Map<number, InputEvidence>();
  const planners = new Map<string, number>();
  const continuations = new Map<string, number>();
  let nextTurnBoundary = Infinity, nextContinuation = Infinity;
  let nextUnattributedContinuation = Infinity, nextPlannerStep = Infinity, nextExecutionStep = Infinity;
  for (let i = native.steps.length - 1; i >= 0; i--) {
    const step = native.steps[i]!;
    if (step.user) {
      const input = inspectAntigravityInput(scope, step.user.text);
      const nextPlanner = step.executionId ? planners.get(step.executionId) ?? Infinity : Infinity;
      // A wake with an explicit foreign execution cannot claim this input's
      // planner. With no execution ID the wake's ownership is ambiguous.
      const matchingWake = step.executionId ? Math.min(continuations.get(step.executionId) ?? Infinity, nextUnattributedContinuation) : nextContinuation;
      inputs.set(step.index, { input, nextPlanner, nextTurnBoundary, nextContinuation: matchingWake });
      if (input.delivery !== "steer") nextTurnBoundary = i;
    }
    // A later wake starts a new turn if this is the settled planner or
    // executed head it observes. Exclude the current row's own wake.
    if ((nextContinuation <= nextPlannerStep && antigravityNativeTerminalOutcome(step)) ||
        (nextContinuation <= nextExecutionStep && step.executionId && terminated.get(step.executionId)?.index === step.index)) {
      nextTurnBoundary = Math.min(nextTurnBoundary, nextContinuation);
    }
    if (step.continuation) {
      nextContinuation = i;
      if (step.executionId) continuations.set(step.executionId, i);
      else nextUnattributedContinuation = i;
    }
    if (step.response) {
      nextPlannerStep = i;
      if (step.executionId) planners.set(step.executionId, i);
    }
    if (!step.user && !isAntigravityStandaloneDiagnostic(step)) nextExecutionStep = i;
  }
  return inputs;
}

export function antigravityStepStatus(status: number): BackendItem["status"] {
  if (status === 3 || status === 4 || status === 5) return "completed";
  if (status === 6 || status === 12) return "interrupted";
  if (status === 7) return "failed";
  return "streaming";
}
export interface AntigravityProjection {
  snapshot: BackendConversationSnapshot;
  usage: UsageSnapshot;
  stepTurns: ReadonlyMap<number, string>;
  stagedSteers: ReadonlySet<string>;
  steerTargetKnown: boolean;
  quiescent: boolean;
}
// A native step can acquire optional reasoning/text after later items have
// appeared. Reserve immutable slots so that growth never renumbers an item.
const itemSlots = { continuation: 0, user: 1, thinking: 2, assistant: 3, command: 4, tool: 4, error: 5 } as const;
export function projectAntigravityHistory(native: AntigravityNativeHistory, scope: AntigravitySubmissionScope): AntigravityProjection {
  const snapshot: BackendConversationSnapshot = { orderedBackendTurnIds: [], turnsById: {}, itemsById: {}, runState: "idle" };
  const stepTurns = new Map<number, string>();
  const stagedSteers = new Set<string>();
  let turn: BackendTurn | undefined;
  let lastResponse: AntigravityNativeStep | undefined;
  let lastStep: AntigravityNativeStep | undefined;
  let trailingDiagnostic: string | undefined;
  let inputExecutionId: string | undefined;
  let lastExecutionId: string | undefined;
  const terminated = antigravityTerminatedExecutionHeads(native);
  const inputs = indexInputs(native, scope, terminated);
  const terminalHead = () => {
    const head = lastStep?.executionId ? terminated.get(lastStep.executionId) : undefined;
    return head && head.index === lastStep?.index ? head : undefined;
  };
  const settle = () => {
    if (!turn) return;
    const last = lastResponse;
    const outcome = antigravityNativeTerminalOutcome(last);
    if (outcome === "failed") {
      turn.status = "failed"; turn.endedBy = "failed";
      if (last?.error) turn.failure = { message: boundDisplayText(last.error) };
    } else if (outcome === "interrupted") {
      turn.status = "interrupted"; turn.endedBy = "interrupted";
    } else if (outcome === "completed") {
      turn.status = "completed"; turn.endedBy = "agent_settled";
    }
    if (turn.status !== "in_progress" && last?.completedAt) turn.completedAt = last.completedAt;
    else if (turn.status === "in_progress" && lastStep?.executionId) {
      const terminal = terminalHead();
      if (terminal) {
        turn.status = terminal.outcome; turn.endedBy = terminal.outcome;
        if (terminal.outcome === "failed") {
          const headError = !lastStep.tool && !lastStep.command && (lastStep.response || lastStep.type === 17)
            ? lastStep.error : undefined;
          // ERROR receipts may precede the system notice containing the user-facing cause.
          // Leave failure unspecified until then so a later revision can enrich this turn.
          const error = headError ?? (terminal.terminationReason === 1 ? trailingDiagnostic : "Antigravity execution stopped before completing.");
          if (error) turn.failure = { message: boundDisplayText(error) };
        }
        if (lastStep.completedAt) turn.completedAt = lastStep.completedAt;
      }
    }
  };
  const add = (step: AntigravityNativeStep, suffix: keyof typeof itemSlots, part: Omit<BackendItem, "backendItemId" | "backendTurnId" | "status" | "sourceOrder">, status = antigravityStepStatus(step.status)) => {
    if (!turn) return;
    const sourceOrder = step.index * 8 + itemSlots[suffix];
    if (!Number.isSafeInteger(sourceOrder) || sourceOrder < 0) throw new Error("antigravity_item_order_invalid");
    const item = { ...part, backendItemId: `step:${step.index}:${suffix}`, backendTurnId: turn.backendTurnId, status,
      sourceOrder, ...(step.createdAt ? { startedAt: step.createdAt } : {}), ...(step.completedAt ? { completedAt: step.completedAt } : {}) } as BackendItem;
    snapshot.itemsById[item.backendItemId] = item; turn.orderedBackendItemIds.push(item.backendItemId);
  };
  for (const step of native.steps) {
    if (step.continuation) {
      if (step.continuation.recipient !== scope.binding.sessionId) throw new Error("antigravity_continuation_scope_mismatch");
      settle();
      if (!turn || turn.status !== "in_progress") {
        turn = { backendTurnId: `continuation:${step.index}`, status: "in_progress", orderedBackendItemIds: [],
          ...(step.createdAt ? { startedAt: step.createdAt } : {}) };
        snapshot.orderedBackendTurnIds.push(turn.backendTurnId); snapshot.turnsById[turn.backendTurnId] = turn;
        lastResponse = undefined;
        inputExecutionId = step.executionId;
        lastExecutionId = undefined;
      }
      add(step, "continuation", { semanticKind: "collaboration", action: "message", agentLabel: boundDisplayText(
        step.continuation.kind === "agent_message" ? "Subagent" : "Background task"), summary: boundText(step.continuation.content) } as BackendItem, "completed");
    }
    if (step.user) {
      const { input, nextPlanner, nextTurnBoundary, nextContinuation } = inputs.get(step.index)!;
      const interrupting = step.isInterruptingStep && step.startedAt && step.completedAt;
      const sameExecution = !!step.executionId && (step.executionId === inputExecutionId || step.executionId === lastExecutionId);
      if (input.delivery === "steer" && !interrupting) {
        // A wake can share an active turn's response. A steer with no such
        // owner cannot use a wake's planner to start a turn of its own.
        const joinsActiveTurn = sameExecution && turn?.status === "in_progress" &&
          !antigravityNativeTerminalOutcome(lastResponse) && !terminalHead();
        const boundary = joinsActiveTurn ? nextTurnBoundary : Math.min(nextTurnBoundary, nextContinuation);
        if (nextPlanner >= boundary) {
          if (boundary === Infinity && input.operationId) stagedSteers.add(input.operationId);
          continue;
        }
      }
      settle();
      // Several consumed steers can share one native response, including a
      // directly started interrupting steer with a new or omitted execution ID.
      if (input.delivery === "steer" && turn?.status === "in_progress" && (sameExecution || interrupting)) {
        if (input.operationId) turn.completionCorrelations = [...(turn.completionCorrelations ?? []), input.operationId];
      } else {
        turn = { backendTurnId: antigravityTurnId(step.index), status: "in_progress", orderedBackendItemIds: [],
          ...(step.createdAt ? { startedAt: step.createdAt } : {}), ...(input.operationId ? { completionCorrelations: [input.operationId] } : {}) };
        snapshot.orderedBackendTurnIds.push(turn.backendTurnId); snapshot.turnsById[turn.backendTurnId] = turn;
        inputExecutionId = undefined;
        lastExecutionId = undefined;
      }
      if (step.executionId) inputExecutionId = step.executionId;
      add(step, "user", { semanticKind: "user_message", content: input.content, ...(input.operationId ? { deliveryOperationId: input.operationId } : {}) } as BackendItem, "completed");
      lastResponse = undefined;
    }
    if (!turn) continue;
    stepTurns.set(step.index, turn.backendTurnId);
    if (step.response) {
      lastResponse = step;
      if (step.response.thinking) add(step, "thinking", { semanticKind: "reasoning", markdown: boundText(step.response.thinking) } as BackendItem);
      if (step.response.text) add(step, "assistant", { semanticKind: "assistant_message", markdown: preserveMessageText(step.response.text),
        responsePhase: step.response.toolCalls.length ? "partial" : step.response.stopReason === 2 ? "final" : "unclassified" } as BackendItem);
    }
    const status = antigravityStepStatus(step.status);
    const phase = status === "streaming" ? "preflight_or_executing" : status;
    if (step.command) add(step, "command", { semanticKind: "command", phase, command: boundDisplayText(step.command.command),
      cwd: boundDisplayText(step.command.cwd), output: boundText(step.command.output), ...(status === "completed" ? { exitCode: step.command.exitCode ?? 0 } : {}) } as BackendItem);
    else if (step.tool) {
      let args: unknown;
      try { args = JSON.parse(step.tool.argumentsJson); } catch { args = step.tool.argumentsJson; }
      add(step, "tool", { semanticKind: "tool", phase, toolName: boundDisplayText(step.tool.name), title: boundDisplayText(step.tool.summary || step.tool.name), category: "other",
        arguments: boundValue(args), ...(step.tool.result !== undefined ? { result: { content: [{ kind: "text", value: boundText(step.tool.result) }], isError: status === "failed" } } : {}) } as BackendItem);
    }
    if (step.error) add(step, "error", { semanticKind: "notice", tone: "error", text: boundText(step.error) } as BackendItem, "failed");
    if (step.executionId) lastExecutionId = step.executionId;
    if (isAntigravityStandaloneDiagnostic(step)) {
      trailingDiagnostic ??= step.error;
    } else {
      lastStep = step;
      trailingDiagnostic = undefined;
    }
  }
  settle();
  const active = Object.values(snapshot.turnsById).filter(value => value.status === "in_progress");
  if (active.length) { snapshot.runState = "reconciling"; snapshot.activeBackendTurnId = active.at(-1)!.backendTurnId; }
  const activity = antigravityNativeActivity(native);
  snapshot.backgroundActivity = { state: activity.unknown ? "unknown" : "known", agents: activity.agents, commands: activity.commands, other: activity.other };
  const values = Object.values(snapshot.itemsById);
  const usage: UsageSnapshot = { counters: { userMessages: values.filter(item => item.semanticKind === "user_message").length,
    assistantMessages: values.filter(item => item.semanticKind === "assistant_message").length,
    toolCalls: values.filter(item => item.semanticKind === "tool" || item.semanticKind === "command").length,
    toolResults: values.filter(item => (item.semanticKind === "tool" || item.semanticKind === "command") && item.status !== "streaming").length,
    totalMessages: values.filter(item => item.semanticKind === "user_message" || item.semanticKind === "assistant_message").length } };
  // The in-memory native acquisition may contain many bounded pages. Validate
  // each entity here; enforce the aggregate boundary on the requested page.
  for (const [id, item] of Object.entries(snapshot.itemsById)) snapshot.itemsById[id] = backendItemSchema.parse(item);
  for (const [id, value] of Object.entries(snapshot.turnsById)) snapshot.turnsById[id] = backendTurnSchema.parse(value);
  return { snapshot, usage, stepTurns, stagedSteers, steerTargetKnown: activity.foregroundActive || !activity.unknown,
    quiescent: !active.length && !activity.active && !activity.unknown };
}

/** Cursors identify a native turn boundary and are private to one acquisition. */
export function antigravityHistoryPage(snapshot: BackendConversationSnapshot, input: HistoryPageInput): BackendHistoryPage {
  input.signal?.throwIfAborted();
  const limit = Math.min(100, Math.max(1, input.limit));
  const end = input.cursor === undefined ? snapshot.orderedBackendTurnIds.length : snapshot.orderedBackendTurnIds.indexOf(input.cursor);
  if (end < 0 || !Number.isSafeInteger(input.limit) || input.limit < 1) throw new Error("antigravity_history_cursor_invalid");
  let start = Math.max(0, end - limit);
  for (;;) {
    const ids = snapshot.orderedBackendTurnIds.slice(start, end);
    const turnsById = Object.fromEntries(ids.map(id => [id, snapshot.turnsById[id]!]));
    const itemIds = ids.flatMap(id => turnsById[id]!.orderedBackendItemIds);
    const page = { orderedBackendTurnIds: ids, turnsById, itemsById: Object.fromEntries(itemIds.map(id => [id, snapshot.itemsById[id]!])),
      ...(start > 0 && ids[0] ? { previousCursor: ids[0] } : {}) };
    // Keep complete turns and exact message bytes; reduce the page rather than
    // rejecting a large conversation whose individual turns remain readable.
    if (ids.length <= 1 || serializedUtf8Bytes(page) <= MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES - 4096)
      return backendHistoryPageSchema.parse(page);
    start += Math.max(1, Math.floor(ids.length / 2));
  }
}
/** Keep the loaded page self-contained while preserving independent activity. */
export function antigravityWindowSnapshot(snapshot: BackendConversationSnapshot, page: BackendHistoryPage): BackendConversationSnapshot {
  const { activeBackendTurnId, ...state } = snapshot;
  const { previousCursor: _previousCursor, ...timeline } = page;
  return { ...state, ...timeline, orderedBackendTurnIds: [...timeline.orderedBackendTurnIds],
    ...(activeBackendTurnId && timeline.turnsById[activeBackendTurnId] ? { activeBackendTurnId } : {}) };
}
export function locateAntigravityTurn(snapshot: BackendConversationSnapshot, input: LocateTurnInput): LocateTurnResult {
  input.signal?.throwIfAborted();
  if (!Number.isSafeInteger(input.maximumTurnCandidates) || input.maximumTurnCandidates < 1) throw new Error("antigravity_history_limit_invalid");
  const ids = [...snapshot.orderedBackendTurnIds].reverse();
  for (const id of ids.slice(0, input.maximumTurnCandidates)) if (input.matchesBackendTurnId(id)) {
    const turn = snapshot.turnsById[id]!;
    return { status: "found", page: { orderedBackendTurnIds: [id], turnsById: { [id]: turn },
      itemsById: Object.fromEntries(turn.orderedBackendItemIds.map(itemId => [itemId, snapshot.itemsById[itemId]!])) } };
  }
  return { status: ids.length > input.maximumTurnCandidates ? "search_limit_reached" : "not_found" };
}
