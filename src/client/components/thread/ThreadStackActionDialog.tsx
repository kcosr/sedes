import { useEffect, useState } from "react";
import {
  MAXIMUM_BULK_INVENTORY_OPEN_TASKS,
  bulkInventoryActionApplies,
  bulkInventoryDestination,
} from "../../../shared/index.js";
import type {
  BulkInventoryAction,
  BulkInventoryImpact,
  OpenTaskDisposition,
} from "../../../shared/index.js";
import { Button } from "@client/components/ui/button";
import {
  Dialog,
  DialogAlert,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@client/components/ui/dialog";
import { ThreadTaskDisposition } from "./ThreadTaskDisposition.js";
import {
  inventoryActionIcon,
  inventoryActionLabel,
  inventoryActionProgress,
} from "./inventory-action-labels.js";

function threadName(id: string, titleFor: (id: string) => string | undefined): string {
  const title = titleFor(id);
  return title === undefined ? `Thread ${id}` : title || "Untitled thread";
}

const threadChangePreviewLimit = 6;

const stateLabels = {
  active: "Active",
  parked: "Parked",
  settled: "Settled",
  snoozed: "Snoozed",
  archived: "Archived",
} as const;

function AffectedThreads({ impact, threadTitleFor }: {
  readonly impact: BulkInventoryImpact;
  readonly threadTitleFor: (id: string) => string | undefined;
}): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  const targets = impact.targets.filter(({ inventoryState }) =>
    bulkInventoryActionApplies(impact.action, inventoryState),
  );
  if (targets.length === 0) return null;
  const remaining = targets.length - threadChangePreviewLimit;
  const visible = expanded ? targets : targets.slice(0, threadChangePreviewLimit);
  const destination = stateLabels[bulkInventoryDestination(impact.action)];
  return (
    <div>
      {remaining > 0 && (
        <Button type="button" variant="ghost" size="sm" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer threads" : `Show ${remaining} more ${remaining === 1 ? "thread" : "threads"}`}
        </Button>
      )}
      <ul aria-label="Affected threads" className="thread-stack-change-list">
        {visible.map(({ threadId, inventoryState }) => (
          <li key={threadId}>
            <span>{threadName(threadId, threadTitleFor)}</span>
            <span className="thread-stack-state-change">{stateLabels[inventoryState]} → {destination}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ThreadStackActionDialog({
  open,
  onOpenChange,
  label,
  action,
  impact,
  loading,
  pending,
  requestLocked,
  confirmedDisposition,
  error,
  onReload,
  onConfirm,
  threadTitleFor,
  returnFocusRef,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly label: string;
  readonly action: BulkInventoryAction | undefined;
  readonly impact: BulkInventoryImpact | undefined;
  readonly loading: boolean;
  readonly pending: boolean;
  /** A first delivery attempt freezes task choices and the mutation id. */
  readonly requestLocked: boolean;
  readonly confirmedDisposition?: OpenTaskDisposition;
  readonly error: string;
  readonly onReload: () => void;
  readonly onConfirm: (options: {
    readonly openTaskDisposition?: OpenTaskDisposition;
  }) => void;
  readonly threadTitleFor: (threadId: string) => string | undefined;
  readonly returnFocusRef?: React.RefObject<HTMLElement | null>;
}): React.JSX.Element {
  const [disposition, setDisposition] =
    useState<OpenTaskDisposition>("move_to_project");
  useEffect(() => {
    if (open) setDisposition("move_to_project");
  }, [open, action]);

  const affectedCount = impact?.affectedCount ?? 0;
  const blockerCount = impact?.blockers.total ?? 0;
  const actionLabel = action ? inventoryActionLabel(action) : "Update";
  const actionPresent = action ? inventoryActionProgress(action) : "Updating";
  const ActionIcon = action && inventoryActionIcon(action);
  const unavailable =
    !impact || !impact.available || affectedCount === 0 || blockerCount > 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <DialogContent
        size="md"
        layer="over-dialog"
        dismissible={!pending}
        returnFocusRef={returnFocusRef}
      >
        <DialogHeader>
          <DialogTitle>
            {actionLabel} threads in {label}
          </DialogTitle>
          <DialogDescription>
            {loading || !impact
              ? "Checking the current stack impact…"
              : `${actionLabel} ${affectedCount} ${affectedCount === 1 ? "thread" : "threads"}. ${impact.unchangedCount} of ${impact.targetCount} unchanged.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {impact && <AffectedThreads impact={impact} threadTitleFor={threadTitleFor} />}
          {impact && action === "archive" && impact.pendingQuestionCount > 0 ? (
            <DialogAlert
              tone="warning"
              role="note"
              title={`${impact.pendingQuestionCount} unanswered ${impact.pendingQuestionCount === 1 ? "question" : "questions"}`}
            >
              Questions remain attached to archived threads and will be
              available when you unarchive them.
            </DialogAlert>
          ) : null}

          {impact && impact.stashedPromptCount > 0 ? (
            <DialogAlert
              tone="warning"
              role="note"
              title={`${impact.stashedPromptCount} stashed ${impact.stashedPromptCount === 1 ? "prompt" : "prompts"}`}
            >
              They remain attached to their threads.
            </DialogAlert>
          ) : null}

          {impact && action === "archive" ? (
            <ThreadTaskDisposition
              description={`The affected threads have ${impact.openTasks.total} open ${impact.openTasks.total === 1 ? "task" : "tasks"}. Choose what should happen before ${actionPresent.toLocaleLowerCase()}.`}
              groups={[
                {
                  label: "Affected threads",
                  tasks: impact.openTasks,
                  showOwningThread: true,
                },
              ]}
              value={confirmedDisposition ?? disposition}
              onChange={setDisposition}
              disabled={loading || pending || requestLocked}
              threadTitleFor={threadTitleFor}
            />
          ) : null}

          {impact &&
          action === "archive" &&
          impact.openTasks.total > MAXIMUM_BULK_INVENTORY_OPEN_TASKS ? (
            <DialogAlert tone="danger">
              This stack has too many open tasks for one bulk action. Reduce it
              to {MAXIMUM_BULK_INVENTORY_OPEN_TASKS.toLocaleString()} or fewer
              and refresh the impact.
            </DialogAlert>
          ) : null}

          {impact && blockerCount > 0 ? (
            <DialogAlert
              tone="warning"
              role="status"
              title={`${blockerCount} blocked ${blockerCount === 1 ? "thread" : "threads"}`}
            >
              <ul className="thread-stack-blockers">
                {impact.blockers.items.map((blocker) => (
                  <li key={blocker.threadId}>
                    {threadName(blocker.threadId, threadTitleFor)}{" "}
                    {blocker.reason === "running" ? "is still running." : "has outstanding work."}
                  </li>
                ))}
              </ul>
              {impact.blockers.omitted > 0 ? (
                <p className="m-0">And {impact.blockers.omitted} more.</p>
              ) : null}
            </DialogAlert>
          ) : null}

          {error ? (
            <DialogAlert
              tone="danger"
              action={
                pending || (action === "archive" && requestLocked) ? undefined : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onReload}
                  >
                    Refresh impact
                  </Button>
                )
              }
            >
              {error}
            </DialogAlert>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={loading || pending || unavailable}
            onClick={() =>
              onConfirm({
                ...(impact &&
                action === "archive" &&
                impact.openTasks.total > 0
                  ? { openTaskDisposition: disposition }
                  : {}),
              })
            }
          >
            {ActionIcon && <ActionIcon aria-hidden="true" />}
            {pending ? `${actionPresent}…` : actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
