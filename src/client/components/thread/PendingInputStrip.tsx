import { notificationEventLabel } from "../../app/notification-events.js";
import { inputOriginLabel } from "../conversation/input-origin-label.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Forward, Trash2, Undo } from "lucide-react";
import type { QueuedInputSummary } from "../../../shared/index.js";
import { isNonBlockingFailure, isSteerRow } from "../../../shared/queued-input-order.js";
import { canResumeQueue, canRetryAgentResult, containsAgentResult, firstQueuedWork, pausingFailure } from "../../stores/queued-delivery.js";
import {
  useThreadStore,
  type PendingComposerTransfer,
  type QueuedDeliveryPart,
  type ThreadClientStore,
} from "../../stores/ThreadClientStore.js";
import { selectTranscriptSubmissions } from "./submission-presentation.js";
import { materializedDeliveries, queuedDeliveries } from "../../stores/delivery-identities.js";
import { threadReferencePreview } from "../../../shared/thread-reference-preview.js";

type RowAction = "delete" | "restore" | "steer" | "retry" | "dismiss" | "copy" | "inspect";

const STATE_LABELS: Readonly<Record<QueuedInputSummary["state"], string>> = {
  pending: "Queued",
  retry_wait: "Retry scheduled",
  dispatching: "Sending",
  uncertain: "Delivery unconfirmed",
  failed: "Failed",
};

function isUnconfirmedSteer(item: QueuedInputSummary): boolean {
  return isNonBlockingFailure(item) && item.failureReason === undefined;
}

function statusLabel(item: QueuedInputSummary): string | undefined {
  if (((item.state === "pending" || item.state === "retry_wait") && item.resolvedDeliveryMode === "steer") ||
      (item.state === "uncertain" && item.deliveryMode === "steer")) {
    return "Pending steer";
  }
  if (item.state === "pending") return undefined;
  if (item.state === "dispatching" && item.deliveryMode === "steer") {
    return "Steering";
  }
  if (isUnconfirmedSteer(item)) return "Delivery not confirmed";
  if (isNonBlockingFailure(item)) return "Delivery failed";
  if (item.state === "failed" && item.failureReason === "not_sent") {
    return "Not sent";
  }
  if (item.state === "failed" && item.resolvedDeliveryMode === "steer") {
    return "Steer failed";
  }
  return STATE_LABELS[item.state];
}

function restorableUserInput(item: QueuedInputSummary): boolean {
  return item.origin === "user" && !containsAgentResult(item) &&
    item.inputOrigin?.kind !== "page_response" && !isUnconfirmedSteer(item) &&
    (item.state === "pending" || item.state === "retry_wait" || item.state === "failed");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The action failed.";
}

function transferPreview(transfer: PendingComposerTransfer): string {
  const text = threadReferencePreview(transfer.captured.text);
  if (text) return text.slice(0, 240);

  const details: string[] = [];
  if (transfer.captured.selectedSkillId) {
    details.push(
      transfer.capturedPresentation.selectedSkillLabel ?? "Selected skill",
    );
  }
  if (transfer.captured.contextExcerpts.length > 0) {
    details.push(
      `${transfer.captured.contextExcerpts.length} context excerpt${
        transfer.captured.contextExcerpts.length === 1 ? "" : "s"
      }`,
    );
  }
  if (transfer.captured.attachments.length > 0) {
    details.push(
      `${transfer.captured.attachments.length} attachment${
        transfer.captured.attachments.length === 1 ? "" : "s"
      }`,
    );
  }
  if (transfer.captured.taskReferences.length > 0) {
    details.push(
      transfer.captured.taskReferences.length === 1
        ? transfer.captured.taskReferences[0]!.titleSnapshot
        : `${transfer.captured.taskReferences.length} tasks`,
    );
  }
  return (details.join(" · ") || "Pending input").slice(0, 240);
}

export function PendingInputStrip({
  store,
  disabled,
  composerInput,
  restoreAvailable,
  restoreUnavailableReason,
  onRestore,
  optimisticTranscriptPresentationVisible,
}: {
  readonly store: ThreadClientStore;
  readonly disabled: boolean;
  readonly composerInput: React.RefObject<HTMLElement | null>;
  readonly restoreAvailable: boolean;
  readonly restoreUnavailableReason: string;
  readonly onRestore: (queuedInputId: string) => Promise<void>;
  /** Whether Transcript can render provisional submits, including content loading. */
  readonly optimisticTranscriptPresentationVisible: boolean;
}): React.JSX.Element | null {
  const state = useThreadStore(store);
  const liveTransfers = useMemo(
    () =>
      state.pendingComposerTransfers
        .filter(
          (transfer) =>
            transfer.authorityState === "client_only" ||
            transfer.authorityState === "queue_owned",
        )
        .sort((a, b) => a.presentationSequence - b.presentationSequence),
    [state.pendingComposerTransfers],
  );
  const authoritativeQueue = useMemo(() => {
    const items = [...(state.snapshot?.queue ?? [])];
    for (const { queuedInput } of state.pendingQuestionReplies) {
      if (queuedInput && !items.some(item => item.id === queuedInput.id ||
        item.deliveryOperationId === queuedInput.deliveryOperationId)) items.push(queuedInput);
    }
    return items;
  }, [state.snapshot?.queue, state.pendingQuestionReplies]);
  const authoritativeOperationIds = useMemo(
    () => queuedDeliveries(authoritativeQueue),
    [authoritativeQueue],
  );
  const materializedUserOperationIds = useMemo(
    () => materializedDeliveries(state.snapshot?.itemsById ?? {}),
    [state.snapshot?.itemsById],
  );
  const sendingQuestionReplies = state.pendingQuestionReplies.filter(
    reply => !reply.queuedInput && (!reply.deliveryOperationId ||
      (!authoritativeOperationIds.has(reply.deliveryOperationId) && !materializedUserOperationIds.has(reply.deliveryOperationId))),
  );
  const pendingSteers = useMemo(() => {
    const composer = liveTransfers
      .filter(
        (transfer) =>
          transfer.presentation === "pending_steer" &&
          !authoritativeOperationIds.has(transfer.operationId) &&
          !materializedUserOperationIds.has(transfer.operationId),
      )
      .map((transfer) => ({
        operationId: transfer.operationId,
        origin: "You",
        phase: transfer.steerPhase ?? ("sending" as const),
        preview: transferPreview(transfer),
        attachmentCount: transfer.captured.attachments.length,
        taskCount: transfer.captured.taskReferences.length,
        presentationSequence: transfer.presentationSequence,
      }));
    const queued = state.pendingQueuedSteers
      .filter(
        (pending) =>
          !authoritativeQueue.some(
            (item) =>
              item.id === pending.queuedInputId &&
              item.deliveryOperationId === pending.operationId,
          ) &&
          !materializedUserOperationIds.has(pending.operationId),
      )
      .map((pending) => ({
        operationId: pending.operationId,
        origin: pending.inputOrigin ? inputOriginLabel(pending.inputOrigin) : "You",
        phase: pending.phase,
        preview: pending.preview,
        attachmentCount: pending.attachmentCount,
        taskCount: pending.taskCount,
        presentationSequence: pending.presentationSequence,
      }));
    return [...composer, ...queued].sort(
      (left, right) =>
        left.presentationSequence - right.presentationSequence,
    );
  }, [
    authoritativeOperationIds,
    authoritativeQueue,
    liveTransfers,
    materializedUserOperationIds,
    state.pendingQueuedSteers,
  ]);
  const localQueueTransfers = useMemo(
    () =>
      liveTransfers.filter(
        (transfer) =>
          transfer.presentation === "pending_queue" &&
          transfer.authorityState === "client_only" &&
          !authoritativeOperationIds.has(transfer.operationId) &&
          !materializedUserOperationIds.has(transfer.operationId),
      ),
    [authoritativeOperationIds, liveTransfers, materializedUserOperationIds],
  );
  const hiddenAuthoritativeOperationIds = useMemo(() => {
    const hidden = new Set<string>();
    if (!optimisticTranscriptPresentationVisible) return hidden;
    for (const submission of selectTranscriptSubmissions(state)) {
      const matching = authoritativeQueue.find(
        (item) => item.deliveryOperationId === submission.operationId,
      );
      if (
        matching &&
        (matching.state === "pending" || matching.state === "dispatching")
      ) {
        hidden.add(submission.operationId);
      }
    }
    return hidden;
  }, [
    authoritativeQueue,
    optimisticTranscriptPresentationVisible,
    state.pendingComposerTransfers,
    state.pendingServerSubmissions,
    state.snapshot,
  ]);
  const queue = useMemo(
    () =>
      [...authoritativeQueue]
        .filter(
          (item) =>
            !hiddenAuthoritativeOperationIds.has(item.deliveryOperationId) &&
            !state.pendingQueuedSteers.some(
              (pending) =>
                pending.queuedInputId === item.id &&
                pending.operationId !== item.deliveryOperationId,
            ) &&
            !materializedUserOperationIds.has(item.deliveryOperationId),
        )
        // Display order only. The normalized snapshot stays in admission order for replay.
        .sort((a, b) => Number(isSteerRow(b)) - Number(isSteerRow(a)) || a.sequence - b.sequence),
    [
      authoritativeQueue,
      hiddenAuthoritativeOperationIds,
      materializedUserOperationIds,
      state.pendingQueuedSteers,
    ],
  );
  const steers = queue.filter(isSteerRow);
  const ordinary = queue.filter(item => !isSteerRow(item));
  const hasSteers = steers.length > 0 || pendingSteers.length > 0;
  const hasOrdinary = ordinary.length > 0 || localQueueTransfers.length > 0;
  const firstWork = firstQueuedWork(authoritativeQueue);
  const promotionBlocked = authoritativeQueue.some(item => isSteerRow(item) && !isNonBlockingFailure(item)) ||
    pendingSteers.length > 0 ||
    sendingQuestionReplies.length > 0 || state.pendingDeliveryThreadRevision !== undefined;
  const steerCapability = state.snapshot?.capabilities.deliveryModes.find(
    ({ id }) => id === "steer",
  );
  // The server checks queued Steers automatically. Only an uncertain Submit needs manual recovery.
  const uncertainSubmit = authoritativeQueue.find(item => item.state === "uncertain" && item.deliveryMode !== "steer");
  const pausedFailure = uncertainSubmit ? undefined : pausingFailure(authoritativeQueue);
  const retryUnavailableReason = state.snapshot?.thread.inventoryState === "snoozed"
    ? "Wake this thread before retrying the agent result."
    : uncertainSubmit
      ? "Resolve the unconfirmed delivery before retrying the agent result."
      : state.snapshot?.recovery
        ? "Resolve the pending thread operation before retrying the agent result."
        : authoritativeQueue.some(item => item.state === "uncertain")
          ? "Wait while Sedes checks Steer delivery."
          : undefined;
  const recoverOperation = state.snapshot?.capabilities.operations.find(
    ({ id }) => id === "recover_uncertain",
  );
  const [reconciling, setReconciling] = useState(false);
  const reconcilingRef = useRef(false);
  const [recoveryError, setRecoveryError] = useState<string>();
  useEffect(() => setRecoveryError(undefined), [uncertainSubmit?.id]);
  const reconcile = async (): Promise<void> => {
    if (reconcilingRef.current) return;
    reconcilingRef.current = true;
    setReconciling(true);
    setRecoveryError(undefined);
    try {
      await store.recoverUncertain();
    } catch (error) {
      setRecoveryError(errorMessage(error));
    } finally {
      reconcilingRef.current = false;
      setReconciling(false);
    }
  };
  const [pendingActions, setPendingActions] = useState<
    Readonly<Record<string, RowAction>>
  >({});
  const pendingItems = useRef(new Set<string>());
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [announcement, setAnnouncement] = useState("");
  const [copiedInputs, setCopiedInputs] = useState<ReadonlySet<string>>(new Set());
  const [inspected, setInspected] = useState<{
    readonly id: string;
    readonly results: readonly QueuedDeliveryPart[];
  }>();
  const rows = useRef(new Map<string, HTMLLIElement>());
  const previousQueue = useRef(queue);
  const focusAfterRemoval = useRef<
    | {
        readonly itemId: string;
        readonly previousIndex: number;
      }
    | undefined
  >(undefined);

  useEffect(() => {
    const existingIds = new Set(queue.map(({ id }) => id));
    setInspected(current => current && existingIds.has(current.id) ? current : undefined);
    setCopiedInputs(current => {
      const next = new Set([...current].filter(id => existingIds.has(id)));
      return next.size === current.size ? current : next;
    });
    setRowErrors((current) => {
      const next = Object.fromEntries(
        Object.entries(current).filter(([id]) => existingIds.has(id)),
      );
      return Object.keys(next).length === Object.keys(current).length
        ? current
        : next;
    });

    const requestedFocus = focusAfterRemoval.current;
    if (requestedFocus && !existingIds.has(requestedFocus.itemId)) {
      if (window.matchMedia("(pointer: fine)").matches) {
        const next = queue.slice(requestedFocus.previousIndex)
          .concat(queue.slice(0, requestedFocus.previousIndex).reverse());
        let nextAction: HTMLButtonElement | null | undefined;
        for (const item of next) {
          nextAction = rows.current.get(item.id)?.querySelector<HTMLButtonElement>(
            ".pending-input-action:not(:disabled)",
          );
          if (nextAction) break;
        }
        (nextAction ?? composerInput.current)?.focus();
      }
      focusAfterRemoval.current = undefined;
    }
    previousQueue.current = queue;

  }, [composerInput, queue]);

  const announcementRegion = (
    <p className="sr-only" aria-live="polite" aria-atomic="true">
      {announcement}
    </p>
  );

  if (
    !uncertainSubmit &&
    pendingSteers.length === 0 &&
    sendingQuestionReplies.length === 0 &&
    queue.length === 0 &&
    localQueueTransfers.length === 0
  ) {
    return announcementRegion;
  }

  const runAction = async (
    item: QueuedInputSummary,
    action: RowAction,
    control: HTMLButtonElement,
  ): Promise<void> => {
    if (pendingItems.current.has(item.id)) return;
    pendingItems.current.add(item.id);
    if (action !== "restore" && action !== "copy" && action !== "inspect" && document.activeElement === control) {
      focusAfterRemoval.current = {
        itemId: item.id,
        previousIndex: previousQueue.current.findIndex(
          ({ id }) => id === item.id,
        ),
      };
    }
    setPendingActions((current) => ({ ...current, [item.id]: action }));
    if (action === "copy") {
      setAnnouncement("");
      setCopiedInputs(current => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
    setRowErrors((current) => {
      const { [item.id]: _removed, ...remaining } = current;
      return remaining;
    });
    try {
      if (action === "delete") {
        await store.cancelQueuedInput(item.id);
        setAnnouncement(
          `Deleted queued input ${item.sequence}: ${item.preview.text}`,
        );
      } else if (action === "restore") {
        await onRestore(item.id);
        setAnnouncement(
          `Restored queued input ${item.sequence} to the composer: ${item.preview.text}`,
        );
      } else if (action === "steer") {
        await store.steerQueuedInput(item.id);
        setAnnouncement(
          `Steering queued input ${item.sequence}: ${item.preview.text}`,
        );
      } else if (action === "retry") {
        await store.retryAgentResult(item.id);
        setAnnouncement(`Added ${item.batchMembers ? "all messages" : "agent result"} to the end of the queue: ${item.preview.text}`);
      } else if (action === "inspect") {
        if (inspected?.id === item.id) {
          setInspected(undefined);
        } else {
          const results = await store.readQueuedDelivery(item);
          if (rows.current.has(item.id)) setInspected({ id: item.id, results });
        }
      } else if (action === "copy") {
        if (!navigator.clipboard?.write || typeof ClipboardItem !== "function") throw new Error("Clipboard unavailable. The queued input is still saved.");
        const text = store.readQueuedInputText(item.id).then(value => new Blob([value], { type: "text/plain" }));
        // The read can reject after clipboard permission or item construction fails.
        void text.catch(() => undefined);
        // Start the write during the click gesture; WebKit awaits the item's data.
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
        setCopiedInputs(current => new Set([...current, item.id]));
        setAnnouncement(`Copied full text of queued input ${item.sequence}.`);
      } else {
        await store.dismissQueueFailure(item.id);
        setAnnouncement(
          isUnconfirmedSteer(item)
            ? `Dismissed unconfirmed Steer ${item.sequence}: ${item.preview.text}`
            : item.failureReason === "not_sent"
              ? `Dismissed not-sent input ${item.sequence}: ${item.preview.text}`
              : `Dismissed queued input ${item.sequence} failure: ${item.preview.text}`,
        );
      }
    } catch (error) {
      focusAfterRemoval.current = undefined;
      setRowErrors((current) => ({
        ...current,
        [item.id]: errorMessage(error),
      }));
    } finally {
      pendingItems.current.delete(item.id);
      setPendingActions((current) => {
        const { [item.id]: _removed, ...remaining } = current;
        return remaining;
      });
    }
  };

  const renderPendingSteer = (
    pendingSteer: (typeof pendingSteers)[number],
  ): React.JSX.Element => (
    <li
      className="pending-input-row pending-steer-row"
      data-pending-steer-operation-id={pendingSteer.operationId}
      aria-busy={pendingSteer.phase === "sending"}
      key={`steer:${pendingSteer.operationId}`}
    >
      <span className="pending-input-origin">{pendingSteer.origin}</span>
      <span className="pending-input-preview" title={pendingSteer.preview}>
        {pendingSteer.preview}
      </span>
      {pendingSteer.attachmentCount > 0 && (
        <span className="pending-input-attachment-count">
          {pendingSteer.attachmentCount}{" "}
          {pendingSteer.attachmentCount === 1 ? "file" : "files"}
        </span>
      )}
      {pendingSteer.taskCount > 0 && (
        <span className="pending-input-attachment-count">
          {pendingSteer.taskCount}{" "}
          {pendingSteer.taskCount === 1 ? "task" : "tasks"}
        </span>
      )}
      <span
        className="pending-input-state"
        data-state={pendingSteer.phase}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {pendingSteer.phase === "sending"
          ? "Sending steer"
          : pendingSteer.phase === "steering"
            ? "Steering"
            : "Steer unconfirmed"}
      </span>
    </li>
  );

  const renderQueueItem = (item: QueuedInputSummary): React.JSX.Element => {
    // Delete cancels pending work. Failed rows have separate recovery actions
    // determined by who sent the input and what the server can prove.
    const hasReports = containsAgentResult(item);
    const userMutable =
      item.origin === "user" &&
      (item.state === "pending" || item.state === "retry_wait");
    const userRestorable = restorableUserInput(item);
    const failed = item.state === "failed";
    const truncated = item.preview.truncation?.truncated ||
      item.batchMembers?.some(member => member.preview.truncation?.truncated);
    const notSent = failed && item.failureReason === "not_sent";
    const unconfirmed = isUnconfirmedSteer(item);
    const canCopy = item.origin === "user" && (failed ||
      ((userMutable || item.inputOrigin?.kind === "page_response") && truncated));
    const canInspect = hasReports && failed;
    const retryable = canRetryAgentResult(item);
    const pendingAction = pendingActions[item.id];
    const rowPending = pendingAction !== undefined;
    const awaitingProjection = !state.snapshot?.queue.some(
      (projected) => projected.id === item.id,
    );
    const steerUnavailableReason = !steerCapability?.available
      ? steerCapability?.unavailableReason?.text ?? "Steer is unavailable right now."
      : promotionBlocked ? "Wait for the pending delivery before steering this input." : undefined;
    const canOfferSteer =
      !state.snapshot?.thread.queuePause && !item.queueOnly && !item.batchMembers &&
      item.inputOrigin?.kind !== "page_response" &&
      userMutable && firstWork?.id === item.id && item.resolvedDeliveryMode !== "steer";
    const stateLabel = statusLabel(item);
    const preview =
      item.inputOrigin?.kind === "thread_notification" ? notificationEventLabel(item.inputOrigin.event) :
      item.inputOrigin?.kind === "question_response" || item.inputOrigin?.kind === "agent_question_response"
        ? item.inputOrigin.answers
            .map(({ question, answer }) => `${question}: ${answer}`)
            .join(" · ")
        : item.preview.text;
    return (
      <li
        className="pending-input-row"
        data-input-origin={item.origin}
        data-queued-input-id={item.id}
        data-delivery-operation-id={item.deliveryOperationId}
        data-pauses-queue={pausedFailure?.id === item.id || undefined}
        tabIndex={pausedFailure?.id === item.id ? -1 : undefined}
        key={item.id}
        ref={(element) => {
          if (element) rows.current.set(item.id, element);
          else rows.current.delete(item.id);
        }}
        aria-busy={rowPending}
      >
        <span
          className="pending-input-origin"
          title={item.inputOrigin ? inputOriginLabel(item.inputOrigin) : undefined}
        >
          {item.batchMembers ? item.preview.text
            : item.inputOrigin ? inputOriginLabel(item.inputOrigin)
            : item.origin === "user"
            ? "You"
            : item.origin === "agent_result"
              ? "Agent result · Agent"
            : item.origin === "automation"
              ? "Automation"
              : item.origin === "agent_control"
                ? "Agent message · Agent"
                : "Tool client"}
        </span>
        <span className="pending-input-preview" title={item.batchMembers ? undefined : preview}>
          {item.batchMembers?.map(member => {
            const label = member.origin ? inputOriginLabel(member.origin) : undefined;
            const text = label ? `${label} · ${member.preview.text}` : member.preview.text;
            return <span key={member.deliveryOperationId} className="block truncate" title={text}>{text}</span>;
          }) ?? preview}
        </span>
        {item.attachmentCount > 0 && (
          <span className="pending-input-attachment-count">
            {item.attachmentCount}{" "}
            {item.attachmentCount === 1 ? "file" : "files"}
          </span>
        )}
        {item.taskCount > 0 && (
          <span className="pending-input-attachment-count">
            {item.taskCount} {item.taskCount === 1 ? "task" : "tasks"}
          </span>
        )}
        {stateLabel && (
          <span
            className="pending-input-state"
            data-state={item.state}
            data-delivery-mode={item.deliveryMode}
            data-failure-reason={failed ? item.failureReason : undefined}
            data-non-blocking-failure={item.nonBlockingFailure}
          >
            {stateLabel}
          </span>
        )}
        <span className="pending-input-actions" data-agent-recovery={canInspect || undefined}>
          {userMutable && (
            <button
              type="button"
              className="pending-input-action pending-input-delete"
              aria-label={`${item.batchMembers ? "Delete all queued messages" : "Delete queued input"}: ${item.preview.text}`}
              title={item.batchMembers ? "Delete all messages in this group" : "Delete queued input"}
              disabled={disabled || awaitingProjection || rowPending}
              onClick={(event) =>
                void runAction(item, "delete", event.currentTarget)
              }
            >
              <Trash2 size={15} strokeWidth={1.9} aria-hidden="true" />
            </button>
          )}
          {userRestorable && (
            <button
              type="button"
              className="pending-input-action pending-input-restore"
              aria-label={`Restore queued input to composer: ${item.preview.text}`}
              title={
                restoreAvailable ? "Restore to composer" : restoreUnavailableReason
              }
              disabled={
                disabled || awaitingProjection || rowPending || !restoreAvailable
              }
              onClick={(event) =>
                void runAction(item, "restore", event.currentTarget)
              }
            >
              <Undo size={15} strokeWidth={1.9} aria-hidden="true" />
            </button>
          )}
          {canCopy && (
            <button
              type="button"
              className="pending-input-action pending-input-copy"
              aria-label={`${copiedInputs.has(item.id) ? "Copied full text" : "Copy full text"}: ${item.preview.text}`}
              title={copiedInputs.has(item.id) ? "Copied full text" : "Copy full text"}
              disabled={awaitingProjection || rowPending}
              onClick={(event) => void runAction(item, "copy", event.currentTarget)}
            >
              {copiedInputs.has(item.id)
                ? <Check size={15} strokeWidth={1.9} aria-hidden="true" />
                : <Copy size={15} strokeWidth={1.9} aria-hidden="true" />}
            </button>
          )}
          {canOfferSteer && steerCapability && (
            <button
              type="button"
              className="pending-input-action pending-input-steer"
              aria-label={`Steer queued input: ${item.preview.text}`}
              title={steerUnavailableReason ?? "Steer this queued input"}
              disabled={
                disabled ||
                awaitingProjection ||
                rowPending ||
                steerUnavailableReason !== undefined
              }
              onClick={(event) =>
                void runAction(item, "steer", event.currentTarget)
              }
            >
              <Forward size={15} strokeWidth={1.9} aria-hidden="true" />
            </button>
          )}
          {canInspect && (
            <button
              type="button"
              className="pending-input-action"
              disabled={awaitingProjection || rowPending}
              aria-expanded={inspected?.id === item.id}
              onClick={(event) => void runAction(item, "inspect", event.currentTarget)}
            >
              {pendingAction === "inspect" ? "Loading…" : inspected?.id === item.id ? "Hide" : item.origin === "user" ? "Inspect messages" : "Inspect results"}
            </button>
          )}
          {retryable && (
            <button
              type="button"
              className="pending-input-action pending-input-retry"
              aria-label={`${item.batchMembers ? "Retry all messages" : "Retry agent result"}: ${item.preview.text}`}
              title={retryUnavailableReason ?? (item.batchMembers
                ? "Add all messages together to the end of the queue. Waiting messages run first."
                : "Add a new attempt to the end of the queue. Waiting messages run first.")}
              disabled={disabled || retryUnavailableReason !== undefined || awaitingProjection || rowPending}
              onClick={(event) => void runAction(item, "retry", event.currentTarget)}
            >
              {pendingAction === "retry" ? "Retrying…" : item.batchMembers ? "Retry all" : "Retry"}
            </button>
          )}
          {failed && (
            <button
              type="button"
              className="pending-input-action pending-input-dismiss"
              aria-label={
                unconfirmed
                  ? `Dismiss unconfirmed Steer: ${item.preview.text}`
                  : notSent
                    ? `Dismiss not-sent input: ${item.preview.text}`
                    : `Dismiss queued input failure: ${item.preview.text}`
              }
              disabled={disabled || awaitingProjection || rowPending}
              onClick={(event) =>
                void runAction(item, "dismiss", event.currentTarget)
              }
            >
              {pendingAction === "dismiss" ? "Dismissing…" : "Dismiss"}
            </button>
          )}
        </span>
        {canInspect && inspected?.id === item.id && (
          <div className="pending-agent-results">
            {inspected.results.map(result => (
              <div key={result.operationId}>
                <strong>{result.origin ? inputOriginLabel(result.origin) : "You"}</strong>
                <p>{result.text}</p>
              </div>
            ))}
          </div>
        )}
        {canOfferSteer && steerCapability && !steerCapability.available && (
          <span className="pending-input-unavailable">
            {steerUnavailableReason}
          </span>
        )}
        {failed && !unconfirmed && item.diagnostic && (
          <span className="pending-input-detail">{item.diagnostic.text}</span>
        )}
        {rowErrors[item.id] && (
          <span className="pending-input-error" role="alert">
            {rowErrors[item.id]}
          </span>
        )}
      </li>
    );
  };

  return (
    <section
      className="pending-input-strip"
      aria-label="Pending inputs"
      data-testid="pending-input-strip"
    >
      {state.snapshot?.thread.queuePause && !uncertainSubmit && !pausedFailure && (
        <div className="pending-input-paused" role="status" data-testid="queue-paused">
          <strong>Paused</strong>
          {canResumeQueue(state.snapshot, false) && " · Press Send to resume"}
        </div>
      )}
      {uncertainSubmit && (
        <div className="pending-input-recovery" role="status" data-testid="queue-paused">
          <strong>Queue paused: an earlier delivery needs reconciliation</strong>
          <p>Queued messages cannot dispatch until this is resolved. Your draft and queued messages are preserved.</p>
          <button
            type="button"
            className="pending-input-reconcile"
            disabled={state.connection !== "connected" || !state.authoritative || state.actionPending || reconciling || !recoverOperation?.available}
            title={recoverOperation?.unavailableReason?.text}
            onClick={() => void reconcile()}
          >
            {reconciling ? "Reconciling…" : "Reconcile delivery"}
          </button>
          {recoveryError && <p role="alert">{recoveryError}</p>}
        </div>
      )}
      {pausedFailure && (
        <div className="pending-input-recovery" role="status" data-testid="queue-paused">
          <strong>Queue paused for review</strong>
          <p>{restorableUserInput(pausedFailure)
            ? "Restore this input to the composer or dismiss it."
            : canRetryAgentResult(pausedFailure)
              ? retryUnavailableReason
                ? `${retryUnavailableReason} You can still dismiss it.`
                : pausedFailure.batchMembers
                  ? "Retry all messages together at the end of the queue or dismiss them."
                  : "Retry this result at the end of the queue or dismiss it."
              : containsAgentResult(pausedFailure)
                ? "Inspect the messages before dismissing this delivery."
                : "Dismiss this input."}
            {state.snapshot?.thread.queuePause && " Once idle, press Send to resume the remaining messages."}</p>
          <button
            type="button"
            className="pending-input-reconcile pending-input-review"
            onClick={() => rows.current.get(pausedFailure.id)?.focus()}
          >
            Review “{pausedFailure.preview.text}”
          </button>
        </div>
      )}
      <div className="pending-input-list">
        {hasSteers && (
          <ol role="list" aria-label="Steers">
            {steers.map(renderQueueItem)}
            {pendingSteers.map(renderPendingSteer)}
          </ol>
        )}
        {sendingQuestionReplies.length > 0 && (
          <ol role="list" aria-label="Question replies">
            {sendingQuestionReplies.map((reply) => (
              <li
                className="pending-input-row"
                data-pending-question-reply-id={reply.id}
                aria-busy={!reply.deliveryOperationId}
                key={reply.id}
              >
                <span className="pending-input-origin">Question answered</span>
                <span
                  className="pending-input-preview"
                  title={reply.answers
                    .map(({ question, answer }) => `${question}: ${answer}`)
                    .join(" · ")}
                >
                  {reply.answers
                    .map(({ question, answer }) => `${question}: ${answer}`)
                    .join(" · ")}
                </span>
                <span
                  className="pending-input-state"
                  data-state={reply.deliveryOperationId ? "sent" : "sending"}
                  role="status"
                  aria-live="polite"
                >
                  {reply.deliveryOperationId ? "Sent" : "Sending"}
                </span>
              </li>
            ))}
          </ol>
        )}
        {hasOrdinary && (
          <ol role="list" aria-label="Queued work">
            {ordinary.map(renderQueueItem)}
            {localQueueTransfers.map((transfer) => {
              const preview = transferPreview(transfer);
              return (
                <li
                  className="pending-input-row"
                  data-pending-queue-operation-id={transfer.operationId}
                  key={`local:${transfer.operationId}`}
                >
                  <span className="pending-input-origin">You</span>
                  <span className="pending-input-preview" title={preview}>
                    {preview}
                  </span>
                  {transfer.captured.attachments.length > 0 && (
                    <span className="pending-input-attachment-count">
                      {transfer.captured.attachments.length}{" "}
                      {transfer.captured.attachments.length === 1
                        ? "file"
                        : "files"}
                    </span>
                  )}
                  {transfer.captured.taskReferences.length > 0 && (
                    <span className="pending-input-attachment-count">
                      {transfer.captured.taskReferences.length}{" "}
                      {transfer.captured.taskReferences.length === 1
                        ? "task"
                        : "tasks"}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </div>
      {announcementRegion}
    </section>
  );
}
