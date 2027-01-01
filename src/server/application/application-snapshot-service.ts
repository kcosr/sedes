import type { ListMentionCandidatesQuery, MentionCandidatePage } from "../../shared/protocol/api.js";
import type { ThreadSearchPage, ThreadSearchRequest } from "../../shared/protocol/thread-search.js";
import { listMentionCandidateIds } from "./mention-candidates.js";
import { searchThreads } from "./thread-search.js";
import {
  normalizedApplicationSnapshotSchema,
  normalizedApplicationThreadSummarySchema,
  type ApplicationEventEnvelope,
  type NormalizedApplicationEvent,
  type NormalizedApplicationSnapshot,
  type NormalizedApplicationThreadSummary,
  type NormalizedThreadForkOrigin,
  type NormalizedThreadLineageFamily,
  type NormalizedThreadLineagePlacement,
} from "../../shared/protocol/application.js";
import type { ThreadRunState } from "../../shared/protocol/conversation.js";
import type { AssociatedTask } from "../../shared/protocol/tasks.js";
import type { InventoryRepository } from "../db/repositories/inventory-repository.js";
import type { AssociatedTaskRecord } from "../db/repositories/task-repository.js";
import type { CommittedThreadGroupChange, ThreadGroupRepository } from "../db/repositories/thread-group-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { presentAssociatedTask } from "./task-presentation.js";
import type {
  ApplicationEventHub,
  ScopedApplicationEventHubs,
} from "../events/application-event-hub.js";
import type { ThreadRuntimeCoordinator } from "../events/thread-runtime-coordinator.js";
import { boundDisplayText } from "../conversations/payload-policy.js";
import type { ExecutionTargetReader } from "./execution-target-reader.js";
import { isDeepStrictEqual } from "node:util";
import { NO_ACCOUNT_USAGES, type AccountUsageReader } from "./account-usage-reader.js";
import {
  environmentAdmitsForegroundOperation,
  environmentOperationalState,
} from "../domain/environment-operational-state.js";
import {
  NO_INSTALLATION_ADVISORIES,
  type InstallationAdvisoryReader,
} from "./installation-advisory-reader.js";

export type ApplicationThreadDurableSummary = Omit<
  NormalizedApplicationThreadSummary,
  "runState" | "terminalSummary" | "backgroundWork" | "inventoryTurnId"
>;

export interface ApplicationTerminalSummaryReader {
  summariesByThread(
    scope: RequestScope,
    threadIds: readonly string[],
  ): ReadonlyMap<
    string,
    { readonly runningCount: number; readonly retainedCount: number }
  >;
}

export interface ApplicationThreadSummaryReader {
  showDelegatedUnread(scope: RequestScope): boolean;
  forkSelectionSaturated(scope: RequestScope, environmentId: string): boolean;
  structure(
    scope: RequestScope,
    threadId: string,
  ):
    | { environmentId: string; isFork: boolean; isForkSource: boolean }
    | undefined;
  list(
    scope: RequestScope,
    environmentId: string,
  ): readonly ApplicationThreadDurableSummary[];
  listByIds(
    scope: RequestScope,
    threadIds: readonly string[],
  ): readonly ApplicationThreadDurableSummary[];
}

/**
 * A project task is hidden only while its project is removed. A thread task
 * is hidden while its thread's location is removed, even though its project
 * may stay active.
 */
function taskVisible(
  record: AssociatedTaskRecord,
  projectActive: (projectId: string) => boolean,
  locationActive: (workspaceId: string) => boolean,
): boolean {
  switch (record.scopeKind) {
    case "global":
      return true;
    case "project":
      return projectActive(record.projectId!);
    case "thread":
      return (
        record.associatedWorkspaceId !== null &&
        locationActive(record.associatedWorkspaceId)
      );
  }
}

export interface ApplicationTaskReader {
  listAssociated(scope: RequestScope): readonly AssociatedTaskRecord[];
  listAssociatedByThread(
    scope: RequestScope,
    threadId: string,
  ): readonly AssociatedTaskRecord[];
  findAssociated(
    scope: RequestScope,
    taskId: string,
  ): AssociatedTaskRecord | undefined;
}

export interface ApplicationLineageSummaryReader {
  list(
    scope: RequestScope,
    childThreadIds: readonly string[],
  ): {
    readonly forkOrigins: readonly NormalizedThreadForkOrigin[];
    readonly lineagePlacements: readonly NormalizedThreadLineagePlacement[];
    readonly lineageFamilies: readonly NormalizedThreadLineageFamily[];
  };
}

function runState(
  backingState: NormalizedApplicationThreadSummary["backingState"],
  available: boolean,
  loaded: ThreadRunState | undefined,
): ThreadRunState {
  if (backingState === "creating") return "starting";
  if (backingState === "creation_unknown") return "failed";
  if (backingState === "unbound") return "idle";
  if (!available) return "disconnected";
  return loaded ?? "idle";
}

function presentApplicationThread(
  thread: ApplicationThreadDurableSummary,
  terminalSummary: NormalizedApplicationThreadSummary["terminalSummary"],
  loaded: Awaited<ReturnType<ThreadRuntimeCoordinator["captureLoadedState"]>>,
  inventoryTurnId: string | undefined,
): NormalizedApplicationThreadSummary {
  return {
    ...thread,
    ...(thread.available && thread.backingState === "bound" && loaded?.backgroundWork
      ? { backgroundWork: loaded.backgroundWork } : {}),
    ...(inventoryTurnId !== undefined ? { inventoryTurnId } : {}),
    terminalSummary,
    runState: runState(thread.backingState, thread.available, loaded?.runState),
  };
}

function presentEnvironment(
  environment: ReturnType<InventoryRepository["getEnvironment"]>,
  directoryBrowsing: "available" | "unavailable",
): NormalizedApplicationSnapshot["environments"][number] {
  return {
    id: environment.id,
    kind: environment.kind,
    label: boundDisplayText(environment.label),
    available: environmentAdmitsForegroundOperation(environment),
    directoryBrowsing,
    ...(environmentOperationalState(environment) !== "unavailable"
      ? {}
      : { diagnostic: boundDisplayText(environment.diagnosticCode) }),
  };
}

/**
 * Principal-scoped application projection. It reads durable inventory without
 * attaching dormant backend conversations; a currently loaded actor supplies
 * its live run state.
 */
export class ApplicationSnapshotService {
  readonly captureMetadata = new WeakMap<
    NormalizedApplicationSnapshot,
    ReadonlyMap<string, boolean>
  >();
  constructor(
    readonly inventory: InventoryRepository,
    readonly summaries: ApplicationThreadSummaryReader,
    readonly runtimes: Pick<ThreadRuntimeCoordinator, "captureLoadedState">,
    readonly executionTargets: ExecutionTargetReader,
    readonly lineage: ApplicationLineageSummaryReader,
    readonly tasks: ApplicationTaskReader,
    readonly groups: Pick<ThreadGroupRepository, "list">,
    readonly directoryBrowsingAvailability: (
      scope: RequestScope,
      environmentId: string,
    ) => "available" | "unavailable",
    readonly terminalSummaries: ApplicationTerminalSummaryReader,
    readonly advisories: InstallationAdvisoryReader = NO_INSTALLATION_ADVISORIES,
    readonly accountUsages: AccountUsageReader = NO_ACCOUNT_USAGES,
  ) {}

  /** A targeted inventory read never attaches the conversation or reads history. */
  async readThreadSummary(scope: RequestScope, id: string): Promise<NormalizedApplicationThreadSummary | undefined> {
    return (await this.readThreadSummaries(scope, [id]))[0];
  }

  async listMentionCandidates(scope: RequestScope, sourceId: string, query: ListMentionCandidatesQuery): Promise<MentionCandidatePage> {
    const page = listMentionCandidateIds(this.inventory.database, scope, sourceId, query);
    const threads = await this.readThreadSummaries(scope, page.ids);
    return { threads, nextCursor: page.nextCursor };
  }

  searchThreads(scope: RequestScope, request: ThreadSearchRequest): ThreadSearchPage {
    return searchThreads(this.inventory.database, scope, request);
  }

  private async readThreadSummaries(scope: RequestScope, ids: readonly string[]): Promise<NormalizedApplicationThreadSummary[]> {
    if (ids.length === 0) return [];
    const byId = new Map(this.summaries.listByIds(scope, ids).map(thread => [thread.id, thread]));
    if (byId.size === 0) return [];
    const terminals = this.terminalSummaries.summariesByThread(scope, [...byId.keys()]);
    // The summary reader's storage order is independent of the search order.
    const ordered = ids.map(id => byId.get(id)).filter(thread => thread !== undefined);
    return Promise.all(ordered.map(async durable => {
      const terminal = terminals.get(durable.id) ?? { runningCount: 0, retainedCount: 0 };
      const inventoryTurnId = this.inventory.currentInventoryTurn?.(scope, durable.id);
      const loaded = await this.runtimes.captureLoadedState(scope, durable.id, { presentation: true });
      return normalizedApplicationThreadSummarySchema.parse(presentApplicationThread(durable, terminal, loaded, inventoryTurnId));
    }));
  }

  async capture(scope: RequestScope): Promise<NormalizedApplicationSnapshot> {
    const environments = this.inventory.listEnvironments(scope);
    // Read in one synchronous turn: an active location always belongs to an
    // active project, so these two reads agree.
    const workspaces = this.inventory.listWorkspaces(scope);
    const projects = this.inventory.listActiveProjects(scope);
    const saturation = new Map(
      environments.map(({ id }) => [
        id,
        this.summaries.forkSelectionSaturated(scope, id),
      ]),
    );
    const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));
    const showDelegatedUnread = this.summaries.showDelegatedUnread(scope);
    const durableThreads = environments.flatMap((environment) =>
      this.summaries.list(scope, environment.id),
    );
    const terminalSummaries = this.terminalSummaries.summariesByThread(
      scope,
      durableThreads.map(({ id }) => id),
    );
    // Keep task associations and thread workspace placement from the same
    // synchronous durable-read turn. A draft can move workspaces while the
    // target/runtime reads below are awaiting; rereading tasks afterward
    // would combine the moved task association with the retained old thread.
    const projectIds = new Set(projects.map(({ id }) => id));
    const associatedTasks = this.tasks
      .listAssociated(scope)
      .filter((record) =>
        taskVisible(
          record,
          (projectId) => projectIds.has(projectId),
          (workspaceId) => workspaceIds.has(workspaceId),
        ),
      )
      .map(presentAssociatedTask);
    // Memberships and group counts must describe the same database state,
    // even if a move or deletion commits while target health is pending.
    const groups = this.groups.list(scope).map(({ id, name, revision, mainThreadId, memberCount, activeMemberCount }) => ({
      id, name, revision, mainThreadId, memberCount, activeMemberCount,
    }));
    const targetCatalog = await this.executionTargets.read(scope);
    const environmentIds = new Set(environments.map(({ id }) => id));
    const admittedEnvironmentIds = new Set(
      environments
        .filter(environmentAdmitsForegroundOperation)
        .map(({ id }) => id),
    );
    // Historical profiles outlive removed empty hosts. Keep only descriptors
    // whose environment is present, including hosts retained by workspace history.
    const executionTargets = targetCatalog.executionTargets
      .filter((target) => environmentIds.has(target.environmentId))
      .map((target) =>
        target.available &&
        !admittedEnvironmentIds.has(target.environmentId) &&
        (this.executionTargets.environmentAvailabilityDisposition?.(
          scope,
          target.id,
        ) ?? "requires_available_environment") ===
          "requires_available_environment"
          ? {
              ...target,
              available: false as const,
              unavailableReason: boundDisplayText(
                "The execution environment is unavailable.",
              ),
            }
          : target,
      );
    const defaultNewThreadTargetId =
      targetCatalog.defaultTargetId !== null &&
      executionTargets.some(
        ({ id, available }) =>
          id === targetCatalog.defaultTargetId && available,
      )
        ? targetCatalog.defaultTargetId
        : null;
    const threads = await Promise.all(
      durableThreads.map(async (thread) => {
        const loaded = await this.runtimes.captureLoadedState(scope, thread.id, { presentation: true });
        return presentApplicationThread(
          thread, terminalSummaries.get(thread.id) ?? { runningCount: 0, retainedCount: 0 },
          loaded, this.inventory.currentInventoryTurn?.(scope, thread.id),
        );
      }),
    );
    threads.sort(
      (left, right) =>
        Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt) ||
        left.id.localeCompare(right.id),
    );
    const lineage = this.lineage.list(
      scope,
      threads.map(({ id }) => id),
    );
    const snapshot = normalizedApplicationSnapshotSchema.parse({
      environments: environments.map((environment) =>
        presentEnvironment(
          environment,
          this.directoryBrowsingAvailability(scope, environment.id),
        ),
      ),
      projects: projects.map((project) => ({
        id: project.id,
        name: project.name,
        revision: project.revision,
      })),
      workspaces: workspaces.map((workspace) => ({
        id: workspace.id,
        environmentId: workspace.environmentId,
        projectId: workspace.projectId,
        label: boundDisplayText(workspace.displayName),
        displayPath: boundDisplayText(workspace.canonicalPath),
        available: workspace.availability === "available",
      })),
      executionTargets,
      advisories: this.advisories.read(scope),
      ...(showDelegatedUnread && { showDelegatedUnread: true }),
      accountUsages: this.accountUsages.read(scope)
        .filter(usage => environmentIds.has(usage.executionEnvironmentId)),
      defaultNewThreadTargetId,
      threads,
      groups,
      forkOrigins: lineage.forkOrigins,
      lineagePlacements: lineage.lineagePlacements,
      lineageFamilies: lineage.lineageFamilies,
      tasks: associatedTasks,
    });
    this.captureMetadata.set(snapshot, saturation);
    return snapshot;
  }
}

export interface PublishedApplicationSnapshot {
  readonly envelope: Omit<ApplicationEventEnvelope, "event"> & {
    readonly event: Extract<NormalizedApplicationEvent, { type: "snapshot" }>;
  };
  readonly snapshot: NormalizedApplicationSnapshot;
}

function applicationScopeKey(scope: RequestScope): string {
  return `${scope.tenantId}\0${scope.principalId}`;
}

/**
 * The sole capture-and-publication boundary for authoritative application
 * snapshots. Publication turns are serialized per principal so an older,
 * slower capture can never be published after a newer capture.
 */
type CaptureWaiter = {
  epoch: number;
  resolve(value: PublishedApplicationSnapshot): void;
  reject(error: unknown): void;
};
type CaptureOperation = {
  waiters: Set<CaptureWaiter>;
  running: boolean;
  done: Promise<void>;
  recovery: boolean;
  timer?: NodeJS.Timeout;
  cancelDelay?: () => void;
};
type ApplicationChange =
  | { kind: "account_usages"; id: "account_usages" }
  | {kind: "automation"; id:string; threadId:string; revision:number; runsRevision:number; deleted:boolean}
  | { kind: "thread"; id: string; forcePublication: boolean }
  | { kind: "task"; id: string }
  | {
      kind: "workpad";
      id: string;
      revision: number;
      change: "document" | "draft";
    };
type WaitingChange = {
  hint: ApplicationChange;
  reading: boolean;
  next?: ApplicationChange;
};

function changeKey(hint: ApplicationChange): string {
  return JSON.stringify([
    hint.kind,
    hint.id,
    hint.kind === "workpad" ? hint.change : null,
  ]);
}
function mergeChange(
  prior: ApplicationChange | undefined,
  next: ApplicationChange,
): ApplicationChange {
  if (prior?.kind === "thread" && next.kind === "thread")
    return {
      ...next,
      forcePublication: prior.forcePublication || next.forcePublication,
    };
  if (prior?.kind === "workpad" && next.kind === "workpad")
    return { ...next, revision: Math.max(prior.revision, next.revision) };
  return next;
}

export class ApplicationSnapshotPublicationBoundary {
  readonly #tails = new Map<string, Promise<void>>();
  readonly #changes = new Set<Promise<void>>();
  readonly #waitingChanges = new Map<
    ApplicationEventHub,
    Map<string, WaitingChange>
  >();
  readonly #captures = new Map<ApplicationEventHub, CaptureOperation>();
  readonly #audits = new Map<ApplicationEventHub, NodeJS.Timeout>();
  readonly #registered = new WeakSet<ApplicationEventHub>();
  #closing = false;
  #closePromise?: Promise<void>;

  constructor(
    readonly snapshots: ApplicationSnapshotService,
    readonly hubs: ScopedApplicationEventHubs,
  ) {}
  hub(scope: RequestScope): ApplicationEventHub {
    if (this.#closing)
      throw new Error("application_snapshot_publication_boundary_closed");
    const hub = this.hubs.application(scope);
    this.#register(hub);
    return hub;
  }
  capture(scope: RequestScope): Promise<NormalizedApplicationSnapshot> {
    return this.snapshots.capture(scope);
  }
  release(scope: RequestScope): void {
    this.hubs.release(scope);
  }
  async flush(): Promise<void> {
    while (this.#tails.size || this.#captures.size || this.#changes.size) {
      // A backoff timer is deliberately outside the lane. Await its owning
      // operation instead of polling the event loop until that timer expires.
      await Promise.allSettled([
        ...this.#tails.values(),
        ...this.#changes,
        ...[...this.#captures.values()].map((operation) => operation.done),
      ]);
    }
  }
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    for (const timer of this.#audits.values()) clearTimeout(timer);
    this.#audits.clear();
    for (const [hub, op] of this.#captures) if (op.timer) hub.close();
    this.#closePromise = this.flush().finally(() => this.hubs.close());
    return this.#closePromise;
  }

  /** Called only after the handshake has registered its listener. */
  async checkpoint(
    scope: RequestScope,
    hub: ApplicationEventHub,
    force = false,
  ): Promise<PublishedApplicationSnapshot> {
    if (this.#closing)
      throw new Error("application_snapshot_publication_boundary_closed");
    this.#assertOwned(scope, hub);
    if (!force && hub.state === "ready" && !hub.pendingReplacement) {
      if (hub.projection?.auditDue()) await this.#audit(scope, hub);
      this.#assertOwned(scope, hub);
      if (hub.state === "ready" && !hub.pendingReplacement) {
        try {
          const envelope = hub.currentCheckpoint()!;
          return { envelope, snapshot: envelope.event.snapshot };
        } catch (error) {
          this.#failed(scope, error, hub);
        }
      }
    }
    if (force || !hub.pendingReplacement) hub.requestedEpoch++;
    return this.#requestCapture(
      scope,
      hub,
      force || hub.invalidReason !== undefined,
    );
  }
  resumed(scope: RequestScope, hub: ApplicationEventHub): void {
    this.#scheduleAudit(scope, hub);
  }

  async publishAuthoritativeReplacement(scope: RequestScope): Promise<void> {
    if (this.#closing)
      throw new Error("application_snapshot_publication_boundary_closed");
    const hub = this.hubs.peek(scope);
    if (!hub) return;
    if (!hub.subscriberCount) {
      this.hubs.retire(scope, hub);
      return;
    }
    hub.requestedEpoch++;
    // A committed mutation admits a hint; its HTTP outcome does not depend on
    // subscriber lifetime, capture latency, or a client's recovery backoff.
    void this.#requestCapture(scope, hub, false).catch((error) =>
      this.#failed(scope, error, hub),
    );
  }
  handoffAuthoritativeReplacement(scope: RequestScope): void {
    const hub = this.hubs.peek(scope);
    void this.publishAuthoritativeReplacement(scope).catch((error) => {
      if (hub) this.#failed(scope, error, hub);
    });
  }

  /** Admit the committed membership transaction before another mutation can enter the lane. */
  handoffThreadGroupChange(scope: RequestScope, change: CommittedThreadGroupChange): void {
    const hub = this.hubs.peek(scope);
    if (!hub || this.#closing) return;
    if (!hub.subscriberCount || hub.state !== "ready" || hub.pendingReplacement) {
      this.handoffAuthoritativeReplacement(scope);
      return;
    }
    const baseline = hub.projection!;
    void this.#applyChange(scope, hub, async () => {
      // A replacement admitted after this commit already includes its facts.
      if (hub.projection !== baseline) return;
      if (!this.#canApplyGroupChange(hub, change)) {
        this.handoffAuthoritativeReplacement(scope);
        return;
      }
      hub.publish({
        type: "thread_groups_changed",
        generation: hub.generation,
        groups: [...change.groups],
        memberships: change.memberships.map(({ threadId, groupId, groupAssignmentRevision }) => ({
          threadId, groupId, groupAssignmentRevision,
        })),
      });
    }).catch(error => this.#failed(scope, error, hub));
  }

  #canApplyGroupChange(hub: ApplicationEventHub, change: CommittedThreadGroupChange): boolean {
    const projection = hub.projection!;
    const counts = new Map<string, { members: number; active: number }>();
    for (const group of change.groups) {
      const prior = projection.get("groups", group.id);
      if (group.id === change.createdGroupId) {
        if (prior) return false;
      } else {
        if (!prior || prior.name !== group.name) return false;
        // A move can elect a successor or fill an empty group. A separate
        // group edit (including Make main) needs its own snapshot instead.
        const changedMain = prior.mainThreadId !== group.mainThreadId;
        if (changedMain) {
          if (group.revision <= prior.revision || !change.memberships.some(member =>
            prior.mainThreadId === null
              ? member.threadId === group.mainThreadId && member.groupId === group.id
              : member.threadId === prior.mainThreadId && member.previousGroupId === group.id
          )) return false;
        } else if (group.revision !== prior.revision) return false;
      }
      counts.set(group.id, { members: prior?.memberCount ?? 0, active: prior?.activeMemberCount ?? 0 });
    }
    for (const membership of change.memberships) {
      const prior = projection.get("threads", membership.threadId);
      if (!prior || prior.groupId !== membership.previousGroupId ||
          prior.groupAssignmentRevision + 1 !== membership.groupAssignmentRevision ||
          (prior.inventoryState === "archived") !== membership.archived) return false;
      if ((prior.groupId === null || membership.groupId === null) && projection.get("forkOrigins", prior.id)) {
        const workspace = projection.get("workspaces", prior.workspaceId)!;
        if (hub.forkSelectionSaturated.get(workspace.environmentId)) return false;
      }
      const active = prior.inventoryState === "archived" ? 0 : 1;
      if (prior.groupId !== null) {
        const source = counts.get(prior.groupId)!;
        source.members--;
        source.active -= active;
      }
      if (membership.groupId !== null) {
        const destination = counts.get(membership.groupId)!;
        destination.members++;
        destination.active += active;
      }
    }
    // Inventory changes publish separately. Every total must be explained by
    // these moves against the installed projection.
    return change.groups.every(group => {
      const expected = counts.get(group.id)!;
      return expected.members === group.memberCount && expected.active === group.activeMemberCount;
    });
  }

  async publishEnvironmentChange(
    scope: RequestScope,
    environmentId: string,
  ): Promise<void> {
    this.snapshots.inventory.getEnvironment(scope, environmentId);
    await this.publishAuthoritativeReplacement(scope);
  }
  handoffEnvironmentChange(scope: RequestScope, environmentId: string): void {
    const hub = this.hubs.peek(scope);
    void this.publishEnvironmentChange(scope, environmentId).catch((error) => {
      if (hub) this.#failed(scope, error, hub);
    });
  }
  handoffThreadChange(scope: RequestScope, threadId: string): void {
    const hub = this.hubs.peek(scope);
    void this.publishThreadChange(scope, threadId).catch((error) => {
      if (hub) this.#failed(scope, error, hub);
    });
  }

  publishAccountUsagesChange(scope: RequestScope): Promise<void> {
    return this.#change(scope, { kind: "account_usages", id: "account_usages" });
  }

  /** Admit committed bulk structural facts before any per-thread runtime waits. */
  handoffStructuralThreadChanges(
    scope: RequestScope,
    ids: readonly string[],
  ): void {
    const hub = this.hubs.peek(scope);
    if (!hub || this.#closing) return;
    try {
      if (hub.state !== "ready" || hub.pendingReplacement) {
        this.handoffAuthoritativeReplacement(scope);
        return;
      }
      const changed: ApplicationThreadDurableSummary[] = [];
      for (let offset = 0; offset < ids.length; offset += 100)
        changed.push(
          ...this.snapshots.summaries.listByIds(
            scope,
            ids.slice(offset, offset + 100),
          ),
        );
      const byId = new Map(changed.map((thread) => [thread.id, thread]));
      if (
        ids.some((id) =>
          this.#structuralChange(scope, hub, id, byId.get(id) ?? null),
        )
      ) {
        this.handoffAuthoritativeReplacement(scope);
      }
    } catch (error) {
      this.#failed(scope, error, hub);
    }
  }
  #structuralChange(
    scope: RequestScope,
    hub: ApplicationEventHub,
    id: string,
    thread: ApplicationThreadDurableSummary | null,
  ): boolean {
    const prior = hub.projection!.get("threads", id);
    const structure = this.snapshots.summaries.structure(scope, id);
    const groupedCrossing =
      prior &&
      thread &&
      (prior.groupId !== null || thread.groupId !== null) &&
      (prior.groupId !== thread.groupId ||
        (prior.inventoryState === "archived") !==
          (thread.inventoryState === "archived"));
    const moved = prior && thread && prior.workspaceId !== thread.workspaceId;
    const saturated =
      structure && hub.forkSelectionSaturated.get(structure.environmentId);
    const selectionChanged =
      saturated &&
      structure &&
      (structure.isFork || structure.isForkSource) &&
      prior &&
      thread &&
      (prior.pinned !== thread.pinned ||
        prior.groupId !== thread.groupId ||
        prior.inventoryState !== thread.inventoryState);
    return Boolean(
      groupedCrossing ||
        moved ||
        selectionChanged ||
        // A grouped draft also changed group totals and potentially the caller.
        (!prior && (structure?.isFork || thread?.groupId != null)) ||
        (!thread && hub.projection!.referencesThread(id)),
    );
  }

  async publishThreadChange(
    scope: RequestScope,
    id: string,
    options?: { readonly forcePublication?: boolean },
  ): Promise<void> {
    await this.#change(scope, {
      kind: "thread",
      id,
      forcePublication: options?.forcePublication === true,
    });
  }
  async #publishThreadChange(
    scope: RequestScope,
    hub: ApplicationEventHub,
    id: string,
    forcePublication: boolean,
  ): Promise<void | "retry"> {
    const durable = this.snapshots.summaries.listByIds(scope, [id])[0];
    const prior = hub.projection!.get("threads", id);
    let thread: NormalizedApplicationThreadSummary | null = null;
    if (durable) {
      const terminals = this.snapshots.terminalSummaries
        .summariesByThread(scope, [id])
        .get(id) ?? { runningCount: 0, retainedCount: 0 };
      const loaded = await this.snapshots.runtimes.captureLoadedState(
        scope,
        id,
        { presentation: true },
      );
      if (!this.#readyToPublish(scope, hub)) return "retry";
      thread = presentApplicationThread(durable, terminals, loaded, this.snapshots.inventory.currentInventoryTurn?.(scope, id));
    }
    if (this.#structuralChange(scope, hub, id, thread)) {
      hub.requestedEpoch++;
      void this.#requestCapture(scope, hub, false).catch((error) =>
        this.#failed(scope, error, hub),
      );
      return;
    }
    if (!forcePublication && isDeepStrictEqual(prior ?? null, thread))
      return;
    hub.publish(
      thread
        ? {
            type: "thread_upsert",
            generation: hub.generation,
            thread,
          }
        : {
            type: "thread_remove",
            generation: hub.generation,
            threadId: id,
          },
    );
    if (!this.#readyToPublish(scope, hub)) return "retry";
    if (!prior && thread)
      for (const record of this.snapshots.tasks.listAssociatedByThread(
        scope,
        id,
      )) {
        if (!this.#readyToPublish(scope, hub)) return "retry";
        this.#publishTask(
          hub,
          record.id,
          this.#visibleTask(scope, record) ? presentAssociatedTask(record) : null,
        );
      }
  }
  async publishTaskChange(scope: RequestScope, id: string): Promise<void> {
    await this.#change(scope, { kind: "task", id });
  }
  #publishTaskChange(
    scope: RequestScope,
    hub: ApplicationEventHub,
    id: string,
  ): void {
    const record = this.snapshots.tasks.findAssociated(scope, id);
    this.#publishTask(
      hub,
      id,
      record && this.#visibleTask(scope, record)
        ? presentAssociatedTask(record)
        : null,
    );
  }
  #visibleTask(scope: RequestScope, record: AssociatedTaskRecord): boolean {
    const inventory = this.snapshots.inventory;
    return taskVisible(
      record,
      (projectId) => !inventory.isProjectRemoved(scope, projectId),
      (workspaceId) => !inventory.isWorkspaceRemoved(scope, workspaceId),
    );
  }
  async publishAutomationChange(scope:RequestScope,input:{automationId:string;threadId:string;revision:number;runsRevision:number;deleted:boolean}):Promise<void> {
    await this.#change(scope,{kind:"automation",id:input.automationId,threadId:input.threadId,revision:input.revision,runsRevision:input.runsRevision,deleted:input.deleted});
  }

  async publishWorkpadChange(
    scope: RequestScope,
    workpadId: string,
    revision: number,
    change: "document" | "draft",
  ): Promise<void> {
    await this.#change(scope, {
      kind: "workpad",
      id: workpadId,
      revision,
      change,
    });
  }
  #publishTask(
    hub: ApplicationEventHub,
    id: string,
    task: AssociatedTask | null,
  ): void {
    if (isDeepStrictEqual(hub.projection!.get("tasks", id) ?? null, task))
      return;
    hub.publish(
      task
        ? { type: "task_upsert", generation: hub.generation, task }
        : { type: "task_remove", generation: hub.generation, taskId: id },
    );
  }
  async #change(scope: RequestScope, hint: ApplicationChange): Promise<void> {
    if (this.#closing)
      throw new Error("application_snapshot_publication_boundary_closed");
    const hub = this.hubs.peek(scope);
    if (!hub) return;
    this.#register(hub);
    const key = changeKey(hint);
    let waiting = this.#waitingChanges.get(hub);
    const existing = waiting?.get(key);
    if (existing) {
      // Hints admitted after a durable read starts need one more reread. They
      // cannot be merged into the already captured row and silently discarded.
      if (existing.reading) existing.next = mergeChange(existing.next, hint);
      else existing.hint = mergeChange(existing.hint, hint);
      return;
    }
    let work: Promise<void>;
    if (hub.state !== "ready" || hub.pendingReplacement) {
      if (!waiting) this.#waitingChanges.set(hub, (waiting = new Map()));
      const entry: WaitingChange = { hint, reading: false };
      waiting.set(key, entry);
      work = this.#drainChange(scope, hub, key, entry);
    } else {
      // Preserve ordinary ready-stream forced publications and workpad events.
      work = this.#applyChange(scope, hub, () =>
        this.#dispatchChange(scope, hub, hint),
      );
    }
    this.#changes.add(work);
    void work.then(
      () => {
        this.#changes.delete(work);
      },
      (error) => {
        this.#changes.delete(work);
        this.#failed(scope, error, hub);
      },
    );
  }
  async #dispatchChange(
    scope: RequestScope,
    hub: ApplicationEventHub,
    hint: ApplicationChange,
  ): Promise<void | "retry"> {
    switch (hint.kind) {
      case "account_usages":
        hub.publish({
          type: "account_usages_changed", generation: hub.generation,
          accountUsages: this.snapshots.accountUsages.read(scope)
            .filter(usage => hub.projection!.get("environments", usage.executionEnvironmentId) !== undefined),
        });
        return;
      case "thread":
        return this.#publishThreadChange(
          scope,
          hub,
          hint.id,
          hint.forcePublication,
        );
      case "task":
        return this.#publishTaskChange(scope, hub, hint.id);
      case "automation":
        hub.publish({type:"automation_changed",generation:hub.generation,automationId:hint.id,threadId:hint.threadId,
          revision:hint.revision,runsRevision:hint.runsRevision,deleted:hint.deleted});
        return;
      case "workpad":
        hub.publish({
          type: "workpad_changed",
          generation: hub.generation,
          workpadId: hint.id,
          revision: hint.revision,
          change: hint.change,
        });
        return;
    }
  }
  async #drainChange(
    scope: RequestScope,
    hub: ApplicationEventHub,
    key: string,
    entry: WaitingChange,
  ): Promise<void> {
    try {
      while (this.hubs.owns(scope, hub)) {
        await this.#applyChange(scope, hub, async () => {
          entry.reading = true;
          const result = await this.#dispatchChange(scope, hub, entry.hint);
          if (result === "retry") {
            if (entry.next) entry.hint = mergeChange(entry.hint, entry.next);
            entry.next = undefined;
            entry.reading = false;
          }
          return result;
        });
        if (!entry.next) return;
        entry.hint = entry.next;
        entry.next = undefined;
        entry.reading = false;
      }
    } finally {
      const waiting = this.#waitingChanges.get(hub);
      if (waiting?.get(key) === entry) waiting.delete(key);
      if (waiting?.size === 0) this.#waitingChanges.delete(hub);
    }
  }
  async #applyChange(
    scope: RequestScope,
    hub: ApplicationEventHub,
    change: (hub: ApplicationEventHub) => Promise<void | "retry">,
  ): Promise<void> {
    while (this.hubs.owns(scope, hub)) {
      if (hub.state !== "ready" || hub.pendingReplacement) {
        if (!hub.subscriberCount) {
          if (hub.state !== "unseeded") this.hubs.retire(scope, hub);
          return;
        }
        if (!hub.pendingReplacement) hub.requestedEpoch++;
        // Ordinary changes join the admitted baseline outside the lane. They
        // do not dirty its capture epoch: reread/fold them after installation,
        // even when publications arrive continuously throughout the capture.
        await this.#requestCapture(scope, hub, false);
      }
      const retry = await this.#serialize(scope, async () => {
        if (!this.hubs.owns(scope, hub)) return;
        if (hub.state !== "ready" || hub.pendingReplacement) return "retry";
        try {
          const result = await change(hub);
          if (
            this.hubs.owns(scope, hub) &&
            hub.subscriberCount &&
            hub.state === "ready" &&
            !hub.pendingReplacement &&
            hub.projection?.auditDue()
          )
            hub.currentCheckpoint();
          this.#scheduleAudit(scope, hub);
          return result;
        } catch (error) {
          this.#failed(scope, error, hub);
        }
      });
      if (retry !== "retry") return;
    }
  }
  #failed(
    scope: RequestScope,
    error: unknown,
    expected?: ApplicationEventHub,
  ): void {
    const hub = this.hubs.peek(scope);
    if (
      !hub ||
      (expected && hub !== expected) ||
      this.#closing ||
      hub.state === "closed"
    )
      return;
    hub.invalidate(
      error instanceof Error ? error.message : "application_publication_failed",
    );
    hub.requestedEpoch++;
    if (!hub.subscriberCount) {
      this.hubs.retire(scope, hub);
      return;
    }
    void this.#requestCapture(scope, hub, true).catch(() => {
      this.hubs.retire(scope, hub);
    });
  }
  #requestCapture(
    scope: RequestScope,
    hub: ApplicationEventHub,
    recovery: boolean,
  ): Promise<PublishedApplicationSnapshot> {
    if (this.#closing)
      return Promise.reject(
        new Error("application_snapshot_publication_boundary_closed"),
      );
    this.#register(hub);
    if (hub.state === "unseeded") hub.beginCapture();
    else if (recovery && hub.state === "ready")
      hub.invalidate("application_client_recovery");
    let op = this.#captures.get(hub);
    if (!op) {
      op = {
        waiters: new Set(),
        running: false,
        done: Promise.resolve(),
        recovery: false,
      };
      this.#captures.set(hub, op);
    }
    op.recovery ||= recovery;
    const operation = op;
    const promise = new Promise<PublishedApplicationSnapshot>(
      (resolve, reject) =>
        operation.waiters.add({ epoch: hub.requestedEpoch, resolve, reject }),
    );
    if (!op.running) {
      op.running = true;
      operation.done = Promise.resolve().then(async () => {
        try {
          while (operation.waiters.size) {
            this.#assertOwned(scope, hub);
            if (!hub.subscriberCount)
              throw new Error("application_projection_unobserved");
            const result = await this.#serialize(scope, async () => {
              this.#assertOwned(scope, hub);
              if (!hub.subscriberCount)
                throw new Error("application_projection_unobserved");
              // Decide at admission: a forced request may have arrived while
              // this turn waited behind an ordinary publication. Delay outside
              // the lane, without consuming a backoff step before capture starts.
              if (operation.recovery) {
                const spacing = Math.min(
                  30_000,
                  Math.max(1_000, hub.recoverySpacing * 2),
                );
                const delay = hub.lastCaptureAt + spacing - performance.now();
                if (delay > 0) return { delay };
                hub.recoverySpacing = spacing;
              }
              operation.recovery = false;
              const epoch = hub.requestedEpoch;
              hub.beginCapture();
              hub.lastCaptureAt = performance.now();
              const snapshot = await this.snapshots.capture(scope);
              this.#assertOwned(scope, hub);
              if (!hub.subscriberCount)
                throw new Error("application_projection_unobserved");
              hub.forkSelectionSaturated.clear();
              const metadata = this.snapshots.captureMetadata.get(snapshot);
              if (!metadata)
                throw new Error("application_capture_metadata_missing");
              for (const [id, saturated] of metadata)
                hub.forkSelectionSaturated.set(id, saturated);
              hub.coveredEpoch = epoch;
              const envelope = hub.publish({
                type: "snapshot",
                generation: hub.generation,
                snapshot,
              });
              if (envelope.event.type !== "snapshot")
                throw new Error("application_snapshot_publication_invalid");
              this.#scheduleAudit(scope, hub);
              return {
                epoch,
                value: {
                  envelope:
                    envelope as PublishedApplicationSnapshot["envelope"],
                  snapshot,
                },
              };
            });
            if ("delay" in result) {
              this.#assertOwned(scope, hub);
              if (this.#closing)
                throw new Error(
                  "application_snapshot_publication_boundary_closed",
                );
              await new Promise<void>((resolve) => {
                operation.cancelDelay = resolve;
                operation.timer = setTimeout(resolve, result.delay);
              });
              operation.timer = undefined;
              operation.cancelDelay = undefined;
              continue;
            }
            for (const waiter of [...operation.waiters])
              if (waiter.epoch <= result.epoch) {
                operation.waiters.delete(waiter);
                waiter.resolve(result.value);
              }
          }
        } catch (error) {
          for (const waiter of operation.waiters) waiter.reject(error);
          operation.waiters.clear();
          this.hubs.retire(scope, hub);
        } finally {
          operation.running = false;
          if (this.#captures.get(hub) === operation) this.#captures.delete(hub);
        }
      });
    }
    return promise;
  }
  #register(hub: ApplicationEventHub): void {
    if (this.#registered.has(hub)) return;
    this.#registered.add(hub);
    hub.onClose(() => {
      this.#waitingChanges.delete(hub);
      const timer = this.#audits.get(hub);
      if (timer) clearTimeout(timer);
      this.#audits.delete(hub);
      const op = this.#captures.get(hub);
      if (op) {
        if (op.timer) clearTimeout(op.timer);
        op.cancelDelay?.();
        for (const waiter of op.waiters)
          waiter.reject(new Error("application_projection_closed"));
        op.waiters.clear();
      }
    });
  }
  #scheduleAudit(scope: RequestScope, hub: ApplicationEventHub): void {
    const old = this.#audits.get(hub);
    if (old) clearTimeout(old);
    this.#audits.delete(hub);
    if (
      this.#closing ||
      !this.hubs.owns(scope, hub) ||
      !hub.subscriberCount ||
      hub.state !== "ready"
    )
      return;
    const deadline = hub.projection?.auditDeadline;
    if (deadline === undefined) return;
    const delay = hub.projection!.auditDue()
      ? 0
      : Math.max(0, deadline - performance.now());
    const timer = setTimeout(() => {
      this.#audits.delete(hub);
      void this.#audit(scope, hub).catch((error) =>
        this.#failed(scope, error, hub),
      );
    }, delay);
    timer.unref();
    this.#audits.set(hub, timer);
  }
  async #audit(scope: RequestScope, hub: ApplicationEventHub): Promise<void> {
    await this.#serialize(scope, async () => {
      if (
        !this.hubs.owns(scope, hub) ||
        !hub.subscriberCount ||
        hub.state !== "ready" ||
        hub.pendingReplacement
      )
        return;
      try {
        hub.currentCheckpoint();
      } catch (error) {
        this.#failed(scope, error, hub);
      }
    });
  }
  #assertOwned(scope: RequestScope, hub: ApplicationEventHub): void {
    if (!this.hubs.owns(scope, hub))
      throw new Error("application_projection_closed");
  }
  #readyToPublish(scope: RequestScope, hub: ApplicationEventHub): boolean {
    this.#assertOwned(scope, hub);
    // A replacement admitted across an await or synchronous subscriber callback
    // is joined outside this turn, then the change is reread and deduplicated.
    if (hub.pendingReplacement) return false;
    if (hub.state !== "ready")
      throw new Error("application_projection_not_ready");
    return true;
  }
  async #serialize<T>(
    scope: RequestScope,
    publication: () => Promise<T>,
  ): Promise<T> {
    const key = applicationScopeKey(scope);
    const predecessor = this.#tails.get(key) ?? Promise.resolve();
    const result = predecessor.catch(() => {}).then(publication);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.#tails.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}

/**
 * Adapts committed thread-change notifications to the shared authoritative
 * application-snapshot publication boundary.
 */
export class ApplicationThreadChangePublisher {
  constructor(readonly publications: ApplicationSnapshotPublicationBoundary) {}

  async publish(
    scope: RequestScope,
    applicationThreadId: string,
  ): Promise<void> {
    await this.publications.publishThreadChange(scope, applicationThreadId);
  }
}
