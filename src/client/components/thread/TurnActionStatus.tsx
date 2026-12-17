import { ArrowDownToDot, CircleCheck, CircleAlert, Clock3, X } from "lucide-react";
import type { NormalizedThreadSummary } from "../../../shared/index.js";
import { turnActionLabel } from "../../../shared/thread-parking.js";
import { Button } from "@client/components/ui/button";

type Decision = Pick<NormalizedThreadSummary, "pendingAction" | "turnActionNotice">;

/** Keep the row a single tap target. The row's own menu offers Cancel and Replace. */
export function TurnActionBadge({ thread }: { thread: Decision }) {
  const { pendingAction, turnActionNotice } = thread;
  if (!pendingAction && !turnActionNotice) return null;
  const Icon = pendingAction ? Clock3 : CircleAlert;
  const label = pendingAction ? turnActionLabel(pendingAction) : turnActionNotice;
  return (
    <span className={pendingAction
      ? "inline-flex shrink-0 items-center gap-1 rounded-md bg-info-soft px-1.5 py-0.5 text-xs font-medium text-info"
      : "inline-flex shrink-0 text-warning"} title={label} aria-label={label} role="img">
      <Icon size={14} aria-hidden="true" />
      {pendingAction && (pendingAction === "park" ? "Park" : "Settle")}
    </span>
  );
}

export function TurnActionStatus({ thread, disabled, onCancel }: {
  thread: Decision; disabled: boolean; onCancel: () => void;
}) {
  const { pendingAction, turnActionNotice } = thread;
  if (!pendingAction && !turnActionNotice) return null;
  const label = pendingAction ? turnActionLabel(pendingAction) : turnActionNotice;
  const Icon = pendingAction === "park" ? ArrowDownToDot : pendingAction ? CircleCheck : CircleAlert;
  const buttonLabel = pendingAction ? `Cancel ${label}` : "Dismiss cancellation notice";
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card pl-3 pr-1 text-sm"
      data-testid="turn-action-status">
      <span role="status" className={pendingAction ? "flex items-center gap-2 font-medium text-info" : "flex items-center gap-2 text-foreground"}>
        <Icon size={16} className="shrink-0" aria-hidden="true" />{label}
      </span>
      <Button className="ml-auto size-11 shrink-0" variant="ghost" size="icon" disabled={disabled}
        aria-label={buttonLabel} title={buttonLabel} onClick={onCancel}>
        <X size={16} aria-hidden="true" />
      </Button>
    </div>
  );
}
