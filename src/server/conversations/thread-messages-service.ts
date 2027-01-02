import { randomUUID } from "node:crypto";
import { expandDeliveryBatch } from "../../shared/delivery-batch.js";
import { threadReferenceProviderParts } from "../../shared/thread-references.js";
import type {
  BoundedText,
  TruncationInfo,
} from "../../shared/protocol/payload.js";
import { serializedUtf8Bytes } from "../../shared/protocol/payload.js";
import type {
  ConversationItem,
  ConversationTurn,
  DeliveryInputOrigin,
  HistoryPage,
} from "../../shared/protocol/conversation.js";
import { conversationTurnSourceRevision } from "../../shared/protocol/conversation.js";
import { DomainError } from "../domain/errors.js";
import type { ConversationCreationRepository } from "../db/repositories/conversation-creation-repository.js";
import { queuedSendDisposition, type QueuedInputRepository } from "../db/repositories/queued-input-repository.js";
import type { SubmissionCompletionRepository } from "../db/repositories/submission-completion-repository.js";
import type { ConversationActorSnapshotState } from "./conversation-actor.js";
import type { RequestScope } from "../identity/identity-provider.js";
import {
  environmentAuthorityContinuationDigest,
  requireAdmittedResource,
  type TrustedEnvironmentAuthorityGrant,
} from "../agent-tools/environment/environment-authority.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../agent-tools/registry/canonical-agent-tool-manifest.js";
import type { ThreadRuntimeCoordinator } from "../events/thread-runtime-coordinator.js";
import type { ThreadApplicationInventoryReader } from "./thread-application-service.js";
import {
  projectedThreadForkSourceCapability,
  projectedTurnForkCapability,
  type ProjectedConversationTimeline,
} from "./conversation-projector.js";

export const DEFAULT_THREAD_MESSAGES_PAGE_SIZE = 10;
export const MAXIMUM_THREAD_MESSAGES_PAGE_SIZE = 25;
export const MAXIMUM_THREAD_MESSAGES_OUTPUT_BYTES = 1_024 * 1_024;

const DEFAULT_MAXIMUM_CURSORS = 2_048;
const DEFAULT_CURSOR_LIFETIME_MILLISECONDS = 30 * 60 * 1_000;
const MAXIMUM_MESSAGES_PER_TURN = 16;
const MAXIMUM_TOOL_MESSAGE_TEXT_PREVIEW_BYTES = 16 * 1_024;
const TARGET_PAGE_TEXT_BUDGET_BYTES = 768 * 1_024;
const MAXIMUM_HISTORY_SCAN_PAGES = 128;
const THREAD_MESSAGES_TOOL = CANONICAL_AGENT_TOOL_MANIFEST["thread.messages"];

type TerminalTurnStatus = Exclude<ConversationTurn["status"], "in_progress">;
type ThreadMessageOrigin = Extract<
  DeliveryInputOrigin,
  { readonly kind: "agent_message" | "agent_result" }
> | Pick<Extract<DeliveryInputOrigin, { kind: "agent_request" | "agent_question_response" }>,
  "kind" | "sourceThreadId" | "sourceThreadLabel">;

interface SendRecords {
  readonly queue: Pick<QueuedInputRepository, "findByMutationId" | "hasFailedSteerReceipt">;
  readonly creation: Pick<ConversationCreationRepository, "findByMutationId">;
  readonly completions: Pick<SubmissionCompletionRepository, "find">;
}

interface SendAnchor {
  readonly operationId: string;
  readonly deliveryOperationId: string;
  readonly applicationTurnId: string | null;
}

function missingAnchor(): never {
  throw new DomainError("not_found", "No identifiable sent message was found for this caller and target thread.");
}

function pendingAnchor(): never {
  throw new DomainError("invalid_transition", "The sent message has no confirmed transcript position yet.", true);
}

function resolveSendAnchor(
  records: SendRecords,
  scope: RequestScope,
  threadId: string,
  sendId: string,
  owner: TrustedEnvironmentAuthorityGrant["policyIdentity"],
): SendAnchor {
  const queued = records.queue.findByMutationId(scope, threadId, sendId);
  const send = queued ?? records.creation.findByMutationId(scope, sendId);
  if (!send || send.applicationThreadId !== threadId) return missingAnchor();
  const senderId = owner.ownerKind === "thread" ? send.initiatingAgentThreadId : send.initiatingToolClientId;
  if (senderId !== owner.ownerId) return missingAnchor();
  let operationId = sendId;
  if ("state" in send) {
    if (send.inputOrigin?.kind === "agent_request" || send.inputOrigin?.kind === "agent_question_response") return missingAnchor();
    if (send.retryOfId !== null || queuedSendDisposition(send) === "aborted") return missingAnchor();
    if (send.state === "failed" && !records.queue.hasFailedSteerReceipt(scope, threadId, send.id)) return missingAnchor();
    if (send.state !== "accepted") return pendingAnchor();
    // A queue entry manually promoted to Steer is accepted under the promotion's operation ID.
    operationId = send.backendCorrelation === sendId ? sendId : send.steerOriginalOperationId ?? send.backendCorrelation ?? sendId;
  } else {
    if (send.creationKind !== "first_input" || send.forceResetAt !== null || send.phase === "aborted_unpersisted") return missingAnchor();
    if (send.phase !== "bound") return pendingAnchor();
  }
  const accepted = records.completions.find(scope, threadId, operationId);
  const deliveryOperationId = queued?.backendCorrelation ?? operationId;
  if (!accepted || (deliveryOperationId !== sendId && accepted.backendCorrelation !== deliveryOperationId)) return missingAnchor();
  return { operationId: accepted.operationId, deliveryOperationId, applicationTurnId: accepted.applicationTurnId };
}

export interface ThreadMessagesInput {
  readonly afterOperationId?: string;
  readonly cursor?: string;
  readonly pageSize?: number;
  readonly environmentAuthority: TrustedEnvironmentAuthorityGrant;
}

export type ThreadMessagesMessage =
  | {
      readonly role: "user";
      readonly text: BoundedText;
      readonly origin?: ThreadMessageOrigin;
      readonly automaticRetry?: true;
    }
  | {
      readonly role: "assistant";
      readonly text: BoundedText;
    };

export type ThreadMessagesActiveMessage = ThreadMessagesMessage & {
  readonly id: string;
};

export interface ThreadMessagesTurn {
  readonly id: string;
  readonly revision: number;
  readonly status: TerminalTurnStatus;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly forkable: boolean;
  readonly messages: readonly ThreadMessagesMessage[];
  readonly messagesTruncation?: {
    readonly truncated: true;
    readonly omittedCount: number;
    readonly reason: "entry_limit";
  };
}

export interface ThreadMessagesActiveTurn {
  readonly id: string;
  readonly status: "in_progress";
  readonly startedAt?: string;
  readonly messages: readonly ThreadMessagesActiveMessage[];
  readonly messagesTruncation?: {
    readonly truncated: true;
    readonly omittedCount: number;
    readonly reason: "entry_limit";
  };
}

export interface ThreadMessagesPage {
  /** Pages move from newest to oldest; turns inside one page are chronological. */
  readonly turns: readonly ThreadMessagesTurn[];
  readonly nextCursor: string | null;
  /** Present only on a fresh cursorless read. Null means no matching turn is active. */
  readonly activeTurn?: ThreadMessagesActiveTurn | null;
}

type RawMessage =
  | {
      readonly id: string;
      readonly role: "user";
      readonly text: string;
      readonly origin?: ThreadMessageOrigin;
      readonly automaticRetry?: true;
      readonly sourceTruncation?: TruncationInfo;
    }
  | {
      readonly id: string;
      readonly role: "assistant";
      readonly text: string;
      readonly sourceTruncation?: TruncationInfo;
    };

interface RawTurn {
  readonly id: string;
  readonly revision: number;
  readonly status: TerminalTurnStatus;
  readonly startedAt?: string;
  readonly completedAt?: string;
  readonly forkable: boolean;
  readonly messages: readonly RawMessage[];
  readonly omittedMessages: number;
}

interface RawActiveTurn {
  readonly id: string;
  readonly status: "in_progress";
  readonly startedAt?: string;
  readonly messages: readonly RawMessage[];
  readonly omittedMessages: number;
}

interface LiveBoundary {
  readonly turnId: string;
  readonly turnRevision: number;
}

interface MessagesCursorEntry {
  readonly tenantId: string;
  readonly principalId: string;
  readonly applicationThreadId: string;
  readonly sourceEnvironmentId: string;
  readonly targetEnvironmentIds: readonly string[];
  readonly continuationAuthorityDigest: string;
  readonly policyRevision: number;
  readonly projectionGeneration: string;
  readonly pageSize: number;
  readonly expiresAt: number;
  readonly liveThrough?: LiveBoundary;
  readonly backendCursor?: string;
  pending?: Promise<ThreadMessagesPage>;
}

function terminal(turn: ConversationTurn): turn is ConversationTurn & {
  readonly status: TerminalTurnStatus;
} {
  return turn.status !== "in_progress";
}

function utf8Prefix(value: string, maximumBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maximumBytes) return value;
  let retained = "";
  let retainedBytes = 0;
  for (const codePoint of value) {
    const codePointBytes = Buffer.byteLength(codePoint, "utf8");
    if (retainedBytes + codePointBytes > maximumBytes) break;
    retained += codePoint;
    retainedBytes += codePointBytes;
  }
  return retained;
}

function boundedText(message: RawMessage, maximumBytes: number): BoundedText {
  const currentBytes = Buffer.byteLength(message.text, "utf8");
  const text = utf8Prefix(message.text, maximumBytes);
  const retainedBytes = Buffer.byteLength(text, "utf8");
  if (retainedBytes === currentBytes && !message.sourceTruncation) {
    return { text };
  }
  return {
    text,
    truncation: {
      truncated: true,
      reason: message.sourceTruncation?.reason ?? "byte_limit",
      retainedBytes,
      ...(message.sourceTruncation?.originalBytes !== undefined
        ? { originalBytes: message.sourceTruncation.originalBytes }
        : message.sourceTruncation
          ? {}
          : { originalBytes: currentBytes }),
    },
  };
}

function projectMessage(
  message: RawMessage,
  maximumTextBytes: number,
): ThreadMessagesMessage {
  if (message.role === "assistant") {
    return {
      role: "assistant",
      text: boundedText(message, maximumTextBytes),
    };
  }
  return {
    role: "user",
    text: boundedText(message, maximumTextBytes),
    ...(message.origin ? { origin: message.origin } : {}),
    ...(message.automaticRetry ? { automaticRetry: true } : {}),
  };
}

/** Count original messages before applying the per-turn tool output limit. */
function rawMessages(item: ConversationItem): RawMessage[] {
  const originals = item.kind === "user_message" ? expandDeliveryBatch(item) : [item];
  return originals.map(rawMessage).filter((message): message is RawMessage => Boolean(message));
}

function rawMessage(item: ConversationItem): RawMessage | undefined {
  if (item.kind === "assistant_message") {
    return {
      id: item.id,
      role: "assistant",
      text: item.markdown.text,
    };
  }
  if (item.kind !== "user_message") return undefined;
  const textParts = item.content.flatMap((part) => {
    if (part.kind === "text") return [part.text.text];
    if (part.kind === "thread_reference_body") return [threadReferenceProviderParts(part.parts)];
    return [];
  });
  const omittedPart = item.content.find((part) => part.kind !== "text" && part.kind !== "thread_reference_body");
  if (textParts.length === 0 && !omittedPart) return undefined;
  const text = textParts.join("\n\n");
  const omission: TruncationInfo | undefined = omittedPart
    ? {
        truncated: true,
        retainedBytes: Buffer.byteLength(text, "utf8"),
        reason: omittedPart.kind === "image" ? "binary_omitted" : "entry_limit",
      }
    : undefined;
  // Preserve application-generated input attribution without exposing question
  // interaction envelopes. Ordinary message text already contains the answer.
  const origin =
    item.origin?.kind === "agent_message" || item.origin?.kind === "agent_result"
      ? item.origin
      : item.origin?.kind === "agent_request" || item.origin?.kind === "agent_question_response"
        ? { kind: item.origin.kind, sourceThreadId: item.origin.sourceThreadId, sourceThreadLabel: item.origin.sourceThreadLabel }
        : undefined;
  return {
    id: item.id,
    role: "user",
    text,
    ...(origin ? { origin } : {}),
    ...(item.origin?.kind === "automatic_retry" ? { automaticRetry: true } : {}),
    ...(omission ? { sourceTruncation: omission } : {}),
  };
}

function rawActiveTurn(
  turn: ConversationTurn & { readonly status: "in_progress" },
  itemsById: ProjectedConversationTimeline["itemsById"],
  orderedItemIds: readonly string[] = turn.orderedItemIds,
): RawActiveTurn {
  const allMessages = orderedItemIds
    .map((itemId) => itemsById[itemId])
    .filter(
      (item): item is ConversationItem =>
        Boolean(item) && item?.status === "completed",
    )
    .flatMap(rawMessages);
  const omittedMessages = Math.max(
    0,
    allMessages.length - MAXIMUM_MESSAGES_PER_TURN,
  );
  return {
    id: turn.id,
    status: "in_progress",
    ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
    messages: allMessages.slice(-MAXIMUM_MESSAGES_PER_TURN),
    omittedMessages,
  };
}

function rawTurn(
  turn: ConversationTurn & { readonly status: TerminalTurnStatus },
  itemsById:
    ProjectedConversationTimeline["itemsById"] | HistoryPage["itemsById"],
  forkable: boolean,
  itemIdsAfterSend?: readonly string[],
): RawTurn {
  const allMessages = (itemIdsAfterSend ?? turn.orderedItemIds)
    .map((itemId) => itemsById[itemId])
    .filter((item): item is ConversationItem => Boolean(item))
    .flatMap(rawMessages);
  const messages = itemIdsAfterSend === undefined
    ? allMessages.slice(0, MAXIMUM_MESSAGES_PER_TURN)
    : allMessages.slice(-MAXIMUM_MESSAGES_PER_TURN);
  return {
    id: turn.id,
    revision: conversationTurnSourceRevision(turn, itemsById),
    status: turn.status,
    ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
    ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
    forkable,
    messages,
    omittedMessages: allMessages.length - messages.length,
  };
}

function liveTurnForkable(turn: ConversationTurn, state: ConversationActorSnapshotState): boolean {
  const input = { branching: state.backendCapabilities.branching, sourceRunState: state.timeline.runState };
  return projectedThreadForkSourceCapability(input).selectedCompletedTurn.available &&
    projectedTurnForkCapability({ ...input, turn, itemsById: state.timeline.itemsById }).available;
}

function projectPage(
  turns: readonly RawTurn[],
  nextCursor: string | null,
  activeTurn: RawActiveTurn | null | undefined,
): ThreadMessagesPage {
  const messageCount =
    turns.reduce((sum, turn) => sum + turn.messages.length, 0) +
    (activeTurn?.messages.length ?? 0);
  let maximumTextBytes = Math.min(
    MAXIMUM_TOOL_MESSAGE_TEXT_PREVIEW_BYTES,
    messageCount === 0
      ? MAXIMUM_TOOL_MESSAGE_TEXT_PREVIEW_BYTES
      : Math.floor(TARGET_PAGE_TEXT_BUDGET_BYTES / messageCount),
  );
  const build = (): ThreadMessagesPage => {
    const page: ThreadMessagesPage = {
      turns: turns.map((turn) => ({
        id: turn.id,
        revision: turn.revision,
        status: turn.status,
        ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
        ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
        forkable: turn.forkable,
        messages: turn.messages.map((message) =>
          projectMessage(message, maximumTextBytes),
        ),
        ...(turn.omittedMessages > 0
          ? {
              messagesTruncation: {
                truncated: true as const,
                omittedCount: turn.omittedMessages,
                reason: "entry_limit" as const,
              },
            }
          : {}),
      })),
      nextCursor,
      ...(activeTurn === undefined
        ? {}
        : {
            activeTurn:
              activeTurn === null
                ? null
                : {
                    id: activeTurn.id,
                    status: activeTurn.status,
                    ...(activeTurn.startedAt
                      ? { startedAt: activeTurn.startedAt }
                      : {}),
                    messages: activeTurn.messages.map((message) => ({
                      id: message.id,
                      ...projectMessage(message, maximumTextBytes),
                    })),
                    ...(activeTurn.omittedMessages > 0
                      ? {
                          messagesTruncation: {
                            truncated: true as const,
                            omittedCount: activeTurn.omittedMessages,
                            reason: "entry_limit" as const,
                          },
                        }
                      : {}),
                  },
          }),
    };
    return page;
  };
  let page = build();
  while (
    serializedUtf8Bytes(page) > MAXIMUM_THREAD_MESSAGES_OUTPUT_BYTES &&
    maximumTextBytes > 0
  ) {
    maximumTextBytes = Math.floor(maximumTextBytes / 2);
    page = build();
  }
  if (serializedUtf8Bytes(page) > MAXIMUM_THREAD_MESSAGES_OUTPUT_BYTES) {
    throw new DomainError(
      "runtime_unavailable",
      "The bounded conversation transcript page could not be projected safely.",
    );
  }
  return page;
}

function pageAfterSend(
  turn: ConversationTurn,
  items: ProjectedConversationTimeline["itemsById"],
  forkable: boolean,
  operationId: string,
): ThreadMessagesPage | undefined {
  const anchorIds = turn.orderedItemIds.filter(id => {
    const item = items[id];
    return item?.kind === "user_message" && item.turnId === turn.id && item.deliveryOperationId === operationId;
  });
  if (anchorIds.length > 1) return missingAnchor();
  const anchorId = anchorIds[0];
  if (!anchorId || items[anchorId]!.status !== "completed") return undefined;
  const after = turn.orderedItemIds
    .slice(turn.orderedItemIds.indexOf(anchorId) + 1)
    .filter(id => items[id]?.turnId === turn.id && items[id]?.status === "completed");
  if (terminal(turn)) return projectPage([rawTurn(turn, items, forkable, after)], null, null);
  return projectPage([], null, rawActiveTurn({ ...turn, status: "in_progress" }, items, after));
}

/**
 * Read-only, backend-neutral transcript projection for agent control tools.
 *
 * This service borrows the actor's private history capture directly and never
 * publishes `history_prepend` (or any other browser/SSE event).
 */
export class ThreadMessagesService {
  readonly #inventory: ThreadApplicationInventoryReader;
  readonly #runtimes: Pick<ThreadRuntimeCoordinator, "acquire">;
  readonly #sendRecords: SendRecords;
  readonly #maximumCursors: number;
  readonly #cursorLifetimeMilliseconds: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, MessagesCursorEntry>();

  constructor(input: {
    readonly inventory: ThreadApplicationInventoryReader;
    readonly runtimes: Pick<ThreadRuntimeCoordinator, "acquire">;
    readonly sendRecords: SendRecords;
    readonly maximumCursors?: number;
    readonly cursorLifetimeMilliseconds?: number;
    readonly now?: () => number;
  }) {
    this.#sendRecords = input.sendRecords;
    this.#inventory = input.inventory;
    this.#runtimes = input.runtimes;
    this.#maximumCursors = input.maximumCursors ?? DEFAULT_MAXIMUM_CURSORS;
    this.#cursorLifetimeMilliseconds =
      input.cursorLifetimeMilliseconds ?? DEFAULT_CURSOR_LIFETIME_MILLISECONDS;
    this.#now = input.now ?? Date.now;
    if (
      !Number.isSafeInteger(this.#maximumCursors) ||
      this.#maximumCursors <= 0 ||
      !Number.isSafeInteger(this.#cursorLifetimeMilliseconds) ||
      this.#cursorLifetimeMilliseconds <= 0
    ) {
      throw new Error("thread_messages_configuration_invalid");
    }
  }

  async list(
    scope: RequestScope,
    applicationThreadId: string,
    input: ThreadMessagesInput,
  ): Promise<ThreadMessagesPage> {
    if (input.afterOperationId !== undefined && (input.cursor !== undefined || input.pageSize !== undefined)) {
      throw new DomainError("bad_request", "An operation-scoped transcript reads one turn. Omit cursor and pageSize.");
    }
    const pageSize = input.pageSize ?? DEFAULT_THREAD_MESSAGES_PAGE_SIZE;
    if (
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > MAXIMUM_THREAD_MESSAGES_PAGE_SIZE
    ) {
      throw new DomainError(
        "cursor_invalid",
        `Transcript page size must be between 1 and ${MAXIMUM_THREAD_MESSAGES_PAGE_SIZE}.`,
      );
    }
    const authorized = await this.#authorize(scope, applicationThreadId, input.environmentAuthority);
    if (input.afterOperationId !== undefined) {
      const anchor = resolveSendAnchor(
        this.#sendRecords, scope, applicationThreadId, input.afterOperationId,
        input.environmentAuthority.policyIdentity,
      );
      if (authorized.thread.backingState !== "bound") return pendingAnchor();
      const runtime = await this.#runtimes.acquire(scope, applicationThreadId);
      try {
        const result = await this.#captureAfterOperation(runtime.actor, scope, applicationThreadId, anchor);
        await this.#authorize(scope, applicationThreadId, input.environmentAuthority);
        return result;
      } finally {
        runtime.release();
      }
    }
    if (authorized.thread.backingState === "unbound") {
      if (input.cursor) this.#invalidCursor();
      return { turns: [], nextCursor: null, activeTurn: null };
    }

    this.#prune();
    const entry = input.cursor ? this.#entries.get(input.cursor) : undefined;
    if (
      input.cursor &&
      (!entry ||
        entry.expiresAt <= this.#now() ||
        entry.tenantId !== scope.tenantId ||
        entry.principalId !== scope.principalId ||
        entry.applicationThreadId !== applicationThreadId ||
        entry.sourceEnvironmentId !==
          input.environmentAuthority.defaults.environmentId ||
        entry.continuationAuthorityDigest !==
          environmentAuthorityContinuationDigest(
            input.environmentAuthority,
            THREAD_MESSAGES_TOOL,
          ) ||
        entry.policyRevision !==
          input.environmentAuthority.policyIdentity.revision ||
        entry.targetEnvironmentIds.length !==
          input.environmentAuthority.targetEnvironmentIds.length ||
        entry.targetEnvironmentIds.some(
          (environmentId, index) =>
            environmentId !==
            input.environmentAuthority.targetEnvironmentIds[index],
        ) ||
        entry.pageSize !== pageSize)
    ) {
      this.#invalidCursor();
    }
    if (entry?.pending) return entry.pending;

    const operation = this.#capture(
      scope,
      applicationThreadId,
      pageSize,
      entry,
      input.environmentAuthority,
    );
    if (entry) {
      entry.pending = operation;
      try {
        const result = await entry.pending;
        if (input.cursor && this.#entries.get(input.cursor) === entry) {
          this.#entries.delete(input.cursor);
        }
        return result;
      } catch (error) {
        entry.pending = undefined;
        throw error;
      }
    }
    return operation;
  }

  async #authorize(scope: RequestScope, applicationThreadId: string, authority: TrustedEnvironmentAuthorityGrant) {
    const authorized = await this.#inventory.getAuthorized(
      scope,
      applicationThreadId,
    );
    if (
      authorized.tenantId !== scope.tenantId ||
      authorized.ownerPrincipalId !== scope.principalId ||
      authorized.thread.id !== applicationThreadId
    ) {
      throw new Error("thread_messages_scope_mismatch");
    }
    requireAdmittedResource(authority, {
      kind: "thread",
      id: authorized.thread.id,
      environmentId: authorized.environment.id,
      workspaceId: authorized.workspace.id,
      projectId: authorized.workspace.projectId,
    });
    return authorized;
  }

  async #captureAfterOperation(
    actor: Awaited<ReturnType<ThreadRuntimeCoordinator["acquire"]>>["actor"],
    scope: RequestScope,
    threadId: string,
    anchor: SendAnchor,
  ): Promise<ThreadMessagesPage> {
    const state = await actor.captureSnapshotState();
    const { timeline } = state;
    let liveTurnId = anchor.applicationTurnId;
    if (liveTurnId === null) {
      // Before settlement only the attributed user item identifies the consuming turn.
      const matches = Object.values(timeline.itemsById).filter(item =>
        item.kind === "user_message" && item.deliveryOperationId === anchor.deliveryOperationId);
      if (matches.length > 1) return missingAnchor();
      liveTurnId = matches[0]?.turnId ?? null;
    }
    const live = liveTurnId === null ? undefined : timeline.turnsById[liveTurnId];
    if (live) {
      const page = pageAfterSend(live, timeline.itemsById, terminal(live) && liveTurnForkable(live, state), anchor.deliveryOperationId);
      if (page) return page;
    }

    // The turn can settle and leave the live window while acquiring the actor.
    // Its durable completion supplies the exact historical turn to look up.
    const settledId = anchor.applicationTurnId ??
      this.#sendRecords.completions.find(scope, threadId, anchor.operationId)?.applicationTurnId;
    if (!settledId) return pendingAnchor();
    if (!state.history?.operational) return missingAnchor();
    const located = await actor.locateTurn({ targetTurnId: settledId });
    if (located.status === "search_limit_reached") {
      throw new DomainError("runtime_unavailable", "The consuming turn is outside the history search limit.");
    }
    if (located.status !== "found") return missingAnchor();
    const turn = located.page.turnsById[settledId];
    if (!turn || !terminal(turn)) return missingAnchor();
    return pageAfterSend(turn, located.page.itemsById, located.page.forksByTurnId[settledId]?.available === true, anchor.deliveryOperationId) ?? missingAnchor();
  }

  async #capture(
    scope: RequestScope,
    applicationThreadId: string,
    pageSize: number,
    entry: MessagesCursorEntry | undefined,
    environmentAuthority: TrustedEnvironmentAuthorityGrant,
  ): Promise<ThreadMessagesPage> {
    const runtime = await this.#runtimes.acquire(scope, applicationThreadId);
    try {
      const state = await runtime.actor.captureSnapshotState();
      if (entry && state.timeline.generation !== entry.projectionGeneration) {
        this.#invalidCursor();
      }
      const generation = state.timeline.generation;
      const activeTurn = entry ? undefined : this.#activeTurn(state.timeline);
      const allLiveTurns = this.#liveTurns(state);
      let liveTurns = allLiveTurns;
      if (entry?.liveThrough) {
        const boundaryIndex = allLiveTurns.findIndex(
          (turn) => turn.id === entry.liveThrough!.turnId,
        );
        if (
          boundaryIndex < 0 ||
          allLiveTurns[boundaryIndex]!.revision !==
            entry.liveThrough.turnRevision
        ) {
          this.#invalidCursor();
        }
        liveTurns = allLiveTurns.slice(0, boundaryIndex + 1);
      } else if (entry) {
        liveTurns = [];
      }

      let selected: RawTurn[];
      let liveThrough: LiveBoundary | undefined;
      let backendCursor = entry
        ? entry.backendCursor
        : state.history?.operational
          ? state.history.previousCursor
          : undefined;
      if (liveTurns.length > pageSize) {
        const splitAt = liveTurns.length - pageSize;
        selected = liveTurns.slice(splitAt);
        const boundary = liveTurns[splitAt - 1]!;
        liveThrough = { turnId: boundary.id, turnRevision: boundary.revision };
      } else {
        selected = [...liveTurns];
        const visited = new Set<string>();
        let pages = 0;
        while (selected.length < pageSize && backendCursor) {
          pages += 1;
          if (
            pages > MAXIMUM_HISTORY_SCAN_PAGES ||
            visited.has(backendCursor)
          ) {
            throw new DomainError(
              "runtime_unavailable",
              "The backend transcript cursor did not make bounded forward progress.",
              true,
            );
          }
          visited.add(backendCursor);
          const missing = pageSize - selected.length;
          const capture = await runtime.actor.history({
            cursor: backendCursor,
            limit: missing,
          });
          if (capture.generation !== generation) this.#invalidCursor();
          if (capture.page.orderedTurnIds.length > missing) {
            throw new DomainError(
              "runtime_unavailable",
              "The backend returned more transcript turns than requested.",
            );
          }
          const older = this.#historyTurns(capture.page);
          selected = [...older, ...selected];
          const previousCursor = capture.page.previousCursor;
          if (
            previousCursor &&
            (previousCursor === backendCursor ||
              capture.page.orderedTurnIds.length === 0)
          ) {
            throw new DomainError(
              "runtime_unavailable",
              "The backend transcript cursor did not make forward progress.",
              true,
            );
          }
          backendCursor = previousCursor;
        }
      }

      await this.#authorize(scope, applicationThreadId, environmentAuthority);
      const nextCursor =
        liveThrough || backendCursor
          ? this.#register(scope, applicationThreadId, generation, pageSize, {
              environmentAuthority,
              ...(liveThrough ? { liveThrough } : {}),
              ...(backendCursor ? { backendCursor } : {}),
            })
          : null;
      return projectPage(selected, nextCursor, activeTurn);
    } finally {
      runtime.release();
    }
  }

  #activeTurn(timeline: ProjectedConversationTimeline): RawActiveTurn | null {
    if (!timeline.activeTurnId) return null;
    const turn = timeline.turnsById[timeline.activeTurnId];
    // A terminal turn can briefly remain referenced until the following
    // run-state event clears activeTurnId. In that atomic snapshot it belongs
    // only to settled history, so report no in-progress turn.
    if (!turn || turn.status !== "in_progress") return null;
    return rawActiveTurn(
      { ...turn, status: "in_progress" },
      timeline.itemsById,
    );
  }

  #liveTurns(state: ConversationActorSnapshotState): RawTurn[] {
    const { timeline } = state;
    return timeline.orderedTurnIds.flatMap((turnId: string) => {
      const turn = timeline.turnsById[turnId];
      if (!turn || !terminal(turn)) return [];
      return [rawTurn(turn, timeline.itemsById, liveTurnForkable(turn, state))];
    });
  }

  #historyTurns(page: HistoryPage): RawTurn[] {
    return page.orderedTurnIds.flatMap((turnId) => {
      const turn = page.turnsById[turnId];
      if (!turn || !terminal(turn)) return [];
      return [
        rawTurn(
          turn,
          page.itemsById,
          page.forksByTurnId[turnId]?.available === true,
        ),
      ];
    });
  }

  #register(
    scope: RequestScope,
    applicationThreadId: string,
    projectionGeneration: string,
    pageSize: number,
    continuation: Pick<MessagesCursorEntry, "liveThrough" | "backendCursor"> & {
      readonly environmentAuthority: TrustedEnvironmentAuthorityGrant;
    },
  ): string {
    this.#prune();
    while (this.#entries.size >= this.#maximumCursors) {
      const oldest = this.#entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.#entries.delete(oldest);
    }
    const token = `thread_messages_${randomUUID()}`;
    this.#entries.set(token, {
      tenantId: scope.tenantId,
      principalId: scope.principalId,
      applicationThreadId,
      sourceEnvironmentId:
        continuation.environmentAuthority.defaults.environmentId,
      targetEnvironmentIds: Object.freeze([
        ...continuation.environmentAuthority.targetEnvironmentIds,
      ]),
      continuationAuthorityDigest: environmentAuthorityContinuationDigest(
        continuation.environmentAuthority,
        THREAD_MESSAGES_TOOL,
      ),
      policyRevision: continuation.environmentAuthority.policyIdentity.revision,
      projectionGeneration,
      pageSize,
      expiresAt: this.#now() + this.#cursorLifetimeMilliseconds,
      ...(continuation.liveThrough
        ? { liveThrough: continuation.liveThrough }
        : {}),
      ...(continuation.backendCursor
        ? { backendCursor: continuation.backendCursor }
        : {}),
    });
    return token;
  }

  #prune(): void {
    const now = this.#now();
    for (const [token, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(token);
    }
  }

  #invalidCursor(): never {
    throw new DomainError(
      "cursor_invalid",
      "The conversation transcript cursor is stale or invalid.",
    );
  }
}
