import { createHash } from "node:crypto";
import type { NotificationEventPayload } from "../../shared/protocol/notification.js";
import type {
  NotifyTurnResult,
  ThreadNotificationOrigin,
} from "../../shared/protocol/thread-notifications.js";
import type { ClientOrigin } from "../../shared/protocol/thread-input.js";
import type {
  ConversationLifecycleService,
  FirstSendResult,
} from "../conversations/conversation-lifecycle-service.js";
import { recordProviderReplyDiagnostic } from "../conversations/provider-started-reply.js";
import { boundDisplayText } from "../conversations/payload-policy.js";
import type { SummarySourceTurn } from "../conversations/turn-summary-source.js";
import type { RecipientInputReplay, ThreadMutationGateway } from "../conversations/thread-mutation-gateway.js";
import type { InventoryRepository } from "../db/repositories/inventory-repository.js";
import type {
  NotificationDispatchSettings,
  NotificationRepository,
} from "../db/repositories/notification-repository.js";
import type { QueuedInputRepository } from "../db/repositories/queued-input-repository.js";
import { prepareCached } from "../db/prepared-statements.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { TurnSummaryService } from "./turn-summary-service.js";
import type { ProviderReplyRouting } from "./notification-service.js";
import { DomainError } from "./errors.js";

function deliveryIdentity(kind: "manual" | "automatic", key: string): string {
  const hex = createHash("sha256")
    .update(JSON.stringify(["thread_notification", kind, key]))
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "a" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

function excerpt(
  value: string | null,
  alreadyTruncated: boolean,
  budget: number,
) {
  if (value === null) return null;
  if (Buffer.byteLength(JSON.stringify(value)) <= budget)
    return { text: value, truncated: alreadyTruncated };
  // Account for JSON escaping as well as Unicode without splitting a code point.
  const characters = Array.from(value);
  let low = 0,
    high = characters.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (
      Buffer.byteLength(
        JSON.stringify(characters.slice(0, mid).join("") + "…"),
      ) <= budget
    )
      low = mid;
    else high = mid - 1;
  }
  return { text: characters.slice(0, low).join("") + "…", truncated: true };
}

export function notificationInputText(
  origin: ThreadNotificationOrigin,
  event: NotificationEventPayload,
  source?: SummarySourceTurn,
) {
  const payload = {
    deliveryId: origin.deliveryId,
    event: origin.event,
    sourceThreadId: origin.sourceThreadId,
    sourceThreadTitle: excerpt(
      origin.sourceThreadLabel.text,
      !!origin.sourceThreadLabel.truncation,
      2048,
    )?.text,
    turnId: origin.sourceTurnId,
    acceptsSummary: !!source,
    ...(source
      ? {
          outcome: source.outcome,
          userMessage: excerpt(source.userText, source.userTruncated, 12_000),
          reply: excerpt(source.replyText, source.replyTruncated, 40_000),
          ...(source.failureMessage !== null
            ? { failure: excerpt(source.failureMessage, false, 6500) }
            : {}),
        }
      : {}),
    ...(event.progress
      ? {
          progress: {
            phase: event.progress.phase,
            itemId: event.progress.itemId,
            ...excerpt(
              event.progress.text,
              !!event.progress.truncation,
              40_000,
            ),
          },
        }
      : {}),
    ...(event.wake
      ? {
          wake: {
            reason: event.wake.reason,
            reminder: excerpt(event.wake.reminderText ?? null, false, 12_000),
          },
        }
      : {}),
    ...(event.automation
      ? {
          automation: {
            ...event.automation,
            name: excerpt(event.automation.name, false, 4096)?.text,
          },
        }
      : {}),
    interaction: event.interaction,
    question: event.question,
  };
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text) > 65_536)
    throw new DomainError(
      "bad_request",
      "Notification exceeds the recipient input limit.",
    );
  return text;
}

/** Abort the recipient transaction when a once-eligible source loses its authority. */
class ProviderReplyRevoked extends Error {}

function abortedFirstSend(): DomainError {
  return new DomainError(
    "invalid_transition",
    "The recipient’s first input was not sent.",
  );
}

export class ThreadNotificationRouter {
  constructor(
    private readonly input: {
      notifications: NotificationRepository;
      inventory: InventoryRepository;
      queue: QueuedInputRepository;
      lifecycle: Pick<
        ConversationLifecycleService,
        "startNotificationFirstSend" | "notificationFirstSendRecovery"
      >;
      mutations: Pick<ThreadMutationGateway, "admitRecipientInput">;
      summaries: Pick<
        TurnSummaryService,
        "readSource" | "recordDelivery" | "existingDelivery"
      >;
    },
  ) {}

  async manual(
    scope: RequestScope,
    sourceThreadId: string,
    turnId: string,
    mutationId: string,
    expectedRecipientThreadId: string,
  ): Promise<NotifyTurnResult> {
    const { thread } = this.input.inventory.getThread(scope, sourceThreadId);
    const deliveryId = deliveryIdentity("manual", mutationId);
    const replay = this.replayExisting(
      scope,
      deliveryId,
      sourceThreadId,
      turnId,
      expectedRecipientThreadId,
    );
    if (replay) return replay;
    const dispatch = this.input.notifications.readDispatch(scope);
    if (
      this.destination(dispatch, sourceThreadId) !== expectedRecipientThreadId
    )
      throw new DomainError(
        "conflict",
        "The notification recipient changed. Refresh before sending.",
      );
    const source = await this.input.summaries.readSource(
      scope,
      sourceThreadId,
      turnId,
    );
    return this.admit(
      scope,
      {
        event: `turn.${source.outcome}`,
        title: "Turn notification",
        message: thread.title,
        occurredAt: new Date().toISOString(),
        thread: { id: thread.id, title: thread.title },
        turn: { id: turnId, outcome: source.outcome },
      },
      dispatch,
      deliveryId,
      false,
      source,
      null,
      null,
    );
  }

  async automatic(
    scope: RequestScope,
    event: NotificationEventPayload,
    eventKey: string,
    dispatch: NotificationDispatchSettings,
    revision: number | null,
    sourceOrigin: ClientOrigin | null,
    providerReply?: ProviderReplyRouting,
  ): Promise<void> {
    if (!event.thread || event.event === "turn.summary_published") return;
    const deliveryId = deliveryIdentity("automatic", eventKey);
    const replay = this.replayExisting(scope, deliveryId, event.thread.id, event.turn?.id);
    if (replay) {
      await replay;
      return;
    }
    if (event.thread.id === dispatch.settings.recipientThreadId) return;
    const source = event.turn?.outcome
      ? await this.input.summaries.readSource(
          scope,
          event.thread.id,
          event.turn.id,
        )
      : undefined;
    if (source && source.outcome !== event.turn?.outcome) return;
    if (providerReply && (!source?.replyText?.trim() ||
        source.replyText !== providerReply.expectedSource.replyText ||
        source.sourceDigest !== providerReply.expectedSource.sourceDigest)) {
      recordProviderReplyDiagnostic(event.thread.id, event.turn!.id, "source_changed");
      return;
    }
    try {
      await this.admit(scope, event, dispatch, deliveryId, true, source, revision, sourceOrigin, providerReply);
    } catch (error) {
      if (!(error instanceof ProviderReplyRevoked)) throw error;
      recordProviderReplyDiagnostic(event.thread.id, event.turn!.id, "admission_revoked");
    }
  }

  private destination(
    dispatch: NotificationDispatchSettings,
    sourceThreadId: string,
  ) {
    const id = dispatch.settings.recipientThreadId;
    if (!id)
      throw new DomainError(
        "invalid_transition",
        "Choose a recipient thread in Notifications.",
      );
    if (id === sourceThreadId)
      throw new DomainError(
        "invalid_transition",
        "A thread cannot notify itself.",
      );
    return id;
  }

  private replayExisting(
    scope: RequestScope,
    deliveryId: string,
    sourceThreadId: string,
    turnId?: string,
    expectedRecipientThreadId?: string,
  ): NotifyTurnResult | Promise<NotifyTurnResult> | undefined {
    const replay = this.readReplay(scope, deliveryId, sourceThreadId, turnId, expectedRecipientThreadId);
    if (!replay) return;
    if ("result" in replay) return replay.result;
    return this.input.mutations.admitRecipientInput(scope, replay.recipientThreadId, {
      replayOnly: true,
      replay: () => this.readReplay(scope, deliveryId, sourceThreadId, turnId, replay.recipientThreadId),
    });
  }

  private readReplay(
    scope: RequestScope,
    deliveryId: string,
    sourceThreadId: string,
    turnId?: string,
    expectedRecipientThreadId?: string,
  ): (RecipientInputReplay<NotifyTurnResult> & { recipientThreadId: string }) | undefined {
    const receipt = this.input.summaries.existingDelivery(scope, deliveryId);
    if (!receipt) return;
    if (
      receipt.sourceThreadId !== sourceThreadId ||
      receipt.sourceTurnId !== turnId ||
      (expectedRecipientThreadId !== undefined &&
        expectedRecipientThreadId !== receipt.recipientThreadId)
    )
      throw new DomainError(
        "conflict",
        "The notification mutation was used for another turn or recipient.",
      );
    if (receipt.firstSendDisposition === "aborted") throw abortedFirstSend();
    if (receipt.firstSendDisposition === "force_reset")
      throw new DomainError(
        "invalid_transition",
        "The recipient’s first input was withdrawn by force reset.",
      );
    const result = {
      deliveryId,
      recipientThreadId: receipt.recipientThreadId,
      deliveryMode: receipt.deliveryMode,
    };
    const recovery = this.input.lifecycle.notificationFirstSendRecovery(
      scope,
      receipt.recipientThreadId,
      deliveryId,
    );
    if (recovery) {
      return {
        recipientThreadId: receipt.recipientThreadId,
        resumeFirstSend: async () => this.firstSendResult(await recovery(), result),
      };
    }
    return {recipientThreadId: receipt.recipientThreadId, result};
  }

  private firstSendResult(
    settled: FirstSendResult,
    result: NotifyTurnResult,
  ): NotifyTurnResult {
    if (settled.status === "aborted") throw abortedFirstSend();
    if (settled.status === "recovery_required") {
      throw new DomainError(
        "operation_outcome_uncertain",
        "Sedes could not confirm the recipient’s first input. Resolve recovery on the recipient thread.",
        settled.retryable,
      );
    }
    return result;
  }

  private async admit(
    scope: RequestScope,
    event: NotificationEventPayload,
    dispatch: NotificationDispatchSettings,
    deliveryId: string,
    automatic: boolean,
    source: SummarySourceTurn | undefined,
    userInputRevision: number | null,
    sourceOrigin: ClientOrigin | null,
    providerReply?: ProviderReplyRouting,
  ): Promise<NotifyTurnResult> {
    const thread = event.thread!;
    const recipientThreadId = this.destination(dispatch, thread.id);
    const inputOrigin: ThreadNotificationOrigin = {
      kind: "thread_notification",
      deliveryId,
      sourceThreadId: thread.id,
      sourceThreadLabel: boundDisplayText(thread.title),
      sourceTurnId: event.turn?.id,
      event: event.event,
      automatic,
      allowRecipientVoice: automatic && dispatch.settings.allowRecipientVoice,
    };
    const text = notificationInputText(inputOrigin, event, source);
    const record = (
      deliveryMode: NotifyTurnResult["deliveryMode"],
    ): NotifyTurnResult => {
      const current = this.input.notifications.readDispatch(scope);
      if (
        automatic
          ? current.generation !== dispatch.generation
          : current.settings.recipientThreadId !== recipientThreadId
      )
        throw new DomainError(
          "conflict",
          "The notification destination or dispatch policy changed.",
        );
      if (providerReply && !providerReply.canRoute("admission")) throw new ProviderReplyRevoked();
      this.input.inventory.getThread(scope, thread.id);
      const destination = this.input.inventory.getThread(
        scope,
        recipientThreadId,
      );
      this.input.inventory.assertWorkspaceActive(
        scope,
        destination.thread.workspaceId,
      );
      if (
        destination.thread.availability !== "available" ||
        ["snoozed", "archived"].includes(destination.inventory.inventoryState)
      )
        throw new DomainError(
          "invalid_transition",
          "The notification recipient is unavailable.",
        );
      const count = prepareCached(
        this.input.queue.database,
        `SELECT count(*) AS n FROM queued_inputs
        WHERE tenant_id=? AND owner_principal_id=? AND application_thread_id=?
        AND state IN ('pending','retry_wait','dispatching','uncertain')
        AND json_extract(input_origin_json,'$.kind')='thread_notification'`,
      ).get(scope.tenantId, scope.principalId, recipientThreadId) as {
        n: number;
      };
      if (count.n >= (event.progress ? 8 : 16))
        throw new DomainError(
          "invalid_transition",
          "The recipient notification queue is full.",
        );
      if (source)
        this.input.summaries.recordDelivery(scope, {
          deliveryId,
          operationId: deliveryId,
          sourceThreadId: thread.id,
          sourceTurnId: event.turn!.id,
          recipientThreadId,
          sourceDigest: source.sourceDigest,
          deliveryMode,
          origin: automatic ? "automatic" : "manual",
          dispatchGeneration: automatic ? dispatch.generation : null,
          userInputRevision,
          sourceOrigin,
        });
      return { deliveryId, recipientThreadId, deliveryMode };
    };
    const admitted = await this.input.mutations.admitRecipientInput<
      NotifyTurnResult & { firstSendOutcome?: FirstSendResult }
    >(scope, recipientThreadId, {
      replay: () => this.readReplay(scope, deliveryId, thread.id, event.turn?.id, recipientThreadId),
      firstSend: async (expectedThreadRevision, assertAdmission) => {
        const settled = await this.input.lifecycle.startNotificationFirstSend(
          scope,
          recipientThreadId,
          {
            mutationId: deliveryId,
            text,
            inputOrigin,
            expectedThreadRevision,
            onAdmission: () => {
              assertAdmission();
              record("submit");
            },
          },
        );
        return {
          deliveryId,
          recipientThreadId,
          deliveryMode: "submit",
          firstSendOutcome: settled,
        };
      },
      enqueue: (delivery) => {
        const result = record(delivery.resolvedDeliveryMode);
        this.input.queue.enqueue(scope, recipientThreadId, {
          mutationId: deliveryId,
          text,
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: { kind: "thread_notification", inputOrigin, ...delivery },
          now: Date.now(),
        });
        return result;
      },
    });
    // The gateway publishes the recipient’s durable recovery/abort before the footer receives its outcome.
    const { firstSendOutcome, ...result } = admitted;
    if (providerReply && firstSendOutcome && firstSendOutcome.status !== "bound") {
      recordProviderReplyDiagnostic(thread.id, event.turn!.id,
        firstSendOutcome.status === "aborted" ? "first_send_aborted" : "first_send_recovery_required");
    }
    const delivered = firstSendOutcome ? this.firstSendResult(firstSendOutcome, result) : result;
    if (providerReply) recordProviderReplyDiagnostic(thread.id, event.turn!.id, "admitted");
    return delivered;
  }
}
