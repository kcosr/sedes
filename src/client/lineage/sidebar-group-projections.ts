import type {
  NormalizedApplicationThreadSummary,
  NormalizedThreadGroup,
} from "../../shared/index.js";
import type {
  SidebarFlatGroup,
  SidebarStackBy,
} from "../app/sidebar-view-model.js";

export type SidebarStackEntry =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly thread: NormalizedApplicationThreadSummary;
    }
  | {
      readonly kind: "stack";
      readonly key: string;
      readonly stackBy: "group";
      readonly stackId: string;
      readonly label: string;
      readonly group: NormalizedThreadGroup;
      readonly representative: NormalizedApplicationThreadSummary;
      readonly members: readonly NormalizedApplicationThreadSummary[];
    }
  | {
      readonly kind: "stack";
      readonly key: string;
      readonly stackBy: "project";
      readonly stackId: string;
      readonly label: string;
      readonly representative: NormalizedApplicationThreadSummary;
      readonly members: readonly NormalizedApplicationThreadSummary[];
    };

export interface SidebarStackedGroup extends Omit<SidebarFlatGroup, "threads"> {
  /** Number of source threads in this organization bucket before stacking. */
  readonly threadCount: number;
  readonly entries: readonly SidebarStackEntry[];
}

export interface ProjectSidebarStacksInput {
  /** Already-organized buckets in their final visual order. */
  readonly groups: readonly SidebarFlatGroup[];
  readonly stackBy: SidebarStackBy;
  readonly threadGroups: readonly NormalizedThreadGroup[];
  /** Each location's project and its collision-qualified label, by workspace ID. */
  readonly projectsByWorkspace: ReadonlyMap<string, SidebarStackProject>;
}

export interface SidebarStackProject {
  readonly id: string;
  readonly label: string;
}

type StackDefinition =
  | {
      readonly key: string;
      readonly stackBy: "group";
      readonly stackId: string;
      readonly label: string;
      readonly group: NormalizedThreadGroup;
    }
  | {
      readonly key: string;
      readonly stackBy: "project";
      readonly stackId: string;
      readonly label: string;
    };

/**
 * Collapses an already-filtered, grouped, and sorted stream without changing
 * its order. The first occurrence anchors each stack in its original bucket.
 * A visible Group main leads its roster and opens from the face, independently
 * of that anchor. Other members retain their relative order.
 */
export function projectSidebarStacks({
  groups,
  stackBy,
  threadGroups,
  projectsByWorkspace,
}: ProjectSidebarStacksInput): SidebarStackedGroup[] {
  const groupById = new Map(threadGroups.map((group) => [group.id, group]));
  const definitionsByThreadId = new Map<string, StackDefinition>();
  const membersByKey = new Map<string, NormalizedApplicationThreadSummary[]>();

  for (const bucket of groups) {
    for (const thread of bucket.threads) {
      const definition = stackDefinitionFor(
        thread,
        stackBy,
        groupById,
        projectsByWorkspace,
      );
      if (!definition) continue;
      definitionsByThreadId.set(thread.id, definition);
      const members = membersByKey.get(definition.key) ?? [];
      members.push(thread);
      membersByKey.set(definition.key, members);
    }
  }

  const emitted = new Set<string>();
  const projected: SidebarStackedGroup[] = [];
  for (const bucket of groups) {
    const entries: SidebarStackEntry[] = [];
    for (const thread of bucket.threads) {
      const definition = definitionsByThreadId.get(thread.id);
      const members = definition ? membersByKey.get(definition.key) : undefined;
      if (!definition || !members || members.length < 2) {
        entries.push({
          kind: "thread",
          key: `thread:${thread.id}`,
          thread,
        });
        continue;
      }
      if (emitted.has(definition.key)) continue;
      emitted.add(definition.key);
      if (definition.stackBy === "group") {
        const main = members.find(member => member.id === definition.group.mainThreadId);
        entries.push({
          kind: "stack",
          key: definition.key,
          stackBy: "group",
          stackId: definition.stackId,
          label: definition.label,
          group: definition.group,
          representative: main ?? thread,
          members: main && main !== thread
            ? [main, ...members.filter(member => member !== main)]
            : members,
        });
      } else {
        entries.push({
          kind: "stack",
          key: definition.key,
          stackBy: "project",
          stackId: definition.stackId,
          label: definition.label,
          representative: thread,
          members,
        });
      }
    }
    if (entries.length === 0) continue;
    projected.push({
      key: bucket.key,
      label: bucket.label,
      kind: bucket.kind,
      futureTimes: bucket.futureTimes,
      threadCount: bucket.threads.length,
      entries,
    });
  }
  return projected;
}

function stackDefinitionFor(
  thread: NormalizedApplicationThreadSummary,
  stackBy: SidebarStackBy,
  groupById: ReadonlyMap<string, NormalizedThreadGroup>,
  projectsByWorkspace: ReadonlyMap<string, SidebarStackProject>,
): StackDefinition | undefined {
  if (stackBy === "none") return undefined;
  if (stackBy === "group") {
    if (thread.groupId === null) return undefined;
    const group = groupById.get(thread.groupId);
    return group
      ? {
          key: `group:${group.id}`,
          stackBy,
          stackId: group.id,
          label: group.name,
          group,
        }
      : undefined;
  }
  const project = projectsByWorkspace.get(thread.workspaceId);
  return project
    ? {
        key: `project:${project.id}`,
        stackBy,
        stackId: project.id,
        label: project.label,
      }
    : undefined;
}
