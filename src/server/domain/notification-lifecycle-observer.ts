import type { LiveTurnSummary } from "./turn-summary-service.js";
import type { ClientOrigin } from "../../shared/protocol/thread-input.js";
import { earlyReplyAnnouncement } from "../../shared/protocol/early-reply.js";
import { progressNotificationKey, turnNotificationKey } from "./notification-identity.js";
import type { ClassifiedAssistantResult } from "../../shared/protocol/completion-result.js";
import type { NotificationEventPayload } from "../../shared/protocol/notification.js";
import type { BackendInteraction } from "../../shared/protocol/conversation.js";
import type {
  InventoryPrincipalStateRecord,
  InventoryRepository,
} from "../db/repositories/inventory-repository.js";
import type { SubmissionCompletionObservationRecord } from "../db/repositories/submission-completion-repository.js";
import { SubmissionCompletionRepository } from "../db/repositories/submission-completion-repository.js";
import type { LiveProgressObserver } from "../conversations/conversation-actor-manager.js";
import type { ResponseVoiceFreshness } from "../conversations/response-voice-freshness.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { AutomationRunLifecycleObserver } from "./automation-service.js";

/** Passive, post-commit consumers of Sedes-owned lifecycle state. */
export class NotificationLifecycleObserver<Publication = void> {
  constructor(
    readonly inventory: InventoryRepository,
    readonly emit: (
      scope: RequestScope,
      payload: NotificationEventPayload,
      eventKey: string,
      provenance: "live" | "recovered",
      assistantResult?: ClassifiedAssistantResult,
      recognitionThreadId?: string | null,
      subscriberWatermark?: number,
      responseVoice?: ResponseVoiceFreshness,
      correlations?: readonly string[],
      expectedGeneration?: number,
      origin?: ClientOrigin|null,
    ) => Publication,
  ) {}

  progress(scope: RequestScope, threadId: string, input: Parameters<LiveProgressObserver>[2]): Publication | undefined {
    try {
      const submissions = new SubmissionCompletionRepository(this.inventory.database);
      if (!input.text.text.trim() || !submissions.hasActiveAcceptedCorrelation(scope, threadId, input.backendCorrelations)) return;
      let responseVoice = input.responseVoice;
      if (input.phase === "provisional" && responseVoice && responseVoice.progressParkRevision === undefined) {
        try {
          const revision = submissions.rootSubmitParkRevision(scope, threadId, input.backendCorrelations);
          if (revision !== undefined) responseVoice = {...responseVoice, progressParkRevision: revision};
        } catch { /* Missing voice evidence cannot suppress the independent progress script. */ }
      }
      const context = this.#context(scope, threadId);
      return this.emit(scope, {
        event: input.phase === "partial" ? "turn.partial" : "turn.progress",
        occurredAt: new Date().toISOString(), title: input.phase === "partial" ? "Partial answer" : earlyReplyAnnouncement("turn.progress"),
        message: context.thread.title, ...context, turn: { id: input.applicationTurnId },
        progress: { phase: input.phase, itemId: input.applicationItemId, ...input.text },
      }, progressNotificationKey(threadId, input.applicationTurnId, input.applicationItemId), "live",
      undefined, undefined, undefined, responseVoice, input.backendCorrelations);
    } catch { /* Passive progress cannot affect provider work. */ }
  }

  interactionOpened(
    scope: RequestScope,
    interaction: BackendInteraction,
  ): void {
    try {
      const context = this.#context(scope, interaction.threadId);
      const approval =
        interaction.kind === "decision" || interaction.kind === "confirmation";
      this.emit(
        scope,
        {
          event: approval ? "approval.requested" : "input.requested",
          occurredAt: interaction.openedAt,
          title: approval ? "Approval requested" : "Input requested",
          message: context.thread.title,
          ...context,
          interaction: { id: interaction.id, kind: interaction.kind },
        },
        JSON.stringify(["interaction", interaction.threadId, interaction.id]),
        "live",
      );
    } catch {
      // Never export prompt contents, or affect the pending interaction.
    }
  }

  questionOpened(
    scope: RequestScope,
    request: {
      readonly id: string;
      readonly threadId: string;
      readonly questionCount: number;
      readonly createdAt: string;
    },
  ): void {
    try {
      const context = this.#context(scope, request.threadId);
      this.emit(
        scope,
        {
          event: "question.requested",
          occurredAt: request.createdAt,
          title: "Nonblocking questions",
          message: context.thread.title,
          ...context,
          question: { id: request.id, questionCount: request.questionCount },
        },
        JSON.stringify(["question", request.threadId, request.id]),
        "live",
      );
    } catch {
      // Passive notifications never export question contents or affect the inbox.
    }
  }

  completion(
    scope: RequestScope,
    observation: SubmissionCompletionObservationRecord,
    provenance: "live" | "recovered",
    subscriberWatermark?: number,
    responseVoice?: ResponseVoiceFreshness,
    correlations?: readonly string[],
  ): Publication | undefined {
    if (
      observation.tenantId !== scope.tenantId ||
      observation.ownerPrincipalId !== scope.principalId ||
      observation.applicationTurnId === null ||
      observation.completionOutcome === null ||
      observation.assistantResult === null ||
      observation.completionObservedAt === null
    )
      return;
    try {
      return this.emit(
        scope,
        this.terminalEvent(scope, observation.applicationThreadId, observation.applicationTurnId,
          observation.completionOutcome, observation.completionObservedAt),
        turnNotificationKey(observation.applicationThreadId, observation.applicationTurnId),
        provenance,
        observation.classifiedResult ?? undefined,
        undefined,
        subscriberWatermark,
        responseVoice,
        correlations,
      );
    } catch {
      // Notifications are best effort and must never disrupt conversation work.
    }
  }

  terminalEvent(scope: RequestScope, threadId: string, turnId: string,
    outcome: "completed" | "failed" | "interrupted", observedAt: number): NotificationEventPayload {
    const context = this.#context(scope, threadId);
    return {
      event: `turn.${outcome}`,
      occurredAt: new Date(observedAt).toISOString(),
      title: outcome === "completed" ? earlyReplyAnnouncement("turn.completed")
        : outcome === "failed" ? "Agent turn failed" : "Agent turn interrupted",
      message: context.thread.title,
      ...context,
      turn: { id: turnId, outcome },
    };
  }

  summaryPublished(scope: RequestScope, summary: LiveTurnSummary): Publication | undefined {
    try {
      const context = this.#context(scope, summary.threadId);
      return this.emit(scope, {event:"turn.summary_published", occurredAt:new Date().toISOString(),
        title: summary.decisionKind === "use_original" ? "Reply ready" : "Summary ready", message:context.thread.title, ...context, turn:{id:summary.turnId}, summaryText:summary.summaryText},
        JSON.stringify(["turn.summary_published",summary.deliveryId,summary.revision]), "live", undefined, undefined,
        undefined, {userInputRevision:summary.userInputRevision ?? 0,superseded:!summary.voiceCurrent}, undefined, summary.dispatchGeneration, summary.sourceOrigin);
    } catch { /* The durable overlay is independent of device delivery. */ }
  }

  deadlineWake(
    scope: RequestScope,
    state: InventoryPrincipalStateRecord,
  ): void {
    if (
      state.tenantId !== scope.tenantId ||
      state.principalId !== scope.principalId ||
      state.wakeReason !== "deadline" ||
      state.wokeAt === null
    )
      return;
    try {
      const context = this.#context(scope, state.threadId);
      this.emit(
        scope,
        {
          event: "thread.woke",
          occurredAt: new Date(state.wokeAt).toISOString(),
          title: "Snoozed thread woke",
          message: state.wakeReminderText ?? context.thread.title,
          ...context,
          wake: {
            reason: "deadline",
            ...(state.wakeReminderText === null
              ? {}
              : { reminderText: state.wakeReminderText }),
          },
        },
        JSON.stringify([
          "wake",
          state.threadId,
          state.wokeAt,
          state.inventoryRevision,
        ]),
        "live",
      );
    } catch {
      // A failed observer never prevents the inventory transition/publication.
    }
  }

  automation(
    scope: RequestScope,
    input: Parameters<AutomationRunLifecycleObserver>[1],
  ): void {
    const { event, run, definition } = input;
    if (
      run.tenantId !== scope.tenantId ||
      run.ownerPrincipalId !== scope.principalId ||
      definition.tenantId !== scope.tenantId ||
      definition.ownerPrincipalId !== scope.principalId ||
      definition.id !== run.automationId
    )
      return;
    // Automation run completion currently means backend acceptance. acceptedAt
    // is queue admission (and is null for immediate first-input acceptance).
    const occurredAt = run.finishedAt;
    if (occurredAt === null) return;
    try {
      const context = this.#context(
        scope,
        run.childThreadId ?? run.anchorThreadId,
      );
      this.emit(
        scope,
        {
          event,
          occurredAt: new Date(occurredAt).toISOString(),
          title:
            event === "automation.started"
              ? "Automation started"
              : "Automation failed",
          message: definition.name,
          ...context,
          automation: {
            id: definition.id,
            name: definition.name,
            runId: run.id,
            trigger: run.occurrenceKind,
            ...(event === "automation.failed"
              ? {
                  stage:
                    run.precheckStatus === "failed" ? "precheck" : "dispatch",
                  // Raw provider diagnostics and precheck output are deliberately
                  // excluded from the script payload.
                  diagnostic:
                    run.precheckStatus === "failed"
                      ? "Automation pre-check failed."
                      : "Automation could not start.",
                }
              : {}),
          },
        },
        JSON.stringify(["automation", run.id, event]),
        "live",
        undefined,
        run.childThreadId,
      );
    } catch {
      // Passive script failures have no effect on automation state.
    }
  }

  #context(scope: RequestScope, threadId: string) {
    const { thread } = this.inventory.getThread(scope, threadId);
    const workspace = this.inventory.getWorkspace(scope, thread.workspaceId);
    return {
      thread: { id: thread.id, title: thread.title },
      workspace: { id: workspace.id, name: workspace.displayName },
    };
  }
}
