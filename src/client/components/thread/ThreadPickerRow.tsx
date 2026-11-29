import { Eye, Folder, House, Server } from "lucide-react";
import { useId, type ComponentProps } from "react";
import type { NormalizedApplicationThreadSummary } from "../../../shared/protocol/application.js";
import type { ThreadReferenceLocation } from "../../app/thread-picker-locations.js";
import { cn } from "@client/lib/utils";
import { menuRowClass } from "../ui/floating.js";
import { BackendBrandIcon } from "../brand-icons.js";
import { flatRowGlyphIcon, flatRowGlyphKind, flatRowGlyphLabel } from "./FlatThreadRow.js";
import "./thread-references.css";

type ThreadPickerRowProps = ComponentProps<"button"> & {
  readonly thread: NormalizedApplicationThreadSummary;
  readonly location?: ThreadReferenceLocation;
  readonly backgroundWorkCurrent: boolean;
  // The Android voice picker uses these markers in its two-line rows.
  // Its 500px popover stays within the 620px compact layout breakpoint.
  readonly isDefault?: boolean;
  readonly isViewed?: boolean;
};

export function ThreadPickerRow({
  thread, location, backgroundWorkCurrent, isDefault, isViewed, className, children, "aria-describedby": describedBy, ...props
}: ThreadPickerRowProps): React.JSX.Element {
  const descriptionId = useId();
  const glyphKind = flatRowGlyphKind(thread, backgroundWorkCurrent);
  const glyphLabel = glyphKind === "idle" ? undefined : flatRowGlyphLabel(thread, backgroundWorkCurrent);
  const title = thread.title.text.trim() || "Untitled thread";
  const description = [
    isDefault && "Default thread",
    isViewed && "This thread",
    glyphLabel,
    location?.project && `Project: ${location.project}`,
    location?.environment && `Environment: ${location.environment}`,
  ].filter(Boolean).join(". ");
  return <button type="button" {...props}
    aria-label={title} aria-describedby={[describedBy, description && descriptionId].filter(Boolean).join(" ") || undefined}
    title={[title, location?.project, location?.environment].filter(Boolean).join(" · ")}
    className={cn(menuRowClass, "composer-thread-picker-row", className)}>
    <span className="flat-row-glyph" data-glyph={glyphLabel ? glyphKind : undefined} aria-hidden="true" title={glyphLabel}>
      {glyphLabel ? flatRowGlyphIcon(glyphKind) : null}
    </span>
    <BackendBrandIcon brand={thread.backend.brand} size={15} className="shrink-0" data-backend-brand={thread.backend.brand} aria-hidden="true" />
    <span className="composer-thread-picker-title truncate">{title}</span>
    {isDefault && <span className={cn("row-start-2 inline-flex justify-self-center", isViewed ? "col-start-1" : "col-start-2")}
      title="Default thread" aria-hidden="true"><House className="size-3.5" /></span>}
    {isViewed && <span className="col-start-2 row-start-2 inline-flex justify-self-center"
      title="This thread" aria-hidden="true"><Eye className="size-3.5" /></span>}
    <span className="composer-thread-picker-context">
      <span className="composer-thread-picker-project composer-thread-picker-location" title={location?.project}>
        {location?.project && <><Folder size={13} aria-hidden="true" /><span className="truncate">{location.project}</span></>}
      </span>
      <span className="composer-thread-picker-environment composer-thread-picker-location" title={location?.environment}>
        {location?.environment && <><Server size={12} aria-hidden="true" /><span className="truncate">{location.environment}</span></>}
      </span>
    </span>
    {children}
    {description && <span id={descriptionId} className="sr-only">{description}</span>}
  </button>;
}
