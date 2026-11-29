import { useEffect, useState } from "react";
import { ArrowDownToDot } from "lucide-react";
import { threadParkAction } from "../../../shared/thread-parking.js";
import type { ThreadArchiveImpact } from "../../../shared/index.js";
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
import { messageFrom } from "../../stores/ApplicationClientStore.js";
import { useThreadParkDescription } from "./inventory-action-labels.js";

export function parkNeedsConfirmation(impact: ThreadArchiveImpact): boolean {
  return impact.stashedPrompts.root > 0;
}

export function ParkImpactDialog({
  open,
  onOpenChange,
  parkUntilTurnEnd,
  impact,
  loadImpact,
  onPark,
  returnFocusRef,
}: {
  readonly open: boolean;
  readonly parkUntilTurnEnd: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly impact: ThreadArchiveImpact | undefined;
  readonly loadImpact: () => Promise<ThreadArchiveImpact>;
  readonly onPark: (options: {
    readonly expectedStashedPromptCount: number;
  }) => Promise<void>;
  readonly returnFocusRef?: React.RefObject<HTMLElement | null>;
}): React.JSX.Element {
  const [currentImpact, setCurrentImpact] = useState<
    ThreadArchiveImpact | undefined
  >(impact);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setCurrentImpact(impact);
    setError("");
  }, [impact, open]);

  const parkAction = threadParkAction(parkUntilTurnEnd);
  const parkDescription = useThreadParkDescription(parkAction.untilDone);
  const stashedPromptCount = currentImpact?.stashedPrompts.root ?? 0;

  const park = () => {
    if (pending || !currentImpact) return;
    setPending(true);
    setError("");
    void onPark({
      expectedStashedPromptCount: currentImpact.stashedPrompts.root,
    })
      .then(() => onOpenChange(false))
      .catch(async (cause: unknown) => {
        setError(messageFrom(cause));
        try {
          setCurrentImpact(await loadImpact());
        } catch {
          // Keep the mutation error visible. Reopening performs a fresh check.
        }
      })
      .finally(() => setPending(false));
  };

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
          <DialogTitle>{parkAction.untilDone ? "Park this thread until done" : "Park this thread"}</DialogTitle>
          <DialogDescription>
            {parkDescription && `${parkDescription} `}Review stashed prompts before parking this thread.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {stashedPromptCount > 0 && (
            <DialogAlert
              tone="warning"
              role="note"
              data-testid="park-stashed-prompt-warning"
              title={`${stashedPromptCount} stashed ${stashedPromptCount === 1 ? "prompt" : "prompts"}`}
            >
              {stashedPromptCount === 1 ? "It" : "They"} will remain attached
              to the parked thread.
            </DialogAlert>
          )}
          {error && <DialogAlert tone="danger">{error}</DialogAlert>}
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
            onClick={park}
            disabled={pending || !currentImpact}
          >
            <ArrowDownToDot />
            {pending ? "Parking…" : parkAction.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
