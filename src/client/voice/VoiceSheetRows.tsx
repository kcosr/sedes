import { Check, ChevronDown, ChevronRight, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { menuSheetRowClass } from "../components/ui/menu-sheet.js";
import { Switch } from "../components/ui/switch.js";
import { cn } from "../lib/utils.js";

export const singleRowClass = cn(menuSheetRowClass, "min-h-12 whitespace-normal");
export const trailClass = "size-(--icon-md) shrink-0 text-muted-foreground-2";
export const lockedClass = "aria-disabled:cursor-not-allowed aria-disabled:opacity-(--disabled-opacity)";

export function VoiceSheetHeading({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return <h3 className="voice-sheet-heading"><Icon aria-hidden="true" />{children}</h3>;
}

/** Keep the focused select in the tab order while its write is pending. */
export function pendingPickerProps(pending: boolean): Pick<ComponentProps<"select">, "aria-disabled" | "onMouseDown" | "onKeyDown"> {
  return pending ? {
    "aria-disabled": true,
    onMouseDown: event => event.preventDefault(),
    onKeyDown: event => { if (event.key !== "Tab" && event.key !== "Escape") event.preventDefault(); },
  } : {};
}

export function VoiceSheetButton({ label, choice, locked, onClick }: {
  label: string; choice: string; locked?: boolean; onClick: () => void;
}) {
  const id = useId();
  return <button type="button" className={cn(singleRowClass, lockedClass)} aria-disabled={locked || undefined} aria-haspopup="dialog"
    aria-labelledby={id} aria-describedby={id + "-choice"} onClick={() => { if (!locked) onClick(); }}>
    <span id={id}>{label}</span>
    <span className="voice-choice truncate" id={id + "-choice"}>{choice}</span><ChevronRight className={trailClass} aria-hidden="true" />
  </button>;
}

export function VoiceSheetSelect({ label, choice, value, disabled, pending, describedBy, onChange, children }: {
  label: string; choice: string; value: string; disabled?: boolean; pending: boolean; describedBy?: string;
  onChange: (value: string) => void; children: ReactNode;
}) {
  const id = useId();
  return <label className={cn(singleRowClass, "relative has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
    (pending || disabled) && "pointer-events-none opacity-(--disabled-opacity)")}>
    <span id={id}>{label}</span>
    <span className="voice-choice wrap-anywhere">{choice}</span><ChevronDown className={trailClass} aria-hidden="true" />
    <select className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed" aria-labelledby={id}
      {...pendingPickerProps(pending)} value={value} disabled={disabled} aria-describedby={describedBy}
      onChange={event => { if (!pending && !disabled) onChange(event.currentTarget.value); }}>{children}</select>
  </label>;
}

export function SwitchRow({ label, description, checked, locked, onCheckedChange }: {
  label: string; description?: string; checked: boolean; locked?: boolean; onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return <label className={singleRowClass}>
    <span className="grid min-w-0 flex-1 gap-0.5">
      <span id={id}>{label}</span>
      {description && <span className="voice-sheet-help" id={id + "-help"}>{description}</span>}
    </span>
    <Switch className={lockedClass} checked={checked} aria-disabled={locked || undefined} onCheckedChange={next => { if (!locked) onCheckedChange(next); }}
      aria-labelledby={id} aria-describedby={description ? id + "-help" : undefined} />
  </label>;
}

/** Touch users can hold to discover a shortcut without activating it on release. */
export function VoiceShortcut({ label, rearm, checked, locked, expanded, description, onClick, children }: {
  label: string; rearm?: boolean; checked?: boolean; locked?: boolean; expanded?: boolean; description?: string; onClick: () => void; children: ReactNode;
}) {
  const [hint, setHint] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const held = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  const cancel = () => { clearTimeout(timer.current); setHint(false); };
  return <button type="button" className="voice-shortcut" aria-label={label} aria-description={description}
    data-rearm={rearm} role={checked === undefined ? undefined : "switch"} aria-checked={checked} aria-expanded={expanded}
    aria-disabled={locked || undefined} data-hint={hint || undefined}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      cancel();
      held.current = false;
      event.currentTarget.setPointerCapture(event.pointerId);
      timer.current = setTimeout(() => { held.current = true; setHint(true); }, 500);
    }}
    onPointerCancel={cancel} onBlur={cancel} onContextMenu={event => event.preventDefault()}
    onPointerUp={() => {
      clearTimeout(timer.current);
      if (held.current) timer.current = setTimeout(cancel, 1500);
    }}
    onClick={event => {
      const suppress = held.current && event.detail !== 0;
      held.current = false;
      if (!locked && !suppress) onClick();
    }}>
    {children}
    {checked && <Check aria-hidden="true" className="voice-shortcut-check" />}
    <span aria-hidden="true" className="voice-shortcut-hint">{label}{locked && description ? " · " + description : ""}</span>
  </button>;
}
