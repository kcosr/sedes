import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

const holdMs = 550;

/** Cancel an unfinished hold when the idle target or recording changes. */
export function VoicePressButton({ label, title, holdLabel, pressId, className, disabled, finishHold, onPress, children }: {
  pressId: string; label: string; title: string; holdLabel?: string; className: string; disabled: boolean; finishHold?: boolean;
  onPress: (held: boolean) => void; children: ReactNode;
}) {
  const pending = useRef<{ source: string | number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const press = useRef(onPress);
  useLayoutEffect(() => { press.current = onPress; }, [onPress]);
  const suppressClick = useRef(false);
  // A silence endpoint can disable Send during a hold to toggle continuous dictation.
  // Keep pointer and keyboard release events for that press alone.
  const [holding, setHolding] = useState(false);
  const inert = disabled && !(holding && finishHold);
  const cancel = () => {
    if (!pending.current) return;
    clearTimeout(pending.current.timer);
    pending.current = null;
    setHolding(false);
    suppressClick.current = true;
  };
  useLayoutEffect(() => {
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      cancel();
    };
  }, [pressId, inert, holdLabel]);
  const begin = (source: string | number) => {
    if (pending.current) return;
    suppressClick.current = false;
    if (!holdLabel || disabled) return;
    setHolding(true);
    pending.current = { source, timer: setTimeout(() => {
      cancel();
      if (button.current && !button.current.disabled && !document.hidden) press.current(true);
    }, holdMs) };
  };
  return <button type="button" className={className + " voice-press"} ref={button}
    aria-label={label} aria-description={holdLabel} title={holdLabel ? title + " · " + holdLabel : title} disabled={inert} aria-disabled={disabled || undefined}
    data-holding={holding ? "" : undefined}
    style={{ "--voice-hold-time": holdMs + "ms" } as React.CSSProperties}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return;
      begin(event.pointerId);
      if (pending.current) event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={event => {
      if (pending.current?.source !== event.pointerId) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) cancel();
    }}
    onPointerUp={event => {
      if (pending.current?.source !== event.pointerId) return;
      cancel();
      // Preserve the card's existing repeat-tap protection on the native click.
      suppressClick.current = false;
    }}
    onPointerCancel={cancel} onLostPointerCapture={cancel} onBlur={cancel}
    onContextMenu={event => { if (holdLabel) event.preventDefault(); }}
    onKeyDown={event => {
      if (event.key === "Escape") cancel();
      if (!holdLabel || (event.key !== " " && event.key !== "Enter")) return;
      event.preventDefault();
      if (!event.repeat) begin(event.key);
    }}
    onKeyUp={event => {
      if (pending.current?.source !== event.key) return;
      event.preventDefault();
      cancel();
      if (!disabled) onPress(false);
    }}
    onClick={event => {
      if (!disabled && (!event.detail || !suppressClick.current)) onPress(false);
    }}>{children}</button>;
}
