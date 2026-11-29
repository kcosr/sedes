import { useState, type RefObject } from "react";
import { Button } from "../components/ui/button.js";
import { ConfirmDialog } from "../components/ui/confirm-dialog.js";
import { Callout } from "../components/ui/callout.js";
import { useThreadPlayback, type ThreadPlaybackStore } from "../stores/ThreadPlaybackStore.js";

export function ResetThreadPlayback({ store, fallbackFocus, showEmpty = false }: { store: ThreadPlaybackStore; fallbackFocus: RefObject<HTMLElement | null>; showEmpty?: boolean }) {
  const { data, loadingError } = useThreadPlayback(store);
  const [confirmation, setConfirmation] = useState<{ count: number; revision: number }>();
  const count = data ? Object.keys(data.overrides).length : 0;
  const changed = !!confirmation && confirmation.revision !== data?.revision;
  return <>
    {loadingError && <Callout tone="danger" role="alert" action={<Button variant="outline" size="sm" onClick={() => void store.refresh()}>Retry</Button>}>{loadingError}</Callout>}
    {count > 0 && data ? <Button variant="outline" className="justify-self-start" disabled={!!loadingError}
      onClick={() => setConfirmation({ count, revision: data.revision })}>Reset thread overrides…</Button>
      : showEmpty && !loadingError && <p className="text-sm text-muted-foreground">{data ? "All threads use device defaults." : "Loading thread overrides…"}</p>}
    {confirmation && <ConfirmDialog open onOpenChange={open => { if (!open) setConfirmation(undefined); }}
      title={`Reset playback overrides for ${confirmation.count} ${confirmation.count === 1 ? "thread" : "threads"}?`}
      fallbackFocus={fallbackFocus}
      description="Each thread will use the voice defaults of whichever device plays it."
      confirmLabel="Reset overrides" blockers={changed ? ["Thread overrides changed. Cancel and review the current count."] : undefined}
      onConfirm={() => store.reset(confirmation.revision)} />}
  </>;
}
