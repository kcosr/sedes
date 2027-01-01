import { DefaultThreadProvider, defaultThreadStorageKey } from "../app/default-thread.js";
// @vitest-environment jsdom
import { testThreadPlaybackStore } from "../../../tests/support/thread-playback-store.js";
import { ThreadArchiveOperationHost } from "../operations/ThreadArchiveOperationHost.js";
import { OperationOverlayHost } from "../operations/OperationOverlay.js";
import { getBlockingOperation } from "../operations/blocking-operation.js";


import type { ThreadStoreRegistry } from "../stores/ThreadStoreRegistry.js";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SIDEBAR_VIEW_DEFAULTS,
  SIDEBAR_VIEW_STORAGE_KEY,
  type SidebarViewPreferences,
} from "../app/sidebar-view-model.js";
import {
  clearActiveSidebarFilters,
  hasActiveSidebarFilters,
  setSidebarInventoryScope,
  setSidebarShowThreadDetailCards,
} from "../app/sidebar-view-store.js";
import { bulkInventoryActionApplies, type BulkInventoryAction } from "../../shared/index.js";
import {
  type ApplicationClientState,
  ApplicationClientStore,
} from "../stores/ApplicationClientStore.js";
import {
  setEnvironmentColorsEnabled,
  setEnvironmentPalette,
} from "../app/environment-palette.js";
import {
  SIDEBAR_QUICK_SWITCH_CONFIRMATION_MS,
  SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS,
} from "../app/keyboard-shortcuts.js";
import { setClickNamesToFilter } from "../app/settings.js";
import { InventorySidebar } from "./InventorySidebar.js";
import { ApiError } from "../api/ApiClient.js";
import { futureTimeLabel } from "../lib/time.js";
import {
  TASK_DRAG_MIME,
  TaskDragProvider,
  useTaskDrag,
} from "../tasks/task-drag.js";
import { ThreadDragProvider } from "../threads/thread-drag.js";

type ThreadSummary = ApplicationClientState["visibleThreads"][number];
type TaskSummary = NonNullable<
  ApplicationClientState["snapshot"]
>["tasks"][number];

// jsdom lacks the observer, pointer-capture, and scroll APIs the Radix
// popover and the view-switch selection anchor touch.
beforeEach(() => {
  render(<OperationOverlayHost />);
  seedViewPreferences({ groupBy: "project" });
  // Desktop shell: the density query reports no match, so menus float
  // rather than opening as sheets.
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    },
  );
  Object.assign(window.HTMLElement.prototype, {
    scrollIntoView: vi.fn(),
    hasPointerCapture: vi.fn(),
    setPointerCapture: vi.fn(),
    releasePointerCapture: vi.fn(),
  });
});

afterEach(() => {
  getBlockingOperation()?.dismiss();
  cleanup();
  localStorage.clear();
  // Same-window storage writes never fire "storage", so the view store's
  // snapshot cache must be invalidated explicitly between tests.
  window.dispatchEvent(new StorageEvent("storage", { key: null }));
  vi.unstubAllGlobals();
});

function seedViewPreferences(overrides: Partial<SidebarViewPreferences>): void {
  localStorage.setItem(
    SIDEBAR_VIEW_STORAGE_KEY,
    JSON.stringify({ ...SIDEBAR_VIEW_DEFAULTS, groupBy: "project", ...overrides }),
  );
  window.dispatchEvent(
    new StorageEvent("storage", { key: SIDEBAR_VIEW_STORAGE_KEY }),
  );
}

/** Noon keeps the stamp inside its calendar day whatever the current time. */
function isoAtNoon(dayOffset: number): string {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + dayOffset,
    12,
  ).toISOString();
}

function makeThread(
  id: string,
  title: string,
  overrides: Partial<ThreadSummary> = {},
): ThreadSummary {
  return {
    id,
    workspaceId: "workspace-1",
    targetId: "target-1",
    title: { text: title },
    backend: { label: { text: "Pi" }, brand: "pi" as const },
    backingState: "bound" as const,
    inventoryState: "active" as const,
    inventoryRevision: 1,
    pinned: false,
    pinRevision: 0,
    groupId: null,
    groupAssignmentRevision: 0,
    bookmarkRevision: 0,
    turnBookmarkCount: 0,
    nonArchivedWorkpadCount: 0,
    threadRevision: 1,
    runState: "idle" as const,
    queuedInputCount: 0,
    stashedPromptCount: 0,
    pendingQuestionCount: 0,
    terminalSummary: { runningCount: 0, retainedCount: 0 },
    available: true,
    lastActivityAt: isoAtNoon(0),
    stateChangedAt: isoAtNoon(0),
    automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
    attention: {
      wake: null,
      automationContext: null,
      unseenCompletion: null,
      queueFailure: false,
    },
    ...overrides,
    preferredWorktreeRevision: overrides.preferredWorktreeRevision ?? 0,
    preferredWorktree: overrides.preferredWorktree ?? null,
  };
}

interface StateOptions {
  readonly withThreadDragProvider?: boolean;
  readonly defaultThreadId?: string;
  readonly search?: string;
  readonly environments?: NonNullable<
    ApplicationClientState["snapshot"]
  >["environments"];
  readonly workspaces?: NonNullable<
    ApplicationClientState["snapshot"]
  >["workspaces"];
  /** Whether the snapshot is authoritative; defaults to true. */
  readonly authoritative?: boolean;
  /** Defaults to one project per workspace `projectId`, named by its first folder. */
  readonly projects?: NonNullable<
    ApplicationClientState["snapshot"]
  >["projects"];
  readonly executionTargets?: NonNullable<
    ApplicationClientState["snapshot"]
  >["executionTargets"];
  readonly tasks?: readonly TaskSummary[];
  readonly selectedThreadId?: string;
  readonly groups?: NonNullable<ApplicationClientState["snapshot"]>["groups"];
  readonly descendantPages?: ApplicationClientState["descendantPages"];
  readonly forkOrigins?: readonly ReturnType<typeof forkOrigin>[];
  readonly lineagePlacements?: readonly ReturnType<typeof nestedPlacement>[];
  readonly lineageFamilies?: readonly {
    sourceThreadId: string;
    descendantCount: number;
  }[];
}

/** A Projects-view row: its title and location tag share the row's main line. */
function rowWithTitle(title: string): HTMLElement {
  return screen.getByText(title).closest<HTMLElement>(".lineage-row-main")!;
}

function forkOrigin(childThreadId: string, sourceThreadId: string) {
  return {
    childThreadId,
    sourceThreadId,
    sourceTurnId: "turn-1",
    sourceTurnCompletedAt: isoAtNoon(-1),
    boundaryKind: "completed_turn_inclusive" as const,
    originKind: "user_fork" as const,
    initiatingAgentThreadId: null,
    initiatingToolClientId: null,
    branchMethod: "provider_native" as const,
    createdAt: isoAtNoon(-1),
  };
}

function nestedPlacement(childThreadId: string) {
  return {
    childThreadId,
    mode: "nested_under_source" as const,
    revision: 1,
    updatedAt: isoAtNoon(-1),
  };
}

function makeTask(
  id: string,
  scope: TaskSummary["scope"],
  completedAt: string | null = null,
): TaskSummary {
  return {
    id,
    scope,
    associatedProjectId:
      scope.kind === "global"
        ? null
        : scope.kind === "project"
          ? scope.projectId
          : "project-sedes",
    title: `Task ${id}`,
    details: "",
    pinned: false,
    backlog: false,
    files: [],
    completedAt,
    revision: 0,
    createdAt: isoAtNoon(-1),
    updatedAt: isoAtNoon(-1),
  };
}

function TaskDragTestSource({ task }: { readonly task: TaskSummary }) {
  const taskDrag = useTaskDrag();
  return (
    <button
      type="button"
      draggable
      aria-label="Task drag source"
      onDragStart={(event) => taskDrag?.beginTaskDrag(task, event.dataTransfer)}
      onDragEnd={() => taskDrag?.endTaskDrag()}
    >
      Task
    </button>
  );
}

function projectsFor(
  workspaces: NonNullable<ApplicationClientState["snapshot"]>["workspaces"],
): NonNullable<ApplicationClientState["snapshot"]>["projects"] {
  const projects = new Map<string, string>();
  for (const workspace of workspaces) {
    if (!projects.has(workspace.projectId)) {
      projects.set(workspace.projectId, workspace.label.text);
    }
  }
  return [...projects].map(([id, name]) => ({ id, name, revision: 0 }));
}

function makeState(
  threads: readonly ThreadSummary[],
  options: StateOptions = {},
): ApplicationClientState {
  const workspaces = options.workspaces ?? [
    {
      id: "workspace-1",
      environmentId: "environment-1",
      projectId: "project-sedes",
      label: { text: "Sedes" },
      displayPath: { text: "/workspace/sedes" },
      available: true,
    },
  ];
  const snapshot = {
    environments: options.environments ?? [
      {
        id: "environment-1",
        kind: "local" as const,
        label: { text: "Machine" },
        available: true,
        directoryBrowsing: "unavailable" as const,
      },
    ],
    projects: options.projects ?? projectsFor(workspaces),
    workspaces,
    threads: [...threads],
    groups: [...(options.groups ?? [])],
    executionTargets: [
      ...(options.executionTargets ?? [
        {
          backendInstanceId: "backend-1",
          id: "target-1",
          environmentId: "environment-1",
          label: { text: "Pi" },
          backend: { label: { text: "Pi" }, brand: "pi" as const },
          workspaceExecution: { kind: "direct_only" as const },
          available: true,
        },
      ]),
    ],
    defaultNewThreadTargetId: null,
    forkOrigins: [...(options.forkOrigins ?? [])],
    lineagePlacements: [...(options.lineagePlacements ?? [])],
    lineageFamilies: [...(options.lineageFamilies ?? [])],
    tasks: [...(options.tasks ?? [])],
  };
  return {
    status: "ready",
    connection: "connected",
    authoritative: options.authoritative ?? true,
    providerPulseEnabled: false, experimentalUsageEnabled: false,
    search: options.search ?? "",
    descendantPages: options.descendantPages ?? {},
    pendingThreadConfigurationCopySourceIds: [],
    snapshot: snapshot as ApplicationClientState["snapshot"],
    visibleThreads: threads,
  };
}

function renderSidebar(
  threads: readonly ThreadSummary[],
  options: StateOptions = {},
  peekEnabled = true,
  onSelectThread?: (threadId: string) => void,
  withTaskDragProvider = false,
  threadRegistry?: ThreadStoreRegistry,
) {
  const state = makeState(threads, options);
  const store = {
    threadPlayback: testThreadPlaybackStore(),
    normalized: {
      replayCursor: "00000000-0000-4000-8000-000000000001.0",
    },
    api: {
      browseExecutionEnvironmentDirectories: vi.fn(async () => ({
        location: { kind: "roots" as const },
        entries: [],
        truncated: false,
      })),
    },
    createThread: vi.fn(),
    openWorkspace: vi.fn().mockResolvedValue({ id: "workspace-new", projectId: "project-new-project" }),
    refresh: vi.fn().mockResolvedValue(undefined),
    subscribe: () => () => undefined,
    getSnapshot: vi.fn(() => state),
    getTasks: vi.fn(() => state.snapshot?.tasks ?? []),
    moveTask: vi.fn().mockResolvedValue(undefined),
    setSearch: vi.fn(),
    mutateInventory: vi.fn().mockResolvedValue(undefined),
    setThreadPinned: vi.fn().mockResolvedValue(undefined),
    renameThread: vi.fn(async (_id, _title, operationId) => ({ status: "accepted", operationId })),
    renameThreadGroup: vi.fn().mockResolvedValue(undefined),
    deleteThreadGroup: vi.fn().mockResolvedValue(undefined),
    archiveThreads: vi.fn(async (id) => [id]),
    loadMoreDescendants: vi.fn().mockResolvedValue(undefined),
    getThreadArchiveImpact: vi.fn().mockResolvedValue({
      descendantCount: 0,
      pendingQuestions: { root: 0, descendants: 0 },
      stashedPrompts: { root: 0, descendants: 0 },
      openTasks: {
        familySnapshot: "b".repeat(64),
        root: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
        descendants: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
      },
      executionWorkspace: { kind: "direct" },
      archiveOnly: { available: true },
      archiveAll: { available: true },
    }),
    getBulkInventoryImpact: vi.fn(
      async (action: BulkInventoryAction, threadIds: string[]) => {
        const targets = threadIds.map((threadId) => {
          const thread = threads.find(({ id }) => id === threadId)!;
          return { threadId, expectedRevision: thread.inventoryRevision, inventoryState: thread.inventoryState };
        });
        const affectedCount = targets.filter(({ inventoryState }) =>
          bulkInventoryActionApplies(action, inventoryState),
        ).length;
        return {
          action,
          targets,
          targetCount: targets.length,
          affectedCount,
          unchangedCount: targets.length - affectedCount,
          pendingQuestionCount: 0,
          blockers: { items: [], total: 0, omitted: 0 },
          openTasks: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
          stashedPromptCount: 0,
          available: affectedCount > 0,
        };
      },
    ),
    createBulkInventoryMutationRequest: vi.fn(ApplicationClientStore.prototype.createBulkInventoryMutationRequest),
    mutateBulkInventory: vi.fn(
      async (
        request: Parameters<ApplicationClientStore["mutateBulkInventory"]>[0],
      ) => ({
        changedThreadIds: request.targets.map(({ threadId }) => threadId),
      }),
    ),
  } as unknown as ApplicationClientStore & {
    mutateInventory: ReturnType<typeof vi.fn>;
    archiveThreads: ReturnType<typeof vi.fn>;
    getThreadArchiveImpact: ReturnType<typeof vi.fn>;
    openWorkspace: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    getSnapshot: ReturnType<typeof vi.fn>;
    renameThread: ReturnType<typeof vi.fn>;
    renameThreadGroup: ReturnType<typeof vi.fn>;
    deleteThreadGroup: ReturnType<typeof vi.fn>;
    loadMoreDescendants: ReturnType<typeof vi.fn>;
    getBulkInventoryImpact: ReturnType<typeof vi.fn>;
    createBulkInventoryMutationRequest: ReturnType<typeof vi.fn>;
    mutateBulkInventory: ReturnType<typeof vi.fn>;
  };
  const content = (current: ApplicationClientState) => {
    const sidebar = (
      <InventorySidebar
        state={current}
        store={store}
        threadRegistry={threadRegistry}
        selectedThreadId={options.selectedThreadId}
        onSelectThread={onSelectThread}
        onNavigate={() => undefined}
        onOpenSettings={() => undefined}
        peekEnabled={peekEnabled}
      />
    );
    return withTaskDragProvider ? (
      <TaskDragProvider store={store} snapshot={current.snapshot!}>
        {current.snapshot!.tasks[0] ? (
          <TaskDragTestSource task={current.snapshot!.tasks[0]} />
        ) : null}
        {sidebar}
      </TaskDragProvider>
    ) : (
      sidebar
    );
  };
  render(<ThreadArchiveOperationHost store={store} />);
  const defaultScope = { profileId: "desktop-test", serverKey: "https://example.test", identity: "user" };
  if (options.defaultThreadId) localStorage.setItem(defaultThreadStorageKey(defaultScope), options.defaultThreadId);
  const wrap = (current: ApplicationClientState) => {
    const sidebar = options.defaultThreadId
      ? <DefaultThreadProvider scope={defaultScope}>{content(current)}</DefaultThreadProvider>
      : content(current);
    return options.withThreadDragProvider
      ? <ThreadDragProvider store={store} snapshot={current.snapshot!}>{sidebar}</ThreadDragProvider>
      : sidebar;
  };
  const result = render(wrap(state));
  return {
    ...result,
    store,
    rerenderSidebar(current: ApplicationClientState) {
      store.getSnapshot.mockReturnValue(current);
      result.rerender(wrap(current));
    },
  };
}

describe("sidebar disclosure persistence", () => {
  it.each(["time", "project", "default"] as const)("disables HTML thread drag on touch for %s rows", (mode) => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    seedViewPreferences({ groupBy: mode === "default" ? "time" : mode });
    const thread = makeThread("touch-thread", "Touch thread");
    const view = renderSidebar([thread], {
      withThreadDragProvider: true,
      ...(mode === "default" ? { defaultThreadId: thread.id } : {}),
    });
    const row = view.container.querySelector<HTMLElement>(
      '[data-thread-drop-id="touch-thread"], [data-thread-id="touch-thread"][draggable]',
    );
    expect(row).not.toBeNull();
    expect(row).toHaveAttribute("draggable", "false");
    const setData = vi.fn();
    fireEvent.dragStart(row!, { dataTransfer: { setData } });
    expect(setData).not.toHaveBeenCalled();
  });

  it.each(["time", "project", "default"] as const)("previews only the dragged thread on desktop for %s rows", async (mode) => {
    seedViewPreferences({ groupBy: mode === "default" ? "time" : mode });
    const thread = makeThread("desktop-thread", "Desktop thread");
    const other = makeThread("other", "Another thread", { lastActivityAt: isoAtNoon(-1) });
    const view = renderSidebar([thread, other], {
      withThreadDragProvider: true,
      ...(mode === "default" ? { defaultThreadId: thread.id } : {}),
    });
    const row = view.container.querySelector<HTMLElement>(
      '[data-thread-drop-id="desktop-thread"], [data-thread-id="desktop-thread"][draggable]',
    );
    expect(row).toHaveAttribute("draggable", "true");
    expect(screen.getByText(other.title.text)).toBeVisible();
    const setDragImage = vi.fn<DataTransfer["setDragImage"]>();
    fireEvent.dragStart(row!, { dataTransfer: { setData: vi.fn(), setDragImage } });
    expect(setDragImage).toHaveBeenCalledOnce();
    const [preview] = setDragImage.mock.calls[0]!;
    expect(preview).toBeInTheDocument();
    expect(preview.textContent).toBe(thread.title.text);
    await waitFor(() => expect(preview).not.toBeInTheDocument());
  });

  it.each(["time", "state", "none", "project"] as const)("keeps Add project visible in %s with scope collapsed", async (groupBy) => {
    seedViewPreferences({ groupBy, scopeCollapsed: true });
    const user = userEvent.setup();
    renderSidebar([]);
    await user.click(screen.getByRole("button", { name: "Add project" }));
    expect(screen.getByRole("dialog", { name: "Add project" })).toBeVisible();
  });

  it("starts a fresh client in Timeline with Add project available", () => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    renderSidebar([makeThread("recent", "Recent thread")]);
    expect(screen.getByTestId("flat-thread-row")).toBeVisible();
    expect(screen.getByRole("button", { name: "Add project" })).toBeVisible();
    expect(screen.getByTestId("view-quick-toggle")).toHaveAccessibleName("Switch to Projects");
  });

  it("keeps the selected thread's project collapsed across remounts", () => {
    seedViewPreferences({ groupBy: "project" });
    const threads = [makeThread("selected", "Selected thread")];
    const view = renderSidebar(threads, { selectedThreadId: "selected" });
    const project = screen.getByTestId("project-row");
    expect(project).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(project);
    expect(project).toHaveAttribute("aria-expanded", "false");
    view.unmount();
    renderSidebar(threads, { selectedThreadId: "selected" });
    expect(screen.getByTestId("project-row")).toHaveAttribute("aria-expanded", "false");
  });

  it.each(["time", "state", "project"] as const)("restores collapsed %s sections with a project filter", (groupBy) => {
    seedViewPreferences({ groupBy, stackBy: "group", projectFilterName: "Sedes" });
    const threads = [makeThread("active", "Active thread")];
    const view = renderSidebar(threads);
    const section = screen.getAllByTestId("flat-group").find((element) => element.querySelector(".shelf-trigger"))!;
    const key = section.dataset.group;
    fireEvent.click(section.querySelector(".shelf-trigger")!);
    expect(section).toHaveAttribute("data-state", "closed");
    view.unmount();
    renderSidebar(threads);
    expect(screen.getAllByTestId("flat-group").find((element) => element.dataset.group === key)).toHaveAttribute("data-state", "closed");
  });

  it("keeps inventory shelves collapsed across sidebar remounts", () => {
    seedViewPreferences({ groupBy: "project" });
    const threads = [makeThread("active", "Active thread")];
    const view = renderSidebar(threads);
    const shelf = screen.getAllByTestId("inventory-shelf").find((element) => element.dataset.shelf === "automations")!;
    fireEvent.click(within(shelf).getByRole("button", { name: /Automations/ }));
    expect(shelf).toHaveAttribute("data-state", "closed");
    view.unmount();
    renderSidebar(threads);
    expect(screen.getAllByTestId("inventory-shelf").find((element) => element.dataset.shelf === "automations")).toHaveAttribute("data-state", "closed");
  });
});

describe("sidebar footer destinations", () => {
  it("opens the Usage page and closes the drawer without Provider Pulse", async () => {
    window.history.replaceState({}, "", "/");
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const threads = [makeThread("thread-1", "Thread")];
    const view = renderSidebar(threads);
    view.rerender(
      <InventorySidebar
        state={{...makeState(threads),experimentalUsageEnabled:true}}
        store={view.store}
        onNavigate={onNavigate}
        onOpenSettings={() => undefined}
        peekEnabled
      />,
    );

    await user.click(screen.getByRole("button", { name: "More" }));
    expect(screen.queryByRole("menuitem", { name: "Accounts" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Usage (Experimental)" }));

    expect(window.location.pathname).toBe("/usage");
    expect(onNavigate).toHaveBeenCalledOnce();
  });
});

describe("InventorySidebar view modes", () => {
  const groupId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const group = {
    id: groupId,
    name: "Design review",
    revision: 1,
    mainThreadId: "thread-newer",
    memberCount: 2,
    activeMemberCount: 2,
  };

  it("keeps the first organized member as the stack face when another member is selected", async () => {
    const user = userEvent.setup();
    const onSelectThread = vi.fn();
    seedViewPreferences({ groupBy: "time", stackBy: "group", showThreadDetailCards: true });
    const older = makeThread("thread-older", "Older selected", {
      groupId,
      lastActivityAt: isoAtNoon(-2),
    });
    const newer = makeThread("thread-newer", "Newer member", {
      groupId,
      lastActivityAt: isoAtNoon(0),
    });
    renderSidebar(
      [older, newer],
      {
        groups: [group],
        selectedThreadId: older.id,
      },
      true,
      onSelectThread,
    );

    const stack = screen.getByTestId("thread-group-stack");
    expect(stack).toHaveAttribute("data-group-id", groupId);
    expect(stack).toHaveAttribute("data-representative-thread-id", newer.id);
    expect(stack).toHaveAttribute("data-density", "compact");
    expect(
      within(stack).getByRole("button", {
        name: "Filter threads by group Design review",
      }),
    ).toBeInTheDocument();
    expect(within(stack).queryByText(/2 threads?/i)).toBeNull();
    expect(
      within(stack).getByRole("button", {
        name: "More actions for Design review",
      }),
    ).toBeInTheDocument();
    expect(
      within(stack).getByRole("button", {
        name: "Archive Design review stack",
      }),
    ).toBeInTheDocument();
    expect(
      within(stack).queryByRole("button", { name: `Pin ${newer.title.text}` }),
    ).toBeNull();

    const stackLink = within(stack).getByTestId("thread-row-link");
    expect(stackLink).toHaveAccessibleName(/Newer member$/u);
    expect(stackLink).not.toHaveAttribute("aria-haspopup");
    expect(stackLink).not.toHaveAttribute("aria-controls");
    stackLink.focus();
    expect(screen.queryByTestId("thread-group-roster")).toBeNull();
    await user.keyboard("{Enter}");
    expect(onSelectThread).toHaveBeenCalledWith(newer.id);
    expect(screen.queryByTestId("thread-group-roster")).toBeNull();
    onSelectThread.mockClear();
    fireEvent.click(stackLink, { shiftKey: true });
    expect(onSelectThread).toHaveBeenCalledWith(newer.id);

    fireEvent.pointerEnter(stack, { pointerType: "mouse" });
    const roster = await screen.findByTestId("thread-group-roster");
    const members = within(roster).getAllByTestId("thread-group-member");
    expect(members).toHaveLength(2);
    expect(
      members.find(
        (member) => member.getAttribute("data-thread-id") === newer.id,
      ),
    ).toHaveAttribute("data-representative", "true");
    expect(within(roster).getByText("Newer member")).toBeInTheDocument();

    await user.click(
      within(roster).getByRole("button", {
        name: "More actions for Design review",
      }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Rename group…" }),
    ).toBeVisible();
    expect(roster).toBeVisible();
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("menuitem", { name: "Rename group…" }),
    ).toBeNull();
    expect(roster).toBeVisible();

    const newerMember = members.find(
      (member) => member.getAttribute("data-thread-id") === newer.id,
    )!;
    const newerRow = newerMember.querySelector<HTMLElement>(".flat-list-item")!;
    fireEvent.pointerEnter(newerRow, { pointerType: "mouse" });
    expect(await screen.findByTestId("thread-peek")).toBeVisible();
    await user.click(within(newerMember).getByTestId("thread-row-link"));
    expect(screen.queryByTestId("thread-peek")).toBeNull();
    expect(onSelectThread).toHaveBeenCalledWith(newer.id);
  });

  it.each(["pointerleave", "blur"])("keeps the roster through a closing dialog's portaled %s, then closes on a real roster leave", async (eventType) => {
    const computed = window.getComputedStyle.bind(window);
    const motion = vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const style = computed(element, pseudo);
      if (!(element instanceof HTMLElement) || element.dataset.slot !== "dialog-content") return style;
      return new Proxy(style, {
        get(target, property) {
          if (property === "animationName") return element.dataset.state === "closed" ? "ui-dialog-out" : "ui-dialog-in";
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    try {
      const user = userEvent.setup();
      seedViewPreferences({ groupBy: "time", stackBy: "group" });
      renderSidebar([
        makeThread("thread-older", "Older member", { groupId, lastActivityAt: isoAtNoon(-2) }),
        makeThread("thread-newer", "Newer member", { groupId, lastActivityAt: isoAtNoon(0) }),
      ], { groups: [group] });
      fireEvent.pointerEnter(screen.getByTestId("thread-group-stack"), { pointerType: "mouse" });
      const roster = await screen.findByTestId("thread-group-roster");
      const member = within(roster).getAllByTestId("thread-group-member")[0]!;
      const rowLink = within(member).getByTestId("thread-row-link");
      fireEvent.contextMenu(rowLink, { button: 2 });
      await user.click(await screen.findByRole("menuitem", { name: "Snooze…" }));
      const dialog = await screen.findByRole("dialog", { name: "Snooze this thread" });
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
      vi.useFakeTimers();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(dialog).toHaveAttribute("data-state", "closed");
      // Closed content remains mounted for its 240ms exit. React forwards
      // portal events to the roster even though this dialog is outside it.
      if (eventType === "pointerleave") fireEvent.pointerLeave(dialog, { pointerType: "mouse" });
      else fireEvent.blur(dialog);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(roster).toBeInTheDocument();
      expect(dialog).toBeInTheDocument();
      const end = new Event("animationend");
      Object.defineProperty(end, "animationName", { value: "ui-dialog-out" });
      fireEvent(dialog, end);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(dialog).not.toBeInTheDocument();
      expect(rowLink).toHaveFocus();
      expect(roster).toBeInTheDocument();

      fireEvent.pointerLeave(roster, { pointerType: "mouse" });
      await act(async () => { await vi.advanceTimersByTimeAsync(141); });
      expect(roster).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      motion.mockRestore();
    }
  });

  it("renames a group in a form dialog and deletes it through a confirmation", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "time", stackBy: "group" });
    const { store } = renderSidebar(
      [
        makeThread("thread-older", "Older member", { groupId, lastActivityAt: isoAtNoon(-2) }),
        makeThread("thread-newer", "Newer member", { groupId, lastActivityAt: isoAtNoon(0) }),
      ],
      { groups: [group] },
    );
    fireEvent.pointerEnter(screen.getByTestId("thread-group-stack"), { pointerType: "mouse" });
    const roster = await screen.findByTestId("thread-group-roster");
    const manage = within(roster).getByRole("button", { name: "More actions for Design review" });

    await user.click(manage);
    await user.click(await screen.findByRole("menuitem", { name: "Rename group…" }));
    const rename = await screen.findByRole("dialog", { name: "Rename group" });
    const name = within(rename).getByRole("textbox", { name: "Group name" });
    await waitFor(() => expect(name).toHaveFocus());
    await user.clear(name);
    await user.type(name, "Design notes{Enter}");
    expect(store.renameThreadGroup).toHaveBeenCalledWith(
      expect.objectContaining({ id: groupId }),
      "Design notes",
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rename group" })).toBeNull());

    store.deleteThreadGroup.mockRejectedValueOnce(new Error("Group changed elsewhere."));
    await user.click(manage);
    await user.click(await screen.findByRole("menuitem", { name: "Delete group…" }));
    const remove = await screen.findByRole("dialog", { name: "Delete “Design review”?" });
    expect(remove).toHaveAccessibleDescription("Its 2 threads are ungrouped, not deleted.");
    expect(within(remove).queryByRole("button", { name: "Close" })).toBeNull();
    await user.click(within(remove).getByRole("button", { name: "Delete group" }));
    expect(await within(remove).findByRole("alert")).toHaveTextContent("Group changed elsewhere.");
    await user.click(within(remove).getByRole("button", { name: "Delete group" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Delete/u })).toBeNull());
    expect(store.deleteThreadGroup).toHaveBeenCalledTimes(2);
  });

  it("confirms every stack lifecycle action against the exact displayed members", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", stackBy: "group" });
    const active = makeThread("thread-active", "Active member", { groupId });
    const parked = makeThread("thread-parked", "Parked member", {
      groupId,
      inventoryState: "parked",
      lastActivityAt: isoAtNoon(-1),
    });
    const settled = makeThread("thread-settled", "Settled member", {
      groupId,
      inventoryState: "settled",
      lastActivityAt: isoAtNoon(-2),
    });
    const { store } = renderSidebar([active, parked, settled], { groups: [group] });
    const stack = screen.getByTestId("thread-group-stack");

    const actions = ["Park", "Unpark", "Settle", "Unsettle", "Archive"];
    for (const [index, label] of actions.entries()) {
      if (label === "Archive") {
        await user.click(within(stack).getByRole("button", { name: "Archive Design review stack" }));
      } else {
        await user.click(within(stack).getByRole("button", { name: "More actions for Design review" }));
        await user.click(await screen.findByRole("menuitem", { name: label }));
      }
      const dialog = await screen.findByRole("dialog", { name: `${label} threads in Design review` });
      expect(store.getBulkInventoryImpact).toHaveBeenLastCalledWith(label.toLowerCase(), [active.id, parked.id, settled.id]);
      expect(store.mutateBulkInventory).toHaveBeenCalledTimes(index);
      await user.click(within(dialog).getByRole("button", { name: label }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    }
    expect(store.mutateBulkInventory).toHaveBeenCalledTimes(actions.length);
    fireEvent.pointerEnter(stack, { pointerType: "mouse" });
    expect(await screen.findByTestId("thread-group-roster")).toBeVisible();
  });

  it("refreshes a Settle confirmation when work starts on a member before commit", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", stackBy: "group" });
    const members = ["Alpha", "Beta"].map((name) => makeThread(name.toLowerCase(), name, { groupId }));
    const { store } = renderSidebar(members, { groups: [group] });
    await user.click(within(screen.getByTestId("thread-group-stack")).getByRole("button", { name: "More actions for Design review" }));
    await user.click(await screen.findByRole("menuitem", { name: "Settle" }));
    const dialog = await screen.findByRole("dialog", { name: "Settle threads in Design review" });
    const confirm = within(dialog).getByRole("button", { name: "Settle" });
    const preview = await vi.mocked(store.getBulkInventoryImpact).mock.results[0]!.value;
    vi.mocked(store.getBulkInventoryImpact).mockResolvedValueOnce({
      ...preview,
      blockers: { items: [{ threadId: members[1]!.id, reason: "active" }], total: 1, omitted: 0 },
      available: false,
    });
    vi.mocked(store.mutateBulkInventory).mockRejectedValueOnce(new ApiError(409, "conflict", "The stack has new work.", false));

    await user.click(confirm);
    expect(await within(dialog).findByText("Beta has outstanding work.")).toBeVisible();
    expect(confirm).toBeDisabled();
    expect(store.mutateBulkInventory).toHaveBeenCalledTimes(1);
  });

  it("retains the reviewed member names when the visible stack changes", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", stackBy: "group" });
    const members = ["Alpha", "Beta", "Gamma"].map((name) => makeThread(name.toLowerCase(), name, { groupId }));
    const { rerenderSidebar } = renderSidebar(members, { groups: [group] });
    await user.click(within(screen.getByTestId("thread-group-stack")).getByRole("button", { name: "More actions for Design review" }));
    await user.click(await screen.findByRole("menuitem", { name: "Settle" }));
    const dialog = await screen.findByRole("dialog", { name: "Settle threads in Design review" });

    rerenderSidebar(makeState(members.slice(0, 2), { groups: [group] }));
    const affected = within(dialog).getByRole("list", { name: "Affected threads" });
    expect(within(affected).getAllByRole("listitem")).toHaveLength(3);
    expect(within(affected).getByText("Gamma")).toBeVisible();
  });

  it.each(["desktop", "mobile"])("preserves dialog context menus and long-presses from the %s stack face", async (layout) => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", stackBy: "group" });
    renderSidebar([
      makeThread("thread-alpha", "Alpha", { groupId }),
      makeThread("thread-beta", "Beta", { groupId }),
    ], { groups: [group] }, layout === "desktop");

    const stack = screen.getByTestId("thread-group-stack");
    const stackMenu = layout === "desktop" ? "thread-stack-context-menu" : "thread-group-sheet";
    const more = within(stack).getByRole("button", { name: "More actions for Design review" });
    for (const action of ["Rename", "Delete"]) {
      await user.click(more);
      const item = await screen.findByRole("menuitem", { name: `${action} group…` });
      fireEvent.contextMenu(item, { button: 2 });
      expect(screen.queryByTestId(stackMenu)).toBeNull();
      await user.click(item);
      const dialog = await screen.findByRole("dialog", { name: action === "Rename" ? "Rename group" : "Delete “Design review”?" });
      const target = action === "Rename" ? within(dialog).getByRole("textbox", { name: "Group name" }) : dialog;
      const onContextMenu = vi.fn();
      const onPointerDown = vi.fn();
      target.addEventListener("contextmenu", onContextMenu);
      target.addEventListener("pointerdown", onPointerDown);

      vi.useFakeTimers();
      try {
        for (const pointerType of ["touch", "pen"]) {
          expect(fireEvent.pointerDown(target, { pointerType, button: 0 })).toBe(true);
          await act(() => vi.advanceTimersByTimeAsync(750));
          expect(screen.queryByTestId(stackMenu)).toBeNull();
          fireEvent.pointerUp(target, { pointerType, button: 0 });
        }
      } finally {
        vi.useRealTimers();
      }
      expect(onPointerDown).toHaveBeenCalledTimes(2);
      expect(fireEvent.contextMenu(target, { button: 2 })).toBe(true);
      expect(onContextMenu).toHaveBeenCalledOnce();
      expect(screen.queryByTestId(stackMenu)).toBeNull();
      await user.click(target);
      await user.click(screen.getByTestId("dialog-overlay"));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    }

    expect(fireEvent.contextMenu(within(stack).getByTestId("thread-row-link"), { button: 2 })).toBe(false);
    expect(await screen.findByTestId(stackMenu)).toBeVisible();
  });

  it("uses stack-only actions in the stack face context menu", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", stackBy: "group" });
    const active = makeThread("thread-active", "Active member", { groupId });
    const parked = makeThread("thread-parked", "Parked member", {
      groupId,
      inventoryState: "parked",
    });
    const { store } = renderSidebar([active, parked], { groups: [group] });

    fireEvent.contextMenu(
      within(screen.getByTestId("thread-group-stack")).getByTestId(
        "flat-thread-row",
      ),
    );
    const menu = await screen.findByTestId("thread-stack-context-menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "View threads", "Park", "Unpark", "Settle", "Archive",
    ]);
    expect(menu).not.toHaveTextContent(/\d/u);
    expect(within(menu).queryByText("Rename")).toBeNull();
    expect(within(menu).queryByText("Snooze…")).toBeNull();

    await user.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    expect(
      await screen.findByRole("dialog", {
        name: "Archive threads in Design review",
      }),
    ).toBeInTheDocument();
    expect(store.getBulkInventoryImpact).toHaveBeenCalledWith("archive", [
      active.id,
      parked.id,
    ]);
  });

  it("opens the combined stack roster and actions sheet on mobile context gestures", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", stackBy: "group" });
    renderSidebar(
      [
        makeThread("thread-mobile-a", "First mobile member", { groupId }),
        makeThread("thread-mobile-b", "Second mobile member", { groupId }),
      ],
      { groups: [group] },
      false,
    );

    fireEvent.contextMenu(
      within(screen.getByTestId("thread-group-stack")).getByTestId(
        "flat-thread-row",
      ),
    );

    const sheet = await screen.findByTestId("thread-group-sheet");
    expect(
      within(sheet).getByText("Design review", {
        selector: ".thread-group-roster-title",
      }),
    ).toBeVisible();
    expect(within(sheet).getAllByTestId("thread-group-member")).toHaveLength(2);
    expect(within(sheet).getByRole("button", { name: "Archive Design review stack" })).toBeVisible();
    expect(within(sheet).getByRole("button", { name: "Filter by Design review" })).toBeVisible();
    expect(screen.queryByTestId("thread-stack-context-menu")).toBeNull();
    await user.click(within(sheet).getByRole("button", { name: "More actions for Design review" }));
    const menu = await within(sheet).findByRole("menu");
    expect(menu).toHaveAttribute("data-slot", "dropdown-menu-content");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Park", "Settle", "Rename group…", "Delete group…",
    ]);
    await user.click(within(menu).getByRole("menuitem", { name: "Settle" }));
    expect(await screen.findByRole("dialog", { name: "Settle threads in Design review" })).toBeVisible();
    expect(sheet).not.toBeInTheDocument();
  });

  it("opens the combined stack roster and actions sheet on mobile long-press", async () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", stackBy: "group" });
      renderSidebar(
        [
          makeThread("thread-mobile-a", "First mobile member", { groupId }),
          makeThread("thread-mobile-b", "Second mobile member", { groupId }),
        ],
        { groups: [group] },
        false,
      );
      const stack = screen.getByTestId("thread-group-stack");
      const trigger = within(stack).getByTestId("thread-row-link");

      fireEvent.pointerDown(trigger, {
        pointerId: 7,
        pointerType: "touch",
        button: 0,
        clientX: 20,
        clientY: 30,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(575);
      });

      const sheet = screen.getByTestId("thread-group-sheet");
      expect(sheet).toBeVisible();
      expect(within(sheet).getAllByTestId("thread-group-member")).toHaveLength(
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts activity relative to the visible fallback until the saved main returns", async () => {
    seedViewPreferences({ groupBy: "time", stackBy: "group" });
    const main = makeThread("main", "Saved main", { groupId, lastActivityAt: isoAtNoon(-3) });
    const current = makeThread("current", "Running fallback", { groupId, runState: "running" });
    const background = makeThread("background", "Background work", {
      groupId, lastActivityAt: isoAtNoon(-1), backgroundWork: { agents: 0, commands: 2, other: 0 },
    });
    const options = { groups: [{ ...group, mainThreadId: main.id, memberCount: 3, activeMemberCount: 3 }] };
    const { rerenderSidebar } = renderSidebar([current, background], options);
    const stack = () => screen.getByTestId("thread-group-stack");
    expect(stack()).toHaveAttribute("data-representative-thread-id", current.id);
    const badge = within(stack()).getByRole("button", { name: /1 other active thread/ });
    expect(badge).toHaveAttribute("data-activity", "background");
    fireEvent.click(badge);
    const roster = await screen.findByTestId("thread-group-roster");
    expect(within(roster).queryByText("Main")).toBeNull();

    rerenderSidebar(makeState([current, background, main], options));
    expect(stack()).toHaveAttribute("data-representative-thread-id", main.id);
    expect(within(stack()).getByRole("button", { name: /2 other active threads/ }))
      .toHaveAttribute("data-activity", "running");
    expect(within(screen.getByTestId("thread-group-roster")).getByText("Main")).toBeVisible();

    // Work can finish while the keyboard user is still in the roster.
    rerenderSidebar(makeState([
      { ...current, runState: "idle" }, { ...background, backgroundWork: undefined }, main,
    ], options));
    expect(within(stack()).queryByRole("button", { name: /other active/ })).toBeNull();
    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(within(stack()).getByTestId("thread-row-link")).toHaveFocus());
  });

  it("bypasses group stacks while searching or filtering to one group", () => {
    const groupedThreads = [
      makeThread("thread-a", "Alpha match", { groupId }),
      makeThread("thread-b", "Beta member", { groupId }),
    ];
    seedViewPreferences({ groupBy: "time", stackBy: "group" });
    const { unmount } = renderSidebar(groupedThreads, {
      groups: [group],
      search: "Alpha",
    });
    expect(screen.queryByTestId("thread-group-stack")).toBeNull();
    expect(screen.getByText("Alpha match")).toBeInTheDocument();
    expect(screen.queryByText("Beta member")).toBeNull();

    unmount();
    seedViewPreferences({
      groupBy: "time",
      stackBy: "group",
      groupFilterId: groupId,
    });
    renderSidebar(groupedThreads, { groups: [group] });
    expect(screen.queryByTestId("thread-group-stack")).toBeNull();
    expect(screen.getByText("Alpha match")).toBeInTheDocument();
    expect(screen.getByText("Beta member")).toBeInTheDocument();
  });

  it("composes thread-group stacks with Projects organization", () => {
    seedViewPreferences({ groupBy: "project", stackBy: "group" });
    renderSidebar(
      [
        makeThread("thread-project-group-a", "Project group first", {
          groupId,
        }),
        makeThread("thread-project-group-b", "Project group second", {
          groupId,
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { groups: [group] },
    );

    expect(screen.getByRole("heading", { name: "Projects" })).toBeVisible();
    const stack = screen.getByTestId("thread-group-stack");
    expect(stack).toHaveAttribute(
      "data-representative-thread-id",
      "thread-project-group-a",
    );
    expect(screen.getByText("Sedes")).toBeVisible();
  });

  it("scopes a project stack and offers state actions without group management", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", stackBy: "project" });
    const selected = makeThread("thread-project-selected", "Selected work", {
      lastActivityAt: isoAtNoon(-2),
    });
    const recent = makeThread("thread-project-recent", "Recent work");
    const other = makeThread("thread-other-project", "Console work", {
      workspaceId: "workspace-2",
    });
    renderSidebar(
      [selected, recent, other],
      {
        selectedThreadId: selected.id,
        workspaces: [
          {
            id: "workspace-1",
            environmentId: "environment-1",
            projectId: "project-sedes",
            label: { text: "Sedes" },
            displayPath: { text: "/workspace/sedes" },
            available: true,
          },
          {
            id: "workspace-2",
            environmentId: "environment-1",
            projectId: "project-console",
            label: { text: "Console" },
            displayPath: { text: "/workspace/console" },
            available: true,
          },
        ],
      },
      true,
    );

    const stack = screen.getByTestId("project-stack");
    expect(stack).toHaveAttribute("data-project-id", "project-sedes");
    expect(stack).toHaveAttribute("data-representative-thread-id", recent.id);
    expect(
      within(stack).getByRole("button", {
        name: "Filter threads by project Sedes",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("Console work")).toBeInTheDocument();

    fireEvent.pointerEnter(stack, { pointerType: "mouse" });
    const roster = await screen.findByTestId("thread-group-roster");
    expect(within(roster).getByText("Sedes")).toBeInTheDocument();
    expect(within(roster).getAllByTestId("thread-group-member")).toHaveLength(
      2,
    );
    await user.click(within(roster).getByRole("button", { name: "More actions for Sedes" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Park", "Settle"]);
    await user.keyboard("{Escape}");
    await user.click(within(roster).getByRole("button", { name: "Filter by Sedes" }));
    expect(screen.queryByText("Console work")).toBeNull();
    expect(screen.getByText("Recent work")).toBeVisible();
  });

  it("opens a stack roster after a task drag hovers over its face", async () => {
    seedViewPreferences({ groupBy: "none", stackBy: "project" });
    renderSidebar(
      [
        makeThread("thread-project-a", "Alpha project member"),
        makeThread("thread-project-b", "Beta project member", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      {},
      true,
      undefined,
      true,
    );
    const stack = screen.getByTestId("project-stack");
    const dataTransfer = {
      types: [TASK_DRAG_MIME],
      getData: vi.fn(() => ""),
    } as unknown as DataTransfer;

    fireEvent.dragEnter(stack, { dataTransfer });

    const roster = await screen.findByTestId(
      "thread-group-roster",
      {},
      { timeout: 1_000 },
    );
    expect(within(roster).getAllByTestId("thread-group-member")).toHaveLength(
      2,
    );
  });

  it("cancels a pending stack roster open when the task drag ends", () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", stackBy: "project" });
      const task = makeTask("task-drag", { kind: "global" });
      renderSidebar(
        [
          makeThread("thread-project-a", "Alpha project member"),
          makeThread("thread-project-b", "Beta project member", {
            lastActivityAt: isoAtNoon(-1),
          }),
        ],
        { tasks: [task] },
        true,
        undefined,
        true,
      );
      const values = new Map<string, string>();
      const types: string[] = [];
      const dataTransfer = {
        effectAllowed: "none",
        types,
        setData: vi.fn((type: string, value: string) => {
          values.set(type, value);
          if (!types.includes(type)) types.push(type);
        }),
        getData: vi.fn((type: string) => values.get(type) ?? ""),
      } as unknown as DataTransfer;
      const source = screen.getByRole("button", { name: "Task drag source" });

      fireEvent.dragStart(source, { dataTransfer });
      fireEvent.dragEnter(screen.getByTestId("project-stack"), {
        dataTransfer,
      });
      fireEvent.dragEnd(source, { dataTransfer });
      act(() => vi.advanceTimersByTime(200));

      expect(screen.queryByTestId("thread-group-roster")).toBeNull();
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it("drops on a collapsed stack's visible representative", async () => {
    seedViewPreferences({ groupBy: "none", stackBy: "project" });
    const task = makeTask("task-drag", { kind: "global" });
    const { store } = renderSidebar(
      [
        makeThread("thread-project-a", "Alpha project member"),
        makeThread("thread-project-b", "Beta project member", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { tasks: [task] },
      true,
      undefined,
      true,
    );
    const stack = screen.getByTestId("project-stack");
    const representativeId = stack.dataset.representativeThreadId!;
    const values = new Map<string, string>();
    const types: string[] = [];
    const dataTransfer = {
      types,
      effectAllowed: "none",
      dropEffect: "none",
      setData: vi.fn((type: string, value: string) => {
        values.set(type, value);
        if (!types.includes(type)) types.push(type);
      }),
      getData: vi.fn((type: string) => values.get(type) ?? ""),
    } as unknown as DataTransfer;

    fireEvent.dragStart(
      screen.getByRole("button", { name: "Task drag source" }),
      {
        dataTransfer,
      },
    );
    fireEvent.dragOver(stack, { dataTransfer });
    expect(stack).toHaveAttribute("data-task-drop-target", "true");
    fireEvent.drop(stack, { dataTransfer });

    await waitFor(() =>
      expect(store.moveTask).toHaveBeenCalledWith(
        task,
        { kind: "thread", threadId: representativeId },
        expect.any(String),
      ),
    );
  });

  it("retargets a dragged task to a member in the opened stack roster", async () => {
    seedViewPreferences({ groupBy: "none", stackBy: "project" });
    const task = makeTask("task-roster-drag", { kind: "global" });
    const { store } = renderSidebar(
      [
        makeThread("thread-roster-a", "Alpha roster member"),
        makeThread("thread-roster-b", "Beta roster member", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { tasks: [task] },
      true,
      undefined,
      true,
    );
    const types: string[] = [];
    const values = new Map<string, string>();
    const dataTransfer = {
      types,
      effectAllowed: "none",
      dropEffect: "none",
      setData: vi.fn((type: string, value: string) => {
        values.set(type, value);
        if (!types.includes(type)) types.push(type);
      }),
      getData: vi.fn((type: string) => values.get(type) ?? ""),
    } as unknown as DataTransfer;
    fireEvent.dragStart(
      screen.getByRole("button", { name: "Task drag source" }),
      {
        dataTransfer,
      },
    );
    fireEvent.dragEnter(screen.getByTestId("project-stack"), { dataTransfer });
    const roster = await screen.findByTestId("thread-group-roster");
    const target = within(roster)
      .getAllByTestId("thread-group-member")
      .find((member) => member.dataset.threadId === "thread-roster-b")!;
    // Browsers dispatch dragenter on the roster before dragleave on the stack.
    // A subsequent dragover must cancel the close timer armed by that leave.
    fireEvent.dragEnter(roster, { dataTransfer });
    fireEvent.dragLeave(screen.getByTestId("project-stack"), {
      dataTransfer,
      relatedTarget: target,
    });
    fireEvent.dragOver(target, { dataTransfer });
    await new Promise((resolve) => window.setTimeout(resolve, 180));
    expect(screen.getByTestId("thread-group-roster")).toBeInTheDocument();
    expect(target).toHaveAttribute("data-task-drop-target", "true");
    fireEvent.drop(target, { dataTransfer });

    await waitFor(() =>
      expect(store.moveTask).toHaveBeenCalledWith(
        task,
        { kind: "thread", threadId: "thread-roster-b" },
        expect.any(String),
      ),
    );
  });

  it("bypasses project stacks for search but stacks after project scope filtering", () => {
    const projectThreads = [
      makeThread("thread-project-a", "Alpha project match"),
      makeThread("thread-project-b", "Beta project member"),
    ];
    seedViewPreferences({ groupBy: "none", stackBy: "project" });
    const searched = renderSidebar(projectThreads, { search: "Alpha" });
    expect(screen.queryByTestId("project-stack")).toBeNull();
    expect(screen.getByText("Alpha project match")).toBeInTheDocument();
    expect(screen.queryByText("Beta project member")).toBeNull();

    searched.unmount();
    seedViewPreferences({
      groupBy: "none",
      stackBy: "project",
      projectFilterName: "Sedes",
    });
    renderSidebar(projectThreads);
    expect(screen.getByTestId("project-stack")).toBeInTheDocument();
  });

  it("opens a mobile project representative on tap and the combined sheet on context", async () => {
    seedViewPreferences({ groupBy: "none", stackBy: "project" });
    const onSelectThread = vi.fn();
    renderSidebar(
      [
        makeThread("thread-project-a", "Alpha project member"),
        makeThread("thread-project-b", "Beta project member"),
      ],
      {},
      false,
      onSelectThread,
    );

    const stack = screen.getByTestId("project-stack");
    const representativeId = stack.getAttribute(
      "data-representative-thread-id",
    );
    fireEvent.click(within(stack).getByTestId("thread-row-link"));
    expect(onSelectThread).toHaveBeenCalledWith(representativeId);
    expect(screen.queryByTestId("thread-group-sheet")).toBeNull();

    fireEvent.contextMenu(within(stack).getByTestId("thread-row-link"));
    const sheet = await screen.findByTestId("thread-group-sheet");
    expect(within(sheet).getAllByTestId("thread-group-member")).toHaveLength(2);
  });

  it("opens a mobile group representative on tap and the combined sheet on context", async () => {
    seedViewPreferences({ groupBy: "none", stackBy: "group" });
    const onSelectThread = vi.fn();
    renderSidebar(
      [
        makeThread("thread-a", "Alpha member", { groupId }),
        makeThread("thread-b", "Beta member", { groupId }),
      ],
      { groups: [group] },
      false,
      onSelectThread,
    );

    const stack = screen.getByTestId("thread-group-stack");
    const representativeId = stack.getAttribute(
      "data-representative-thread-id",
    );
    fireEvent.click(within(stack).getByTestId("thread-row-link"));
    expect(onSelectThread).toHaveBeenCalledWith(representativeId);
    expect(screen.queryByTestId("thread-group-sheet")).toBeNull();

    fireEvent.contextMenu(within(stack).getByTestId("thread-row-link"));
    const sheet = await screen.findByTestId("thread-group-sheet");
    expect(within(sheet).getAllByTestId("thread-group-member")).toHaveLength(2);
  });

  it("moves environment color from rows to the sidebar as scope narrows", () => {
    seedViewPreferences({ groupBy: "none" });
    const environments: NonNullable<StateOptions["environments"]> = [
      {
        id: "environment-local",
        kind: "local" as const,
        label: { text: "Local" },
        available: true,
        directoryBrowsing: "unavailable",
      },
      {
        id: "environment-remote",
        kind: "ssh" as const,
        label: { text: "Remote" },
        available: true,
        directoryBrowsing: "unavailable",
      },
    ];
    const workspaces: NonNullable<StateOptions["workspaces"]> = [
      {
        id: "workspace-1",
        environmentId: "environment-local",
        projectId: "project-sedes",
        label: { text: "Sedes" },
        displayPath: { text: "/workspace/sedes" },
        available: true,
      },
      {
        id: "workspace-remote",
        environmentId: "environment-remote",
        projectId: "project-sedes",
        label: { text: "Sedes" },
        displayPath: { text: "/workspace/sedes" },
        available: true,
      },
    ];
    const executionTargets: NonNullable<StateOptions["executionTargets"]> = [
      {
        backendInstanceId: "backend-1",
        id: "target-1",
        environmentId: "environment-local",
        label: { text: "Pi" },
        backend: { label: { text: "Pi" }, brand: "pi" as const },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
      {
        backendInstanceId: "backend-1",
        id: "target-remote",
        environmentId: "environment-remote",
        label: { text: "Codex" },
        backend: { label: { text: "Codex" }, brand: "codex" as const },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
    ];
    renderSidebar(
      [
        makeThread("thread-local", "Local thread"),
        makeThread("thread-remote", "Remote thread", {
          workspaceId: "workspace-remote",
          targetId: "target-remote",
        }),
      ],
      { environments, workspaces, executionTargets },
    );

    const sidebar = document.querySelector<HTMLElement>(".sidebar-inner")!;
    expect(sidebar).toHaveAttribute("data-environment-tint-mode", "rows");
    expect(sidebar).toHaveAttribute("data-environment-palette", "gem");
    expect(
      document.querySelector('[data-thread-id="thread-local"]'),
    ).toHaveAttribute("data-environment-tint", "true");
    expect(
      document.querySelector('[data-thread-id="thread-remote"]'),
    ).toHaveAttribute("data-environment-tint", "true");

    act(() => {
      seedViewPreferences({
        groupBy: "none",
        environmentFilterId: "environment-remote",
      });
    });

    expect(sidebar).toHaveAttribute("data-environment-tint-mode", "sidebar");
    expect(sidebar.style.getPropertyValue("--environment-hue")).not.toBe("");
    expect(
      document.querySelector('[data-thread-id="thread-remote"]'),
    ).not.toHaveAttribute("data-environment-tint");
    expect(
      document.querySelector('[data-thread-id="thread-local"]'),
    ).toBeNull();

    act(() => setEnvironmentPalette("mineral"));
    expect(sidebar).toHaveAttribute("data-environment-palette", "mineral");
    expect(sidebar.style.getPropertyValue("--environment-chroma")).toBe(
      "0.075",
    );

    act(() => setEnvironmentColorsEnabled(false));
    expect(sidebar).toHaveAttribute("data-environment-tint-mode", "none");
    expect(sidebar.style.getPropertyValue("--environment-hue")).toBe("");
    expect(
      document.querySelector('[data-thread-id="thread-remote"]'),
    ).not.toHaveAttribute("data-environment-tint");
  });

  it("keeps single-environment inventory neutral", () => {
    seedViewPreferences({ groupBy: "none" });
    renderSidebar([makeThread("thread-1", "Thread")]);

    expect(document.querySelector(".sidebar-inner")).toHaveAttribute(
      "data-environment-tint-mode",
      "none",
    );
    expect(
      document.querySelector('[data-thread-id="thread-1"]'),
    ).not.toHaveAttribute("data-environment-tint");
  });

  it.each(["none", "state", "time"] as const)(
    "shows Local and remote environment labels but omits target names in %s rows",
    (groupBy) => {
      seedViewPreferences({
        groupBy,
        modes:
          groupBy === "none"
            ? { none: { density: "card" } }
            : groupBy === "state"
              ? { state: { density: "card" } }
              : { time: { density: "card" } },
      });
      const environments: NonNullable<StateOptions["environments"]> = [
        {
          id: "environment-local",
          kind: "local" as const,
          label: { text: "Local" },
          available: true,
          directoryBrowsing: "unavailable",
        },
        {
          id: "environment-remote",
          kind: "ssh" as const,
          label: { text: "Remote host" },
          available: true,
          directoryBrowsing: "unavailable",
        },
      ];
      const workspaces: NonNullable<StateOptions["workspaces"]> = [
        {
          id: "workspace-1",
          environmentId: "environment-local",
          projectId: "project-sedes",
          label: { text: "Sedes" },
          displayPath: { text: "/workspace/sedes" },
          available: true,
        },
        {
          id: "workspace-remote",
          environmentId: "environment-remote",
          projectId: "project-sedes",
          label: { text: "Sedes" },
          displayPath: { text: "/workspace/sedes" },
          available: true,
        },
      ];
      const executionTargets: NonNullable<StateOptions["executionTargets"]> = [
        {
          backendInstanceId: "backend-1",
          id: "target-1",
          environmentId: "environment-local",
          label: { text: "Pi" },
          backend: { label: { text: "Pi" }, brand: "pi" as const },
          workspaceExecution: { kind: "direct_only" },
          available: true,
        },
        {
          backendInstanceId: "backend-1",
          id: "target-remote",
          environmentId: "environment-remote",
          label: { text: "Codex" },
          backend: { label: { text: "Codex" }, brand: "codex" as const },
          workspaceExecution: { kind: "direct_only" },
          available: true,
        },
      ];

      renderSidebar(
        [
          makeThread("thread-local", "Local thread"),
          makeThread("thread-remote", "Remote thread", {
            workspaceId: "workspace-remote",
            targetId: "target-remote",
          }),
        ],
        { environments, workspaces, executionTargets },
      );

      const localRow = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-local"]',
      )!;
      const remoteRow = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-remote"]',
      )!;
      expect(within(localRow).getByText("Local")).toBeVisible();
      expect(within(localRow).queryByText("Pi")).toBeNull();
      expect(within(remoteRow).getByText("Remote host")).toBeVisible();
      expect(within(remoteRow).queryByText("Codex")).toBeNull();
    },
  );

  it("groups a multi-host project once and tags only its remote rows", () => {
    const environments: NonNullable<StateOptions["environments"]> = [
      {
        id: "environment-local",
        kind: "local" as const,
        label: { text: "Local" },
        available: true,
        directoryBrowsing: "unavailable",
      },
      {
        id: "environment-remote",
        kind: "ssh" as const,
        label: { text: "Remote host" },
        available: true,
        directoryBrowsing: "unavailable",
      },
    ];
    const workspaces: NonNullable<StateOptions["workspaces"]> = [
      {
        id: "workspace-1",
        environmentId: "environment-local",
        projectId: "project-sedes",
        label: { text: "Sedes" },
        displayPath: { text: "/workspace/sedes" },
        available: true,
      },
      {
        id: "workspace-remote",
        environmentId: "environment-remote",
        projectId: "project-sedes",
        label: { text: "Sedes" },
        displayPath: { text: "/workspace/sedes" },
        available: true,
      },
    ];
    const executionTargets: NonNullable<StateOptions["executionTargets"]> = [
      {
        backendInstanceId: "backend-1",
        id: "target-1",
        environmentId: "environment-local",
        label: { text: "Pi" },
        backend: { label: { text: "Pi" }, brand: "pi" as const },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
      {
        backendInstanceId: "backend-1",
        id: "target-remote",
        environmentId: "environment-remote",
        label: { text: "Codex" },
        backend: { label: { text: "Codex" }, brand: "codex" as const },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
    ];

    renderSidebar(
      [
        makeThread("thread-local", "Local thread"),
        makeThread("thread-remote", "Remote thread", {
          workspaceId: "workspace-remote",
          targetId: "target-remote",
        }),
      ],
      { environments, workspaces, executionTargets },
    );

    const projectRows = screen.getAllByTestId("project-row");
    expect(projectRows).toHaveLength(1);
    expect(projectRows[0]).toHaveTextContent(/^Sedes$/u);
    const localRow = rowWithTitle("Local thread");
    const remoteRow = rowWithTitle("Remote thread");
    expect(
      within(localRow).queryByTestId("thread-row-location"),
    ).not.toBeInTheDocument();
    expect(within(remoteRow).getByTestId("thread-row-location")).toHaveTextContent(
      /^Remote host$/u,
    );
  });

  it("names a single remote host in project headers unless Scope implies it", () => {
    const environments: NonNullable<StateOptions["environments"]> = [
      {
        id: "environment-local",
        kind: "local" as const,
        label: { text: "Local" },
        available: true,
        directoryBrowsing: "unavailable",
      },
      {
        id: "environment-remote",
        kind: "ssh" as const,
        label: { text: "aw-personal" },
        available: true,
        directoryBrowsing: "unavailable",
      },
    ];
    const workspaces: NonNullable<StateOptions["workspaces"]> = [
      {
        id: "workspace-1",
        environmentId: "environment-local",
        projectId: "project-notes",
        label: { text: "notes" },
        displayPath: { text: "/workspace/notes" },
        available: true,
      },
      {
        id: "workspace-remote",
        environmentId: "environment-remote",
        projectId: "project-sedes",
        label: { text: "sedes" },
        displayPath: { text: "/srv/sedes" },
        available: true,
      },
    ];
    const executionTargets: NonNullable<StateOptions["executionTargets"]> = [
      {
        backendInstanceId: "backend-1",
        id: "target-1",
        environmentId: "environment-local",
        label: { text: "Pi" },
        backend: { label: { text: "Pi" }, brand: "pi" as const },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
      {
        backendInstanceId: "backend-1",
        id: "target-remote",
        environmentId: "environment-remote",
        label: { text: "Codex" },
        backend: { label: { text: "Codex" }, brand: "codex" as const },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
    ];
    const threads = [
      makeThread("thread-local", "Local thread"),
      makeThread("thread-remote", "Remote thread", {
        workspaceId: "workspace-remote",
        targetId: "target-remote",
      }),
    ];
    const options = { environments, workspaces, executionTargets };

    renderSidebar(threads, options);
    expect(
      screen.getAllByTestId("project-row").map((row) => row.textContent),
    ).toEqual(["notes", "sedes · aw-personal"]);
    cleanup();

    seedViewPreferences({ groupBy: "project", stackBy: "group" });
    renderSidebar(threads, options);
    expect(
      screen.getAllByTestId("flat-group").map((group) =>
        group.querySelector(".shelf-trigger span")?.firstChild?.textContent?.trim(),
      ),
    ).toEqual(["notes", "sedes · aw-personal"]);
    cleanup();

    seedViewPreferences({ groupBy: "project", environmentFilterId: "environment-remote" });
    renderSidebar(threads, options);
    expect(
      screen.getAllByTestId("project-row").map((row) => row.textContent),
    ).toEqual(["sedes"]);
  });

  it("tags compact rows when the Projects view stacks threads", () => {
    seedViewPreferences({ groupBy: "project", stackBy: "group" });
    renderSidebar(
      [
        makeThread("thread-main", "Main thread"),
        makeThread("thread-context", "Context thread", {
          workspaceId: "workspace-context",
        }),
      ],
      {
        workspaces: [
          {
            id: "workspace-1",
            environmentId: "environment-1",
            projectId: "project-sedes",
            label: { text: "sedes" },
            displayPath: { text: "/workspace/sedes" },
            available: true,
          },
          {
            id: "workspace-context",
            environmentId: "environment-1",
            projectId: "project-sedes",
            label: { text: "sedes-context" },
            displayPath: { text: "/workspace/sedes-context" },
            available: true,
          },
        ],
      },
    );
    const group = screen.getByTestId("flat-group");
    expect(group).toHaveAttribute("data-group", "project:project-sedes");
    expect(within(group).getAllByTestId("thread-row-location").map(
      (tag) => tag.textContent,
    )).toEqual(["sedes-context"]);
  });

  it("keeps folder distinctions on cards when Scope or a stack names the project", async () => {
    const workspaces: NonNullable<StateOptions["workspaces"]> = [
      {
        id: "workspace-1",
        environmentId: "environment-1",
        projectId: "project-sedes",
        label: { text: "sedes" },
        displayPath: { text: "/workspace/sedes" },
        available: true,
      },
      {
        id: "workspace-context",
        environmentId: "environment-1",
        projectId: "project-sedes",
        label: { text: "sedes-context" },
        displayPath: { text: "/workspace/sedes-context" },
        available: true,
      },
    ];
    const threads = [
      makeThread("thread-main", "Main thread", { lastActivityAt: isoAtNoon(-1) }),
      makeThread("thread-context", "Context thread", {
        workspaceId: "workspace-context",
      }),
    ];
    const cardFor = (title: string) =>
      screen.getByText(title).closest<HTMLElement>("[data-testid='flat-thread-row']")!;

    seedViewPreferences({
      groupBy: "time",
      modes: { time: { density: "card" } },
      projectFilterId: "project-sedes",
    });
    renderSidebar(threads, { workspaces });
    expect(within(cardFor("Context thread")).queryByTestId("flat-row-project")).toBeNull();
    expect(within(cardFor("Context thread")).getByTestId("flat-row-folder")).toHaveTextContent(/^sedes-context$/u);
    expect(within(cardFor("Main thread")).queryByTestId("flat-row-folder")).toBeNull();
    cleanup();

    seedViewPreferences({
      groupBy: "none",
      stackBy: "project",
      modes: { none: { density: "card" } },
    });
    renderSidebar(threads, { workspaces }, true);
    const stack = screen.getByTestId("project-stack");
    fireEvent.pointerEnter(stack, { pointerType: "mouse" });
    const roster = await screen.findByTestId("thread-group-roster");
    const member = within(roster).getByText("Context thread")
      .closest<HTMLElement>("[data-testid='flat-thread-row']")!;
    expect(within(member).queryByTestId("flat-row-project")).toBeNull();
    expect(within(member).getByTestId("flat-row-folder")).toHaveTextContent(/^sedes-context$/u);
  });

  it("tags rows by folder in a project with several folders on one host", () => {
    const workspaces: NonNullable<StateOptions["workspaces"]> = [
      {
        id: "workspace-1",
        environmentId: "environment-1",
        projectId: "project-sedes",
        label: { text: "sedes" },
        displayPath: { text: "/workspace/sedes" },
        available: true,
      },
      {
        id: "workspace-context",
        environmentId: "environment-1",
        projectId: "project-sedes",
        label: { text: "sedes-context" },
        displayPath: { text: "/workspace/sedes-context" },
        available: true,
      },
      {
        id: "workspace-other",
        environmentId: "environment-1",
        projectId: "project-other",
        label: { text: "other" },
        displayPath: { text: "/workspace/other" },
        available: true,
      },
    ];
    renderSidebar(
      [
        makeThread("thread-main", "Main thread"),
        makeThread("thread-context", "Context thread", {
          workspaceId: "workspace-context",
        }),
        makeThread("thread-other", "Other thread", {
          workspaceId: "workspace-other",
        }),
      ],
      {
        workspaces,
        projects: [
          { id: "project-sedes", name: "sedes", revision: 0 },
          { id: "project-other", name: "other", revision: 0 },
          { id: "project-empty", name: "Empty", revision: 0 },
        ],
      },
    );

    expect(
      screen.getAllByTestId("project-row").map((row) => row.textContent),
    ).toEqual(["sedes", "other", "Empty"]);
    expect(
      within(rowWithTitle("Main thread")).queryByTestId("thread-row-location"),
    ).not.toBeInTheDocument();
    expect(
      within(rowWithTitle("Context thread")).getByTestId("thread-row-location"),
    ).toHaveTextContent(/^sedes-context$/u);
    // A one-location project needs no tag.
    fireEvent.click(screen.getAllByTestId("project-row")[1]!);
    expect(
      within(rowWithTitle("Other thread")).queryByTestId("thread-row-location"),
    ).not.toBeInTheDocument();
  });

  it.each(["project", "none"] as const)(
    "selects threads before navigating, Shift-click included, in %s view",
    async (groupBy) => {
      seedViewPreferences({ groupBy });
      const user = userEvent.setup();
      const selections: {
        threadId: string;
        path: string;
      }[] = [];
      window.history.replaceState({}, "", "/threads/thread-current");
      renderSidebar(
        [
          makeThread("thread-current", "Current thread"),
          makeThread("thread-other", "Other thread"),
        ],
        { selectedThreadId: "thread-current" },
        true,
        (threadId) =>
          selections.push({
            threadId,
            path: window.location.pathname,
          }),
      );
      const rowLinkClass =
        groupBy === "project" ? "thread-row-link" : "flat-row-link";

      await user.click(
        document.querySelector<HTMLElement>(
          `[data-thread-id="thread-current"] .${rowLinkClass}`,
        )!,
      );
      await user.keyboard("{Shift>}");
      await user.click(
        document.querySelector<HTMLElement>(
          `[data-thread-id="thread-other"] .${rowLinkClass}`,
        )!,
      );
      await user.keyboard("{/Shift}");

      expect(selections).toEqual([
        {
          threadId: "thread-current",
          path: "/threads/thread-current",
        },
        {
          threadId: "thread-other",
          path: "/threads/thread-current",
        },
      ]);
      expect(window.location.pathname).toBe("/threads/thread-other");
    },
  );

  it.each(["project", "none"] as const)(
    "navigates adjacent rendered %s rows with Command or Control-Shift arrows",
    (groupBy) => {
      seedViewPreferences({ groupBy });
      const onSelectThread = vi.fn();
      const threads = Array.from({ length: 3 }, (_, index) =>
        makeThread(`thread-${index + 1}`, `Thread ${index + 1}`, {
          lastActivityAt: new Date(Date.now() - index * 60_000).toISOString(),
        }),
      );
      window.history.replaceState({}, "", "/threads/thread-2");
      renderSidebar(
        threads,
        { selectedThreadId: "thread-2" },
        true,
        onSelectThread,
      );
      const rows = [
        ...document.querySelectorAll<HTMLElement>("[data-thread-id]"),
      ];
      expect(rows.map((row) => row.dataset.threadId)).toEqual([
        "thread-1",
        "thread-2",
        "thread-3",
      ]);

      expect(
        fireEvent.keyDown(window, {
          key: "ArrowDown",
          metaKey: true,
          shiftKey: true,
        }),
      ).toBe(false);
      expect(onSelectThread).toHaveBeenLastCalledWith("thread-3");
      expect(window.location.pathname).toBe("/threads/thread-3");

      expect(
        fireEvent.keyDown(window, {
          key: "ArrowUp",
          ctrlKey: true,
          shiftKey: true,
        }),
      ).toBe(false);
      expect(onSelectThread).toHaveBeenLastCalledWith("thread-2");
      expect(window.location.pathname).toBe("/threads/thread-2");
      expect(onSelectThread).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["", "Matching"])("Escape blurs sidebar search and preserves its filter %j", (searchText) => {
    seedViewPreferences({ groupBy: "none" });
    const { store } = renderSidebar([makeThread("thread-1", "Matching thread")], { search: searchText });
    const search = screen.getByRole("searchbox", { name: "Search threads" });
    search.focus();
    expect(search).toHaveFocus();
    expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(false);
    expect(search).not.toHaveFocus();
    expect(search).toHaveValue(searchText);
    expect(store.setSearch).not.toHaveBeenCalled();
  });

  it("leaves composing Escape alone in sidebar search", () => {
    seedViewPreferences({ groupBy: "none" });
    const { store } = renderSidebar([], { search: "draft" });
    const search = screen.getByRole("searchbox", { name: "Search threads" });
    search.focus();
    expect(fireEvent.keyDown(search, { key: "Escape", isComposing: true })).toBe(true);
    expect(search).toHaveFocus();
    expect(store.setSearch).not.toHaveBeenCalled();
  });

  it("does not wrap sidebar arrow navigation or consume native editing chords", () => {
    seedViewPreferences({ groupBy: "none" });
    const onSelectThread = vi.fn();
    window.history.replaceState({}, "", "/threads/thread-1");
    renderSidebar(
      [
        makeThread("thread-1", "First thread", {
          lastActivityAt: isoAtNoon(0),
        }),
        makeThread("thread-2", "Second thread", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { selectedThreadId: "thread-1" },
      true,
      onSelectThread,
    );

    expect(
      fireEvent.keyDown(window, {
        key: "ArrowUp",
        metaKey: true,
        shiftKey: true,
      }),
    ).toBe(true);
    expect(onSelectThread).not.toHaveBeenCalled();

    const search = screen.getByPlaceholderText("Search threads");
    expect(
      fireEvent.keyDown(search, {
        key: "ArrowDown",
        metaKey: true,
        shiftKey: true,
      }),
    ).toBe(true);
    expect(onSelectThread).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/threads/thread-1");
  });

  it("navigates from an empty composer while preserving a nonempty draft", () => {
    seedViewPreferences({ groupBy: "none" });
    const onSelectThread = vi.fn();
    window.history.replaceState({}, "", "/threads/thread-1");
    renderSidebar(
      [
        makeThread("thread-1", "First thread", {
          lastActivityAt: isoAtNoon(0),
        }),
        makeThread("thread-2", "Second thread", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { selectedThreadId: "thread-1" },
      true,
      onSelectThread,
    );
    const composer = document.createElement("div");
    composer.setAttribute("contenteditable", "true");
    composer.setAttribute("role", "textbox");
    composer.dataset.sidebarNavigationWhenEmpty = "true";
    document.body.append(composer);
    composer.focus();

    expect(
      fireEvent.keyDown(composer, {
        key: "ArrowDown",
        metaKey: true,
        shiftKey: true,
      }),
    ).toBe(false);
    expect(onSelectThread).toHaveBeenLastCalledWith("thread-2");
    expect(window.location.pathname).toBe("/threads/thread-2");

    composer.textContent = "preserve this draft";
    delete composer.dataset.sidebarNavigationWhenEmpty;
    expect(
      fireEvent.keyDown(composer, {
        key: "ArrowUp",
        ctrlKey: true,
        shiftKey: true,
      }),
    ).toBe(true);
    expect(onSelectThread).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/threads/thread-2");
  });

  it("leaves thread shortcuts to an open dialog above the sidebar", () => {
    seedViewPreferences({ groupBy: "none" });
    const onSelectThread = vi.fn();
    window.history.replaceState({}, "", "/threads/thread-1");
    renderSidebar(
      [
        makeThread("thread-1", "First thread", {
          lastActivityAt: isoAtNoon(0),
        }),
        makeThread("thread-2", "Second thread", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { selectedThreadId: "thread-1" },
      true,
      onSelectThread,
    );
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const choice = document.createElement("button");
    const field = document.createElement("input");
    dialog.append(choice, field);
    document.body.append(dialog);
    try {
      choice.focus();
      expect(
        fireEvent.keyDown(choice, { key: "ArrowDown", ctrlKey: true, shiftKey: true }),
      ).toBe(true);
      expect(fireEvent.keyDown(choice, { key: "2", ctrlKey: true })).toBe(true);
      field.focus();
      expect(fireEvent.keyDown(field, { key: "2", ctrlKey: true })).toBe(true);
      dialog.setAttribute("role", "alertdialog");
      expect(fireEvent.keyDown(choice, { key: "1", metaKey: true })).toBe(true);

      expect(onSelectThread).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe("/threads/thread-1");
    } finally {
      dialog.remove();
    }
  });

  it("keeps thread shortcuts inside the navigation drawer that hosts the sidebar", () => {
    seedViewPreferences({ groupBy: "none" });
    const onSelectThread = vi.fn();
    window.history.replaceState({}, "", "/threads/thread-1");
    const view = renderSidebar(
      [
        makeThread("thread-1", "First thread", {
          lastActivityAt: isoAtNoon(0),
        }),
        makeThread("thread-2", "Second thread", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { selectedThreadId: "thread-1" },
      true,
      onSelectThread,
    );
    view.container.setAttribute("role", "dialog");
    const row = view.container.querySelector<HTMLElement>(
      '[data-thread-id="thread-1"] a, [data-thread-id="thread-1"] button',
    )!;
    row.focus();

    expect(
      fireEvent.keyDown(row, { key: "ArrowDown", ctrlKey: true, shiftKey: true }),
    ).toBe(false);
    expect(onSelectThread).toHaveBeenLastCalledWith("thread-2");
    expect(fireEvent.keyDown(row, { key: "1", ctrlKey: true })).toBe(false);
    expect(onSelectThread).toHaveBeenLastCalledWith("thread-1");
  });

  it("preserves an existing focused-surface shortcut that prevents default", () => {
    seedViewPreferences({ groupBy: "none" });
    const onSelectThread = vi.fn();
    renderSidebar(
      [
        makeThread("thread-1", "First thread", {
          lastActivityAt: isoAtNoon(0),
        }),
        makeThread("thread-2", "Second thread", {
          lastActivityAt: isoAtNoon(-1),
        }),
      ],
      { selectedThreadId: "thread-1" },
      true,
      onSelectThread,
    );
    const focusedSurface = document.createElement("div");
    focusedSurface.addEventListener("keydown", (event) =>
      event.preventDefault(),
    );
    document.body.append(focusedSurface);

    expect(
      fireEvent.keyDown(focusedSurface, {
        key: "ArrowDown",
        ctrlKey: true,
        shiftKey: true,
      }),
    ).toBe(false);
    expect(onSelectThread).not.toHaveBeenCalled();
  });

  it.each(["project", "none"] as const)(
    "reveals delayed Command-number hints and quick-switches in rendered %s row order",
    (groupBy) => {
      vi.useFakeTimers();
      try {
        seedViewPreferences({ groupBy });
        const onSelectThread = vi.fn();
        const threads = Array.from({ length: 10 }, (_, index) =>
          makeThread(`thread-${index + 1}`, `Thread ${index + 1}`, {
            lastActivityAt: new Date(Date.now() - index * 60_000).toISOString(),
          }),
        );
        window.history.replaceState({}, "", "/");
        renderSidebar(threads, {}, true, onSelectThread);
        const rows = [
          ...document.querySelectorAll<HTMLElement>("[data-thread-id]"),
        ];

        fireEvent.keyDown(window, { key: "Meta", metaKey: true });
        expect(rows[0]!.querySelector("[data-shortcut]")).toBeNull();
        act(() => {
          vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS - 1);
        });
        expect(rows[0]!.querySelector("[data-shortcut]")).toBeNull();
        act(() => {
          vi.advanceTimersByTime(1);
        });

        expect(rows).toHaveLength(10);
        for (const [index, row] of rows.entries()) {
          const expectedHint = index < 9 ? `⌘${index + 1}` : undefined;
          const meta = row.querySelector<HTMLElement>(
            groupBy === "project" ? ".thread-meta" : ".flat-row-time",
          )!;
          const link = row.querySelector<HTMLElement>(
            groupBy === "project" ? ".thread-row-link" : ".flat-row-link",
          )!;
          if (expectedHint === undefined) {
            expect(meta).not.toHaveAttribute("data-shortcut");
            expect(link).not.toHaveAttribute("aria-keyshortcuts");
          } else {
            expect(meta).toHaveTextContent(expectedHint);
            expect(meta).toHaveAttribute("data-shortcut", "true");
            expect(link).toHaveAttribute(
              "aria-keyshortcuts",
              `Meta+${index + 1}`,
            );
          }
        }

        fireEvent.keyDown(window, { key: "3", metaKey: true });

        expect(onSelectThread).toHaveBeenCalledWith(
          rows[2]!.dataset.threadId,
        );
        expect(window.location.pathname).toBe(
          `/threads/${rows[2]!.dataset.threadId}`,
        );

        for (const [index, row] of rows.entries()) {
          const shortcut = row.querySelector<HTMLElement>("[data-shortcut]");
          if (index === 2) {
            expect(shortcut).toHaveTextContent("⌘3");
            expect(shortcut).toHaveAttribute("data-shortcut", "confirmation");
          } else {
            expect(shortcut).toBeNull();
          }
        }

        fireEvent.keyUp(window, { key: "Meta" });
        expect(rows[2]!.querySelector("[data-shortcut]")).not.toBeNull();
        act(() => {
          vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_CONFIRMATION_MS - 1);
        });
        expect(rows[2]!.querySelector("[data-shortcut]")).not.toBeNull();
        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(rows[2]!.querySelector("[data-shortcut]")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("cancels chord-triggered hints and recovers when a modifier key-up is missed", () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none" });
      const onSelectThread = vi.fn();
      renderSidebar(
        [makeThread("thread-1", "Thread 1")],
        {},
        true,
        onSelectThread,
      );
      const row = document.querySelector<HTMLElement>("[data-thread-id]")!;

      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      fireEvent.keyUp(window, { key: "Meta" });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).toBeNull();

      // Quick-switching does not have to wait for the visual hint delay.
      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      fireEvent.keyDown(window, { key: "1", metaKey: true });
      expect(onSelectThread).toHaveBeenCalledWith("thread-1");
      expect(row.querySelector("[data-shortcut]")).toHaveTextContent("⌘1");
      expect(row.querySelector("[data-shortcut]")).toHaveAttribute(
        "data-shortcut",
        "confirmation",
      );
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_CONFIRMATION_MS);
      });
      expect(row.querySelector("[data-shortcut]")).toBeNull();

      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).toBeNull();

      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).not.toBeNull();

      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(row.querySelector("[data-shortcut]")).toBeNull();

      // No Meta key-up arrives; the next trustworthy input repairs the state.
      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).not.toBeNull();
      fireEvent.keyDown(window, { key: "a", metaKey: false });
      expect(row.querySelector("[data-shortcut]")).toBeNull();

      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).not.toBeNull();
      fireEvent.focus(window);
      expect(row.querySelector("[data-shortcut]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels hints when a second modifier starts an OS-owned chord", () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none" });
      renderSidebar([makeThread("thread-1", "Thread 1")], {}, true);
      const row = document.querySelector<HTMLElement>("[data-thread-id]")!;

      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).toHaveTextContent("⌘1");

      // macOS can consume the rest of a screenshot chord, including all
      // key-up events, after the browser observes Command+Control.
      fireEvent.keyDown(window, {
        key: "Control",
        metaKey: true,
        ctrlKey: true,
      });
      expect(row.querySelector("[data-shortcut]")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).toBeNull();

      // The same cancellation applies before the initial delay elapses and
      // must not replace Command hints with Control hints.
      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      fireEvent.keyDown(window, {
        key: "Control",
        metaKey: true,
        ctrlKey: true,
      });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS);
      });
      expect(row.querySelector("[data-shortcut]")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves a pending hold across callback re-renders and uses the latest callbacks", () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none" });
      const initialSelectThread = vi.fn();
      const latestSelectThread = vi.fn();
      const latestNavigate = vi.fn();
      const { rerender, store } = renderSidebar(
        [makeThread("thread-1", "Thread 1")],
        {},
        true,
        initialSelectThread,
      );
      const row = document.querySelector<HTMLElement>("[data-thread-id]")!;

      fireEvent.keyDown(window, { key: "Meta", metaKey: true });
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS / 2);
      });
      rerender(
        <InventorySidebar
          state={makeState([makeThread("thread-1", "Thread 1")])}
          store={store}
          onSelectThread={latestSelectThread}
          onNavigate={latestNavigate}
          onOpenSettings={() => undefined}
          peekEnabled
        />,
      );
      act(() => {
        vi.advanceTimersByTime(SIDEBAR_QUICK_SWITCH_HOLD_DELAY_MS / 2);
      });

      expect(row.querySelector("[data-shortcut]")).not.toBeNull();
      fireEvent.keyDown(window, { key: "1", metaKey: true });
      expect(initialSelectThread).not.toHaveBeenCalled();
      expect(latestSelectThread).toHaveBeenCalledWith("thread-1");
      expect(latestNavigate).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the collapsed all-scope trigger to one quiet line", () => {
    seedViewPreferences({ scopeCollapsed: true });
    renderSidebar([makeThread("thread-1", "Thread")]);
    const trigger = screen.getByRole("button", { name: "Expand thread scope" });
    expect(trigger).toHaveTextContent("Scope");
    expect(trigger).not.toHaveTextContent("All threads");
    expect(trigger).not.toHaveAttribute("title");
  });

  it("collapses the scope stack while preserving an accessible active summary", async () => {
    seedViewPreferences({
      environmentFilterId: "environment-ssh",
      targetFilterId: "target-ssh",
      projectFilterName: "Sedes",
      scopeCollapsed: true,
    });
    const user = userEvent.setup();
    renderSidebar(
      [
        makeThread("thread-remote", "Remote work", {
          workspaceId: "workspace-remote",
          targetId: "target-ssh",
        }),
      ],
      {
        environments: [
          {
            id: "environment-local",
            kind: "local" as const,
            label: { text: "Local" },
            available: true,
            directoryBrowsing: "unavailable" as const,
          },
          {
            id: "environment-ssh",
            kind: "ssh" as const,
            label: { text: "Build host" },
            available: true,
            directoryBrowsing: "unavailable" as const,
          },
        ],
        workspaces: [
          {
            id: "workspace-remote",
            environmentId: "environment-ssh",
            projectId: "project-sedes",
            label: { text: "Sedes" },
            displayPath: { text: "/srv/sedes" },
            available: true,
          },
        ],
        executionTargets: [
          {
            backendInstanceId: "backend-1",
            id: "target-ssh",
            environmentId: "environment-ssh",
            label: { text: "Codex SSH" },
            backend: { label: { text: "Codex" }, brand: "codex" },
            workspaceExecution: { kind: "direct_only" },
            available: false,
            unavailableReason: { text: "Host offline" },
          },
        ],
      },
    );

    const trigger = screen.getByRole("button", {
      name: /Expand thread scope, 3 active: Build host · Codex SSH · Codex — Unavailable · Sedes/,
    });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute(
      "title",
      "Build host · Codex SSH · Codex — Unavailable · Sedes",
    );
    expect(trigger).toHaveTextContent(
      "Build host · Codex SSH · Codex — Unavailable +1",
    );
    expect(
      screen.queryByRole("combobox", { name: "Project filter" }),
    ).toBeNull();

    await user.click(trigger);
    expect(
      screen.getByRole("combobox", { name: "Project filter" }),
    ).toBeVisible();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("cascades Environment and Target while listing a multi-host project once", async () => {
    const user = userEvent.setup();
    renderSidebar(
      [
        makeThread("thread-local", "Local work"),
        makeThread("thread-remote", "Remote work", {
          workspaceId: "workspace-remote",
          targetId: "target-ssh",
        }),
        makeThread("thread-remote-pi", "Remote Pi work", {
          workspaceId: "workspace-remote",
          targetId: "target-remote-pi",
        }),
      ],
      {
        environments: [
          {
            id: "environment-local",
            kind: "local" as const,
            label: { text: "Local" },
            available: true,
            directoryBrowsing: "unavailable" as const,
          },
          {
            id: "environment-ssh",
            kind: "ssh" as const,
            label: { text: "Build host" },
            available: true,
            directoryBrowsing: "unavailable" as const,
          },
        ],
        workspaces: [
          {
            id: "workspace-1",
            environmentId: "environment-local",
            projectId: "project-agent-workspaces",
            label: { text: "agent-workspaces" },
            displayPath: { text: "/home/me/agent-workspaces" },
            available: true,
          },
          {
            id: "workspace-remote",
            environmentId: "environment-ssh",
            projectId: "project-agent-workspaces",
            label: { text: "agent-workspaces" },
            displayPath: { text: "/srv/agent-workspaces" },
            available: true,
          },
        ],
        executionTargets: [
          {
            backendInstanceId: "backend-1",
            id: "target-1",
            environmentId: "environment-local",
            label: { text: "Pi" },
            backend: { label: { text: "Pi" }, brand: "pi" },
            workspaceExecution: { kind: "direct_only" },
            available: true,
          },
          {
            backendInstanceId: "backend-1",
            id: "target-ssh",
            environmentId: "environment-ssh",
            label: { text: "Codex SSH" },
            backend: { label: { text: "Codex" }, brand: "codex" },
            workspaceExecution: { kind: "direct_only" },
            available: true,
          },
          {
            backendInstanceId: "backend-1",
            id: "target-remote-pi",
            environmentId: "environment-ssh",
            label: { text: "Pi" },
            backend: { label: { text: "Pi" }, brand: "pi" },
            workspaceExecution: { kind: "direct_only" },
            available: true,
          },
        ],
      },
    );

    await user.click(screen.getByRole("combobox", { name: "Project filter" }));
    expect(
      screen.getByRole("option", { name: "agent-workspaces" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("option", { name: "agent-workspaces · Build host" }),
    ).toBeNull();
    await user.click(screen.getByRole("option", { name: "agent-workspaces" }));
    expect(screen.getAllByTestId("project-row")).toHaveLength(1);
    expect(screen.getByText("Local work")).toBeVisible();
    expect(screen.getByText("Remote work")).toBeVisible();
    expect(screen.getByText("Remote Pi work")).toBeVisible();
    expect(document.querySelector(".sidebar-inner")).toHaveAttribute("data-environment-tint-mode", "rows");
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)!)).toMatchObject({
      projectFilterId: "project-agent-workspaces", environmentFilterId: null, targetFilterId: null,
    });

    await user.click(screen.getByRole("combobox", { name: "Target filter" }));
    expect(screen.getByRole("option", { name: "Pi" })).toBeVisible();
    // The target's name leads; backend and host read as its second line.
    const hostedCodexTarget = screen.getByRole("option", {
      name: "Codex SSH Codex · Build host",
    });
    expect(hostedCodexTarget).toBeVisible();
    expect(
      within(hostedCodexTarget).getByText("Codex · Build host"),
    ).toHaveAttribute("data-slot", "searchable-select-item-description");
    expect(
      screen.getByRole("option", { name: "Pi Build host" }),
    ).toBeVisible();
    await user.keyboard("{Escape}");

    await user.click(
      screen.getByRole("combobox", { name: "Environment filter" }),
    );
    const remoteEnvironment = screen.getByRole("option", {
      name: "Build host",
    });
    expect(
      remoteEnvironment.querySelector('[data-environment-kind="ssh"]'),
    ).not.toBeNull();
    await user.click(remoteEnvironment);
    expect(
      screen
        .getByRole("combobox", { name: "Environment filter" })
        .querySelector('[data-environment-kind="ssh"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByRole("combobox", { name: "Environment filter" })
        .querySelector(
          '.searchable-select-value [data-environment-kind="ssh"]',
        ),
    ).not.toBeNull();
    expect(screen.queryByText("Local work")).toBeNull();
    expect(screen.getByText("Remote work")).toBeVisible();
    expect(screen.getByText("Remote Pi work")).toBeVisible();

    await user.click(screen.getByRole("combobox", { name: "Target filter" }));
    const codexTarget = screen.getByRole("option", {
      name: "Codex SSH Codex",
    });
    expect(
      codexTarget.querySelector('[data-backend-brand="codex"]'),
    ).not.toBeNull();
    await user.click(codexTarget);
    expect(
      screen
        .getByRole("combobox", { name: "Target filter" })
        .querySelector('[data-backend-brand="codex"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByRole("combobox", { name: "Target filter" })
        .querySelector(
          '.searchable-select-value [data-backend-brand="codex"]',
        ),
    ).not.toBeNull();
    expect(screen.getByText("Remote work")).toBeVisible();
    expect(screen.queryByText("Remote Pi work")).toBeNull();

    await user.click(screen.getByRole("combobox", { name: "Project filter" }));
    expect(
      screen.getByRole("option", { name: "agent-workspaces" }),
    ).toBeVisible();
  });

  it("filters from a project stack label and stacks every location of the project together", async () => {
    seedViewPreferences({ groupBy: "none", stackBy: "project", showDisconnected: true });
    setClickNamesToFilter(true);
    const user = userEvent.setup();
    renderSidebar([
      makeThread("local-1", "Local one"), makeThread("local-2", "Local two"),
      makeThread("remote-1", "Remote one", { workspaceId: "remote", targetId: "remote-target" }),
      makeThread("remote-2", "Remote two", { workspaceId: "remote", targetId: "remote-target" }),
      makeThread("other", "Unrelated project", { workspaceId: "other" }),
    ], {
      environments: [
        { id: "environment-1", kind: "local", label: { text: "Local" }, available: true, directoryBrowsing: "unavailable" },
        { id: "remote-env", kind: "ssh", label: { text: "Remote host" }, available: false, directoryBrowsing: "unavailable" },
      ],
      workspaces: [
        { id: "workspace-1", environmentId: "environment-1", projectId: "project-sedes", label: { text: "Sedes" }, displayPath: { text: "/code/sedes" }, available: true },
        { id: "remote", environmentId: "remote-env", projectId: "project-sedes", label: { text: "Sedes" }, displayPath: { text: "/srv/sedes" }, available: false },
        { id: "other", environmentId: "environment-1", projectId: "project-other", label: { text: "Other" }, displayPath: { text: "/code/other" }, available: true },
      ],
    });
    const stack = screen.getByTestId("project-stack");
    expect(stack).toHaveAttribute("data-project-id", "project-sedes");
    await user.click(within(stack).getByRole("button", { name: "Filter threads by project Sedes" }));
    expect(screen.queryByText("Unrelated project")).toBeNull();
    expect(screen.getAllByTestId("project-stack")).toHaveLength(1);
    expect(screen.getByRole("combobox", { name: "Environment filter" })).toHaveTextContent("All environments");
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)!)).toMatchObject({ projectFilterId: "project-sedes" });
    await user.click(screen.getByRole("combobox", { name: "Environment filter" }));
    const remoteHost = screen.getByRole("option", { name: "Remote host Unavailable" });
    expect(remoteHost).toHaveAttribute("data-unavailable");
    expect(remoteHost).not.toHaveAttribute("aria-disabled");
    await user.click(remoteHost);
    expect(screen.getAllByTestId("project-stack")).toHaveLength(1);
    expect(screen.getByTestId("project-stack")).toHaveAttribute("data-project-id", "project-sedes");
    expect(screen.queryByText("Local one")).toBeNull();
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)!)).toMatchObject({ projectFilterId: "project-sedes", environmentFilterId: "remote-env" });
  });

  it("retains a selected project with no location on a newly scoped environment", async () => {
    seedViewPreferences({ groupBy: "none", projectFilterId: "project-remote-only" });
    const user = userEvent.setup();
    renderSidebar([
      makeThread("local", "Local work"),
      makeThread("remote", "Remote work", { workspaceId: "remote" }),
    ], {
      environments: [
        { id: "environment-1", kind: "local", label: { text: "Local" }, available: true, directoryBrowsing: "unavailable" },
        { id: "remote-env", kind: "ssh", label: { text: "Remote" }, available: true, directoryBrowsing: "unavailable" },
      ],
      workspaces: [
        { id: "workspace-1", environmentId: "environment-1", projectId: "project-local-only", label: { text: "Local only" }, displayPath: { text: "/code/local" }, available: true },
        { id: "remote", environmentId: "remote-env", projectId: "project-remote-only", label: { text: "Remote only" }, displayPath: { text: "/srv/remote" }, available: true },
      ],
    });
    expect(screen.getByText("Remote work")).toBeVisible();
    await user.click(screen.getByRole("combobox", { name: "Environment filter" }));
    await user.click(screen.getByRole("option", { name: "Local" }));
    expect(screen.getByRole("combobox", { name: "Project filter" })).toHaveTextContent("Remote only");
    expect(screen.queryByText("Local work")).toBeNull();
    expect(screen.queryByText("Remote work")).toBeNull();
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)!)).toMatchObject({ projectFilterId: "project-remote-only" });
  });

  it("keeps project names distinct from the All projects control value", async () => {
    seedViewPreferences({ groupBy: "none" });
    const user = userEvent.setup();
    renderSidebar([
      makeThread("named", "Sentinel-named work"),
      makeThread("other", "Other work", { workspaceId: "other" }),
    ], { workspaces: [
      { id: "workspace-1", environmentId: "environment-1", projectId: "project-all-projects", label: { text: "__all_projects__" }, displayPath: { text: "/repo/__all_projects__" }, available: true },
      { id: "other", environmentId: "environment-1", projectId: "project-other", label: { text: "Other" }, displayPath: { text: "/repo/other" }, available: true },
    ] });
    const picker = screen.getByRole("combobox", { name: "Project filter" });
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "__all_projects__" }));
    expect(picker).toHaveTextContent("__all_projects__");
    expect(screen.getByText("Sentinel-named work")).toBeVisible();
    expect(screen.queryByText("Other work")).toBeNull();
    expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)!)).toMatchObject({ projectFilterId: "project-all-projects" });
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "All projects" }));
    expect(screen.getByText("Other work")).toBeVisible();
  });

  it("searches scope context locally and permits selecting unavailable inventory", async () => {
    const user = userEvent.setup();
    renderSidebar([makeThread("thread-1", "Existing work")], {
      workspaces: [
        { id: "workspace-1", environmentId: "environment-1", projectId: "project-sedes", label: { text: "Sedes" }, displayPath: { text: "/srv/code/sedes" }, available: false },
        { id: "workspace-other", environmentId: "environment-1", projectId: "project-other", label: { text: "Other" }, displayPath: { text: "/srv/other" }, available: true },
      ],
    });
    const project = screen.getByRole("combobox", { name: "Project filter" });
    await user.click(project);
    await user.type(screen.getByRole("combobox", { name: "Search projects" }), "MACHINE /CODE/SEDES");
    expect(screen.queryByRole("option", { name: "Other" })).toBeNull();
    expect(project).toHaveTextContent("All projects");
    expect(screen.getByText("Existing work")).toBeVisible();
    const unavailable = screen.getByRole("option", { name: "Sedes Unavailable" });
    expect(unavailable).toHaveAttribute("data-unavailable");
    expect(unavailable).not.toHaveAttribute("aria-disabled", "true");
    await user.click(unavailable);
    expect(project).toHaveAttribute("data-scope-value", "project-sedes");
    await user.click(project);
    expect(screen.getByRole("combobox", { name: "Search projects" })).toHaveValue("");
    await user.click(screen.getByRole("option", { name: "All projects" }));
    expect(project).toHaveTextContent("All projects");
  });

  it("keeps a selected singleton Environment visible so it can be cleared", () => {
    seedViewPreferences({ environmentFilterId: "environment-1" });
    renderSidebar([makeThread("thread-1", "Scoped thread")]);
    expect(
      screen.getByRole("combobox", { name: "Environment filter" }),
    ).toHaveTextContent("Machine");
  });

  it("suppresses Target per singleton-target project even when another project differs", () => {
    renderSidebar(
      [
        makeThread("local-thread", "Local thread"),
        makeThread("remote-thread", "Remote thread", {
          workspaceId: "workspace-remote",
          targetId: "target-remote",
        }),
      ],
      {
        workspaces: [
          {
            id: "workspace-1",
            environmentId: "environment-1",
            projectId: "project-local-project",
            label: { text: "Local project" },
            displayPath: { text: "/local" },
            available: true,
          },
          {
            id: "workspace-remote",
            environmentId: "environment-1",
            projectId: "project-remote-project",
            label: { text: "Remote project" },
            displayPath: { text: "/remote" },
            available: true,
          },
        ],
        executionTargets: [
          {
            backendInstanceId: "backend-1",
            id: "target-1",
            environmentId: "environment-1",
            label: { text: "Pi" },
            backend: { label: { text: "Pi" }, brand: "pi" },
            workspaceExecution: { kind: "direct_only" },
            available: true,
          },
          {
            backendInstanceId: "backend-1",
            id: "target-remote",
            environmentId: "environment-1",
            label: { text: "Codex" },
            backend: { label: { text: "Codex" }, brand: "codex" },
            workspaceExecution: { kind: "direct_only" },
            available: true,
          },
        ],
      },
    );
    expect(screen.queryByTestId("thread-row-location")).toBeNull();
  });

  it("does not add target names to mixed-target project tree rows", () => {
    const root = makeThread("root-target", "Root target");
    const descendant = makeThread("descendant-target", "Descendant target", {
      targetId: "target-2",
    });
    renderSidebar([root], {
      executionTargets: [
        {
          backendInstanceId: "backend-1",
          id: "target-1",
          environmentId: "environment-1",
          label: { text: "Pi" },
          backend: { label: { text: "Pi" }, brand: "pi" },
          workspaceExecution: { kind: "direct_only" },
          available: true,
        },
        {
          backendInstanceId: "backend-1",
          id: "target-2",
          environmentId: "environment-1",
          label: { text: "Codex" },
          backend: { label: { text: "Codex" }, brand: "codex" },
          workspaceExecution: { kind: "direct_only" },
          available: true,
        },
      ],
      descendantPages: {
        "root-target": {
          descendants: [
            {
              thread: descendant,
              origin: forkOrigin("descendant-target", "root-target"),
              placement: nestedPlacement("descendant-target"),
            },
          ],
          loading: false,
          loaded: true,
        },
      },
      lineageFamilies: [{ sourceThreadId: "root-target", descendantCount: 1 }],
    });
    expect(screen.queryByTestId("thread-row-location")).toBeNull();
    expect(screen.queryByText("Pi")).toBeNull();
    expect(screen.queryByText("Codex")).toBeNull();
  });

  it("shows Local beside remote environments and filters by either name without selecting a thread", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "time", modes: { time: { density: "card" } } });
    const onSelectThread = vi.fn();
    const environments = [
      { id: "local", kind: "local" as const, label: { text: "Local" }, available: true, directoryBrowsing: "unavailable" as const },
      { id: "remote", kind: "ssh" as const, label: { text: "AW personal" }, available: true, directoryBrowsing: "unavailable" as const },
    ];
    const workspaces = [
      { id: "local-one", environmentId: "local", projectId: "project-one", label: { text: "One" }, displayPath: { text: "/one" }, available: true },
      { id: "local-two", environmentId: "local", projectId: "project-two", label: { text: "Two" }, displayPath: { text: "/two" }, available: true },
      { id: "remote-one", environmentId: "remote", projectId: "project-remote", label: { text: "Remote" }, displayPath: { text: "/remote" }, available: true },
    ];
    const executionTargets = environments.map((environment) => ({
      backendInstanceId: "backend-1",
      id: `target-${environment.id}`, environmentId: environment.id,
      label: { text: "Pi" }, backend: { label: { text: "Pi" }, brand: "pi" as const },
      workspaceExecution: { kind: "direct_only" as const }, available: true as const,
    }));
    renderSidebar(workspaces.map((workspace) => makeThread(workspace.id, `${workspace.label.text} thread`, {
      workspaceId: workspace.id, targetId: `target-${workspace.environmentId}`,
    })), { environments, workspaces, executionTargets }, false, onSelectThread);

    expect(screen.getAllByTestId("flat-row-environment").map((element) => element.textContent).sort()).toEqual(["AW personal", "Local", "Local"]);
    expect(screen.queryByRole("button", { name: "Filter threads by environment Local" })).toBeNull();
    act(() => setClickNamesToFilter(true));
    await user.click(screen.getAllByRole("button", { name: "Filter threads by environment Local" })[0]!);
    expect(screen.getByText("One thread")).toBeVisible();
    expect(screen.getByText("Two thread")).toBeVisible();
    expect(screen.queryByText("Remote thread")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Environment filter" })).toHaveTextContent("Local");
    expect(screen.queryByTestId("flat-row-environment")).toBeNull();
    expect(onSelectThread).not.toHaveBeenCalled();

    act(() => clearActiveSidebarFilters());
    await user.click(screen.getByRole("button", { name: "Filter threads by environment AW personal" }));
    expect(screen.queryByText("One thread")).toBeNull();
    expect(screen.queryByText("Two thread")).toBeNull();
    expect(screen.getByText("Remote thread")).toBeVisible();
    expect(onSelectThread).not.toHaveBeenCalled();
    act(() => clearActiveSidebarFilters());
    expect(screen.getAllByTestId("flat-row-environment")).toHaveLength(3);
    act(() => setClickNamesToFilter(false));
    expect(screen.queryByRole("button", { name: "Filter threads by environment AW personal" })).toBeNull();
    expect(screen.getAllByTestId("flat-row-environment")).toHaveLength(3);
  });

  it("omits the sole local environment even when name shortcuts are enabled", () => {
    seedViewPreferences({ groupBy: "time", modes: { time: { density: "card" } } });
    setClickNamesToFilter(true);
    renderSidebar([makeThread("only", "Only thread")]);
    expect(screen.queryByTestId("flat-row-environment")).toBeNull();
    expect(screen.getByRole("button", { name: "Filter threads by project Sedes" })).toBeVisible();
  });

  it("filters from a card project name and clears through the existing Back action", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "time", modes: { time: { density: "card" } } });
    const onSelectThread = vi.fn();
    const workspaces = ["Alpha", "Beta"].map((name) => ({
      id: `workspace-${name}`,
      environmentId: "environment-1",
      projectId: `project-${name.toLowerCase()}`,
      label: { text: name },
      displayPath: { text: `/workspace/${name}` },
      available: true,
    }));
    renderSidebar(
      workspaces.map((workspace) => makeThread(workspace.id, `${workspace.label.text} thread`, {
        workspaceId: workspace.id,
      })),
      { workspaces },
      false,
      onSelectThread,
    );
    expect(screen.queryByRole("button", { name: "Filter threads by project Alpha" })).toBeNull();
    act(() => setClickNamesToFilter(true));
    await user.click(screen.getByRole("button", { name: "Filter threads by project Alpha" }));
    expect(screen.queryByText("Beta thread")).toBeNull();
    expect(screen.getByText("Alpha thread")).toBeVisible();
    expect(onSelectThread).not.toHaveBeenCalled();
    expect(hasActiveSidebarFilters()).toBe(true);
    act(() => clearActiveSidebarFilters());
    expect(hasActiveSidebarFilters()).toBe(false);
    expect(screen.getByText("Beta thread")).toBeVisible();
    act(() => setClickNamesToFilter(false));
    expect(screen.queryByRole("button", { name: "Filter threads by project Alpha" })).toBeNull();
  });

  it("persists one project filter across project and flat views and clears it", async () => {
    const user = userEvent.setup();
    const workspaces = [
      {
        id: "workspace-a",
        environmentId: "environment-1",
        projectId: "project-alpha",
        label: { text: "Alpha" },
        displayPath: { text: "/workspace/alpha" },
        available: true,
      },
      {
        id: "workspace-b",
        environmentId: "environment-1",
        projectId: "project-beta",
        label: { text: "Beta" },
        displayPath: { text: "/workspace/beta" },
        available: true,
      },
    ];
    renderSidebar(
      [
        makeThread("thread-a", "Alpha thread", {
          workspaceId: "workspace-a",
        }),
        makeThread("thread-b", "Beta thread", {
          workspaceId: "workspace-b",
        }),
      ],
      { workspaces },
    );

    await user.click(screen.getByRole("combobox", { name: "Project filter" }));
    await user.click(screen.getByRole("option", { name: "Beta" }));

    expect(screen.queryByText("Alpha thread")).toBeNull();
    expect(screen.getByText("Beta thread")).toBeInTheDocument();
    expect(
      JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
    ).toMatchObject({ projectFilterId: "project-beta" });

    await user.click(screen.getByTestId("view-quick-toggle"));
    expect(screen.queryByText("Alpha thread")).toBeNull();
    expect(screen.getByText("Beta thread")).toBeInTheDocument();

    await user.click(screen.getByRole("combobox", { name: "Project filter" }));
    await user.click(screen.getByRole("option", { name: "All projects" }));
    expect(screen.getByText("Alpha thread")).toBeInTheDocument();
    expect(screen.getByText("Beta thread")).toBeInTheDocument();
  });

  it("filters from a folder shortcut without coupling disclosure to selection", async () => {
    const user = userEvent.setup();
    renderSidebar(
      [
        makeThread("thread-a", "Alpha thread", {
          workspaceId: "workspace-a",
        }),
        makeThread("thread-b", "Beta thread", {
          workspaceId: "workspace-b",
        }),
      ],
      {
        workspaces: [
          {
            id: "workspace-a",
            environmentId: "environment-1",
            projectId: "project-alpha",
            label: { text: "Alpha" },
            displayPath: { text: "/workspace/alpha" },
            available: true,
          },
          {
            id: "workspace-b",
            environmentId: "environment-1",
            projectId: "project-beta",
            label: { text: "Beta" },
            displayPath: { text: "/workspace/beta" },
            available: true,
          },
        ],
      },
    );

    const betaDisclosure = screen.getAllByTestId("project-row")[1]!;
    expect(betaDisclosure).toHaveAttribute("data-state", "closed");
    await user.click(screen.getByRole("button", { name: "Filter to Beta" }));

    expect(screen.queryByText("Alpha thread")).toBeNull();
    expect(screen.getByText("Beta thread")).toBeInTheDocument();
    expect(screen.getByTestId("project-row")).toHaveAttribute(
      "data-state",
      "open",
    );

    await user.click(screen.getByRole("button", { name: "Clear Beta filter" }));
    expect(
      screen.getByRole("combobox", { name: "Project filter" }),
    ).toHaveTextContent("All projects");
    expect(screen.getAllByTestId("project-row")).toHaveLength(2);

    const betaDisclosureAfterClear = screen.getAllByTestId("project-row")[1]!;
    await user.click(betaDisclosureAfterClear);
    expect(betaDisclosureAfterClear).toHaveAttribute("data-state", "closed");
    expect(
      screen.getByRole("combobox", { name: "Project filter" }),
    ).toHaveTextContent("All projects");
    expect(screen.getAllByTestId("project-row")).toHaveLength(2);
  });

  it("scopes shelves and paged descendants and repairs a stale stored filter", async () => {
    const workspaces = [
      {
        id: "workspace-a",
        environmentId: "environment-1",
        projectId: "project-alpha",
        label: { text: "Alpha" },
        displayPath: { text: "/workspace/alpha" },
        available: true,
      },
      {
        id: "workspace-b",
        environmentId: "environment-1",
        projectId: "project-beta",
        label: { text: "Beta" },
        displayPath: { text: "/workspace/beta" },
        available: true,
      },
    ];
    const betaRoot = makeThread("beta-root", "Beta root", {
      workspaceId: "workspace-b",
    });
    const alphaPaged = makeThread("alpha-paged", "Alpha paged fork", {
      workspaceId: "workspace-a",
    });
    seedViewPreferences({
      projectFilterId: "project-beta",
    });
    const view = renderSidebar(
      [
        betaRoot,
        makeThread("alpha-snoozed", "Alpha snoozed", {
          workspaceId: "workspace-a",
          inventoryState: "snoozed",
        }),
        makeThread("beta-snoozed", "Beta snoozed", {
          workspaceId: "workspace-b",
          inventoryState: "snoozed",
        }),
      ],
      {
        workspaces,
        descendantPages: {
          "beta-root": {
            descendants: [
              {
                thread: alphaPaged,
                origin: forkOrigin("alpha-paged", "beta-root"),
                placement: nestedPlacement("alpha-paged"),
              },
            ],
            loading: false,
            loaded: false,
            nextCursor: "more-global-descendants",
          },
        },
        lineageFamilies: [{ sourceThreadId: "beta-root", descendantCount: 1 }],
      },
    );

    expect(screen.getByText("Beta root")).toBeInTheDocument();
    expect(screen.getByText("Beta snoozed")).toBeInTheDocument();
    expect(screen.queryByText("Alpha snoozed")).toBeNull();
    expect(screen.queryByText("Alpha paged fork")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "Expand fork family for Beta root",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Show all runs/forks" }),
    ).toBeNull();
    expect(
      screen
        .getAllByTestId("inventory-shelf")
        .find((shelf) => shelf.getAttribute("data-shelf") === "automations"),
    ).toHaveTextContent("Automations · 0");
    expect(
      screen
        .getAllByTestId("inventory-shelf")
        .find((shelf) => shelf.getAttribute("data-shelf") === "snoozed"),
    ).toHaveTextContent("Snoozed · 1");

    await userEvent.setup().click(screen.getByTestId("view-quick-toggle"));
    expect(screen.getByText("Beta root")).toBeInTheDocument();
    expect(screen.queryByText("Alpha paged fork")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Show all runs/forks" }),
    ).toBeNull();

    seedViewPreferences({ projectFilterId: "project-missing" });
    view.rerender(
      <InventorySidebar
        state={makeState([betaRoot], { workspaces })}
        store={view.store}
        onNavigate={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
      ).toMatchObject({ projectFilterId: null }),
    );
    expect(
      screen.getByRole("combobox", { name: "Project filter" }),
    ).toHaveTextContent("All projects");
  });

  describe("saved project-name filters", () => {
    const workspaces = [
      {
        id: "workspace-a",
        environmentId: "environment-1",
        projectId: "project-alpha",
        label: { text: "alpha" },
        displayPath: { text: "/workspace/alpha" },
        available: true,
      },
      {
        id: "workspace-b",
        environmentId: "environment-1",
        projectId: "project-beta",
        label: { text: "beta" },
        displayPath: { text: "/workspace/beta" },
        available: true,
      },
      {
        id: "workspace-b-copy",
        environmentId: "environment-1",
        projectId: "project-beta-copy",
        label: { text: "beta" },
        displayPath: { text: "/copies/beta" },
        available: true,
      },
    ];
    const projects = [
      { id: "project-alpha", name: "Alpha", revision: 0 },
      { id: "project-beta", name: "Beta", revision: 0 },
      { id: "project-beta-copy", name: "Beta copy", revision: 0 },
    ];
    const threads = [
      makeThread("thread-a", "Alpha thread", { workspaceId: "workspace-a" }),
      makeThread("thread-b", "Beta thread", { workspaceId: "workspace-b" }),
    ];
    const stored = () =>
      JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}");

    it("migrates to the one matching project only against an authoritative snapshot", async () => {
      seedViewPreferences({ groupBy: "none", projectFilterName: "alpha" });
      const view = renderSidebar(threads, {
        workspaces,
        projects,
        authoritative: false,
      });
      expect(stored()).toMatchObject({ projectFilterName: "alpha", projectFilterId: null });
      expect(screen.getByText("Alpha thread")).toBeInTheDocument();
      expect(screen.getByText("Beta thread")).toBeInTheDocument();

      view.rerender(
        <InventorySidebar
          state={makeState(threads, { workspaces, projects })}
          store={view.store}
          onNavigate={() => undefined}
          onOpenSettings={() => undefined}
        />,
      );
      await waitFor(() =>
        expect(stored()).toMatchObject({ projectFilterId: "project-alpha" }),
      );
      expect(stored()).not.toHaveProperty("projectFilterName");
      expect(screen.getByText("Alpha thread")).toBeInTheDocument();
      expect(screen.queryByText("Beta thread")).toBeNull();
    });

    it("clears an ambiguous or unmatched name", async () => {
      seedViewPreferences({ groupBy: "none", projectFilterName: "beta" });
      const view = renderSidebar(threads, { workspaces, projects });
      await waitFor(() => expect(stored()).not.toHaveProperty("projectFilterName"));
      expect(stored()).toMatchObject({ projectFilterId: null });

      seedViewPreferences({ groupBy: "none", projectFilterName: "gone" });
      view.rerender(
        <InventorySidebar
          state={makeState(threads, { workspaces, projects })}
          store={view.store}
          onNavigate={() => undefined}
          onOpenSettings={() => undefined}
        />,
      );
      await waitFor(() => expect(stored()).not.toHaveProperty("projectFilterName"));
      expect(stored()).toMatchObject({ projectFilterId: null });
      expect(screen.getByText("Beta thread")).toBeInTheDocument();
    });
  });

  it("opens questions from both hierarchy and flat sidebar indicators", async () => {
    const user = userEvent.setup();
    const requestQuestionInboxOpen = vi.fn();
    const registry = { get: vi.fn(() => ({ requestQuestionInboxOpen })) } as unknown as ThreadStoreRegistry;
    const onSelectThread = vi.fn();
    renderSidebar([
      makeThread("thread-a", "Questions pending", { pendingQuestionCount: 2 }),
      makeThread("thread-b", "No questions"),
    ], {}, false, onSelectThread, false, registry);
    expect(screen.getAllByRole("button", { name: "2 unanswered questions" })).toHaveLength(1);
    await user.click(screen.getByTestId("thread-row-question-indicator"));
    expect(requestQuestionInboxOpen).toHaveBeenCalledTimes(1);
    expect(onSelectThread).toHaveBeenCalledWith("thread-a");
    await user.click(screen.getByTestId("view-quick-toggle"));
    await user.click(screen.getByTestId("flat-row-question-indicator"));
    expect(requestQuestionInboxOpen).toHaveBeenCalledTimes(2);
    expect(registry.get).toHaveBeenLastCalledWith("thread-a");
    expect(onSelectThread).toHaveBeenCalledTimes(2);
  });

  it.each(["project", "time", "state", "none"] as const)(
    "can reveal disconnected threads directly from an empty %s view",
    async groupBy => {
      seedViewPreferences({ groupBy });
      renderSidebar([makeThread("lost", "Lost worker", { runState: "disconnected", available: false })]);
      expect(screen.queryByText("Lost worker")).toBeNull();
      await userEvent.setup().click(screen.getByRole("button", { name: "Show disconnected threads" }));
      expect(screen.getByText("Lost worker")).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)!)).toMatchObject({ showDisconnected: true });
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "hides disconnected rows in %s until shown and restores them on reconnect",
    async groupBy => {
      const user = userEvent.setup();
      seedViewPreferences({ groupBy });
      const local = makeThread("local", "Connected work");
      const idle = makeThread("remote", "Remote idle", { workspaceId: "remote", pinned: true });
      const lost = makeThread("lost", "Lost worker", { runState: "disconnected", available: false });
      const options = (available: boolean): StateOptions => ({
        environments: [
          { id: "environment-1", kind: "local", label: { text: "Local" }, available: true, directoryBrowsing: "unavailable" },
          { id: "remote-env", kind: "ssh", label: { text: "Build host" }, available, directoryBrowsing: "unavailable" },
        ],
        workspaces: [
          { id: "workspace-1", environmentId: "environment-1", projectId: "project-sedes", label: { text: "Sedes" }, displayPath: { text: "/code/sedes" }, available: true },
          { id: "remote", environmentId: "remote-env", projectId: "project-sedes", label: { text: "Sedes" }, displayPath: { text: "/srv/sedes" }, available },
        ],
      });
      const view = renderSidebar([local, idle, lost], options(false));
      expect(screen.getByText("Connected work")).toBeInTheDocument();
      expect(screen.queryByText("Remote idle")).toBeNull();
      expect(screen.queryByText("Lost worker")).toBeNull();
      await user.click(screen.getByTestId("view-options-trigger"));
      const toggle = await screen.findByRole("menuitemcheckbox", { name: "Disconnected threads" });
      expect(toggle).toHaveAttribute("aria-checked", "false");
      await user.click(toggle);
      expect(JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY)!)).toMatchObject({ showDisconnected: true });
      expect(screen.getByText("Remote idle")).toBeInTheDocument();
      expect(screen.getByText("Lost worker")).toBeInTheDocument();
      await user.click(toggle);
      await user.keyboard("{Escape}");
      expect(screen.queryByText("Lost worker")).toBeNull();
      view.rerenderSidebar(makeState([local, idle, makeThread("lost", "Lost worker")], options(true)));
      expect(screen.getByText("Remote idle")).toBeInTheDocument();
      expect(screen.getByText("Lost worker")).toBeInTheDocument();
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "filters %s threads by direct open tasks and shares menu, toolbar, and clear-filter state",
    async (groupBy) => {
      const user = userEvent.setup();
      seedViewPreferences({ groupBy });
      const threads = [
        makeThread("open", "Open work"),
        makeThread("pinned", "Pinned work", { pinned: true }),
        makeThread("done", "Completed work"),
        makeThread("plain", "Plain work"),
      ];
      renderSidebar(threads, {
        tasks: [
          makeTask("open-task", { kind: "thread", threadId: "open" }),
          makeTask("pinned-task", { kind: "thread", threadId: "pinned" }),
          makeTask("done-task", { kind: "thread", threadId: "done" }, isoAtNoon(0)),
          makeTask("project-task", { kind: "project", projectId: "project-sedes" }),
          makeTask("global-task", { kind: "global" }),
        ],
      });
      const toggle = screen.getByRole("button", { name: "Has open tasks" });
      await user.click(toggle);
      expect(toggle).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByText("Open work")).toBeInTheDocument();
      expect(screen.getByText("Pinned work")).toBeInTheDocument();
      expect(screen.queryByText("Completed work")).toBeNull();
      expect(screen.queryByText("Plain work")).toBeNull();
      await user.click(screen.getByTestId("view-options-trigger"));
      const item = await screen.findByRole("menuitemcheckbox", { name: "Has open tasks" });
      expect(item).toHaveAttribute("aria-checked", "true");
      await user.click(item);
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByText("Plain work")).toBeInTheDocument();
      await user.click(item);
      expect(screen.queryByText("Plain work")).toBeNull();
      await user.keyboard("{Escape}");
      expect(hasActiveSidebarFilters()).toBe(true);
      act(() => clearActiveSidebarFilters());
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByText("Completed work")).toBeInTheDocument();
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "updates the %s open-task filter when tasks complete, reopen, move, and disappear",
    (groupBy) => {
      seedViewPreferences({ groupBy, hasOpenTasks: true });
      const threads = [makeThread("thread-1", "Task work")];
      const open = makeTask("task-1", { kind: "thread", threadId: "thread-1" });
      const view = renderSidebar(threads, { tasks: [open] });
      expect(screen.getByText("Task work")).toBeInTheDocument();
      view.rerenderSidebar(makeState(threads, { tasks: [{ ...open, completedAt: isoAtNoon(0) }] }));
      expect(screen.queryByText("Task work")).toBeNull();
      view.rerenderSidebar(makeState(threads, { tasks: [open] }));
      expect(screen.getByText("Task work")).toBeInTheDocument();
      view.rerenderSidebar(makeState(threads, { tasks: [makeTask("task-1", { kind: "project", projectId: "project-sedes" })] }));
      expect(screen.queryByText("Task work")).toBeNull();
      view.rerenderSidebar(makeState(threads, { tasks: [open] }));
      expect(screen.getByText("Task work")).toBeInTheDocument();
      view.rerenderSidebar(makeState(threads, { tasks: [] }));
      expect(screen.queryByText("Task work")).toBeNull();
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "includes only matching paged descendants in the %s open-task filter",
    (groupBy) => {
      seedViewPreferences({ groupBy, hasOpenTasks: true });
      const root = makeThread("root", "Root without tasks");
      const child = makeThread("child", "Paged task work");
      const other = makeThread("other", "Paged plain work");
      renderSidebar([root], {
        tasks: [makeTask("child-task", { kind: "thread", threadId: "child" })],
        descendantPages: {
          root: {
            descendants: [child, other].map((thread) => ({
              thread,
              origin: forkOrigin(thread.id, "root"),
              placement: nestedPlacement(thread.id),
            })),
            loading: false,
            loaded: true,
          },
        },
      });
      expect(screen.getByText("Paged task work")).toBeInTheDocument();
      expect(screen.queryByText("Root without tasks")).toBeNull();
      expect(screen.queryByText("Paged plain work")).toBeNull();
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "combines the %s open-task filter with scope, search, Show, and pinned-only preferences",
    (groupBy) => {
      seedViewPreferences({
        groupBy,
        hasOpenTasks: true,
        groupFilterId: "group-1",
        show: { snoozed: false, parked: false, settled: true, drafts: false },
        modes: groupBy === "project" ? {} : { [groupBy]: { pinnedOnly: true } },
      });
      const matching = { pinned: true, groupId: "group-1" };
      const threads = [
        makeThread("match", "Match open work", matching),
        makeThread("done", "Match completed work", matching),
        makeThread("other-group", "Match other group", { pinned: true }),
        makeThread("other-search", "Other open work", matching),
        makeThread("snoozed", "Match snoozed work", { ...matching, inventoryState: "snoozed" }),
        makeThread("parked", "Match parked work", { ...matching, inventoryState: "parked" }),
        makeThread("draft", "Match draft work", { ...matching, backingState: "unbound" }),
        makeThread("unpinned", "Match unpinned work", { groupId: "group-1" }),
      ];
      const options: StateOptions = {
        search: "Match",
        groups: [{ id: "group-1", name: "Selected group", revision: 0, mainThreadId: "thread-1", memberCount: 7, activeMemberCount: 5 }],
        tasks: threads.map((thread) => makeTask(
          `task-${thread.id}`,
          { kind: "thread", threadId: thread.id },
          thread.id === "done" ? isoAtNoon(0) : null,
        )),
      };
      const view = renderSidebar(threads, options);
      // The application store supplies search matches and their ancestors in
      // visibleThreads while retaining the complete snapshot for lineage.
      view.rerenderSidebar({
        ...makeState(threads, options),
        visibleThreads: threads.filter(({ title }) => title.text.includes("Match")),
      });
      expect(screen.getByText("Match open work")).toBeInTheDocument();
      for (const title of ["Match completed work", "Match other group", "Other open work", "Match snoozed work", "Match parked work", "Match draft work"]) {
        expect(screen.queryByText(title)).toBeNull();
      }
      if (groupBy === "project") {
        expect(screen.getByText("Match unpinned work")).toBeInTheDocument();
      } else {
        expect(screen.queryByText("Match unpinned work")).toBeNull();
      }
    },
  );

  it("filters project shelves and their counts by directly assigned open tasks", () => {
    seedViewPreferences({ groupBy: "project", hasOpenTasks: true });
    const automations = { totalCount: 1, enabledCount: 1, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 1 };
    const threads = [
      makeThread("scheduled-open", "Scheduled open work", { automations }),
      makeThread("scheduled-plain", "Scheduled plain work", { automations }),
      makeThread("snoozed-open", "Snoozed open work", { inventoryState: "snoozed" }),
      makeThread("snoozed-plain", "Snoozed plain work", { inventoryState: "snoozed" }),
      makeThread("parked-open", "Parked open work", { inventoryState: "parked" }),
      makeThread("parked-plain", "Parked plain work", { inventoryState: "parked" }),
    ];
    renderSidebar(threads, {
      tasks: threads.filter(({ id }) => id.endsWith("-open")).map(({ id }) =>
        makeTask(`task-${id}`, { kind: "thread", threadId: id }),
      ),
    });
    for (const [shelf, prefix] of [["automations", "Scheduled"], ["snoozed", "Snoozed"], ["parked", "Parked"]]) {
      const section = document.querySelector<HTMLElement>(`[data-shelf="${shelf}"]`)!;
      expect(section).toHaveTextContent("· 1");
      expect(within(section).getByText(`${prefix} open work`)).toBeInTheDocument();
      expect(within(section).queryByText(`${prefix} plain work`)).toBeNull();
    }
  });

  it.each(["project", "time", "state", "none"] as const)(
    "discovers unloaded task-bearing descendants in %s without displaying nonmatching rows",
    async (groupBy) => {
      const user = userEvent.setup();
      seedViewPreferences({ groupBy, hasOpenTasks: true });
      const root = makeThread("root", "Task source");
      const child = makeThread("child", "Paged open-task child");
      const plain = makeThread("plain", "Paged plain child");
      const options: StateOptions = {
        tasks: [root, child].map(({ id }) => makeTask(`task-${id}`, { kind: "thread", threadId: id })),
        lineageFamilies: [{ sourceThreadId: root.id, descendantCount: 2 }],
      };
      const view = renderSidebar([root], options);
      const pageFor = (threads: readonly ThreadSummary[], paging: { nextCursor?: string; loading?: boolean } = {}) => ({
        descendants: threads.map((thread) => ({
          thread,
          origin: forkOrigin(thread.id, root.id),
          placement: nestedPlacement(thread.id),
        })),
        loaded: true,
        loading: paging.loading ?? false,
        ...(paging.nextCursor ? { nextCursor: paging.nextCursor } : {}),
      });
      await user.click(screen.getByRole("button", { name: "Show all runs/forks" }));
      expect(view.store.loadMoreDescendants).toHaveBeenCalledExactlyOnceWith(root.id);
      view.rerenderSidebar(makeState([root], {
        ...options,
        descendantPages: { root: pageFor([plain], { nextCursor: "next-page" }) },
      }));
      expect(screen.queryByText("Paged plain child")).toBeNull();
      expect(screen.queryByText("Paged open-task child")).toBeNull();
      if (groupBy !== "project") expect(screen.queryByTestId("flat-row-fork-indicator")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Show all runs/forks" }));
      expect(view.store.loadMoreDescendants).toHaveBeenCalledTimes(2);
      view.rerenderSidebar(makeState([root], {
        ...options,
        descendantPages: { root: pageFor([plain], { nextCursor: "next-page", loading: true }) },
      }));
      expect(screen.getByRole("button", { name: "Loading runs/forks…" })).toBeDisabled();
      view.rerenderSidebar(makeState([root], {
        ...options,
        descendantPages: { root: pageFor([plain, child]) },
      }));
      expect(screen.getByText("Paged open-task child")).toBeInTheDocument();
      expect(screen.queryByText("Paged plain child")).toBeNull();
      expect(screen.queryByRole("button", { name: "Show all runs/forks" })).toBeNull();
      if (groupBy !== "project") expect(screen.getByRole("img", { name: "1 fork" })).toBeInTheDocument();
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "keeps global descendant paging disabled under scope filters in the %s task view",
    (groupBy) => {
      seedViewPreferences({ groupBy, hasOpenTasks: true, groupFilterId: "group-1" });
      const root = makeThread("root", "Scoped task source", { groupId: "group-1" });
      renderSidebar([root], {
        groups: [{ id: "group-1", name: "Scoped group", revision: 0, mainThreadId: "thread-1", memberCount: 1, activeMemberCount: 1 }],
        tasks: [makeTask("root-task", { kind: "thread", threadId: root.id })],
        lineageFamilies: [{ sourceThreadId: root.id, descendantCount: 2 }],
        descendantPages: { root: { descendants: [], loaded: false, loading: false, nextCursor: "next-page" } },
      });
      expect(screen.getByText("Scoped task source")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Show all runs/forks" })).toBeNull();
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "does not offer to reload already-known nonmatching descendants in the %s task view",
    (groupBy) => {
      seedViewPreferences({ groupBy, hasOpenTasks: true });
      const root = makeThread("root", "Task source");
      const child = makeThread("child", "Known plain child");
      renderSidebar([root, child], {
        tasks: [makeTask("root-task", { kind: "thread", threadId: root.id })],
        forkOrigins: [forkOrigin(child.id, root.id)],
        lineagePlacements: [nestedPlacement(child.id)],
        lineageFamilies: [{ sourceThreadId: root.id, descendantCount: 1 }],
      });
      expect(screen.getByText("Task source")).toBeInTheDocument();
      expect(screen.queryByText("Known plain child")).toBeNull();
      expect(screen.queryByRole("button", { name: "Show all runs/forks" })).toBeNull();
    },
  );

  it.each(["project", "time", "state", "none"] as const)(
    "explains and clears an empty open-task filter in the %s view",
    async (groupBy) => {
      const user = userEvent.setup();
      seedViewPreferences({ groupBy, hasOpenTasks: true });
      renderSidebar([makeThread("plain", "Existing plain thread")]);
      expect(screen.getByText("No threads with open tasks match the current filters")).toBeInTheDocument();
      expect(screen.queryByText("Start a thread when an idea is ready.")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Clear filters" }));
      expect(screen.getByText("Existing plain thread")).toBeInTheDocument();
      expect(screen.getByTestId("view-tasks-toggle")).toHaveAttribute("aria-pressed", "false");
      expect(hasActiveSidebarFilters()).toBe(false);
    },
  );

  it("explains an empty active section while open-task matches remain in project shelves", () => {
    seedViewPreferences({ groupBy: "project", hasOpenTasks: true });
    const parked = makeThread("parked", "Parked task work", { inventoryState: "parked" });
    renderSidebar([parked], {
      tasks: [makeTask("parked-task", { kind: "thread", threadId: parked.id })],
    });
    expect(screen.getByText("No active threads with open tasks")).toBeInTheDocument();
    expect(screen.queryByText("No threads with open tasks match the current filters")).toBeNull();
    expect(screen.getByText("Parked task work")).toBeInTheDocument();
  });

  it("explains an empty open-task search without clearing the search text", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "project", hasOpenTasks: true });
    renderSidebar([makeThread("plain", "Matching plain thread")], { search: "Matching" });
    expect(screen.getByText("No threads with open tasks match the current filters")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("searchbox", { name: "Search threads" })).toHaveValue("Matching");
    expect(screen.getByText("Matching plain thread")).toBeInTheDocument();
  });

  it("shows only open direct thread tasks in project and flat rows", async () => {
    const user = userEvent.setup();
    const completedAt = isoAtNoon(0);
    const threads = [
      makeThread("thread-a", "Thread with tasks", {
        stashedPromptCount: 1,
        pendingQuestionCount: 0,
        turnBookmarkCount: 2,
        nonArchivedWorkpadCount: 1,
      }),
      makeThread("thread-b", "Thread without direct tasks"),
      makeThread("thread-c", "Thread with completed tasks"),
    ];
    const view = renderSidebar(threads, {
      tasks: [
        makeTask("open-a", { kind: "thread", threadId: "thread-a" }),
        makeTask(
          "done-a",
          { kind: "thread", threadId: "thread-a" },
          completedAt,
        ),
        makeTask("project-task", {
          kind: "project",
          projectId: "project-sedes",
        }),
        makeTask("global-task", { kind: "global" }),
        makeTask(
          "done-c",
          { kind: "thread", threadId: "thread-c" },
          completedAt,
        ),
      ],
    });

    const projectTaskRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-a"]',
    )!;
    const projectWorkpad = within(projectTaskRow).getByRole("img", { name: "1 workpad" });
    expect(projectWorkpad.textContent).toBe("");
    expect(projectWorkpad.querySelector(".lucide-notepad-text")).toBeInTheDocument();
    expect(within(projectTaskRow).getByRole("img", { name: "1 open task" }).querySelector(".lucide-list-checks")).toBeInTheDocument();
    expect(
      within(projectTaskRow).getByRole("img", {
        name: "1 open task",
      }),
    ).toBeInTheDocument();
    expect(
      within(projectTaskRow).getByRole("img", {
        name: "1 stashed prompt",
      }),
    ).toBeInTheDocument();
    expect(
      within(projectTaskRow).getByRole("img", {
        name: "2 bookmarked turns",
      }),
    ).toBeInTheDocument();
    expect(
      projectTaskRow.querySelector(
        ".thread-row-default-trailing > .thread-row-indicators",
      ),
    ).not.toBeNull();
    expect(
      projectTaskRow.querySelector(".thread-row-link .thread-row-indicators"),
    ).toBeNull();
    const plainProjectRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-b"]',
    )!;
    expect(within(plainProjectRow).queryByRole("img", { name: /workpad/ })).toBeNull();
    expect(
      within(plainProjectRow).queryByRole("img", { name: /task/i }),
    ).toBeNull();
    expect(
      within(plainProjectRow).queryByRole("img", { name: /stashed prompt/i }),
    ).toBeNull();
    const completedProjectRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-c"]',
    )!;
    expect(
      within(completedProjectRow).queryByRole("img", { name: /task/i }),
    ).toBeNull();

    await user.click(screen.getByTestId("view-quick-toggle"));
    const flatTaskRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-a"]',
    )!;
    const flatWorkpad = within(flatTaskRow).getByRole("img", { name: "1 workpad" });
    expect(flatWorkpad.textContent).toBe("");
    expect(flatWorkpad.querySelector(".lucide-notepad-text")).toBeInTheDocument();
    expect(within(flatTaskRow).getByRole("img", { name: "1 open task" }).querySelector(".lucide-list-checks")).toBeInTheDocument();
    expect(
      within(flatTaskRow).getByRole("img", {
        name: "1 open task",
      }),
    ).toBeInTheDocument();
    expect(
      within(flatTaskRow).getByRole("img", {
        name: "2 bookmarked turns",
      }),
    ).toBeInTheDocument();
    expect(
      flatTaskRow.querySelector(
        ".flat-row-default-trailing > .flat-row-indicators",
      ),
    ).not.toBeNull();
    expect(
      flatTaskRow.querySelector(".flat-row-link .flat-row-indicators"),
    ).toBeNull();
    const plainFlatRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-b"]',
    )!;
    expect(within(plainFlatRow).queryByRole("img", { name: /workpad/ })).toBeNull();
    expect(
      within(plainFlatRow).queryByRole("img", { name: /task/i }),
    ).toBeNull();
    const completedFlatRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-c"]',
    )!;
    expect(
      within(completedFlatRow).queryByRole("img", { name: /task/i }),
    ).toBeNull();

    view.rerender(
      <InventorySidebar
        state={makeState(threads, { tasks: [] })}
        store={view.store}
        onNavigate={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    expect(
      within(
        document.querySelector<HTMLElement>('[data-thread-id="thread-a"]')!,
      ).queryByRole("img", { name: /task/i }),
    ).toBeNull();

    await user.click(screen.getByTestId("view-quick-toggle"));
    expect(
      within(
        document.querySelector<HTMLElement>('[data-thread-id="thread-a"]')!,
      ).queryByRole("img", { name: /task/i }),
    ).toBeNull();
  });

  it("opens a path in the selected workspace's environment", async () => {
    const user = userEvent.setup();
    const { store, rerenderSidebar } = renderSidebar([], {
      environments: [
        {
          id: "environment-local",
          kind: "local" as const,
          label: { text: "This machine" },
          available: true,
          directoryBrowsing: "unavailable" as const,
        },
        {
          id: "environment-ssh",
          kind: "ssh" as const,
          label: { text: "Build host" },
          available: true,
          directoryBrowsing: "unavailable" as const,
        },
      ],
      workspaces: [
        {
          id: "workspace-remote",
          environmentId: "environment-ssh",
          projectId: "project-remote-project",
          label: { text: "Remote project" },
          displayPath: { text: "/srv/project" },
          available: true,
        },
      ],
    });

    await user.click(screen.getByRole("button", { name: "Add project" }));
    await user.type(
      screen.getByRole("textbox", { name: "Absolute directory path" }),
      "/local/stale",
    );
    await user.click(
      screen.getByRole("combobox", { name: "Directory environment" }),
    );
    await user.click(screen.getByRole("option", { name: "Build host" }));
    await user.type(screen.getByLabelText("Absolute directory path"), "/srv/new");
    store.openWorkspace.mockResolvedValueOnce({ id: "workspace-new", projectId: "project-new-remote-project" });
    const published = makeState([], {
        environments: [
          {
            id: "environment-ssh",
            kind: "ssh" as const,
            label: { text: "Build host" },
            available: true,
            directoryBrowsing: "unavailable" as const,
          },
        ],
        workspaces: [
          {
            id: "workspace-remote",
            environmentId: "environment-ssh",
            projectId: "project-remote-project",
            label: { text: "Remote project" },
            displayPath: { text: "/srv/project" },
            available: true,
          },
          {
            id: "workspace-new",
            environmentId: "environment-ssh",
            projectId: "project-new-remote-project",
            label: { text: "New remote project" },
            displayPath: { text: "/srv/new" },
            available: true,
          },
        ],
      });
    await user.click(within(screen.getByRole("dialog", { name: "Add project" })).getByRole("button", { name: "Add project" }));

    expect(store.openWorkspace).toHaveBeenCalledWith(
      "/srv/new",
      "environment-ssh",
      { kind: "new", name: "new" },
    );
    expect(
      JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
    ).not.toMatchObject({ projectFilterId: "project-new-remote-project" });
    rerenderSidebar(published);
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
      ).toMatchObject({ projectFilterId: "project-new-remote-project" }),
    );
    // The new location's project group opens with the filter.
    expect(screen.getByTestId("project-row")).toHaveAttribute(
      "data-project-id",
      "project-new-remote-project",
    );
    expect(screen.getByTestId("project-row")).toHaveAttribute(
      "data-state",
      "open",
    );
    expect(store.refresh).not.toHaveBeenCalled();
  });

  it("does not replace a newer project selection when an opened workspace publishes late", async () => {
    const user = userEvent.setup();
    const environments = [
      {
        id: "environment-local",
        kind: "local" as const,
        label: { text: "This machine" },
        available: true,
        directoryBrowsing: "unavailable" as const,
      },
      {
        id: "environment-ssh",
        kind: "ssh" as const,
        label: { text: "Build host" },
        available: true,
        directoryBrowsing: "unavailable" as const,
      },
    ];
    const remoteWorkspace = {
      id: "workspace-remote",
      environmentId: "environment-ssh",
      projectId: "project-remote-project",
      label: { text: "Remote project" },
      displayPath: { text: "/srv/project" },
      available: true,
    };
    const { store, rerenderSidebar } = renderSidebar([], {
      environments,
      workspaces: [remoteWorkspace],
    });

    await user.click(screen.getByRole("button", { name: "Add project" }));
    await user.click(
      screen.getByRole("combobox", { name: "Directory environment" }),
    );
    await user.click(screen.getByRole("option", { name: "Build host" }));
    await user.type(screen.getByLabelText("Absolute directory path"), "/srv/new");
    store.openWorkspace.mockResolvedValueOnce({ id: "workspace-new", projectId: "project-new-remote-project" });
    await user.click(within(screen.getByRole("dialog", { name: "Add project" })).getByRole("button", { name: "Add project" }));

    setSidebarInventoryScope({
      projectFilterId: "project-remote-project",
    });
    rerenderSidebar(
      makeState([], {
        environments,
        workspaces: [
          remoteWorkspace,
          {
            id: "workspace-new",
            environmentId: "environment-ssh",
            projectId: "project-new-remote-project",
            label: { text: "New remote project" },
            displayPath: { text: "/srv/new" },
            available: true,
          },
        ],
      }),
    );

    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
      ).toMatchObject({ projectFilterId: "project-remote-project" }),
    );
    expect(
      JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
    ).not.toMatchObject({ projectFilterId: "project-new-remote-project" });
  });

  it("waits for a location the dialog moved to be listed in its new project", async () => {
    const user = userEvent.setup();
    const environment = {
      id: "environment-local",
      kind: "local" as const,
      label: { text: "This machine" },
      available: true,
      directoryBrowsing: "unavailable" as const,
    };
    const location = {
      id: "workspace-moved",
      environmentId: environment.id,
      projectId: "project-old-home",
      label: { text: "Old home" },
      displayPath: { text: "/srv/moved" },
      available: true,
    };
    const { store, rerenderSidebar } = renderSidebar([], {
      environments: [environment],
      workspaces: [location],
    });
    await user.click(screen.getByRole("button", { name: "Add project" }));
    await user.type(screen.getByRole("textbox", { name: "Absolute directory path" }), "/srv/moved");
    store.openWorkspace.mockResolvedValueOnce({ id: "workspace-moved", projectId: "project-new-home" });
    await user.click(within(screen.getByRole("dialog", { name: "Add project" })).getByRole("button", { name: "Add project" }));
    // Still listed in its old project: the filter must not follow it there.
    expect(
      JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
    ).not.toMatchObject({ projectFilterId: "project-old-home" });
    rerenderSidebar(makeState([], {
      environments: [environment],
      workspaces: [{ ...location, projectId: "project-new-home" }],
    }));
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
      ).toMatchObject({ projectFilterId: "project-new-home" }),
    );
  });

  it("retains a pending opened workspace across delayed publications", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      const user = userEvent.setup();
      const environment = {
        id: "environment-local",
        kind: "local" as const,
        label: { text: "This machine" },
        available: true,
        directoryBrowsing: "unavailable" as const,
      };
      const { rerenderSidebar } = renderSidebar([], {
        environments: [environment],
      });

      await user.click(screen.getByRole("button", { name: "Add project" }));
      await user.type(
        screen.getByRole("textbox", { name: "Absolute directory path" }),
        "/srv/new",
      );
      await user.click(within(screen.getByRole("dialog", { name: "Add project" })).getByRole("button", { name: "Add project" }));

      now.mockReturnValue(106_000);
      rerenderSidebar(makeState([], { environments: [environment] }));
      rerenderSidebar(
        makeState([], {
          environments: [environment],
          workspaces: [
            {
              id: "workspace-new",
              environmentId: environment.id,
              projectId: "project-new-project",
              label: { text: "New project" },
              displayPath: { text: "/srv/new" },
              available: true,
            },
          ],
        }),
      );

      await waitFor(() =>
        expect(
          JSON.parse(localStorage.getItem(SIDEBAR_VIEW_STORAGE_KEY) ?? "{}"),
        ).toMatchObject({ projectFilterId: "project-new-project" }),
      );
    } finally {
      now.mockRestore();
    }
  });

  it("browses directories in the explicitly selected project environment", async () => {
    const user = userEvent.setup();
    const { store } = renderSidebar([], {
      environments: [
        {
          id: "environment-local",
          kind: "local" as const,
          label: { text: "This machine" },
          available: true,
          directoryBrowsing: "available" as const,
        },
        {
          id: "environment-ssh",
          kind: "ssh" as const,
          label: { text: "Build host" },
          available: false,
          directoryBrowsing: "available" as const,
        },
      ],
    });
    const browse = vi.mocked(store.api.browseExecutionEnvironmentDirectories);
    browse.mockResolvedValueOnce({
      location: { kind: "roots" },
      entries: [{ name: "projects", path: "/srv/projects" }],
      truncated: false,
    });

    await user.click(screen.getByRole("button", { name: "Add project" }));
    await user.click(
      screen.getByRole("combobox", { name: "Directory environment" }),
    );
    await user.click(
      screen.getByRole("option", { name: "Build host Unavailable" }),
    );
    expect(
      screen.getByRole("textbox", { name: "Absolute directory path" }),
    ).toHaveValue("");

    expect(
      await screen.findByRole("dialog", { name: "Add project" }),
    ).toBeVisible();
    expect(
      screen.getByRole("combobox", { name: "Directory environment" }),
    ).toHaveTextContent("Build host");
    expect(
      await screen.findByRole("button", { name: /projects/ }),
    ).toBeVisible();
    expect(browse).toHaveBeenCalledWith(
      "environment-ssh",
      expect.objectContaining({ location: { kind: "roots" } }),
      expect.any(AbortSignal),
    );
  });

  it("renders Upcoming and day buckets without workspace monograms in timeline mode", () => {
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    renderSidebar([
      makeThread("snoozed-1", "Snoozed research", {
        inventoryState: "snoozed" as const,
        snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      makeThread("today-1", "Today thread"),
      makeThread("yesterday-1", "Yesterday thread", {
        lastActivityAt: isoAtNoon(-1),
        stateChangedAt: isoAtNoon(-1),
      }),
    ]);

    const groups = screen.getAllByTestId("flat-group");
    expect(groups.map((group) => group.getAttribute("data-group"))).toEqual([
      "upcoming",
      "today",
      "yesterday",
    ]);
    expect(groups[0]).toHaveTextContent("Upcoming · 1");
    expect(groups[1]).toHaveTextContent("Today · 1");
    expect(groups[2]).toHaveTextContent("Yesterday · 1");
    expect(screen.getAllByTestId("flat-thread-row")).toHaveLength(3);
    // Compact density omits the project label that card density shows on
    // line 2.
    expect(screen.queryByTestId("flat-row-project")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Projects" })).toBeNull();
  });

  it("extracts pinned threads into an expanded top shelf", () => {
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    renderSidebar([
      makeThread("plain", "Plain thread"),
      makeThread("pinned", "Pinned thread", { pinned: true }),
    ]);

    const groups = screen.getAllByTestId("flat-group");
    expect(groups.map((group) => group.getAttribute("data-group"))).toEqual([
      "pinned",
      "today",
    ]);
    expect(groups[0]).toHaveTextContent("Pinned · 1");
    expect(within(groups[0]!).getByText("Pinned thread")).toBeVisible();
    expect(within(groups[1]!).queryByText("Pinned thread")).toBeNull();
    expect(
      within(groups[0]!).getByRole("button", { name: "Unpin Pinned thread" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(groups[0]!).queryByRole("img", { name: "Pinned" }),
    ).toBeNull();
  });

  it("never caps the curated pinned shelf", () => {
    seedViewPreferences({ groupBy: "state", lastAltGroupBy: "state" });
    renderSidebar(
      Array.from({ length: 25 }, (_, index) =>
        makeThread(`pinned-${index}`, `Pinned ${index}`, { pinned: true }),
      ),
    );

    expect(screen.getAllByTestId("flat-thread-row")).toHaveLength(25);
    expect(screen.queryByRole("button", { name: /more…/ })).toBeNull();
  });

  it("filters a non-project view to pinned threads only", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    renderSidebar([
      makeThread("plain", "Plain thread"),
      makeThread("pinned", "Pinned thread", { pinned: true }),
    ]);

    await user.click(screen.getByTestId("view-options-trigger"));
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: "Pinned only" }),
    );

    await waitFor(() => expect(screen.queryByText("Plain thread")).toBeNull());
    expect(screen.getByText("Pinned thread")).toBeVisible();
  });

  it("explains an empty pinned-only projection", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    renderSidebar([makeThread("plain", "Plain thread")]);

    await user.click(screen.getByTestId("view-options-trigger"));
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: "Pinned only" }),
    );

    expect(
      await screen.findByText("No pinned threads in this scope"),
    ).toBeVisible();
  });

  it("pins from the first project-row action without navigating", async () => {
    const user = userEvent.setup();
    const { store } = renderSidebar([makeThread("thread-1", "Pin me")]);
    window.history.replaceState(null, "", "/threads/current");

    const pinButton = screen.getByRole("button", { name: "Pin Pin me" });
    expect(pinButton).toHaveAttribute("aria-pressed", "false");
    await user.click(pinButton);

    expect(store.setThreadPinned).toHaveBeenCalledWith(
      expect.objectContaining({ id: "thread-1" }),
      true,
    );
    expect(window.location.pathname).toBe("/threads/current");
  });

  it("shows pinned state through hover actions without persistent row metadata", async () => {
    const user = userEvent.setup();
    renderSidebar([makeThread("thread-1", "Pinned thread", { pinned: true })]);

    const projectRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-1"]',
    )!;
    expect(
      within(projectRow).getByRole("button", { name: "Unpin Pinned thread" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(projectRow).queryByRole("img", { name: "Pinned" }),
    ).toBeNull();

    await user.click(screen.getByTestId("view-quick-toggle"));
    const flatRow = document.querySelector<HTMLElement>(
      '[data-thread-id="thread-1"]',
    )!;
    expect(
      within(flatRow).getByRole("button", { name: "Unpin Pinned thread" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(within(flatRow).queryByRole("img", { name: "Pinned" })).toBeNull();
  });

  it("quick toggle returns to the project view", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    renderSidebar([makeThread("today-1", "Today thread")]);
    expect(screen.getAllByTestId("flat-group")).not.toHaveLength(0);

    await user.click(screen.getByTestId("view-quick-toggle"));

    expect(
      await screen.findByRole("heading", { name: "Projects" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("project-row")).toHaveTextContent("Sedes");
    expect(screen.queryByTestId("flat-group")).toBeNull();
    expect(screen.queryByTestId("flat-thread-row")).toBeNull();
  });

  it("density switch in the options popover flips flat row structure", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    renderSidebar([makeThread("today-1", "Today thread")]);
    expect(screen.getByTestId("flat-thread-row")).toHaveAttribute(
      "data-density",
      "compact",
    );

    await user.click(screen.getByTestId("view-options-trigger"));
    await user.click(await screen.findByRole("menuitemradio", { name: "Card" }));

    const row = screen.getByTestId("flat-thread-row");
    expect(row).toHaveAttribute("data-density", "card");
    expect(row.querySelector(".flat-row-line2")).not.toBeNull();
  });

  it("places parked threads below time buckets in timeline mode", () => {
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    renderSidebar([
      makeThread("today-1", "Active thread"),
      makeThread("parked-1", "Parked exploration", {
        inventoryState: "parked" as const,
        lastActivityAt: isoAtNoon(-1),
        stateChangedAt: isoAtNoon(-1),
      }),
    ]);

    const groups = screen.getAllByTestId("flat-group");
    expect(groups.map((group) => group.getAttribute("data-group"))).toEqual([
      "today",
      "parked",
    ]);
    expect(groups[1]).toHaveTextContent("Parked · 1");
    expect(within(groups[0]!).queryByText("Parked exploration")).toBeNull();
    expect(within(groups[1]!).getByText("Parked exploration")).toBeVisible();
  });

  it("places parked threads below the working list in flat mode", () => {
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    renderSidebar([
      makeThread("today-1", "Active thread"),
      makeThread("parked-1", "Parked exploration", {
        inventoryState: "parked" as const,
      }),
    ]);

    const groups = screen.getAllByTestId("flat-group");
    expect(groups.map((group) => group.getAttribute("data-group"))).toEqual([
      "all",
      "parked",
    ]);
    expect(groups[1]).toHaveTextContent("Parked · 1");
    expect(within(groups[0]!).getByText("Active thread")).toBeVisible();
    expect(within(groups[1]!).getByText("Parked exploration")).toBeVisible();
  });

  it("hides parked threads in flat mode when Show parked is off", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    renderSidebar([
      makeThread("today-1", "Active thread"),
      makeThread("parked-1", "Parked exploration", {
        inventoryState: "parked" as const,
      }),
    ]);
    expect(screen.getByText("Parked exploration")).toBeInTheDocument();

    await user.click(screen.getByTestId("view-options-trigger"));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "Parked" }));

    await waitFor(() =>
      expect(screen.queryByText("Parked exploration")).toBeNull(),
    );
    expect(screen.getByText("Active thread")).toBeInTheDocument();
  });

  it("groups unseen completions under Needs attention and restores their state after acknowledgement", () => {
    seedViewPreferences({ groupBy: "state", lastAltGroupBy: "state" });
    const threads = [
      makeThread("idle-1", "Finished thread"),
      makeThread("parked-1", "Finished parked thread", { inventoryState: "parked" }),
      makeThread("pinned-1", "Finished pinned thread", { pinned: true }),
    ];
    const unseen = threads.map((thread) => ({
      ...thread,
      attention: { ...thread.attention, unseenCompletion: { operationId: "op-1" } },
    }));
    const view = renderSidebar(unseen);
    const groups = screen.getAllByTestId("flat-group");
    expect(groups.map((group) => group.dataset.group)).toEqual(["pinned", "needs-attention"]);
    expect(groups[1]).toHaveTextContent("Needs attention · 2");
    expect(within(groups[1]!).getByText("Finished thread")).toBeVisible();
    expect(within(groups[1]!).getByText("Finished parked thread")).toBeVisible();
    expect(within(groups[0]!).getByText("Finished pinned thread")).toBeVisible();
    for (const glyph of screen.getAllByRole("img", { name: "Finished while you were away" })) {
      expect(glyph).toHaveAttribute("data-glyph", "unseen");
    }
    expect(view.container.querySelectorAll(".flat-row-unseen")).toHaveLength(3);

    view.rerenderSidebar(makeState(threads));
    const resolved = screen.getAllByTestId("flat-group");
    expect(resolved.map((group) => group.dataset.group)).toEqual(["pinned", "idle", "parked"]);
    expect(within(resolved[1]!).getByText("Finished thread")).toBeVisible();
    expect(within(resolved[2]!).getByText("Finished parked thread")).toBeVisible();
    expect(within(resolved[0]!).getByText("Finished pinned thread")).toBeVisible();
    expect(screen.queryByRole("img", { name: "Finished while you were away" })).toBeNull();
    expect(view.container.querySelector(".flat-row-unseen")).toBeNull();
  });

  it("files a parked automated thread under Parked in the State view", () => {
    seedViewPreferences({ groupBy: "state", lastAltGroupBy: "state" });
    const automations = { totalCount: 1, enabledCount: 1, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 1, nextRunAt: new Date(Date.now() + 3_600_000).toISOString() };
    renderSidebar([
      makeThread("scheduled-1", "Nightly audit", { automations }),
      makeThread("parked-1", "Parked audit", {
        inventoryState: "parked" as const,
        automations,
      }),
    ]);

    const groups = screen.getAllByTestId("flat-group");
    expect(groups.map((group) => group.getAttribute("data-group"))).toEqual([
      "scheduled",
      "parked",
    ]);
    expect(within(groups[0]!).queryByText("Parked audit")).toBeNull();
    expect(groups[1]).toHaveTextContent(/^Parked · 1/u);
    expect(within(groups[1]!).getByText("Parked audit")).toBeVisible();
  });

  it("hides snoozed threads in flat mode when Show snoozed is off", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "state", lastAltGroupBy: "state" });
    renderSidebar([
      makeThread("active-1", "Active thread"),
      makeThread("snoozed-1", "Snoozed exploration", {
        inventoryState: "snoozed" as const,
      }),
    ]);
    expect(screen.getByText("Snoozed exploration")).toBeInTheDocument();

    await user.click(screen.getByTestId("view-options-trigger"));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "Snoozed" }));

    await waitFor(() =>
      expect(screen.queryByText("Snoozed exploration")).toBeNull(),
    );
    expect(screen.getByText("Active thread")).toBeInTheDocument();
  });

  it("caps Upcoming at five rows behind an expander", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    renderSidebar(
      Array.from({ length: 7 }, (_, index) =>
        makeThread(`snoozed-${index}`, `Snoozed ${index}`, {
          inventoryState: "snoozed" as const,
          snoozedUntil: new Date(
            Date.now() + (index + 1) * 3_600_000,
          ).toISOString(),
        }),
      ),
    );

    const upcoming = screen
      .getAllByTestId("flat-group")
      .find((group) => group.getAttribute("data-group") === "upcoming");
    expect(upcoming).toBeDefined();
    expect(within(upcoming!).getAllByTestId("flat-thread-row")).toHaveLength(5);

    await user.click(
      within(upcoming!).getByRole("button", { name: "2 more…" }),
    );
    expect(within(upcoming!).getAllByTestId("flat-thread-row")).toHaveLength(7);
  });

  it("bounds large flat groups independently while keeping the selected row visible", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "state", lastAltGroupBy: "state" });
    const idleThreads = Array.from({ length: 25 }, (_, index) =>
      makeThread(`idle-${String(index).padStart(3, "0")}`, `Idle ${index}`),
    );
    const parkedThreads = Array.from({ length: 25 }, (_, index) =>
      makeThread(
        `parked-${String(index).padStart(3, "0")}`,
        `Parked ${index}`,
        { inventoryState: "parked" as const },
      ),
    );
    renderSidebar([...idleThreads, ...parkedThreads], {
      selectedThreadId: "parked-024",
    });

    const groups = screen.getAllByTestId("flat-group");
    const idle = groups.find(
      (group) => group.getAttribute("data-group") === "idle",
    );
    const parked = groups.find(
      (group) => group.getAttribute("data-group") === "parked",
    );
    expect(idle).toBeDefined();
    expect(parked).toBeDefined();
    expect(within(idle!).getAllByTestId("flat-thread-row")).toHaveLength(20);
    expect(
      within(idle!).getByRole("button", { name: "5 more…" }),
    ).toBeVisible();
    expect(within(parked!).getAllByTestId("flat-thread-row")).toHaveLength(21);
    expect(within(parked!).getByText("Parked 24")).toBeVisible();
    expect(
      within(parked!).getByRole("button", { name: "4 more…" }),
    ).toBeVisible();

    await user.click(within(idle!).getByRole("button", { name: "5 more…" }));
    expect(within(idle!).getAllByTestId("flat-thread-row")).toHaveLength(25);
    expect(within(parked!).getAllByTestId("flat-thread-row")).toHaveLength(21);
  });

  it("does not cap flat groups while search is active", () => {
    seedViewPreferences({ groupBy: "state", lastAltGroupBy: "state" });
    renderSidebar(
      Array.from({ length: 25 }, (_, index) =>
        makeThread(
          `idle-${String(index).padStart(3, "0")}`,
          `Matching idle ${index}`,
        ),
      ),
      { search: "Matching" },
    );

    expect(screen.getAllByTestId("flat-thread-row")).toHaveLength(25);
    expect(screen.queryByRole("button", { name: /more…/ })).toBeNull();
  });

  it.each(["flat-thread-row", "default-thread-row"] as const)("renames from the %s context menu", async (rowId) => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    const thread = makeThread("today-1", "Today thread");
    const { store } = renderSidebar([thread], rowId === "default-thread-row" ? { defaultThreadId: thread.id } : {});

    fireEvent.contextMenu(screen.getByTestId(rowId));
    const menu = await screen.findByTestId("thread-context-menu");
    // Spot-check the established items carry over from the project view.
    expect(within(menu).getByText("Rename")).toBeInTheDocument();
    expect(within(menu).getByText("Archive")).toBeInTheDocument();
    expect(within(menu).getByText("Park")).toBeInTheDocument();
    expect(within(menu).getByText("Snooze…")).toBeInTheDocument();

    await user.click(within(menu).getByText("Rename"));
    const input = await screen.findByTestId("thread-row-rename");
    expect(input).toHaveAccessibleName("Thread title");
    expect(fireEvent.pointerDown(input, { pointerType: "touch", button: 0 })).toBe(true);
    fireEvent.pointerUp(input, { pointerType: "touch", button: 0 });
    expect(fireEvent.contextMenu(input)).toBe(true);
    expect(screen.queryByTestId("thread-context-menu")).toBeNull();
    await user.clear(input);
    await user.type(input, "Sharper title{Enter}");
    expect(store.renameThread).toHaveBeenCalledWith(thread.id, "Sharper title", expect.any(String));
    await waitFor(() =>
      expect(screen.queryByTestId("thread-row-rename")).toBeNull(),
    );
    // Scope to the row: when enabled, pointer travel can open the detail card,
    // which repeats the title in its own overlay.
    expect(screen.getByTestId(rowId)).toHaveTextContent(
      "Today thread",
    );
  });

  it.each(["time", "project", "default"] as const)(
    "leaves the selected descendant only when the %s row's family receipt includes it",
    async (surface) => {
      seedViewPreferences({ groupBy: surface === "default" ? "time" : surface });
      const thread = makeThread("root-thread", "Parent");
      const selected = "current-child";
      const { store } = renderSidebar([thread], surface === "default" ? { defaultThreadId: thread.id } : {});
      const baseImpact = await store.getThreadArchiveImpact(thread.id);
      store.getThreadArchiveImpact.mockResolvedValue({ ...baseImpact, descendantCount: 2 });
      const row = surface === "project"
        ? document.querySelector<HTMLElement>('[data-thread-id="root-thread"] [data-testid="thread-row"]')!
        : screen.getByTestId(surface === "time" ? "flat-thread-row" : "default-thread-row");
      try {
        for (const ids of [[thread.id], [thread.id, selected]]) {
          window.history.replaceState(null, "", `/threads/${selected}`);
          store.archiveThreads.mockResolvedValueOnce(ids);
          fireEvent.contextMenu(row);
          const menu = await screen.findByTestId("thread-context-menu");
          await userEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
          const dialog = await screen.findByRole("dialog", { name: "Archive this thread" });
          await userEvent.click(within(dialog).getByRole("checkbox", { name: "Archive child and descendant forks" }));
          await userEvent.click(within(dialog).getByRole("button", { name: "Archive" }));
          await waitFor(() => expect(dialog).not.toBeInTheDocument());
          expect(window.location.pathname).toBe(ids.includes(selected) ? "/" : `/threads/${selected}`);
        }
      } finally {
        window.history.replaceState(null, "", "/");
      }
    },
  );

  it("archives through the flat-row context menu", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    const thread = makeThread("today-1", "Today thread");
    const { store } = renderSidebar([thread]);

    fireEvent.contextMenu(screen.getByTestId("flat-thread-row"));
    const menu = await screen.findByTestId("thread-context-menu");
    const archiveItem = within(menu).getByRole("menuitem", { name: "Archive" });
    expect(archiveItem).not.toHaveAttribute("aria-haspopup");
    await user.click(archiveItem);
    // Nothing to choose: the authoritative impact archives directly.
    await waitFor(() =>
      expect(store.archiveThreads).toHaveBeenCalledWith(
        thread.id,
        expect.objectContaining({
          action: "archive",
          expectedStashedPromptCount: 0,
        }),
      ),
    );
    expect(store.getThreadArchiveImpact).toHaveBeenCalledWith(thread.id);
    expect(
      screen.queryByRole("dialog", { name: "Archive this thread" }),
    ).toBeNull();
  });

  it("archives a childless project-view row immediately from its archive button", async () => {
    const user = userEvent.setup();
    // This fixture explicitly uses Projects grouping; no descendants means there
    // is no family choice, so the row button archives directly.
    const thread = makeThread("solo-1", "Solo thread");
    const { store } = renderSidebar([thread]);

    await user.click(
      screen.getByRole("button", { name: "Archive Solo thread" }),
    );

    await waitFor(() =>
      expect(store.archiveThreads).toHaveBeenCalledWith(
        thread.id,
        expect.objectContaining({
          action: "archive",
          expectedStashedPromptCount: 0,
        }),
      ),
    );
    expect(store.getThreadArchiveImpact).toHaveBeenCalledWith(thread.id);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("prompts for task disposition from a childless project-row archive shortcut", async () => {
    const user = userEvent.setup();
    const thread = makeThread("project-task-1", "Project task thread");
    const { store } = renderSidebar([thread]);
    store.getThreadArchiveImpact = vi.fn().mockResolvedValue({
      descendantCount: 0,
      pendingQuestions: { root: 0, descendants: 0 },
      stashedPrompts: { root: 0, descendants: 0 },
      openTasks: {
        familySnapshot: "b".repeat(64),
        root: {
          snapshot: "a".repeat(64),
          items: [
            {
              id: "task-project-1",
              title: "Project task",
              threadId: thread.id,
            },
          ],
          total: 1,
          omitted: 0,
        },
        descendants: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
      },
      executionWorkspace: { kind: "direct" },
      archiveOnly: { available: true },
      archiveAll: { available: true },
    });

    await user.click(
      screen.getByRole("button", { name: "Archive Project task thread" }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Archive this thread",
    });
    expect(within(dialog).getByText("1 open task")).toBeInTheDocument();
    expect(store.mutateInventory).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(store.archiveThreads).toHaveBeenCalledWith(
        thread.id,
        expect.objectContaining({
          action: "archive",
          expectedStashedPromptCount: 0,
          openTaskDisposition: "move_to_project",
          executionWorkspaceDisposition: { kind: "keep" },
        }),
      ),
    );
  });

  it("prompts for task disposition from a childless flat-row archive shortcut", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    const thread = makeThread("flat-task-1", "Flat task thread");
    const { store } = renderSidebar([thread]);
    store.getThreadArchiveImpact = vi.fn().mockResolvedValue({
      descendantCount: 0,
      pendingQuestions: { root: 0, descendants: 0 },
      stashedPrompts: { root: 0, descendants: 0 },
      openTasks: {
        familySnapshot: "b".repeat(64),
        root: {
          snapshot: "a".repeat(64),
          items: [
            {
              id: "task-flat-1",
              title: "First flat task",
              threadId: thread.id,
            },
            {
              id: "task-flat-2",
              title: "Second flat task",
              threadId: thread.id,
            },
          ],
          total: 2,
          omitted: 0,
        },
        descendants: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
      },
      executionWorkspace: { kind: "direct" },
      archiveOnly: { available: true },
      archiveAll: { available: true },
    });

    await user.click(
      screen.getByRole("button", { name: "Archive Flat task thread" }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Archive this thread",
    });
    expect(within(dialog).getByText("2 open tasks")).toBeInTheDocument();
    expect(store.mutateInventory).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(store.archiveThreads).toHaveBeenCalledWith(
        thread.id,
        expect.objectContaining({
          action: "archive",
          expectedStashedPromptCount: 0,
          openTaskDisposition: "move_to_project",
          executionWorkspaceDisposition: { kind: "keep" },
        }),
      ),
    );
  });

  it("places Park, Settle, Snooze, then Pin in project and flat hover actions", async () => {
    const user = userEvent.setup();
    const thread = makeThread("hover-actions-1", "Hover actions");
    renderSidebar([thread]);

    const assertActionOrder = (row: HTMLElement, actionClass: string) => {
      const actions = row.querySelector<HTMLElement>(actionClass)!;
      const labels = within(actions)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"));
      const parkIndex = labels.indexOf("Park Hover actions");
      expect(parkIndex).toBeGreaterThanOrEqual(0);
      expect(labels.slice(parkIndex, parkIndex + 4)).toEqual([
        "Park Hover actions", "Settle Hover actions", "Snooze Hover actions", "Pin Hover actions",
      ]);
    };

    const projectRow = document.querySelector<HTMLElement>(
      '[data-thread-id="hover-actions-1"]',
    )!;
    assertActionOrder(projectRow, ".thread-row-actions");
    await user.click(
      within(projectRow).getByRole("button", { name: "Snooze Hover actions" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Snooze this thread" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByTestId("view-quick-toggle"));
    const flatRow = document.querySelector<HTMLElement>(
      '[data-thread-id="hover-actions-1"]',
    )!;
    assertActionOrder(flatRow, ".flat-row-actions");
  });

  it("opens the archive choices dialog from a project-view row with descendants", async () => {
    const user = userEvent.setup();
    const thread = makeThread("parent-1", "Parent thread");
    const { store } = renderSidebar([thread], {
      lineageFamilies: [{ sourceThreadId: "parent-1", descendantCount: 2 }],
    });
    store.getThreadArchiveImpact = vi.fn().mockResolvedValue({
      descendantCount: 2,
      pendingQuestions: { root: 0, descendants: 0 },
      stashedPrompts: { root: 0, descendants: 0 },
      openTasks: {
        familySnapshot: "b".repeat(64),
        root: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
        descendants: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
      },
      executionWorkspace: { kind: "direct" },
      archiveOnly: { available: true },
      archiveAll: { available: true },
    });

    const row = document.querySelector<HTMLElement>(
      '[data-thread-id="parent-1"]',
    )!;
    const archive = within(row).getByRole("button", {
      name: "Archive Parent thread",
    });
    expect(row.querySelector(".thread-row-actions")?.lastElementChild).toBe(
      archive,
    );

    await user.click(archive);

    const dialog = await screen.findByRole("dialog", {
      name: "Archive this thread",
    });
    expect(
      within(dialog).getByRole("checkbox", {
        name: "Archive child and descendant forks",
      }),
    ).toBeVisible();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(store.getThreadArchiveImpact).toHaveBeenCalledWith("parent-1");
    expect(store.mutateInventory).not.toHaveBeenCalled();
  });

  it("keeps recent settlements on a collapsed Projects shelf ordered by settlement time", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ modes: { project: { sortBy: "alpha", direction: "asc" } } });
    renderSidebar([
      makeThread("first", "A change", {
        inventoryState: "settled", stateChangedAt: isoAtNoon(-2), lastActivityAt: isoAtNoon(0),
      }),
      makeThread("latest", "Z change", {
        inventoryState: "settled", stateChangedAt: isoAtNoon(-1), lastActivityAt: isoAtNoon(-4),
      }),
    ]);
    const shelf = document.querySelector<HTMLElement>('[data-shelf="settled"]')!;
    const heading = within(shelf).getByRole("button", { name: "Settled · 2" });
    expect(heading).toHaveAttribute("aria-expanded", "false");
    await user.click(heading);
    expect([...shelf.querySelectorAll("[data-thread-id]")].map(node => node.getAttribute("data-thread-id")))
      .toEqual(["latest", "first"]);
  });

  it("keeps an active fork reachable when its settled parent is hidden", () => {
    seedViewPreferences({ show: { ...SIDEBAR_VIEW_DEFAULTS.show, settled: false } });
    renderSidebar([
      makeThread("parent", "Completed merge", { inventoryState: "settled" }),
      makeThread("child", "Active investigation"),
    ], { forkOrigins: [forkOrigin("child", "parent")], lineagePlacements: [nestedPlacement("child")] });
    expect(screen.getByText("Active investigation")).toBeVisible();
    expect(document.querySelector('[data-shelf="settled"]')).toBeNull();
    expect(document.querySelector('[data-thread-id="parent"]')).toBeNull();
  });

  it("hides the Parked shelf and parked roots in project view when Show parked is off", () => {
    seedViewPreferences({
      show: { snoozed: true, parked: false, settled: true, drafts: true },
    });
    renderSidebar([
      makeThread("active-1", "Active thread"),
      makeThread("parked-1", "Parked exploration", {
        inventoryState: "parked" as const,
      }),
    ]);

    expect(document.querySelector('[data-shelf="parked"]')).toBeNull();
    expect(screen.queryByText("Parked exploration")).toBeNull();
    expect(screen.getByText("Active thread")).toBeInTheDocument();
    // The other shelves are untouched by the parked filter.
    expect(document.querySelector('[data-shelf="snoozed"]')).not.toBeNull();
    expect(document.querySelector('[data-shelf="automations"]')).not.toBeNull();
  });

  it("hides the Snoozed shelf and snoozed roots in project view when Show snoozed is off", () => {
    seedViewPreferences({
      show: { snoozed: false, parked: true, settled: true, drafts: true },
    });
    renderSidebar([
      makeThread("active-1", "Active thread"),
      makeThread("snoozed-1", "Snoozed exploration", {
        inventoryState: "snoozed" as const,
      }),
    ]);

    expect(document.querySelector('[data-shelf="snoozed"]')).toBeNull();
    expect(screen.queryByText("Snoozed exploration")).toBeNull();
    expect(screen.getByText("Active thread")).toBeInTheDocument();
    expect(document.querySelector('[data-shelf="parked"]')).toHaveTextContent(
      /^Parked · 0Nothing parked\.$/u,
    );
    expect(document.querySelector('[data-shelf="automations"]')).not.toBeNull();
  });

  it("orders project-view workspace roots by the alpha sort axis", () => {
    seedViewPreferences({
      modes: { project: { sortBy: "alpha", direction: "asc" } },
    });
    renderSidebar([
      // Most recent activity first would put Zeta on top; alpha must not.
      makeThread("thread-zeta", "Zeta work"),
      makeThread("thread-alpha", "Alpha work", {
        lastActivityAt: isoAtNoon(-1),
        stateChangedAt: isoAtNoon(-1),
      }),
    ]);

    const ids = [
      ...document.querySelectorAll(".projects-section [data-thread-id]"),
    ].map((node) => node.getAttribute("data-thread-id"));
    expect(ids).toEqual(["thread-alpha", "thread-zeta"]);
  });

  it("applies the Projects sort axis to nested and shelf rows", () => {
    seedViewPreferences({
      modes: { project: { sortBy: "alpha", direction: "asc" } },
    });
    const automations = { totalCount: 1, enabledCount: 1, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 1 };
    renderSidebar(
      [
        makeThread("parent", "Parent"),
        makeThread("child-zeta", "Zeta child"),
        makeThread("child-alpha", "Alpha child"),
        makeThread("automation-zeta", "Zeta automation", { automations }),
        makeThread("automation-alpha", "Alpha automation", { automations }),
        makeThread("parked-zeta", "Zeta parked", {
          inventoryState: "parked",
        }),
        makeThread("parked-alpha", "Alpha parked", {
          inventoryState: "parked",
        }),
      ],
      {
        forkOrigins: [
          forkOrigin("child-zeta", "parent"),
          forkOrigin("child-alpha", "parent"),
        ],
        lineagePlacements: [
          nestedPlacement("child-zeta"),
          nestedPlacement("child-alpha"),
        ],
      },
    );

    const childIds = [
      ...document.querySelectorAll(
        '.projects-section [data-thread-id="parent"] .lineage-children > .lineage-list > [data-thread-id]',
      ),
    ].map((node) => node.getAttribute("data-thread-id"));
    expect(childIds).toEqual(["child-alpha", "child-zeta"]);

    for (const [shelf, expected] of [
      ["automations", ["automation-alpha", "automation-zeta"]],
      ["parked", ["parked-alpha", "parked-zeta"]],
    ] as const) {
      const ids = [
        ...document.querySelectorAll(
          `[data-shelf="${shelf}"] [data-thread-id]`,
        ),
      ].map((node) => node.getAttribute("data-thread-id"));
      expect(ids).toEqual(expected);
    }
  });

  it("excludes non-matching lineage ancestors from flat-view search results", () => {
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    const parent = makeThread("parent-1", "Parent haystack");
    const child = makeThread("child-1", "Needle child");
    // The store appends the non-matching nested parent to visibleThreads for
    // Projects tree context; flat views must keep true matches only.
    renderSidebar([parent, child], {
      search: "needle",
      forkOrigins: [forkOrigin("child-1", "parent-1")],
      lineagePlacements: [nestedPlacement("child-1")],
    });

    expect(screen.getByText("Needle child")).toBeInTheDocument();
    expect(screen.queryByText("Parent haystack")).toBeNull();
  });

  it("restores a reconnected fork even while its cached page still says disconnected", () => {
    seedViewPreferences({ groupBy: "time" });
    const root = makeThread("root", "Root thread");
    const thread = makeThread("fork", "Remote fork", { runState: "disconnected", available: false });
    const origin = forkOrigin(thread.id, root.id);
    const options: StateOptions = {
      descendantPages: {
        [root.id]: {
          descendants: [{ thread, origin, placement: nestedPlacement(thread.id) }],
          loading: false,
          loaded: true,
        },
      },
    };
    const view = renderSidebar([root], options);
    expect(screen.getByText("Root thread")).toBeInTheDocument();
    expect(screen.queryByText("Remote fork")).toBeNull();
    view.rerenderSidebar(makeState([root, makeThread(thread.id, "Remote fork")], { ...options, forkOrigins: [origin] }));
    expect(screen.getAllByText("Remote fork")).toHaveLength(1);
  });

  it("merges paged lineage descendants into the timeline projection", () => {
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    const root = makeThread("root-1", "Root thread");
    const descendant = makeThread("descendant-1", "Paged descendant");
    renderSidebar([root], {
      descendantPages: {
        "root-1": {
          descendants: [
            {
              thread: descendant,
              origin: forkOrigin("descendant-1", "root-1"),
              placement: nestedPlacement("descendant-1"),
            },
          ],
          loading: false,
          loaded: true,
        },
      },
    });

    expect(screen.getByText("Root thread")).toBeInTheDocument();
    expect(screen.getByText("Paged descendant")).toBeInTheDocument();
  });

  it("omits target names from loaded descendant rows in flat view", () => {
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    const root = makeThread("root-1", "Root thread");
    const descendant = makeThread("descendant-1", "Paged descendant", {
      targetId: "target-2",
    });
    renderSidebar([root], {
      executionTargets: [
        {
          backendInstanceId: "backend-1",
          id: "target-1",
          environmentId: "environment-1",
          label: { text: "Pi" },
          backend: { label: { text: "Pi" }, brand: "pi" },
          workspaceExecution: { kind: "direct_only" },
          available: true,
        },
        {
          backendInstanceId: "backend-1",
          id: "target-2",
          environmentId: "environment-1",
          label: { text: "Codex" },
          backend: { label: { text: "Codex" }, brand: "codex" },
          workspaceExecution: { kind: "direct_only" },
          available: true,
        },
      ],
      descendantPages: {
        "root-1": {
          descendants: [
            {
              thread: descendant,
              origin: forkOrigin("descendant-1", "root-1"),
              placement: nestedPlacement("descendant-1"),
            },
          ],
          loading: false,
          loaded: true,
        },
      },
    });
    expect(screen.getByText("Root thread")).toBeInTheDocument();
    expect(screen.getByText("Paged descendant")).toBeInTheDocument();
    expect(screen.queryByTestId("flat-row-target")).toBeNull();
  });

  it("loads omitted descendants directly from a flat view", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
    const root = makeThread("root-1", "Root thread");
    const { store } = renderSidebar([root], {
      lineageFamilies: [{ sourceThreadId: root.id, descendantCount: 2 }],
    });

    await user.click(
      screen.getByRole("button", { name: "Show all runs/forks" }),
    );
    expect(store.loadMoreDescendants).toHaveBeenCalledExactlyOnceWith(root.id);
  });

  it("shows the empty state when the Show filters hide the only draft", () => {
    seedViewPreferences({
      show: { snoozed: true, parked: true, settled: true, drafts: false },
    });
    renderSidebar([
      makeThread("draft-1", "Draft idea", { backingState: "unbound" }),
    ]);

    expect(screen.getByText("No active threads")).toBeInTheDocument();
    expect(screen.queryByText("Draft idea")).toBeNull();
  });

  it("refreshes relative timestamps while the sidebar is idle", async () => {
    vi.useFakeTimers();
    try {
      const now = new Date("2030-01-15T12:00:30.000Z");
      vi.setSystemTime(now);
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
      renderSidebar([
        makeThread("thread-1", "Clock thread", {
          lastActivityAt: new Date(now.getTime() - 30_000).toISOString(),
          stateChangedAt: new Date(now.getTime() - 30_000).toISOString(),
        }),
      ]);
      expect(document.querySelector(".flat-row-time")).toHaveTextContent("now");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(61_000);
      });
      expect(document.querySelector(".flat-row-time")).toHaveTextContent("1m");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the detail card on mouse hover only after opting in", async () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
      renderSidebar([makeThread("thread-1", "Mouse peek")]);
      const item = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-1"]',
      )!;

      fireEvent.pointerEnter(item, { pointerType: "mouse" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByTestId("thread-peek")).toBeNull();
      fireEvent.pointerLeave(item, { pointerType: "mouse" });

      act(() => setSidebarShowThreadDetailCards(true));
      fireEvent.pointerEnter(item, { pointerType: "mouse" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByTestId("thread-peek")).toBeInTheDocument();

      fireEvent.pointerLeave(item, { pointerType: "mouse" });
      expect(screen.queryByTestId("thread-peek")).toBeNull();

      fireEvent.pointerEnter(item, { pointerType: "mouse" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByTestId("thread-peek")).toBeInTheDocument();
      act(() => setSidebarShowThreadDetailCards(false));
      expect(screen.queryByTestId("thread-peek")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the peek when the row's context menu opens", async () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none", showThreadDetailCards: true });
      renderSidebar([makeThread("thread-1", "Menu peek")]);
      const item = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-1"]',
      )!;

      fireEvent.pointerEnter(item, { pointerType: "mouse" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByTestId("thread-peek")).toBeInTheDocument();

      fireEvent.contextMenu(item.querySelector(".flat-row-link")!);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId("thread-context-menu")).toBeInTheDocument();
      expect(screen.queryByTestId("thread-peek")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not peek at a row hidden under an open modal surface", async () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none", showThreadDetailCards: true });
      const { container } = renderSidebar([
        makeThread("thread-1", "Hidden peek"),
      ]);
      const item = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-1"]',
      )!;
      // A modal menu or dialog hides the rest of the page this way.
      container.setAttribute("aria-hidden", "true");

      fireEvent.pointerEnter(item, { pointerType: "mouse" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByTestId("thread-peek")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the detail card on keyboard-visible focus only after opting in", async () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none" });
      renderSidebar([makeThread("thread-1", "Keyboard peek")]);
      const item = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-1"]',
      )!;
      const link = item.querySelector<HTMLElement>(".flat-row-link")!;
      const nativeMatches = link.matches.bind(link);
      vi.spyOn(link, "matches").mockImplementation((selector) =>
        selector === ":focus-visible" ? true : nativeMatches(selector),
      );

      fireEvent.focus(link);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByTestId("thread-peek")).toBeNull();
      fireEvent.blur(link);

      act(() => setSidebarShowThreadDetailCards(true));
      fireEvent.focus(link);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.getByTestId("thread-peek")).toBeInTheDocument();

      fireEvent.blur(link);
      expect(screen.queryByTestId("thread-peek")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reserves touch long-press for the action sheet instead of peek", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("pointer: coarse"),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none", showThreadDetailCards: true });
      renderSidebar([makeThread("thread-1", "Touch menu")]);
      const item = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-1"]',
      )!;
      const trigger = item.querySelector<HTMLElement>(".flat-row-link")!;
      fireEvent.pointerDown(trigger, {
        pointerId: 7,
        pointerType: "touch",
        button: 0,
        clientX: 20,
        clientY: 30,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(750);
      });
      expect(screen.queryByTestId("thread-peek")).toBeNull();
      expect(screen.getByTestId("thread-actions-sheet")).toBeInTheDocument();
      expect(screen.queryByTestId("thread-context-menu")).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
      });
      fireEvent.keyDown(document, { key: "Escape" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(screen.queryByTestId("thread-peek")).toBeNull();

      fireEvent.pointerUp(trigger, {
        pointerId: 7,
        pointerType: "touch",
        button: 0,
        clientX: 20,
        clientY: 30,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never opens a peek when the full-screen mobile drawer disables it", async () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none", showThreadDetailCards: true });
      renderSidebar([makeThread("thread-1", "Mobile row")], {}, false);
      const item = document.querySelector<HTMLElement>(
        '[data-thread-id="thread-1"]',
      )!;
      const link = item.querySelector<HTMLElement>(".flat-row-link")!;
      const nativeMatches = link.matches.bind(link);
      vi.spyOn(link, "matches").mockImplementation((selector) =>
        selector === ":focus-visible" ? true : nativeMatches(selector),
      );

      fireEvent.pointerEnter(item, { pointerType: "mouse" });
      fireEvent.focus(link);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });

      expect(screen.queryByTestId("thread-peek")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sidebar background work authority", () => {
  it.each(["project", "time", "state", "none"] as const)("clears stale background glyphs and restores current counts in %s view", (groupBy) => {
    seedViewPreferences({ groupBy });
    const threads = [
      makeThread("agents", "Agent work", { backgroundWork: { agents: 1, commands: 0, other: 0 } }),
      makeThread("commands", "Command work", { backgroundWork: { agents: 0, commands: 1, other: 0 } }),
    ];
    const view = renderSidebar(threads);
    const current = makeState(threads);
    expect(view.container.querySelectorAll('[data-glyph="background-agents"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-glyph="background-commands"]')).toHaveLength(1);

    view.rerenderSidebar({ ...current, connection: "reconnecting" });
    expect(view.container.querySelector('[data-glyph^="background-"]')).toBeNull();
    view.rerenderSidebar({ ...current, authoritative: false });
    expect(view.container.querySelector('[data-glyph^="background-"]')).toBeNull();
    view.rerenderSidebar(current);
    expect(view.container.querySelectorAll('[data-glyph="background-agents"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-glyph="background-commands"]')).toHaveLength(1);

    const completed = threads.map((thread) => ({
      ...thread,
      attention: { ...thread.attention, unseenCompletion: { operationId: "op-1" } },
    }));
    view.rerenderSidebar(makeState(completed));
    expect(view.container.querySelector('[data-glyph^="background-"]')).toBeNull();
    expect(screen.getByRole("img", { name: "Finished while you were away · 1 subagent still running" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Finished while you were away · 1 command still running" })).toBeVisible();
    view.rerenderSidebar({ ...makeState(completed), authoritative: false });
    expect(screen.getAllByRole("img", { name: "Finished while you were away" })).toHaveLength(2);
    view.rerenderSidebar(current);
    expect(view.container.querySelectorAll('[data-glyph="background-agents"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-glyph="background-commands"]')).toHaveLength(1);
  });

  it("clears a visible peek's stale counts when application authority is lost", async () => {
    vi.useFakeTimers();
    try {
      seedViewPreferences({ groupBy: "none", lastAltGroupBy: "none", showThreadDetailCards: true });
      const threads = [makeThread("agents", "Agent work", { backgroundWork: { agents: 1, commands: 0, other: 0 } })];
      const view = renderSidebar(threads);
      fireEvent.pointerEnter(view.container.querySelector('[data-thread-id="agents"]')!, { pointerType: "mouse" });
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(screen.getByTestId("thread-peek")).toHaveTextContent("Waiting for subagent");
      view.rerenderSidebar({ ...makeState(threads), authoritative: false });
      expect(screen.getByTestId("thread-peek")).toHaveTextContent("Idle");
      expect(screen.getByTestId("thread-peek")).not.toHaveTextContent("Waiting for subagent");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Projects Automations shelf vocabulary", () => {
  type Automation = NonNullable<ThreadSummary["automations"]>;
  const automations = (overrides: Partial<Automation>): Automation => ({ totalCount: 1, enabledCount: 1, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 1, ...overrides });
  const shelfRow = (id: string) =>
    document.querySelector<HTMLElement>(
      `[data-shelf="automations"] [data-thread-id="${id}"]`,
    )!;

  it("omits finished-only status glyphs while retaining sibling and ongoing-work indicators", () => {
    seedViewPreferences({});
    const finished = automations({ enabledCount: 0, exhaustedCount: 1 });
    renderSidebar([
      makeThread("auto-finished", "Finished reminder", {
        automations: finished,
        attention: { wake: null, automationContext: "triggered", unseenCompletion: null, queueFailure: false },
      }),
      makeThread("auto-active-sibling", "Daily update remains", {
        automations: { ...finished, totalCount: 2, enabledCount: 1 },
      }),
      makeThread("auto-paused-sibling", "Paused update remains", {
        automations: { ...finished, totalCount: 2, pausedCount: 1 },
      }),
      makeThread("auto-turn", "Turn in progress", { automations: finished, runState: "running" }),
      makeThread("auto-attention", "Unresolved problem", {
        automations: { ...finished, attentionCount: 1 },
      }),
    ]);
    expect(shelfRow("auto-finished").querySelector(".row-glyph .automation-glyph, .row-glyph .lucide-circle-pause")).toBeNull();
    expect(within(shelfRow("auto-active-sibling")).getByRole("img", { name: "Automation" })).toHaveClass("lucide-repeat");
    expect(within(shelfRow("auto-paused-sibling")).getByRole("img", { name: "Automation 1 paused" })).toHaveClass("lucide-circle-pause");
    expect(within(shelfRow("auto-turn")).getByTestId("run-indicator")).toHaveAttribute("data-state", "running");
    expect(within(shelfRow("auto-attention")).getByRole("img", { name: "Automation needs attention" })).toBeVisible();
  });

  it("draws Repeat or CirclePause, names the state, and uses the one future time format", () => {
    seedViewPreferences({});
    const nextRunAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    renderSidebar([
      makeThread("auto-active", "Active audit", {
        automations: automations({ nextRunAt }),
      }),
      makeThread("auto-paused", "Paused audit", {
        automations: automations({ enabledCount: 0, pausedCount: 1 }),
      }),
      makeThread("auto-new", "New audit", {
        automations: automations({ enabledCount: 0, pausedCount: 1 }),
      }),
    ]);

    const active = shelfRow("auto-active");
    expect(
      within(active).getByRole("img", { name: "Automation" }),
    ).toHaveClass("lucide-repeat");
    expect(active.querySelector(".thread-meta")).toHaveTextContent(
      futureTimeLabel(nextRunAt),
    );
    expect(active.querySelector(".row-glyph .lucide-clock")).toBeNull();

    const paused = shelfRow("auto-paused");
    expect(
      within(paused).getByRole("img", { name: "Automation 1 paused" }),
    ).toHaveClass("lucide-circle-pause");
    expect(paused.querySelector(".thread-meta")).toHaveTextContent(/^Paused$/);

    const fresh = shelfRow("auto-new");
    expect(
      within(fresh).getByRole("img", { name: "Automation 1 paused" }),
    ).toHaveClass("lucide-circle-pause");
    expect(fresh.querySelector(".thread-meta")).toHaveTextContent(
      /^Paused$/,
    );
  });

  it("distinguishes aggregate attention from an explicit failed-run context", () => {
    seedViewPreferences({});
    renderSidebar([
      makeThread("auto-active", "Active attention", {
        automations: automations({ totalCount: 2, enabledCount: 2, attentionCount: 1 }),
      }),
      makeThread("auto-context", "Context audit", {
        automations: automations({}),
        attention: { wake: null, automationContext: "failed", unseenCompletion: null, queueFailure: false },
      }),
      makeThread("auto-paused", "Paused attention", {
        automations: automations({ enabledCount: 0, pausedCount: 1, attentionCount: 1 }),
      }),
    ]);
    for (const id of ["auto-active", "auto-paused"]) {
      const row = shelfRow(id);
      const chip = within(row).getByRole("img", { name: "Automation needs attention" });
      expect(chip).toHaveAttribute("data-chip", "automation-attention");
      expect(chip.querySelector(".lucide-triangle-alert")).not.toBeNull();
      expect(row.querySelector(".row-glyph .lucide-repeat")).not.toBeNull();
      expect(row.querySelector(".thread-meta")).toHaveTextContent(id === "auto-active" ? "Active" : "Paused");
    }
    expect(within(shelfRow("auto-context")).getByRole("img", { name: "Automation failed" }))
      .toHaveAttribute("data-chip", "automation-failed");
  });
});

describe("View all automations", () => {
  const scheduled = (id: string, title: string) =>
    makeThread(id, title, {
      automations: { totalCount: 1, enabledCount: 1, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 1, nextRunAt: new Date(Date.now() + 3_600_000).toISOString() },
    });
  const threads = [
    scheduled("auto", "Nightly audit"),
    makeThread("plain", "Plain thread"),
    makeThread("snoozed", "Snoozed thread", {
      inventoryState: "snoozed" as const,
      snoozedUntil: new Date(Date.now() + 7_200_000).toISOString(),
    }),
  ];
  const viewAllIn = (element: HTMLElement) =>
    within(element).queryByRole("link", { name: "View all automations" });

  /** The link sits beside the shelf's trigger, opens the page, and leaves the shelf alone. */
  type OnNavigate = ReturnType<typeof vi.fn<() => void>>;

  async function expectViewAll(shelf: HTMLElement, onNavigate: OnNavigate) {
    const link = viewAllIn(shelf)!;
    expect(link).toHaveTextContent(/^View all$/u);
    expect(link).toHaveAttribute("href", "/automations");
    const trigger = shelf.querySelector<HTMLElement>(".shelf-trigger")!;
    expect(trigger).not.toContainElement(link);
    expect(link.parentElement).toBe(trigger.parentElement);
    await userEvent.setup().click(link);
    expect(window.location.pathname).toBe("/automations");
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(shelf).toHaveAttribute("data-state", "open");
  }

  function renderWith(onNavigate: OnNavigate) {
    const view = renderSidebar(threads);
    view.rerender(
      <InventorySidebar
        state={makeState(threads)}
        store={view.store}
        onNavigate={onNavigate}
        onOpenSettings={() => undefined}
        peekEnabled
      />,
    );
  }

  afterEach(() => window.history.replaceState(null, "", "/"));

  it("opens the Automations page from the Projects view's Automations shelf only", async () => {
    seedViewPreferences({ groupBy: "project" });
    const onNavigate = vi.fn<() => void>();
    renderWith(onNavigate);
    const shelves = screen.getAllByTestId("inventory-shelf");
    const shelf = (kind: string) =>
      shelves.find((element) => element.dataset.shelf === kind)!;
    expect(viewAllIn(shelf("snoozed"))).toBeNull();
    expect(viewAllIn(shelf("parked"))).toBeNull();
    await expectViewAll(shelf("automations"), onNavigate);
  });

  it("follows the Automations shelf into a stacked Projects view", () => {
    seedViewPreferences({ groupBy: "project", stackBy: "group" });
    renderSidebar(threads);
    const groups = screen.getAllByTestId("flat-group");
    expect(
      groups
        .filter((group) => viewAllIn(group) !== null)
        .map((group) => group.dataset.group),
    ).toEqual(["automations"]);
  });

  it("opens the Automations page from Timeline's Upcoming", async () => {
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    const onNavigate = vi.fn<() => void>();
    renderWith(onNavigate);
    const groups = screen.getAllByTestId("flat-group");
    expect(groups.map((group) => group.dataset.group)).toEqual([
      "upcoming",
      "today",
    ]);
    expect(viewAllIn(groups[1]!)).toBeNull();
    // The trigger still names only its group.
    expect(
      within(groups[0]!).getByRole("button", { name: /Upcoming/u }),
    ).toHaveTextContent(/^Upcoming · 2$/u);
    await expectViewAll(groups[0]!, onNavigate);
  });

  it("opens the Automations page from State's Scheduled", async () => {
    seedViewPreferences({ groupBy: "state", lastAltGroupBy: "state" });
    const onNavigate = vi.fn<() => void>();
    renderWith(onNavigate);
    const groups = screen.getAllByTestId("flat-group");
    expect(
      groups
        .filter((group) => viewAllIn(group) !== null)
        .map((group) => group.dataset.group),
    ).toEqual(["scheduled"]);
    await expectViewAll(
      groups.find((group) => group.dataset.group === "scheduled")!,
      onNavigate,
    );
  });

  it("leaves a modified click to the browser", () => {
    seedViewPreferences({ groupBy: "time", lastAltGroupBy: "time" });
    const onNavigate = vi.fn<() => void>();
    renderWith(onNavigate);
    const link = screen.getByRole("link", { name: "View all automations" });
    const taken: boolean[] = [];
    const record = (event: MouseEvent) => {
      taken.push(event.defaultPrevented);
      event.preventDefault();
    };
    window.addEventListener("click", record);
    fireEvent.click(link, { metaKey: true });
    window.removeEventListener("click", record);
    expect(taken).toEqual([false]);
    expect(window.location.pathname).toBe("/");
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe("sidebar footer Automations", () => {
  it("opens the Automations page and closes the drawer", async () => {
    window.history.replaceState({}, "", "/");
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const threads = [makeThread("thread-1", "Thread")];
    const view = renderSidebar(threads);
    view.rerender(
      <InventorySidebar
        state={makeState(threads)}
        store={view.store}
        onNavigate={onNavigate}
        onOpenSettings={() => undefined}
        peekEnabled
      />,
    );
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(screen.getByRole("menuitem", { name: "Automations" }));
    expect(window.location.pathname).toBe("/automations");
    expect(onNavigate).toHaveBeenCalledOnce();
    window.history.replaceState({}, "", "/");
  });
});


describe("shared default thread shelf", () => {
  it.each(["project", "time", "state", "none"] as const)("keeps an unusable default in ordinary inventory and search in %s", (groupBy) => {
    seedViewPreferences({ groupBy });
    const target = makeThread("default", "Default target", { inventoryState: "snoozed" });
    const options = { defaultThreadId: target.id };
    const view = renderSidebar([target], options);
    expect(screen.getByText("Default target")).toBeVisible();
    expect(screen.queryByTestId("default-thread-row")).not.toBeInTheDocument();
    view.rerenderSidebar(makeState([target], { ...options, search: "Default target" }));
    expect(screen.getByText("Default target")).toBeVisible();
    const unavailable = { ...target, inventoryState: "active" as const, available: false };
    view.rerenderSidebar(makeState([unavailable], { ...options, search: "Default target" }));
    expect(screen.getByText("Default target")).toBeVisible();
    expect(screen.queryByTestId("default-thread-row")).not.toBeInTheDocument();
  });

  it.each(["project", "time", "state", "none"] as const)("counts a loaded default child before offering more forks in %s", (groupBy) => {
    seedViewPreferences({ groupBy });
    const parent = makeThread("parent", "Fork source");
    const child = makeThread("default-child", "Default child");
    const options = {
      defaultThreadId: child.id,
      forkOrigins: [forkOrigin(child.id, parent.id)],
      lineagePlacements: [nestedPlacement(child.id)],
      lineageFamilies: [{ sourceThreadId: parent.id, descendantCount: 1 }],
    };
    const view = renderSidebar([parent, child], options);
    expect(screen.getByText("Fork source")).toBeVisible();
    expect(screen.getAllByText("Default child")).toHaveLength(1);
    expect(screen.getByTestId("default-thread-row")).toHaveTextContent("Default child");
    expect(screen.queryByRole("button", { name: "Show all runs/forks" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /fork family for Fork source/ })).not.toBeInTheDocument();

    // A second, genuinely unloaded sibling still needs the paging action.
    view.rerenderSidebar(makeState([parent, child], {
      ...options,
      lineageFamilies: [{ sourceThreadId: parent.id, descendantCount: 2 }],
    }));
    expect(screen.getByRole("button", { name: "Show all runs/forks" })).toBeVisible();
    expect(screen.getAllByText("Default child")).toHaveLength(1);
  });

  it.each(["project", "none"] as const)("pages a default parent's older forks into the %s view", async (groupBy) => {
    seedViewPreferences({ groupBy });
    const parent = makeThread("default", "My default");
    const options = { defaultThreadId: "default", lineageFamilies: [{ sourceThreadId: "default", descendantCount: 1 }] };
    const view = renderSidebar([parent], options);
    await userEvent.click(screen.getByRole("button", { name: "Show all runs/forks" }));
    expect(view.store.loadMoreDescendants).toHaveBeenCalledWith("default");
    const child = makeThread("older-fork", "Older fork");
    view.rerenderSidebar(makeState([parent], { ...options, descendantPages: { default: {
      loading: false, loaded: true, descendants: [{ thread: child, origin: forkOrigin(child.id, parent.id), placement: nestedPlacement(child.id) }],
    } } }));
    expect(screen.getByText("Older fork")).toBeVisible();
    expect(screen.getAllByText("My default")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Show all runs/forks" })).not.toBeInTheDocument();
  });

  it.each(["project", "time", "state", "none"] as const)("shows the default once above ordinary groups in %s", (groupBy) => {
    seedViewPreferences({ groupBy });
    renderSidebar([
      makeThread("default", "My default", { pinned: true }),
      makeThread("other", "Other pinned", { pinned: true }),
    ], { defaultThreadId: "default" });
    const row = screen.getByTestId("default-thread-row");
    expect(screen.getAllByText("My default")).toHaveLength(1);
    expect(row.closest("nav")?.firstElementChild).toBe(row.closest("section"));
    expect(within(row).queryByText(/Ctrl|⌘/)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Default" })).not.toBeInTheDocument();
  });
  it.each([
    ["running", "Running"],
    ["waiting_for_input", "Waiting for input"],
    ["waiting_for_approval", "Waiting for approval"],
    ["failed", "Failed"],
  ] as const)("shows the ordinary %s indicator on the compact default row", (runState, label) => {
    renderSidebar([makeThread("default", "My default", { runState })], { defaultThreadId: "default" });
    const row = screen.getByTestId("default-thread-row");
    expect(within(row).getByRole("img", { name: label })).toBeVisible();
    expect(row.querySelector(".flat-row-glyph")?.nextElementSibling).toHaveClass("thread-title");
    expect(row.querySelector(".thread-row-link")?.children).toHaveLength(2);
  });
  it("updates the default row from running to unread without losing its indicator", () => {
    const running = makeThread("default", "My default", { runState: "running" });
    const view = renderSidebar([running], { defaultThreadId: "default" });
    expect(within(screen.getByTestId("default-thread-row")).getByRole("img", { name: "Running" })).toBeVisible();
    const unread = { ...running, runState: "idle" as const, attention: { ...running.attention, unseenCompletion: { operationId: "op-1" } } };
    view.rerenderSidebar(makeState([unread], { defaultThreadId: "default" }));
    const row = screen.getByTestId("default-thread-row");
    expect(within(row).getByRole("img", { name: "Finished while you were away" })).toBeVisible();
    expect(within(row).getByTestId("flat-row-unseen-dot")).toBeVisible();
    expect(within(row).queryByRole("img", { name: "Running" })).toBeNull();
    const glyph = row.querySelector(".flat-row-glyph");
    const title = row.querySelector(".thread-title");
    const idle = { ...running, runState: "idle" as const };
    view.rerenderSidebar(makeState([idle], { defaultThreadId: "default" }));
    expect(glyph).not.toHaveAttribute("data-glyph");
    expect(glyph?.querySelector("svg")).not.toBeNull();
    expect(glyph?.nextElementSibling).toBe(title);
    expect(row.querySelector(".thread-row-link")?.children).toHaveLength(2);
    view.rerenderSidebar(makeState([running], { defaultThreadId: "default" }));
    expect(within(screen.getByTestId("default-thread-row")).queryByTestId("flat-row-unseen-dot")).toBeNull();
  });
  it("keeps the default available when search excludes all other threads", () => {
    renderSidebar([makeThread("default", "My default")], { defaultThreadId: "default", search: "no match" });
    expect(screen.getByTestId("default-thread-row")).toHaveTextContent("My default");
  });
  it("offers explicit settings selection for an unavailable saved target", () => {
    renderSidebar([], { defaultThreadId: "missing" });
    expect(screen.getByRole("button", { name: /Default thread unavailable/ })).toBeInTheDocument();
  });

  it("restores focus to the remounted flat row link button after toggling clickNamesToFilter and closing Snooze", async () => {
    const user = userEvent.setup();
    seedViewPreferences({ groupBy: "none" });
    setClickNamesToFilter(false);
    const thread = makeThread("thread-focus", "Focus test thread");
    const view = renderSidebar([thread]);
    await user.click(screen.getByTestId("view-options-trigger"));
    await user.click(await screen.findByRole("menuitemradio", { name: "Card" }));
    expect(screen.getByTestId("flat-thread-row")).toHaveAttribute("data-density", "card");
    const initialButton = screen.getByTestId("thread-row-link");

    // Toggling clickNamesToFilter in card density moves cardButton under .flat-row-card-content, remounting it.
    act(() => {
      setClickNamesToFilter(true);
    });
    const remountedButton = screen.getByTestId("thread-row-link");
    expect(remountedButton).not.toBe(initialButton);

    // Open context menu -> Snooze… -> Cancel; focus must land on the new live button.
    fireEvent.contextMenu(remountedButton);
    await user.click(await screen.findByRole("menuitem", { name: "Snooze…" }));
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    await user.click(cancel);
    await waitFor(() => {
      expect(document.activeElement).toBe(remountedButton);
    });
    view.unmount();
  });
});
