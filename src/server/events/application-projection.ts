import {
  APPLICATION_SNAPSHOT_COLLECTION_LIMITS,
  normalizedApplicationEventSchema,
  normalizedApplicationSnapshotSchema,
  type NormalizedApplicationSnapshot as Snapshot,
  type NormalizedApplicationEvent as Event,
  type ThreadGroupsChangedEvent,
} from "../../shared/protocol/application.js";
import { compareThreadGroups } from "../../shared/protocol/thread-groups.js";
import { MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES } from "../../shared/protocol/payload.js";

export const MAXIMUM_APPLICATION_INCREMENTAL_REFERENCE_CHECKS = 64;
const COLLECTIONS = [
  "environments",
  "projects",
  "workspaces",
  "threads",
  "groups",
  "forkOrigins",
  "lineagePlacements",
  "lineageFamilies",
  "executionTargets",
  "advisories",
  "accountUsages",
  "tasks",
] as const;
type Collection = (typeof COLLECTIONS)[number];
type Values = { [K in Collection]: Snapshot[K][number] };
type Value = Values[Collection];
type Entry = { value: Value; json: string; references: readonly string[] };
type EntryChange = {
  collection: Collection;
  id: string;
  prior: Entry | undefined;
  next: Entry | undefined;
};
type Lookup = <K extends Collection>(
  collection: K,
  id: string,
) => Values[K] | undefined;
const key = (collection: Collection, id: string) => `${collection}\0${id}`;
const bytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function referenceParts(reference: string): [Collection, string] {
  const separator = reference.indexOf("\0");
  return [
    reference.slice(0, separator) as Collection,
    reference.slice(separator + 1),
  ];
}
function idOf(collection: Collection, value: Value): string {
  if (collection === "accountUsages") return (value as Values["accountUsages"]).backendInstanceId;
  if (collection === "forkOrigins" || collection === "lineagePlacements")
    return (value as Values["forkOrigins"]).childThreadId;
  if (collection === "lineageFamilies")
    return (value as Values["lineageFamilies"]).sourceThreadId;
  return (value as { id: string }).id;
}
function assert(
  condition: unknown,
  reason = "application_inventory_reference_invalid",
): asserts condition {
  if (!condition) throw new Error(reason);
}

/** Indexed, order-preserving inventory. Preparing an update never mutates installed state. */
export class ApplicationProjection {
  readonly #collections = new Map<Collection, Map<string, Entry>>();
  readonly #dependents = new Map<string, Set<string>>();
  readonly #lineageReferenceCounts = new Map<string, number>();
  readonly #defaultTarget: string | null;
  readonly #showDelegatedUnread: true | undefined;
  #bytes: number;
  #folds = 0;
  #changedBytes = 0;
  #firstFoldAt: number | undefined;
  #version = 0;

  constructor(raw: Snapshot, options?: { readonly validated?: boolean }) {
    const snapshot = options?.validated
      ? raw
      : freeze(normalizedApplicationSnapshotSchema.parse(raw));
    this.#defaultTarget = snapshot.defaultNewThreadTargetId;
    this.#showDelegatedUnread = snapshot.showDelegatedUnread;
    this.#bytes = bytes(snapshot);
    for (const collection of COLLECTIONS) {
      const entries = new Map<string, Entry>();
      this.#collections.set(collection, entries);
      for (const value of snapshot[collection]) {
        const id = idOf(collection, value);
        const entry = {
          value,
          json: JSON.stringify(value),
          references: this.#references(collection, value),
        };
        entries.set(id, entry);
        this.#index(key(collection, id), entry.references, true);
      }
    }
  }

  get serializedBytes(): number {
    return this.#bytes;
  }
  get<K extends Collection>(collection: K, id: string): Values[K] | undefined {
    return this.#collections.get(collection)!.get(id)?.value as
      | Values[K]
      | undefined;
  }
  referencesThread(id: string): boolean {
    // Only lineage prevents removal; Tasks may reference an omitted thread.
    return this.#lineageReferenceCounts.has(id);
  }
  auditDue(now = performance.now()): boolean {
    return (
      this.#folds >= 1_024 ||
      this.#changedBytes >= 8 * 1_024 * 1_024 ||
      (this.#firstFoldAt !== undefined && now - this.#firstFoldAt >= 60_000)
    );
  }
  get auditDeadline(): number | undefined {
    return this.#firstFoldAt === undefined
      ? undefined
      : this.#firstFoldAt + 60_000;
  }

  materialize(): Snapshot {
    const fields = Object.fromEntries(
      COLLECTIONS.map((collection) => [
        collection,
        [...this.#collections.get(collection)!.values()].map(
          (entry) => entry.value,
        ),
      ]),
    );
    const snapshot = normalizedApplicationSnapshotSchema.parse({
      ...fields,
      ...(this.#showDelegatedUnread && { showDelegatedUnread: true }),
      defaultNewThreadTargetId: this.#defaultTarget,
    });
    // The index inserts new groups in constant time. Checkpoints present them
    // in the same name order as a fresh capture and the live client.
    snapshot.groups.sort(compareThreadGroups);
    assert(
      bytes(snapshot) === this.#bytes,
      "application_projection_byte_ledger_mismatch",
    );
    // Independent reconstruction audits the reverse-reference index as well.
    const expected = new Map<string, Set<string>>();
    const expectedLineage = new Map<string, number>();
    for (const collection of COLLECTIONS)
      for (const [id, entry] of this.#collections.get(collection)!) {
        assert(
          JSON.stringify(entry.value) === entry.json,
          "application_projection_value_mutated",
        );
        for (const reference of this.#references(collection, entry.value)) {
          let set = expected.get(reference);
          if (!set) expected.set(reference, (set = new Set()));
          set.add(key(collection, id));
          const [target, targetId] = referenceParts(reference);
          if (target === "threads" && collection !== "tasks")
            expectedLineage.set(
              targetId,
              (expectedLineage.get(targetId) ?? 0) + 1,
            );
        }
      }
    assert(
      expected.size === this.#dependents.size,
      "application_projection_index_mismatch",
    );
    for (const [reference, set] of expected) {
      const actual = this.#dependents.get(reference);
      assert(
        actual?.size === set.size &&
          [...set].every((value) => actual.has(value)),
        "application_projection_index_mismatch",
      );
    }
    assert(
      expectedLineage.size === this.#lineageReferenceCounts.size &&
        [...expectedLineage].every(
          ([id, count]) => this.#lineageReferenceCounts.get(id) === count,
        ),
      "application_projection_index_mismatch",
    );
    this.#folds = 0;
    this.#changedBytes = 0;
    this.#firstFoldAt = undefined;
    return freeze(snapshot);
  }

  prepare(
    rawEvent: Exclude<Event, { type: "snapshot" }>,
    options?: { readonly validated?: boolean },
  ): () => void {
    // Own a validated, immutable delta. Callers and live-event subscribers
    // cannot subsequently mutate the entity stored in this projection.
    const event = options?.validated
      ? rawEvent
      : freeze(normalizedApplicationEventSchema.parse(rawEvent));
    assert(
      event.type !== "snapshot",
      "application_projection_snapshot_requires_replacement",
    );
    if (event.type === "thread_groups_changed") return this.#prepareThreadGroups(event);
    if (event.type === "account_usages_changed") return this.#prepareAccountUsages(event.accountUsages);
    let collection: Collection | undefined;
    let id = "";
    let value: Value | undefined;
    switch (event.type) {
      case "automation_changed":
      case "workpad_changed":
        break;
      case "environment_upsert":
        collection = "environments";
        value = event.environment;
        id = value.id;
        break;
      case "environment_remove":
        collection = "environments";
        id = event.environmentId;
        break;
      case "workspace_upsert":
        collection = "workspaces";
        value = event.workspace;
        id = value.id;
        break;
      case "workspace_remove":
        collection = "workspaces";
        id = event.workspaceId;
        break;
      case "thread_upsert":
        collection = "threads";
        value = event.thread;
        id = value.id;
        break;
      case "thread_remove":
        collection = "threads";
        id = event.threadId;
        break;
      case "task_upsert":
        collection = "tasks";
        value = event.task;
        id = value.id;
        break;
      case "task_remove":
        collection = "tasks";
        id = event.taskId;
        break;
      default: {
        const exhaustive: never = event;
        throw new Error(`application_projection_event_unknown:${exhaustive}`);
      }
    }
    const entries = collection ? this.#collections.get(collection)! : undefined;
    const prior = entries?.get(id);
    const json = value ? JSON.stringify(value) : undefined;
    const changed = json !== prior?.json;
    if (collection === "threads" && prior && value) {
      const old = prior.value as Values["threads"];
      const next = value as Values["threads"];
      for (const field of [
        "inventoryRevision",
        "pinRevision",
        "preferredWorktreeRevision",
        "groupAssignmentRevision",
        "threadRevision",
        "bookmarkRevision",
      ] as const)
        assert(
          next[field] >= old[field],
          "application_thread_revision_regressed",
        );
    }
    if (collection === "tasks" && prior && value)
      assert(
        (value as Values["tasks"]).revision >=
          (prior.value as Values["tasks"]).revision,
        "application_task_revision_regressed",
      );
    const lookup: Lookup = <K extends Collection>(name: K, entityId: string) =>
      name === collection && entityId === id
        ? (value as Values[K] | undefined)
        : this.get(name, entityId);
    if (collection && changed) {
      if (value) this.#validate(collection, value, lookup);
      if (!value) {
        // A removed thread may remain a Task's durable owner. All other
        // references to removed inventory entities require a replacement.
        assert(
          collection === "threads"
            ? !this.referencesThread(id)
            : !this.#dependents.has(key(collection, id)),
        );
      }
      // Display and activity changes do not affect another entity's proof.
      // Inspect adjacency only when a referent disappears or its association
      // changes; high-fanout threads can still receive ordinary live updates.
      const affectsDependents =
        value &&
        (!prior ||
          (collection === "threads" &&
            (prior.value as Values["threads"]).workspaceId !==
              (value as Values["threads"]).workspaceId) ||
          (collection === "workspaces" &&
            ((prior.value as Values["workspaces"]).environmentId !==
              (value as Values["workspaces"]).environmentId ||
              (prior.value as Values["workspaces"]).projectId !==
                (value as Values["workspaces"]).projectId)));
      const affected = affectsDependents
        ? this.#dependents.get(key(collection, id))
        : undefined;
      // A location changing project also changes the project of its threads'
      // tasks, which reference those threads rather than the location.
      const projectChanged =
        collection === "workspaces" &&
        prior !== undefined &&
        value !== undefined &&
        (prior.value as Values["workspaces"]).projectId !==
          (value as Values["workspaces"]).projectId;
      const transitive = projectChanged
        ? [...(affected ?? [])].flatMap((reference) =>
            referenceParts(reference)[0] === "threads"
              ? [...(this.#dependents.get(reference) ?? [])]
              : [],
          )
        : [];
      assert(
        (affected?.size ?? 0) + transitive.length <=
          MAXIMUM_APPLICATION_INCREMENTAL_REFERENCE_CHECKS,
        "application_projection_reference_budget",
      );
      for (const reference of [...(affected ?? []), ...transitive]) {
        const [name, entityId] = referenceParts(reference);
        this.#validate(name, this.get(name, entityId)!, lookup);
      }
    }
    if (!collection || !changed) return this.#prepareChanges([]);
    const next = value && json !== undefined
      ? { value, json, references: this.#references(collection, value) }
      : undefined;
    return this.#prepareChanges([{ collection, id, prior, next }]);
  }

  #prepareThreadGroups(event: ThreadGroupsChangedEvent): () => void {
    const changes: EntryChange[] = [];
    const stagedGroupIds = new Set<string>();
    for (const group of event.groups) {
      stagedGroupIds.add(group.id);
      const prior = this.#collections.get("groups")!.get(group.id);
      if (prior) {
        const old = prior.value as Values["groups"];
        assert(group.revision >= old.revision, "application_group_revision_regressed");
        assert(group.revision !== old.revision || group.name === old.name, "application_group_name_conflict");
        assert(group.revision !== old.revision || group.mainThreadId === old.mainThreadId, "application_group_main_conflict");
      }
      const json = JSON.stringify(group);
      if (json !== prior?.json) {
        changes.push({
          collection: "groups",
          id: group.id,
          prior,
          next: { value: group, json, references: [] },
        });
      }
    }

    for (const { threadId, groupId, groupAssignmentRevision } of event.memberships) {
      const prior = this.#collections.get("threads")!.get(threadId);
      assert(prior);
      const thread = prior.value as Values["threads"];
      assert(groupAssignmentRevision >= thread.groupAssignmentRevision, "application_thread_revision_regressed");
      if (groupAssignmentRevision === thread.groupAssignmentRevision) {
        assert(groupId === thread.groupId, "application_group_assignment_conflict");
        continue;
      }
      assert(groupId === null || stagedGroupIds.has(groupId) || this.get("groups", groupId));
      const value = Object.freeze({ ...thread, groupId, groupAssignmentRevision });
      changes.push({
        collection: "threads",
        id: threadId,
        prior,
        next: {
          value,
          json: JSON.stringify(value),
          references: this.#references("threads", value),
        },
      });
    }
    return this.#prepareChanges(changes);
  }

  /** Account for every change before installing any of their values or references. */
  #prepareChanges(changes: EntryChange[]): () => void {
    const version = this.#version;
    const sizes = new Map<Collection, number>();
    let nextBytes = this.#bytes;
    let changedBytes = 0;
    for (const { collection, prior, next } of changes) {
      const oldBytes = prior ? Buffer.byteLength(prior.json, "utf8") : 0;
      const newBytes = next ? Buffer.byteLength(next.json, "utf8") : 0;
      nextBytes += newBytes - oldBytes;
      changedBytes += newBytes + oldBytes;
      if (!prior || !next) {
        const size = sizes.get(collection) ?? this.#collections.get(collection)!.size;
        const newSize = size + (next ? 1 : -1);
        assert(newSize <= APPLICATION_SNAPSHOT_COLLECTION_LIMITS[collection], "application_projection_collection_limit");
        nextBytes += Math.max(0, newSize - 1) - Math.max(0, size - 1);
        sizes.set(collection, newSize);
      }
    }
    assert(nextBytes <= MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES, "application_projection_snapshot_limit");
    return () => {
      assert(version === this.#version, "application_projection_prepared_update_stale");
      for (const { collection, id, prior, next } of changes) {
        const ownKey = key(collection, id);
        const entries = this.#collections.get(collection)!;
        if (prior) this.#index(ownKey, prior.references, false);
        if (next) {
          entries.set(id, next);
          this.#index(ownKey, next.references, true);
        } else entries.delete(id);
      }
      this.#bytes = nextBytes;
      this.#version++;
      if (changes.length > 0) {
        this.#folds++;
        this.#changedBytes += changedBytes;
        this.#firstFoldAt ??= performance.now();
      }
    };
  }

  #index(own: string, references: readonly string[], add: boolean): void {
    for (const reference of references) {
      const [target, id] = referenceParts(reference);
      if (target === "threads" && !own.startsWith("tasks\0")) {
        const count =
          (this.#lineageReferenceCounts.get(id) ?? 0) + (add ? 1 : -1);
        if (count === 0) this.#lineageReferenceCounts.delete(id);
        else this.#lineageReferenceCounts.set(id, count);
      }
      if (add) {
        let set = this.#dependents.get(reference);
        if (!set) this.#dependents.set(reference, (set = new Set()));
        set.add(own);
      } else {
        const set = this.#dependents.get(reference);
        set?.delete(own);
        if (set?.size === 0) this.#dependents.delete(reference);
      }
    }
  }

  #prepareAccountUsages(usages: Snapshot["accountUsages"]): () => void {
    const version = this.#version;
    const previous = this.#collections.get("accountUsages")!;
    const next = new Map<string, Entry>();
    for (const value of usages) {
      this.#validate("accountUsages", value, (collection, id) => this.get(collection, id));
      next.set(value.backendInstanceId, {
        value, json: JSON.stringify(value), references: this.#references("accountUsages", value),
      });
    }
    const oldBytes = bytes([...previous.values()].map(entry => entry.value));
    const newBytes = bytes(usages);
    const nextBytes = this.#bytes + newBytes - oldBytes;
    assert(nextBytes <= MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES, "application_projection_snapshot_limit");
    return () => {
      assert(version === this.#version, "application_projection_prepared_update_stale");
      for (const [id, entry] of previous) this.#index(key("accountUsages", id), entry.references, false);
      for (const [id, entry] of next) this.#index(key("accountUsages", id), entry.references, true);
      this.#collections.set("accountUsages", next);
      this.#bytes = nextBytes;
      this.#version++;
      this.#folds++;
      this.#changedBytes += oldBytes + newBytes;
      this.#firstFoldAt ??= performance.now();
    };
  }
  #references(collection: Collection, raw: Value): string[] {
    switch (collection) {
      case "accountUsages":
        return [key("environments", (raw as Values["accountUsages"]).executionEnvironmentId)];
      case "workspaces": {
        const value = raw as Values["workspaces"];
        return [
          key("environments", value.environmentId),
          key("projects", value.projectId),
        ];
      }
      case "executionTargets":
        return [
          key(
            "environments",
            (raw as Values["executionTargets"]).environmentId,
          ),
        ];
      case "threads": {
        const value = raw as Values["threads"];
        return [
          key("workspaces", value.workspaceId),
          key("executionTargets", value.targetId),
          ...(value.groupId ? [key("groups", value.groupId)] : []),
        ];
      }
      case "tasks": {
        const value = raw as Values["tasks"];
        return [
          ...(value.associatedProjectId
            ? [key("projects", value.associatedProjectId)]
            : []),
          ...(value.scope.kind === "thread"
            ? [key("threads", value.scope.threadId)]
            : []),
        ];
      }
      case "forkOrigins": {
        const value = raw as Values["forkOrigins"];
        return [
          key("threads", value.childThreadId),
          ...(value.sourceThreadId
            ? [key("threads", value.sourceThreadId)]
            : []),
        ];
      }
      case "lineagePlacements":
        return [
          key(
            "forkOrigins",
            (raw as Values["lineagePlacements"]).childThreadId,
          ),
        ];
      case "lineageFamilies":
        return [
          key("threads", (raw as Values["lineageFamilies"]).sourceThreadId),
        ];
      default:
        return [];
    }
  }
  #validate(collection: Collection, raw: Value, get: Lookup): void {
    for (const reference of this.#references(collection, raw)) {
      const [name, id] = referenceParts(reference);
      if (collection === "tasks" && name === "threads") continue;
      assert(get(name, id));
    }
    if (collection === "threads") {
      const value = raw as Values["threads"];
      const workspace = get("workspaces", value.workspaceId)!;
      const target = get("executionTargets", value.targetId)!;
      assert(
        workspace.environmentId === target.environmentId &&
          value.backend.brand === target.backend.brand &&
          value.backend.label.text === target.backend.label.text,
      );
    }
    if (collection === "tasks") {
      const value = raw as Values["tasks"];
      if (value.scope.kind === "thread") {
        // A thread task belongs to the project of its thread's location.
        const thread = get("threads", value.scope.threadId);
        assert(
          !thread ||
            value.associatedProjectId ===
              get("workspaces", thread.workspaceId)?.projectId,
        );
      }
    }
  }
}
