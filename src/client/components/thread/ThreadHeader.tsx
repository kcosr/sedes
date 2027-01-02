import { ThreadPlaybackMenu } from "../../voice/ThreadPlaybackMenu.js";
import { leaveArchivedThread } from "../../operations/thread-archive.js";
import { useThreadRename, ThreadRenameEditor } from "../../operations/thread-rename.js";
import { ThreadDelegationDialog } from "./ThreadDelegationDialog.js";
import { ThreadEnvironmentVariables } from "../environment-variables/ThreadEnvironmentVariables.js";
import { runThreadCreation, runThreadFork } from "../../operations/thread-creation.js";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  NormalizedApplicationSnapshot,
  NormalizedThreadSnapshot,
  NormalizedWorkspaceSummary,
  OpenTaskDisposition,
  ThreadArchiveImpact,
} from "../../../shared/index.js";
import { TurnActionStatus } from "./TurnActionStatus.js";
import { parkWhenDone, turnActionLabel } from "../../../shared/thread-parking.js";
import { settleWhenDoneDescription, useThreadParkDescription } from "./inventory-action-labels.js";
import { DEFAULT_THREAD_TITLE } from "../../../shared/index.js";
import {
  automationsPath,
  navigate,
} from "../../app/router.js";
import type { ConnectionState } from "../../api/EventStreamTransport.js";
import type {
  ApplicationClientState,
  ApplicationClientStore,
  ThreadInventoryAction,
} from "../../stores/ApplicationClientStore.js";
import {
  sameSelectedFields,
  useApplicationStoreSelector,
} from "../../stores/use-application-store-selector.js";
import type {
  ThreadClientStore,
  ThreadClientState,
  TurnForkAttempt,
} from "../../stores/ThreadClientStore.js";
import { ProviderFeatureThreadDetails } from "../../provider-features/registry.js";
import {
  AlarmClock,
  AlarmClockOff,
  Archive,
  ArchiveRestore,
  ArrowDownToDot,
  ArrowUpFromDot,
  Braces,
  ChartColumn,
  ChevronDown,
  CircleCheck,
  CopyPlus,
  FolderInput,
  PanelTop,
  Pin,
  Repeat,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  Shrink,
  Split,
  Undo2,
  Wrench,
} from "lucide-react";
import { Button } from "@client/components/ui/button";
import {
  threadAutomationHealth,
  automationIdentityGlyph,
} from "../../automation/automation-health.js";
import { threadAutomationStatusText } from "../../automation/automation-text.js";
import { AutomationGlyph } from "../automation/AutomationGlyph.js";
import "./automation-thread-button.css";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemDescription,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuValue,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@client/components/ui/dropdown-menu";
import { menuDescriptionClass } from "@client/components/ui/floating";
import { cn } from "@client/lib/utils";
import { useTouchDensity } from "../../app/use-touch-density.js";
import { SessionStatsDialog } from "./SessionStatsDialog.js";
import { SnoozeDialog } from "./SnoozeDialog.js";
import {
  ThreadModelPickerDialog,
  ThreadSettingsMenuItems,
} from "./ThreadSettingsControls.js";
import {
  AgentToolSettingsDialog,
  agentToolPolicySummary,
} from "./AgentToolSettingsDialog.js";
import { latestTurnForkDecision } from "../../lineage/latest-turn-fork.js";
import { useArchiveThreadAction } from "./ArchiveChoicesDialog.js";
import {
  ExecutionWorkspaceDeleteDialog,
  type IsolatedWorkspace,
} from "./ExecutionWorkspaceActions.js";
import { ExecutionWorkspaceMenu } from "./ExecutionWorkspaceMenu.js";
import { ThreadReplyViewMenu } from "./ThreadReplyViewMenu.js";
import { dropdownMenuParts } from "./menu-parts.js";
import { useMediaQuery } from "../../app/use-media-query.js";
import { NavigationControlsContext } from "../../app/navigation-controls.js";
import { SIDEBAR_NAV_MEDIA_QUERY } from "../SidebarNavTrigger.js";

/**
 * Below this width a phone header gives its toolbar toggle to Thread
 * actions, so the title keeps its room beside the touch-sized buttons.
 */
const NARROW_HEADER_MEDIA_QUERY = "(max-width: 419px)";
import {
  ParkImpactDialog,
  parkNeedsConfirmation,
} from "./ParkImpactDialog.js";
import { ForceResetDialog } from "./ForceResetDialog.js";
import { TurnBookmarksMenu } from "./TurnBookmarksMenu.js";
import { workspaceDisplayLabel } from "../../app/sidebar-scope-presentation.js";
import { describeProjectLocations } from "../../app/project-locations.js";
import {
  PanelChrome,
  type PanelChromeControls,
} from "../../workspace-panels/PanelChrome.js";
import { ThreadHeading, useThreadHeaderTint } from "./ThreadHeading.js";
import {
  THREAD_CONFIGURATION_COPY_LABEL,
  THREAD_CONFIGURATION_COPY_PENDING_ACCESSIBLE_LABEL,
  THREAD_CONFIGURATION_COPY_TITLE,
} from "./thread-configuration-copy-labels.js";
import { ThreadWorktreePicker } from "./ThreadWorktreePicker.js";
import { useDelayedUnavailableConnection } from "../../app/use-delayed-connection-status.js";

const SHEET_DIALOG_HANDOFF_DELAY_MS = 260;
const noProjects: NormalizedApplicationSnapshot["projects"] = [];
const noWorkspaces: NormalizedApplicationSnapshot["workspaces"] = [];
const noEnvironments: NormalizedApplicationSnapshot["environments"] = [];

/** A disabled row's short reason; the row's title carries the full one. */
function ReasonShortcut({ reason }: { readonly reason: string }) {
  return (
    <DropdownMenuValue aria-hidden="true">{reason}</DropdownMenuValue>
  );
}

/** A non-focusable status line inside the menu, e.g. a failed action. */
function MenuNote({ children }: { readonly children: ReactNode }) {
  return (
    <p
      role="alert"
      className={cn(menuDescriptionClass, "m-0 px-2 py-1.5 text-destructive")}
    >
      {children}
    </p>
  );
}

// Memoized: all props are stable references (or primitives) across
// unrelated thread-store updates, so composer/draft/notice churn should not
// re-render the header.
export const ThreadHeader = memo(function ThreadHeader({
  active = true,
  store,
  applicationStore,
  snapshot,
  connection,
  authoritative,
  forkAttempts,
  actionPending,
  panelControls,
  findOpen,
  findButtonRef,
  onFindOpenChange,
  chatWidthControl,
  bookmarks,
  bookmarkStatus,
  bookmarkRevision,
  bookmarkError,
  pendingBookmarkTurnIds,
  onSelectBookmarkTurn,
}: {
  active?: boolean;
  store: ThreadClientStore;
  applicationStore: ApplicationClientStore;
  snapshot: NormalizedThreadSnapshot;
  connection: ConnectionState;
  authoritative: boolean;
  forkAttempts: Readonly<Record<string, TurnForkAttempt>>;
  actionPending: boolean;
  panelControls?: PanelChromeControls;
  findOpen: boolean;
  findButtonRef: RefObject<HTMLButtonElement | null>;
  onFindOpenChange: (open: boolean) => void;
  chatWidthControl?: ReactNode;
  bookmarks: ThreadClientState["bookmarks"];
  bookmarkStatus: ThreadClientState["bookmarkStatus"];
  bookmarkRevision: number;
  bookmarkError?: string;
  pendingBookmarkTurnIds: ThreadClientState["pendingBookmarkTurnIds"];
  onSelectBookmarkTurn: (turnId: string) => boolean;
}): React.JSX.Element {
  const selectHeaderApplication = useCallback(
    (state: ApplicationClientState) => ({
      projects: state.snapshot?.projects,
      workspaces: state.snapshot?.workspaces,
      environments: state.snapshot?.environments,
      executionTargets: state.snapshot?.executionTargets,
      lineageFamily: state.snapshot?.lineageFamilies.find(
        ({ sourceThreadId }) => sourceThreadId === snapshot.thread.id,
      ),
      applicationThread: state.snapshot?.threads.find(
        ({ id }) => id === snapshot.thread.id,
      ),
      connection: state.connection,
      authoritative: state.authoritative,
      pendingThreadConfigurationCopySourceIds:
        state.pendingThreadConfigurationCopySourceIds,
    }),
    [snapshot.thread.id],
  );
  const application = useApplicationStoreSelector(
    applicationStore,
    selectHeaderApplication,
    sameSelectedFields,
  );
  // Under the density switch Thread actions is a bottom sheet with 44px
  // rows, and it also carries the thread settings the composer hides.
  const sheet = useTouchDensity();
  const mobileLayout = useMediaQuery(SIDEBAR_NAV_MEDIA_QUERY);
  const narrowHeader = useMediaQuery(NARROW_HEADER_MEDIA_QUERY);
  const navigationControls = useContext(NavigationControlsContext);
  const titleEdit = useThreadRename(applicationStore, snapshot.thread, "header");
  const renaming = active && Boolean(titleEdit.edit);
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  useEffect(() => {
    if (findOpen) setMobileToolsOpen(true);
  }, [findOpen]);
  const setToolbarOpen = (open: boolean) => {
    if (!open) onFindOpenChange(false);
    setMobileToolsOpen(open);
  };
  const [actionsOpen, setActionsOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [forceResetOpen, setForceResetOpen] = useState(false);
  const [parkImpact, setParkImpact] = useState<ThreadArchiveImpact>();
  const [parkChoicesOpen, setParkChoicesOpen] = useState(false);
  const [sessionStatsOpen, setSessionStatsOpen] = useState(false);
  const [agentToolsOpen, setAgentToolsOpen] = useState(false);
  const [delegationOpen, setDelegationOpen] = useState(false);
  const [environmentVariablesOpen, setEnvironmentVariablesOpen] = useState(false);
  const [workspaceDeleteTarget, setWorkspaceDeleteTarget] =
    useState<IsolatedWorkspace>();
  const [workspaceDeletePending, setWorkspaceDeletePending] = useState(false);
  const [workspaceDeleteError, setWorkspaceDeleteError] = useState("");
  const [inventoryPending, setInventoryPending] = useState(false);
  const [inventoryError, setInventoryError] = useState("");
  const [pinPending, setPinPending] = useState(false);
  const [pinError, setPinError] = useState("");
  const pinRequestPending = useRef(false);
  const [localConfigurationCopyPending, setConfigurationCopyPending] =
    useState(false);
  const configurationCopyPending =
    localConfigurationCopyPending ||
    application.pendingThreadConfigurationCopySourceIds.includes(
      snapshot.thread.id,
    );
  const showUnavailableConnection = useDelayedUnavailableConnection(connection);
  /** Focus target when the snooze / session-stats dialogs close — they are
      opened from menu rows that unmount with the menu. */
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const titleTrigger = useRef<HTMLButtonElement>(null);
  const restoreTitleFocus = useRef(false);
  const afterActionsClose = useRef<(() => void) | undefined>(undefined);
  const applicationActionPending = connection !== "connected" || inventoryPending || actionPending;
  const applicationActionsDisabled = applicationActionPending || !snapshot.thread.available;
  const disabled = applicationActionsDisabled ||
    snapshot.runState === "disconnected" || snapshot.runState === "reconciling";
  // The short reason a row is disabled by the thread's state, not by its
  // own capability.
  const busyReason =
    connection !== "connected" || snapshot.runState === "disconnected"
      ? "Offline"
      : !snapshot.thread.available
        ? "Unavailable"
        : snapshot.runState === "reconciling"
          ? "Syncing"
          : "Busy";
  const rename = snapshot.capabilities.operations.find(
    ({ id }) => id === "rename",
  );
  const attachAutomation = snapshot.capabilities.operations.find(
    ({ id }) => id === "attach_automation",
  );
  const compact = snapshot.capabilities.operations.find(
    ({ id }) => id === "compact",
  );
  const moveDraft = snapshot.capabilities.operations.find(
    ({ id }) => id === "move_draft",
  );
  const park = snapshot.capabilities.operations.find(({ id }) => id === "park");
  const parkLabel = park?.label.text ?? "Park";
  const whenDone = parkLabel === parkWhenDone.label;
  const scheduled = snapshot.thread.pendingAction;
  const parkDescription = useThreadParkDescription(whenDone);
  const parkDisabled = applicationActionsDisabled || park?.available !== true;
  const settleAction = snapshot.thread.inventoryState === "settled" ? "unsettle" : "settle";
  const settle = snapshot.capabilities.operations.find(({ id }) => id === settleAction);
  const settleDisabled = applicationActionPending || settle?.available !== true;
  const snooze = snapshot.capabilities.operations.find(
    ({ id }) => id === "snooze",
  );
  const archive = snapshot.capabilities.operations.find(
    ({ id }) => id === "archive",
  );
  const projects = application.projects ?? noProjects;
  const workspaceCatalog = application.workspaces ?? noWorkspaces;
  const environments = application.environments ?? noEnvironments;
  const workspaces = workspaceCatalog.filter(
    ({ environmentId }) => environmentId === snapshot.environment.id,
  );
  const showEnvironmentLabel = environments.length > 1;
  const applicationWorkspace = workspaceCatalog.find(
    ({ id }) => id === snapshot.workspace.id,
  );
  // The snapshot lists active locations only; a thread in a removed one
  // still names its project while that project is active.
  const locationCatalog = useMemo(
    () =>
      applicationWorkspace
        ? workspaceCatalog
        : [...workspaceCatalog, snapshot.workspace],
    [applicationWorkspace, workspaceCatalog, snapshot.workspace],
  );
  const projectLocations = useMemo(
    () =>
      describeProjectLocations({
        projects,
        workspaces: locationCatalog,
        environments,
      }),
    [projects, locationCatalog, environments],
  );
  // Every choice shares the thread's environment, so the path tells them apart.
  const draftLocationLabel = (workspace: NormalizedWorkspaceSummary): string =>
    projectLocations.projectPathLabel(workspace.id) ??
    workspace.displayPath.text;
  const headerEnvironmentTintStyle = useThreadHeaderTint(
    environments,
    snapshot.environment.id,
  );
  const projectContextLabel =
    projectLocations.projectFolderLabel(snapshot.workspace.id, {
      includeEnvironment: showEnvironmentLabel,
    }) ??
    workspaceDisplayLabel({
      workspace: applicationWorkspace ?? snapshot.workspace,
      workspaces: workspaceCatalog,
      environments,
      includeEnvironment:
        showEnvironmentLabel && snapshot.environment.kind !== "local",
    });
  const executionTargets = application.executionTargets ?? [];
  const executionTarget = executionTargets.find(
    ({ id }) => id === snapshot.thread.targetId,
  );
  const executionTargetLabel =
    executionTarget?.label.text ?? snapshot.capabilities.backend.label.text;
  const familyDescendantCount = application.lineageFamily?.descendantCount ?? 0;
  const applicationPin = application.applicationThread;
  useEffect(() => {
    if (applicationPin) {
      store.observePublishedBookmarkRevision(applicationPin.bookmarkRevision);
    }
  }, [applicationPin?.bookmarkRevision, store]);
  const applicationThreadSummary = {
    ...snapshot.thread,
    ...(whenDone && snapshot.activeTurnId ? { inventoryTurnId: snapshot.activeTurnId } : {}),
    // A freshly created thread can render before its first application
    // upsert. Its principal-owned pin state starts at the durable defaults.
    pinned: applicationPin?.pinned ?? false,
    pinRevision: applicationPin?.pinRevision ?? 0,
    preferredWorktreeRevision: applicationPin?.preferredWorktreeRevision ?? 0,
    preferredWorktree: applicationPin?.preferredWorktree ?? null,
    groupId: applicationPin?.groupId ?? null,
    groupAssignmentRevision: applicationPin?.groupAssignmentRevision ?? 0,
    bookmarkRevision: applicationPin?.bookmarkRevision ?? bookmarkRevision,
    turnBookmarkCount: applicationPin?.turnBookmarkCount ?? bookmarks.length,
    terminalSummary: applicationPin?.terminalSummary ?? {
      runningCount: 0,
      retainedCount: 0,
    },
    stashedPromptCount: snapshot.stashes.length,
    nonArchivedWorkpadCount: applicationPin?.nonArchivedWorkpadCount ?? 0,
    pendingQuestionCount: applicationPin?.pendingQuestionCount ?? 0,
    attention: {
      wake: snapshot.attention.wake ? {
        wokeAt: snapshot.attention.wake.wokeAt,
        ...(snapshot.attention.wake.text && { hasReminder: true as const }),
      } : null,
      automationContext: snapshot.attention.automationContexts.some((context) => context.outcome === "failed") ? "failed" as const : snapshot.attention.automationContexts.length ? "triggered" as const : null,
      unseenCompletion: null,
      queueFailure: Boolean(snapshot.attention.queueFailure),
    },
  };
  const automationNow = new Date();
  const togglePin = () => {
    if (pinRequestPending.current) return;
    pinRequestPending.current = true;
    setPinPending(true);
    setPinError("");
    void applicationStore
      .setThreadPinned(applicationThreadSummary, !applicationThreadSummary.pinned)
      .catch((error: unknown) => {
        setPinError(
          error instanceof Error
            ? error.message
            : "The thread pin could not be updated.",
        );
      })
      .finally(() => {
        pinRequestPending.current = false;
        setPinPending(false);
      });
  };
  const automationState = threadAutomationHealth(
    applicationThreadSummary,
    automationNow,
  );
  // Archive directly when the authoritative impact leaves nothing to decide;
  // otherwise the choices dialog opens with that impact.
  const archiveDisabled = application.connection !== "connected" || !application.authoritative ||
    inventoryPending || actionPending || archive?.available !== true;
  const archiveAction = useArchiveThreadAction({
    thread: applicationThreadSummary,
    store: applicationStore,
    descendantCount: familyDescendantCount,
    disabled: archiveDisabled,
    onPendingChange: setInventoryPending,
    onArchived: (_choice, ids) => {
      setActionsOpen(false);
      if (!leaveArchivedThread(ids)) return;
      if (mobileLayout) navigationControls?.openDrawer();
    },
    returnFocusRef: actionsTrigger,
  });
  const latestFork = latestTurnForkDecision({
    status: "ready",
    connection,
    authoritative,
    snapshot,
    forkAttempts,
  });
  const latestForkUnavailableReason =
    disabled && latestFork.available
      ? "Wait for the current thread action to finish."
      : latestFork.unavailableReason;
  const variableForkNeedsRecovery = latestFork.attempt?.phase === "request_failed" || latestFork.attempt?.phase === "recovery_required";
  const latestForkUnavailableDescriptionId = `latest-fork-unavailable-${snapshot.thread.id}`;
  useEffect(() => {
    if (!active || renaming || !restoreTitleFocus.current) return;
    restoreTitleFocus.current = false;
    titleTrigger.current?.focus();
  }, [active, renaming]);

  const mutateInventory = async (
    action: ThreadInventoryAction,
    options?: {
      readonly snoozedUntil?: string;
      readonly wakeReminder?: string;
      readonly openTaskDisposition?: OpenTaskDisposition;
      readonly expectedOpenTaskSnapshot?: string;
      readonly expectedStashedPromptCount?: number;
    },
  ) => {
    setInventoryPending(true);
    setInventoryError("");
    try {
      await applicationStore.mutateInventory(
        applicationThreadSummary,
        action,
        options,
      );
      setActionsOpen(false);
    } catch (error) {
      setInventoryError(
        error instanceof Error
          ? error.message
          : "The thread could not be updated.",
      );
      throw error;
    } finally {
      setInventoryPending(false);
    }
  };

  // Rows whose action reports back (inventory changes, compact) keep the menu
  // open until it succeeds, so a failure stays readable beside them.
  const keepOpen = (action: () => void) => (event: Event) => {
    event.preventDefault();
    action();
  };

  const closeActionsBefore = (action: () => void) => {
    if (!sheet) {
      setActionsOpen(false);
      action();
      return;
    }
    afterActionsClose.current = action;
    setActionsOpen(false);
  };

  useEffect(() => {
    if (actionsOpen || !afterActionsClose.current) return;
    const pending = afterActionsClose.current;
    afterActionsClose.current = undefined;
    const timer = setTimeout(pending, SHEET_DIALOG_HANDOFF_DELAY_MS);
    return () => clearTimeout(timer);
  }, [actionsOpen]);

  const requestPark = async () => {
    setInventoryPending(true);
    setInventoryError("");
    try {
      const impact = await applicationStore.getThreadArchiveImpact(
        snapshot.thread.id,
      );
      if (!parkNeedsConfirmation(impact)) {
        await mutateInventory("park", { expectedStashedPromptCount: 0 });
        return;
      }
      closeActionsBefore(() => {
        setParkImpact(impact);
        setParkChoicesOpen(true);
      });
    } catch (error) {
      setInventoryError(
        error instanceof Error
          ? error.message
          : "Unfinished work could not be checked.",
      );
    } finally {
      setInventoryPending(false);
    }
  };

  const createFromSettings = () => {
    if (configurationCopyPending || !snapshot.thread.available) return;
    setConfigurationCopyPending(true);
    closeActionsBefore(() => {
      void runThreadCreation({
        message: "Creating thread…",
        create: async () => (await applicationStore.createThreadFromSettings(
          snapshot.thread.id, { title: DEFAULT_THREAD_TITLE },
        )).threadId,
      }).finally(() => setConfigurationCopyPending(false));
    });
  };

  const sharedPanelControls: PanelChromeControls | undefined = panelControls
    ? {
        ...(panelControls.onClose !== undefined
          ? { onClose: panelControls.onClose }
          : {}),
        ...(panelControls.closeAction !== undefined
          ? { closeAction: panelControls.closeAction }
          : {}),
        ...(panelControls.region !== undefined
          ? { region: panelControls.region }
          : {}),
        ...(panelControls.renderMenuItems !== undefined
          ? { renderMenuItems: panelControls.renderMenuItems }
          : {}),
      }
    : undefined;

  return (
    <>
      <PanelChrome
        className="thread-header"
        panelTitle="Chat"
        controls={sharedPanelControls}
        environmentTintStyle={headerEnvironmentTintStyle}
        leading={
          <ThreadHeading
            backend={snapshot.capabilities.backend}
            mobile={mobileLayout}
            title={renaming ? (
              <ThreadRenameEditor rename={titleEdit} className="rename-form"
                onKeyboardFinish={() => { restoreTitleFocus.current = true; }} />
            ) : rename ? (
              <button
                ref={titleTrigger}
                className="title-button"
                disabled={disabled || !rename.available}
                title={rename.unavailableReason?.text}
                onClick={titleEdit.begin}
              >
                <h1>{snapshot.thread.title.text || "Untitled thread"}</h1>
              </button>
            ) : (
              <h1>{snapshot.thread.title.text || "Untitled thread"}</h1>
            )}
            status={showUnavailableConnection ? (
              <span
                className={`connection-dot ${connection}`}
                role="img"
                aria-label={`Thread ${connection}`}
                title={connection}
              />
            ) : null}
            context={
              renaming
                ? undefined
                : {
                    projectLabel: projectContextLabel,
                    targetLabel: executionTargetLabel,
                    targetAvailable: executionTarget?.available,
                  }
            }
            worktree={
              <ThreadWorktreePicker
                api={applicationStore.api}
                thread={applicationThreadSummary}
                workspaceId={snapshot.workspace.id}
              />
            }
          />
        }
        panelActions={
          <div
            className="thread-tools-shell"
            data-mobile-open={mobileToolsOpen}
          >
            <div
              id={`thread-toolbar-${snapshot.thread.id}`}
              className="thread-controls"
              data-testid="thread-controls"
              hidden={mobileLayout && !mobileToolsOpen}
            >
              <Button
                ref={findButtonRef}
                variant={findOpen ? "secondary" : "ghost"}
                size="icon"
                className="thread-find-trigger"
                aria-label="Find in thread"
                aria-expanded={findOpen}
                aria-controls={`thread-find-${snapshot.thread.id}`}
                title="Find in thread"
                onClick={() => onFindOpenChange(!findOpen)}
              >
                <Search size={16} strokeWidth={1.8} />
              </Button>
              {chatWidthControl}
              {mobileLayout && (
                <ThreadWorktreePicker
                  api={applicationStore.api}
                  thread={applicationThreadSummary}
                  workspaceId={snapshot.workspace.id}
                />
              )}
            </div>
              <Button
                variant="ghost"
                size="icon-sm"
                className="thread-pin-trigger"
                aria-label={applicationThreadSummary.pinned ? "Unpin thread" : "Pin thread"}
                aria-pressed={applicationThreadSummary.pinned}
                aria-busy={pinPending || undefined}
                aria-disabled={pinPending || undefined}
                aria-describedby={pinError ? `thread-pin-error-${snapshot.thread.id}` : undefined}
                title={applicationThreadSummary.pinned ? "Unpin thread" : "Pin thread"}
                onClick={togglePin}
              >
                <Pin size={16} strokeWidth={1.8} />
              </Button>
              <TurnBookmarksMenu
                bookmarks={bookmarks}
                status={bookmarkStatus}
                error={bookmarkError}
                pendingTurnIds={pendingBookmarkTurnIds}
                store={store}
                mobile={sheet}
                onSelectTurn={onSelectBookmarkTurn}
              />
              {snapshot.thread.automations.totalCount > 0 &&
                automationState &&
                snapshot.capabilities.automation.available && (
                  <button
                    className="automation-thread-button"
                    aria-label="Automations"
                    title={`Automations · ${threadAutomationStatusText(
                      snapshot.thread.automations,
                      automationState,
                      automationNow,
                    )}`}
                    data-health={automationState.kind}
                    onClick={() =>
                      navigate(automationsPath(snapshot.thread.id))
                    }
                  >
                    <AutomationGlyph
                      glyph={snapshot.thread.automations.inFlightCount > 0 ? "spinner" : automationIdentityGlyph(automationState)}
                      size="header"
                    />
                  </button>
                )}
              <DropdownMenu
                presentation={sheet ? "sheet" : "menu"}
                persistSheetCheckableSelections={sheet}
                open={active && actionsOpen}
                onOpenChange={setActionsOpen}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    ref={actionsTrigger}
                    variant="ghost"
                    size="icon-sm"
                    className="thread-settings-button"
                    aria-label="Thread actions"
                    title="Thread settings and actions"
                  >
                    <Settings2 size={16} strokeWidth={1.8} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  data-testid={sheet ? "thread-settings-sheet" : "thread-actions-menu"}
                  aria-label="Thread actions"
                  sheetTitle={snapshot.thread.title.text || "Untitled thread"}
                  sheetDescription={[
                    projectContextLabel,
                    `${executionTargetLabel}${executionTarget?.available === false ? " (unavailable)" : ""}`,
                  ].join(" · ")}
                  onCloseAutoFocus={(event) => {
                    // A dialog opened from the sheet takes focus once it opens.
                    if (afterActionsClose.current) event.preventDefault();
                  }}
                >
                  {snapshot.capabilities.settings.length > 0 && (
                    <>
                      <ThreadSettingsMenuItems
                        store={store}
                        snapshot={snapshot}
                        disabled={disabled}
                        onChooseModel={() =>
                          closeActionsBefore(() => setModelPickerOpen(true))
                        }
                      />
                      <DropdownMenuSeparator />
                    </>
                  )}
                  {narrowHeader && (
                    <>
                      <DropdownMenuCheckboxItem
                        checked={mobileToolsOpen}
                        aria-controls={`thread-toolbar-${snapshot.thread.id}`}
                        onCheckedChange={setToolbarOpen}
                      >
                        <PanelTop aria-hidden="true" />
                        Show thread toolbar
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  <DropdownMenuItem
                    aria-label={`Agent tools… ${agentToolPolicySummary(snapshot.agentTools)}`}
                    onSelect={() =>
                      closeActionsBefore(() => setAgentToolsOpen(true))
                    }
                  >
                    <Wrench aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      Agent tools…{" "}
                      <DropdownMenuItemDescription>
                        {agentToolPolicySummary(snapshot.agentTools)}
                      </DropdownMenuItemDescription>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => closeActionsBefore(() => setDelegationOpen(true))}>
                    <ShieldCheck aria-hidden="true" />
                    Worker requests…
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    aria-label="Environment variables…"
                    onSelect={() =>
                      closeActionsBefore(() => setEnvironmentVariablesOpen(true))
                    }
                  >
                    <Braces aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      Environment variables…
                    </span>
                  </DropdownMenuItem>
                  <ProviderFeatureThreadDetails
                    store={store}
                    snapshot={snapshot}
                    disabled={applicationActionsDisabled}
                    mobile={sheet}
                  />
                  {snapshot.thread.backingState === "unbound" &&
                    workspaces.length > 1 && (
                      <DropdownMenuSub>
                        {/* A location label is long by nature: the
                            current one is the checked row inside. */}
                        <DropdownMenuSubTrigger
                          disabled={disabled || moveDraft?.available !== true}
                        >
                          <FolderInput aria-hidden="true" />
                          Draft location
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent>
                          <DropdownMenuRadioGroup
                            value={snapshot.workspace.id}
                            onValueChange={(workspaceId) => {
                              if (workspaceId === snapshot.workspace.id) return;
                              void store
                                .moveDraft(workspaceId)
                                .then(() => setActionsOpen(false))
                                .catch(() => undefined);
                            }}
                          >
                            {workspaces.map((workspace) => (
                              <DropdownMenuRadioItem
                                key={workspace.id}
                                value={workspace.id}
                                disabled={!workspace.available}
                              >
                                <span className="min-w-0 truncate">
                                  {draftLocationLabel(workspace)}
                                </span>
                                {!workspace.available && (
                                  <DropdownMenuValue aria-hidden="true">
                                    Unavailable
                                  </DropdownMenuValue>
                                )}
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuRadioGroup>
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    )}
                  {actionsOpen && <>
                    <ThreadReplyViewMenu key={`reply-view:${snapshot.thread.id}`} menu={dropdownMenuParts}
                      store={applicationStore} threadId={snapshot.thread.id} preference={snapshot.thread.replyViewPreference} />
                    <ThreadPlaybackMenu key={`playback:${snapshot.thread.id}`} menu={dropdownMenuParts}
                      store={applicationStore.threadPlayback} threadId={snapshot.thread.id} />
                  </>}
                  <DropdownMenuSeparator />
                  {snapshot.thread.inventoryState === "archived" && (
                    <DropdownMenuItem
                      disabled={disabled}
                      onSelect={keepOpen(() =>
                        void mutateInventory("restore").catch(() => undefined),
                      )}
                    >
                      <ArchiveRestore aria-hidden="true" />
                      Restore to Active
                      {disabled && <ReasonShortcut reason={busyReason} />}
                    </DropdownMenuItem>
                  )}
                  {scheduled && (
                    <DropdownMenuItem disabled={applicationActionPending} onSelect={keepOpen(() =>
                      void mutateInventory("cancel_when_done").catch(() => undefined),
                    )}>
                      <Undo2 aria-hidden="true" />
                      Cancel {turnActionLabel(scheduled)}
                    </DropdownMenuItem>
                  )}
                  {scheduled === "park" ? null : snapshot.thread.inventoryState === "parked" ? (
                    <DropdownMenuItem
                      disabled={applicationActionsDisabled}
                      onSelect={keepOpen(() =>
                        void mutateInventory("unpark").catch(() => undefined),
                      )}
                    >
                      <ArrowUpFromDot aria-hidden="true" />
                      Unpark
                      {applicationActionsDisabled && <ReasonShortcut reason={busyReason} />}
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      disabled={parkDisabled}
                      aria-label={parkLabel}
                      aria-description={parkDescription}
                      title={park?.unavailableReason?.text}
                      onSelect={keepOpen(() => void requestPark())}
                    >
                      <ArrowDownToDot aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        {parkLabel}
                        {parkDescription && (
                          <DropdownMenuItemDescription>{parkDescription}</DropdownMenuItemDescription>
                        )}
                      </span>
                      {parkDisabled && (
                        <ReasonShortcut reason={disabled ? busyReason : "Unavailable"} />
                      )}
                    </DropdownMenuItem>
                  )}
                  {settle && scheduled !== "settle" && (
                    <DropdownMenuItem
                      disabled={settleDisabled}
                      aria-label={settle.label.text}
                      aria-description={settle.unavailableReason?.text ?? (whenDone ? settleWhenDoneDescription : undefined)}
                      title={settle.unavailableReason?.text}
                      onSelect={keepOpen(() =>
                        void mutateInventory(settleAction).catch(() => undefined),
                      )}
                    >
                      {settleAction === "unsettle" ? <Undo2 aria-hidden="true" /> : <CircleCheck aria-hidden="true" />}
                      <span className="min-w-0 flex-1">
                        {settle.label.text}
                        {whenDone && (
                          <DropdownMenuItemDescription>{settleWhenDoneDescription}</DropdownMenuItemDescription>
                        )}
                      </span>
                      {settleDisabled && <ReasonShortcut reason={applicationActionPending ? busyReason : "Unavailable"} />}
                    </DropdownMenuItem>
                  )}
                  {snapshot.thread.inventoryState === "snoozed" ? (
                    <DropdownMenuItem
                      disabled={disabled}
                      onSelect={keepOpen(() =>
                        void mutateInventory("wake").catch(() => undefined),
                      )}
                    >
                      <AlarmClockOff aria-hidden="true" />
                      Wake now
                      {disabled && <ReasonShortcut reason={busyReason} />}
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      disabled={disabled || snooze?.available !== true}
                      title={snooze?.unavailableReason?.text}
                      onSelect={() =>
                        closeActionsBefore(() => setSnoozeOpen(true))
                      }
                    >
                      <AlarmClock aria-hidden="true" />
                      Snooze…
                      {(disabled || snooze?.available !== true) && (
                        <ReasonShortcut reason={disabled ? busyReason : "Unavailable"} />
                      )}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => {
                    setActionsOpen(false);
                    navigate(automationsPath(snapshot.thread.id));
                  }}><Repeat aria-hidden="true" />Automations…</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={
                      configurationCopyPending || !snapshot.thread.available
                    }
                    aria-busy={configurationCopyPending || undefined}
                    aria-describedby={
                      !snapshot.thread.available
                        ? `header-settings-copy-unavailable-${snapshot.thread.id}`
                        : undefined
                    }
                    aria-label={
                      configurationCopyPending
                        ? THREAD_CONFIGURATION_COPY_PENDING_ACCESSIBLE_LABEL
                        : undefined
                    }
                    title={THREAD_CONFIGURATION_COPY_TITLE}
                    onSelect={createFromSettings}
                  >
                    <CopyPlus aria-hidden="true" />
                    {configurationCopyPending
                      ? "Creating thread…"
                      : THREAD_CONFIGURATION_COPY_LABEL}
                    {!snapshot.thread.available && (
                      <ReasonShortcut reason="Unavailable" />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={disabled || !latestFork.available}
                    aria-describedby={
                      latestForkUnavailableReason
                        ? latestForkUnavailableDescriptionId
                        : undefined
                    }
                    title={latestForkUnavailableReason}
                    onSelect={() => {
                      if (!latestFork.selection || !latestFork.available) return;
                      const selection = latestFork.selection;
                      closeActionsBefore(() => {
                        void runThreadFork({
                          fork: (restart) => selection.boundary === "latest_provider_snapshot"
                            ? store.forkLatestProviderSnapshot({ restart })
                            : store.forkTurn(selection.capability, { restart }),
                          restart: latestFork.restart,
                        });
                      });
                    }}
                  >
                    <Split className="fork-split-icon" aria-hidden="true" />
                    {latestFork.label}
                    {(disabled || !latestFork.available) && (
                      <ReasonShortcut
                        reason={
                          disabled && latestFork.available
                            ? busyReason
                            : latestFork.attempt?.phase === "pending"
                              ? "Forking…"
                              : "Unavailable"
                        }
                      />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() =>
                      closeActionsBefore(() => setSessionStatsOpen(true))
                    }
                  >
                    <ChartColumn aria-hidden="true" />
                    Session stats
                  </DropdownMenuItem>
                  {compact && (
                    <DropdownMenuItem
                      disabled={disabled || !compact.available}
                      title={compact.unavailableReason?.text}
                      onSelect={keepOpen(() =>
                        void store
                          .perform({ action: "compact" })
                          .then(() => setActionsOpen(false))
                          .catch(() => undefined),
                      )}
                    >
                      <Shrink aria-hidden="true" />
                      Compact context
                      {(disabled || !compact.available) && (
                        <ReasonShortcut reason={disabled ? busyReason : "Unavailable"} />
                      )}
                    </DropdownMenuItem>
                  )}
                  {snapshot.executionWorkspace.kind === "isolated" && (
                    <ExecutionWorkspaceMenu
                      parts={dropdownMenuParts}
                      threadId={snapshot.thread.id}
                      store={applicationStore}
                      active={actionsOpen}
                      disabled={disabled}
                      onRequestDelete={(workspace) => {
                        closeActionsBefore(() => {
                          setWorkspaceDeleteError("");
                          setWorkspaceDeleteTarget(workspace);
                        });
                      }}
                    />
                  )}
                  <DropdownMenuSeparator />
                  {snapshot.thread.inventoryState !== "archived" && (
                    <DropdownMenuItem
                      disabled={archiveDisabled}
                      title={archive?.unavailableReason?.text}
                      onSelect={() => closeActionsBefore(archiveAction.start)}
                    >
                      <Archive aria-hidden="true" />
                      Archive
                      {archiveDisabled && (
                        <ReasonShortcut reason={disabled ? busyReason : "Unavailable"} />
                      )}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={applicationActionsDisabled}
                    onSelect={() =>
                      closeActionsBefore(() => setForceResetOpen(true))
                    }
                  >
                    <RotateCcw aria-hidden="true" />
                    Force reset…
                    {applicationActionsDisabled && <ReasonShortcut reason={busyReason} />}
                  </DropdownMenuItem>
                  {inventoryError && <MenuNote>{inventoryError}</MenuNote>}
                </DropdownMenuContent>
              </DropdownMenu>
              {!snapshot.thread.available && (
                <span
                  id={`header-settings-copy-unavailable-${snapshot.thread.id}`}
                  className="sr-only"
                >
                  The source thread target is unavailable.
                </span>
              )}
              {latestForkUnavailableReason && (
                <span className="sr-only" id={latestForkUnavailableDescriptionId}>
                  {latestForkUnavailableReason}
                </span>
              )}
            {!narrowHeader && (
              <Button
                variant={mobileToolsOpen ? "secondary" : "ghost"}
                size="icon-sm"
                className="thread-tools-toggle"
                aria-label={
                  mobileToolsOpen ? "Hide thread toolbar" : "Show thread toolbar"
                }
                aria-expanded={mobileToolsOpen}
                aria-controls={`thread-toolbar-${snapshot.thread.id}`}
                onClick={() => setToolbarOpen(!mobileToolsOpen)}
              >
                <ChevronDown size={16} strokeWidth={1.8} />
              </Button>
            )}
          </div>
        }
      />
      <TurnActionStatus thread={snapshot.thread} disabled={applicationActionPending}
        onCancel={() => void mutateInventory("cancel_when_done").catch(() => setActionsOpen(true))} />
      {pinError && (
        <p className="thread-pin-error" role="alert" id={`thread-pin-error-${snapshot.thread.id}`}>
          {pinError}
        </p>
      )}
      {active && delegationOpen && (
        <ThreadDelegationDialog
          key={snapshot.thread.id}
          api={applicationStore.api}
          threadId={snapshot.thread.id}
          title={snapshot.thread.title.text || "Untitled thread"}
          agentTools={snapshot.agentTools}
          onClose={() => setDelegationOpen(false)}
          returnFocusRef={actionsTrigger}
        />
      )}
      {active && environmentVariablesOpen && <ThreadEnvironmentVariables key={snapshot.thread.id} api={applicationStore.api} threadId={snapshot.thread.id}
        title={snapshot.thread.title.text || "Untitled thread"} onClose={() => setEnvironmentVariablesOpen(false)} returnFocusRef={actionsTrigger}
        forkUnavailableReason={variableForkNeedsRecovery ? "Resolve the existing fork attempt before forking with changed variables." : disabled ? "The thread must be connected and available to fork." : !latestFork.available ? latestForkUnavailableReason ?? "This thread cannot be forked right now." : undefined}
        onFork={environmentVariables => {
          if (disabled || variableForkNeedsRecovery || !latestFork.available || !latestFork.selection) return;
          const selection = latestFork.selection;
          setEnvironmentVariablesOpen(false);
          void runThreadFork({
            fork: restart => selection.boundary === "latest_provider_snapshot"
              ? store.forkLatestProviderSnapshot({ restart, environmentVariables })
              : store.forkTurn(selection.capability, { restart, environmentVariables }),
            restart: latestFork.restart,
          });
        }} />}
      <AgentToolSettingsDialog
        store={store}
        snapshot={snapshot}
        authoritative={authoritative}
        disabled={disabled}
        open={active && agentToolsOpen}
        onOpenChange={setAgentToolsOpen}
        returnFocusRef={actionsTrigger}
      />
      <ExecutionWorkspaceDeleteDialog
        workspace={workspaceDeleteTarget}
        returnFocusRef={actionsTrigger}
        open={active && (workspaceDeleteTarget !== undefined)}
        onOpenChange={(open) => {
          if (!open) setWorkspaceDeleteTarget(undefined);
        }}
        pending={workspaceDeletePending}
        error={workspaceDeleteError}
        onDelete={() => {
          if (!workspaceDeleteTarget || workspaceDeletePending) return;
          setWorkspaceDeletePending(true);
          setWorkspaceDeleteError("");
          void applicationStore
            .deleteThreadExecutionWorkspace(
              snapshot.thread.id,
              workspaceDeleteTarget.allocationRevision,
            )
            .then(() => setWorkspaceDeleteTarget(undefined))
            .catch((error: unknown) =>
              setWorkspaceDeleteError(
                error instanceof Error
                  ? error.message
                  : "The isolated workspace could not be deleted.",
              ),
            )
            .finally(() => setWorkspaceDeletePending(false));
        }}
      />
      <ThreadModelPickerDialog
        store={store}
        snapshot={snapshot}
        disabled={disabled}
        open={active && modelPickerOpen}
        onOpenChange={setModelPickerOpen}
        returnFocusRef={actionsTrigger}
      />
      <ForceResetDialog
        open={active && forceResetOpen}
        onOpenChange={setForceResetOpen}
        loadImpact={() =>
          applicationStore.getThreadForceResetImpact(snapshot.thread.id)
        }
        onForceReset={(impact, mutationId) =>
          applicationStore
            .forceResetThread(
              snapshot.thread.id,
              impact.blockerFingerprint,
              mutationId,
            )
            .then(() => undefined)
        }
        returnFocusRef={actionsTrigger}
      />
      <ParkImpactDialog
        open={active && parkChoicesOpen}
        whenDone={whenDone}
        onOpenChange={setParkChoicesOpen}
        impact={parkImpact}
        loadImpact={() =>
          applicationStore.getThreadArchiveImpact(snapshot.thread.id)
        }
        onPark={(options) => mutateInventory("park", options)}
        returnFocusRef={actionsTrigger}
      />
      <SnoozeDialog
        open={active && snoozeOpen}
        onOpenChange={setSnoozeOpen}
        onSnooze={(options) => mutateInventory("snooze", options)}
        returnFocusRef={actionsTrigger}
      />
      <SessionStatsDialog
        open={active && sessionStatsOpen}
        onOpenChange={setSessionStatsOpen}
        sedesThreadId={snapshot.thread.id}
        backendSessionId={snapshot.backendSessionId}
        createdWithAgent={snapshot.createdWithAgent}
        executionWorkspace={snapshot.executionWorkspace}
        environmentKind={snapshot.environment.kind}
        usageCache={store.usage}
        liveAvailable={connection === "connected" && authoritative}
        usage={snapshot.usage}
        returnFocusRef={actionsTrigger}
      />
    </>
  );
});
