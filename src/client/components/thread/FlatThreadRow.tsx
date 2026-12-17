import { TurnActionBadge } from "./TurnActionStatus.js";
import {
  AlarmClock,
  ArchiveRestore,
  Bookmark,
  MessageCircleQuestion,
  ArrowDownToDot,
  CircleCheck,
  CircleHelp,
  CircleX,
  Box,
  Folder,
  ListPlus,
  ListChecks,
  Moon,
  NotepadText,
  PencilLine,
  Server,
  Split,
  TriangleAlert,
  Terminal as TerminalIcon,
} from "lucide-react";
import type { NormalizedApplicationThreadSummary } from "../../../shared/index.js";
import { BackendBrandIcon } from "../brand-icons.js";
import type { SidebarDensity } from "../../app/sidebar-view-model.js";
import { sidebarEffectiveTimestamp } from "../../app/sidebar-view-model.js";
import { futureTimeLabel, shortRelativeTime } from "../../lib/time.js";
import {
  threadAutomationHealth,
  automationIdentityGlyph,
  automationIdentityLabel,
  type AutomationHealth,
} from "../../automation/automation-health.js";
import {
  backgroundWorkCounts,
  backgroundWorkLabel,
} from "../../lib/background-work.js";
import { AutomationGlyph } from "../automation/AutomationGlyph.js";
import "./flat-thread-row.css";

/**
 * Presentational row for the flat (time / state / none) sidebar views.
 * Purely prop-driven, with no store or router imports.
 */

/** Fork context for the quiet ⑂ affordance; families flatten in these views. */
export interface FlatThreadRowForkInfo {
  /** Descendant count when this thread is a family root. */
  readonly descendantCount?: number;
  /** Resolved source title when this thread is a fork child. */
  readonly sourceTitle?: string;
  readonly isChild: boolean;
}

/**
 * Normalized task counts for this exact thread scope. The caller owns task
 * projection so this presentational row never has to infer scope or status
 * from application task records.
 */
export interface FlatThreadRowTaskSummary {
  readonly openCount: number;
}

/**
 * Glyph priority ladder — one glyph, one truth; states never repeat as
 * badges. Moon (snoozed) and Repeat (automation) deliberately split the
 * shared Clock of the legacy shelves: the two interleave in Upcoming. An
 * automation's glyph follows the shared vocabulary: Repeat, CirclePause while
 * paused or never started, the spinner while a run is sending; a failed or
 * unknown outcome keeps Repeat and adds an attention chip.
 */
export type FlatRowGlyphKind =
  | "failed"
  | "waiting"
  | "running"
  | "unseen"
  | "background-agents"
  | "background-commands"
  | "draft"
  | "snoozed"
  | "automation-sending"
  | "automation-paused"
  | "automation-finished"
  | "automation"
  | "parked"
  | "settled"
  | "disconnected"
  | "idle";

const AUTOMATION_GLYPH_KINDS = {
  spinner: "automation-sending",
  pause: "automation-paused",
  finished: "automation-finished",
  repeat: "automation",
} as const satisfies Record<
  ReturnType<typeof automationIdentityGlyph>,
  FlatRowGlyphKind
>;

function threadIsRunning(thread: NormalizedApplicationThreadSummary): boolean {
  return (
    thread.runState === "running" ||
    thread.runState === "starting" ||
    thread.runState === "stopping" ||
    thread.runState === "reconciling" ||
    thread.backingState === "creating"
  );
}

export interface GroupActivity {
  readonly members: readonly NormalizedApplicationThreadSummary[];
  readonly rosterId: string;
  readonly expanded: boolean;
  readonly onOpen: (button: HTMLButtonElement) => void;
}

function GroupActivityBadge({
  members, faceId, onOpen, rosterId, expanded,
}: GroupActivity & { readonly faceId: string }) {
  let running = 0;
  let background = 0;
  for (const member of members) {
    if (member.id === faceId) continue;
    // A member can have both a live turn and background work. Count it once,
    // even if an attention glyph currently takes priority in its own row.
    if (threadIsRunning(member)) {
      running++;
    } else {
      const work = currentBackgroundWork(member, true);
      if (work && (work.agents || work.commands || work.other)) background++;
    }
  }
  const count = running + background;
  if (!count) return null;
  const label = [
    `${count} other active thread${count === 1 ? "" : "s"}`,
    running && `${running} running`,
    background && `${background} with background work`,
  ].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      className="flat-row-group-activity"
      data-activity={running ? "running" : "background"}
      title={label}
      aria-label={`Show group members, ${label}`}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-controls={expanded ? rosterId : undefined}
      onClick={event => onOpen(event.currentTarget)}
    >
      <span className="comet-spinner" aria-hidden="true" />
      {count}
    </button>
  );
}

export function flatRowGlyphKind(
  thread: NormalizedApplicationThreadSummary,
  backgroundWorkCurrent = true,
): FlatRowGlyphKind {
  if (
    thread.runState === "failed" ||
    thread.backingState === "creation_unknown"
  ) {
    return "failed";
  }
  if (
    thread.runState === "waiting_for_input" ||
    thread.runState === "waiting_for_approval"
  ) {
    return "waiting";
  }
  if (threadIsRunning(thread)) return "running";
  if (thread.attention.unseenCompletion) return "unseen";
  const background = currentBackgroundWork(thread, backgroundWorkCurrent);
  if (background && background.agents > 0) return "background-agents";
  if (background && (background.commands > 0 || background.other > 0)) {
    return "background-commands";
  }
  if (thread.inventoryState === "settled") return "settled";
  if (thread.backingState === "unbound") return "draft";
  if (thread.inventoryState === "snoozed") return "snoozed";
  if (thread.automations.inFlightCount > 0) return "automation-sending";
  const automation = threadAutomationHealth(thread, Date.now());
  if (automation) {
    return AUTOMATION_GLYPH_KINDS[automationIdentityGlyph(automation)];
  }
  if (thread.inventoryState === "parked") return "parked";
  if (thread.runState === "disconnected") return "disconnected";
  return "idle";
}

function currentBackgroundWork(
  thread: NormalizedApplicationThreadSummary,
  current: boolean,
): NormalizedApplicationThreadSummary["backgroundWork"] {
  return current &&
    thread.runState !== "disconnected" &&
    thread.runState !== "reconciling"
    ? thread.backgroundWork
    : undefined;
}

/** Shared accessible state name for the sidebar and peek panel. */
export function flatRowGlyphLabel(
  thread: NormalizedApplicationThreadSummary,
  backgroundWorkCurrent = true,
): string {
  const kind = flatRowGlyphKind(thread, backgroundWorkCurrent);
  const background = currentBackgroundWork(thread, backgroundWorkCurrent);
  if (kind === "unseen") {
    const counts = background && backgroundWorkCounts(background);
    return `Finished while you were away${counts ? ` · ${counts} still running` : ""}`;
  }
  if (
    (kind === "background-agents" || kind === "background-commands") &&
    background
  ) {
    return backgroundWorkLabel(background);
  }
  if (kind === "waiting") {
    return thread.runState === "waiting_for_approval"
      ? "Waiting for approval"
      : "Waiting for input";
  }
  if (
    kind === "automation" ||
    kind === "automation-paused" ||
    kind === "automation-finished" ||
    kind === "automation-sending"
  ) {
    const automation = threadAutomationHealth(thread, Date.now());
    if (automation) return automationIdentityLabel(automation);
  }
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** Icon node for a glyph kind; shared with the peek panel's state row. */
export function flatRowGlyphIcon(kind: FlatRowGlyphKind): React.ReactNode {
  switch (kind) {
    case "failed":
      return <CircleX size={14} strokeWidth={2.2} />;
    case "waiting":
      return <CircleHelp size={14} strokeWidth={2.2} />;
    case "running":
      return <span className="comet-spinner flat-row-spin" />;
    case "unseen":
      return (
        <span className="flat-row-unseen-dot" data-testid="flat-row-unseen-dot" />
      );
    case "background-agents":
      return (
        <span className="comet-spinner flat-row-spin flat-row-background-spin" />
      );
    case "background-commands":
      return <span className="flat-row-background-dot" />;
    case "draft":
      return <PencilLine size={14} strokeWidth={2} />;
    case "snoozed":
      return <Moon size={14} strokeWidth={2} />;
    case "automation-sending":
      return <AutomationGlyph glyph="spinner" tone="info" />;
    case "automation-paused":
      return <AutomationGlyph glyph="pause" />;
    case "automation-finished":
      return <AutomationGlyph glyph="finished" />;
    case "automation":
      return <AutomationGlyph glyph="repeat" />;
    case "parked":
      return <ArrowDownToDot size={14} strokeWidth={2} />;
    case "settled":
      return <CircleCheck size={14} strokeWidth={2} />;
    case "disconnected":
      return <span className="flat-row-idle-dot flat-row-idle-dot-hollow" />;
    case "idle":
      return <span className="flat-row-idle-dot" />;
  }
}

export interface FlatRowTime {
  readonly label: string;
  /** Rendered future-absolute (the row sits in a future-times group). */
  readonly future: boolean;
  /** A future-times stamp that is already due; colored warning. */
  readonly overdue: boolean;
}

function futureRowTime(thread: NormalizedApplicationThreadSummary): string | undefined {
  return thread.snoozedUntil ?? thread.automations.nextRunAt;
}

export function flatRowTime(
  thread: NormalizedApplicationThreadSummary,
  futureTimes: boolean,
  now = new Date(),
): FlatRowTime {
  if (thread.inventoryState === "settled") {
    return { label: shortRelativeTime(thread.stateChangedAt), future: false, overdue: false };
  }
  if (futureTimes) {
    const at = futureRowTime(thread);
    if (at !== undefined) {
      return {
        label: futureTimeLabel(at, now),
        future: true,
        overdue: new Date(at).getTime() <= now.getTime(),
      };
    }
  }
  // Missing wake in a future group (or any past bucket): past-relative on the
  // effective timestamp so inventory transitions do not strand the stamp.
  const effective = new Date(sidebarEffectiveTimestamp(thread)).toISOString();
  return { label: shortRelativeTime(effective), future: false, overdue: false };
}

export interface FlatRowContext {
  readonly label: string;
  readonly tone: "failure" | "attention" | "neutral";
}

/**
 * Card line-2 context slot; one string, priority failure > unknown outcome >
 * paused > schedule. Omit a deadline already shown in the trailing time slot.
 */
export function flatRowContext(
  thread: NormalizedApplicationThreadSummary,
  now = new Date(),
  displayedFutureTime?: string,
): FlatRowContext | undefined {
  const automation = thread.automations.totalCount > 0 ? thread.automations : undefined;
  const health = threadAutomationHealth(thread, now);
  if (
    thread.attention.automationContext === "failed" ||
    health?.kind === "failed"
  ) {
    return { label: "run failed", tone: "failure" };
  }
  if (health?.kind === "attention") return { label: "needs attention", tone: "attention" };
  if (health?.kind === "unknown") {
    return { label: "outcome unknown", tone: "attention" };
  }
  if (health?.kind === "paused" || health?.kind === "not_started") {
    return { label: health.label.toLowerCase(), tone: "neutral" };
  }
  if (automation?.nextRunAt !== undefined) {
    if (displayedFutureTime !== undefined &&
        Date.parse(automation.nextRunAt) === Date.parse(displayedFutureTime)) return undefined;
    return {
      label: `next ${futureTimeLabel(automation.nextRunAt, now)}`,
      tone: "neutral",
    };
  }
  if (
    thread.inventoryState === "snoozed" &&
    thread.snoozedUntil !== undefined
  ) {
    if (displayedFutureTime !== undefined &&
        Date.parse(thread.snoozedUntil) === Date.parse(displayedFutureTime)) return undefined;
    return {
      label: `wakes ${futureTimeLabel(thread.snoozedUntil, now)}`,
      tone: "neutral",
    };
  }
  return undefined;
}

interface RowBadge {
  readonly key: string;
  readonly chip: string;
  readonly label: string;
  readonly icon: React.ReactNode;
}

function buildBadges(
  thread: NormalizedApplicationThreadSummary,
  automation: AutomationHealth | undefined,
): RowBadge[] {
  const badges: RowBadge[] = [];
  // Parked rows suppress additive status badges. Durable fork,
  // task, and stash presence render separately in the row indicator group,
  // and the wake indicator lives there too, surviving parking until it is
  // acknowledged.
  if (thread.inventoryState !== "parked") {
    const automationFailed =
      thread.attention.automationContext === "failed" ||
      automation?.kind === "failed";
    if (thread.attention.queueFailure || automationFailed || automation?.kind === "attention") {
      const label = thread.attention.queueFailure
        ? automationFailed
          ? "Queued input and automation failed"
          : "Queued input failed"
        : automationFailed ? "Automation failed" : "Automation needs attention";
      badges.push({
        key: "alert",
        chip: "alert",
        label,
        icon: <TriangleAlert size={14} strokeWidth={2} />,
      });
    }
    // An unknown outcome paused scheduling until the user resolves it.
    if (automation?.kind === "unknown") {
      badges.push({
        key: "attention",
        chip: "attention",
        label: "Automation outcome unknown",
        icon: <TriangleAlert size={14} strokeWidth={2} />,
      });
    }
    if (thread.queuedInputCount > 0) {
      badges.push({
        key: "queued",
        chip: "queued",
        label: `${thread.queuedInputCount} queued`,
        icon: <ListPlus size={14} strokeWidth={2} />,
      });
    }
  }
  return badges;
}

export function FlatThreadRow({
  thread,
  density,
  showBackendBrand,
  backgroundWorkCurrent = true,
  futureTimes = false,
  selected = false,
  projectLabel,
  folderLabel,
  locationTag,
  environmentLabel,
  targetLabel,
  showProjectLabel = true,
  showEnvironmentLabel = false,
  showTargetLabel = false,
  fork,
  taskSummary,
  groupLabel,
  showCompactGroupLabel = false,
  mainInGroup,
  groupActivity,
  onGroupSelect,
  showCompactProjectLabel = false,
  onProjectSelect,
  onEnvironmentSelect,
  clickNamesToFilter = false,
  quickSwitchHint,
  actions,
  onSelect,
  onOpenQuestions,
  linkRef,
  selectAriaLabel,
  selectAriaCurrent,
  selectAriaHasPopup,
  selectAriaExpanded,
  selectAriaControls,
}: {
  readonly thread: NormalizedApplicationThreadSummary;
  readonly density: SidebarDensity;
  /** Render the thread's backend brand mark beside the state glyph. */
  readonly showBackendBrand: boolean;
  /** Live background counts require a current application connection. */
  readonly backgroundWorkCurrent?: boolean;
  /** The row sits in a future-times group; trailing time renders absolute. */
  readonly futureTimes?: boolean;
  readonly selected?: boolean;
  /**
   * The project, and its folder where the project has several on one
   * environment ("sedes › sedes-context"); renders only when provided.
   */
  readonly projectLabel?: string;
  /**
   * The folder that tells this row's location apart within its project
   * ("sedes-context"). A card shows it on its own when the project label is
   * suppressed because Scope or a stack already names the project.
   */
  readonly folderLabel?: string;
  /**
   * Compact rows grouped by project: what distinguishes this row's location
   * within its project, styled like the Projects-view row tag.
   */
  readonly locationTag?: string;
  /** Execution-environment presentation, already collision-qualified. */
  readonly environmentLabel?: string;
  /** Exact Target presentation, already collision-qualified. */
  readonly targetLabel?: string;
  /** Hide the label where the group header already carries project context. */
  readonly showProjectLabel?: boolean;
  readonly showEnvironmentLabel?: boolean;
  readonly showTargetLabel?: boolean;
  readonly fork?: FlatThreadRowForkInfo;
  /** Counts for tasks directly scoped to this thread. */
  readonly taskSummary?: FlatThreadRowTaskSummary;
  /** Persistent group label; compact rendering is reserved for stack faces. */
  readonly groupLabel?: string;
  /** Stack faces may identify their group without changing ordinary compact rows. */
  readonly showCompactGroupLabel?: boolean;
  readonly mainInGroup?: boolean;
  readonly groupActivity?: GroupActivity;
  readonly onGroupSelect?: () => void;
  /** Project-stack faces identify and may scope to their project. */
  readonly showCompactProjectLabel?: boolean;
  readonly onProjectSelect?: () => void;
  readonly onEnvironmentSelect?: () => void;
  readonly clickNamesToFilter?: boolean;
  /** Temporary primary-modifier hint replacing the trailing timestamp. */
  readonly quickSwitchHint?: {
    readonly ariaKey: string;
    readonly confirmation: boolean;
    readonly label: string;
  };
  /** Hover/keyboard-visible-focus action cluster; swaps with the trailing time like ThreadRow. */
  readonly actions?: React.ReactNode;
  readonly onSelect?: React.MouseEventHandler<HTMLButtonElement>;
  readonly onOpenQuestions?: React.MouseEventHandler<HTMLButtonElement>;
  readonly linkRef?: React.Ref<HTMLButtonElement>;
  /** Accessible activation semantics may be overridden for stack faces. */
  readonly selectAriaLabel?: string;
  readonly selectAriaCurrent?: "page" | false;
  readonly selectAriaHasPopup?: "dialog" | "menu";
  readonly selectAriaExpanded?: boolean;
  readonly selectAriaControls?: string;
}): React.JSX.Element {
  const quiet = thread.inventoryState === "parked" || thread.inventoryState === "settled";
  const unseen = thread.attention.unseenCompletion;
  const title = thread.title.text || "Untitled thread";
  const glyphKind = flatRowGlyphKind(thread, backgroundWorkCurrent);
  const glyphVisible = glyphKind !== "idle";
  const renderedGlyphLabel = flatRowGlyphLabel(thread, backgroundWorkCurrent);
  const now = new Date();
  const time = flatRowTime(thread, futureTimes, now);
  const context = density === "card" ? flatRowContext(
    thread,
    now,
    time.future && quickSwitchHint === undefined ? futureRowTime(thread) : undefined,
  ) : undefined;

  const badges = buildBadges(thread, threadAutomationHealth(thread, now));

  const rootClass = [
    "flat-row",
    density === "card" ? "flat-row-card" : "flat-row-compact",
    selected ? "flat-row-selected" : "",
    quiet ? "flat-row-quiet" : "",
    unseen ? "flat-row-unseen" : "",
    density === "card" && groupLabel ? "flat-row-card-has-group" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const glyph = (
    <span
      className="flat-row-glyph"
      data-glyph={glyphVisible ? glyphKind : undefined}
      role={glyphVisible ? "img" : undefined}
      aria-hidden={glyphVisible ? undefined : "true"}
      aria-label={glyphVisible ? renderedGlyphLabel : undefined}
      title={glyphVisible ? renderedGlyphLabel : undefined}
    >
      {glyphVisible ? flatRowGlyphIcon(glyphKind) : null}
    </span>
  );

  const brandMark = showBackendBrand ? (
    <span
      className="flat-row-brand"
      data-testid="flat-row-brand"
      role="img"
      aria-label={thread.backend.label.text}
      title={thread.backend.label.text}
    >
      <BackendBrandIcon brand={thread.backend.brand} size={14} />
    </span>
  ) : null;

  const badgeCluster =
    badges.length > 0 ? (
      <span className="flat-row-badges">
        {badges.map((badge) => (
          <span
            key={badge.key}
            className="flat-row-chip"
            data-chip={badge.chip}
            role="img"
            aria-label={badge.label}
            title={badge.label}
          >
            {badge.icon}
          </span>
        ))}
      </span>
    ) : undefined;

  const openTaskCount = taskSummary?.openCount ?? 0;
  const taskLabel = `${openTaskCount} open task${openTaskCount === 1 ? "" : "s"}`;
  const taskIndicator =
    openTaskCount > 0 ? (
      <span
        className="flat-row-indicator flat-row-task-indicator"
        data-indicator="task"
        data-testid="flat-row-task-indicator"
        role="img"
        aria-label={taskLabel}
        title={taskLabel}
      >
        <ListChecks size={14} strokeWidth={1.9} aria-hidden="true" />
      </span>
    ) : undefined;

  const questionLabel = `${thread.pendingQuestionCount} unanswered question${thread.pendingQuestionCount === 1 ? "" : "s"}`;
  const QuestionIndicator = onOpenQuestions ? "button" : "span";
  const questionIndicator = thread.pendingQuestionCount > 0 ? (
    <QuestionIndicator
      type={onOpenQuestions ? "button" : undefined}
      role={onOpenQuestions ? undefined : "img"}
      className="flat-row-indicator flat-row-question-indicator"
      data-indicator="question"
      data-testid="flat-row-question-indicator"
      aria-label={questionLabel}
      title={questionLabel}
      onClick={onOpenQuestions}
    >
      <MessageCircleQuestion size={14} strokeWidth={1.9} aria-hidden="true" />
    </QuestionIndicator>
  ) : undefined;

  const stashLabel = `${thread.stashedPromptCount} stashed prompt${thread.stashedPromptCount === 1 ? "" : "s"}`;
  const stashIndicator =
    thread.stashedPromptCount > 0 ? (
      <span
        className="flat-row-indicator flat-row-stash-indicator"
        data-indicator="stash"
        data-testid="flat-row-stash-indicator"
        role="img"
        aria-label={stashLabel}
        title={stashLabel}
      >
        <ArchiveRestore size={14} strokeWidth={1.9} aria-hidden="true" />
      </span>
    ) : undefined;

  const bookmarkLabel = `${thread.turnBookmarkCount} bookmarked turn${thread.turnBookmarkCount === 1 ? "" : "s"}`;
  const bookmarkIndicator =
    thread.turnBookmarkCount > 0 ? (
      <span
        className="flat-row-indicator flat-row-bookmark-indicator"
        data-indicator="bookmark"
        data-testid="flat-row-bookmark-indicator"
        role="img"
        aria-label={bookmarkLabel}
        title={bookmarkLabel}
      >
        <Bookmark size={14} strokeWidth={1.9} aria-hidden="true" />
      </span>
    ) : undefined;

  const workpadLabel = `${thread.nonArchivedWorkpadCount} workpad${thread.nonArchivedWorkpadCount === 1 ? "" : "s"}`;
  const workpadIndicator = thread.nonArchivedWorkpadCount > 0 ? (
    <span
      className="flat-row-indicator flat-row-workpad-indicator"
      data-indicator="workpad"
      data-testid="flat-row-workpad-indicator"
      role="img"
      aria-label={workpadLabel}
      title={workpadLabel}
    >
      <NotepadText size={14} strokeWidth={1.9} aria-hidden="true" />
    </span>
  ) : undefined;

  const terminalLabel = `${thread.terminalSummary.runningCount} running terminal${thread.terminalSummary.runningCount === 1 ? "" : "s"}, ${thread.terminalSummary.retainedCount} retained`;
  const terminalIndicator =
    thread.terminalSummary.retainedCount > 0 ? (
      <span
        className="flat-row-indicator flat-row-terminal-indicator"
        data-indicator="terminal"
        data-testid="flat-row-terminal-indicator"
        role="img"
        aria-label={terminalLabel}
        title={terminalLabel}
      >
        <TerminalIcon size={14} strokeWidth={1.9} aria-hidden="true" />
      </span>
    ) : undefined;

  // Pending wake attention is a row indicator, not a status badge: it packs
  // into the trailing icon list like fork/task/stash and stays visible while
  // the thread is parked until the wake is acknowledged.
  const wakeIndicator = thread.attention.wake ? (
    <span
      className="flat-row-indicator flat-row-wake-indicator"
      data-indicator="wake"
      data-testid="flat-row-wake-indicator"
      role="img"
      aria-label="Woke"
      title="Woke"
    >
      <AlarmClock size={14} strokeWidth={2} aria-hidden="true" />
    </span>
  ) : undefined;

  const forkCount = fork?.isChild ? undefined : fork?.descendantCount;
  const forkLabel = fork?.isChild
    ? fork.sourceTitle
      ? `Fork of ${fork.sourceTitle}`
      : "Forked thread"
    : forkCount && forkCount > 0
      ? `${forkCount} fork${forkCount === 1 ? "" : "s"}`
      : undefined;
  const forkIndicator = forkLabel ? (
    <span
      className="flat-row-indicator flat-row-fork-indicator"
      data-indicator="fork"
      data-testid="flat-row-fork-indicator"
      role="img"
      aria-label={forkLabel}
      title={forkLabel}
    >
      <Split className="fork-split-icon" size={14} strokeWidth={1.8} aria-hidden="true" />
      {forkCount !== undefined && (
        <span className="flat-row-indicator-count" aria-hidden="true">
          {forkCount}
        </span>
      )}
    </span>
  ) : undefined;

  const indicatorGroup =
    wakeIndicator ||
    forkIndicator ||
    taskIndicator ||
    stashIndicator ||
    bookmarkIndicator ||
    workpadIndicator ||
    terminalIndicator ? (
      <span className="flat-row-indicators" data-testid="flat-row-indicators">
        {wakeIndicator}
        {forkIndicator}
        {taskIndicator}
        {stashIndicator}
        {bookmarkIndicator}
        {workpadIndicator}
        {terminalIndicator}
      </span>
    ) : undefined;

  // Compact rows skip the project label — it is rarely needed when most
  // installs use one project. Card density shows it on line 2 with the same
  // folder icon and muted styling as the thread header's project row; where
  // Scope or a stack already names the project, only the folder remains.
  const projectIsInteractive = clickNamesToFilter && onProjectSelect !== undefined;
  const ProjectLabel = projectIsInteractive ? "button" : "span";
  const projectShown =
    density === "card" && showProjectLabel && projectLabel !== undefined;
  const projectMeta = projectShown ? (
      <ProjectLabel
        type={projectIsInteractive ? "button" : undefined}
        onClick={projectIsInteractive ? onProjectSelect : undefined}
        aria-label={
          projectIsInteractive
            ? `Filter threads by project ${projectLabel}`
            : undefined
        }
        className={`thread-project flat-row-project${projectIsInteractive ? " flat-row-location-filter" : ""}`}
        data-testid="flat-row-project"
        title={
          projectIsInteractive ? `Filter by ${projectLabel}` : projectLabel
        }
      >
        <Folder size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="thread-project-name flat-row-filter-name">{projectLabel}</span>
      </ProjectLabel>
    ) : density === "card" && folderLabel !== undefined ? (
      <span
        className="thread-project flat-row-project"
        data-testid="flat-row-folder"
        title={folderLabel}
      >
        <Folder size={13} strokeWidth={1.8} aria-hidden="true" />
        <span className="thread-project-name">{folderLabel}</span>
      </span>
    ) : undefined;
  const environmentIsInteractive = clickNamesToFilter && onEnvironmentSelect !== undefined;
  const EnvironmentLabel = environmentIsInteractive ? "button" : "span";
  const environmentMeta =
    density === "card" &&
    showEnvironmentLabel &&
    environmentLabel !== undefined ? (
      <EnvironmentLabel
        type={environmentIsInteractive ? "button" : undefined}
        onClick={environmentIsInteractive ? onEnvironmentSelect : undefined}
        aria-label={
          environmentIsInteractive
            ? `Filter threads by environment ${environmentLabel}`
            : undefined
        }
        className={`flat-row-location-part flat-row-environment${environmentIsInteractive ? " flat-row-location-filter" : ""}`}
        data-testid="flat-row-environment"
        title={
          environmentIsInteractive ? `Filter by ${environmentLabel}` : environmentLabel
        }
      >
        <Server size={12} strokeWidth={1.8} aria-hidden="true" />
        <span className="flat-row-filter-name">{environmentLabel}</span>
      </EnvironmentLabel>
    ) : undefined;
  const targetMeta =
    showTargetLabel && targetLabel !== undefined ? (
      <span
        className="flat-row-location-part flat-row-target"
        data-testid="flat-row-target"
        title={targetLabel}
      >
        <Box size={12} strokeWidth={1.8} aria-hidden="true" />
        <span>{targetLabel}</span>
      </span>
    ) : undefined;
  const locationMeta =
    projectMeta || environmentMeta || targetMeta ? (
      <span className="flat-row-location" data-testid="flat-row-location">
        {projectMeta}
        {environmentMeta}
        {targetMeta}
      </span>
    ) : undefined;

  // Wake/fork/task/stash indicators belong with the trailing metadata rather
  // than the flexible title/status content. This lets the icons pack against
  // the timestamp with no empty per-indicator slots in either density.
  const trailing = (
    <>
      {questionIndicator}
      <div className="flat-row-trailing">
        <div className="flat-row-default-trailing">
          {indicatorGroup}
          <span
            className="flat-row-time"
            data-testid="flat-row-time"
            data-shortcut={
              quickSwitchHint === undefined
                ? undefined
                : quickSwitchHint.confirmation
                  ? "confirmation"
                  : "true"
            }
            data-future={time.future ? "true" : undefined}
            data-overdue={time.overdue ? "true" : undefined}
            title={
              quickSwitchHint === undefined
                ? time.label
                : `Switch to ${title} with ${quickSwitchHint.label}`
            }
          >
            {quickSwitchHint?.label ?? time.label}
          </span>
        </div>
        {actions !== undefined && (
          <div className="flat-row-actions">{actions}</div>
        )}
      </div>
    </>
  );

  const groupBadge = groupLabel && (
    <span className="flat-row-group-badges">
      {groupActivity && backgroundWorkCurrent && (
        <GroupActivityBadge {...groupActivity} faceId={thread.id} />
      )}
      <button
        type="button"
        className="flat-row-group"
        title={`Filter by ${groupLabel}`}
        aria-label={`Filter threads by group ${groupLabel}`}
        onClick={onGroupSelect}
      >
        {groupLabel}
      </button>
    </span>
  );
  const rowTitle = (
    <>
      <span className="flat-row-title">{title}</span>
      <TurnActionBadge thread={thread} />
      {mainInGroup && <span className="flat-row-main">Main</span>}
    </>
  );

  if (density === "compact") {
    return (
      <div
        className={rootClass}
        data-testid="flat-thread-row"
        data-density="compact"
        data-selected={selected ? "true" : "false"}
      >
        <button
          ref={linkRef}
          type="button"
          className="flat-row-link"
          data-testid="thread-row-link"
          aria-label={selectAriaLabel}
          aria-current={
            selectAriaCurrent === false
              ? undefined
              : (selectAriaCurrent ?? (selected ? "page" : undefined))
          }
          aria-haspopup={selectAriaHasPopup}
          aria-expanded={selectAriaExpanded}
          aria-controls={selectAriaControls}
          aria-keyshortcuts={quickSwitchHint?.ariaKey}
          onClick={onSelect}
        >
          {glyph}
          {brandMark}
          {rowTitle}
          {locationTag && (
            <span
              className="thread-row-location"
              data-testid="thread-row-location"
              title={locationTag}
            >
              {locationTag}
            </span>
          )}
          {badgeCluster}
          {targetMeta}
        </button>
        {showCompactGroupLabel && groupBadge}
        {projectLabel && showCompactProjectLabel && (
          <button
            type="button"
            className="flat-row-group"
            title={`Filter by ${projectLabel}`}
            aria-label={`Filter threads by project ${projectLabel}`}
            onClick={onProjectSelect}
          >
            {projectLabel}
          </button>
        )}
        {trailing}
      </div>
    );
  }

  const separateLocationControls =
    (projectIsInteractive && projectShown) ||
    (environmentIsInteractive && environmentMeta !== undefined);
  const cardMetadata = (
    <span className="flat-row-line2">
      {locationMeta}
      {badgeCluster}
      {context && (
        <span
          className="flat-row-context"
          data-testid="flat-row-context"
          data-tone={context.tone}
        >
          {context.label}
        </span>
      )}
    </span>
  );
  const cardButton = (
    <button
      ref={linkRef}
      type="button"
      className="flat-row-link"
      data-testid="thread-row-link"
      aria-label={selectAriaLabel}
      aria-current={
        selectAriaCurrent === false
          ? undefined
          : (selectAriaCurrent ?? (selected ? "page" : undefined))
      }
      aria-haspopup={selectAriaHasPopup}
      aria-expanded={selectAriaExpanded}
      aria-controls={selectAriaControls}
      aria-keyshortcuts={quickSwitchHint?.ariaKey}
      onClick={onSelect}
    >
      <span className="flat-row-line1">
        {glyph}
        {brandMark}
        {rowTitle}
      </span>
      {!separateLocationControls && cardMetadata}
    </button>
  );

  return (
    <div
      className={rootClass}
      data-testid="flat-thread-row"
      data-density="card"
      data-selected={selected ? "true" : "false"}
    >
      {separateLocationControls ? (
        <div className="flat-row-card-content">
          {cardButton}
          {cardMetadata}
        </div>
      ) : (
        cardButton
      )}
      {groupBadge}
      {trailing}
    </div>
  );
}
