import { ChevronDown, ChevronRight } from "lucide-react";
import { useId, type ComponentProps, type ReactNode } from "react";
import { menuSheetRowClass } from "../components/ui/menu-sheet.js";
import { Switch } from "../components/ui/switch.js";
import { cn } from "../lib/utils.js";

// Sheet rows: the menu-sheet recipe at 56px with a description and 48px without; a two-line row's icon sits on its first line.
const rowClass = cn(menuSheetRowClass, "min-h-14 has-[:focus-visible]:bg-(--hover) [&>svg:first-child]:mt-0.5 [&>svg:first-child]:self-start");
export const singleRowClass = cn(menuSheetRowClass, "min-h-12");
export const trailClass = "size-(--icon-md) text-muted-foreground-2";
export const lockedClass = "aria-disabled:cursor-not-allowed aria-disabled:opacity-(--disabled-opacity)";

export function VoiceSheetButton({ icon, label, choice, locked, onClick, ...props }: ComponentProps<"button"> & {
  icon: ReactNode; label: string; choice: string; locked?: boolean;
}) {
  const id = useId();
  return <button {...props} type="button" className={cn(rowClass, lockedClass)} aria-disabled={locked || undefined} aria-haspopup="dialog"
    aria-labelledby={`${id}-label`} aria-describedby={`${id}-description`} onClick={event => { if (!locked) onClick?.(event); }}>
    {icon}<RowText id={id} label={label} description={choice} />
    <ChevronRight className={trailClass} aria-hidden="true" />
  </button>;
}

/** Keep the focused select in the tab order while its write is pending. */
export function pendingPickerProps(pending: boolean): Pick<ComponentProps<"select">, "aria-disabled" | "onMouseDown" | "onKeyDown"> {
  return pending ? {
    "aria-disabled": true,
    onMouseDown: event => event.preventDefault(),
    onKeyDown: event => { if (event.key !== "Tab" && event.key !== "Escape") event.preventDefault(); },
  } : {};
}

/** Give the native picker the full row hit area. Its visible value can wrap on small screens. */
export function VoiceSheetSelect({ icon, label, choice, value, disabled, pending, describedBy, onChange, children }: {
  icon: ReactNode; label: string; choice: string; value: string; disabled?: boolean; pending: boolean; describedBy?: string;
  onChange: (value: string) => void; children: ReactNode;
}) {
  const id = useId();
  return <label className={cn(rowClass, pending && "pointer-events-none opacity-(--disabled-opacity)", "has-[:disabled]:opacity-(--disabled-opacity) has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring")}>
    {icon}<RowText id={id} label={label} description={choice} wrap />
    <ChevronDown className={trailClass} aria-hidden="true" />
    <select className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-not-allowed" aria-labelledby={`${id}-label`}
      {...pendingPickerProps(pending)} value={value} disabled={disabled} aria-describedby={describedBy}
      onChange={event => { if (!pending && !disabled) onChange(event.currentTarget.value); }}>{children}</select>
  </label>;
}

/** The whole row toggles the switch, which is named by the label alone. */
export function SwitchRow({ icon, label, description, wrap, checked, locked, onCheckedChange }: {
  icon: ReactNode; label: string; description?: string; wrap?: boolean; checked: boolean; locked?: boolean; onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return <label className={description ? rowClass : singleRowClass}>
    {icon}<RowText id={id} label={label} description={description} wrap={wrap} />
    <Switch className={lockedClass} checked={checked} aria-disabled={locked || undefined} onCheckedChange={checked => { if (!locked) onCheckedChange(checked); }} aria-labelledby={`${id}-label`} aria-describedby={description ? `${id}-description` : undefined} />
  </label>;
}
function RowText({ id, label, description, wrap }: { id: string; label: string; description?: string; wrap?: boolean }) {
  return <span className="flex min-w-0 flex-1 flex-col gap-0.5">
    <span id={`${id}-label`} className="whitespace-normal">{label}</span>
    {description && <span id={`${id}-description`} className={cn("text-(length:--text-ui) leading-[18px] text-muted-foreground", wrap ? "whitespace-normal wrap-anywhere" : "truncate")}>{description}</span>}
  </span>;
}
