import { z } from "zod";
import { backendAccountUsagesSchema, MAXIMUM_BACKEND_ACCOUNT_USAGES } from "./account-usage.js";
import { backgroundActivitySchema } from "./background-activity.js";
import {
  backendBrandSchema,
  executionWorkspaceNetworkProfileSchema,
  executionWorkspaceSelectionSchema,
  normalizedEnvironmentSummarySchema,
  normalizedThreadAttentionSchema,
  normalizedThreadSummarySchema,
  normalizedWorkspaceSummarySchema,
} from "./conversation.js";
import {
  boundedDisplayTextSchema,
  MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES,
  requireSerializedByteLimit,
} from "./payload.js";
import { applicationEntityIdSchema, projectNameSchema } from "./domain.js";
import { associatedTaskSchema } from "./tasks.js";
import {
  MAXIMUM_NEW_THREAD_GROUP_MEMBERS,
  normalizedThreadGroupSchema,
  threadGroupIdSchema,
} from "./thread-groups.js";
import { workspaceFileLinkedWorktreeRootIdSchema } from "./workspace-files.js";

const applicationGenerationSchema = z.string().min(1).max(160);
const safeInventoryCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);

const normalizedExecutionTargetDescriptorShape = {
  id: applicationEntityIdSchema,
  backendInstanceId: applicationEntityIdSchema,
  environmentId: applicationEntityIdSchema,
  label: boundedDisplayTextSchema,
  backend: z.strictObject({
    label: boundedDisplayTextSchema,
    brand: backendBrandSchema,
  }),
  workspaceExecution: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("direct_only") }),
    z
      .strictObject({
        kind: z.literal("selectable"),
        default: executionWorkspaceSelectionSchema,
        isolatedNetworkProfiles: z
          .array(executionWorkspaceNetworkProfileSchema)
          .min(1)
          .max(2),
      })
      .superRefine((value, context) => {
        if (
          new Set(value.isolatedNetworkProfiles).size !==
          value.isolatedNetworkProfiles.length
        ) {
          context.addIssue({
            code: "custom",
            message: "Workspace network profiles must be unique.",
            path: ["isolatedNetworkProfiles"],
          });
        }
        if (
          value.default.kind === "isolated" &&
          !value.isolatedNetworkProfiles.includes(value.default.networkProfile)
        ) {
          context.addIssue({
            code: "custom",
            message: "The default workspace network profile must be supported.",
            path: ["default", "networkProfile"],
          });
        }
      }),
  ]),
} as const;
export const normalizedExecutionTargetDescriptorSchema = z.discriminatedUnion(
  "available",
  [
    z.strictObject({
      ...normalizedExecutionTargetDescriptorShape,
      available: z.literal(true),
    }),
    z.strictObject({
      ...normalizedExecutionTargetDescriptorShape,
      available: z.literal(false),
      unavailableReason: boundedDisplayTextSchema,
    }),
  ],
);
export type NormalizedExecutionTargetDescriptor = z.infer<
  typeof normalizedExecutionTargetDescriptorSchema
>;

const installationAdvisoryIdSchema = z
  .string()
  .regex(
    /^(?:backend_instance\/[A-Za-z0-9_.!~*'()%-]+|application)\/[a-z][a-z0-9_.-]{0,79}$/u,
  )
  .max(768);

export const MAXIMUM_ACTIVE_INSTALLATION_ADVISORIES = 256;
export const MAXIMUM_APPLICATION_INSTALLATION_ADVISORIES = 32;
export const MAXIMUM_INSTALLATION_ADVISORY_BACKEND_SOURCES = 32;
export const MAXIMUM_BACKEND_INSTANCE_INSTALLATION_ADVISORIES = Math.floor(
  (MAXIMUM_ACTIVE_INSTALLATION_ADVISORIES -
    MAXIMUM_APPLICATION_INSTALLATION_ADVISORIES) /
    MAXIMUM_INSTALLATION_ADVISORY_BACKEND_SOURCES,
);

/**
 * One currently active, installation-owned condition that deserves operator
 * attention without changing backend availability or conversation state.
 * Provider-native release identifiers and assessment details are projected to
 * bounded display text before crossing the browser boundary.
 */
export const normalizedInstallationAdvisorySchema = z
  .strictObject({
    id: installationAdvisoryIdSchema,
    tone: z.enum(["info", "warning", "error"]),
    title: boundedDisplayTextSchema,
    message: boundedDisplayTextSchema,
    source: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("application") }),
      z.strictObject({
        kind: z.literal("backend_instance"),
        backendInstanceId: applicationEntityIdSchema,
        label: boundedDisplayTextSchema,
        environment: z
          .strictObject({
            id: applicationEntityIdSchema,
            label: boundedDisplayTextSchema,
          })
          .optional(),
        backend: backendBrandSchema,
      }),
    ]),
  })
  .superRefine((advisory, context) => {
    const expectedPrefix =
      advisory.source.kind === "application"
        ? "application/"
        : `backend_instance/${encodeURIComponent(
            advisory.source.backendInstanceId,
          )}/`;
    if (!advisory.id.startsWith(expectedPrefix)) {
      context.addIssue({
        code: "custom",
        path: ["id"],
        message: "Advisory identifier and source scope must match.",
      });
    }
  });
export type NormalizedInstallationAdvisory = z.infer<
  typeof normalizedInstallationAdvisorySchema
>;

/**
 * The application stream includes the exact wake and completion identities
 * needed to acknowledge a displayed notice. Reminder text and diagnostics
 * remain on the authorized thread snapshot.
 */
export const normalizedSidebarAttentionSchema = z.strictObject({
  wake: normalizedThreadAttentionSchema.shape.wake
    .unwrap()
    .pick({ wokeAt: true })
    .extend({ hasReminder: z.literal(true).optional() })
    .nullable(),
  automationContext: z.enum(["triggered", "failed"]).nullable(),
  unseenCompletion: normalizedThreadAttentionSchema.shape.unseenCompletion
    .unwrap()
    .pick({ operationId: true })
    .nullable(),
  queueFailure: z.boolean(),
});
export type NormalizedSidebarAttention = z.infer<
  typeof normalizedSidebarAttentionSchema
>;

export const normalizedApplicationThreadSummarySchema = z.strictObject({
  /** Normalized foreground turn to which a new Park or Settle request must be bound. */
  inventoryTurnId: z.string().min(1).max(160).optional(),
  /** A source automation is actively delivering or has an unresolved delivery. */
  settlementBlockedByAutomation: z.literal(true).optional(),
  ...normalizedThreadSummarySchema.shape,
  /** Opaque copy-only ID from the durable binding; absent before binding. */
  backendSessionId: z.string().min(1).max(128).optional(),
  /** Confirmed live work from the currently loaded runtime; never persisted. */
  backgroundWork: backgroundActivitySchema
    .pick({ agents: true, commands: true, other: true })
    .optional(),
  terminalSummary: z.strictObject({
    runningCount: safeInventoryCountSchema,
    retainedCount: safeInventoryCountSchema,
  }),
  pinned: z.boolean(),
  pinRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  preferredWorktreeRevision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER),
  preferredWorktree: z
    .strictObject({
      rootId: workspaceFileLinkedWorktreeRootIdSchema,
      displayLabel: z.string().min(1).max(240),
      branch: z.string().min(1).max(1_024).nullable(),
      availability: z.enum(["available", "unavailable"]),
    })
    .nullable(),
  bookmarkRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  turnBookmarkCount: safeInventoryCountSchema,
  groupId: threadGroupIdSchema.nullable(),
  groupAssignmentRevision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER),
  stashedPromptCount: safeInventoryCountSchema,
  /** Non-archived workpads owned directly by this thread. */
  nonArchivedWorkpadCount: safeInventoryCountSchema,
  pendingQuestionCount: safeInventoryCountSchema,
  attention: normalizedSidebarAttentionSchema,
});
export type NormalizedApplicationThreadSummary = z.infer<
  typeof normalizedApplicationThreadSummarySchema
>;

export const normalizedThreadForkOriginSchema = z
  .strictObject({
    childThreadId: applicationEntityIdSchema,
    sourceThreadId: applicationEntityIdSchema.nullable(),
    sourceTurnId: applicationEntityIdSchema.nullable(),
    sourceTurnCompletedAt: z.iso.datetime().nullable(),
    boundaryKind: z.enum([
      "completed_turn_inclusive",
      "provider_snapshot_at_acceptance",
    ]),
    originKind: z.enum([
      "user_fork",
      "automation_fork",
      "agent_fork",
      "principal_client_fork",
      "imported_native_fork",
    ]),
    initiatingAgentThreadId: applicationEntityIdSchema.nullable(),
    initiatingToolClientId: z.uuid().nullable(),
    branchMethod: z.enum(["provider_native", "provider_history_import"]),
    createdAt: z.iso.datetime(),
  })
  .superRefine((origin, context) => {
    const hasAgentThread = origin.initiatingAgentThreadId !== null;
    const hasToolClient = origin.initiatingToolClientId !== null;
    if (
      (origin.originKind === "agent_fork" &&
        (!hasAgentThread || hasToolClient)) ||
      (origin.originKind === "principal_client_fork" &&
        (!hasToolClient || hasAgentThread)) ||
      ((origin.originKind === "user_fork" ||
        origin.originKind === "automation_fork" ||
        origin.originKind === "imported_native_fork") &&
        (hasAgentThread || hasToolClient))
    ) {
      context.addIssue({
        code: "custom",
        path: ["originKind"],
        message: "Fork origin and initiating caller must match.",
      });
    }
    if (
      origin.sourceTurnCompletedAt !== null &&
      (origin.sourceThreadId === null || origin.sourceTurnId === null)
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceTurnCompletedAt"],
        message: "Fork-point time requires a resolved source turn.",
      });
    }
    if (
      origin.boundaryKind === "provider_snapshot_at_acceptance" &&
      (origin.sourceThreadId === null ||
        origin.sourceTurnId !== null ||
        origin.sourceTurnCompletedAt !== null ||
        origin.originKind !== "user_fork")
    ) {
      context.addIssue({
        code: "custom",
        path: ["boundaryKind"],
        message:
          "A provider snapshot user fork requires a resolved source thread and no exact source turn.",
      });
    }
  });
export type NormalizedThreadForkOrigin = z.infer<
  typeof normalizedThreadForkOriginSchema
>;

export const normalizedThreadLineagePlacementSchema = z.strictObject({
  childThreadId: applicationEntityIdSchema,
  mode: z.enum(["nested_under_source", "top_level"]),
  revision: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
});
export type NormalizedThreadLineagePlacement = z.infer<
  typeof normalizedThreadLineagePlacementSchema
>;

export const normalizedThreadLineageFamilySchema = z.strictObject({
  sourceThreadId: applicationEntityIdSchema,
  descendantCount: safeInventoryCountSchema.refine((count) => count > 0, {
    message: "A lineage family summary requires at least one descendant.",
  }),
});
export type NormalizedThreadLineageFamily = z.infer<
  typeof normalizedThreadLineageFamilySchema
>;

export const normalizedThreadDescendantSchema = z.strictObject({
  thread: normalizedApplicationThreadSummarySchema,
  origin: normalizedThreadForkOriginSchema,
  placement: normalizedThreadLineagePlacementSchema,
});
export type NormalizedThreadDescendant = z.infer<
  typeof normalizedThreadDescendantSchema
>;

export const normalizedThreadDescendantsPageSchema = z
  .strictObject({
    descendants: z.array(normalizedThreadDescendantSchema).max(100),
    nextCursor: z.string().min(1).max(2048).optional(),
  })
  .superRefine((page, context) => {
    const seen = new Set<string>();
    for (let index = 0; index < page.descendants.length; index += 1) {
      const descendant = page.descendants[index]!;
      const childThreadId = descendant.thread.id;
      if (
        descendant.origin.childThreadId !== childThreadId ||
        descendant.placement.childThreadId !== childThreadId
      ) {
        context.addIssue({
          code: "custom",
          message:
            "Descendant thread, origin, and placement identifiers must match.",
          path: ["descendants", index],
        });
      }
      if (seen.has(childThreadId)) {
        context.addIssue({
          code: "custom",
          message:
            "Descendant thread identifiers must be unique within a page.",
          path: ["descendants", index, "thread", "id"],
        });
      }
      seen.add(childThreadId);
    }
  });
export type NormalizedThreadDescendantsPage = z.infer<
  typeof normalizedThreadDescendantsPageSchema
>;

function requireUniqueIds(
  values: readonly { readonly id: string }[],
  report: (issue: ApplicationSnapshotIssue) => void,
  path: string,
): void {
  const seen = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    const id = values[index]!.id;
    if (seen.has(id)) {
      report({
        message: `Duplicate ${path} identifier.`,
        path: [path, index, "id"],
      });
    }
    seen.add(id);
  }
}

/** An active project; its locations are the workspaces that reference it. */
export const normalizedProjectSummarySchema = z.strictObject({
  id: applicationEntityIdSchema,
  name: projectNameSchema,
  revision: safeInventoryCountSchema,
});
export type NormalizedProjectSummary = z.infer<
  typeof normalizedProjectSummarySchema
>;

/** Maximum entries in each application snapshot collection. */
export const APPLICATION_SNAPSHOT_COLLECTION_LIMITS = {
  environments: 256,
  projects: 10_000,
  workspaces: 10_000,
  threads: 10_000,
  groups: 10_000,
  forkOrigins: 10_000,
  lineagePlacements: 10_000,
  lineageFamilies: 10_000,
  executionTargets: 256,
  advisories: MAXIMUM_ACTIVE_INSTALLATION_ADVISORIES,
  accountUsages: MAXIMUM_BACKEND_ACCOUNT_USAGES,
  tasks: 10_000,
} as const;
const collectionLimits = APPLICATION_SNAPSHOT_COLLECTION_LIMITS;
const normalizedApplicationSnapshotEntitiesSchema = z.strictObject({
  environments: z
    .array(normalizedEnvironmentSummarySchema)
    .max(collectionLimits.environments),
  projects: z
    .array(normalizedProjectSummarySchema)
    .max(collectionLimits.projects),
  workspaces: z
    .array(normalizedWorkspaceSummarySchema)
    .max(collectionLimits.workspaces),
  threads: z
    .array(normalizedApplicationThreadSummarySchema)
    .max(collectionLimits.threads),
  groups: z.array(normalizedThreadGroupSchema).max(collectionLimits.groups),
  forkOrigins: z
    .array(normalizedThreadForkOriginSchema)
    .max(collectionLimits.forkOrigins),
  lineagePlacements: z
    .array(normalizedThreadLineagePlacementSchema)
    .max(collectionLimits.lineagePlacements),
  lineageFamilies: z
    .array(normalizedThreadLineageFamilySchema)
    .max(collectionLimits.lineageFamilies),
  executionTargets: z
    .array(normalizedExecutionTargetDescriptorSchema)
    .max(collectionLimits.executionTargets),
  advisories: z
    .array(normalizedInstallationAdvisorySchema)
    .max(collectionLimits.advisories),
  accountUsages: backendAccountUsagesSchema,
  // A change also invalidates summaries in separately paged fork families.
  showDelegatedUnread: z.literal(true).optional(),
  defaultNewThreadTargetId: applicationEntityIdSchema.nullable(),
  tasks: z.array(associatedTaskSchema).max(collectionLimits.tasks),
});

/** A cross-entity invariant violation in an application snapshot. */
export interface ApplicationSnapshotIssue {
  readonly message: string;
  readonly path: readonly (string | number)[];
}

/**
 * Reports violations of the snapshot's cross-entity invariants: identifier
 * uniqueness and references between entities. The snapshot schema applies it
 * after validating every entity; a consumer that has already validated each
 * changed entity can apply it to an incrementally updated snapshot instead.
 */
export function reportApplicationSnapshotReferenceIssues(
  snapshot: z.infer<typeof normalizedApplicationSnapshotEntitiesSchema>,
  report: (issue: ApplicationSnapshotIssue) => void,
): void {
  requireUniqueIds(snapshot.environments, report, "environments");
  requireUniqueIds(snapshot.projects, report, "projects");
  requireUniqueIds(snapshot.workspaces, report, "workspaces");
  requireUniqueIds(snapshot.threads, report, "threads");
  requireUniqueIds(snapshot.groups, report, "groups");
  requireUniqueIds(snapshot.executionTargets, report, "executionTargets");
  requireUniqueIds(snapshot.advisories, report, "advisories");

  const environmentIds = new Set(
    snapshot.environments.map((environment) => environment.id),
  );
  const projectIds = new Set(snapshot.projects.map(({ id }) => id));
  for (const [index, usage] of snapshot.accountUsages.entries()) {
    if (!environmentIds.has(usage.executionEnvironmentId)) report({
      message: "Account usage references an unknown environment.",
      path: ["accountUsages", index, "executionEnvironmentId"],
    });
  }
  for (let index = 0; index < snapshot.workspaces.length; index += 1) {
    if (!environmentIds.has(snapshot.workspaces[index]!.environmentId)) {
      report({
        message: "Workspace references an unknown environment.",
        path: ["workspaces", index, "environmentId"],
      });
    }
    if (!projectIds.has(snapshot.workspaces[index]!.projectId)) {
      report({
        message: "Workspace references an unknown project.",
        path: ["workspaces", index, "projectId"],
      });
    }
  }

  for (let index = 0; index < snapshot.executionTargets.length; index += 1) {
    if (
      !environmentIds.has(snapshot.executionTargets[index]!.environmentId)
    ) {
      report({
        message: "Execution target references an unknown environment.",
        path: ["executionTargets", index, "environmentId"],
      });
    }
  }
  // Environment availability describes its primary execution channel. A
  // target may instead use independently configured operations whose live
  // reachability is checked only when active work starts.

  const targetById = new Map(
    snapshot.executionTargets.map((target) => [target.id, target]),
  );
  if (
    snapshot.defaultNewThreadTargetId !== null &&
    !targetById.get(snapshot.defaultNewThreadTargetId)?.available
  ) {
    report({
      message: "The default new-thread target is not available.",
      path: ["defaultNewThreadTargetId"],
    });
  }

  const workspaceById = new Map(
    snapshot.workspaces.map((workspace) => [workspace.id, workspace]),
  );
  const groupIds = new Set(snapshot.groups.map(({ id }) => id));
  for (let index = 0; index < snapshot.threads.length; index += 1) {
    const thread = snapshot.threads[index]!;
    if (thread.groupId !== null && !groupIds.has(thread.groupId)) {
      report({
        message: "Thread references an unknown group.",
        path: ["threads", index, "groupId"],
      });
    }
    const workspace = workspaceById.get(thread.workspaceId);
    if (!workspace) {
      report({
        message: "Thread references an unknown workspace.",
        path: ["threads", index, "workspaceId"],
      });
    }
    const target = targetById.get(thread.targetId);
    if (!target) {
      report({
        message: "Thread references an unknown execution target.",
        path: ["threads", index, "targetId"],
      });
    } else if (
      workspace &&
      target.environmentId !== workspace.environmentId
    ) {
      report({
        message: "Thread target and workspace environments must match.",
        path: ["threads", index, "targetId"],
      });
    } else if (
      target.backend.brand !== thread.backend.brand ||
      target.backend.label.text !== thread.backend.label.text
    ) {
      report({
        message:
          "Thread and execution-target backend presentation must match.",
        path: ["threads", index, "backend"],
      });
    }
  }

  const taskThreadById = new Map(
    snapshot.threads.map((thread) => [thread.id, thread] as const),
  );
  requireUniqueIds(snapshot.tasks, report, "tasks");
  for (let index = 0; index < snapshot.tasks.length; index += 1) {
    const task = snapshot.tasks[index]!;
    const taskScope = task.scope;
    if (
      task.associatedProjectId !== null &&
      !projectIds.has(task.associatedProjectId)
    ) {
      report({
        message: "Task association references an unknown project.",
        path: ["tasks", index, "associatedProjectId"],
      });
    }
    if (taskScope.kind !== "thread") continue;
    // Archived or otherwise omitted threads remain valid. When a thread is
    // present, the task belongs to the project of the thread's location.
    const thread = taskThreadById.get(taskScope.threadId);
    const threadWorkspace = thread
      ? workspaceById.get(thread.workspaceId)
      : undefined;
    if (
      threadWorkspace &&
      task.associatedProjectId !== threadWorkspace.projectId
    ) {
      report({
        message: "A thread task must belong to the project of its thread's location.",
        path: ["tasks", index, "associatedProjectId"],
      });
    }
  }

  const threadIds = new Set(snapshot.threads.map(({ id }) => id));
  const originChildIds = new Set<string>();
  const sourceByChild = new Map<string, string>();
  for (let index = 0; index < snapshot.forkOrigins.length; index += 1) {
    const origin = snapshot.forkOrigins[index]!;
    if (!threadIds.has(origin.childThreadId)) {
      report({
        message: "Fork origin references an unknown child thread.",
        path: ["forkOrigins", index, "childThreadId"],
      });
    }
    if (
      origin.sourceThreadId !== null &&
      !threadIds.has(origin.sourceThreadId)
    ) {
      report({
        message: "Fork origin references an unknown source thread.",
        path: ["forkOrigins", index, "sourceThreadId"],
      });
    }
    if (origin.sourceThreadId === origin.childThreadId) {
      report({
        message: "A fork origin cannot reference its child as its source.",
        path: ["forkOrigins", index, "sourceThreadId"],
      });
    }
    if (originChildIds.has(origin.childThreadId)) {
      report({
        message: "Fork origin child identifiers must be unique.",
        path: ["forkOrigins", index, "childThreadId"],
      });
    }
    originChildIds.add(origin.childThreadId);
    if (origin.sourceThreadId !== null) {
      sourceByChild.set(origin.childThreadId, origin.sourceThreadId);
    }
  }
  const checkedOrigins = new Set<string>();
  for (const childThreadId of sourceByChild.keys()) {
    if (checkedOrigins.has(childThreadId)) continue;
    const seen = new Set<string>();
    const path: string[] = [];
    let current: string | undefined = childThreadId;
    while (
      current &&
      sourceByChild.has(current) &&
      !checkedOrigins.has(current)
    ) {
      if (seen.has(current)) {
        report({
          message: "Fork origins must not contain an ancestry cycle.",
          path: ["forkOrigins"],
        });
        break;
      }
      seen.add(current);
      path.push(current);
      current = sourceByChild.get(current);
    }
    for (const id of path) checkedOrigins.add(id);
  }
  const placementChildIds = new Set<string>();
  for (let index = 0; index < snapshot.lineagePlacements.length; index += 1) {
    const placement = snapshot.lineagePlacements[index]!;
    if (!originChildIds.has(placement.childThreadId)) {
      report({
        message: "Lineage placement references an unknown fork origin.",
        path: ["lineagePlacements", index, "childThreadId"],
      });
    }
    if (placementChildIds.has(placement.childThreadId)) {
      report({
        message: "Lineage placement child identifiers must be unique.",
        path: ["lineagePlacements", index, "childThreadId"],
      });
    }
    placementChildIds.add(placement.childThreadId);
  }
  for (let index = 0; index < snapshot.forkOrigins.length; index += 1) {
    const childThreadId = snapshot.forkOrigins[index]!.childThreadId;
    if (!placementChildIds.has(childThreadId)) {
      report({
        message: "Every fork origin requires a lineage placement.",
        path: ["forkOrigins", index, "childThreadId"],
      });
    }
  }
  const familySourceIds = new Set<string>();
  for (let index = 0; index < snapshot.lineageFamilies.length; index += 1) {
    const family = snapshot.lineageFamilies[index]!;
    if (!threadIds.has(family.sourceThreadId)) {
      report({
        message:
          "Lineage family summary references an unknown source thread.",
        path: ["lineageFamilies", index, "sourceThreadId"],
      });
    }
    if (familySourceIds.has(family.sourceThreadId)) {
      report({
        message: "Lineage family source identifiers must be unique.",
        path: ["lineageFamilies", index, "sourceThreadId"],
      });
    }
    familySourceIds.add(family.sourceThreadId);
  }
}

export const normalizedApplicationSnapshotSchema =
  normalizedApplicationSnapshotEntitiesSchema.superRefine((snapshot, context) => {
    requireSerializedByteLimit(
      snapshot,
      context,
      MAXIMUM_NORMALIZED_SNAPSHOT_OR_PAGE_BYTES,
      "Normalized application snapshot exceeds the serialized byte limit.",
    );
    reportApplicationSnapshotReferenceIssues(snapshot, ({ message, path }) =>
      context.addIssue({ code: "custom", message, path: [...path] }),
    );
  });
export type NormalizedApplicationSnapshot = z.infer<
  typeof normalizedApplicationSnapshotSchema
>;

export const workpadChangedEventSchema = z.strictObject({
  type: z.literal("workpad_changed"),
  generation: applicationGenerationSchema,
  workpadId: applicationEntityIdSchema,
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  change: z.enum(["document", "draft"]),
});
export type WorkpadChangedEvent = z.infer<typeof workpadChangedEventSchema>;

/** Atomic changes to the principal's group directory and admitted thread memberships. */
export const threadGroupsChangedEventSchema = z.strictObject({
  type: z.literal("thread_groups_changed"),
  generation: applicationGenerationSchema,
  groups: z.array(normalizedThreadGroupSchema.refine(
    (group) => group.activeMemberCount <= group.memberCount,
    { message: "Active members cannot exceed total members." },
  )).min(1).max(MAXIMUM_NEW_THREAD_GROUP_MEMBERS + 1).refine(
    (groups) => new Set(groups.map(({ id }) => id)).size === groups.length,
    { message: "Each affected group must appear only once." },
  ),
  memberships: z.array(z.strictObject({
    threadId: applicationEntityIdSchema,
    groupId: threadGroupIdSchema.nullable(),
    groupAssignmentRevision: safeInventoryCountSchema,
  })).min(1).max(MAXIMUM_NEW_THREAD_GROUP_MEMBERS).refine(
    (memberships) => new Set(memberships.map(({ threadId }) => threadId)).size === memberships.length,
    { message: "Each affected thread must appear only once." },
  ),
});
export type ThreadGroupsChangedEvent = z.infer<typeof threadGroupsChangedEventSchema>;

export const normalizedApplicationEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("account_usages_changed"),
    generation: applicationGenerationSchema,
    accountUsages: backendAccountUsagesSchema,
  }),
  z.strictObject({
    type: z.literal("automation_changed"),
    generation: applicationGenerationSchema,
    automationId: z.uuid(),
    threadId: z.uuid(),
    revision: z.number().int().nonnegative(),
    runsRevision: z.number().int().nonnegative(),
    deleted: z.boolean(),
  }),
  workpadChangedEventSchema,
  threadGroupsChangedEventSchema,
  z.strictObject({
    type: z.literal("snapshot"),
    generation: applicationGenerationSchema,
    snapshot: normalizedApplicationSnapshotSchema,
  }),
  z.strictObject({
    type: z.literal("environment_upsert"),
    generation: applicationGenerationSchema,
    environment: normalizedEnvironmentSummarySchema,
  }),
  z.strictObject({
    type: z.literal("environment_remove"),
    generation: applicationGenerationSchema,
    environmentId: applicationEntityIdSchema,
  }),
  z.strictObject({
    type: z.literal("workspace_upsert"),
    generation: applicationGenerationSchema,
    workspace: normalizedWorkspaceSummarySchema,
  }),
  z.strictObject({
    type: z.literal("workspace_remove"),
    generation: applicationGenerationSchema,
    workspaceId: applicationEntityIdSchema,
  }),
  z.strictObject({
    type: z.literal("thread_upsert"),
    generation: applicationGenerationSchema,
    thread: normalizedApplicationThreadSummarySchema,
  }),
  z.strictObject({
    type: z.literal("thread_remove"),
    generation: applicationGenerationSchema,
    threadId: applicationEntityIdSchema,
  }),
  z.strictObject({
    type: z.literal("task_upsert"),
    generation: applicationGenerationSchema,
    task: associatedTaskSchema,
  }),
  z.strictObject({
    type: z.literal("task_remove"),
    generation: applicationGenerationSchema,
    taskId: applicationEntityIdSchema,
  }),
]);
export type NormalizedApplicationEvent = z.infer<
  typeof normalizedApplicationEventSchema
>;

export const applicationEventIdSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:0|[1-9][0-9]*)$/,
  )
  .max(240)
  .refine((eventId) => {
    const sequence = Number(eventId.slice(eventId.lastIndexOf(".") + 1));
    return Number.isSafeInteger(sequence) && sequence >= 0;
  }, "Application event sequence must be a safe nonnegative integer.");

export const applicationEventEnvelopeSchema = z
  .strictObject({
    eventId: applicationEventIdSchema,
    applicationGeneration: applicationGenerationSchema,
    event: normalizedApplicationEventSchema,
  })
  .superRefine((envelope, context) => {
    if (envelope.applicationGeneration !== envelope.event.generation) {
      context.addIssue({
        code: "custom",
        message: "Envelope and event application generations must match.",
        path: ["applicationGeneration"],
      });
    }
  });
export type ApplicationEventEnvelope = z.infer<
  typeof applicationEventEnvelopeSchema
>;

export const SEDES_CLIENT_PROTOCOL_VERSION = 231 as const;

export const normalizedApplicationSessionSchema = z.strictObject({
  clientProtocolVersion: z.literal(SEDES_CLIENT_PROTOCOL_VERSION),
  /** The server's Sedes product version, for bug reports and mismatch remedies. */
  version: z.string().min(1).max(64),
  csrfToken: z.string().min(1).max(512),
  providerPulseEnabled: z.boolean(),
  experimentalUsageEnabled: z.boolean(),
});
export type NormalizedApplicationSession = z.infer<
  typeof normalizedApplicationSessionSchema
>;
