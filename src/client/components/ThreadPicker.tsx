import { isAvailableThreadDestination } from "../app/thread-destination.js";
import { Check, X } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import type { ThreadReferenceLocation } from "../app/thread-picker-locations.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle, type DialogLayer } from "./ui/dialog.js";
import { menuCheckIndicatorClass, menuCheckRowClass, menuEmptyClass, menuLabelClass, menuListRowClass, menuRowClass } from "./ui/floating.js";
import { Popover, PopoverAnchor, PopoverContent, PopoverDescription, PopoverTitle } from "./ui/popover.js";
import { SearchableSelectSearch } from "./ui/searchable-select.js";
import { ThreadPickerRow } from "./thread/ThreadPickerRow.js";
import { usePickerFocus } from "../lib/use-picker-focus.js";
import { cn } from "../lib/utils.js";

type ThreadChoice = { thread: NormalizedApplicationThreadSummary; isDefault?: boolean; isViewed?: boolean };

type BasicThreadList = {
  threads: readonly NormalizedApplicationThreadSummary[];
  onClear?: () => void;
  describeThread?: (thread: NormalizedApplicationThreadSummary) => string | undefined;
  /** Listed first under its label when it can be chosen. */
  pinned?: { threadId: string | null; label: string };
};

type ReferenceThreadList = {
  choicesForSearch: (search: string) => readonly ThreadChoice[];
  locations?: ReadonlyMap<string, ThreadReferenceLocation>;
  backgroundWorkCurrent?: boolean;
};

type ThreadPickerProps = {
  open: boolean;
  title?: string;
  description?: string;
  selectedThreadId?: string | null;
  onOpenChange: (open: boolean) => void;
  onSelect: (thread: NormalizedApplicationThreadSummary) => void;
} & (({ presentation?: "dialog"; layer?: DialogLayer } & BasicThreadList) | ({
  presentation: "popover";
  contentId?: string;
  anchorRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
  constrainToAnchorWidth?: boolean;
} & ReferenceThreadList));

function basicChoices({ threads, pinned }: BasicThreadList, search: string): ThreadChoice[] {
  const query = search.trim().toLocaleLowerCase();
  const matching = threads.filter(thread => isAvailableThreadDestination(thread) &&
    thread.title.text.toLocaleLowerCase().includes(query));
  const first = matching.find(thread => thread.id === pinned?.threadId);
  const ordered = first ? [first, ...matching.filter(thread => thread !== first)] : matching;
  return ordered.map(thread => ({ thread }));
}

function ThreadPickerChoices(props: ThreadPickerProps & { searchRef: RefObject<HTMLInputElement | null> }): React.JSX.Element {
  const { selectedThreadId, onSelect, onOpenChange, searchRef } = props;
  const [search, setSearch] = useState("");
  const choiceRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const labelId = useId();
  const referenceRows = props.presentation === "popover";
  const choices = referenceRows ? props.choicesForSearch(search) : basicChoices(props, search);
  const searchInput = <SearchableSelectSearch ref={searchRef} type="search" aria-label="Search threads" placeholder="Search threads"
    value={search} onChange={event => setSearch(event.currentTarget.value)} onKeyDown={event => {
      if (event.key === "ArrowDown" && choices.length) {
        event.preventDefault();
        choiceRefs.current[0]?.focus();
      }
    }} />;
  const list = choices.length ? <ul className="m-0 flex list-none flex-col p-0" aria-label="Threads">
    {choices.map(({ thread, isDefault, isViewed }, index) => {
      const checked = thread.id === selectedThreadId;
      const pinnedLabel = "pinned" in props && props.pinned?.threadId === thread.id ? props.pinned.label : undefined;
      const buttonProps = {
        type: "button" as const,
        ref: (element: HTMLButtonElement | null) => { choiceRefs.current[index] = element; },
        "data-state": checked ? "checked" : "unchecked",
        "aria-current": checked ? "true" as const : undefined,
        "aria-describedby": pinnedLabel ? labelId : undefined,
        onClick: () => { onSelect(thread); onOpenChange(false); },
        onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (event.key === "ArrowUp" && index === 0) searchRef.current?.focus();
            else choiceRefs.current[(index + (event.key === "ArrowDown" ? 1 : -1)) % choices.length]?.focus();
          }
        },
      };
      const check = checked ? <span className={menuCheckIndicatorClass}><Check aria-hidden="true" /></span> : null;
      const title = thread.title.text.trim() || "Untitled thread";
      return <li key={thread.id} className="min-w-0">
        {pinnedLabel && <span id={labelId} className={cn(menuLabelClass, "block")}>{pinnedLabel}</span>}
        <div className={menuListRowClass}>
          {referenceRows ?
            <ThreadPickerRow {...buttonProps} thread={thread} location={props.locations?.get(thread.workspaceId)}
              isDefault={isDefault} isViewed={isViewed} backgroundWorkCurrent={props.backgroundWorkCurrent ?? false}
              className={checked ? menuCheckRowClass : undefined}>{check}</ThreadPickerRow> :
            <button {...buttonProps} className={cn(menuRowClass, menuCheckRowClass, "min-w-0")} title={title}>
              <span className="min-w-0 truncate">{title}
                {props.describeThread && <span className="block truncate text-(length:--text-meta) text-muted-foreground">{props.describeThread(thread)}</span>}
              </span>
              {check}
            </button>}
        </div>
      </li>;
    })}
  </ul> : <p className={cn(menuEmptyClass, "m-0")}>No available threads match.</p>;

  return <>{searchInput}
    {props.presentation === "popover"
      ? <div className="composer-thread-picker-list flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-(--menu-panel-padding)">{list}</div>
      : <DialogBody>{list}</DialogBody>}
  </>;
}

export function ThreadPicker(props: ThreadPickerProps): React.JSX.Element {
  const { open, onOpenChange, title = "Choose target thread", description } = props;
  const searchRef = useRef<HTMLInputElement>(null);
  const interactedOutside = useRef(false);
  const pickerFocus = usePickerFocus(searchRef);
  const titleId = useId();
  const descriptionId = useId();
  // Each opening mounts fresh content, resetting the search even for a native-initiated close.
  const choices = <ThreadPickerChoices {...props} searchRef={searchRef} />;

  if (props.presentation === "popover") return <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverAnchor virtualRef={props.anchorRef} />
    <PopoverContent id={props.contentId} side="top" align="start" aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined}
      className={cn("max-h-[min(440px,70dvh,var(--radix-popover-content-available-height))] gap-0 overflow-hidden p-0",
        props.constrainToAnchorWidth
          ? "w-[min(500px,var(--radix-popover-trigger-width),var(--radix-popover-content-available-width))]"
          : "w-[min(500px,var(--radix-popover-content-available-width))]")}
      onOpenAutoFocus={event => {
        interactedOutside.current = false;
        pickerFocus.onOpenAutoFocus(event);
      }}
      onInteractOutside={event => {
        if (event.target instanceof Node && props.triggerRef.current?.contains(event.target)) event.preventDefault();
        else interactedOutside.current = true;
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (!interactedOutside.current) props.triggerRef.current?.focus({ preventScroll: true });
        interactedOutside.current = false;
      }}>
      <div className="flex min-w-0 shrink-0 items-center justify-between gap-2 py-1 pr-1 pl-3">
        <div className="grid min-w-0 gap-0.5">
          <PopoverTitle id={titleId} className="m-0 leading-5">{title}</PopoverTitle>
          {description && <PopoverDescription id={descriptionId} className="m-0 text-(length:--text-meta) leading-4 text-muted-foreground-2">{description}</PopoverDescription>}
        </div>
        <Button type="button" variant="ghost" size="icon" aria-label="Close thread picker" onClick={() => onOpenChange(false)}><X aria-hidden="true" /></Button>
      </div>
      {choices}
    </PopoverContent>
  </Popover>;

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent size="md" layer={props.layer ?? "dialog"} onOpenAutoFocus={pickerFocus.onOpenAutoFocus}>
      <DialogHeader><DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description ?? "Choose a thread."}</DialogDescription></DialogHeader>
      {choices}
      {props.onClear && <Button variant="ghost" onClick={() => { props.onClear?.(); onOpenChange(false); }}>Clear default</Button>}
    </DialogContent>
  </Dialog>;
}
