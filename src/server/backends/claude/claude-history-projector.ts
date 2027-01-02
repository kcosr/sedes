import { turnFailure } from "../turn-failure.js";
import { claudeMessageHasVisibleExternalOrigin } from "./claude-message-scope.js";
import type { ClaudeTaskLifecycleReceipt } from "./claude-thread-repository.js";
import { createHash } from "node:crypto";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  backendConversationSnapshotSchema,
  backendHistoryPageSchema,
  MAXIMUM_BACKEND_ITEMS_PER_TURN,
  type BackendConversationSnapshot,
  type BackendHistoryPagePayload,
  type BackendItem,
  type BackendTurn,
} from "../../../shared/protocol/backend.js";
import {
  MAXIMUM_USER_MESSAGE_CONTENT_PARTS,
  usageSnapshotSchema,
  type UsageSnapshot,
} from "../../../shared/protocol/conversation.js";
import {
  MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES,
  MAXIMUM_MESSAGE_ITEM_BYTES,
  PAYLOAD_LIMITS,
  serializedUtf8Bytes,
} from "../../../shared/protocol/payload.js";
import {
  boundDisplayText,
  boundText,
  boundToolResult,
  boundValue,
  preserveMessageText,
} from "../../conversations/payload-policy.js";
import { inspectClaudeContextExcerptEnvelope } from "./claude-context-excerpts.js";
import { inspectClaudeTaskContextEnvelope } from "./claude-task-contexts.js";
import { presentMessageTaskContext } from "../../domain/materialized-task-contexts.js";
import {
  inspectClaudeAttachmentEnvelope,
  isClaudeAttachmentEnvelopeText,
} from "./claude-attachment-manifest.js";
import { isClaudeSkillName } from "./claude-skill-name.js";
import type {
  ClaudeTerminalReceipt,
  ClaudeTerminalStatus,
} from "./claude-thread-repository.js";
import { USER_FORK_CONTEXT_BOUNDARY } from "../fork-context-boundary.js";
import { VIEWED_IMAGE_CHILD_RESERVATION_BYTES } from "../../output-artifacts/contracts.js";
import {
  inspectClaudeForkContextBoundary,
  type ClaudeForkBoundaryAuthentication,
} from "./claude-fork-context-boundary.js";
import {
  completeClaudeTool,
  interruptClaudeToolResult,
  projectClaudeTool,
  settleInterruptedClaudeTool,
} from "./claude-tool-projector.js";
import {
  claudeReadResultImage,
  claudeViewedImagePublicationKey,
  type ClaudeReadResultImage,
  type ClaudeViewedImageAssociations,
  type ClaudeViewedImageCandidate,
} from "./claude-viewed-images.js";

const LATEST_SNAPSHOT_TURNS = 10;
const MAXIMUM_CURSOR_BYTES = 512;
const MAXIMUM_PROVIDER_TOOL_NAME_BYTES = 4_096;
/** Model Claude Code stamps on assistant rows it writes without an API call. */
const CLAUDE_SYNTHETIC_MODEL = "<synthetic>";
const CLAUDE_NO_RESPONSE_REQUESTED = "No response requested.";
const CLAUDE_INTERRUPTED_BY_USER = "[Request interrupted by user]";
/** Claude Code writes this after the results of a tool batch the user stopped. */
const CLAUDE_TOOL_USE_INTERRUPTED_BY_USER = "[Request interrupted by user for tool use]";
/**
 * Exact `is_error` results Sedes accepts for one call an interrupt stopped.
 * The 2.1.287 floor uses `rejected` for running, queued and prompt-closed
 * calls. From 2.1.319, a running call interrupted by the controlling host
 * receives the execution correction. `cancelled` covers a call that reaches
 * execution after the interrupt. Each can carry Claude's memory note.
 * Sedes deliberately accepts these six strings, a subset of Claude Code's
 * broader self-recognition, and still requires the explicit batch interruption
 * marker below. A tool's own failure or a Sedes permission denial stays distinct.
 */
const CLAUDE_TOOL_USE_REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const CLAUDE_TOOL_USE_STOPPED_WHILE_RUNNING = CLAUDE_TOOL_USE_REJECTED +
  " Correction to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written. No permission prompt was involved. Work it started elsewhere (a remote command, a background process) may still be running, so check before starting the same work again. The instruction to stop and wait still stands.";
const CLAUDE_TOOL_USE_CANCELLED =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const CLAUDE_CORRECTION_NOTE =
  "\n\nNote: The user's next message may contain a correction or preference. Pay close attention — if they explain what went wrong or how they'd prefer you to work, consider saving that to memory for future sessions.";
const CLAUDE_STOPPED_TOOL_RESULTS: ReadonlySet<string> = new Set(
  [CLAUDE_TOOL_USE_REJECTED, CLAUDE_TOOL_USE_STOPPED_WHILE_RUNNING, CLAUDE_TOOL_USE_CANCELLED].flatMap((text) => [text, text + CLAUDE_CORRECTION_NOTE]),
);
const UNANSWERED_TURN_NOTICE =
  "Claude Code exited before this turn finished and closed it without a response when the conversation resumed.";
/**
 * A fresh launch proves that the process running a trailing unfinished turn
 * is gone. Stop silence or idle status alone never proves a terminal result.
 */
export const CLAUDE_PROCESS_LOST_REASON = "process_lost";
const PROCESS_LOST_NOTICE =
  "Claude Code stopped before this turn finished. Sedes marked it interrupted when the conversation reopened.";
const OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CLAUDE_MESSAGE_TIMESTAMP_SCHEMA = z.iso.datetime();

export type ClaudeHistoryProjectionErrorCode =
  | "claude_history_invalid"
  | "claude_message_payload_too_large"
  | "claude_history_session_identity_mismatch"
  | "history_too_large"
  | "claude_history_cursor_invalid"
  | "claude_history_lookup_invalid";

export class ClaudeHistoryProjectionError extends Error {
  readonly code: ClaudeHistoryProjectionErrorCode;

  constructor(code: ClaudeHistoryProjectionErrorCode, cause?: unknown) {
    super(code, cause === undefined ? undefined : { cause });
    this.name = "ClaudeHistoryProjectionError";
    this.code = code;
  }
}

/** Share exact ordinary-message text and failure semantics between history and live output. */
export function preserveClaudeMessageText(value: string): { text: string } {
  try {
    return preserveMessageText(value);
  } catch (cause) {
    throw new ClaudeHistoryProjectionError("claude_message_payload_too_large", cause);
  }
}

export function assertClaudeMessageItemPayload(item: BackendItem): void {
  if (
    (item.semanticKind === "assistant_message" || item.semanticKind === "user_message") &&
    serializedUtf8Bytes(item) > MAXIMUM_MESSAGE_ITEM_BYTES
  ) {
    throw new ClaudeHistoryProjectionError("claude_message_payload_too_large");
  }
}

type ClaudeToolOwner = { readonly backendTurnId: string; readonly toolName: string };
/** All main-thread tool IDs. Settled and reused IDs have no live owner. */
export type ClaudeToolOwners = ReadonlyMap<string, ClaudeToolOwner | null>;

export interface ClaudeHistoryProjection {
  readonly usageTurns: readonly BackendTurn[];
  readonly snapshot: BackendConversationSnapshot;
  readonly history: {
    readonly operational: true;
    readonly previousCursor?: string;
  };
  readonly usage?: UsageSnapshot;
  /** Application operation identities accepted as main-thread user UUIDs. */
  readonly backendTurnIdByMessageUuid: ReadonlyMap<string, string>;
  readonly inheritedUsage?: {readonly forkOperationId: string; readonly turns: readonly {readonly backendTurnId: string; readonly sourceBackendTurnId: string}[]};
  readonly nativeUserMessageUuidByBackendTurnId: ReadonlyMap<string, string>;
  /** Visible external context identities never count as Sedes input acceptance. */
  readonly externalInputUuidsByBackendTurnId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly toolOwnersByNativeId: ClaudeToolOwners;
  /** Last terminal assistant UUID, used only for provider receipt correlation. */
  readonly terminalAssistantUuidByBackendTurnId: ReadonlyMap<string, string>;
  /** True retained chain leaf for an exact inclusive native fork. */
  readonly terminalCheckpointUuidByBackendTurnId: ReadonlyMap<string, string>;
  readonly authenticatedForkContextBoundaryOperationIds: ReadonlySet<string>;
  readonly authenticatedTaskContextOperationIds: ReadonlySet<string>;
  /** Completed image reads in the snapshot whose image is not yet published. */
  readonly pendingViewedImages: readonly ClaudeViewedImageCandidate[];
  /** Native tool-use IDs of built-in image reads in the supplied messages. */
  readonly imageReadToolUseIds: ReadonlySet<string>;
  /** Private live-projection window coordinates within the supplied messages. */
  readonly window: {
    readonly sourceTurnCount: number;
    readonly latestStartTurnIndex: number;
    readonly retainedStartTurnIndex: number;
    readonly retainedNativeMessageStartIndex: number;
    readonly retainedUserMessageOrdinal: number;
  };
}

export interface ClaudeHistoryPageSelection {
  readonly page: BackendHistoryPagePayload;
  readonly previousTurnIndex?: number;
  /** Completed image reads on the page whose image is not yet published. */
  readonly pendingViewedImages: readonly ClaudeViewedImageCandidate[];
}

export type ClaudeHistoryTurnLocation =
  | {
      readonly status: "found";
      readonly page: BackendHistoryPagePayload;
      readonly pendingViewedImages: readonly ClaudeViewedImageCandidate[];
    }
  | { readonly status: "not_found" }
  | { readonly status: "search_limit_reached" };

export type ClaudeTerminalReceiptOverride = Pick<
  ClaudeTerminalReceipt,
  | "backendTurnId"
  | "status"
  | "providerTerminalReason"
  | "providerResultUuid"
  | "terminalAt"
> & { readonly failureMessage?: string | null };

export interface ClaudeHistoryAuthentication {
  readonly steerOperations?: ReadonlyMap<string, string | null>;
  readonly taskLifecycleReceipts?: readonly ClaudeTaskLifecycleReceipt[];
  readonly attachmentProvenanceKey: Uint8Array;
  readonly forkBoundaryAuthentication: ClaudeForkBoundaryAuthentication;
  readonly isApplicationInputOperation?: (operationId: string) => boolean;
  readonly resolveSkillName?: (operationId: string) => string | undefined;
  /**
   * Live-only boundary markers for turns Claude started itself, keyed by the
   * marker's private UUID and naming the turn's first Anthropic message ID.
   * Claude does not stream the notification row that starts such a turn.
   */
  readonly providerTurnBoundaries?: ReadonlyMap<string, string>;
  /**
   * Rows a fork launch appended to report background tasks from before the
   * fork point as unfinished. They are transcript-only; the fork-point turn
   * shows one notice that this work was not carried into the fork.
   */
  readonly forkOmittedTaskNotifications?: ReadonlySet<string>;
  /**
   * Retained images of completed image reads. Without it, every such read
   * is reported pending and projects no image.
   */
  readonly viewedImages?: ClaudeViewedImageAssociations;
}

const UNFORKABLE_COMPACTED_TURN_REASON =
  "Claude cannot fork before its latest compaction. Fork a turn after the compaction summary instead.";
const UNFORKABLE_COMPACTION_REASON =
  "A compaction summary is not a fork point; fork a later turn instead.";
const UNFORKABLE_TURN_REASON =
  "Claude cannot fork exactly after this turn: it ended without a final answer, for example on a tool result or attachment.";
const FORK_OMITTED_BACKGROUND_NOTICE =
  "Background work started before this fork point was not carried into the fork. Claude was told it did not finish; its results, if any, are in the source thread.";

/** A turn Claude started is identified by its first response, which both
 * live observation and provider history carry; its trigger row is not live. */
function providerTurnId(sessionId: string, firstAssistantMessageId: string): string {
  return stableId("claude-turn", `${sessionId}\0provider\0${firstAssistantMessageId}`);
}

interface ParsedSessionMessage {
  readonly type: SessionMessage["type"];
  readonly uuid: string;
  readonly sessionId: string;
  readonly mainThread: boolean;
  readonly message: SessionMessage["message"];
  readonly origin?: unknown;
  /** Native meta input is context from Claude or an external source, not a Sedes prompt. */
  readonly meta?: true;
  /** Sedes-private: exact native queue absorption, independent of later visibility. */
  readonly absorbedMidTurn?: true;
  /** Anthropic Messages API identity shared by streamed and durable blocks. */
  readonly assistantMessageId?: string;
  /** Explicit null means this streamed block is not a turn boundary. */
  readonly assistantStopReason?: string | null;
  readonly thinkingDisplay?: "updates";
  /** Provider-authored transcript time; absent on older Claude emitters. */
  readonly timestamp?: string;
  /** Claude Code's compaction summary: the model's context for what came before. */
  readonly compactSummary?: true;
  /** Visible input converted from a queued-command attachment. */
  readonly queuedCommand?: true;
  /** Provider-proven local command bookkeeping, never an ordinary user turn. */
  readonly completedLocalCommand?: true;
}

interface ProjectedTimeline {
  readonly orderedBackendTurnIds: readonly string[];
  readonly turnsById: Readonly<Record<string, BackendTurn>>;
  readonly itemsById: Readonly<Record<string, BackendItem>>;
  readonly usage?: UsageSnapshot;
  readonly backendTurnIdByMessageUuid: ReadonlyMap<string, string>;
  readonly inheritedUsage?: {readonly forkOperationId: string; readonly turns: readonly {readonly backendTurnId: string; readonly sourceBackendTurnId: string}[]};
  readonly nativeUserMessageUuidByBackendTurnId: ReadonlyMap<string, string>;
  readonly externalInputUuidsByBackendTurnId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly toolOwnersByNativeId: ClaudeToolOwners;
  readonly terminalAssistantUuidByBackendTurnId: ReadonlyMap<string, string>;
  readonly terminalCheckpointUuidByBackendTurnId: ReadonlyMap<string, string>;
  readonly authenticatedForkContextBoundaryOperationIds: ReadonlySet<string>;
  readonly authenticatedTaskContextOperationIds: ReadonlySet<string>;
  /** Completed image reads whose image is shown once their turn is selected. */
  readonly imageReads: readonly CompletedImageRead[];
  readonly imageReadToolUseIds: ReadonlySet<string>;
  readonly fingerprint: string;
  readonly nativeMessageStartIndexByBackendTurnId: ReadonlyMap<string, number>;
  readonly userMessageOrdinalByBackendTurnId: ReadonlyMap<string, number>;
  readonly messageCount: number;
  readonly nextUserMessageOrdinal: number;
}

interface MutableTurn {
  readonly backendTurnId: string;
  readonly orderedBackendItemIds: string[];
  readonly completionCorrelations: string[];
  readonly toolItemIdByNativeId: Map<string, string>;
  readonly unresolvedToolIds: Set<string>;
  /**
   * Calls of the latest assistant message whose result is Claude Code's
   * exact stop result, with each call's unsettled item, until another
   * assistant message starts.
   */
  readonly stoppedToolBatch: StoppedToolResult[];
  toolBatchResponseId?: string;
  readonly taskNotificationBoundary: boolean;
  nativeUserMessageUuid?: string;
  terminalAssistantUuid?: string;
  terminalAt?: string;
  interruptedAt?: string;
  lastRetainedMessageUuid?: string;
  lastRetainedMessageIndex?: number;
  readonly nativeMessageStartIndex: number;
  readonly userMessageOrdinal: number;
  sourceOrder: number;
  /**
   * Item slots held for the images of completed image reads. A slot is taken
   * when the read's result arrives, if the turn has room, and kept: a later
   * transcript item counts it, so a shown image never has to give way.
   */
  reservedImageSlots: number;
}

interface StoppedToolResult {
  readonly backendItemId: string;
  readonly unsettled: BackendItem;
  readonly content: unknown;
}

interface AssistantResponseGroup {
  readonly hasNativeMessageIdentity: boolean;
  readonly items: { id: string; progressUpdate: boolean }[];
  hasToolUse: boolean;
  stopReason?: string;
}

export interface ClaudeLatestProjectionCoordinates {
  readonly turnOffset: number;
  readonly userMessageOrdinalBase: number;
}

/** Project the bounded latest-ten-turn attach snapshot. */
export function projectClaudeHistory(
  value: unknown,
  terminalReceipts: readonly ClaudeTerminalReceiptOverride[] = [],
  authentication?: ClaudeHistoryAuthentication,
): ClaudeHistoryProjection {
  return projectClaudeLatestSnapshot(value, terminalReceipts, authentication);
}

/**
 * Where the conversation Claude Code resumes begins: its latest compaction
 * summary, or the start of history. A native fork copies only this part, so
 * fork prefixes are counted and verified from here.
 */
export function claudeResumableHistoryStart(messages: readonly SessionMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as SessionMessage & { readonly isCompactSummary?: unknown };
    if (message.type === "user" && message.isCompactSummary === true) return index;
  }
  return 0;
}

/** Authenticate an SDK history response against the requested native session. */
export function assertClaudeHistorySession(
  messages: readonly SessionMessage[],
  expectedSessionId: string,
): void {
  if (messages.some((message) => message.session_id !== expectedSessionId)) {
    throw new ClaudeHistoryProjectionError(
      "claude_history_session_identity_mismatch",
    );
  }
}

/** Maintenance needs the complete assistant output, even outside the display window. */
export function* projectClaudeArchiveCompletions(
  messages: unknown,
  completed: ReadonlySet<string>,
  terminalReceipts: readonly ClaudeTerminalReceiptOverride[],
  authentication: ClaudeHistoryAuthentication,
): Generator<BackendConversationSnapshot> {
  const timeline = buildTimeline(messages, terminalReceipts, authentication);
  for (const id of completed) {
    const turn = timeline.turnsById[id];
    if (!turn || turn.status === "in_progress") throw new Error("claude_archive_terminal_unconfirmed");
    // Completion stores assistant output, terminal correlation and question
    // facts. Large tool results elsewhere in the turn are not inputs to it.
    const itemIds = turn.orderedBackendItemIds.filter(itemId => timeline.itemsById[itemId]?.semanticKind === "assistant_message");
    yield backendConversationSnapshotSchema.parse({
      orderedBackendTurnIds: [id], turnsById: { [id]: { ...turn, orderedBackendItemIds: itemIds } },
      itemsById: Object.fromEntries(itemIds.map(itemId => [itemId, timeline.itemsById[itemId]])), runState: "idle",
    });
  }
}

export function projectClaudeLatestSnapshot(
  value: unknown,
  terminalReceipts: readonly ClaudeTerminalReceiptOverride[] = [],
  authentication?: ClaudeHistoryAuthentication,
  coordinates: ClaudeLatestProjectionCoordinates = {
    turnOffset: 0,
    userMessageOrdinalBase: 0,
  },
): ClaudeHistoryProjection {
  const timeline = buildTimeline(
    value,
    terminalReceipts,
    authentication,
    coordinates.userMessageOrdinalBase,
  );
  const earliestByCount = Math.max(
    0,
    timeline.orderedBackendTurnIds.length - LATEST_SNAPSHOT_TURNS,
  );
  let start: number;
  let selected: Pick<
    BackendConversationSnapshot,
    "orderedBackendTurnIds" | "turnsById" | "itemsById"
  >;
  try {
    start = earliestStartWithinBytes(
      timeline,
      earliestByCount,
      timeline.orderedBackendTurnIds.length,
    );
    selected = pickTimeline(
      timeline,
      timeline.orderedBackendTurnIds.slice(start),
    );
  } catch (error) {
    if (
      !(error instanceof ClaudeHistoryProjectionError) ||
      error.code !== "history_too_large" ||
      timeline.orderedBackendTurnIds.length === 0
    ) {
      throw error;
    }
    start = timeline.orderedBackendTurnIds.length - 1;
    selected = compactOversizedLatestTurn(
      timeline,
      timeline.orderedBackendTurnIds[start]!,
    );
  }
  const turnIds = timeline.orderedBackendTurnIds.slice(start);
  const shown = withViewedImages(timeline, selected, authentication?.viewedImages);
  const snapshot = backendConversationSnapshotSchema.parse({
    ...shown.selected,
    runState: inferRunState(timeline, turnIds.at(-1)),
    ...(inferRunState(timeline, turnIds.at(-1)) === "running" && turnIds.at(-1)
      ? { activeBackendTurnId: turnIds.at(-1) }
      : {}),
  });
  const previousCursor =
    start > 0 ? historyCursor(timeline.fingerprint, start) : undefined;
  const retainedStart = Math.max(0, start - 1);
  const retainedTurnId = timeline.orderedBackendTurnIds[retainedStart];
  return {
    snapshot,
    usageTurns: Object.values(timeline.turnsById),
    history: {
      operational: true,
      ...(previousCursor ? { previousCursor } : {}),
    },
    ...(timeline.usage ? { usage: timeline.usage } : {}),
    backendTurnIdByMessageUuid: timeline.backendTurnIdByMessageUuid,
    ...(timeline.inheritedUsage ? {inheritedUsage: timeline.inheritedUsage} : {}),
    nativeUserMessageUuidByBackendTurnId:
      timeline.nativeUserMessageUuidByBackendTurnId,
    externalInputUuidsByBackendTurnId: timeline.externalInputUuidsByBackendTurnId,
    toolOwnersByNativeId: timeline.toolOwnersByNativeId,
    terminalAssistantUuidByBackendTurnId:
      timeline.terminalAssistantUuidByBackendTurnId,
    terminalCheckpointUuidByBackendTurnId:
      timeline.terminalCheckpointUuidByBackendTurnId,
    authenticatedForkContextBoundaryOperationIds:
      timeline.authenticatedForkContextBoundaryOperationIds,
    authenticatedTaskContextOperationIds:
      timeline.authenticatedTaskContextOperationIds,
    pendingViewedImages: shown.pending,
    imageReadToolUseIds: timeline.imageReadToolUseIds,
    window: {
      sourceTurnCount:
        coordinates.turnOffset + timeline.orderedBackendTurnIds.length,
      latestStartTurnIndex: coordinates.turnOffset + start,
      retainedStartTurnIndex: coordinates.turnOffset + retainedStart,
      retainedNativeMessageStartIndex:
        retainedTurnId === undefined
          ? timeline.messageCount
          : (timeline.nativeMessageStartIndexByBackendTurnId.get(
              retainedTurnId,
            ) ?? 0),
      retainedUserMessageOrdinal:
        retainedTurnId === undefined
          ? timeline.nextUserMessageOrdinal
          : (timeline.userMessageOrdinalByBackendTurnId.get(retainedTurnId) ??
            coordinates.userMessageOrdinalBase),
    },
  };
}

/**
 * Select a complete-turn page. A cursor names the exclusive upper turn index;
 * omitting it selects backward from the current end. Cursors are bound to the
 * exact projected transcript so stale cursors fail closed.
 */
export function projectClaudeHistoryPage(
  value: unknown,
  input: {
    readonly cursor?: string;
    readonly limit: number;
    readonly terminalReceipts?: readonly ClaudeTerminalReceiptOverride[];
    readonly authentication?: ClaudeHistoryAuthentication;
  },
): BackendHistoryPagePayload {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 100
  ) {
    throw new ClaudeHistoryProjectionError("claude_history_cursor_invalid");
  }
  const timeline = buildTimeline(
    value,
    input.terminalReceipts ?? [],
    input.authentication,
  );
  const before =
    input.cursor === undefined
      ? timeline.orderedBackendTurnIds.length
      : parseHistoryCursor(
          input.cursor,
          timeline.fingerprint,
          timeline.orderedBackendTurnIds.length,
        );
  const selection = selectHistoryPage(timeline, before, input.limit, input.authentication);
  return backendHistoryPageSchema.parse({
    ...selection.page,
    ...(selection.previousTurnIndex !== undefined
      ? {
          previousCursor: historyCursor(
            timeline.fingerprint,
            selection.previousTurnIndex,
          ),
        }
      : {}),
  });
}

/** Select a local native page by absolute turn index for one attached handle. */
export function projectClaudeHistoryPageAtIndex(
  value: unknown,
  input: {
    readonly before?: number;
    readonly limit: number;
    readonly terminalReceipts?: readonly ClaudeTerminalReceiptOverride[];
    readonly authentication?: ClaudeHistoryAuthentication;
  },
): ClaudeHistoryPageSelection {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 100
  ) {
    throw new ClaudeHistoryProjectionError("claude_history_cursor_invalid");
  }
  const timeline = buildTimeline(
    value,
    input.terminalReceipts ?? [],
    input.authentication,
  );
  const before = input.before ?? timeline.orderedBackendTurnIds.length;
  if (
    !Number.isSafeInteger(before) ||
    before < 0 ||
    (before === 0 && timeline.orderedBackendTurnIds.length !== 0) ||
    before > timeline.orderedBackendTurnIds.length
  ) {
    throw new ClaudeHistoryProjectionError("claude_history_cursor_invalid");
  }
  return selectHistoryPage(timeline, before, input.limit, input.authentication);
}

/** Locate one turn in retained native history without exposing its identity. */
export function locateClaudeHistoryTurn(
  value: unknown,
  input: {
    readonly matchesBackendTurnId: (backendTurnId: string) => boolean;
    readonly maximumTurnCandidates: number;
    readonly terminalReceipts?: readonly ClaudeTerminalReceiptOverride[];
    readonly authentication?: ClaudeHistoryAuthentication;
  },
): ClaudeHistoryTurnLocation {
  if (
    !Number.isSafeInteger(input.maximumTurnCandidates) ||
    input.maximumTurnCandidates < 1
  ) {
    throw new ClaudeHistoryProjectionError("claude_history_lookup_invalid");
  }
  const timeline = buildTimeline(
    value,
    input.terminalReceipts ?? [],
    input.authentication,
  );
  const firstCandidateIndex = Math.max(
    0,
    timeline.orderedBackendTurnIds.length - input.maximumTurnCandidates,
  );
  for (
    let index = timeline.orderedBackendTurnIds.length - 1;
    index >= firstCandidateIndex;
    index -= 1
  ) {
    const backendTurnId = timeline.orderedBackendTurnIds[index]!;
    if (!input.matchesBackendTurnId(backendTurnId)) continue;
    const shown = withViewedImages(
      timeline,
      pickTimeline(timeline, [backendTurnId]),
      input.authentication?.viewedImages,
    );
    return {
      status: "found",
      page: backendHistoryPageSchema.parse(shown.selected),
      pendingViewedImages: shown.pending,
    };
  }
  return firstCandidateIndex > 0
    ? { status: "search_limit_reached" }
    : { status: "not_found" };
}

function selectHistoryPage(
  timeline: ProjectedTimeline,
  before: number,
  limit: number,
  authentication: ClaudeHistoryAuthentication | undefined,
): ClaudeHistoryPageSelection {
  const earliestByCount = Math.max(0, before - limit);
  const start = earliestStartWithinBytes(timeline, earliestByCount, before);
  const turnIds = timeline.orderedBackendTurnIds.slice(start, before);
  const shown = withViewedImages(
    timeline,
    pickTimeline(timeline, turnIds),
    authentication?.viewedImages,
  );
  return {
    page: backendHistoryPageSchema.parse(shown.selected),
    ...(start > 0 ? { previousTurnIndex: start } : {}),
    pendingViewedImages: shown.pending,
  };
}

function buildTimeline(
  value: unknown,
  terminalReceipts: readonly ClaudeTerminalReceiptOverride[],
  authentication?: ClaudeHistoryAuthentication,
  userMessageOrdinalBase = 0,
): ProjectedTimeline {
  let messages: readonly ParsedSessionMessage[];
  try {
    if (!Array.isArray(value)) invalid();
    messages = parseMessages(value);
  } catch (error) {
    if (error instanceof ClaudeHistoryProjectionError) throw error;
    throw new ClaudeHistoryProjectionError("claude_history_invalid", error);
  }

  const orderedBackendTurnIds: string[] = [];
  const turnsById: Record<string, BackendTurn> = {};
  const itemsById: Record<string, BackendItem> = {};
  const toolItemsByNativeId = new Map<string, string>();
  const toolOwnersByNativeId = new Map<string, ClaudeToolOwner | null>();
  const nativeUserMessageUuidByBackendTurnId = new Map<string, string>();
  const externalInputUuidsByBackendTurnId = new Map<string, Set<string>>();
  const terminalAssistantUuidByBackendTurnId = new Map<string, string>();
  const terminalCheckpointUuidByBackendTurnId = new Map<string, string>();
  const authenticatedForkContextBoundaryOperationIds = new Set<string>();
  const authenticatedTaskContextOperationIds = new Set<string>();
  const nativeMessageStartIndexByBackendTurnId = new Map<string, number>();
  const userMessageOrdinalByBackendTurnId = new Map<string, number>();
  const reservedImageSlotsByTurnId = new Map<string, number>();
  const seenTurnIds = new Set<string>();
  let current: MutableTurn | undefined;
  let assistantMessages = 0;
  const assistantMessageIds = new Set<string>();
  const backendTurnIdByMessageUuid = new Map<string, string>();
  let inheritedUsage: {readonly forkOperationId: string; readonly turns: readonly {readonly backendTurnId: string; readonly sourceBackendTurnId: string}[]} | undefined;
  let userMessages = 0;
  let userMessageOrdinal = userMessageOrdinalBase;
  let toolCalls = 0;
  let toolResults = 0;
  const completedImageReads: CompletedImageRead[] = [];
  const imageReadToolUseIds = new Set<string>();
  const nextAssistantBlockIndexByMessageId = new Map<string, number>();
  const responseGroupsByTurn = new Map<string, Map<string, AssistantResponseGroup>>();
  const lastResponseGroupByTurn = new Map<string, AssistantResponseGroup>();
  // Notification rows open a provider-started turn at their first response.
  let pendingProviderBoundary: { readonly messageIndex: number } | undefined;
  let forkNoticeAdded = false;
  // Compaction summaries seen between a notification and that turn's response.
  const pendingCompactions: { readonly message: ParsedSessionMessage; readonly messageIndex: number; readonly text: string }[] = [];
  let compactions = 0;
  let lastCompactionIndex = -1;
  const checkpointIndexByTurnId = new Map<string, number>();
  const openTurn = (backendTurnId: string, messageIndex: number, taskNotificationBoundary: boolean): MutableTurn => {
    if (seenTurnIds.has(backendTurnId)) {
      throw new ClaudeHistoryProjectionError("claude_history_invalid");
    }
    seenTurnIds.add(backendTurnId);
    orderedBackendTurnIds.push(backendTurnId);
    return {
      backendTurnId,
      orderedBackendItemIds: [],
      completionCorrelations: [],
      toolItemIdByNativeId: new Map(),
      unresolvedToolIds: new Set(),
      stoppedToolBatch: [],
      nativeMessageStartIndex: messageIndex,
      userMessageOrdinal,
      taskNotificationBoundary,
      sourceOrder: 0,
      reservedImageSlots: 0,
    };
  };
  /**
   * A summary marks where Claude compacted the conversation. It belongs to the
   * turn it interrupted and is never a prompt, answer, or fork checkpoint.
   */
  const addCompaction = (turn: MutableTurn, message: ParsedSessionMessage, text: string): void => {
    addItem(turn, itemsById, message, 0, {
      semanticKind: "compaction",
      ...(text.trim().length > 0 ? { summary: boundText(text) } : {}),
    });
  };
  /** A summary with no turn to join marks its own settled turn. */
  const openCompactionTurn = (message: ParsedSessionMessage, messageIndex: number): MutableTurn => {
    const turn = openTurn(stableId("claude-turn", `${message.sessionId}\0${message.uuid}`), messageIndex, false);
    if (message.timestamp !== undefined) turn.terminalAt = message.timestamp;
    return turn;
  };
  const flushPendingCompactions = (): void => {
    const [first, ...rest] = pendingCompactions.splice(0);
    if (!first) return;
    finishTurn();
    current = openCompactionTurn(first.message, first.messageIndex);
    for (const pending of [first, ...rest]) addCompaction(current, pending.message, pending.text);
    finishTurn();
  };

  const finishTurn = (): void => {
    if (!current) return;
    // A notification without an assistant response is not an active chat turn.
    if (current.taskNotificationBoundary && current.orderedBackendItemIds.length === 0) {
      orderedBackendTurnIds.pop();
      current = undefined;
      return;
    }
    const turnItems = current.orderedBackendItemIds;
    const compactionOnly = turnItems.length > 0 &&
      turnItems.every((id) => itemsById[id]!.semanticKind === "compaction");
    const completed =
      current.interruptedAt === undefined && (compactionOnly || isAnsweredTurn(current));
    turnsById[current.backendTurnId] = {
      backendTurnId: current.backendTurnId,
      ...(current.completionCorrelations.length > 0
        ? { completionCorrelations: current.completionCorrelations }
        : {}),
      status: current.interruptedAt ? "interrupted" : completed ? "completed" : "in_progress",
      ...(current.interruptedAt
        ? { endedBy: "interrupted" as const, completedAt: current.interruptedAt }
        : completed ? { endedBy: "agent_settled" as const } : {}),
      ...(completed && current.terminalAt
        ? { completedAt: current.terminalAt }
        : {}),
      orderedBackendItemIds: current.orderedBackendItemIds,
    };
    if (current.interruptedAt) {
      for (const id of current.orderedBackendItemIds) {
        const item = itemsById[id]!;
        if (item.status === "streaming") {
          itemsById[id] = terminalItem(item, "interrupted", current.interruptedAt);
        }
      }
    }
    nativeMessageStartIndexByBackendTurnId.set(
      current.backendTurnId,
      current.nativeMessageStartIndex,
    );
    if (current.reservedImageSlots > 0) {
      reservedImageSlotsByTurnId.set(current.backendTurnId, current.reservedImageSlots);
    }
    userMessageOrdinalByBackendTurnId.set(
      current.backendTurnId,
      current.userMessageOrdinal,
    );
    if (current.nativeUserMessageUuid) {
      nativeUserMessageUuidByBackendTurnId.set(
        current.backendTurnId,
        current.nativeUserMessageUuid,
      );
    }
    if (
      completed &&
      current.terminalAssistantUuid &&
      isOperationId(current.terminalAssistantUuid)
    ) {
      terminalAssistantUuidByBackendTurnId.set(
        current.backendTurnId,
        current.terminalAssistantUuid,
      );
    }
    // The public history API omits attachment chain entries. The SDK documents
    // that structured-output/end-turn-tool turns do not have a trailing
    // assistant, so Sedes supports only the ordinary completed shape whose
    // last retained visible entry is that terminal assistant. This avoids
    // claiming an exact checkpoint for attachment-ended turns we cannot see.
    if (
      completed &&
      current.lastRetainedMessageUuid !== undefined &&
      current.lastRetainedMessageUuid === current.terminalAssistantUuid
    ) {
      terminalCheckpointUuidByBackendTurnId.set(
        current.backendTurnId,
        current.lastRetainedMessageUuid,
      );
      checkpointIndexByTurnId.set(current.backendTurnId, current.lastRetainedMessageIndex!);
    }
    current = undefined;
  };

  for (const [messageIndex, message] of messages.entries()) {
    const liveProviderBoundary = message.type === "system"
      ? authentication?.providerTurnBoundaries?.get(message.uuid) : undefined;
    if (liveProviderBoundary !== undefined) {
      pendingProviderBoundary = undefined;
      // A live marker can follow its own provider rows only after a merge;
      // provider history already opened that turn.
      const backendTurnId = providerTurnId(message.sessionId, liveProviderBoundary);
      if (!seenTurnIds.has(backendTurnId)) {
        finishTurn();
        current = openTurn(backendTurnId, messageIndex, false);
        for (const pending of pendingCompactions.splice(0)) addCompaction(current, pending.message, pending.text);
      }
      continue;
    }
    if (!message.mainThread || message.type === "system" || message.completedLocalCommand) continue;
    const content = parseMessageContent(message.message, message.type);
    if (message.compactSummary) {
      compactions += 1;
      lastCompactionIndex = messageIndex;
      const text = content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n");
      if (current) addCompaction(current, message, text);
      // A notification turn compacted before its first response owns it.
      else if (pendingProviderBoundary) pendingCompactions.push({ message, messageIndex, text });
      else addCompaction(current = openCompactionTurn(message, messageIndex), message, text);
      continue;
    }
    if (isResumeClosure(message, content)) {
      // Never an answer, a turn, or a fork checkpoint. Most close the startup
      // message or another hidden row; one closing the turn itself proves that
      // turn ended unanswered unless a Sedes receipt already settled it.
      if (current && isUnsettledTurn(current) && !hasTerminalReceipt(terminalReceipts, current.backendTurnId)) {
        current.interruptedAt = message.timestamp!;
        addItem(current, itemsById, message, 0, {
          semanticKind: "notice",
          tone: "warning",
          text: boundText(UNANSWERED_TURN_NOTICE),
        });
      }
      continue;
    }
    if (current && isInterruptionMarker(message, content, authentication?.isApplicationInputOperation)) {
      current.interruptedAt = message.timestamp!;
      if (content[0]?.type === "text" && content[0].text === CLAUDE_TOOL_USE_INTERRUPTED_BY_USER) {
        interruptStoppedToolBatch(current, itemsById, message.timestamp!);
      }
      current.lastRetainedMessageUuid = message.uuid;
      current.lastRetainedMessageIndex = messageIndex;
      continue;
    }
    if (!current && pendingProviderBoundary && isInterruptionMarker(message, content, authentication?.isApplicationInputOperation)) {
      // Stopped before its first response: no chat turn, as before.
      pendingProviderBoundary = undefined;
      flushPendingCompactions();
      continue;
    }
    const taskNotification = isTaskNotification(message, content);
    if (taskNotification && authentication?.forkOmittedTaskNotifications?.has(message.uuid)) {
      if (current && !forkNoticeAdded) {
        forkNoticeAdded = true;
        addItem(current, itemsById, message, 0, {
          semanticKind: "notice",
          tone: "warning",
          text: boundText(FORK_OMITTED_BACKGROUND_NOTICE),
        });
      }
      continue;
    }
    if (taskNotification) {
      // Claude read this one while running a tool: it belongs to that turn
      // and starts none, as the live stream shows it.
      if (message.queuedCommand) continue;
      finishTurn();
      pendingProviderBoundary ??= { messageIndex };
      continue;
    }
    const forkBoundaryOperationId =
      message.type === "user" &&
      content.length === 1 &&
      content[0]?.type === "text" &&
      authentication
        ? inspectClaudeForkContextBoundary(
            content[0].text,
            USER_FORK_CONTEXT_BOUNDARY,
            authentication.forkBoundaryAuthentication,
          )
        : undefined;
    if (message.type === "user" && forkBoundaryOperationId !== undefined) {
      finishTurn();
      authenticatedForkContextBoundaryOperationIds.add(forkBoundaryOperationId);
      inheritedUsage = {forkOperationId: forkBoundaryOperationId, turns: orderedBackendTurnIds.map(backendTurnId => ({backendTurnId,sourceBackendTurnId:backendTurnId}))};
      continue;
    }
    // Retained native enqueue echoes are not consumption evidence. A scoped
    // association must be durable before Steer becomes accepted in history.
    if (message.type === "user" && authentication?.steerOperations?.get(message.uuid) === null) continue;
    const steerRoot = authentication?.steerOperations?.get(message.uuid);
    const externalMetaInput = message.type === "user" && message.meta === true &&
      steerRoot === undefined && claudeMessageHasVisibleExternalOrigin(message.origin);
    const startsTurn =
      message.type === "user" &&
      content.some((block) => block.type !== "tool_result");
    // A Sedes input joins only through observed consumption. External meta
    // context keeps the unfinished native turn it interrupted, without
    // claiming input acceptance or moving the response's usage ownership.
    const joinsCurrent = startsTurn && current !== undefined && (
      steerRoot !== undefined && steerRoot !== null && current.completionCorrelations.includes(steerRoot) ||
      externalMetaInput && (message.absorbedMidTurn === true ||
        isUnsettledTurn(current) && !hasTerminalReceipt(terminalReceipts, current.backendTurnId))
    );
    if (startsTurn && !joinsCurrent) {
      finishTurn();
      pendingProviderBoundary = undefined;
      flushPendingCompactions();
    }
    if (!current && pendingProviderBoundary && message.type === "assistant") {
      current = openTurn(
        providerTurnId(message.sessionId, message.assistantMessageId ?? message.uuid),
        pendingProviderBoundary.messageIndex,
        true,
      );
      pendingProviderBoundary = undefined;
    }
    current ??= openTurn(
      stableId("claude-turn", `${message.sessionId}\0${message.uuid}`),
      messageIndex,
      false,
    );
    for (const pending of pendingCompactions.splice(0)) addCompaction(current, pending.message, pending.text);
    current.lastRetainedMessageUuid = message.uuid;
    current.lastRetainedMessageIndex = messageIndex;

    if (message.type === "user") {
      const ordinaryBlocks = content.filter(
        (block) => block.type !== "tool_result",
      );
      if (ordinaryBlocks.length > 0) {
        userMessages += 1;
        if (externalMetaInput) {
          const externalInputs = externalInputUuidsByBackendTurnId.get(current.backendTurnId) ?? new Set<string>();
          externalInputs.add(message.uuid);
          externalInputUuidsByBackendTurnId.set(current.backendTurnId, externalInputs);
        }
        if (!externalMetaInput && isOperationId(message.uuid)) {
          current.completionCorrelations.push(message.uuid);
          current.nativeUserMessageUuid ??= message.uuid;
        }
        addUserMessage(
          current,
          itemsById,
          message,
          ordinaryBlocks,
          authentication,
          userMessageOrdinal,
          authenticatedTaskContextOperationIds,
        );
        userMessageOrdinal += 1;
      }
      for (const [blockIndex, block] of content.entries()) {
        if (block.type !== "tool_result") continue;
        toolResults += 1;
        applyToolResult(current, itemsById, message, blockIndex, block, completedImageReads);
        if (toolOwnersByNativeId.has(block.toolUseId)) toolOwnersByNativeId.set(block.toolUseId, null);
      }
    } else {
      let responseGroups = responseGroupsByTurn.get(current.backendTurnId);
      if (!responseGroups) {
        responseGroups = new Map();
        responseGroupsByTurn.set(current.backendTurnId, responseGroups);
      }
      const responseGroupId = message.assistantMessageId ?? message.uuid;
      // One assistant message is one tool batch, even when Claude Code writes
      // a row per block and its results arrive between those rows.
      if (current.toolBatchResponseId !== responseGroupId) {
        current.toolBatchResponseId = responseGroupId;
        current.stoppedToolBatch.length = 0;
      }
      let responseGroup = responseGroups.get(responseGroupId);
      if (!responseGroup) {
        responseGroup = {
          hasNativeMessageIdentity: message.assistantMessageId !== undefined,
          items: [],
          hasToolUse: false,
        };
        responseGroups.set(responseGroupId, responseGroup);
      }
      responseGroup.hasToolUse ||= content.some((block) => block.type === "tool_use") ||
        message.assistantStopReason === "tool_use";
      if (typeof message.assistantStopReason === "string") {
        responseGroup.stopReason = message.assistantStopReason;
      }
      lastResponseGroupByTurn.set(current.backendTurnId, responseGroup);
      if (
        !message.assistantMessageId ||
        !assistantMessageIds.has(message.assistantMessageId)
      ) {
        assistantMessages += 1;
        if (message.assistantMessageId) {
          assistantMessageIds.add(message.assistantMessageId);
        }
      }
      const assistantBlockBase = message.assistantMessageId
        ? (nextAssistantBlockIndexByMessageId.get(message.assistantMessageId) ??
          0)
        : 0;
      // Claude Code stamps every block row with its message's final stop
      // reason, so a thinking or text row before a tool call carries
      // `tool_use`: the turn continues after that call's result.
      if (
        message.assistantStopReason !== null &&
        message.assistantStopReason !== "tool_use" &&
        !content.some((block) => block.type === "tool_use")
      ) {
        current.terminalAssistantUuid = message.uuid;
        current.terminalAt = message.timestamp;
      }
      for (const [blockIndex, block] of content.entries()) {
        if (block.type === "text" || (block.type === "thinking" && message.thinkingDisplay === "updates")) {
          const text = block.type === "text" ? block.text : block.thinking;
          // In updates mode Claude leaves the reasoning blocks empty. Keep
          // their native block positions for identity, but render no item.
          if (block.type === "thinking" && !text.trim()) continue;
          const itemId = addItem(
            current,
            itemsById,
            message,
            blockIndex,
            {
              semanticKind: "assistant_message",
              markdown: preserveClaudeMessageText(text),
            },
            "completed",
            assistantItemIdentity(message, assistantBlockBase + blockIndex),
          );
          responseGroup.items.push({ id: itemId, progressUpdate: block.type === "thinking" });
        } else if (block.type === "thinking") {
          addItem(
            current,
            itemsById,
            message,
            blockIndex,
            {
              semanticKind: "reasoning",
              markdown: boundText(block.thinking),
            },
            "completed",
            assistantItemIdentity(message, assistantBlockBase + blockIndex),
          );
        } else if (block.type === "tool_use") {
          toolCalls += 1;
          const backendItemId = addItem(
            current,
            itemsById,
            message,
            blockIndex,
            projectClaudeTool(block.name, block.input),
            "streaming",
            assistantItemIdentity(message, assistantBlockBase + blockIndex),
          );
          if (current.toolItemIdByNativeId.has(block.id)) {
            throw new ClaudeHistoryProjectionError("claude_history_invalid");
          }
          current.toolItemIdByNativeId.set(block.id, backendItemId);
          toolItemsByNativeId.set(block.id, backendItemId);
          toolOwnersByNativeId.set(block.id, toolOwnersByNativeId.has(block.id)
            ? null : { backendTurnId: current.backendTurnId, toolName: block.name });
          if (itemsById[backendItemId]!.semanticKind === "viewed_image") imageReadToolUseIds.add(block.id);
          current.unresolvedToolIds.add(block.id);
        } else if (block.type === "image") {
          addItem(current, itemsById, message, blockIndex, {
            semanticKind: "notice",
            tone: "neutral",
            text: boundText("Claude assistant image content omitted."),
          });
        } else {
          addUnsupportedBlock(
            current,
            itemsById,
            message,
            blockIndex,
            block.type === "unsupported" ? block.nativeType : block.type,
          );
        }
      }
      if (message.assistantMessageId) {
        nextAssistantBlockIndexByMessageId.set(
          message.assistantMessageId,
          assistantBlockBase + content.length,
        );
      }
      backendTurnIdByMessageUuid.set(message.uuid, current.backendTurnId);

    }
  }
  finishTurn();
  flushPendingCompactions();
  // Claude Code resumes only the conversation after its latest compaction;
  // an earlier row cannot anchor a native fork.
  for (const [backendTurnId, index] of checkpointIndexByTurnId) {
    if (index < lastCompactionIndex) terminalCheckpointUuidByBackendTurnId.delete(backendTurnId);
  }
  applyTerminalReceipts(
    terminalReceipts,
    turnsById,
    itemsById,
    terminalAssistantUuidByBackendTurnId,
    terminalCheckpointUuidByBackendTurnId,
    reservedImageSlotsByTurnId,
  );
  classifyAssistantResponses(
    responseGroupsByTurn,
    lastResponseGroupByTurn,
    terminalReceipts,
    turnsById,
    itemsById,
  );

  applyTaskLifecycleReceipts(authentication?.taskLifecycleReceipts ?? [], toolItemsByNativeId, turnsById, itemsById,
    reservedImageSlotsByTurnId);
  // A native fork resumes at one exact chain entry after Claude's latest
  // compaction. Say why a completed turn without one cannot be forked.
  for (const [backendTurnId, turn] of Object.entries(turnsById)) {
    if (turn.status !== "completed" || terminalCheckpointUuidByBackendTurnId.has(backendTurnId)) continue;
    const reason = (checkpointIndexByTurnId.get(backendTurnId) ?? Number.POSITIVE_INFINITY) < lastCompactionIndex
      ? UNFORKABLE_COMPACTED_TURN_REASON
      : turn.orderedBackendItemIds.every((id) => itemsById[id]!.semanticKind === "compaction")
        ? UNFORKABLE_COMPACTION_REASON
        : UNFORKABLE_TURN_REASON;
    turnsById[backendTurnId] = { ...turn, forkUnavailableReason: boundText(reason) };
  }

  const usage = usageSnapshotSchema.parse({
    counters: {
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: safeAdd(userMessages, assistantMessages),
      ...(compactions > 0 ? { compactions } : {}),
    },
  });
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        orderedBackendTurnIds,
        turnsById,
        itemsById,
      }),
    )
    .digest("base64url")
    .slice(0, 32);
  for (const [id, owner] of toolOwnersByNativeId) {
    if (owner && turnsById[owner.backendTurnId]?.status !== "in_progress") toolOwnersByNativeId.set(id, null);
  }
  return {
    orderedBackendTurnIds,
    turnsById,
    itemsById,
    usage,
    nativeUserMessageUuidByBackendTurnId,
    externalInputUuidsByBackendTurnId,
    backendTurnIdByMessageUuid,
    ...(inheritedUsage ? {inheritedUsage} : {}),
    toolOwnersByNativeId,
    terminalAssistantUuidByBackendTurnId,
    terminalCheckpointUuidByBackendTurnId,
    authenticatedForkContextBoundaryOperationIds,
    authenticatedTaskContextOperationIds,
    // Images are shown only in a selected window, after the fingerprint:
    // publishing one never moves a turn or invalidates a history cursor.
    imageReads: completedImageReads,
    imageReadToolUseIds,
    fingerprint,
    nativeMessageStartIndexByBackendTurnId,
    userMessageOrdinalByBackendTurnId,
    messageCount: messages.length,
    nextUserMessageOrdinal: userMessageOrdinal,
  };
}

/** Classify whole native messages, including SDK blocks emitted before their stop reason. */
function classifyAssistantResponses(
  groupsByTurn: ReadonlyMap<string, ReadonlyMap<string, AssistantResponseGroup>>,
  lastGroupByTurn: ReadonlyMap<string, AssistantResponseGroup>,
  receipts: readonly ClaudeTerminalReceiptOverride[],
  turnsById: Readonly<Record<string, BackendTurn>>,
  itemsById: Record<string, BackendItem>,
): void {
  const successfulReceipts = new Set(
    receipts.filter((receipt) => receipt.status === "completed").map((receipt) => receipt.backendTurnId),
  );
  for (const [turnId, groups] of groupsByTurn) {
    const last = lastGroupByTurn.get(turnId);
    const identifiedFinal = turnsById[turnId]?.status === "completed" && last && last.hasNativeMessageIdentity && !last.hasToolUse && (
      last.stopReason === "end_turn" || last.stopReason === "stop_sequence" ||
      (last.stopReason === undefined && successfulReceipts.has(turnId))
    ) ? last : undefined;
    for (const group of groups.values()) {
      const responsePhase = group === identifiedFinal ? "final" as const :
        group.hasToolUse || identifiedFinal !== undefined ? "provisional" as const : undefined;
      // Wait for live group evidence so a later tool block qualifies the
      // update for progress. A cut-short turn can end on the update alone.
      if (responsePhase === undefined && group === last && turnsById[turnId]?.status === "in_progress") continue;
      for (const { id, progressUpdate } of group.items) {
        const item = itemsById[id];
        if (item?.semanticKind === "assistant_message" && (progressUpdate || responsePhase !== undefined)) {
          itemsById[id] = { ...item, responsePhase: progressUpdate ? "provisional" : responsePhase };
        }
      }
    }
  }
}

function applyTaskLifecycleReceipts(
  receipts: readonly ClaudeTaskLifecycleReceipt[],
  toolItemsByNativeId: ReadonlyMap<string, string>,
  turnsById: Record<string, BackendTurn>,
  itemsById: Record<string, BackendItem>,
  reservedImageSlotsByTurnId: ReadonlyMap<string, number>,
): void {
  for (const receipt of receipts) {
    const toolItemId = toolItemsByNativeId.get(receipt.nativeToolUseId);
    const launch = toolItemId ? itemsById[toolItemId] : undefined;
    // Never attach background or nested-agent events to a nearby main turn.
    // The provider-owned parent tool call must still exist in this history.
    if (!launch || launch.semanticKind !== "collaboration") continue;
    if (!receipt.terminalStatus || receipt.terminalAt === null) continue;
    const turn = turnsById[launch.backendTurnId]!;
    if (turn.orderedBackendItemIds.length + (reservedImageSlotsByTurnId.get(turn.backendTurnId) ?? 0) >=
        MAXIMUM_BACKEND_ITEMS_PER_TURN) {
      throw new ClaudeHistoryProjectionError("history_too_large");
    }
    const backendItemId = stableId("claude-task-terminal", `${launch.backendItemId}\0${receipt.nativeTaskId}`);
    if (itemsById[backendItemId]) continue;
    // Native items occupy even slots; the paired lifecycle row has a stable
    // adjacent slot even if other agents finish or the parent keeps streaming.
    const sourceOrder = launch.sourceOrder + 1;
    const label = receipt.terminalStatus === "completed" ? "Subagent completed"
      : receipt.terminalStatus === "failed" ? "Subagent failed" : "Subagent stopped";
    itemsById[backendItemId] = {
      backendItemId, backendTurnId: launch.backendTurnId, sourceOrder,
      semanticKind: "collaboration", action: "status",
      status: receipt.terminalStatus === "stopped" ? "interrupted" : receipt.terminalStatus,
      completedAt: new Date(receipt.terminalAt).toISOString(),
      ...(launch.agentLabel ? { agentLabel: launch.agentLabel } : {}),
      summary: boundText(receipt.description ? `${label} · ${receipt.description}` : label),
    };
    const orderedBackendItemIds = [...turn.orderedBackendItemIds, backendItemId]
      .sort((a, b) => itemsById[a]!.sourceOrder - itemsById[b]!.sourceOrder);
    turnsById[launch.backendTurnId] = { ...turn, orderedBackendItemIds };
  }
}

interface CompletedImageRead {
  readonly viewedBackendItemId: string;
  readonly image: ClaudeReadResultImage;
}


type SelectedTimeline = Pick<
  BackendConversationSnapshot,
  "orderedBackendTurnIds" | "turnsById" | "itemsById"
>;

/** Completed image reads whose read is part of a selection. */
function imageReadsIn(
  timeline: ProjectedTimeline,
  itemsById: Readonly<Record<string, BackendItem>>,
): CompletedImageRead[] {
  return timeline.imageReads.filter(
    ({ viewedBackendItemId }) => itemsById[viewedBackendItemId] !== undefined,
  );
}

/** Serialized bytes of a selection, with room for each of its images. */
function selectionBytes(
  timeline: ProjectedTimeline,
  selected: SelectedTimeline & Partial<Pick<BackendConversationSnapshot, "runState" | "activeBackendTurnId">>,
): number {
  return serializedUtf8Bytes(selected) +
    imageReadsIn(timeline, selected.itemsById).length * VIEWED_IMAGE_CHILD_RESERVATION_BYTES;
}

/**
 * Show the image Claude received after each completed image read of a
 * selected window, page, or turn that has a retained association, in the odd
 * slot after the read (Claude items use even slots). A read without one is
 * reported pending; this never decodes or publishes, and it looks up only the
 * selected reads. An image is added only after its own read, so trimming a
 * turn can never leave one without it. Each read here holds a turn slot.
 */
function withViewedImages(
  timeline: ProjectedTimeline,
  selected: SelectedTimeline,
  associations: ClaudeViewedImageAssociations | undefined,
): { readonly selected: SelectedTimeline; readonly pending: ClaudeViewedImageCandidate[] } {
  const reads = imageReadsIn(timeline, selected.itemsById);
  const pending: ClaudeViewedImageCandidate[] = [];
  if (reads.length === 0) return { selected, pending };
  const turnsById = { ...selected.turnsById };
  const itemsById = { ...selected.itemsById };
  for (const { viewedBackendItemId, image } of reads) {
    const viewed = itemsById[viewedBackendItemId];
    if (viewed?.semanticKind !== "viewed_image" || viewed.status !== "completed") continue;
    const turn = turnsById[viewed.backendTurnId];
    if (!turn) continue;
    const identity = {
      backendItemId: stableId("claude-item-image", viewedBackendItemId),
      backendTurnId: turn.backendTurnId,
      sourceOrder: viewed.sourceOrder + 1,
    };
    const publicationKey = claudeViewedImagePublicationKey(identity.backendItemId);
    const descriptor = associations?.find(publicationKey);
    if (!descriptor) {
      pending.push({ viewedBackendItemId, identity, publicationKey, image });
      continue;
    }
    itemsById[identity.backendItemId] = {
      ...identity,
      status: "completed",
      semanticKind: "image",
      origin: { kind: "viewed", capture: "provider_input" },
      image: {
        representation: "artifact",
        artifactId: descriptor.artifactId,
        mimeType: descriptor.mediaType,
        byteSize: descriptor.byteSize,
        sha256: descriptor.sha256,
        ...(viewed.fileName ? { fileName: viewed.fileName } : {}),
      },
    };
    const orderedBackendItemIds = [...turn.orderedBackendItemIds];
    orderedBackendItemIds.splice(orderedBackendItemIds.indexOf(viewedBackendItemId) + 1, 0, identity.backendItemId);
    turnsById[turn.backendTurnId] = { ...turn, orderedBackendItemIds };
  }
  return {
    selected: { orderedBackendTurnIds: selected.orderedBackendTurnIds, turnsById, itemsById },
    pending,
  };
}

function applyTerminalReceipts(
  receipts: readonly ClaudeTerminalReceiptOverride[],
  turnsById: Record<string, BackendTurn>,
  itemsById: Record<string, BackendItem>,
  terminalAssistantUuidByBackendTurnId: Map<string, string>,
  terminalCheckpointUuidByBackendTurnId: Map<string, string>,
  reservedImageSlotsByTurnId: ReadonlyMap<string, number>,
): void {
  if (!Array.isArray(receipts)) invalid();
  const seen = new Set<string>();
  for (const receipt of receipts) {
    const candidate: unknown = receipt;
    if (
      !isPlainRecord(candidate) ||
      !boundedNativeId(candidate.backendTurnId) ||
      (candidate.status !== "completed" &&
        candidate.status !== "interrupted" &&
        candidate.status !== "failed") ||
      typeof candidate.terminalAt !== "number" ||
      !Number.isSafeInteger(candidate.terminalAt) ||
      candidate.terminalAt < 0 ||
      candidate.terminalAt > 8_640_000_000_000_000 ||
      !nullableBoundedProviderText(candidate.providerTerminalReason) ||
      !nullableBoundedProviderText(candidate.providerResultUuid) ||
      seen.has(candidate.backendTurnId)
    ) {
      invalid();
    }
    seen.add(candidate.backendTurnId);
    const turn = turnsById[candidate.backendTurnId];
    // Claude's same-user native store may be compacted or cleared outside
    // Sedes. A receipt for a turn no longer present in the authoritative
    // chain is stale evidence, not grounds to make the whole session unreadable.
    if (!turn) continue;
    if (
      candidate.status === "completed" &&
      turn.orderedBackendItemIds.some(
        (itemId) => itemsById[itemId]?.status === "streaming",
      )
    ) {
      continue;
    }
    const completedAt = new Date(candidate.terminalAt).toISOString();
    turnsById[candidate.backendTurnId] = {
      ...turn,
      status: candidate.status,
      ...(candidate.status === "failed" ? { failure: turnFailure(candidate.failureMessage) } : {}),
      endedBy:
        candidate.status === "completed" ? "agent_settled" : candidate.status,
      completedAt,
    };
    if (candidate.status !== "completed") {
      terminalAssistantUuidByBackendTurnId.delete(candidate.backendTurnId);
      terminalCheckpointUuidByBackendTurnId.delete(candidate.backendTurnId);
    }
    for (const itemId of turn.orderedBackendItemIds) {
      const item = itemsById[itemId];
      if (!item || item.status !== "streaming") continue;
      if (candidate.status !== "completed") {
        itemsById[itemId] = terminalItem(item, candidate.status, completedAt);
      }
    }
    if (candidate.status === "interrupted" && candidate.providerResultUuid === null &&
        candidate.providerTerminalReason === CLAUDE_PROCESS_LOST_REASON) {
      appendProcessLostNotice(turnsById, itemsById, candidate.backendTurnId, reservedImageSlotsByTurnId);
    }
  }
}

/** The process that ran this turn is gone; no native row records why it ended. */
function appendProcessLostNotice(
  turnsById: Record<string, BackendTurn>,
  itemsById: Record<string, BackendItem>,
  backendTurnId: string,
  reservedImageSlotsByTurnId: ReadonlyMap<string, number>,
): void {
  const turn = turnsById[backendTurnId]!;
  if (turn.orderedBackendItemIds.length + (reservedImageSlotsByTurnId.get(backendTurnId) ?? 0) >=
      MAXIMUM_BACKEND_ITEMS_PER_TURN) {
    throw new ClaudeHistoryProjectionError("history_too_large");
  }
  // The next native slot: the process that could have used it is gone.
  const sourceOrder = turn.orderedBackendItemIds.reduce((last, itemId) => {
    const order = itemsById[itemId]!.sourceOrder;
    return order % 2 === 0 ? Math.max(last, order) : last;
  }, -2) + 2;
  const backendItemId = stableId("claude-item-process-lost", backendTurnId);
  itemsById[backendItemId] = {
    backendItemId, backendTurnId, sourceOrder, semanticKind: "notice", status: "completed",
    tone: "warning", text: boundText(PROCESS_LOST_NOTICE),
  };
  turnsById[backendTurnId] = { ...turn, orderedBackendItemIds: [...turn.orderedBackendItemIds, backendItemId] };
}

/**
 * Claude Code writes its tool-use interruption marker after the results of
 * the batch the user's interrupt stopped. Each call it stopped carries its
 * exact stop result; those calls end interrupted rather than failed. Every
 * other result keeps its own outcome: a call that failed on its own before
 * Stop, a denial, a success, and any result before the batch's assistant
 * message.
 */
function interruptStoppedToolBatch(
  turn: MutableTurn,
  itemsById: Record<string, BackendItem>,
  interruptedAt: string,
): void {
  for (const { backendItemId, unsettled, content } of turn.stoppedToolBatch) {
    if (itemsById[backendItemId]?.status !== "failed") continue;
    try {
      itemsById[backendItemId] = interruptClaudeToolResult(unsettled, content, interruptedAt);
    } catch {
      invalid();
    }
  }
  turn.stoppedToolBatch.length = 0;
}

/** Claude Code's own test: an error result whose text is exactly a stop result. */
function isClaudeStoppedToolResult(block: Extract<ParsedContentBlock, { type: "tool_result" }>): boolean {
  return block.isError && typeof block.content === "string" && CLAUDE_STOPPED_TOOL_RESULTS.has(block.content);
}

function terminalItem(
  item: BackendItem,
  status: Exclude<ClaudeTerminalStatus, "completed">,
  completedAt: string,
): BackendItem {
  return settleInterruptedClaudeTool(item, status, completedAt);
}

function nullableBoundedProviderText(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "string" &&
      value.length > 0 &&
      Buffer.byteLength(value, "utf8") <= 2_048)
  );
}

type ParsedContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly thinking: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly type: "tool_result";
      readonly toolUseId: string;
      readonly content: unknown;
      readonly isError: boolean;
    }
  | { readonly type: "image" }
  | { readonly type: "unsupported"; readonly nativeType: string };

function parseMessages(
  value: readonly unknown[],
): readonly ParsedSessionMessage[] {
  const result: ParsedSessionMessage[] = [];
  const uuids = new Set<string>();
  let sessionId: string | undefined;
  for (const candidate of value) {
    if (!isPlainRecord(candidate)) invalid();
    const type = candidate.type;
    const uuid = candidate.uuid;
    const nativeSessionId = candidate.session_id;
    const parentToolUseId = candidate.parent_tool_use_id;
    const parentAgentId = candidate.parent_agent_id;
    const timestamp = candidate.timestamp;
    if (
      (type !== "user" && type !== "assistant" && type !== "system") ||
      !boundedNativeId(uuid) ||
      !boundedNativeId(nativeSessionId) ||
      (parentToolUseId !== null && !boundedNativeId(parentToolUseId)) ||
      (parentAgentId !== null && !boundedNativeId(parentAgentId)) ||
      (timestamp !== undefined &&
        (typeof timestamp !== "string" ||
          !CLAUDE_MESSAGE_TIMESTAMP_SCHEMA.safeParse(timestamp).success)) ||
      !("message" in candidate) ||
      uuids.has(uuid)
    ) {
      invalid();
    }
    if (sessionId !== undefined && nativeSessionId !== sessionId) invalid();
    sessionId = nativeSessionId;
    uuids.add(uuid);
    result.push({
      type,
      uuid,
      sessionId: nativeSessionId,
      mainThread: parentToolUseId === null && parentAgentId === null,
      message: candidate.message,
      ...(candidate.origin !== undefined ? { origin: candidate.origin } : {}),
      ...(type === "user" && candidate.is_meta === true ? { meta: true as const } : {}),
      ...(type === "user" && candidate.sedesAbsorbedMidTurn === true ? { absorbedMidTurn: true as const } : {}),
      ...(type === "assistant" && candidate.thinkingDisplay === "updates" ? { thinkingDisplay: "updates" as const } : {}),
      ...(type === "assistant" &&
      isPlainRecord(candidate.message) &&
      boundedNativeId(candidate.message.id)
        ? { assistantMessageId: candidate.message.id }
        : {}),
      ...(type === "assistant" &&
      isPlainRecord(candidate.message) &&
      (candidate.message.stop_reason === null ||
        typeof candidate.message.stop_reason === "string")
        ? { assistantStopReason: candidate.message.stop_reason }
        : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(type === "user" && candidate.isCompactSummary === true ? { compactSummary: true as const } : {}),
      ...(type === "user" && candidate.isQueuedCommand === true ? { queuedCommand: true as const } : {}),
      ...(type === "user" && candidate.isCompletedLocalCommand === true ? { completedLocalCommand: true as const } : {}),
    });
  }
  return result;
}

/** Match provider-stamped background bookends, never user text by itself.
 * Scheduled/peer deliveries share the broad origin kind and remain visible. */
function isTaskNotification(message: ParsedSessionMessage, content: readonly ParsedContentBlock[]): boolean {
  return message.type === "user" && isPlainRecord(message.origin) &&
    message.origin.kind === "task-notification" && message.origin.subkind === undefined &&
    content.length === 1 && content[0]?.type === "text" &&
    content[0].text.startsWith("<task-notification>") &&
    content[0].text.trimEnd().endsWith("</task-notification>");
}

/**
 * When Claude Code resumes a session whose tip is an unanswered user-side row
 * (Sedes' startup message, a prompt, a tool result, or an interruption
 * marker), it inserts this exact assistant row instead of calling the model.
 * Match Claude Code's own structural test: the synthetic model and exactly
 * this one text block, timestamped like every native row. Synthetic API error
 * rows share the model but carry other text and stay ordinary messages.
 */
function isResumeClosure(message: ParsedSessionMessage, content: readonly ParsedContentBlock[]): boolean {
  return message.type === "assistant" && message.timestamp !== undefined &&
    isPlainRecord(message.message) && message.message.model === CLAUDE_SYNTHETIC_MODEL &&
    content.length === 1 && content[0]?.type === "text" && content[0].text === CLAUDE_NO_RESPONSE_REQUESTED;
}

/** Whether a later resume closure means this turn ended without settling. A
 * notification without a response is dropped rather than shown as ended. */
function isUnsettledTurn(turn: MutableTurn): boolean {
  if (turn.interruptedAt !== undefined) return false;
  if (turn.taskNotificationBoundary && turn.orderedBackendItemIds.length === 0) return false;
  return !isAnsweredTurn(turn);
}

/**
 * A turn is answered only when its newest visible row is a terminal assistant
 * row. Anything after an answer (a tool call, its result, or a steer folded
 * in) means Claude continued, for example after a blocking Stop hook or a
 * max_tokens continuation, whose prompting rows history hides.
 */
function isAnsweredTurn(turn: MutableTurn): boolean {
  return turn.terminalAssistantUuid !== undefined &&
    turn.lastRetainedMessageUuid === turn.terminalAssistantUuid &&
    turn.unresolvedToolIds.size === 0;
}

/** Receipts are validated where applied; this lookup only defers to them. */
function hasTerminalReceipt(receipts: readonly ClaudeTerminalReceiptOverride[], backendTurnId: string): boolean {
  return Array.isArray(receipts) &&
    receipts.some((receipt: unknown) => isPlainRecord(receipt) && receipt.backendTurnId === backendTurnId);
}

/** Native CLI control markers have no origin or synthetic flag, even in SDK
 * history. Recognize only the exact timestamped, single-block native shape.
 * Explicit provider provenance and authenticated Sedes inputs remain messages. */
function isInterruptionMarker(
  message: ParsedSessionMessage,
  content: readonly ParsedContentBlock[],
  isApplicationInputOperation?: (operationId: string) => boolean,
): boolean {
  return message.type === "user" && message.origin === undefined &&
    message.timestamp !== undefined && isPlainRecord(message.message) &&
    Array.isArray(message.message.content) && content.length === 1 &&
    content[0]?.type === "text" &&
    (content[0].text === CLAUDE_INTERRUPTED_BY_USER ||
      content[0].text === CLAUDE_TOOL_USE_INTERRUPTED_BY_USER) &&
    !isApplicationInputOperation?.(message.uuid);
}

function parseMessageContent(
  message: unknown,
  wrapperType: "user" | "assistant",
): readonly ParsedContentBlock[] {
  if (!isPlainRecord(message) || message.role !== wrapperType) invalid();
  const content = message.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content) || content.length > 2_000) invalid();
  return content.map((candidate): ParsedContentBlock => {
    if (!isPlainRecord(candidate) || typeof candidate.type !== "string")
      invalid();
    if (candidate.type === "text") {
      if (typeof candidate.text !== "string") invalid();
      return { type: "text", text: candidate.text };
    }
    if (candidate.type === "thinking") {
      if (typeof candidate.thinking !== "string") invalid();
      return { type: "thinking", thinking: candidate.thinking };
    }
    if (candidate.type === "tool_use") {
      if (
        !boundedNativeId(candidate.id) ||
        typeof candidate.name !== "string" ||
        candidate.name.length === 0 ||
        Buffer.byteLength(candidate.name, "utf8") >
          MAXIMUM_PROVIDER_TOOL_NAME_BYTES
      ) {
        invalid();
      }
      return {
        type: "tool_use",
        id: candidate.id,
        name: candidate.name,
        input: candidate.input,
      };
    }
    if (candidate.type === "tool_result") {
      if (!boundedNativeId(candidate.tool_use_id)) invalid();
      if (
        candidate.is_error !== undefined &&
        typeof candidate.is_error !== "boolean"
      ) {
        invalid();
      }
      return {
        type: "tool_result",
        toolUseId: candidate.tool_use_id,
        content: candidate.content,
        isError: candidate.is_error === true,
      };
    }
    if (candidate.type === "image") return { type: "image" };
    return { type: "unsupported", nativeType: candidate.type };
  });
}

function addUserMessage(
  turn: MutableTurn,
  itemsById: Record<string, BackendItem>,
  message: ParsedSessionMessage,
  blocks: readonly ParsedContentBlock[],
  authentication?: ClaudeHistoryAuthentication,
  userMessageOrdinal = 0,
  authenticatedTaskContextOperationIds = new Set<string>(),
): void {
  const content: Extract<
    BackendItem,
    { semanticKind: "user_message" }
  >["content"] = [];
  let authenticatedNativeImagesToSuppress = 0;
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.type === "text") {
      // Native image submissions put one authenticated envelope first,
      // followed by the corresponding image blocks. Only that exact shape is
      // deduplicated; unrelated provider-native images remain visible as
      // omitted placeholders.
      authenticatedNativeImagesToSuppress = 0;
      const skillName =
        blockIndex === 0
          ? authentication?.resolveSkillName?.(message.uuid)
          : undefined;
      const authenticatedSkillName =
        skillName &&
        isClaudeSkillName(skillName) &&
        (block.text === `/${skillName}` ||
          block.text.startsWith(`/${skillName} `))
          ? skillName
          : undefined;
      const providerText = authenticatedSkillName
        ? block.text.slice(authenticatedSkillName.length + 2)
        : block.text;
      if (authenticatedSkillName) {
        content.unshift({
          kind: "skill",
          name: boundDisplayText(authenticatedSkillName),
        });
      }
      const attachmentInspection = authentication
        ? inspectClaudeAttachmentEnvelope(providerText, {
            key: authentication.attachmentProvenanceKey,
            operationId: message.uuid,
          })
        : isClaudeAttachmentEnvelopeText(providerText)
          ? ({
              type: "invalid",
              prompt: providerText.split("\n").slice(4).join("\n"),
            } as const)
          : ({ type: "ordinary", prompt: providerText } as const);
      if (attachmentInspection.type === "authenticated") {
        for (const attachment of attachmentInspection.attachments) {
          content.push({ kind: "attachment", attachment });
          if (attachment.kind === "image") {
            authenticatedNativeImagesToSuppress += 1;
          }
        }
      }
      const safeText = attachmentInspection.prompt;
      const taskInspection = authentication
        ? inspectClaudeTaskContextEnvelope(
            safeText,
            authentication.forkBoundaryAuthentication,
          )
        : {
            type: "ordinary_prompt" as const,
            prompt: safeText,
            taskContexts: [] as const,
          };
      const authenticatedTaskInspection =
        taskInspection.type === "envelope" &&
        taskInspection.userMessageOrdinal === userMessageOrdinal &&
        !authenticatedTaskContextOperationIds.has(taskInspection.operationId) &&
        authentication?.isApplicationInputOperation?.(
          taskInspection.operationId,
        ) === true &&
        !taskInspection.prompt.startsWith(
          '<sedes-task-contexts version="1">',
        ) &&
        !taskInspection.prompt.startsWith('<harness-task-contexts version="1">')
          ? taskInspection
          : undefined;
      if (authenticatedTaskInspection) {
        authenticatedTaskContextOperationIds.add(
          authenticatedTaskInspection.operationId,
        );
        for (const task of authenticatedTaskInspection.taskContexts) {
          content.push({
            kind: "task_context",
            task: presentMessageTaskContext(task),
          });
        }
      }
      const inspection = authentication
        ? inspectClaudeContextExcerptEnvelope(
            authenticatedTaskInspection?.prompt ?? safeText,
            authentication.forkBoundaryAuthentication,
          )
        : {
            type: "ordinary_prompt" as const,
            prompt: authenticatedTaskInspection?.prompt ?? safeText,
            contextExcerpts: [] as const,
          };
      if (inspection.type === "envelope") {
        for (const excerpt of inspection.contextExcerpts) {
          content.push({ kind: "context_excerpt", excerpt });
        }
        addClaudeUserPromptContent(content, inspection.prompt);
      } else {
        addClaudeUserPromptContent(content, inspection.prompt);
      }
    } else if (block.type === "image") {
      if (authenticatedNativeImagesToSuppress > 0) {
        authenticatedNativeImagesToSuppress -= 1;
      } else {
        content.push({ kind: "image", omitted: true });
      }
    } else if (block.type === "unsupported") {
      authenticatedNativeImagesToSuppress = 0;
      content.push({
        kind: "text",
        text: boundText(
          `[Unsupported Claude content block: ${block.nativeType}]`,
        ),
      });
    }
  }
  if (content.length > MAXIMUM_USER_MESSAGE_CONTENT_PARTS) {
    throw new ClaudeHistoryProjectionError("claude_message_payload_too_large");
  }
  if (content.length === 0) content.push({ kind: "text", text: preserveClaudeMessageText("") });
  addItem(turn, itemsById, message, 0, {
    semanticKind: "user_message",
    ...(isOperationId(message.uuid)
      ? { deliveryOperationId: message.uuid }
      : {}),
    content,
  });
}

function addClaudeUserPromptContent(
  content: Extract<BackendItem, { semanticKind: "user_message" }>["content"],
  prompt: string,
): void {
  if (prompt.length > 0 || content.length === 0) {
    content.push({ kind: "text", text: preserveClaudeMessageText(prompt) });
  }
}

/** Ordinal of the next main-thread ordinary user message in native history. */
export function nextClaudeUserMessageOrdinal(
  value: readonly SessionMessage[],
  authentication: ClaudeForkBoundaryAuthentication,
  isApplicationInputOperation?: (operationId: string) => boolean,
): number {
  let hasTurn = false;
  return parseMessages(value).filter((message) => {
    if (!message.mainThread || message.type === "system" || message.compactSummary || message.completedLocalCommand) return false;
    const content = parseMessageContent(message.message, message.type);
    if (isResumeClosure(message, content)) return false;
    if (hasTurn && isInterruptionMarker(message, content, isApplicationInputOperation)) return false;
    if (message.type === "assistant") { hasTurn = true; return false; }
    if (isTaskNotification(message, content)) return false;
    if (
      content.length === 1 &&
      content[0]?.type === "text" &&
      inspectClaudeForkContextBoundary(
        content[0].text,
        USER_FORK_CONTEXT_BOUNDARY,
        authentication,
      ) !== undefined
    ) {
      return false;
    }
    hasTurn = true;
    return content.some((block) => block.type !== "tool_result");
  }).length;
}

function applyToolResult(
  turn: MutableTurn,
  itemsById: Record<string, BackendItem>,
  message: ParsedSessionMessage,
  blockIndex: number,
  block: Extract<ParsedContentBlock, { type: "tool_result" }>,
  completedImageReads: CompletedImageRead[],
): void {
  const existingId = turn.toolItemIdByNativeId.get(block.toolUseId);
  if (existingId) {
    // A native tool ID is terminal exactly once. Repeated evidence—whether
    // byte-identical or conflicting—makes the authoritative transcript
    // ambiguous and must not regress or rewrite an already settled item.
    if (!turn.unresolvedToolIds.has(block.toolUseId)) invalid();
    const existing = itemsById[existingId];
    if (!existing) invalid();
    try {
      itemsById[existingId] = completeClaudeTool(
        existing,
        block.content,
        block.isError,
      );
    } catch {
      invalid();
    }
    turn.unresolvedToolIds.delete(block.toolUseId);
    const image = existing.semanticKind === "viewed_image" && !block.isError
      ? claudeReadResultImage(block.content)
      : undefined;
    // An image takes a slot only while the turn has room; transcript items
    // that follow count it.
    if (image && turn.orderedBackendItemIds.length + turn.reservedImageSlots < MAXIMUM_BACKEND_ITEMS_PER_TURN) {
      turn.reservedImageSlots += 1;
      completedImageReads.push({ viewedBackendItemId: existingId, image });
    }
    if (isClaudeStoppedToolResult(block)) {
      turn.stoppedToolBatch.push({ backendItemId: existingId, unsettled: existing, content: block.content });
    }
    return;
  }
  addItem(
    turn,
    itemsById,
    message,
    blockIndex,
    {
      semanticKind: "tool",
      phase: block.isError ? "failed" : "completed",
      toolName: boundDisplayText("unknown"),
      title: boundDisplayText("Claude tool result"),
      category: "other",
      result: boundToolResult(
        Array.isArray(block.content)
          ? { content: block.content }
          : block.content,
        block.isError,
      ),
    },
    block.isError ? "failed" : "completed",
  );
}

function addUnsupportedBlock(
  turn: MutableTurn,
  itemsById: Record<string, BackendItem>,
  message: ParsedSessionMessage,
  blockIndex: number,
  nativeType: string,
): void {
  addItem(turn, itemsById, message, blockIndex, {
    semanticKind: "notice",
    tone: "neutral",
    text: boundText(`Unsupported Claude content block: ${nativeType}`),
  });
}

type WithoutItemBase<Item> = Item extends BackendItem
  ? Omit<Item, "backendItemId" | "backendTurnId" | "status" | "sourceOrder">
  : never;
type ItemSpecific = WithoutItemBase<BackendItem>;

function addItem(
  turn: MutableTurn,
  itemsById: Record<string, BackendItem>,
  message: ParsedSessionMessage,
  blockIndex: number,
  specific: ItemSpecific,
  status: BackendItem["status"] = "completed",
  identity?: { readonly messageId: string; readonly blockIndex: number },
): string {
  if (turn.orderedBackendItemIds.length + turn.reservedImageSlots >= MAXIMUM_BACKEND_ITEMS_PER_TURN) {
    throw new ClaudeHistoryProjectionError("history_too_large");
  }
  const backendItemId = stableId(
    "claude-item",
    identity
      ? `${message.sessionId}\0${identity.messageId}\0${identity.blockIndex}\0${specific.semanticKind}`
      : `${message.sessionId}\0${message.uuid}\0${blockIndex}\0${specific.semanticKind}`,
  );
  if (itemsById[backendItemId]) invalid();
  const item = {
    backendItemId,
    backendTurnId: turn.backendTurnId,
    status,
    sourceOrder: turn.sourceOrder,
    ...specific,
  } as BackendItem;
  // Reject an invalid individual message before aggregate latest-turn
  // compaction could hide it behind an omission notice.
  assertClaudeMessageItemPayload(item);
  turn.sourceOrder += 2;
  turn.orderedBackendItemIds.push(backendItemId);
  itemsById[backendItemId] = item;
  return backendItemId;
}

function assistantItemIdentity(
  message: ParsedSessionMessage,
  blockIndex: number,
): { readonly messageId: string; readonly blockIndex: number } | undefined {
  return message.assistantMessageId
    ? { messageId: message.assistantMessageId, blockIndex }
    : undefined;
}

function pickTimeline(
  timeline: ProjectedTimeline,
  turnIds: readonly string[],
): Pick<
  BackendConversationSnapshot,
  "orderedBackendTurnIds" | "turnsById" | "itemsById"
> {
  const selected = pickTimelineUnchecked(timeline, turnIds);
  if (selectionBytes(timeline, selected) > MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) {
    throw new ClaudeHistoryProjectionError("history_too_large");
  }
  return selected;
}

function compactOversizedLatestTurn(
  timeline: ProjectedTimeline,
  turnId: string,
): Pick<
  BackendConversationSnapshot,
  "orderedBackendTurnIds" | "turnsById" | "itemsById"
> {
  const originalTurn = timeline.turnsById[turnId];
  if (!originalTurn) {
    throw new ClaudeHistoryProjectionError("claude_history_invalid");
  }
  const originalIds = originalTurn.orderedBackendItemIds;
  const firstId = originalIds[0];
  const firstItem = firstId ? timeline.itemsById[firstId] : undefined;
  const preservedPrefixIds =
    firstItem?.semanticKind === "user_message" ? [firstId!] : [];
  const suffixCandidates = originalIds.slice(preservedPrefixIds.length);
  const omissionId = stableId("claude-item-omission", turnId);
  const candidate = (suffixCount: number) => {
    const suffixIds =
      suffixCount === 0
        ? []
        : suffixCandidates.slice(suffixCandidates.length - suffixCount);
    const retained = new Set([...preservedPrefixIds, ...suffixIds]);
    const omittedIds = originalIds.filter((itemId) => !retained.has(itemId));
    if (omittedIds.length === 0) {
      return pickTimelineUnchecked(timeline, [turnId]);
    }
    const firstOmitted = timeline.itemsById[omittedIds[0]!];
    if (!firstOmitted) {
      throw new ClaudeHistoryProjectionError("claude_history_invalid");
    }
    const orderedBackendItemIds = [
      ...preservedPrefixIds,
      omissionId,
      ...suffixIds,
    ];
    const itemsById = Object.fromEntries(
      [...preservedPrefixIds, ...suffixIds].map((itemId) => [
        itemId,
        timeline.itemsById[itemId]!,
      ]),
    );
    itemsById[omissionId] = {
      backendItemId: omissionId,
      backendTurnId: turnId,
      semanticKind: "notice",
      status: "completed",
      sourceOrder: firstOmitted.sourceOrder,
      tone: "warning",
      text: boundText(
        `Claude omitted ${omittedIds.length} earlier item${omittedIds.length === 1 ? "" : "s"} from this oversized current turn.`,
      ),
    };
    return {
      orderedBackendTurnIds: [turnId],
      turnsById: {
        [turnId]: { ...originalTurn, orderedBackendItemIds },
      },
      itemsById,
    };
  };
  const runState = inferRunState(timeline, turnId);
  const fits = (suffixCount: number): boolean =>
    selectionBytes(timeline, {
      ...candidate(suffixCount),
      runState,
      ...(runState === "running" ? { activeBackendTurnId: turnId } : {}),
    }) <= MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES;
  if (!fits(0)) {
    throw new ClaudeHistoryProjectionError("history_too_large");
  }
  let low = 0;
  let high = suffixCandidates.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return candidate(low);
}

function earliestStartWithinBytes(
  timeline: ProjectedTimeline,
  earliestByCount: number,
  end: number,
): number {
  if (end <= 0) return 0;
  const bytesAt = (start: number): number =>
    selectionBytes(
      timeline,
      pickTimelineUnchecked(
        timeline,
        timeline.orderedBackendTurnIds.slice(start, end),
      ),
    );
  if (bytesAt(end - 1) > MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) {
    throw new ClaudeHistoryProjectionError("history_too_large");
  }
  let low = earliestByCount;
  let high = end - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (bytesAt(middle) <= MAXIMUM_BACKEND_SNAPSHOT_OR_PAGE_BYTES) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

function pickTimelineUnchecked(
  timeline: ProjectedTimeline,
  turnIds: readonly string[],
): Pick<
  BackendConversationSnapshot,
  "orderedBackendTurnIds" | "turnsById" | "itemsById"
> {
  const turnsById = Object.fromEntries(
    turnIds.map((turnId) => [turnId, timeline.turnsById[turnId]!]),
  );
  const itemIds = turnIds.flatMap(
    (turnId) => turnsById[turnId]!.orderedBackendItemIds,
  );
  return {
    orderedBackendTurnIds: [...turnIds],
    turnsById,
    itemsById: Object.fromEntries(
      itemIds.map((itemId) => [itemId, timeline.itemsById[itemId]!]),
    ),
  };
}

function inferRunState(
  timeline: ProjectedTimeline,
  finalTurnId: string | undefined,
): "idle" | "running" | "failed" {
  const status = finalTurnId
    ? timeline.turnsById[finalTurnId]?.status
    : undefined;
  return status === "in_progress"
    ? "running"
    : status === "failed"
      ? "failed"
      : "idle";
}

function historyCursor(fingerprint: string, before: number): string {
  return `claude-history:v1:${fingerprint}:${before}`;
}

function parseHistoryCursor(
  cursor: string,
  fingerprint: string,
  maximum: number,
): number {
  if (Buffer.byteLength(cursor, "utf8") > MAXIMUM_CURSOR_BYTES) invalidCursor();
  const match = /^claude-history:v1:([A-Za-z0-9_-]{32}):(\d+)$/u.exec(cursor);
  const before = match ? Number(match[2]) : Number.NaN;
  if (
    !match ||
    match[1] !== fingerprint ||
    !Number.isSafeInteger(before) ||
    before < 1 ||
    before > maximum
  ) {
    invalidCursor();
  }
  return before;
}

function stableId(prefix: string, input: string): string {
  return `${prefix}:${createHash("sha256").update(input).digest("base64url")}`;
}

function safeAdd(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

function isOperationId(value: string): boolean {
  return value.length <= 160 && OPERATION_ID_PATTERN.test(value);
}

function boundedNativeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    Buffer.byteLength(value, "utf8") <= 2_048
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalid(): never {
  throw new ClaudeHistoryProjectionError("claude_history_invalid");
}

function invalidCursor(): never {
  throw new ClaudeHistoryProjectionError("claude_history_cursor_invalid");
}
