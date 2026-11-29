import { turnSummaryBodySchema } from "../../shared/protocol/notification.js";
import type { ConversationItem, ConversationTurn } from "../../shared/protocol/conversation.js";
import {
  publishTurnSummaryRequestSchema,
  type PublishTurnSummaryRequest,
  type TurnSummaryState,
} from "../../shared/protocol/turn-summaries.js";
import type { ClientOrigin } from "../../shared/protocol/thread-input.js";
import type { TrustedToolInvocationContext } from "../agent-tools/contracts/agent-tool-contracts.js";
import { summarySourceDigest, type SummarySourceTurn } from "../conversations/turn-summary-source.js";
import type { SummaryDelivery, TurnSummaryRepository } from "../db/repositories/turn-summary-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { fitBoundedText } from "./assistant-result-selection.js";
import { DomainError } from "./errors.js";

export interface LiveTurnSummary {
  readonly threadId: string;
  readonly turnId: string;
  readonly deliveryId: string;
  readonly revision: number;
  readonly summaryText: string;
  readonly decisionKind: PublishTurnSummaryRequest["result"]["kind"];
  readonly dispatchGeneration: number;
  readonly userInputRevision: number | null;
  readonly voiceCurrent: boolean;
  readonly sourceOrigin: ClientOrigin | null;
}

type ProjectedTurns = {
  readonly turnsById: Readonly<Record<string, ConversationTurn>>;
  readonly itemsById: Readonly<Record<string, ConversationItem>>;
};

/** The source projection already fits the raw text limit; JSON escapes can cost more on the wire. */
function originalReading(source: SummarySourceTurn, expectedDigest: string): string | undefined {
  if (source.sourceDigest !== expectedDigest || !source.replyText?.trim()) return;
  let text = source.replyText;
  if (turnSummaryBodySchema.safeParse(text).success) return text;
  fitBoundedText(
    { text },
    () => text === "" || turnSummaryBodySchema.safeParse(text).success,
    (candidate) => { text = candidate.text; },
  );
  return text || undefined;
}

export class TurnSummaryService {
  constructor(
    private readonly repository: TurnSummaryRepository,
    private readonly input: {
      readonly source: (scope: RequestScope, threadId: string, turnId: string) => Promise<SummarySourceTurn>;
      readonly assertPublishEnabled: (scope: RequestScope, threadId: string) => void;
      readonly onChanged: (scope: RequestScope, threadId: string, summary: TurnSummaryState) => void;
      readonly dispatchGeneration: (scope: RequestScope) => number;
      readonly canDeliverOriginalReading: (
        scope: RequestScope, threadId: string, expectedGeneration: number, voicePossible: boolean,
      ) => boolean;
      readonly summaryVoiceCurrent: (
        scope: RequestScope, threadId: string, turnId: string, userInputRevision: number,
      ) => Promise<boolean>;
      readonly onLiveSummary: (scope: RequestScope, summary: LiveTurnSummary) => unknown;
      readonly onError: (error: unknown) => void;
    },
  ) {}
  list(scope: RequestScope, threadId: string, turnIds: readonly string[]) {
    return this.repository.list(scope, threadId, turnIds);
  }
  read(scope: RequestScope, threadId: string, turnId: string) {
    return this.repository.read(scope, threadId, turnId);
  }
  recordDelivery(scope: RequestScope, delivery: SummaryDelivery) {
    this.repository.recordDelivery(scope, delivery);
  }
  existingDelivery(scope: RequestScope, deliveryId: string) {
    return this.repository.existingDelivery(scope, deliveryId);
  }

  async readSource(scope: RequestScope, threadId: string, turnId: string) {
    const source = await this.input.source(scope, threadId, turnId);
    const changed = this.repository.invalidate(scope, threadId, turnId, source.sourceDigest);
    if (changed) this.changed(scope, threadId, changed);
    return source;
  }

  observeProjection(
    scope: RequestScope,
    threadId: string,
    projection: ProjectedTurns,
    ids?: readonly string[],
  ) {
    const settled = (ids ?? Object.keys(projection.turnsById)).filter((id) => {
      const turn = projection.turnsById[id];
      return turn && turn.status !== "in_progress";
    });
    for (const { turnId, sourceDigest } of this.repository.tracked(scope, threadId, settled)) {
      const digest = summarySourceDigest(projection.turnsById[turnId]!, projection.itemsById);
      if (digest && digest !== sourceDigest) {
        const changed = this.repository.invalidate(scope, threadId, turnId, digest);
        if (changed) this.changed(scope, threadId, changed);
      }
    }
  }

  async publish(raw: unknown, context: TrustedToolInvocationContext) {
    if (context.subject.kind !== "thread_agent")
      throw new DomainError("not_found", "Summary publication requires a thread agent.");
    context.abortSignal.throwIfAborted();
    const scope = { tenantId: context.tenantId, principalId: context.principalId };
    const recipient = context.subject.sourceThreadId;
    const request = publishTurnSummaryRequestSchema.parse(raw);
    const { summary, replayed } = this.repository.publish(scope, recipient, request, () =>
      this.input.assertPublishEnabled(scope, recipient),
    );
    if (!replayed) {
      const delivery = this.repository.existingDelivery(scope, request.deliveryId)!;
      this.changed(scope, delivery.sourceThreadId, summary);
      if (delivery.origin === "automatic") {
        await this.publishLive(scope, delivery, summary.revision, request.result).catch(
          this.input.onError,
        );
      }
    }
    return { turnId: summary.turnId, available: summary.available, revision: summary.revision };
  }

  private changed(scope: RequestScope, threadId: string, summary: TurnSummaryState) {
    try {
      this.input.onChanged(scope, threadId, summary);
    } catch (error) {
      this.input.onError(error);
    }
  }

  private async publishLive(
    scope: RequestScope,
    delivery: SummaryDelivery,
    revision: number,
    result: PublishTurnSummaryRequest["result"],
  ) {
    const { dispatchGeneration, userInputRevision, sourceThreadId: threadId, sourceTurnId: turnId } = delivery;
    if (dispatchGeneration === null) return;
    const canPublish = (voicePossible: boolean) => result.kind === "use_original"
      ? this.input.canDeliverOriginalReading(scope, threadId, dispatchGeneration, voicePossible)
      : this.input.dispatchGeneration(scope) === dispatchGeneration;
    if (!canPublish(userInputRevision !== null)) return;
    const summaryText = result.kind === "summary"
      ? result.text
      : originalReading(await this.input.source(scope, threadId, turnId), delivery.sourceDigest);
    if (!summaryText) return;
    let voiceCurrent = false;
    if (userInputRevision !== null) {
      try {
        voiceCurrent = await this.input.summaryVoiceCurrent(scope, threadId, turnId, userInputRevision);
      } catch {
        // Missing native voice authority does not suppress the independent script.
      }
    }
    if (
      !canPublish(voiceCurrent) ||
      !this.repository.isPublished(scope, delivery, revision)
    )
      return;
    await this.input.onLiveSummary(scope, {
      threadId,
      turnId,
      revision,
      deliveryId: delivery.deliveryId,
      decisionKind: result.kind,
      summaryText,
      dispatchGeneration,
      userInputRevision,
      voiceCurrent,
      sourceOrigin: delivery.sourceOrigin,
    });
  }
}
