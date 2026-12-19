import { Video, X } from "lucide-react";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Button } from "../components/ui/button.js";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../components/ui/popover.js";
import { elapsedCallTime, estimateVoiceCost, voiceRates, type RealtimeClock } from "./realtime-voice-cost.js";

function duration(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map(n => String(n).padStart(2, "0")).join(":");
}

/** The closed badge wakes only when the displayed cent changes. Timers never advance the call clock. */
export const RealtimeVoiceCost = memo(function RealtimeVoiceCost({ clock, visible, fallbackFocus }: {
  clock: RealtimeClock;
  visible: boolean;
  fallbackFocus?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => performance.now());
  // Ending the call removes both the popover and its usual focus return target.
  useLayoutEffect(() => () => {
    if (trigger.current === document.activeElement || details.current?.contains(document.activeElement))
      fallbackFocus?.current?.focus({ preventScroll: true });
  }, [fallbackFocus]);
  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      const sampled = performance.now();
      setNow(sampled);
      const timing = elapsedCallTime(clock, sampled);
      const { nextChangeMilliseconds } = estimateVoiceCost(timing, clock.phase);
      const nextSecond = 1000 - (timing.activeMilliseconds + timing.standbyMilliseconds) % 1000;
      timer = setTimeout(refresh, open ? Math.min(nextSecond, nextChangeMilliseconds) : nextChangeMilliseconds);
    }
    refresh();
    return () => clearTimeout(timer);
  }, [clock, open, visible]);

  const timing = elapsedCallTime(clock, now);
  const { activeMilliseconds: active, standbyMilliseconds: paused, videoMilliseconds: video } = timing;
  const showVideo = video > 0 || clock.phase === "video";
  const { amount } = estimateVoiceCost(timing, clock.phase);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button ref={trigger} type="button" className="voice-cost" aria-label={`Estimated voice cost ${amount}`}>{amount}</button>
    </PopoverTrigger>
    <PopoverContent ref={details} side="top" sideOffset={14} aria-labelledby={titleId}
      className="w-[min(325px,var(--radix-popover-content-available-width))] gap-2 px-3.5 pt-2 pb-3.5 tabular-nums">
      <div className="flex items-center justify-between">
        <PopoverTitle id={titleId} className="text-(length:--text-title) font-semibold">Estimated voice cost</PopoverTitle>
        <Button size="icon" variant="ghost" className="-mr-1" aria-label="Close cost details" onClick={() => setOpen(false)}>
          <X aria-hidden="true" />
        </Button>
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <strong className="text-2xl leading-tight font-semibold tracking-tight">{amount}</strong>
        <span className="text-(length:--text-meta) text-muted-foreground">{duration(active + paused)} connected</span>
      </div>
      <div className="my-0.5 flex h-1.5 shrink-0 gap-0.5 overflow-hidden rounded-full bg-accent" aria-hidden="true">
        {active > 0 && <span className="bg-info" style={{ flexGrow: active }} />}
        {paused > 0 && <span className="bg-(--purple)" style={{ flexGrow: paused }} />}
      </div>
      <dl className="grid grid-cols-[1fr_auto_auto] items-baseline gap-x-3 gap-y-1.5 text-right text-(length:--text-meta) text-muted-foreground">
        <dt className="flex items-center gap-2 text-(length:--text-ui) text-foreground">
          <span className="size-2 rounded-full bg-info" />Active
        </dt>
        <dd>{duration(active)}</dd><dd>{voiceRates.active}¢/min</dd>
        {showVideo && <>
          <dt className="flex items-center gap-1.5 pl-4">
            <Video className="size-3.5" aria-hidden="true" />With video
          </dt>
          <dd>{duration(video)}</dd><dd>+{voiceRates.video}¢/min</dd>
        </>}
        <dt className="flex items-center gap-2 text-(length:--text-ui) text-foreground">
          <span className="size-2 rounded-full bg-(--purple)" />Standby
        </dt>
        <dd>{duration(paused)}</dd><dd>{voiceRates.standby}¢/min</dd>
      </dl>
      {showVideo && <p className="text-(length:--text-meta) text-muted-foreground">
        Video time counts as active time. Image, model and tool charges are separate.
      </p>}
    </PopoverContent>
  </Popover>;
});
