import { X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import type { BackendAccountUsage, NormalizedApplicationSnapshot } from "../../../shared/index.js";
import { MAXIMUM_ACCOUNT_USAGE_AGE_MS } from "../../../shared/protocol/account-usage.js";
import { usageBand } from "../../provider-pulse/presentation.js";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover.js";
import { eyebrowClass } from "../ui/floating.js";
import { cn } from "../../lib/utils.js";

const HOVER_DELAY_MS = 500;
const CLOSE_DELAY_MS = 140;
const POPOVER_WIDTH = 272;

/** Reads only the target's scoped application snapshot; opening never fetches. */
export function accountUsageForTarget(
  application: NormalizedApplicationSnapshot | undefined,
  targetId: string,
  threadId: string,
): BackendAccountUsage | undefined {
  const target = application?.executionTargets.find(({ id }) => id === targetId);
  if (!target?.available) return undefined;
  return application?.accountUsages.find((entry) =>
    entry.backendInstanceId === target.backendInstanceId &&
    entry.executionEnvironmentId === target.environmentId &&
    (entry.eligibleThreadIds === undefined || entry.eligibleThreadIds.includes(threadId)),
  );
}

type UsageWindow = BackendAccountUsage["windows"][number];
type LabeledWindow = { window: UsageWindow; label: string };

function currentWindows(usage: BackendAccountUsage, modelKeys: readonly string[], now: number) {
  const staleAt = usage.capturedAt + MAXIMUM_ACCOUNT_USAGE_AGE_MS;
  if (staleAt <= now) return undefined;
  // Account-wide rows describe one observation. Once one resets, the lowest
  // account-wide percentage is unknown until the provider reports again.
  const accountExpired = usage.windows.some(({ scope, resetsAt }) =>
    scope.kind === "account" && resetsAt !== null && resetsAt <= now);
  const scoped = usage.eligibleThreadIds !== undefined;
  const rows: LabeledWindow[] = [];
  let lowestAccount: LabeledWindow | undefined;
  let nextExpiry = staleAt;
  for (const [index, window] of usage.windows.entries()) {
    const { scope, resetsAt } = window;
    if (resetsAt !== null && resetsAt <= now) continue;
    if (resetsAt !== null) nextExpiry = Math.min(nextExpiry, resetsAt);
    const period = windowLabel(window.durationMinutes, index, usage.windows.length);
    const scopeLabel = scope.kind === "model" ? scope.label : "All models";
    const label = scoped ? `${period} · ${scopeLabel}` : period;
    const row = { window, label };
    rows.push(row);
    if (scope.kind === "account" && (!lowestAccount || window.remainingPercent < lowestAccount.window.remainingPercent)) {
      lowestAccount = row;
    }
  }
  let selected = accountExpired ? undefined : lowestAccount;
  for (const key of modelKeys) {
    const reset = usage.windows.some(({ scope, resetsAt }) =>
      scope.kind === "model" && scope.key === key && resetsAt !== null && resetsAt <= now);
    if (reset) continue;
    const match = rows.reduce<LabeledWindow | undefined>((lowest, row) => {
      const { scope, remainingPercent } = row.window;
      return scope.kind === "model" && scope.key === key && (!lowest || remainingPercent < lowest.window.remainingPercent)
        ? row : lowest;
    }, undefined);
    if (match) {
      selected = match;
      break;
    }
  }
  if (!selected) return undefined;
  const selectedScope = selected.window.scope;
  const sameModel = (row: LabeledWindow) => selectedScope.kind === "model" &&
    row.window.scope.kind === "model" && row.window.scope.key === selectedScope.key;
  const details = scoped ? [selected, ...rows.filter(row => row !== selected && sameModel(row)),
    ...rows.filter(row => row !== selected && !sameModel(row))] : rows;
  return { selected, rows: details, nextExpiry };
}

export function AccountUsageLine({ usage, backendLabel, modelKeys = [], visible = true }: {
  readonly usage?: BackendAccountUsage;
  readonly backendLabel: string;
  readonly modelKeys?: readonly string[];
  readonly visible?: boolean;
}): React.JSX.Element | null {
  const [expiryRevision, expire] = useState(0);
  const windows = visible && usage ? currentWindows(usage, modelKeys, Date.now()) : undefined;
  const expiresAt = windows?.nextExpiry;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = window.setTimeout(() => expire((value) => value + 1), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt, expiryRevision]);
  if (!usage || !windows) return null;
  return <AvailableAccountUsageLine key={usage.accountId ?? "unknown"} usage={usage} windows={windows} backendLabel={backendLabel} />;
}

function AvailableAccountUsageLine({ usage, windows, backendLabel }: {
  readonly usage: BackendAccountUsage;
  readonly windows: NonNullable<ReturnType<typeof currentWindows>>;
  readonly backendLabel: string;
}): React.JSX.Element {
  const [mode, setMode] = useState<"closed" | "preview" | "pinned">("closed");
  const modeRef = useRef(mode);
  const [anchorFraction, setAnchorFraction] = useState(0.5);
  const [geometryRevision, setGeometryRevision] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const openTimer = useRef<number | undefined>(undefined);
  const closeTimer = useRef<number | undefined>(undefined);
  const hovered = useRef(false);
  const pointerDown = useRef(false);
  const restoreFocus = useRef(false);
  const contentId = useId();
  const open = mode !== "closed";
  const remaining = windows.selected.window.remainingPercent;
  const scoped = usage.eligibleThreadIds !== undefined;
  const level = usageBand(remaining);
  const bounds = () => {
    const rect = trigger.current?.closest(".composer")?.getBoundingClientRect();
    const left = Math.max(8, rect?.width ? rect.left : 8);
    const right = Math.min(window.innerWidth - 8, rect?.width ? rect.right : window.innerWidth - 8);
    return { left, right, width: Math.min(POPOVER_WIDTH, right - left) };
  };
  const virtualAnchor = useMemo(() => ({ current: {
    getBoundingClientRect: () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return new DOMRect();
      const { left, right, width } = bounds();
      const x = Math.max(left + width / 2, Math.min(right - width / 2, rect.left + rect.width * anchorFraction));
      return new DOMRect(x, rect.top + 5, 0, 0);
    },
    get contextElement() { return trigger.current ?? undefined; },
  } }), [anchorFraction, geometryRevision]);
  useEffect(() => {
    if (!open) return;
    const observer = new ResizeObserver(() => setGeometryRevision((value) => value + 1));
    const composer = trigger.current?.closest(".composer");
    if (composer) observer.observe(composer);
    const resize = () => setGeometryRevision((value) => value + 1);
    window.addEventListener("resize", resize);
    return () => { observer.disconnect(); window.removeEventListener("resize", resize); };
  }, [open]);
  useEffect(() => () => { window.clearTimeout(openTimer.current); window.clearTimeout(closeTimer.current); }, []);
  useEffect(() => {
    const cancelPending = () => {
      if (openTimer.current === undefined) return;
      window.clearTimeout(openTimer.current);
      openTimer.current = undefined;
    };
    const keyDown = (event: KeyboardEvent) => { if (event.key === "Escape") cancelPending(); };
    const pointerDownOutside = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node)) cancelPending();
    };
    document.addEventListener("keydown", keyDown);
    document.addEventListener("pointerdown", pointerDownOutside);
    return () => {
      document.removeEventListener("keydown", keyDown);
      document.removeEventListener("pointerdown", pointerDownOutside);
    };
  }, []);
  const change = (next: typeof mode) => { modeRef.current = next; setMode(next); };
  const cancelOpen = () => { window.clearTimeout(openTimer.current); openTimer.current = undefined; };
  const cancelClose = () => { window.clearTimeout(closeTimer.current); closeTimer.current = undefined; };
  const dismiss = () => { cancelOpen(); cancelClose(); change("closed"); };
  const pointAt = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (modeRef.current === "pinned") return;
    const rect = event.currentTarget.getBoundingClientRect();
    setAnchorFraction(rect.width ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0.5);
  };
  const scheduleClose = () => {
    cancelOpen(); cancelClose();
    closeTimer.current = window.setTimeout(() => {
      const focused = trigger.current?.contains(document.activeElement) || content.current?.contains(document.activeElement);
      if (!hovered.current && !focused && modeRef.current === "preview") change("closed");
    }, CLOSE_DELAY_MS);
  };
  return <Popover open={open} onOpenChange={(next) => { if (!next) dismiss(); }}>
    <PopoverAnchor virtualRef={virtualAnchor} />
    <button ref={trigger} type="button" className="account-usage-line" data-level={level}
      aria-label={`${backendLabel} included usage: ${scoped ? windows.selected.label + ", " : ""}${formatPercent(remaining)} remaining. Show usage details.`}
      aria-expanded={open} aria-controls={open ? contentId : undefined} aria-haspopup="dialog"
      style={{ "--account-usage-remaining": `${remaining}%` } as CSSProperties}
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse") return;
        hovered.current = true; pointAt(event); cancelClose(); cancelOpen();
        if (modeRef.current === "closed") openTimer.current = window.setTimeout(() => {
          openTimer.current = undefined;
          if (hovered.current) change("preview");
        }, HOVER_DELAY_MS);
      }}
      onPointerMove={(event) => { if (event.pointerType === "mouse") pointAt(event); }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "mouse") return;
        hovered.current = false; scheduleClose();
      }}
      onPointerDown={(event) => { pointerDown.current = true; pointAt(event); }}
      onPointerUp={() => { pointerDown.current = false; }}
      onPointerCancel={() => { pointerDown.current = false; }}
      onFocus={() => {
        if (pointerDown.current || restoreFocus.current) return;
        cancelOpen(); cancelClose(); setAnchorFraction(0.5);
        if (modeRef.current === "closed") change("preview");
      }}
      onBlur={() => { pointerDown.current = false; scheduleClose(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); dismiss(); } }}
      onClick={() => {
        pointerDown.current = false; cancelOpen(); cancelClose();
        if (modeRef.current === "pinned") dismiss();
        else change("pinned");
      }}>
      <span className="account-usage-track" aria-hidden="true"><span className="account-usage-fill" /></span>
    </button>
    <PopoverContent ref={content} id={contentId} side="top" align="center" sideOffset={8}
      aria-label={`${backendLabel} included usage`} className="account-usage-popover gap-3 p-3"
      style={{ width: bounds().width }}
      onOpenAutoFocus={(event) => event.preventDefault()}
      onCloseAutoFocus={(event) => { event.preventDefault(); if (restoreFocus.current) trigger.current?.focus({ preventScroll: true }); restoreFocus.current = false; }}
      onEscapeKeyDown={() => { restoreFocus.current = Boolean(content.current?.contains(document.activeElement)); dismiss(); }}
      onInteractOutside={(event) => { if (trigger.current?.contains(event.target as Node)) event.preventDefault(); }}
      onPointerEnter={(event) => { if (event.pointerType === "mouse") { hovered.current = true; cancelClose(); } }}
      onPointerLeave={(event) => { if (event.pointerType === "mouse") { hovered.current = false; scheduleClose(); } }}
      onFocusCapture={cancelClose} onBlurCapture={scheduleClose}>
      <div className="account-usage-heading">
        <div><p className={cn(eyebrowClass, "m-0")}>Included usage</p>
          <p className="account-usage-provider">{backendLabel}{usage.plan ? ` · ${usage.plan}` : ""}</p></div>
        <button type="button" className="account-usage-close" aria-label="Close usage details"
          onClick={() => { restoreFocus.current = true; dismiss(); }}><X size={14} aria-hidden="true" /></button>
      </div>
      <div className="account-usage-windows">
        {windows.rows.map(({ window, label }, index) => <div className="account-usage-window" key={index}>
          <div className="account-usage-window-heading"><span>{label}</span><strong>{formatPercent(window.remainingPercent)} left</strong></div>
          {window.resetsAt !== null && <p className="account-usage-reset">Resets <time dateTime={new Date(window.resetsAt).toISOString()}>{formatTime(window.resetsAt)}</time></p>}
        </div>)}
      </div>
      {usage.includedUsageAllowed === false && <p className="account-usage-note">Included usage is currently unavailable.</p>}
      <p className="account-usage-checked">{usage.reportedBy ? `Reported by ${usage.reportedBy}` : "Checked"} <time dateTime={new Date(usage.capturedAt).toISOString()}>{formatTime(usage.capturedAt)}</time></p>
      {usage.accountId && <details className="account-usage-account"><summary>Account identifier</summary><code>{usage.accountId}</code></details>}
    </PopoverContent>
  </Popover>;
}

function formatPercent(value: number): string {
  return `${Math.round(value)}%`;
}
function windowLabel(minutes: number | null, index: number, count: number): string {
  if (minutes === null) return count === 1 ? "Usage window" : `Usage window ${index + 1}`;
  if (minutes === 10_080) return "Weekly";
  if (minutes === 1_440) return "Daily";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}
function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
