import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationEventHub } from "../../src/server/events/application-event-hub.js";
import { ApplicationProjection } from "../../src/server/events/application-projection.js";
import { NormalizedApplicationStore } from "../../src/client/stores/NormalizedApplicationStore.js";
import {
  normalizedApplicationSnapshotSchema,
  type NormalizedApplicationEvent,
  type NormalizedApplicationSnapshot as Snapshot,
  type NormalizedApplicationThreadSummary as Thread,
} from "../../src/shared/protocol/application.js";
import type { AssociatedTask } from "../../src/shared/protocol/tasks.js";
import { MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES } from "../../src/shared/protocol/payload.js";

type Delta = Exclude<NormalizedApplicationEvent, { type: "snapshot" }>;
const generation = "00000000-0000-4000-8000-000000000001";
const workspaceId = "00000000-0000-4000-8000-000000000002";
const threadId = "00000000-0000-4000-8000-000000000003";
const projectId = "00000000-0000-4000-8000-000000000901";
const otherProjectId = "00000000-0000-4000-8000-000000000902";
const now = "2026-09-18T00:00:00.000Z";
const uuid = (index: number) =>
  `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const bytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

function thread(patch: Partial<Thread> = {}): Thread {
  return {
    id: threadId,
    workspaceId,
    targetId: "target",
    title: { text: "Thread" },
    backend: { label: { text: "Pi" }, brand: "pi" },
    backingState: "bound",
    inventoryState: "active",
    inventoryRevision: 0,
    pinned: false,
    pinRevision: 0,
    preferredWorktree: null,
    preferredWorktreeRevision: 0,
    bookmarkRevision: 0,
    turnBookmarkCount: 0,
    nonArchivedWorkpadCount: 0,
    groupId: null,
    groupAssignmentRevision: 0,
    threadRevision: 0,
    runState: "idle",
    terminalSummary: { runningCount: 0, retainedCount: 0 },
    queuedInputCount: 0,
    stashedPromptCount: 0,
    pendingQuestionCount: 0,
    available: true,
    lastActivityAt: now,
    stateChangedAt: now,
    automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
    attention: {
      wake: null,
      automationContext: null,
      unseenCompletion: null,
      queueFailure: false,
    },
    ...patch,
  };
}
function task(index = 1, patch: Partial<AssociatedTask> = {}): AssociatedTask {
  return {
    id: uuid(index),
    scope: { kind: "global" },
    associatedProjectId: null,
    title: "Task",
    details: "",
    pinned: false,
    backlog: false,
    files: [],
    completedAt: null,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    ...patch,
  };
}
function snapshot(): Snapshot {
  return {
    environments: [
      {
        id: "environment",
        kind: "local",
        label: { text: "Local" },
        available: true,
        directoryBrowsing: "available",
      },
    ],
    projects: [{ id: projectId, name: "Project", revision: 0 }],
    workspaces: [
      {
        id: workspaceId,
        environmentId: "environment",
        projectId,
        label: { text: "Workspace" },
        displayPath: { text: "/workspace" },
        available: true,
      },
    ],
    threads: [thread()],
    groups: [],
    forkOrigins: [],
    lineagePlacements: [],
    lineageFamilies: [],
    executionTargets: [
      {
        backendInstanceId: "backend-1",
        id: "target",
        environmentId: "environment",
        label: { text: "Local" },
        backend: { label: { text: "Pi" }, brand: "pi" },
        workspaceExecution: { kind: "direct_only" },
        available: true,
      },
    ],
    advisories: [],
    accountUsages: [],
    defaultNewThreadTargetId: "target",
    tasks: [],
  };
}
function update(projection: ApplicationProjection, value: Thread): void {
  projection.prepare({
    type: "thread_upsert",
    generation,
    thread: value,
  })();
}
function envelope(sequence: number, event: NormalizedApplicationEvent) {
  return {
    eventId: `${generation}.${sequence}`,
    applicationGeneration: generation,
    event,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("indexed application projection", () => {
  it("retains the helper unread setting when materializing a snapshot", () => {
    const seed = { ...snapshot(), showDelegatedUnread: true as const };
    expect(new ApplicationProjection(seed).materialize()).toEqual(seed);
  });

  it("publishes group creation and reassignment as one replayable, client-equivalent update", () => {
    const seed = snapshot();
    const oldGroup = { id: uuid(5), name: "Zürich", revision: 2, mainThreadId: threadId, memberCount: 1, activeMemberCount: 1 };
    const newGroup = { id: uuid(6), name: "Amsterdam 😀", revision: 0, mainThreadId: threadId, memberCount: 2, activeMemberCount: 1 };
    const secondThread = thread({ id: uuid(7), inventoryState: "archived" });
    seed.threads = [thread({ groupId: oldGroup.id, groupAssignmentRevision: 2, runState: "running" }), secondThread];
    seed.groups = [oldGroup];
    const hub = new ApplicationEventHub();
    const baseline = hub.publish({ type: "snapshot", generation: hub.generation, snapshot: seed });
    const groups = [{ ...oldGroup, mainThreadId: null, revision: 3, memberCount: 0, activeMemberCount: 0 }, newGroup];
    const memberships = [
      { threadId, groupId: newGroup.id, groupAssignmentRevision: 3 },
      { threadId: secondThread.id, groupId: newGroup.id, groupAssignmentRevision: 1 },
    ];
    const changed = hub.publish({ type: "thread_groups_changed", generation: hub.generation, groups, memberships });
    expect(hub.canReplay(baseline.eventId)).toBe(true);
    const subscriber = hub.subscribe(() => {}, baseline.eventId);
    try {
      expect(subscriber.replay).toEqual([changed]);
      const client = new NormalizedApplicationStore();
      client.apply(baseline);
      expect(client.apply(subscriber.replay[0]!)).toEqual({ kind: "applied" });
      const expected = {
        ...seed,
        groups: [newGroup, groups[0]],
        threads: seed.threads.map((value, index) => ({
          ...value, groupId: newGroup.id, groupAssignmentRevision: memberships[index]!.groupAssignmentRevision,
        })),
      };
      const checkpoint = hub.currentCheckpoint()!;
      expect(checkpoint.eventId).toBe(changed.eventId);
      expect(checkpoint.event.snapshot).toEqual(expected);
      expect(client.state.snapshot).toEqual(expected);
      expect(hub.projection!.serializedBytes).toBe(bytes(expected));
    } finally {
      subscriber.close();
      hub.close();
    }
  });

  it("rejects an entire group update if any membership or group conflicts with its base", () => {
    const seed = snapshot();
    const original = { id: uuid(5), name: "Original", revision: 2, mainThreadId: threadId, memberCount: 1, activeMemberCount: 1 };
    seed.groups = [original];
    seed.threads = [thread({ groupId: original.id, groupAssignmentRevision: 3 })];
    const projection = new ApplicationProjection(seed);
    const group = { ...original, id: uuid(6), name: "New" };
    const membership = { threadId, groupId: group.id, groupAssignmentRevision: 4 };
    const event = { type: "thread_groups_changed" as const, generation, groups: [group], memberships: [membership] };
    const stale = projection.prepare(event);
    for (const invalid of [
      { ...event, memberships: [membership, { ...membership, threadId: uuid(8) }] },
      { ...event, memberships: [{ ...membership, groupId: uuid(9) }] },
      { ...event, memberships: [{ ...membership, groupAssignmentRevision: 2 }] },
      { ...event, memberships: [{ ...membership, groupAssignmentRevision: 3 }] },
      { ...event, groups: [group, { ...original, revision: 1 }] },
      { ...event, groups: [group, { ...original, name: "Unexpected rename" }] },
      { ...event, groups: [group, { ...original, mainThreadId: uuid(8) }] },
    ]) {
      expect(() => projection.prepare(invalid)).toThrow();
      expect(projection.materialize()).toEqual(seed);
    }
    update(projection, thread({ ...seed.threads[0], runState: "running" }));
    expect(() => stale()).toThrow("application_projection_prepared_update_stale");
    expect(projection.get("groups", group.id)).toBeUndefined();
  });

  it("replaces quota observations atomically with exact client/checkpoint bytes and environment references", () => {
    const seed = snapshot();
    const projection = new ApplicationProjection(seed);
    const client = new NormalizedApplicationStore();
    client.apply(envelope(1, { type: "snapshot", generation, snapshot: seed }));
    const usage = {
      backendInstanceId: "backend-1", executionEnvironmentId: "environment", capturedAt: 1_000,
      accountId: "account-😀", plan: "Pro", includedUsageAllowed: false,
      windows: [{ scope: { kind: "account" as const }, remainingPercent: 0, durationMinutes: 10_080, resetsAt: 2_000 }],
    };
    let sequence = 2;
    for (const accountUsages of [[usage], [{ ...usage, accountId: null, plan: null }], []]) {
      const event: Delta = { type: "account_usages_changed", generation, accountUsages };
      projection.prepare(event)();
      expect(client.apply(envelope(sequence++, event))).toEqual({ kind: "applied" });
      const expected = { ...seed, accountUsages };
      expect(projection.materialize()).toEqual(expected);
      expect(client.state.snapshot).toEqual(expected);
      expect(projection.serializedBytes).toBe(bytes(expected));
    }
    const invalid: Delta = { type: "account_usages_changed", generation, accountUsages: [{ ...usage, executionEnvironmentId: "missing" }] };
    expect(() => projection.prepare(invalid)).toThrow("application_inventory_reference_invalid");
    expect(client.apply(envelope(sequence, invalid)).kind).toBe("resnapshot_required");
    expect(projection.materialize().accountUsages).toEqual([]);
  });

  it("prevents removing an environment with a retained quota observation", () => {
    const seed = snapshot();
    const environment = { ...seed.environments[0]!, id: "usage-only-host" };
    const projection = new ApplicationProjection({ ...seed, environments: [...seed.environments, environment], accountUsages: [{
      backendInstanceId: "backend", executionEnvironmentId: environment.id, capturedAt: 1_000,
      accountId: null, plan: null, includedUsageAllowed: null,
      windows: [{ scope: { kind: "account" as const }, remainingPercent: 50, durationMinutes: null, resetsAt: null }],
    }] });
    projection.prepare({ type: "environment_upsert", generation, environment: { ...environment, available: false } })();
    expect(() => projection.prepare({ type: "environment_remove", generation, environmentId: environment.id })).toThrow("application_inventory_reference_invalid");
    projection.prepare({ type: "account_usages_changed", generation, accountUsages: [] })();
    projection.prepare({ type: "environment_remove", generation, environmentId: environment.id })();
    expect(projection.materialize().environments).toEqual(seed.environments);
  });
  it("folds every incremental kind with client-equivalent ordering and exact UTF-8 bytes", () => {
    const seed = snapshot();
    const projection = new ApplicationProjection(seed);
    const client = new NormalizedApplicationStore();
    client.apply(envelope(1, { type: "snapshot", generation, snapshot: seed }));
    const environment = {
      ...seed.environments[0]!,
      id: "other",
      label: { text: "東京 😀" },
    };
    const workspace = {
      ...seed.workspaces[0]!,
      id: uuid(90),
      environmentId: "other",
    };
    const other = thread({
      id: uuid(91),
      title: { text: 'Line\n"quoted" 😀' },
    });
    const changes: Delta[] = [
      { type: "environment_upsert", generation, environment },
      {
        type: "environment_upsert",
        generation,
        environment: { ...environment, available: false },
      },
      { type: "workspace_upsert", generation, workspace },
      {
        type: "workspace_upsert",
        generation,
        workspace: { ...workspace, label: { text: "Édité" } },
      },
      {
        type: "thread_upsert",
        generation,
        thread: other,
      },
      {
        type: "thread_upsert",
        generation,
        thread: { ...other, threadRevision: 1 },
      },
      {
        type: "task_upsert",
        generation,
        task: task(1, { details: '😀\n"\t' }),
      },
      { type: "task_upsert", generation, task: task(2) },
      {
        type: "task_upsert",
        generation,
        task: task(1, { revision: 1, title: "Updated" }),
      },
      {
        type: "thread_upsert",
        generation,
        thread: thread({ threadRevision: 100 }),
      },
      {
        type: "workpad_changed",
        generation,
        workpadId: "workpad",
        revision: 2,
        change: "document",
      },
      { type: "task_remove", generation, taskId: uuid(1) },
      { type: "task_remove", generation, taskId: uuid(2) },
      { type: "task_remove", generation, taskId: uuid(2) },
      {
        type: "thread_remove",
        generation,
        threadId: other.id,
      },
      { type: "workspace_remove", generation, workspaceId: workspace.id },
      { type: "environment_remove", generation, environmentId: environment.id },
    ];
    for (const [index, event] of changes.entries()) {
      projection.prepare(event)();
      expect(client.apply(envelope(index + 2, event))).toEqual({
        kind: "applied",
      });
      const current = projection.materialize();
      expect(current).toEqual(client.state.snapshot);
      expect(projection.serializedBytes).toBe(bytes(current));
    }
  });

  it("never changes installed state during preparation and rejects reused or stale commits", () => {
    const projection = new ApplicationProjection(snapshot());
    const original = projection.materialize();
    const first = projection.prepare({
      type: "thread_upsert",
      generation,
      thread: thread({ threadRevision: 2 }),
    });
    const stale = projection.prepare({
      type: "thread_upsert",
      generation,
      thread: thread({ threadRevision: 3 }),
    });
    expect(projection.materialize()).toEqual(original);
    first();
    expect(() => first()).toThrow(
      "application_projection_prepared_update_stale",
    );
    expect(() => stale()).toThrow(
      "application_projection_prepared_update_stale",
    );
    expect(projection.get("threads", threadId)!.threadRevision).toBe(2);
  });

  it("owns immutable copies of seeds, deltas, lookups and checkpoints", () => {
    const seed = snapshot();
    const projection = new ApplicationProjection(seed);
    seed.threads[0]!.title.text = "Mutated seed";
    const value = thread({ title: { text: "New" }, threadRevision: 2 });
    const event: Delta = {
      type: "thread_upsert",
      generation,
      thread: value,
    };
    const commit = projection.prepare(event);
    value.title.text = "Mutated event";
    event.thread.threadRevision = 9;
    commit();
    expect(projection.get("threads", threadId)!.title.text).toBe("New");
    expect(projection.get("threads", threadId)!.threadRevision).toBe(2);
    expect(() => {
      projection.get("threads", threadId)!.title.text = "Mutation";
    }).toThrow();
    expect(() => {
      projection.get("threads", threadId)!.threadRevision = 3;
    }).toThrow();
    const checkpoint = projection.materialize();
    expect(() => checkpoint.threads.push(thread())).toThrow();
    update(projection, thread({ title: { text: "Later" }, threadRevision: 3 }));
    expect(checkpoint.threads[0]!.title.text).toBe("New");
  });

  it("validates deltas and rejects dangling references without consuming state", () => {
    const projection = new ApplicationProjection(snapshot());
    const original = projection.materialize();
    const invalid: unknown[] = [
      { type: "unknown", generation },
      {
        type: "thread_upsert",
        generation,
        thread: thread({ threadRevision: -1 }),
      },
      { type: "environment_remove", generation, environmentId: "environment" },
      { type: "workspace_remove", generation, workspaceId },
      {
        type: "thread_upsert",
        generation,
        thread: thread({ workspaceId: "missing" }),
      },
      {
        type: "thread_upsert",
        generation,
        thread: thread({ targetId: "missing" }),
      },
      {
        type: "thread_upsert",
        generation,
        thread: thread({ groupId: uuid(200) }),
      },
      {
        type: "thread_upsert",
        generation,
        thread: thread({
          backend: { brand: "codex", label: { text: "Codex" } },
        }),
      },
      {
        type: "task_upsert",
        generation,
        task: task(1, {
          scope: { kind: "project", projectId: uuid(99) },
          associatedProjectId: uuid(99),
        }),
      },
    ];
    for (const event of invalid) {
      expect(() => projection.prepare(event as Delta)).toThrow();
      expect(projection.materialize()).toEqual(original);
    }
  });

  it.each([
    "inventoryRevision",
    "pinRevision",
    "preferredWorktreeRevision",
    "groupAssignmentRevision",
    "threadRevision",
    "bookmarkRevision",
  ] as const)("rejects regressing %s", (field) => {
    const seed = snapshot();
    seed.threads[0]![field] = 2;
    const projection = new ApplicationProjection(seed);
    expect(() => update(projection, thread({ [field]: 1 }))).toThrow(
      "application_thread_revision_regressed",
    );
  });

  it("rejects regressing Task revisions and mismatched thread associations", () => {
    const seed = snapshot();
    seed.tasks = [task(1, { revision: 2 })];
    seed.projects.push({ id: otherProjectId, name: "Other", revision: 0 });
    seed.workspaces.push({
      ...seed.workspaces[0]!,
      id: uuid(2),
      projectId: otherProjectId,
    });
    const projection = new ApplicationProjection(seed);
    expect(() =>
      projection.prepare({
        type: "task_upsert",
        generation,
        task: task(1, { revision: 1 }),
      }),
    ).toThrow("application_task_revision_regressed");
    expect(() =>
      projection.prepare({
        type: "task_upsert",
        generation,
        task: task(2, {
          scope: { kind: "thread", threadId },
          associatedProjectId: otherProjectId,
        }),
      }),
    ).toThrow("application_inventory_reference_invalid");
    projection.prepare({
      type: "task_upsert",
      generation,
      task: task(2, {
        scope: { kind: "thread", threadId },
        associatedProjectId: projectId,
      }),
    })();
    expect(() => update(projection, thread({ workspaceId: uuid(2) }))).toThrow(
      "application_inventory_reference_invalid",
    );
  });

  it("allows Tasks to outlive omitted threads but rejects lineage orphaning", () => {
    const seed = snapshot();
    seed.tasks = Array.from({ length: 100 }, (_, index) =>
      task(index, {
        scope: { kind: "thread", threadId },
        associatedProjectId: projectId,
      }),
    );
    const projection = new ApplicationProjection(seed);
    expect(projection.referencesThread(threadId)).toBe(false);
    projection.prepare({
      type: "thread_remove",
      generation,
      threadId,
    })();
    expect(projection.materialize().tasks).toHaveLength(100);
    seed.threads.push(thread({ id: uuid(500) }));
    seed.forkOrigins = [
      {
        childThreadId: uuid(500),
        sourceThreadId: threadId,
        sourceTurnId: null,
        sourceTurnCompletedAt: null,
        boundaryKind: "completed_turn_inclusive",
        originKind: "user_fork",
        initiatingAgentThreadId: null,
        initiatingToolClientId: null,
        branchMethod: "provider_native",
        createdAt: now,
      },
    ];
    seed.lineagePlacements = [
      {
        childThreadId: uuid(500),
        mode: "nested_under_source",
        revision: 0,
        updatedAt: now,
      },
    ];
    seed.lineageFamilies = [{ sourceThreadId: threadId, descendantCount: 1 }];
    const lineage = new ApplicationProjection(seed);
    expect(lineage.referencesThread(threadId)).toBe(true);
    expect(lineage.referencesThread(uuid(500))).toBe(true);
    expect(() =>
      lineage.prepare({
        type: "thread_remove",
        generation,
        threadId,
      }),
    ).toThrow("application_inventory_reference_invalid");
    expect(lineage.materialize()).toEqual(seed);
  });

  it("caps affected adjacency at 64 and leaves ordinary high-fanout updates incremental", () => {
    const seed = snapshot();
    seed.tasks = Array.from({ length: 64 }, (_, index) =>
      task(index, {
        scope: { kind: "thread", threadId },
        associatedProjectId: projectId,
      }),
    );
    seed.threads = [];
    const projection = new ApplicationProjection(seed);
    update(projection, thread());
    expect(projection.materialize().threads).toHaveLength(1);
    seed.tasks.push(
      task(64, {
        scope: { kind: "thread", threadId },
        associatedProjectId: projectId,
      }),
    );
    const over = new ApplicationProjection(seed);
    expect(() => update(over, thread())).toThrow(
      "application_projection_reference_budget",
    );
    seed.threads = [thread()];
    const highFanout = new ApplicationProjection(seed);
    update(highFanout, thread({ runState: "running" }));
    expect(highFanout.materialize().threads[0]!.runState).toBe("running");
  });

  it("checks dependents when a workspace changes environment", () => {
    const seed = snapshot();
    seed.environments.push({ ...seed.environments[0]!, id: "other" });
    const projection = new ApplicationProjection(seed);
    expect(() =>
      projection.prepare({
        type: "workspace_upsert",
        generation,
        workspace: { ...seed.workspaces[0]!, environmentId: "other" },
      }),
    ).toThrow("application_inventory_reference_invalid");
  });

  it("indexes workspace project references and rejects unknown or duplicate projects", () => {
    const seed = snapshot();
    seed.projects.push({ id: otherProjectId, name: "Other", revision: 3 });
    const projection = new ApplicationProjection(seed);
    const original = projection.materialize();
    expect(() =>
      projection.prepare({
        type: "workspace_upsert",
        generation,
        workspace: { ...seed.workspaces[0]!, projectId: "missing" },
      }),
    ).toThrow("application_inventory_reference_invalid");
    expect(projection.materialize()).toEqual(original);
    projection.prepare({
      type: "workspace_upsert",
      generation,
      workspace: { ...seed.workspaces[0]!, projectId: otherProjectId },
    })();
    // The independent audit rebuilds the reverse index from the moved reference.
    expect(projection.materialize().workspaces[0]!.projectId).toBe(otherProjectId);

    expect(
      () =>
        new ApplicationProjection({
          ...snapshot(),
          projects: [
            { id: projectId, name: "Project", revision: 0 },
            { id: projectId, name: "Duplicate", revision: 0 },
          ],
        }),
    ).toThrow();
    expect(
      () => new ApplicationProjection({ ...snapshot(), projects: [] }),
    ).toThrow();
  });

  it("rechecks a thread's Tasks when its location changes project", () => {
    const seed = snapshot();
    seed.projects.push({ id: otherProjectId, name: "Other", revision: 0 });
    seed.tasks = [
      task(1, {
        scope: { kind: "thread", threadId },
        associatedProjectId: projectId,
      }),
      task(2, {
        scope: { kind: "project", projectId },
        associatedProjectId: projectId,
      }),
    ];
    const projection = new ApplicationProjection(seed);
    const original = projection.materialize();
    expect(() =>
      projection.prepare({
        type: "workspace_upsert",
        generation,
        workspace: { ...seed.workspaces[0]!, projectId: otherProjectId },
      }),
    ).toThrow("application_inventory_reference_invalid");
    expect(projection.materialize()).toEqual(original);
    expect(() =>
      projection.prepare({
        type: "task_upsert",
        generation,
        task: task(3, {
          scope: { kind: "project", projectId: otherProjectId },
          associatedProjectId: projectId,
        }),
      }),
    ).toThrow();
  });

  it("checks dependents when a workspace changes project but not on display edits", () => {
    const seed = snapshot();
    seed.projects.push({ id: otherProjectId, name: "Other", revision: 0 });
    seed.threads = Array.from({ length: 65 }, (_, index) =>
      thread({ id: uuid(300 + index) }),
    );
    const projection = new ApplicationProjection(seed);
    projection.prepare({
      type: "workspace_upsert",
      generation,
      workspace: { ...seed.workspaces[0]!, label: { text: "Renamed folder" } },
    })();
    expect(() =>
      projection.prepare({
        type: "workspace_upsert",
        generation,
        workspace: { ...seed.workspaces[0]!, projectId: otherProjectId },
      }),
    ).toThrow("application_projection_reference_budget");
  });

  it("retains opaque identifiers containing separators in reference indexes", () => {
    const seed = snapshot();
    seed.environments[0]!.id = "environment\0suffix";
    seed.workspaces[0]!.environmentId = "environment\0suffix";
    seed.executionTargets[0]!.environmentId = "environment\0suffix";
    const projection = new ApplicationProjection(seed);
    projection.prepare({
      type: "workspace_upsert",
      generation,
      workspace: { ...seed.workspaces[0]!, label: { text: "Updated" } },
    })();
    expect(projection.materialize().workspaces[0]!.label.text).toBe("Updated");
  });

  it("rejects duplicate seed identities and collection overflow", () => {
    const seed = snapshot();
    seed.threads.push(thread());
    expect(() => new ApplicationProjection(seed)).toThrow();
    seed.threads = [thread()];
    seed.environments = Array.from({ length: 256 }, (_, index) => ({
      ...seed.environments[0]!,
      id: index === 0 ? "environment" : `environment-${index}`,
    }));
    const projection = new ApplicationProjection(seed);
    expect(() =>
      projection.prepare({
        type: "environment_upsert",
        generation,
        environment: { ...seed.environments[0]!, id: "overflow" },
      }),
    ).toThrow("application_projection_collection_limit");
  });

  it("sets audit deadlines only for state changes, and resets them after an independent audit", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(500);
    const projection = new ApplicationProjection(snapshot());
    for (let index = 0; index < 1_025; index++) {
      update(projection, thread());
      projection.prepare({
        type: "workpad_changed",
        generation,
        workpadId: "workpad",
        revision: index,
        change: "draft",
      })();
    }
    expect(projection.auditDeadline).toBeUndefined();
    expect(projection.auditDue(1_000_000)).toBe(false);
    update(projection, thread({ threadRevision: 1 }));
    expect(projection.auditDeadline).toBe(60_500);
    expect(projection.auditDue(60_499)).toBe(false);
    expect(projection.auditDue(60_500)).toBe(true);
    clock.mockReturnValue(1_000);
    update(projection, thread({ threadRevision: 2 }));
    expect(projection.auditDeadline).toBe(60_500);
    projection.materialize();
    expect(projection.auditDue(1_000_000)).toBe(false);
    expect(projection.auditDeadline).toBeUndefined();
  });

  it("audits after 1024 changed folds or 8 MiB of examined changed entity bytes", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const projection = new ApplicationProjection(snapshot());
    for (let index = 1; index <= 1_023; index++)
      update(projection, thread({ threadRevision: index }));
    expect(projection.auditDue()).toBe(false);
    update(projection, thread({ threadRevision: 1_024 }));
    expect(projection.auditDue()).toBe(true);
    projection.materialize();
    const large = task(1, { details: "😀".repeat(32_768) });
    let examined = 0;
    let previousBytes = 0;
    for (let revision = 0; examined < 8 * 1_024 * 1_024; revision++) {
      const next = { ...large, revision };
      projection.prepare({ type: "task_upsert", generation, task: next })();
      examined += previousBytes + bytes(next);
      previousBytes = bytes(next);
      expect(projection.auditDue()).toBe(examined >= 8 * 1_024 * 1_024);
    }
  });

  it("never validates or serializes the whole inventory on ordinary folds at 10000 threads", () => {
    const seed = snapshot();
    seed.threads = Array.from({ length: 10_000 }, (_, index) =>
      thread({ id: uuid(index) }),
    );
    const projection = new ApplicationProjection(seed);
    const parse = vi.spyOn(normalizedApplicationSnapshotSchema, "parse");
    const stringify = vi.spyOn(JSON, "stringify");
    update(projection, thread({ id: uuid(500), threadRevision: 1 }));
    projection.prepare({
      type: "thread_groups_changed", generation,
      groups: [{ id: uuid(55), name: "Planning", revision: 0, mainThreadId: uuid(500), memberCount: 1, activeMemberCount: 1 }],
      memberships: [{ threadId: uuid(500), groupId: uuid(55), groupAssignmentRevision: 1 }],
    })();
    expect(projection.get("threads", uuid(500))!.groupId).toBe(uuid(55));
    expect(parse).not.toHaveBeenCalled();
    expect(
      stringify.mock.calls.every(
        ([value]) =>
          !(value && typeof value === "object" && "environments" in value),
      ),
    ).toBe(true);
    expect(projection.get("threads", uuid(500))!.threadRevision).toBe(1);
  });

  it("admits exact 32 MiB state and rejects one extra byte before mutation", () => {
    const seed = snapshot();
    seed.threads[0]!.threadRevision = 9;
    seed.tasks = Array.from({ length: 512 }, (_, index) => task(index));
    let remaining = MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES - 1 - bytes(seed);
    for (const value of seed.tasks) {
      const count = Math.min(remaining, 65_536);
      value.details = "x".repeat(count);
      remaining -= count;
    }
    expect(remaining).toBe(0);
    const projection = new ApplicationProjection(seed);
    expect(projection.serializedBytes).toBe(
      MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES - 1,
    );
    projection.prepare({
      type: "thread_upsert",
      generation,
      thread: thread({ threadRevision: 99 }),
    })();
    expect(projection.serializedBytes).toBe(
      MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES,
    );
    expect(bytes(projection.materialize())).toBe(
      MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES,
    );
    expect(() =>
      projection.prepare({
        type: "thread_upsert",
        generation,
        thread: thread({ threadRevision: 999 }),
      }),
    ).toThrow("application_projection_snapshot_limit");
    expect(projection.get("threads", threadId)!.threadRevision).toBe(99);
    seed.threads[0]!.threadRevision = 999;
    expect(() => new ApplicationProjection(seed)).toThrow();
  }, 20_000);
});
