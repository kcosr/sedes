import { randomUUID } from "node:crypto";
import { mutationIdSchema } from "../../shared/protocol/domain.js";
import type { SteerTarget } from "../../shared/protocol/conversation.js";
import {
  respondToQuestionResultSchema,
  type RespondToQuestionResult,
} from "../../shared/protocol/api.js";
import { boundDisplayText } from "../conversations/payload-policy.js";
import { projectQueuedInputSummaries } from "../conversations/queued-input-projection.js";
import {
  questionRequestsResultSchema,
  respondToQuestionRequestSchema,
  dismissQuestionRequestSchema,
  type NonblockingQuestionsPayload,
  type RespondToQuestionRequest,
  type DismissQuestionRequest,
  type QuestionRequest,
  type QuestionRequestsResult,
  type QuestionStatusesResult,
} from "../../shared/protocol/questions.js";
import type { QuestionRequestRepository } from "../db/repositories/question-request-repository.js";
import type {
  InventoryPrincipalStateRecord,
  InventoryRepository,
} from "../db/repositories/inventory-repository.js";
import type { QueuedInputRepository } from "../db/repositories/queued-input-repository.js";
import type { QueuedInputDispatcher } from "../conversations/queued-input-dispatcher.js";
import type { QueuedInputConversationGateway } from "../conversations/queued-input-conversation-gateway.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { DomainError } from "./errors.js";

/** Principal-owned nonblocking questions. Resolution and ordinary input admission
 * share a transaction; replies never read or modify the browser composer. */
export class QuestionRequestService {
  constructor(
    readonly input: {
      repository: QuestionRequestRepository;
      inventory: InventoryRepository;
      queue: QueuedInputRepository;
      gateway: Pick<QueuedInputConversationGateway, "withConversation">;
      dispatch: Pick<QueuedInputDispatcher, "dispatchAdmitted">;
      publish(
        scope: RequestScope,
        threadId: string,
        result: QuestionRequestsResult,
        changedInventory?: InventoryPrincipalStateRecord,
      ): void;
      onAdmitted?(scope: RequestScope, request: QuestionRequest, turnId: string): void;
      onOpened(scope: RequestScope, request: QuestionRequest): void;
    },
  ) {
    if (
      input.repository.database !== input.queue.database ||
      input.queue.database !== input.inventory.database
    ) {
      throw new Error("question_request_database_mismatch");
    }
  }

  list(scope: RequestScope, threadId: string): QuestionRequestsResult {
    return questionRequestsResultSchema.parse(
      this.input.repository.list(scope, threadId),
    );
  }

  statuses(scope: RequestScope, threadId: string, sourceItemIds: string[]): QuestionStatusesResult {
    return this.input.repository.statuses(scope, threadId, sourceItemIds);
  }

  remember(scope: RequestScope, threadId: string, sourceItemId: string): void {
    this.input.repository.remember(scope, threadId, sourceItemId, Date.now());
  }

  observe(
    scope: RequestScope,
    threadId: string,
    sourceItemId: string,
    payload: NonblockingQuestionsPayload,
    turnId?: string,
  ): void {
    const now = Date.now();
    const admitted = this.input.repository.database.transaction(() => {
      const request = this.input.repository.admit(scope, threadId, sourceItemId, payload, now);
      if (!request) return undefined;
      if (turnId !== undefined) this.input.onAdmitted?.(scope, request, turnId);
      const changedInventory = this.input.inventory.wakeForUserRequest(scope, threadId, now);
      return { request, changedInventory };
    })();
    if (!admitted) return;
    this.#publish(scope, threadId, admitted.changedInventory);
    try {
      this.input.onOpened(scope, admitted.request);
    } catch {
      // Notification delivery never changes admission.
    }
  }

  dismiss(
    scope: RequestScope,
    threadId: string,
    id: string,
    input: DismissQuestionRequest,
  ): QuestionRequestsResult {
    const { revision } = dismissQuestionRequestSchema.parse(input);
    const pending = this.input.repository.get(scope, threadId, id);
    if (
      pending &&
      !this.input.repository.dismiss(scope, threadId, id, revision)
    ) {
      throw new DomainError(
        "conflict",
        "This question changed. Refresh and try again.",
      );
    }
    return this.#publish(scope, threadId);
  }

  respond(
    scope: RequestScope,
    threadId: string,
    id: string,
    input: RespondToQuestionRequest,
  ): Promise<RespondToQuestionResult> {
    return this.#respond(scope, threadId, id, input);
  }

  respondForAgent(
    scope: RequestScope,
    threadId: string,
    id: string,
    input: RespondToQuestionRequest,
    coordinatorThreadId: string,
    assertAuthority: () => void,
    mutationId: string,
  ): Promise<RespondToQuestionResult> {
    return this.#respond(scope, threadId, id, input, { coordinatorThreadId, assertAuthority, mutationId });
  }

  async #respond(
    scope: RequestScope,
    threadId: string,
    id: string,
    input: RespondToQuestionRequest,
    agent?: { coordinatorThreadId: string; assertAuthority: () => void; mutationId: string },
  ): Promise<RespondToQuestionResult> {
    const { revision, answers } = respondToQuestionRequestSchema.parse(input);
    const orderedAnswers = [...answers].sort(
      (a, b) => a.questionIndex - b.questionIndex,
    );
    const mutationId = agent ? mutationIdSchema.parse(agent.mutationId) : `question:${id}:${revision}`;
    const validateAdmission = (
      inventory = this.input.inventory.getThread(scope, threadId),
    ) => {
      agent?.assertAuthority();
      const request = this.input.repository.get(scope, threadId, id);
      if (!request || request.revision !== revision) {
        throw new DomainError("conflict", "This question is no longer open.");
      }
      const resolvedAnswers = orderedAnswers.map(
        ({ questionIndex, answer }) => {
          const question = request.questions.find(
            ({ index }) => index === questionIndex,
          );
          if (!question) {
            throw new DomainError(
              "conflict",
              "This question is no longer open.",
            );
          }
          return { questionIndex, question: question.title, answer };
        },
      );
      const response = {
        requestId: request.id,
        sourceItemId: request.sourceItemId,
        answers: resolvedAnswers,
      };
      const inputOrigin = agent
        ? {
            kind: "agent_question_response" as const,
            ...response,
            revision,
            sourceThreadId: agent.coordinatorThreadId,
            sourceThreadLabel: boundDisplayText(this.input.inventory.getThread(scope, agent.coordinatorThreadId).thread.title),
          }
        : { kind: "question_response" as const, ...response };
      const header = inputOrigin.kind === "agent_question_response"
        ? `Agent answer from ${inputOrigin.sourceThreadLabel.text} [sourceThreadId=${inputOrigin.sourceThreadId}]:\n`
        : "User responded to a question:\n";
      const text = header +
        resolvedAnswers
          .map(
            ({ question, answer }) =>
              `Question: ${question}\nAnswer: ${answer}`,
          )
          .join("\n\n");
      // Match the durable queued_inputs.text UTF-8 byte constraint, including
      // authoritative question titles and the response labels.
      if (Buffer.byteLength(text, "utf8") > 64 * 1_024) {
        throw new DomainError(
          "invalid_transition",
          "The combined reply is too large. Send fewer answers at a time.",
        );
      }
      if (
        inventory.thread.availability !== "available" ||
        inventory.inventory.inventoryState === "archived" ||
        inventory.inventory.inventoryState === "snoozed"
      ) {
        throw new DomainError(
          "invalid_transition",
          "The thread must be available and active to send a response.",
        );
      }
      return { text, inputOrigin };
    };
    // Resolve against the same backend-neutral steerability predicate as normal
    // composer delivery. Acquisition never changes the durable admission boundary.
    let plan: {
      resolvedDeliveryMode: "submit" | "queue" | "steer";
      resolvedSteerTarget?: SteerTarget;
    } = { resolvedDeliveryMode: "queue" };
    if (!this.input.queue.findByMutationId(scope, threadId, mutationId)) {
      // Reject invalid input before attaching a runtime. The transaction below
      // repeats these checks after the asynchronous delivery planning boundary.
      validateAdmission();
      try {
        await this.input.gateway.withConversation(
          scope,
          threadId,
          async (conversation) => {
            const target = await conversation.steerTarget?.();
            if (target) {
              plan = {
                resolvedDeliveryMode: "steer",
                resolvedSteerTarget: target,
              };
            } else if (conversation.authoritativelySettled) {
              plan = { resolvedDeliveryMode: "submit" };
            }
          },
        );
      } catch {
        // Durable queue recovery can retry a temporarily unavailable runtime.
      }
    }
    const { item: admitted, replayed } = this.input.repository.database.transaction(() => {
      const inventory = this.input.inventory.getThread(scope, threadId);
      const replay = this.input.queue.findByMutationId(
        scope,
        threadId,
        mutationId,
      );
      if (replay) {
        const origin = replay.inputOrigin;
        if (
          (origin?.kind !== "question_response" && origin?.kind !== "agent_question_response") ||
          origin.requestId !== id ||
          (origin.kind === "agent_question_response"
            ? origin.sourceThreadId !== agent?.coordinatorThreadId || origin.revision !== revision
            : agent !== undefined) ||
          JSON.stringify(
            origin.answers.map(({ questionIndex, answer }) => ({
              questionIndex,
              answer,
            })),
          ) !== JSON.stringify(orderedAnswers)
        ) {
          throw new DomainError(
            "conflict",
            "This question already has a different response.",
          );
        }
        return { item: replay, replayed: true };
      }
      const { text, inputOrigin } = validateAdmission(inventory);
      if (
        plan.resolvedDeliveryMode === "steer" &&
        this.input.queue.hasSteerBlockingInput(scope, threadId)
      ) {
        plan = { resolvedDeliveryMode: "queue" };
      }
      const queued = this.input.queue.enqueue(scope, threadId, {
        mutationId,
        text,
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          ...plan,
          expectedThreadRevision: inventory.thread.revision,
          ...(inputOrigin.kind === "agent_question_response"
            ? {
                kind: "agent_control" as const,
                inputOrigin,
                initiatingAgentThreadId: inputOrigin.sourceThreadId,
                completionCallback: { id: randomUUID(), callerThreadId: inputOrigin.sourceThreadId },
              }
            : { kind: "question_response" as const, inputOrigin }),
        },
        now: Date.now(),
      });
      if (
        !this.input.repository.resolveAnswers(
          scope,
          threadId,
          id,
          revision,
          orderedAnswers.map(({ questionIndex }) => questionIndex),
        )
      ) {
        throw new DomainError("conflict", "This question is no longer open.");
      }
      return queued;
    })();
    // An agent replay reads only the durable receipt. It cannot wake another turn.
    const replayOnly = agent !== undefined && replayed;
    const snapshot = replayOnly ? this.list(scope, threadId) : this.#publish(scope, threadId);
    // Capture the authoritative admission before asynchronous dispatch can change
    // its state. Replayed terminal inputs must not reappear as pending in clients.
    const queuedInput =
      projectQueuedInputSummaries(this.input.queue.listActive(scope, threadId)).find(
        (item) => item.id === admitted.id,
      ) ?? null;
    const result = respondToQuestionResultSchema.parse({
      ...snapshot,
      deliveryOperationId:
        queuedInput?.deliveryOperationId ??
        admitted.reconciliationToken ??
        admitted.mutationId,
      queuedInput,
      deliveryState:
        queuedInput !== null
          ? "pending"
          : admitted.state === "accepted"
            ? "accepted"
            : admitted.state === "failed"
              ? "failed"
              : "cancelled",
    });
    // Input admission is already authoritative. Dispatch failure is handled by
    // queue recovery and cannot turn an accepted response into an HTTP failure.
    if (!replayOnly) {
      void this.input.dispatch
        .dispatchAdmitted(scope, threadId)
        .catch(() => undefined);
    }
    return result;
  }

  #publish(
    scope: RequestScope,
    threadId: string,
    changedInventory?: InventoryPrincipalStateRecord,
  ): QuestionRequestsResult {
    const result = this.list(scope, threadId);
    try {
      this.input.publish(scope, threadId, result, changedInventory);
    } catch {
      // Reconnect reloads durable state.
    }
    return result;
  }
}
