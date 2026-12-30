import type { BackendProviderStartedReply } from "../../shared/protocol/backend.js";
import type { ConversationProjector, ProjectedConversationTimeline } from "./conversation-projector.js";
import { deliveryDiagnosticsEnabled } from "../diagnostics/delivery-diagnostic-output.js";
import { selectedReplyMessages, selectedSummarySource } from "./turn-summary-source.js";

type ProviderReplyReason =
  | "unsupported" | "authority_lost" | "duplicate" | "reply_mismatch" | "qualified"
  | "service_closed" | "invalid_event" | "not_claimed" | "policy_changed" | "processing_failed" | "disabled"
  | "silenced" | "unselected" | "self_route" | "not_main" | "capacity" | "source_policy" | "scheduled"
  | "source_changed" | "admission_revoked" | "first_send_aborted" | "first_send_recovery_required" | "admitted";

/** The journal carries application locators only, never native IDs or response content. */
export function recordProviderReplyDiagnostic(
  threadId: string, turnId: string, reason: ProviderReplyReason, stage: "actor" | "recipient" = "recipient",
): void {
  if (!deliveryDiagnosticsEnabled()) return;
  try {
    console.error(`[provider-reply] ${JSON.stringify({ stage, reason,
      ...(/^turn_[A-Za-z0-9_-]{32}$/u.test(turnId) ? { turnId } : {}),
      ...(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(threadId) ? { threadId } : {}),
    })}`);
  } catch { /* Optional diagnostics cannot affect delivery. */ }
}

/** Frozen at the native terminal, before the sequenced actor mailbox can wait. */
export interface ProviderReplyContext {
  readonly inputPolicy: {
    readonly possibleRoutedOperations: readonly string[];
    readonly cleanCreationHistory: boolean;
  };
  readonly dispatchGeneration: number;
  readonly userInputRevision: number;
}

export interface ProviderReplyTurnEvidence {
  readonly applicationTurnId: string;
  readonly resolved: boolean;
  readonly settled: boolean;
  readonly backendCorrelations: readonly string[];
  readonly inputOperationIds: readonly string[];
  readonly firstInputOperationId?: string;
}

export interface ProviderStartedReplyObservation extends ProviderReplyContext {
  readonly observedAt: number;
  readonly applicationTurnId: string;
  readonly applicationItemIds: readonly string[];
  readonly source: ProviderReplyTurnEvidence;
  readonly launches: readonly ProviderReplyTurnEvidence[];
  readonly expectedSource: { readonly sourceDigest: string; readonly replyText: string };
}

function turnEvidence(projector: ConversationProjector, timeline: ProjectedConversationTimeline, backendTurnId: string): ProviderReplyTurnEvidence {
  const applicationTurnId = projector.durableTurnId(backendTurnId);
  const turn = timeline.turnsById[applicationTurnId];
  const native = projector.backendTurnById(backendTurnId);
  const inputs = (turn?.orderedItemIds ?? []).map(id => timeline.itemsById[id]).filter(item => item?.kind === "user_message");
  return {
    applicationTurnId,
    resolved: !!native && !!turn,
    settled: !!turn && turn.status !== "in_progress",
    backendCorrelations: [...(native?.completionCorrelations ?? [])],
    inputOperationIds: inputs.flatMap(item => item.deliveryOperationId ? [item.deliveryOperationId] : []),
    ...(inputs[0]?.deliveryOperationId ? { firstInputOperationId: inputs[0].deliveryOperationId } : {}),
  };
}

/** Read the selected response and its exact item identities from one projection. */
function projectedAnswer(
  projector: ConversationProjector,
  timeline: ProjectedConversationTimeline,
  backendTurnId: string,
) {
  const applicationTurnId = projector.durableTurnId(backendTurnId);
  const turn = timeline.turnsById[applicationTurnId];
  if (turn?.status !== "completed") return;
  const assistant = projector.assistantItemsForTurn(backendTurnId);
  const answer = selectedReplyMessages(assistant);
  const applicationItemIds: string[] = [];
  for (const item of answer) {
    const projected = projector.itemForBackendId(item.backendItemId);
    if (item.backendTurnId !== backendTurnId || item.status !== "completed" ||
        projected?.kind !== "assistant_message" || projected.turnId !== applicationTurnId ||
        projected.status !== "completed" || projected.markdown.text !== item.markdown.text) return;
    applicationItemIds.push(projector.durableItemId(item));
  }
  const summary = selectedSummarySource(turn, timeline.itemsById, assistant);
  if (!summary?.replyText) return;
  return { answer, applicationTurnId, applicationItemIds,
    expectedSource: { sourceDigest: summary.sourceDigest, replyText: summary.replyText } };
}

/** Verify native item identities against the same normalized reply the router will read. */
export function projectProviderStartedReply(
  proof: BackendProviderStartedReply,
  projector: ConversationProjector,
  timeline: ProjectedConversationTimeline,
  context: ProviderReplyContext,
  observedAt: number,
): ProviderStartedReplyObservation | undefined {
  if (!proof.backendItemIds.length || proof.launchBackendTurnIds.includes(proof.backendTurnId)) return;
  const response = projectedAnswer(projector, timeline, proof.backendTurnId);
  const proven = new Set(proof.backendItemIds);
  if (!response || response.answer.length !== proven.size || proven.size !== proof.backendItemIds.length ||
      !response.answer.every(item => proven.has(item.backendItemId))) return;
  return {
    inputPolicy: context.inputPolicy,
    dispatchGeneration: context.dispatchGeneration,
    userInputRevision: context.userInputRevision,
    observedAt,
    applicationTurnId: response.applicationTurnId,
    applicationItemIds: response.applicationItemIds,
    expectedSource: response.expectedSource,
    source: turnEvidence(projector, timeline, proof.backendTurnId),
    launches: proof.launchBackendTurnIds.map(id => turnEvidence(projector, timeline, id)),
  };
}

export function sameProviderReplySource(
  projector: ConversationProjector,
  timeline: ProjectedConversationTimeline,
  observation: ProviderStartedReplyObservation,
): boolean {
  const id = projector.backendTurnId(observation.applicationTurnId);
  if (!id) return false;
  const response = projectedAnswer(projector, timeline, id);
  return !!response && response.expectedSource.sourceDigest === observation.expectedSource.sourceDigest &&
    response.expectedSource.replyText === observation.expectedSource.replyText &&
    response.applicationItemIds.length === observation.applicationItemIds.length &&
    response.applicationItemIds.every((itemId, index) => itemId === observation.applicationItemIds[index]);
}
