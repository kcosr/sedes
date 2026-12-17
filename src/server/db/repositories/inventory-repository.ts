import { runBlocksArchiveOrSettleSql } from "./automation-read-sql.js";
import { threadSettlementUnavailableReason } from "../../../shared/thread-settlement.js";
import { restoreStashedComposerText } from "../../domain/stored-composer-text.js";
import { hostExecutionPolicy } from "../../configuration-admin/configuration-execution-policy.js";
import { canonicalLocalWorkspaceRoots } from "../../execution/local-workspace-roots.js";
import { workspaceRootGrant } from "../../execution/workspace-root-grant.js";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { prepareCached } from "../prepared-statements.js";
import { activateParkedOrSettledThread } from "./parked-or-settled-thread-activation.js";
import { MAXIMUM_PROJECT_NAME_LENGTH } from "../../../shared/protocol/domain.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { MAXIMUM_THREAD_STASH_BYTES, type ContextExcerpt } from "../../../shared/protocol/context-excerpts.js";
import { serializedUtf8Bytes } from "../../../shared/protocol/payload.js";
import type { ComposerAttachmentDescriptor } from "../../../shared/protocol/composer-attachments.js";
import type { ThreadReplyViewPreference } from "../../../shared/protocol/conversation.js";
import {
  bulkInventoryActionApplies,
  MAXIMUM_BULK_INVENTORY_TARGETS,
  type BulkInventoryAction,
  type BulkInventoryTarget,
  type UpdateThreadReplyViewPreferenceRequest,
} from "../../../shared/protocol/api.js";
import {
  parseStoredContextExcerpts,
  serializeContextExcerpts,
} from "../context-excerpts-json.js";
import { ComposerAttachmentRepository } from "./composer-attachment-repository.js";
import { WorkpadRepository } from "./workpad-repository.js";
import type { ConversationBindingRecord } from "./conversation-binding-repository.js";
import type { ComposerTaskReference } from "../../../shared/protocol/tasks.js";
import {
  parseStoredTaskReferences,
  resolveDraftTaskReferences,
  serializeTaskReferences,
} from "../composer-tasks-json.js";

function turnActionCanceled(action: "park" | "settle", reason: string): string {
  return `${action === "park" ? "Park" : "Settle"} canceled · ${reason}`;
}

export type TurnActionOutcome = "completed" | "failed" | "interrupted" | "owner_stopped" | "superseded" | "needs_input";

export type InventoryState = "active" | "snoozed" | "parked" | "settled" | "archived";
export const inventoryWakeReasons = [
  "manual", "deadline", "completion", "failure", "needs-input", "activity",
] as const;
export type InventoryWakeReason = (typeof inventoryWakeReasons)[number];

export type InventoryRuntimeWakeSignal = {
  readonly kind: "submission_completion";
  readonly acceptedAt: number;
  readonly completionObservedAt: number | null;
  readonly outcome: "completed" | "interrupted" | "failed";
};

export type InventoryEnvironmentRecord = {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly id: string;
  readonly kind: "local" | "ssh" | "outbound";
  readonly label: string;
  readonly availability: "available" | "unavailable";
  readonly diagnosticCode: string | null;
  readonly revision: number;
  readonly configurationRevision: number;
  readonly configurationFingerprint: string;
  readonly operationsConfigurationRevision: number;
  readonly operationsConfigurationFingerprint: string;
};

export type InventoryWorkspaceRecord = {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
  readonly canonicalPath: string;
  readonly displayName: string;
  readonly availability: "available" | "unavailable";
  readonly trustState: "trusted" | "untrusted";
  readonly revision: number;
  readonly authorityRootId?: string | null;
  readonly environmentConfigurationRevision: number;
  readonly lastOpenedAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

/** The project a location joins when it is first admitted. */
export type InventoryProjectAssignment =
  | {
      readonly kind: "existing";
      readonly projectId: string;
      /**
       * The membership the caller was authorized against. Any location edit
       * since then fails the commit, so authority computed for one membership
       * never admits a location into another.
       */
      readonly expectedMembershipRevision?: number;
    }
  | { readonly kind: "new"; readonly name: string };

type WorkspaceObservation = {
  /** A fresh explicit admission may restore revoked authority for this exact location. */
  readonly rebindAuthority?: true;
  readonly requireExistingProject?: (projectId: string) => void;
  readonly environmentId: string;
  readonly canonicalPath: string;
  readonly displayName: string;
  readonly available: boolean;
  readonly trustState: "trusted" | "untrusted";
  readonly authorityRootId?: string | null;
  readonly environmentConfigurationRevision: number;
  readonly now: number;
};

export type InventoryWorkspaceUpsert = WorkspaceObservation &
  (
    | {
        /** Admission may insert the location; only a new row uses this. */
        readonly project: InventoryProjectAssignment;
        readonly id?: string;
        /**
         * Revives a removed location in its own active project: the user's
         * explicit open, or an agent's open authorized for that project.
         * Without it, a removed location is a `RemovedLocationError`.
         */
        readonly restoreRemoved?: true;
        readonly expectedProjectId?: never;
      }
    | {
        /** Revalidation refreshes this known location and never inserts or revives one. */
        readonly id: string;
        readonly project?: never;
        readonly restoreRemoved?: never;
        readonly expectedProjectId?: never;
      }
    | {
        /** Explicit user restore revives this known location in its own project. */
        readonly id: string;
        readonly project?: never;
        readonly restoreRemoved: true;
        /** The project the restore was validated for; a move since then fails it. */
        readonly expectedProjectId: string;
      }
  );

export type InventoryProjectRecord = {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  /** Changes whenever a location is added, removed, restored, or moved. */
  readonly membershipRevision: number;
  readonly removedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type InventoryProjectLocationRecord = {
  readonly id: string;
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly displayName: string;
  readonly canonicalPath: string;
  readonly available: boolean;
  readonly removedAt: number | null;
  readonly removedWithProject: boolean;
  readonly revision: number;
  readonly threadCount: number;
};

export type InventoryProjectListing = InventoryProjectRecord & {
  readonly taskCount: number;
  readonly workpadCount: number;
  readonly locations: readonly InventoryProjectLocationRecord[];
};

/** Removal blockers recorded in the database. */
export type DurableProjectRemovalBlockerKind =
  "durable_work" | "enabled_schedule" | "live_terminal";

/** A busy runtime is observed in memory by the service, not recorded here. */
export type ProjectRemovalBlockerKind = DurableProjectRemovalBlockerKind | "busy_runtime";

export type ProjectRemovalBlocker<Kind extends ProjectRemovalBlockerKind = ProjectRemovalBlockerKind> = {
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly kind: Kind;
  readonly threadIds: readonly string[];
};

/** An active location as a removal precheck observed it. */
export type ProjectRemovalLocation = {
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly threadIds: readonly string[];
};

export type ProjectRemovalInspection = {
  readonly project: InventoryProjectRecord;
  /** Active locations in the fixed order their fences must run. */
  readonly locations: readonly ProjectRemovalLocation[];
  /** Every durable blocker across every active location, not only the first. */
  readonly blockers: readonly ProjectRemovalBlocker<DurableProjectRemovalBlockerKind>[];
};

export class ProjectRemovalBlockedError extends DomainError {
  constructor(readonly blockers: readonly ProjectRemovalBlocker[]) {
    super(
      "invalid_transition",
      "Resolve running or queued work, enabled schedules, and live terminals in this project's locations before removing it.",
    );
    this.name = "ProjectRemovalBlockedError";
  }
}

/** The known location a directory resolved to when it cannot simply be opened. */
export type InventoryLocationConflict = {
  /** `other_project`: joining the requested project is a move; `project_removed`: its project was removed. */
  readonly reason: "other_project" | "project_removed";
  readonly workspaceId: string;
  readonly locationRevision: number;
  readonly locationRemoved: boolean;
  readonly projectId: string;
  readonly projectName: string;
  readonly projectRevision: number;
};

export class LocationConflictError extends DomainError {
  constructor(readonly conflict: InventoryLocationConflict) {
    super(
      conflict.reason === "other_project" ? "conflict" : "invalid_transition",
      conflict.reason === "other_project"
        ? "This directory already belongs to another project. Move it instead."
        : "The project was removed. Restore it before restoring its locations.",
    );
    this.name = "LocationConflictError";
  }
}

/**
 * Admission found a removed location of an active project without leave to
 * restore it. Restoring changes that project's membership, so it needs the
 * project's own authority.
 */
export class RemovedLocationError extends DomainError {
  constructor(
    readonly location: { readonly workspaceId: string; readonly projectId: string },
  ) {
    super(
      "conflict",
      "This directory is a removed location of an existing project. Restore it in that project.",
    );
    this.name = "RemovedLocationError";
  }
}

function assertProjectName(name: string): void {
  // SQLite length() counts code points, as does string iteration.
  if (name.trim().length === 0 || [...name].length > MAXIMUM_PROJECT_NAME_LENGTH) {
    throw new DomainError(
      "bad_request",
      `A project name must contain 1 to ${MAXIMUM_PROJECT_NAME_LENGTH} characters.`,
    );
  }
}

function sameRemovalLocations(
  left: readonly ProjectRemovalLocation[],
  right: readonly ProjectRemovalLocation[],
): boolean {
  const key = (locations: readonly ProjectRemovalLocation[]) =>
    JSON.stringify(locations.map((location) => [
      location.workspaceId, location.environmentId, location.threadIds,
    ]));
  return key(left) === key(right);
}

// The single-location removal path reports the first blocker in this order.
const locationRemovalMessages: Readonly<Record<DurableProjectRemovalBlockerKind, string>> = {
  durable_work: "Resolve running, queued, or uncertain work before removing this location.",
  enabled_schedule: "Pause scheduled work before removing this location. Restore will leave schedules paused.",
  live_terminal: "End live or interrupted terminals before removing this location.",
};

export type InventoryThreadRecord = {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly id: string;
  readonly environmentId: string;
  readonly workspaceId: string;
  readonly backendInstanceId: string;
  readonly connectionProfileId: string;
  readonly backingState: "unbound" | "creating" | "bound" | "creation_unknown";
  readonly title: string;
  readonly availability:
    "available" | "missing" | "quarantined" | "environment_unavailable";
  readonly reconciliationAt: number | null;
  readonly lastActivityAt: number;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type InventoryPrincipalStateRecord = {
  readonly pendingAction?: "park" | "settle";
  readonly turnActionNotice?: string;
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly inventoryState: InventoryState;
  readonly stateChangedAt: number;
  readonly snoozedAt: number | null;
  readonly snoozedUntil: number | null;
  readonly wokeAt: number | null;
  readonly wakeReason: InventoryWakeReason | null;
  readonly wakeAcknowledgedAt: number | null;
  readonly inventoryRevision: number;
  readonly pinned: 0 | 1;
  readonly pinRevision: number;
  readonly bookmarkRevision: number;
  readonly preferredWorktreeRootId: string | null;
  readonly preferredWorktreeRevision: number;
  readonly wakeReminderText: string | null;
};

export type InventoryDraftRecord = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly text: string;
  readonly selectedSkillId: string | null;
  readonly contextExcerpts: ContextExcerpt[];
  readonly attachments: ComposerAttachmentDescriptor[];
  readonly taskReferences: ComposerTaskReference[];
  readonly updatedAt: number;
  readonly revision: number;
};

export type InventoryStashRecord = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly id: string;
  readonly text: string;
  readonly selectedSkillId: string | null;
  readonly contextExcerpts: ContextExcerpt[];
  readonly attachments: ComposerAttachmentDescriptor[];
  readonly taskReferences: ComposerTaskReference[];
  readonly createdAt: number;
};

export type InventoryThreadAggregate = {
  readonly thread: InventoryThreadRecord;
  readonly inventory: InventoryPrincipalStateRecord;
  readonly draft: InventoryDraftRecord;
};

export type InventoryTransition =
  | { readonly action: "cancel_when_done" }
  | { readonly action: "park" }
  | { readonly action: "unpark" }
  | { readonly action: "settle" }
  | { readonly action: "unsettle" }
  | {
      readonly action: "snooze";
      readonly snoozedUntil: number;
      readonly wakeReminderText?: string | null;
    }
  | { readonly action: "wake" }
  | { readonly action: "archive" }
  | { readonly action: "restore" };

const environmentColumns = `
  tenant_id AS tenantId,
  owner_principal_id AS ownerPrincipalId,
  id, kind, label, availability,
  diagnostic_code AS diagnosticCode,
  revision,
  configuration_revision AS configurationRevision,
  configuration_fingerprint AS configurationFingerprint,
  operations_configuration_revision AS operationsConfigurationRevision,
  operations_configuration_fingerprint AS operationsConfigurationFingerprint
`;
const workspaceColumns = `
  tenant_id AS tenantId,
  owner_principal_id AS ownerPrincipalId,
  environment_id AS environmentId,
  id, project_id AS projectId,
  canonical_path AS canonicalPath,
  display_name AS displayName,
  availability, trust_state AS trustState, revision,
  authority_root_id AS authorityRootId,
  environment_configuration_revision AS environmentConfigurationRevision,
  last_opened_at AS lastOpenedAt,
  created_at AS createdAt, updated_at AS updatedAt
`;
const projectColumns = `
  tenant_id AS tenantId,
  owner_principal_id AS ownerPrincipalId,
  id, name, revision,
  membership_revision AS membershipRevision,
  removed_at AS removedAt,
  created_at AS createdAt, updated_at AS updatedAt
`;
const threadColumns = `
  tenant_id AS tenantId,
  owner_principal_id AS ownerPrincipalId,
  id, environment_id AS environmentId,
  workspace_id AS workspaceId,
  (SELECT project_id FROM workspaces AS location WHERE location.tenant_id=application_threads.tenant_id AND location.owner_principal_id=application_threads.owner_principal_id AND location.id=application_threads.workspace_id) AS projectId,
  backend_instance_id AS backendInstanceId,
  connection_profile_id AS connectionProfileId,
  backing_state AS backingState, title, availability,
  reconciliation_at AS reconciliationAt,
  last_activity_at AS lastActivityAt,
  revision, created_at AS createdAt, updated_at AS updatedAt
`;
interface InventoryRow {
  tenant_id: string;
  principal_id: string;
  thread_id: string;
  inventory_state: InventoryState;
  state_changed_at: number;
  snoozed_at: number | null;
  snoozed_until: number | null;
  woke_at: number | null;
  wake_reason: InventoryWakeReason | null;
  wake_acknowledged_at: number | null;
  inventory_revision: number;
  pinned: 0 | 1;
  pin_revision: number;
  bookmark_revision: number;
  preferred_worktree_root_id: string | null;
  preferred_worktree_revision: number;
  wake_reminder_text: string | null;
  turn_action: "park" | "settle" | null;
  turn_action_notice: string | null;
}

const draftColumns = `
  tenant_id AS tenantId, principal_id AS principalId,
  thread_id AS threadId, text, selected_skill_id AS selectedSkillId,
  context_excerpts_json AS contextExcerptsJson,
  task_references_json AS taskReferencesJson,
  updated_at AS updatedAt, revision
`;
const stashColumns = `
  tenant_id AS tenantId, principal_id AS principalId,
  thread_id AS threadId, id, text, selected_skill_id AS selectedSkillId,
  context_excerpts_json AS contextExcerptsJson,
  task_references_json AS taskReferencesJson,
  created_at AS createdAt
`;

type InventoryDraftRow = Omit<
  InventoryDraftRecord,
  "contextExcerpts" | "attachments" | "taskReferences"
> & {
  readonly contextExcerptsJson: string;
  readonly taskReferencesJson: string;
};
type InventoryStashRow = Omit<
  InventoryStashRecord,
  "contextExcerpts" | "attachments" | "taskReferences"
> & {
  readonly contextExcerptsJson: string;
  readonly taskReferencesJson: string;
};

function hydrateDraft(
  row: InventoryDraftRow,
  attachments: ComposerAttachmentDescriptor[],
): InventoryDraftRecord {
  return {
    ...row,
    contextExcerpts: parseStoredContextExcerpts(row.contextExcerptsJson),
    taskReferences: parseStoredTaskReferences(row.taskReferencesJson),
    attachments,
  };
}

function hydrateStash(
  row: InventoryStashRow,
  attachments: ComposerAttachmentDescriptor[],
): InventoryStashRecord {
  return {
    ...row,
    contextExcerpts: parseStoredContextExcerpts(row.contextExcerptsJson),
    taskReferences: parseStoredTaskReferences(row.taskReferencesJson),
    attachments,
  };
}

type MutationReceipt = {
  readonly threadId: string;
  readonly operationKind: string;
  readonly requestFingerprint: string;
  readonly resultJson: string;
};

type ArchiveThreadsReceiptResult = {
  readonly version: 1 | 2;
  readonly threadIds: readonly string[];
  /**
   * Task ids moved up-scope by the archive's open-task disposition. Version-1
   * receipts predate schema 24 and moved nothing; they parse to an empty
   * list.
   */
  readonly movedTaskIds: readonly string[];
};

type BulkInventoryReceiptResult = {
  readonly version: 1;
  readonly targetThreadIds: readonly string[];
  readonly changedThreadIds: readonly string[];
  readonly movedTaskIds: readonly string[];
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseArchiveThreadsReceiptResult(
  value: string,
  rootThreadId: string,
): ArchiveThreadsReceiptResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("archive_threads_receipt_invalid");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !("version" in parsed) ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    Object.keys(parsed).length !== (parsed.version === 1 ? 2 : 3) ||
    !("threadIds" in parsed) ||
    !Array.isArray(parsed.threadIds) ||
    parsed.threadIds.length < 1 ||
    parsed.threadIds.length > 10_000 ||
    parsed.threadIds[0] !== rootThreadId ||
    parsed.threadIds.some(
      (threadId) =>
        typeof threadId !== "string" || !UUID_PATTERN.test(threadId),
    ) ||
    new Set(parsed.threadIds).size !== parsed.threadIds.length
  ) {
    throw new Error("archive_threads_receipt_invalid");
  }
  let movedTaskIds: readonly string[] = [];
  if (parsed.version === 2) {
    const moved = (parsed as { movedTaskIds?: unknown }).movedTaskIds;
    if (
      !Array.isArray(moved) ||
      moved.length > 10_000 ||
      moved.some(
        (taskId) => typeof taskId !== "string" || !UUID_PATTERN.test(taskId),
      ) ||
      new Set(moved).size !== moved.length
    ) {
      throw new Error("archive_threads_receipt_invalid");
    }
    movedTaskIds = moved as readonly string[];
  }
  return {
    version: parsed.version,
    threadIds: parsed.threadIds as readonly string[],
    movedTaskIds,
  };
}

function parseBulkInventoryReceiptResult(
  value: string,
  anchorThreadId: string,
): BulkInventoryReceiptResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("bulk_inventory_receipt_invalid");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !("version" in parsed) ||
    parsed.version !== 1 ||
    Object.keys(parsed).length !== 4 ||
    !("targetThreadIds" in parsed) ||
    !("changedThreadIds" in parsed) ||
    !("movedTaskIds" in parsed) ||
    !Array.isArray(parsed.targetThreadIds) ||
    parsed.targetThreadIds.length < 2 ||
    parsed.targetThreadIds.length > MAXIMUM_BULK_INVENTORY_TARGETS ||
    !(parsed.targetThreadIds as unknown[]).includes(anchorThreadId) ||
    parsed.targetThreadIds.some(
      (threadId) =>
        typeof threadId !== "string" || !UUID_PATTERN.test(threadId),
    ) ||
    new Set(parsed.targetThreadIds).size !== parsed.targetThreadIds.length ||
    !Array.isArray(parsed.changedThreadIds) ||
    parsed.changedThreadIds.some(
      (threadId) =>
        typeof threadId !== "string" ||
        !(parsed.targetThreadIds as unknown[]).includes(threadId),
    ) ||
    new Set(parsed.changedThreadIds).size !== parsed.changedThreadIds.length ||
    !Array.isArray(parsed.movedTaskIds) ||
    parsed.movedTaskIds.length > 10_000 ||
    parsed.movedTaskIds.some(
      (taskId) => typeof taskId !== "string" || !UUID_PATTERN.test(taskId),
    ) ||
    new Set(parsed.movedTaskIds).size !== parsed.movedTaskIds.length
  ) {
    throw new Error("bulk_inventory_receipt_invalid");
  }
  return parsed as BulkInventoryReceiptResult;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function threadRenameFingerprint(threadId: string, title: string): string {
  return fingerprint(["rename_thread", threadId, title]);
}

// Stable hash inputs preserve receipts committed before the inventory rename.
const parkThreadReceiptSeed = "settle_thread";

function inventoryActionReceiptToken(action: "park" | "unpark"): string {
  return action === "park" ? "settle" : "unsettle";
}

/**
 * Archive, park, and bulk receipts hash the open-task disposition. Moving
 * open tasks up to their thread's project was "move_to_workspace" before
 * projects existed. The persisted request fingerprints keep that token.
 */
function storedDispositionToken(
  disposition: "move_to_project" | "move_to_global" | "complete" | "keep",
): string {
  return disposition === "move_to_project" ? "move_to_workspace" : disposition;
}

/** Non-default archive side effects participate in mutation replay identity. */
function archiveThreadsFingerprint(
  threadId: string,
  input: {
    readonly expectedRevision: number;
    readonly includeDescendants: boolean;
    readonly expectedPendingQuestionCount?: number;
    readonly expectedStashedPromptCount?: number;
    readonly expectedOpenTaskSnapshot?: string;
    readonly openTaskDisposition?:
      "move_to_project" | "move_to_global" | "complete" | "keep";
    readonly executionWorkspaceDisposition?:
      | { readonly kind: "keep" }
      | {
          readonly kind: "delete";
          readonly expectedRevision: number;
          readonly operationId: string;
        };
  },
): string {
  const disposition = input.openTaskDisposition ?? "keep";
  return fingerprint([
    "archive_threads",
    threadId,
    input.expectedRevision,
    input.includeDescendants,
    ...(input.expectedPendingQuestionCount === undefined ? [] : [{ pendingQuestions: input.expectedPendingQuestionCount }]),
    ...(input.expectedStashedPromptCount === undefined
      ? []
      : [input.expectedStashedPromptCount]),
    ...(disposition === "keep" ? [] : [storedDispositionToken(disposition)]),
    ...(input.expectedOpenTaskSnapshot === undefined
      ? []
      : [input.expectedOpenTaskSnapshot]),
    ...(input.executionWorkspaceDisposition?.kind === "delete"
      ? [input.executionWorkspaceDisposition]
      : []),
  ]);
}

function bulkInventoryFingerprint(input: {
  readonly action: BulkInventoryAction;
  readonly targets: readonly BulkInventoryTarget[];
  readonly expectedPendingQuestionCount?: number;
  readonly expectedStashedPromptCount?: number;
  readonly expectedOpenTaskCount?: number;
  readonly expectedOpenTaskSnapshot?: string;
  readonly openTaskDisposition?:
    "move_to_project" | "move_to_global" | "complete" | "keep";
}): string {
  const disposition = input.openTaskDisposition ?? "keep";
  const canonicalTargets = input.targets
    .map(
      ({ threadId, expectedRevision }) => [threadId, expectedRevision] as const,
    )
    .toSorted(([left], [right]) => left.localeCompare(right));
  return fingerprint([
    input.action === "settle" || input.action === "unsettle" ? "settled_bulk_inventory_transition" : "bulk_inventory_transition",
    input.action === "park" || input.action === "unpark" ? inventoryActionReceiptToken(input.action) : input.action,
    canonicalTargets,
    ...(input.expectedPendingQuestionCount === undefined ? [] : [{ pendingQuestions: input.expectedPendingQuestionCount }]),
    ...(input.expectedStashedPromptCount === undefined
      ? []
      : [input.expectedStashedPromptCount]),
    ...(input.expectedOpenTaskCount === undefined
      ? []
      : [input.expectedOpenTaskCount]),
    storedDispositionToken(disposition),
    ...(input.expectedOpenTaskSnapshot === undefined
      ? []
      : [input.expectedOpenTaskSnapshot]),
  ]);
}

export class InventoryRepository {
  readonly #attachments: ComposerAttachmentRepository;

  constructor(
    readonly database: Database.Database,
    readonly currentInventoryTurn?: (scope: RequestScope, threadId: string) => string | undefined,
  ) {
    this.#attachments = new ComposerAttachmentRepository(database);
  }

  getEnvironment(
    scope: RequestScope,
    environmentId: string,
  ): InventoryEnvironmentRecord {
    const row = prepareCached(this.database,
        `
          SELECT ${environmentColumns}
          FROM execution_environments
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, environmentId) as
      InventoryEnvironmentRecord | undefined;
    if (!row) {
      throw new DomainError(
        "not_found",
        "The execution environment was not found.",
      );
    }
    return row;
  }

  listEnvironments(scope: RequestScope): InventoryEnvironmentRecord[] {
    // Configuration controls admission, while retained workspaces (including
    // unavailable ones) keep their environment labels and history addressable.
    // Availability diagnostics are observations, not configuration membership.
    return prepareCached(this.database,
        `
          WITH configuration AS (
            SELECT configuration_json
            FROM principal_execution_configuration
            WHERE tenant_id = ? AND owner_principal_id = ?
          ), configured_environments AS (
            SELECT json_extract(value, '$.id') AS id
            FROM configuration, json_each(configuration_json, '$.executionEnvironments')
          )
          SELECT ${environmentColumns}
          FROM execution_environments AS environment
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND (
              NOT EXISTS (SELECT 1 FROM configuration)
              OR id IN (SELECT id FROM configured_environments)
              OR EXISTS (
                SELECT 1 FROM workspaces AS workspace
                WHERE workspace.tenant_id = environment.tenant_id
                  AND workspace.owner_principal_id = environment.owner_principal_id
                  AND workspace.environment_id = environment.id
              )
            )
          ORDER BY kind, id
        `,
      )
      .all(scope.tenantId, scope.principalId, scope.tenantId, scope.principalId) as InventoryEnvironmentRecord[];
  }

  getLocalEnvironment(scope: RequestScope): InventoryEnvironmentRecord {
    const rows = prepareCached(this.database,
        `
          SELECT ${environmentColumns}
          FROM execution_environments
          WHERE tenant_id = ? AND owner_principal_id = ? AND kind = 'local'
          ORDER BY id
        `,
      )
      .all(scope.tenantId, scope.principalId) as InventoryEnvironmentRecord[];
    if (rows.length !== 1 || !rows[0]) {
      throw new DomainError(
        "conflict",
        "The principal must have exactly one Local execution environment.",
      );
    }
    return rows[0];
  }

  updateEnvironmentAvailability(
    scope: RequestScope,
    environmentId: string,
    input: {
      readonly available: boolean;
      readonly diagnosticCode?: string;
      readonly now: number;
    },
  ): InventoryEnvironmentRecord {
    const current = this.getEnvironment(scope, environmentId);
    const availability = input.available ? "available" : "unavailable";
    const diagnosticCode = input.available
      ? null
      : (input.diagnosticCode ?? "environment_unavailable");
    if (
      current.availability === availability &&
      current.diagnosticCode === diagnosticCode
    ) {
      return current;
    }
    this.database.transaction(() => {
      prepareCached(this.database,
          `
            UPDATE execution_environments
            SET availability = ?, diagnostic_code = ?, revision = revision + 1,
              updated_at = ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
          `,
        )
        .run(
          availability,
          diagnosticCode,
          input.now,
          scope.tenantId,
          scope.principalId,
          environmentId,
        );
      if (input.available) {
        prepareCached(this.database,
            `
              UPDATE application_threads
              SET availability = 'available', revision = revision + 1,
                updated_at = ?
              WHERE tenant_id = ? AND owner_principal_id = ?
                AND environment_id = ?
                AND availability = 'environment_unavailable'
            `,
          )
          .run(input.now, scope.tenantId, scope.principalId, environmentId);
      }
      this.#bumpGeneration(scope);
    })();
    return this.getEnvironment(scope, environmentId);
  }

  workspaceAuthorityIsCurrent(scope: RequestScope, workspace: InventoryWorkspaceRecord): boolean {
    const environment = this.getEnvironment(scope, workspace.environmentId);
    const desired = this.#workspaceRoots(scope, environment);
    if (!desired) return !workspace.authorityRootId && workspace.environmentConfigurationRevision === environment.configurationRevision;
    return !!workspaceRootGrant(desired, workspace.canonicalPath, {
      ...(workspace.authorityRootId && { authorityRootId: workspace.authorityRootId }),
      authorityRevision: workspace.environmentConfigurationRevision,
    });
  }

  #workspaceRoots(scope: RequestScope, environment: InventoryEnvironmentRecord) {
    const roots = hostExecutionPolicy(this.database, scope, environment.id)?.snapshot.roots;
    return roots && environment.kind === "local" ? canonicalLocalWorkspaceRoots(roots) : roots;
  }

  upsertWorkspace(
    scope: RequestScope,
    input: InventoryWorkspaceUpsert,
  ): InventoryWorkspaceRecord {
    const environment = this.getEnvironment(scope, input.environmentId);
    return this.database.transaction(() => {
      const existing = prepareCached(this.database,
          `
            SELECT ${workspaceColumns}
            FROM workspaces
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND environment_id = ? AND canonical_path = ?
          `,
        )
        .get(
          scope.tenantId,
          scope.principalId,
          input.environmentId,
          input.canonicalPath,
        ) as InventoryWorkspaceRecord | undefined;
      if (input.authorityRootId) {
        const roots = this.#workspaceRoots(scope, environment);
        if (!roots || !workspaceRootGrant(roots, input.canonicalPath, { authorityRootId: input.authorityRootId, authorityRevision: input.environmentConfigurationRevision })) {
          throw new DomainError("conflict", "The workspace root changed during admission.");
        }
        if (existing?.authorityRootId && workspaceRootGrant(roots, input.canonicalPath, {
          authorityRootId: existing.authorityRootId, authorityRevision: existing.environmentConfigurationRevision,
        })) {
          input = { ...input, authorityRootId: existing.authorityRootId, environmentConfigurationRevision: existing.environmentConfigurationRevision };
        } else if (existing && !input.rebindAuthority) {
          throw new DomainError("conflict", "Reopen this workspace to authorize its current root.");
        }
      } else if (existing?.authorityRootId) {
        throw new DomainError("conflict", "Workspace revalidation must retain its root grant.");
      }
      if (!existing) {
        if (!input.project) {
          throw new DomainError("not_found", "The workspace was not found.");
        }
        const projectId = this.#admitProject(scope, input.project, input.now);
        const id = input.id ?? randomUUID();
        prepareCached(this.database,
            `
              INSERT INTO workspaces(
                tenant_id, owner_principal_id, environment_id, id, project_id,
                canonical_path, display_name, availability, trust_state,
                revision, authority_root_id, environment_configuration_revision,
                last_opened_at, created_at, updated_at
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
            `,
          )
          .run(
            scope.tenantId,
            scope.principalId,
            input.environmentId,
            id,
            projectId,
            input.canonicalPath,
            input.displayName,
            input.available ? "available" : "unavailable",
            input.trustState,
            input.authorityRootId ?? null,
            input.environmentConfigurationRevision,
            input.now,
            input.now,
            input.now,
          );
        this.#touchProjectMembership(scope, projectId, input.now);
        this.#bumpGeneration(scope);
        return this.getWorkspace(scope, id);
      }
      if (!input.project && existing.id !== input.id) {
        throw new DomainError(
          "conflict",
          "The validated workspace identity changed.",
        );
      }
      if (
        input.expectedProjectId !== undefined &&
        existing.projectId !== input.expectedProjectId
      ) {
        throw new DomainError(
          "conflict",
          "The location moved to another project. Refresh and try again.",
        );
      }
      const removed = this.isWorkspaceRemoved(scope, existing.id);
      // Revalidation never revives a location.
      if (removed && !input.project && !input.restoreRemoved) {
        this.assertWorkspaceActive(scope, existing.id);
      }
      const project = this.#project(scope, existing.projectId);
      const conflict = (reason: InventoryLocationConflict["reason"]) =>
        new LocationConflictError({
          reason,
          workspaceId: existing.id,
          locationRevision: existing.revision,
          locationRemoved: removed,
          projectId: project.id,
          projectName: project.name,
          projectRevision: project.revision,
        });
      // Only a removed location can belong to a removed project.
      if (project.removedAt !== null) throw conflict("project_removed");
      if (input.project?.kind === "existing") {
        // An existing location keeps its project; joining another one is a move.
        if (input.project.projectId !== existing.projectId) {
          throw conflict("other_project");
        }
        if (input.project.expectedMembershipRevision !== undefined) {
          this.#assertProjectMembershipRevision(
            project,
            input.project.expectedMembershipRevision,
          );
        }
      }
      // Admission without leave to restore leaves the location removed.
      if (removed && !input.restoreRemoved) {
        throw new RemovedLocationError({
          workspaceId: existing.id,
          projectId: project.id,
        });
      }
      input.requireExistingProject?.(existing.projectId);
      const availability = input.available ? "available" : "unavailable";
      const changed =
        removed ||
        existing.displayName !== input.displayName ||
        existing.availability !== availability ||
        existing.trustState !== input.trustState ||
        existing.authorityRootId !== (input.authorityRootId ?? null) ||
        existing.environmentConfigurationRevision !==
          input.environmentConfigurationRevision;
      prepareCached(this.database,
          `
            UPDATE workspaces
            SET removed_at = NULL, removed_with_project = 0,
              display_name = ?, availability = ?, trust_state = ?,
              authority_root_id = ?, environment_configuration_revision = ?,
              last_opened_at = ?, updated_at = ?,
              revision = revision + ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
          `,
        )
        .run(
          input.displayName,
          availability,
          input.trustState,
          input.authorityRootId ?? null,
          input.environmentConfigurationRevision,
          input.now,
          input.now,
          changed ? 1 : 0,
          scope.tenantId,
          scope.principalId,
          existing.id,
        );
      if (input.rebindAuthority && input.authorityRootId) {
        // The retained checkout belongs to this exact scoped source. A fresh admission
        // restores its access without changing the allocation's lifecycle or clone identity.
        prepareCached(this.database, `
          UPDATE pi_sandbox_allocations SET source_authority_root_id = ?, source_authority_generation = ?
          WHERE tenant_id = ? AND owner_principal_id = ? AND execution_environment_id = ?
            AND source_workspace_id = ? AND source_canonical_path = ?
            AND (source_authority_root_id IS NOT ? OR source_authority_generation IS NOT ?)
        `).run(input.authorityRootId, input.environmentConfigurationRevision,
          scope.tenantId, scope.principalId, input.environmentId, existing.id, existing.canonicalPath,
          input.authorityRootId, input.environmentConfigurationRevision);
      }
      if (removed) this.#touchProjectMembership(scope, existing.projectId, input.now);
      if (changed) this.#bumpGeneration(scope);
      return this.getWorkspace(scope, existing.id);
    })();
  }

  getWorkspace(
    scope: RequestScope,
    workspaceId: string,
  ): InventoryWorkspaceRecord {
    const row = prepareCached(this.database,
        `
          SELECT ${workspaceColumns}
          FROM workspaces
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, workspaceId) as
      InventoryWorkspaceRecord | undefined;
    if (!row)
      throw new DomainError("not_found", "The workspace was not found.");
    return row;
  }

  isWorkspaceRemoved(scope: RequestScope, workspaceId: string): boolean {
    const row = prepareCached(this.database, `SELECT removed_at AS removedAt FROM workspaces
      WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
      .get(scope.tenantId, scope.principalId, workspaceId) as { removedAt: number | null } | undefined;
    if (!row) throw new DomainError("not_found", "The project was not found.");
    return row.removedAt !== null;
  }

  isProjectRemoved(scope: RequestScope, projectId: string): boolean {
    const row = prepareCached(this.database, `SELECT removed_at AS removedAt FROM projects
      WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
      .get(scope.tenantId, scope.principalId, projectId) as { removedAt: number | null } | undefined;
    if (!row) throw new DomainError("not_found", "The project was not found.");
    return row.removedAt !== null;
  }

  assertWorkspaceActive(scope: RequestScope, workspaceId: string): void {
    if (this.isWorkspaceRemoved(scope, workspaceId)) {
      throw new DomainError("invalid_transition", "This location was removed. Restore it in Settings → Projects before starting new work.");
    }
  }

  listWorkspaces(scope: RequestScope): InventoryWorkspaceRecord[] {
    return prepareCached(this.database, `SELECT ${workspaceColumns} FROM workspaces
      WHERE tenant_id = ? AND owner_principal_id = ? AND removed_at IS NULL
      ORDER BY last_opened_at DESC, id`)
      .all(scope.tenantId, scope.principalId) as InventoryWorkspaceRecord[];
  }

  listThreadIdsForWorkspace(scope: RequestScope, workspaceId: string): string[] {
    this.getWorkspace(scope, workspaceId);
    return this.#threadIdsForWorkspace(scope, workspaceId);
  }

  assertWorkspaceRemovable(scope: RequestScope, workspaceId: string, input: {
    readonly expectedRevision: number;
    readonly expectedThreadIds: readonly string[];
  }): void {
    const workspace = this.getWorkspace(scope, workspaceId);
    if (this.isWorkspaceRemoved(scope, workspaceId)) return;
    if (workspace.revision !== input.expectedRevision) {
      throw new DomainError("conflict", "The location changed. Refresh and try again.");
    }
    const threadIds = this.listThreadIdsForWorkspace(scope, workspaceId);
    if (JSON.stringify(threadIds) !== JSON.stringify(input.expectedThreadIds)) {
      throw new DomainError("conflict", "The location's threads changed. Refresh and try again.");
    }
    const [blocker] = this.#locationRemovalBlockers(scope, {
      workspaceId, environmentId: workspace.environmentId, threadIds,
    });
    if (blocker) throw new DomainError("invalid_transition", locationRemovalMessages[blocker.kind]);
  }

  /** Removes one location; its project stays active even when it was the last. */
  removeWorkspace(scope: RequestScope, workspaceId: string, input: {
    readonly expectedRevision: number;
    readonly expectedThreadIds: readonly string[];
    readonly now: number;
  }): void {
    this.database.transaction(() => {
      this.assertWorkspaceRemovable(scope, workspaceId, input);
      if (this.isWorkspaceRemoved(scope, workspaceId)) return;
      prepareCached(this.database, `UPDATE workspaces SET removed_at = ?, removed_with_project = 0,
        revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
        .run(input.now, input.now, scope.tenantId, scope.principalId, workspaceId);
      this.#touchProjectMembership(scope, this.getWorkspace(scope, workspaceId).projectId, input.now);
      this.#bumpGeneration(scope);
    })();
  }

  /** Active projects, including empty ones, without their locations. */
  listActiveProjects(scope: RequestScope): InventoryProjectRecord[] {
    return prepareCached(this.database, `SELECT ${projectColumns} FROM projects
      WHERE tenant_id = ? AND owner_principal_id = ? AND removed_at IS NULL
      ORDER BY name COLLATE NOCASE, id`)
      .all(scope.tenantId, scope.principalId) as InventoryProjectRecord[];
  }

  /** Every project with every location, including removed ones. */
  listProjects(scope: RequestScope): InventoryProjectListing[] {
    return this.#projectListings(scope);
  }

  getProject(scope: RequestScope, projectId: string): InventoryProjectListing {
    const [project] = this.#projectListings(scope, projectId);
    if (!project) throw new DomainError("not_found", "The project was not found.");
    return project;
  }

  /** Thread IDs of the project's active locations, in ID order. */
  listActiveThreadIdsForProject(scope: RequestScope, projectId: string): string[] {
    this.#project(scope, projectId);
    return (prepareCached(this.database, `SELECT thread.id FROM application_threads AS thread
      JOIN workspaces AS workspace ON workspace.tenant_id = thread.tenant_id
        AND workspace.owner_principal_id = thread.owner_principal_id AND workspace.id = thread.workspace_id
      WHERE thread.tenant_id = ? AND thread.owner_principal_id = ?
        AND workspace.project_id = ? AND workspace.removed_at IS NULL
      ORDER BY thread.id`)
      .all(scope.tenantId, scope.principalId, projectId) as Array<{ id: string }>).map(row => row.id);
  }

  renameProject(scope: RequestScope, projectId: string, input: {
    readonly name: string;
    readonly expectedRevision: number;
    readonly now: number;
  }): InventoryProjectListing {
    assertProjectName(input.name);
    this.database.transaction(() => {
      const project = this.#project(scope, projectId);
      this.#assertProjectRevision(project, input.expectedRevision);
      if (project.removedAt !== null) {
        throw new DomainError("invalid_transition", "Restore the project before renaming it.");
      }
      if (project.name === input.name) return;
      prepareCached(this.database, `UPDATE projects SET name = ?, revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
        .run(input.name, input.now, scope.tenantId, scope.principalId, projectId);
      this.#bumpGeneration(scope);
    })();
    return this.getProject(scope, projectId);
  }

  /**
   * Moves one location, active or removed, into another project. Runtime and
   * active-turn checks belong to the caller; this commit rechecks the
   * location's revision and thread set and its durable work.
   */
  moveWorkspaceToProject(scope: RequestScope, workspaceId: string, input: {
    readonly target: InventoryProjectAssignment;
    readonly expectedRevision: number;
    readonly expectedThreadIds: readonly string[];
    readonly now: number;
  }): InventoryWorkspaceRecord {
    if (input.target.kind === "new") assertProjectName(input.target.name);
    return this.database.transaction(() => {
      const workspace = this.getWorkspace(scope, workspaceId);
      if (workspace.revision !== input.expectedRevision) {
        throw new DomainError("conflict", "The location changed. Refresh and try again.");
      }
      const threadIds = this.#threadIdsForWorkspace(scope, workspaceId);
      if (JSON.stringify(threadIds) !== JSON.stringify(input.expectedThreadIds)) {
        throw new DomainError("conflict", "The location's threads changed. Refresh and try again.");
      }
      if (input.target.kind === "existing" && input.target.projectId === workspace.projectId) {
        throw new DomainError("bad_request", "The location already belongs to that project.");
      }
      if (
        !this.isWorkspaceRemoved(scope, workspaceId) &&
        this.findArchiveDurablyBlockedThreadIds(scope, threadIds).size > 0
      ) {
        throw new DomainError("invalid_transition", "Resolve running, queued, or uncertain work before moving this location.");
      }
      const projectId = this.#admitProject(scope, input.target, input.now);
      prepareCached(this.database, `UPDATE workspaces SET project_id = ?, removed_with_project = 0,
        revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
        .run(projectId, input.now, scope.tenantId, scope.principalId, workspaceId);
      this.#touchProjectMembership(scope, workspace.projectId, input.now);
      this.#touchProjectMembership(scope, projectId, input.now);
      this.#bumpGeneration(scope);
      return this.getWorkspace(scope, workspaceId);
    })();
  }

  /**
   * Moves every location of the source, active and removed, and every
   * project Task and Workpad into the target, then deletes the emptied
   * source. This cannot be undone. Runtime and active-turn checks belong to
   * the caller. Each moved Workpad gets a revision recording its new scope.
   */
  mergeProject(scope: RequestScope, sourceProjectId: string, input: {
    readonly targetProjectId: string;
    readonly expectedSourceMembershipRevision: number;
    readonly expectedTargetMembershipRevision: number;
    /** Threads of the source's active locations, as listActiveThreadIdsForProject returns them. */
    readonly expectedThreadIds: readonly string[];
    readonly now: number;
  }): {
    readonly project: InventoryProjectListing;
    readonly movedTaskIds: readonly string[];
    readonly movedWorkpads: readonly { readonly id: string; readonly revision: number }[];
  } {
    if (sourceProjectId === input.targetProjectId) {
      throw new DomainError("bad_request", "A project cannot be merged into itself.");
    }
    const moved = this.database.transaction(() => {
      const source = this.#project(scope, sourceProjectId);
      const target = this.#project(scope, input.targetProjectId);
      this.#assertProjectMembershipRevision(source, input.expectedSourceMembershipRevision);
      this.#assertProjectMembershipRevision(target, input.expectedTargetMembershipRevision);
      if (target.removedAt !== null) {
        throw new DomainError("invalid_transition", "The project was removed. Restore it before adding locations to it.");
      }
      const threadIds = this.listActiveThreadIdsForProject(scope, sourceProjectId);
      if (JSON.stringify(threadIds) !== JSON.stringify(input.expectedThreadIds)) {
        throw new DomainError("conflict", "The project's threads changed. Refresh and try again.");
      }
      if (this.findArchiveDurablyBlockedThreadIds(scope, threadIds).size > 0) {
        throw new DomainError("invalid_transition", "Resolve running, queued, or uncertain work before merging this project.");
      }
      prepareCached(this.database, `UPDATE workspaces SET project_id = ?, removed_with_project = 0,
        revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND project_id = ?`)
        .run(target.id, input.now, scope.tenantId, scope.principalId, source.id);
      this.#touchProjectMembership(scope, target.id, input.now);
      const movedTaskIds = (prepareCached(this.database, `UPDATE tasks SET project_id = ?,
        revision = revision + 1, updated_at = max(updated_at, ?)
        WHERE tenant_id = ? AND owner_principal_id = ? AND scope_kind = 'project' AND project_id = ?
        RETURNING id`)
        .all(target.id, input.now, scope.tenantId, scope.principalId, source.id) as Array<{ id: string }>)
        .map(({ id }) => id).sort();
      const workpads = new WorkpadRepository(this.database);
      const movedWorkpads = (prepareCached(this.database, `SELECT id, revision FROM workpads
        WHERE tenant_id = ? AND owner_principal_id = ? AND scope_kind = 'project' AND project_id = ?
        ORDER BY id`)
        .all(scope.tenantId, scope.principalId, source.id) as Array<{ id: string; revision: number }>)
        .map(({ id, revision }) => {
          const pad = workpads.update(scope, id, {
            expectedRevision: revision, scope: { kind: "project", projectId: target.id },
          }, { kind: "user" }, input.now);
          return { id: pad.id, revision: pad.revision };
        });
      prepareCached(this.database, `DELETE FROM projects
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
        .run(scope.tenantId, scope.principalId, source.id);
      this.#bumpGeneration(scope);
      return { movedTaskIds, movedWorkpads };
    })();
    return { project: this.getProject(scope, input.targetProjectId), ...moved };
  }

  /**
   * Removal precheck: verifies the expected revisions and reports the active
   * locations to fence plus every blocker across all of them.
   */
  inspectProjectRemoval(scope: RequestScope, projectId: string, input: {
    readonly expectedRevision: number;
    readonly expectedMembershipRevision: number;
  }): ProjectRemovalInspection {
    const project = this.#project(scope, projectId);
    this.#assertProjectRevision(project, input.expectedRevision);
    this.#assertProjectMembershipRevision(project, input.expectedMembershipRevision);
    const locations = this.#activeLocations(scope, projectId);
    return {
      project,
      locations,
      blockers: locations.flatMap((location) => this.#locationRemovalBlockers(scope, location)),
    };
  }

  /**
   * Removal commit, run after the caller has fenced every location the
   * precheck returned. Removes those locations with the project.
   */
  removeProject(scope: RequestScope, projectId: string, input: {
    readonly expectedRevision: number;
    readonly expectedMembershipRevision: number;
    readonly expectedLocations: readonly ProjectRemovalLocation[];
    readonly now: number;
  }): InventoryProjectListing {
    this.database.transaction(() => {
      const { project, locations, blockers } = this.inspectProjectRemoval(scope, projectId, input);
      if (!sameRemovalLocations(locations, input.expectedLocations)) {
        throw new DomainError("conflict", "The project's locations or threads changed. Refresh and try again.");
      }
      if (blockers.length > 0) throw new ProjectRemovalBlockedError(blockers);
      if (project.removedAt !== null) return;
      // Only this removal's locations stay marked: an earlier removal's marks
      // on locations a partial restore left removed are stale.
      const unmarked = prepareCached(this.database, `UPDATE workspaces SET removed_with_project = 0,
        revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND project_id = ?
          AND removed_at IS NOT NULL AND removed_with_project = 1`)
        .run(input.now, scope.tenantId, scope.principalId, projectId);
      const removed = prepareCached(this.database, `UPDATE workspaces SET removed_at = ?, removed_with_project = 1,
        revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND project_id = ? AND removed_at IS NULL`)
        .run(input.now, input.now, scope.tenantId, scope.principalId, projectId);
      prepareCached(this.database, `UPDATE projects SET removed_at = ?, revision = revision + 1,
        membership_revision = membership_revision + ?, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
        .run(input.now, removed.changes + unmarked.changes > 0 ? 1 : 0, input.now,
          scope.tenantId, scope.principalId, projectId);
      this.#bumpGeneration(scope);
    })();
    return this.getProject(scope, projectId);
  }

  /** Restores the project only; its locations restore individually. */
  restoreProject(scope: RequestScope, projectId: string, input: {
    readonly expectedRevision: number;
    readonly now: number;
  }): InventoryProjectListing {
    this.database.transaction(() => {
      const project = this.#project(scope, projectId);
      this.#assertProjectRevision(project, input.expectedRevision);
      if (project.removedAt === null) return;
      prepareCached(this.database, `UPDATE projects SET removed_at = NULL, revision = revision + 1, updated_at = ?
        WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
        .run(input.now, scope.tenantId, scope.principalId, projectId);
      this.#bumpGeneration(scope);
    })();
    return this.getProject(scope, projectId);
  }

  listThreadIdsForEnvironment(
    scope: RequestScope,
    environmentId: string,
  ): string[] {
    return (
      prepareCached(this.database,
          `
            SELECT id
            FROM application_threads
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND environment_id = ?
            ORDER BY id
          `,
        )
        .all(scope.tenantId, scope.principalId, environmentId) as Array<{
        readonly id: string;
      }>
    ).map(({ id }) => id);
  }

  getThread(scope: RequestScope, threadId: string): InventoryThreadAggregate & {readonly thread: InventoryThreadRecord & {readonly projectId: string}} {
    const thread = prepareCached(this.database,
        `
          SELECT ${threadColumns}
          FROM application_threads
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId) as
      (InventoryThreadRecord & {readonly projectId: string}) | undefined;
    if (!thread)
      throw new DomainError("not_found", "The thread was not found.");
    return {
      thread,
      inventory: this.getInventory(scope, threadId),
      draft: this.getDraft(scope, threadId),
    };
  }

  getInventory(
    scope: RequestScope,
    threadId: string,
  ): InventoryPrincipalStateRecord {
    const row = prepareCached(this.database,
        `
          SELECT * FROM thread_principal_state
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId) as
      InventoryRow | undefined;
    if (!row) throw new DomainError("not_found", "The thread was not found.");
    return {
      tenantId: row.tenant_id, principalId: row.principal_id, threadId: row.thread_id,
      inventoryState: row.inventory_state, stateChangedAt: row.state_changed_at,
      snoozedAt: row.snoozed_at, snoozedUntil: row.snoozed_until,
      wokeAt: row.woke_at, wakeReason: row.wake_reason, wakeAcknowledgedAt: row.wake_acknowledged_at,
      inventoryRevision: row.inventory_revision, pinned: row.pinned, pinRevision: row.pin_revision,
      bookmarkRevision: row.bookmark_revision,
      preferredWorktreeRootId: row.preferred_worktree_root_id,
      preferredWorktreeRevision: row.preferred_worktree_revision,
      wakeReminderText: row.wake_reminder_text,
      ...(row.turn_action && { pendingAction: row.turn_action }),
      ...(row.turn_action_notice && { turnActionNotice: row.turn_action_notice }),
    };
  }

  getDraft(scope: RequestScope, threadId: string): InventoryDraftRecord {
    const row = prepareCached(this.database,
        `
          SELECT ${draftColumns}
          FROM thread_drafts
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId) as
      InventoryDraftRow | undefined;
    if (!row)
      throw new DomainError("not_found", "The thread draft was not found.");
    return hydrateDraft(
      row,
      this.#attachments.descriptorsForOwner(scope, {
        kind: "draft",
        threadId,
      }),
    );
  }

  setPreferredWorktree(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly rootId: string | null;
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly now: number;
    },
  ): {
    readonly preference: {
      readonly rootId: string | null;
      readonly revision: number;
    };
  } {
    const requestFingerprint = fingerprint([
      "set_preferred_worktree",
      threadId,
      input.rootId,
      input.expectedRevision,
    ]);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "set_preferred_worktree",
          requestFingerprint,
        );
        return JSON.parse(receipt.resultJson) as {
          readonly preference: {
            readonly rootId: string | null;
            readonly revision: number;
          };
        };
      }
      const thread = this.getThread(scope, threadId);
      if (
        thread.inventory.preferredWorktreeRevision !== input.expectedRevision
      ) {
        throw new DomainError(
          "conflict",
          "The preferred worktree changed in another client.",
        );
      }
      if (input.rootId !== null) {
        const available = prepareCached(this.database,
            `SELECT 1 FROM workspace_file_linked_worktree_roots
             WHERE tenant_id = ? AND owner_principal_id = ?
               AND workspace_id = ? AND root_id = ?
               AND availability = 'available'`,
          )
          .get(
            scope.tenantId,
            scope.principalId,
            thread.thread.workspaceId,
            input.rootId,
          );
        if (!available) {
          throw new DomainError(
            "not_found",
            "The linked worktree is not available for this thread's workspace.",
          );
        }
      }
      const changedPreference =
        thread.inventory.preferredWorktreeRootId !== input.rootId;
      const nextRevision = input.expectedRevision + (changedPreference ? 1 : 0);
      if (changedPreference) {
        const changed = prepareCached(this.database,
            `UPDATE thread_principal_state
             SET preferred_worktree_root_id = ?, preferred_worktree_revision = ?
             WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
               AND preferred_worktree_revision = ?`,
          )
          .run(
            input.rootId,
            nextRevision,
            scope.tenantId,
            scope.principalId,
            threadId,
            input.expectedRevision,
          );
        if (changed.changes !== 1) {
          throw new DomainError(
            "conflict",
            "The preferred worktree changed in another client.",
          );
        }
      }
      const result = {
        preference: { rootId: input.rootId, revision: nextRevision },
      };
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "set_preferred_worktree",
        requestFingerprint,
        result,
        input.now,
      );
      if (changedPreference) this.#bumpGeneration(scope);
      return result;
    })();
  }

  saveDraft(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly text: string;
      readonly selectedSkillId?: string;
      readonly contextExcerpts: readonly ContextExcerpt[];
      readonly attachmentIds: readonly string[];
      readonly taskReferenceIds: readonly string[];
      readonly expectedRevision: number;
      readonly now: number;
    },
  ): InventoryDraftRecord {
    const changed = this.database.transaction(() => {
      this.getInventory(scope, threadId);
      this.#attachments.replaceOwnerLinks(
        scope,
        { kind: "draft", threadId },
        input.attachmentIds,
      );
      const result = prepareCached(this.database,
          `
            UPDATE thread_drafts
            SET text = ?, selected_skill_id = ?, context_excerpts_json = ?,
              task_references_json = ?,
              updated_at = ?,
              revision = revision + 1
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
              AND revision = ?
          `,
        )
        .run(
          input.text,
          input.selectedSkillId ?? null,
          serializeContextExcerpts(input.contextExcerpts),
          serializeTaskReferences(
            resolveDraftTaskReferences(
              this.database,
              scope,
              this.getDraft(scope, threadId).taskReferences,
              input.taskReferenceIds,
            ),
          ),
          input.now,
          scope.tenantId,
          scope.principalId,
          threadId,
          input.expectedRevision,
        );
      if (result.changes !== 1) {
        throw new DomainError(
          "draft_revision_conflict",
          "The draft changed in another client.",
        );
      }
      this.#bumpGeneration(scope);
      return true;
    })();
    if (!changed) throw new Error("draft_update_failed");
    return this.getDraft(scope, threadId);
  }

  listStashes(scope: RequestScope, threadId: string): InventoryStashRecord[] {
    this.getInventory(scope, threadId);
    const rows = prepareCached(this.database,
        `
          SELECT ${stashColumns}
          FROM prompt_stashes
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
          ORDER BY created_at DESC, id
        `,
      )
      .all(scope.tenantId, scope.principalId, threadId) as InventoryStashRow[];
    if (rows.length === 0) return [];
    if (rows.length === 1) {
      const row = rows[0]!;
      return [
        hydrateStash(
          row,
          this.#attachments.descriptorsForOwner(scope, {
            kind: "stash",
            threadId,
            stashId: row.id,
          }),
        ),
      ];
    }
    const attachmentsByStash = this.#attachments.descriptorsForThreadStashes(
      scope,
      threadId,
      rows.map(({ id }) => id),
    );
    return rows.map((row) =>
      hydrateStash(row, attachmentsByStash.get(row.id) ?? []),
    );
  }

  stashDraft(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly stashId?: string;
      readonly expectedDraftRevision: number;
      readonly mutationId: string;
      readonly maximumStashes: number;
      readonly now: number;
    },
  ): {
    readonly draft: InventoryDraftRecord;
    readonly stash: InventoryStashRecord;
    readonly replayed: boolean;
  } {
    const requestFingerprint = fingerprint([
      "stash_prompt",
      threadId,
      input.expectedDraftRevision,
    ]);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "stash_prompt",
          requestFingerprint,
        );
        const { stashId } = JSON.parse(receipt.resultJson) as {
          readonly stashId: string;
        };
        const stash = this.listStashes(scope, threadId).find(
          ({ id }) => id === stashId,
        );
        if (!stash)
          throw new DomainError("conflict", "The stashed prompt is missing.");
        return { draft: this.getDraft(scope, threadId), stash, replayed: true };
      }
      const draft = this.getDraft(scope, threadId);
      if (
        draft.revision !== input.expectedDraftRevision ||
        (draft.text.length === 0 &&
          draft.selectedSkillId === null &&
          draft.contextExcerpts.length === 0 &&
          draft.taskReferences.length === 0 &&
          draft.attachments.length === 0)
      ) {
        throw new DomainError(
          "draft_revision_conflict",
          "Only the current non-empty draft can be stashed.",
        );
      }
      const stashes = this.listStashes(scope, threadId);
      if (stashes.length >= input.maximumStashes) {
        throw new DomainError(
          "invalid_transition",
          "This thread has reached its prompt stash limit.",
        );
      }
      const stashId = input.stashId ?? randomUUID();
      // Measure the authoritative stored content and attachment descriptors
      // inside the write transaction, before consuming the source draft. This
      // conservative record bound includes every field of the wire projection.
      if (serializedUtf8Bytes([...stashes, {
        ...draft, id: stashId, createdAt: input.now,
      }]) > MAXIMUM_THREAD_STASH_BYTES) {
        throw new DomainError(
          "stash_limit_reached",
          "This thread has reached its 8 MiB prompt stash storage limit. Delete a stash before adding another.",
        );
      }
      this.#attachments.copyOwnerLinks(
        scope,
        { kind: "draft", threadId },
        { kind: "stash", threadId, stashId },
      );
      this.#attachments.replaceOwnerLinks(
        scope,
        { kind: "draft", threadId },
        [],
      );
      prepareCached(this.database,
          `
            INSERT INTO prompt_stashes(
              tenant_id, principal_id, thread_id, id, text,
              selected_skill_id, context_excerpts_json, task_references_json,
              created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          threadId,
          stashId,
          draft.text,
          draft.selectedSkillId,
          serializeContextExcerpts(draft.contextExcerpts),
          serializeTaskReferences(draft.taskReferences),
          input.now,
        );
      const cleared = prepareCached(this.database,
          `
            UPDATE thread_drafts
            SET text = '', selected_skill_id = NULL,
              context_excerpts_json = '[]', task_references_json = '[]',
              updated_at = ?,
              revision = revision + 1
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
              AND revision = ?
          `,
        )
        .run(
          input.now,
          scope.tenantId,
          scope.principalId,
          threadId,
          input.expectedDraftRevision,
        );
      if (cleared.changes !== 1) {
        throw new DomainError(
          "draft_revision_conflict",
          "The draft changed while it was being stashed.",
        );
      }
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "stash_prompt",
        requestFingerprint,
        { stashId },
        input.now,
      );
      this.#bumpGeneration(scope);
      return {
        draft: this.getDraft(scope, threadId),
        stash: this.listStashes(scope, threadId).find(
          ({ id }) => id === stashId,
        )!,
        replayed: false,
      };
    })();
  }

  restoreStash(
    scope: RequestScope,
    threadId: string,
    stashId: string,
    input: {
      readonly expectedDraftRevision: number;
      readonly mutationId: string;
      readonly now: number;
    },
  ): { readonly draft: InventoryDraftRecord; readonly replayed: boolean } {
    const requestFingerprint = fingerprint([
      "restore_stash",
      threadId,
      stashId,
      input.expectedDraftRevision,
    ]);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "restore_stash",
          requestFingerprint,
        );
        return { draft: this.getDraft(scope, threadId), replayed: true };
      }
      const draft = this.getDraft(scope, threadId);
      if (draft.revision !== input.expectedDraftRevision) {
        throw new DomainError(
          "draft_revision_conflict",
          "The draft changed in another client.",
        );
      }
      const stash = this.listStashes(scope, threadId).find(
        ({ id }) => id === stashId,
      );
      if (!stash)
        throw new DomainError("not_found", "The stash was not found.");
      if (
        draft.selectedSkillId !== null &&
        stash.selectedSkillId !== null &&
        draft.selectedSkillId !== stash.selectedSkillId
      ) {
        throw new DomainError(
          "invalid_transition",
          "Remove the current skill before restoring a prompt with another skill.",
        );
      }
      const text = restoreStashedComposerText(draft.text, stash.text);
      const selectedSkillId = draft.selectedSkillId ?? stash.selectedSkillId;
      const contextExcerpts = [
        ...draft.contextExcerpts,
        ...stash.contextExcerpts,
      ];
      const taskReferences = [...draft.taskReferences, ...stash.taskReferences];
      if (
        new Set(taskReferences.map(({ taskId }) => taskId)).size !==
        taskReferences.length
      ) {
        throw new DomainError(
          "invalid_transition",
          "The stashed prompt contains a task already in the draft.",
        );
      }
      serializeTaskReferences(taskReferences);
      if (
        new Set(contextExcerpts.map(({ id }) => id)).size !==
        contextExcerpts.length
      ) {
        throw new DomainError(
          "invalid_transition",
          "The stashed prompt contains a context excerpt already in the draft.",
        );
      }
      serializeContextExcerpts(contextExcerpts);
      const attachmentIds = [
        ...draft.attachments.map(({ id }) => id),
        ...stash.attachments.map(({ id }) => id),
      ];
      if (new Set(attachmentIds).size !== attachmentIds.length) {
        throw new DomainError(
          "invalid_transition",
          "The stashed prompt contains an attachment already in the draft.",
        );
      }
      this.#attachments.replaceOwnerLinks(
        scope,
        { kind: "draft", threadId },
        attachmentIds,
      );
      prepareCached(this.database,
          `
            UPDATE thread_drafts
            SET text = ?, selected_skill_id = ?, context_excerpts_json = ?,
              task_references_json = ?,
              updated_at = ?,
              revision = revision + 1
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
              AND revision = ?
          `,
        )
        .run(
          text,
          selectedSkillId,
          serializeContextExcerpts(contextExcerpts),
          serializeTaskReferences(taskReferences),
          input.now,
          scope.tenantId,
          scope.principalId,
          threadId,
          input.expectedDraftRevision,
        );
      prepareCached(this.database,
          `
            DELETE FROM prompt_stashes
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND id = ?
          `,
        )
        .run(scope.tenantId, scope.principalId, threadId, stashId);
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "restore_stash",
        requestFingerprint,
        { stashId },
        input.now,
      );
      this.#bumpGeneration(scope);
      return { draft: this.getDraft(scope, threadId), replayed: false };
    })();
  }

  deleteStash(scope: RequestScope, threadId: string, stashId: string): boolean {
    return this.database.transaction(() => {
      this.getInventory(scope, threadId);
      const removed =
        prepareCached(this.database,
            `
            DELETE FROM prompt_stashes
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND id = ?
          `,
          )
          .run(scope.tenantId, scope.principalId, threadId, stashId).changes ===
        1;
      if (removed) this.#bumpGeneration(scope);
      return removed;
    })();
  }

  transitionInventory(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly change: InventoryTransition;
      readonly now: number;
      readonly expectedTurnId?: string | null;
      readonly assertRuntimeAllowsChange?: () => void;
    },
  ): {
    readonly state: InventoryPrincipalStateRecord;
    readonly replayed: boolean;
  } {
    const { change } = input;
    const requestFingerprint = fingerprint([
      // Park and Unpark retain the historical Settle and Unsettle fingerprints.
      // The new lifecycle must never replay a different operation with the same ID.
      change.action === "settle" || change.action === "unsettle" ? "settled_inventory_transition" : "inventory_transition",
      threadId,
      input.expectedRevision,
      change.action === "park" || change.action === "unpark"
        ? { action: inventoryActionReceiptToken(change.action) }
        : change,
      ...(input.expectedTurnId ? [input.expectedTurnId] : []),
    ]);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "inventory_transition",
          requestFingerprint,
        );
        return {
          state: JSON.parse(
            receipt.resultJson,
          ) as InventoryPrincipalStateRecord,
          replayed: true,
        };
      }
      const current = this.getInventory(scope, threadId);
      if (current.inventoryRevision !== input.expectedRevision) {
        throw new DomainError(
          "inventory_revision_conflict",
          "The thread inventory changed in another client.",
        );
      }
      this.#assertTransitionNotBlocked(scope, threadId, input.change);
      const turnId = change.action === "settle" || change.action === "park"
        ? this.#targetTurn(current, input.expectedTurnId) : undefined;
      if (change.action === "cancel_when_done") {
        if (current.pendingAction || current.turnActionNotice) this.#setTurnAction(current);
      } else {
        const next = this.#nextInventory(current, change, input.now);
        if (next !== current) {
          if (turnId && (change.action === "settle" || change.action === "park")) {
            this.#setTurnAction(current, { turnId, action: change.action });
          } else {
            input.assertRuntimeAllowsChange?.();
            if (change.action === "settle" && this.hasWorkPreventingSettle(scope, threadId)) {
              throw new DomainError("invalid_transition", threadSettlementUnavailableReason);
            }
            this.#writeInventory(next);
            this.#bumpGeneration(scope);
          }
        }
      }
      const state = this.getInventory(scope, threadId);
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "inventory_transition",
        requestFingerprint,
        state,
        input.now,
      );
      return { state, replayed: false };
    })();
  }

  getDeliveryPreference(scope: RequestScope, threadId: string): { mode: "steer" | "queue"; revision: number } {
    const row = prepareCached(this.database, `
      SELECT delivery_mode AS mode, delivery_mode_revision AS revision FROM thread_principal_state
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
    `).get(scope.tenantId, scope.principalId, threadId) as { mode: "steer" | "queue"; revision: number } | undefined;
    if (!row) throw new DomainError("not_found", "The thread was not found.");
    return row;
  }

  setDeliveryPreference(scope: RequestScope, threadId: string, input: {mode: "steer" | "queue"; expectedRevision: number}) {
    return this.database.transaction(() => {
      const current = this.getDeliveryPreference(scope, threadId);
      if (current.mode === input.mode) return current;
      if (current.revision !== input.expectedRevision) {
        throw new DomainError("conflict", "The thread delivery preference changed in another client.");
      }
      prepareCached(this.database, `
        UPDATE thread_principal_state SET delivery_mode = ?, delivery_mode_revision = delivery_mode_revision + 1
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
      `).run(input.mode, scope.tenantId, scope.principalId, threadId);
      this.#bumpGeneration(scope);
      return { mode: input.mode, revision: current.revision + 1 };
    })();
  }

  getReplyViewPreference(scope: RequestScope, threadId: string): ThreadReplyViewPreference {
    const row = prepareCached(this.database, `
      SELECT reply_view AS view, reply_view_revision AS revision FROM thread_principal_state
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
    `).get(scope.tenantId, scope.principalId, threadId) as ThreadReplyViewPreference | undefined;
    if (!row) throw new DomainError("not_found", "The thread was not found.");
    return row;
  }

  setReplyViewPreference(
    scope: RequestScope,
    threadId: string,
    input: UpdateThreadReplyViewPreferenceRequest,
  ): ThreadReplyViewPreference {
    return this.database.transaction(() => {
      const current = this.getReplyViewPreference(scope, threadId);
      if (current.view === input.view) return current;
      if (current.revision !== input.expectedRevision) {
        throw new DomainError("conflict", "The thread reply view changed in another client.");
      }
      prepareCached(this.database, `
        UPDATE thread_principal_state SET reply_view = ?, reply_view_revision = reply_view_revision + 1
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
      `).run(input.view, scope.tenantId, scope.principalId, threadId);
      this.#bumpGeneration(scope);
      return { view: input.view, revision: current.revision + 1 };
    }).immediate();
  }

  setThreadPinned(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly pinned: boolean;
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly now: number;
    },
  ): {
    readonly pinned: boolean;
    readonly pinRevision: number;
    readonly replayed: boolean;
  } {
    const requestFingerprint = fingerprint([
      "set_thread_pin",
      threadId,
      input.pinned,
      input.expectedRevision,
    ]);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "set_thread_pin",
          requestFingerprint,
        );
        return {
          ...(JSON.parse(receipt.resultJson) as {
            readonly pinned: boolean;
            readonly pinRevision: number;
          }),
          replayed: true,
        };
      }

      const current = this.getInventory(scope, threadId);
      if (current.pinRevision !== input.expectedRevision) {
        throw new DomainError(
          "pin_revision_conflict",
          "The thread pin changed in another client.",
        );
      }
      const changed = (current.pinned === 1) !== input.pinned;
      const pinRevision = current.pinRevision + (changed ? 1 : 0);
      if (changed) {
        const result = prepareCached(this.database,
            `
              UPDATE thread_principal_state
              SET pinned = ?, pin_revision = pin_revision + 1
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
                AND pin_revision = ?
            `,
          )
          .run(
            input.pinned ? 1 : 0,
            scope.tenantId,
            scope.principalId,
            threadId,
            input.expectedRevision,
          );
        if (result.changes !== 1) {
          throw new DomainError(
            "pin_revision_conflict",
            "The thread pin changed in another client.",
          );
        }
        this.#bumpGeneration(scope);
      }
      const pin = { pinned: input.pinned, pinRevision };
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "set_thread_pin",
        requestFingerprint,
        pin,
        input.now,
      );
      return { ...pin, replayed: false };
    })();
  }

  // Durable receipts retain movedTaskIds as the field for all task disposition
  // changes (including completion), preserving committed replay identities.
  parkThread(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly expectedTurnId?: string | null;
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly now: number;
      readonly expectedStashedPromptCount?: number;
      readonly expectedOpenTaskSnapshot?: string;
      readonly openTaskDisposition?:
        "move_to_project" | "move_to_global" | "complete" | "keep";
      readonly assertOpenTasks?: (threadIds: readonly string[]) => void;
      readonly applyOpenTasks?: () => readonly string[];
    },
  ): {
    readonly state: InventoryPrincipalStateRecord;
    readonly replayed: boolean;
    readonly movedTaskIds: readonly string[];
  } {
    const disposition = input.openTaskDisposition ?? "keep";
    const requestFingerprint = fingerprint([
      parkThreadReceiptSeed,
      threadId,
      ...(input.expectedTurnId ? [input.expectedTurnId] : []),
      input.expectedRevision,
      storedDispositionToken(disposition),
      ...(input.expectedOpenTaskSnapshot === undefined
        ? []
        : [input.expectedOpenTaskSnapshot]),
      ...(input.expectedStashedPromptCount === undefined
        ? []
        : [input.expectedStashedPromptCount]),
    ]);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "park_thread",
          requestFingerprint,
        );
        const replay = JSON.parse(receipt.resultJson) as {
          readonly state: InventoryPrincipalStateRecord;
          readonly movedTaskIds: readonly string[];
        };
        return { ...replay, replayed: true };
      }
      const current = this.getInventory(scope, threadId);
      if (current.inventoryRevision !== input.expectedRevision) {
        throw new DomainError(
          "inventory_revision_conflict",
          "The thread inventory changed in another client.",
        );
      }
      this.#assertTransitionNotBlocked(scope, threadId, { action: "park" });
      this.#assertStashedPromptCount(
        scope,
        [threadId],
        input.expectedStashedPromptCount,
      );
      if (input.openTaskDisposition === "complete" && !input.assertOpenTasks) {
        throw new Error("inventory_task_completion_confirmation_required");
      }
      input.assertOpenTasks?.([threadId]);
      const next = this.#nextInventory(
        current,
        { action: "park" },
        input.now,
      );
      if (next !== current) {
        const turnId = this.#targetTurn(current, input.expectedTurnId);
        if (turnId) {
          if (disposition !== "keep") throw new DomainError("invalid_transition", "Park when done keeps Tasks attached.");
          this.#setTurnAction(current, { turnId, action: "park", stashCount: input.expectedStashedPromptCount });
        } else {
          this.#writeInventory(next);
          this.#bumpGeneration(scope);
        }
      }
      const state =
        next === current ? current : this.getInventory(scope, threadId);
      const movedTaskIds =
        disposition !== "keep" && input.applyOpenTasks
          ? input.applyOpenTasks()
          : ([] as readonly string[]);
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "park_thread",
        requestFingerprint,
        { state, movedTaskIds },
        input.now,
      );
      return { state, replayed: false, movedTaskIds };
    })();
  }

  archiveThreads(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly includeDescendants: boolean;
      readonly expectedThreadIds: readonly string[];
      readonly blockedThreadIds: ReadonlySet<string>;
      readonly now: number;
      /** Recheck the preparation deadline before SQLite makes staged writes durable. */
      readonly beforeCommit?: () => void;
      readonly expectedPendingQuestionCount?: number;
      readonly expectedStashedPromptCount?: number;
      readonly expectedOpenTaskSnapshot?: string;
      readonly openTaskDisposition?:
        "move_to_project" | "move_to_global" | "complete" | "keep";
      readonly executionWorkspaceDisposition?:
        | { readonly kind: "keep" }
        | {
            readonly kind: "delete";
            readonly expectedRevision: number;
            readonly operationId: string;
          };
      /** Confirms the reviewed set before any inventory or task writes. */
      readonly assertOpenTasks?: (threadIds: readonly string[]) => void;
      /**
       * Task disposition executed inside this archive transaction (nested as
       * a savepoint) so task changes and the archive commit atomically.
       * Invoked only for a non-"keep" disposition; returns changed task ids.
       */
      readonly applyOpenTasks?: (
        archivedThreadIds: readonly string[],
      ) => readonly string[];
    },
  ): {
    readonly states: readonly InventoryPrincipalStateRecord[];
    readonly replayed: boolean;
    readonly movedTaskIds: readonly string[];
  } {
    const replay = this.findArchiveThreadsReplay(scope, threadId, input);
    if (replay) {
      return {
        states: replay.states,
        replayed: true,
        movedTaskIds: replay.movedTaskIds,
      };
    }
    if (
      input.expectedThreadIds.length < 1 ||
      input.expectedThreadIds.length > 10_000 ||
      input.expectedThreadIds[0] !== threadId ||
      new Set(input.expectedThreadIds).size !== input.expectedThreadIds.length
    ) {
      throw new Error("archive_thread_set_invalid");
    }
    const requestFingerprint = archiveThreadsFingerprint(threadId, input);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "archive_threads",
          requestFingerprint,
        );
        const replayResult = parseArchiveThreadsReceiptResult(
          receipt.resultJson,
          threadId,
        );
        return {
          states: replayResult.threadIds.map((candidate) =>
            this.getInventory(scope, candidate),
          ),
          replayed: true,
          movedTaskIds: replayResult.movedTaskIds,
        };
      }

      const root = this.getInventory(scope, threadId);
      if (root.inventoryRevision !== input.expectedRevision) {
        throw new DomainError(
          "inventory_revision_conflict",
          "The thread inventory changed in another client.",
        );
      }
      const currentThreadIds = input.includeDescendants
        ? this.#archiveFamilyThreadIds(scope, threadId)
        : [threadId];
      if (
        currentThreadIds.length !== input.expectedThreadIds.length ||
        currentThreadIds.some(
          (candidate, index) => candidate !== input.expectedThreadIds[index],
        )
      ) {
        throw new DomainError(
          "conflict",
          "The thread family changed while its archive state was being checked.",
        );
      }
      const currentInventory = new Map(
        currentThreadIds.map((candidate) => [
          candidate,
          candidate === threadId ? root : this.getInventory(scope, candidate),
        ]),
      );
      const archivableThreadIds = currentThreadIds.filter(
        (candidate) =>
          currentInventory.get(candidate)!.inventoryState !== "archived",
      );
      this.#assertPendingQuestionCount(scope, archivableThreadIds, input.expectedPendingQuestionCount);
      this.#assertStashedPromptCount(
        scope,
        archivableThreadIds,
        input.expectedStashedPromptCount,
      );
      if (
        archivableThreadIds.some((candidate) =>
          input.blockedThreadIds.has(candidate),
        )
      ) {
        throw new DomainError(
          "invalid_transition",
          input.includeDescendants
            ? "The thread family cannot be archived while one of its threads is active."
            : "The thread cannot be archived while it is active.",
        );
      }

      if (input.openTaskDisposition === "complete" && !input.assertOpenTasks) {
        throw new Error("inventory_task_completion_confirmation_required");
      }
      input.assertOpenTasks?.(archivableThreadIds);
      const transitions = archivableThreadIds.map((candidate) => {
        const current = currentInventory.get(candidate)!;
        this.#assertTransitionNotBlocked(scope, candidate, {
          action: "archive",
        });
        return {
          current,
          next: this.#nextInventory(current, { action: "archive" }, input.now),
        };
      });
      this.#assertArchiveRecoverySettled(scope, archivableThreadIds);
      this.#assertArchiveThreadsDurablyInactive(scope, archivableThreadIds);
      let changed = false;
      for (const { current, next } of transitions) {
        if (next !== current) {
          this.#writeInventory(next);
          changed = true;
        }
      }
      if (changed) this.#bumpGeneration(scope);
      const disposition = input.openTaskDisposition ?? "keep";
      const movedTaskIds =
        disposition !== "keep" && input.applyOpenTasks
          ? input.applyOpenTasks(archivableThreadIds)
          : ([] as readonly string[]);
      const states = currentThreadIds.map((candidate) =>
        this.getInventory(scope, candidate),
      );
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "archive_threads",
        requestFingerprint,
        { version: 2, threadIds: currentThreadIds, movedTaskIds },
        input.now,
      );
      input.beforeCommit?.();
      return { states, replayed: false, movedTaskIds };
    })();
  }

  findArchiveThreadsReplay(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly includeDescendants: boolean;
      readonly expectedPendingQuestionCount?: number;
      readonly expectedStashedPromptCount?: number;
      readonly expectedOpenTaskSnapshot?: string;
      readonly openTaskDisposition?:
        "move_to_project" | "move_to_global" | "complete" | "keep";
      readonly executionWorkspaceDisposition?:
        | { readonly kind: "keep" }
        | {
            readonly kind: "delete";
            readonly expectedRevision: number;
            readonly operationId: string;
          };
    },
  ):
    | {
        readonly states: readonly InventoryPrincipalStateRecord[];
        readonly threadIds: readonly string[];
        readonly movedTaskIds: readonly string[];
      }
    | undefined {
    const receipt = this.#receipt(scope, input.mutationId);
    if (!receipt) return undefined;
    const requestFingerprint = archiveThreadsFingerprint(threadId, input);
    this.#assertReceipt(
      receipt,
      threadId,
      "archive_threads",
      requestFingerprint,
    );
    const result = parseArchiveThreadsReceiptResult(
      receipt.resultJson,
      threadId,
    );
    return {
      states: result.threadIds.map((candidate) =>
        this.getInventory(scope, candidate),
      ),
      threadIds: result.threadIds,
      movedTaskIds: result.movedTaskIds,
    };
  }

  bulkInventoryTransition(
    scope: RequestScope,
    input: {
      readonly targets: readonly BulkInventoryTarget[];
      readonly mutationId: string;
      readonly blockedThreadIds: ReadonlySet<string>;
      readonly now: number;
      /** Recheck the preparation deadline before SQLite makes staged writes durable. */
      readonly beforeCommit?: () => void;
      readonly expectedPendingQuestionCount?: number;
      readonly expectedStashedPromptCount?: number;
      readonly expectedOpenTaskCount?: number;
      readonly expectedOpenTaskSnapshot?: string;
      readonly openTaskDisposition?:
        "move_to_project" | "move_to_global" | "complete" | "keep";
      /** Runs inside this transaction and must inspect the affected set. */
      readonly countOpenTasks?: (threadIds: readonly string[]) => number;
      /** Confirms the reviewed task set before any inventory or task writes. */
      readonly assertOpenTasks?: (threadIds: readonly string[]) => void;
      /** Runs inside this transaction and changes only the affected set. */
      readonly applyOpenTasks?: (
        threadIds: readonly string[],
      ) => readonly string[];
    } & (
      | { readonly action: "settle"; readonly hasRuntimeWorkPreventingSettle: (threadId: string) => boolean }
      | { readonly action: Exclude<BulkInventoryAction, "settle">; readonly hasRuntimeWorkPreventingSettle?: (threadId: string) => boolean }
    ),
  ): {
    readonly states: readonly InventoryPrincipalStateRecord[];
    readonly changedThreadIds: readonly string[];
    readonly movedTaskIds: readonly string[];
    readonly replayed: boolean;
  } {
    this.#assertBulkInventoryTargets(input.targets);
    const anchorThreadId = input.targets
      .map(({ threadId }) => threadId)
      .toSorted()[0]!;
    const requestFingerprint = bulkInventoryFingerprint(input);
    return this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          anchorThreadId,
          "bulk_inventory_transition",
          requestFingerprint,
        );
        const replay = parseBulkInventoryReceiptResult(
          receipt.resultJson,
          anchorThreadId,
        );
        return {
          states: replay.changedThreadIds.map((threadId) =>
            this.getInventory(scope, threadId),
          ),
          changedThreadIds: replay.changedThreadIds,
          movedTaskIds: replay.movedTaskIds,
          replayed: true,
        };
      }

      const currentStates = input.targets.map((target) => {
        const state = this.getInventory(scope, target.threadId);
        if (state.inventoryRevision !== target.expectedRevision) {
          throw new DomainError(
            "inventory_revision_conflict",
            "A thread inventory changed in another client.",
          );
        }
        if (state.inventoryState === "archived") {
          throw new DomainError(
            "invalid_transition",
            "An archived thread cannot belong to a visible stack.",
          );
        }
        return state;
      });
      const affectedStates = currentStates.filter((state) =>
        bulkInventoryActionApplies(input.action, state.inventoryState),
      );
      const affectedThreadIds = affectedStates.map(({ threadId }) => threadId);

      if (affectedThreadIds.length === 0) {
        throw new DomainError(
          "invalid_transition",
          "Every thread in the stack already has the requested inventory state.",
        );
      }

      if ((input.action === "park" || input.action === "settle") &&
          affectedStates.some(state => state.pendingAction || this.currentInventoryTurn?.(scope, state.threadId))) {
        throw new DomainError("conflict", "Wait for running turns or schedule actions on individual threads.");
      }
      if (input.action === "settle" && (
        affectedThreadIds.some(input.hasRuntimeWorkPreventingSettle) ||
        this.findThreadsWithWorkPreventingSettle(scope, affectedThreadIds).size > 0
      )) {
        throw new DomainError(
          "conflict",
          "At least one thread in this stack has outstanding work. Review the updated stack before settling it.",
        );
      }
      if (
        (input.action === "park" || input.action === "archive") &&
        affectedThreadIds.some((threadId) =>
          input.blockedThreadIds.has(threadId),
        )
      ) {
        throw new DomainError(
          "invalid_transition",
          "The stack cannot be changed while one of its affected threads has active or unresolved work.",
        );
      }
      if (input.action === "park" || input.action === "archive") {
        this.#assertBulkThreadsDurablyInactive(scope, affectedThreadIds);
        if (input.action === "archive") this.#assertArchiveRecoverySettled(scope, affectedThreadIds);
      }
      this.#assertPendingQuestionCount(scope, affectedThreadIds, input.expectedPendingQuestionCount);
      this.#assertStashedPromptCount(
        scope,
        affectedThreadIds,
        input.expectedStashedPromptCount,
      );
      if (
        input.action === "archive" &&
        input.expectedOpenTaskCount !== undefined
      ) {
        if (!input.countOpenTasks) {
          throw new Error("bulk_inventory_open_task_counter_required");
        }
        if (
          input.countOpenTasks(affectedThreadIds) !==
          input.expectedOpenTaskCount
        ) {
          throw new DomainError(
            "conflict",
            "Open tasks changed while this action was being confirmed. Review the updated impact and try again.",
          );
        }
      }

      if (
        input.action === "archive" &&
        input.openTaskDisposition === "complete" &&
        !input.assertOpenTasks
      ) {
        throw new Error("inventory_task_completion_confirmation_required");
      }
      if (input.action === "archive") input.assertOpenTasks?.(affectedThreadIds);
      const transition: InventoryTransition = { action: input.action };
      const nextStates = affectedStates.map((current) => {
        this.#assertTransitionNotBlocked(scope, current.threadId, transition);
        return this.#nextInventory(current, transition, input.now);
      });
      for (const next of nextStates) this.#writeInventory(next);
      if (nextStates.length > 0) this.#bumpGeneration(scope);

      const disposition = input.openTaskDisposition ?? "keep";
      const movedTaskIds =
        input.action === "archive" &&
        disposition !== "keep" &&
        input.applyOpenTasks
          ? input.applyOpenTasks(affectedThreadIds)
          : ([] as readonly string[]);
      const changedThreadIds = nextStates.map(({ threadId }) => threadId);
      const states = changedThreadIds.map((threadId) =>
        this.getInventory(scope, threadId),
      );
      this.#insertReceipt(
        scope,
        anchorThreadId,
        input.mutationId,
        "bulk_inventory_transition",
        requestFingerprint,
        {
          version: 1,
          targetThreadIds: input.targets.map(({ threadId }) => threadId),
          changedThreadIds,
          movedTaskIds,
        } satisfies BulkInventoryReceiptResult,
        input.now,
      );
      input.beforeCommit?.();
      return { states, changedThreadIds, movedTaskIds, replayed: false };
    })();
  }

  findBulkInventoryReplay(
    scope: RequestScope,
    input: {
      readonly action: BulkInventoryAction;
      readonly targets: readonly BulkInventoryTarget[];
      readonly mutationId: string;
      readonly expectedPendingQuestionCount?: number;
      readonly expectedStashedPromptCount?: number;
      readonly expectedOpenTaskCount?: number;
      readonly expectedOpenTaskSnapshot?: string;
      readonly openTaskDisposition?:
        "move_to_project" | "move_to_global" | "complete" | "keep";
    },
  ):
    | {
        readonly states: readonly InventoryPrincipalStateRecord[];
        readonly changedThreadIds: readonly string[];
        readonly movedTaskIds: readonly string[];
      }
    | undefined {
    this.#assertBulkInventoryTargets(input.targets);
    const receipt = this.#receipt(scope, input.mutationId);
    if (!receipt) return undefined;
    const anchorThreadId = input.targets
      .map(({ threadId }) => threadId)
      .toSorted()[0]!;
    this.#assertReceipt(
      receipt,
      anchorThreadId,
      "bulk_inventory_transition",
      bulkInventoryFingerprint(input),
    );
    const replay = parseBulkInventoryReceiptResult(
      receipt.resultJson,
      anchorThreadId,
    );
    return {
      states: replay.changedThreadIds.map((threadId) =>
        this.getInventory(scope, threadId),
      ),
      changedThreadIds: replay.changedThreadIds,
      movedTaskIds: replay.movedTaskIds,
    };
  }

  findArchiveDurablyBlockedThreadIds(
    scope: RequestScope,
    threadIds: readonly string[],
  ): ReadonlySet<string> {
    const blocked = new Set<string>();
    for (let offset = 0; offset < threadIds.length; offset += 100) {
      const page = threadIds.slice(offset, offset + 100);
      if (page.length === 0) continue;
      const placeholders = page.map(() => "?").join(",");
      // Detail snapshots check the same single-thread queries repeatedly. Keep
      // that shape prepared without filling the cache with arbitrary batch sizes.
      const prepare = (sql: string) => page.length === 1
        ? prepareCached(this.database, sql)
        : this.database.prepare(sql);
      const add = (sql: string, id: string): void => {
        const rows = prepare(sql)
          .all(scope.tenantId, scope.principalId, ...page) as readonly Record<
          string,
          string
        >[];
        for (const row of rows) blocked.add(row[id]!);
      };
      add(
        `SELECT id AS threadId
         FROM application_threads
         WHERE tenant_id = ? AND owner_principal_id = ?
           AND id IN (${placeholders})
           AND backing_state IN ('creating', 'creation_unknown')
           AND force_reset_at IS NULL`,
        "threadId",
      );
      add(
        `SELECT DISTINCT application_thread_id AS threadId
         FROM queued_inputs
         WHERE tenant_id = ? AND owner_principal_id = ?
           AND application_thread_id IN (${placeholders})
           AND (
             state IN ('pending', 'retry_wait', 'dispatching', 'uncertain')
             OR (state = 'failed' AND failure_acknowledged_at IS NULL)
           )`,
        "threadId",
      );
      const callbackRows = prepare(
          `SELECT caller_thread_id AS callerThreadId,
             target_thread_id AS targetThreadId
           FROM thread_completion_callbacks
           WHERE tenant_id = ? AND owner_principal_id = ?
             AND state = 'registered'
             AND (
               caller_thread_id IN (${placeholders})
               OR target_thread_id IN (${placeholders})
             )`,
        )
        .all(scope.tenantId, scope.principalId, ...page, ...page) as readonly {
        readonly callerThreadId: string;
        readonly targetThreadId: string;
      }[];
      const pageIds = new Set(page);
      for (const callback of callbackRows) {
        if (pageIds.has(callback.callerThreadId)) {
          blocked.add(callback.callerThreadId);
        }
        if (pageIds.has(callback.targetThreadId)) {
          blocked.add(callback.targetThreadId);
        }
      }
      add(
        `SELECT DISTINCT application_thread_id AS threadId
         FROM conversation_creation_attempts
         WHERE tenant_id = ? AND owner_principal_id = ?
           AND application_thread_id IN (${placeholders})
           AND force_reset_at IS NULL
           AND phase NOT IN ('bound', 'aborted_unpersisted')`,
        "threadId",
      );
      add(
        `SELECT DISTINCT thread_id AS threadId
         FROM mutation_receipts
         WHERE tenant_id = ? AND principal_id = ?
           AND thread_id IN (${placeholders})
           AND operation_kind <> 'conversation_native_archive'
           AND result_code IN ('prepared', 'uncertain', 'dispatched', 'pending_materialization')`,
        "threadId",
      );
      add(
        `SELECT DISTINCT application_thread_id AS threadId
         FROM provider_feature_mutation_receipts
         WHERE tenant_id = ? AND owner_principal_id = ?
           AND application_thread_id IN (${placeholders})
           AND force_reset_at IS NULL
           AND state IN ('prepared', 'uncertain')`,
        "threadId",
      );
      add(
        `SELECT DISTINCT origin.source_thread_id AS threadId
         FROM thread_fork_origins AS origin
         LEFT JOIN thread_force_reset_abandoned_forks AS abandoned
           ON abandoned.tenant_id = origin.tenant_id
           AND abandoned.principal_id = origin.owner_principal_id
           AND abandoned.child_thread_id = origin.child_thread_id
         WHERE origin.tenant_id = ? AND origin.owner_principal_id = ?
           AND origin.source_thread_id IN (${placeholders})
           AND origin.origin_state = 'prepared'
           AND abandoned.child_thread_id IS NULL`,
        "threadId",
      );
      add(
        `SELECT DISTINCT anchor_thread_id AS threadId
         FROM automation_runs
         WHERE tenant_id = ? AND owner_principal_id = ?
           AND anchor_thread_id IN (${placeholders})
           AND ${runBlocksArchiveOrSettleSql("automation_runs")}`,
        "threadId",
      );
    }
    return blocked;
  }

  findThreadsWithWorkPreventingSettle(scope: RequestScope, threadIds: readonly string[]): ReadonlySet<string> {
    const blocked = new Set(this.findArchiveDurablyBlockedThreadIds(scope, threadIds));
    for (const threadId of threadIds) {
      if (!blocked.has(threadId) && this.#hasUnfinishedTurnOrQuestion(scope, threadId)) blocked.add(threadId);
    }
    return blocked;
  }

  hasWorkPreventingSettle(scope: RequestScope, threadId: string): boolean {
    return this.#hasUnfinishedTurnOrQuestion(scope, threadId) || this.findArchiveDurablyBlockedThreadIds(scope, [threadId]).size > 0;
  }

  #hasUnfinishedTurnOrQuestion(scope: RequestScope, threadId: string): boolean {
    return !!this.currentInventoryTurn?.(scope, threadId) || this.#hasPendingQuestion(scope, threadId);
  }

  #awaitingResultDelivery(scope: RequestScope, threadId: string, turnId: string): boolean {
    // The provider can release the turn before the completion observer writes
    // its turn ID. Only a registered result owed by this target can defer Settle.
    return prepareCached(this.database, `
      SELECT 1 FROM thread_completion_callbacks AS callback
      JOIN submission_completion_observations AS completion
        ON completion.tenant_id = callback.tenant_id AND completion.owner_principal_id = callback.owner_principal_id
        AND completion.application_thread_id = callback.target_thread_id AND completion.operation_id = callback.target_operation_id
      WHERE callback.tenant_id = ? AND callback.owner_principal_id = ? AND callback.target_thread_id = ?
        AND callback.state = 'registered' AND (completion.application_turn_id IS NULL OR completion.application_turn_id = ?)
      LIMIT 1
    `).get(scope.tenantId, scope.principalId, threadId, turnId) !== undefined;
  }

  #hasPendingQuestion(scope: RequestScope, threadId: string): boolean {
    const awaiting = prepareCached(this.database, `
      SELECT 1 FROM question_requests
      WHERE tenant_id = @tenantId AND principal_id = @principalId AND thread_id = @threadId AND payload_json IS NOT NULL
      LIMIT 1
    `).get({ tenantId: scope.tenantId, principalId: scope.principalId, threadId });
    return awaiting !== undefined;
  }

  isThreadCreationForceReset(scope: RequestScope, threadId: string): boolean {
    return (
      prepareCached(this.database,
          `SELECT 1
           FROM application_threads
           WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
             AND backing_state IN ('creating', 'creation_unknown')
             AND force_reset_at IS NOT NULL`,
        )
        .get(scope.tenantId, scope.principalId, threadId) !== undefined
    );
  }

  acknowledgeWake(
    scope: RequestScope,
    threadId: string,
    observedWokeAt: number,
    now: number,
  ): InventoryPrincipalStateRecord {
    return this.database.transaction(() => {
      this.getInventory(scope, threadId);
      const changed = prepareCached(this.database,
          `
            UPDATE thread_principal_state
            SET wake_acknowledged_at = ?, wake_reminder_text = NULL,
              inventory_revision = inventory_revision + 1
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
              AND inventory_state = 'active' AND woke_at = ?
              AND (wake_acknowledged_at IS NULL OR wake_acknowledged_at < woke_at)
          `,
        )
        .run(now, scope.tenantId, scope.principalId, threadId, observedWokeAt);
      if (changed.changes === 1) this.#bumpGeneration(scope);
      return this.getInventory(scope, threadId);
    })();
  }

  listPendingTurnActions(scope: RequestScope, backendInstanceId: string, after: string, limit: number) {
    return prepareCached(this.database, `
      SELECT state.thread_id AS threadId, state.inventory_turn_id AS turnId,
        state.inventory_revision AS inventoryRevision,
        (thread.availability = 'available' AND workspace.availability = 'available') AS readable
      FROM thread_principal_state state
      JOIN application_threads thread ON thread.id = state.thread_id AND thread.tenant_id = state.tenant_id
        AND thread.owner_principal_id = state.principal_id
      JOIN workspaces workspace ON workspace.id = thread.workspace_id AND workspace.tenant_id = thread.tenant_id
        AND workspace.owner_principal_id = thread.owner_principal_id
      JOIN projects project ON project.id = workspace.project_id AND project.tenant_id = workspace.tenant_id
        AND project.owner_principal_id = workspace.owner_principal_id
      WHERE state.tenant_id = ? AND state.principal_id = ? AND state.inventory_turn_id IS NOT NULL
        AND state.inventory_state = 'active' AND thread.backend_instance_id = ? AND state.thread_id > ?
        AND thread.backing_state = 'bound' AND workspace.removed_at IS NULL AND project.removed_at IS NULL
      ORDER BY state.thread_id LIMIT ?
    `).all(scope.tenantId, scope.principalId, backendInstanceId, after, limit) as Array<{
      threadId: string; turnId: string; inventoryRevision: number; readable: 0 | 1;
    }>;
  }

  /** Live events and history use the same exact-turn check and consume a decision at most once. */
  finishTurnAction(
    scope: RequestScope,
    threadId: string,
    outcomeForTurn: (turnId: string) => TurnActionOutcome | undefined,
    now: number,
    runtimePreventsSettle: () => boolean,
    expectedRevision?: number,
  ): InventoryPrincipalStateRecord | undefined {
    return this.database.transaction(() => {
      const target = prepareCached(this.database, `
        SELECT inventory_turn_id AS turnId, inventory_revision AS revision, turn_action AS action,
          turn_action_stash_count AS stashCount
        FROM thread_principal_state
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
          AND inventory_state = 'active' AND inventory_turn_id IS NOT NULL
      `).get(scope.tenantId, scope.principalId, threadId) as {
        turnId: string; revision: number; action: "park" | "settle"; stashCount: number | null;
      } | undefined;
      if (!target || (expectedRevision !== undefined && expectedRevision !== target.revision)) return undefined;
      const outcome = outcomeForTurn(target.turnId);
      if (!outcome) return undefined;
      const current = this.getInventory(scope, threadId);
      const action = target.action;
      let reason: string | undefined;
      if (outcome === "superseded") reason = "newer work";
      else if (outcome === "needs_input" || this.#hasPendingQuestion(scope, threadId)) reason = "input requested";
      else if (outcome !== "completed") reason = outcome === "failed" ? "turn failed" : "turn interrupted";
      else if (this.currentInventoryTurn?.(scope, threadId)) reason = "another turn is running";
      else if (prepareCached(this.database, `
        SELECT 1 FROM queued_inputs WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
          AND state IN ('pending', 'retry_wait', 'dispatching', 'uncertain') LIMIT 1
      `).get(scope.tenantId, scope.principalId, threadId)) reason = "input is still pending";
      // The completed target still owes its caller a result. Recheck after
      // delivery commits, without waiving the caller's own callback guard.
      else if (action === "settle" && this.#awaitingResultDelivery(scope, threadId, target.turnId)) return undefined;
      else if (action === "settle" && (runtimePreventsSettle() || this.hasWorkPreventingSettle(scope, threadId))) {
        reason = "work is still outstanding";
      } else if (target.stashCount !== null && this.#countStashedPrompts(scope, [threadId]) !== target.stashCount) {
        reason = "stashed prompts changed";
      }
      if (reason) this.#setTurnAction(current, undefined, turnActionCanceled(action, reason));
      else {
        this.#writeInventory(this.#nextInventory(current, { action }, now));
        this.#bumpGeneration(scope);
      }
      return this.getInventory(scope, threadId);
    })();
  }

  observeBlockingRequest(
    scope: RequestScope, threadId: string, requestIdentity: string, now: number,
  ): InventoryPrincipalStateRecord | undefined {
    return this.database.transaction(() => {
      // Record first sight even while Active. A reconnect after a deliberate
      // Park must not be able to wake the thread for the same request.
      const inserted = prepareCached(this.database, `
        INSERT INTO blocking_request_observations (tenant_id, principal_id, thread_id, request_identity)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(scope.tenantId, scope.principalId, threadId, requestIdentity);
      if (!inserted.changes) return undefined;
      return this.wakeForUserRequest(scope, threadId, now);
    })();
  }

  /** The caller admits the new blocking or nonblocking request in the same transaction. */
  wakeForUserRequest(
    scope: RequestScope, threadId: string, now: number,
  ): InventoryPrincipalStateRecord | undefined {
    const current = this.getInventory(scope, threadId);
    if (current.pendingAction) {
      this.#setTurnAction(current, undefined, turnActionCanceled(current.pendingAction, "input requested"));
      return this.getInventory(scope, threadId);
    }
    if (current.inventoryState === "parked" || current.inventoryState === "settled") {
      activateParkedOrSettledThread(this.database, scope, threadId, now);
      return this.getInventory(scope, threadId);
    }
    if (current.inventoryState === "snoozed") return this.#wakeSnoozed(scope, current, "needs-input", now);
    return undefined;
  }

  wakeForRuntimeSignal(
    scope: RequestScope,
    threadId: string,
    signal: InventoryRuntimeWakeSignal,
    now: number,
  ): InventoryPrincipalStateRecord {
    return this.database.transaction(() => {
      const current = this.getInventory(scope, threadId);
      // Replays keep the time of the first durable observation. Completion
      // attention is committed independently of the inventory wake.
      if (current.inventoryState !== "snoozed" || current.snoozedAt === null ||
          signal.completionObservedAt === null || signal.completionObservedAt < current.snoozedAt ||
          (signal.outcome === "completed" && signal.acceptedAt < current.snoozedAt)) {
        return current;
      }
      return this.#wakeSnoozed(scope, current, signal.outcome === "failed" ? "failure" : "completion", now);
    })();
  }

  #wakeSnoozed(
    scope: RequestScope, current: InventoryPrincipalStateRecord, reason: InventoryWakeReason, now: number,
  ): InventoryPrincipalStateRecord {
    const changed = prepareCached(this.database, `
      UPDATE thread_principal_state
      SET inventory_state = 'active', state_changed_at = ?, snoozed_at = NULL, snoozed_until = NULL,
        woke_at = ?, wake_reason = ?, wake_acknowledged_at = NULL, inventory_revision = inventory_revision + 1
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND inventory_revision = ?
    `).run(now, now, reason, scope.tenantId, scope.principalId, current.threadId, current.inventoryRevision);
    if (changed.changes !== 1) {
      throw new DomainError("conflict", "The thread inventory changed while it was being woken.");
    }
    this.#bumpGeneration(scope);
    return this.getInventory(scope, current.threadId);
  }

  wakeDueSnoozes(now: number): Array<{
    readonly scope: RequestScope;
    readonly state: InventoryPrincipalStateRecord;
  }> {
    return this.database.transaction(() => {
      const due = prepareCached(this.database,
          `
            SELECT tenant_id AS tenantId, principal_id AS principalId,
              thread_id AS threadId
            FROM thread_principal_state
            WHERE inventory_state = 'snoozed' AND snoozed_until <= ?
            ORDER BY snoozed_until, tenant_id, principal_id, thread_id
          `,
        )
        .all(now) as Array<RequestScope & { readonly threadId: string }>;
      const changed: Array<{
        scope: RequestScope;
        state: InventoryPrincipalStateRecord;
      }> = [];
      for (const row of due) {
        const scope = {
          tenantId: row.tenantId,
          principalId: row.principalId,
        };
        const result = prepareCached(this.database,
            `
              UPDATE thread_principal_state
              SET inventory_state = 'active', state_changed_at = ?,
                snoozed_at = NULL, snoozed_until = NULL,
                woke_at = ?, wake_reason = 'deadline',
                wake_acknowledged_at = NULL,
                inventory_revision = inventory_revision + 1
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
                AND inventory_state = 'snoozed' AND snoozed_until <= ?
            `,
          )
          .run(now, now, scope.tenantId, scope.principalId, row.threadId, now);
        if (result.changes === 1) {
          this.#bumpGeneration(scope);
          changed.push({
            scope,
            state: this.getInventory(scope, row.threadId),
          });
        }
      }
      return changed;
    })();
  }

  getNearestSnoozeDeadline(): number | null {
    return (
      prepareCached(this.database,
          `
            SELECT min(snoozed_until) AS deadline
            FROM thread_principal_state
            WHERE inventory_state = 'snoozed'
          `,
        )
        .get() as { readonly deadline: number | null }
    ).deadline;
  }

  renameThread(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly title: string;
      readonly mutationId: string;
      readonly now: number;
    },
  ): void {
    const requestFingerprint = threadRenameFingerprint(threadId, input.title);
    this.database.transaction(() => {
      const receipt = this.#receipt(scope, input.mutationId);
      if (receipt) {
        this.#assertReceipt(
          receipt,
          threadId,
          "rename_thread",
          requestFingerprint,
        );
        return;
      }
      const changed = prepareCached(this.database,
          `
            UPDATE application_threads
            SET title = ?, revision = revision + 1, updated_at = ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
              AND backing_state = 'unbound'
          `,
        )
        .run(
          input.title,
          input.now,
          scope.tenantId,
          scope.principalId,
          threadId,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The thread can no longer be renamed as a draft.",
        );
      }
      this.#insertReceipt(
        scope,
        threadId,
        input.mutationId,
        "rename_thread",
        requestFingerprint,
        { title: input.title },
        input.now,
      );
      this.#bumpGeneration(scope);
    })();
  }

  markDiscoveredAvailable(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly title?: string;
      readonly updatedAt: number;
      readonly now: number;
    },
  ): InventoryThreadAggregate {
    return this.database.transaction(() => {
      const current = this.getThread(scope, threadId).thread;
      const inventoryChanged =
        (input.title !== undefined && input.title !== current.title) ||
        current.availability !== "available" ||
        input.updatedAt > current.lastActivityAt;
      const changed = prepareCached(this.database,
          `
            UPDATE application_threads
            SET title = coalesce(?, title), availability = 'available',
              reconciliation_at = ?, last_activity_at = max(last_activity_at, ?),
              revision = revision + ?, updated_at = ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
              AND backing_state = 'bound'
          `,
        )
        .run(
          input.title ?? null,
          input.now,
          input.updatedAt,
          inventoryChanged ? 1 : 0,
          input.now,
          scope.tenantId,
          scope.principalId,
          threadId,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "Only a bound thread can be reconciled from discovery.",
        );
      }
      // Refresh discovery bookkeeping without invalidating pending input when
      // the provider reports the same visible thread state.
      if (inventoryChanged) this.#bumpGeneration(scope);
      return this.getThread(scope, threadId);
    })();
  }

  /**
   * Only visible, previously available bindings can become missing from an
   * exhaustive active-thread listing. Archived inventory retains its saved
   * binding and proves history availability when that history is opened.
   */
  listDiscoveryAbsenceCandidates(
    scope: RequestScope,
    environmentId: string,
    workspaceId: string,
    backendInstanceId: string,
    connectionProfileIds: readonly string[],
  ): ConversationBindingRecord[] {
    if (connectionProfileIds.length === 0) {
      throw new Error("discovery_connection_profiles_required");
    }
    const profilePlaceholders = connectionProfileIds.map(() => "?").join(", ");
    return this.database.prepare(`
      SELECT binding.tenant_id AS tenantId,
        binding.owner_principal_id AS ownerPrincipalId,
        binding.application_thread_id AS applicationThreadId,
        binding.backend_instance_id AS backendInstanceId,
        binding.connection_profile_id AS connectionProfileId,
        binding.execution_environment_id AS executionEnvironmentId,
        binding.backend_conversation_id AS backendConversationId,
        binding.created_at AS createdAt
      FROM application_threads AS thread
      JOIN conversation_bindings AS binding
        ON binding.tenant_id = thread.tenant_id
        AND binding.owner_principal_id = thread.owner_principal_id
        AND binding.application_thread_id = thread.id
      JOIN thread_principal_state AS inventory
        ON inventory.tenant_id = thread.tenant_id
        AND inventory.principal_id = thread.owner_principal_id
        AND inventory.thread_id = thread.id
      WHERE thread.tenant_id = ? AND thread.owner_principal_id = ?
        AND thread.environment_id = ? AND thread.backing_state = 'bound'
        AND thread.workspace_id = ?
        AND thread.backend_instance_id = ? AND binding.backend_instance_id = ?
        AND thread.connection_profile_id IN (${profilePlaceholders})
        AND binding.connection_profile_id = thread.connection_profile_id
        AND binding.execution_environment_id = thread.environment_id
        AND thread.availability = 'available'
        AND inventory.inventory_state <> 'archived'
      ORDER BY thread.id
    `).all(
      scope.tenantId,
      scope.principalId,
      environmentId,
      workspaceId,
      backendInstanceId,
      backendInstanceId,
      ...connectionProfileIds,
    ) as ConversationBindingRecord[];
  }

  finishDiscovery(
    scope: RequestScope,
    environmentId: string,
    workspaceId: string,
    backendInstanceId: string,
    connectionProfileIds: readonly string[],
    seenBackendConversationIds: ReadonlySet<string>,
    now: number,
  ): InventoryThreadAggregate[] {
    return this.database.transaction(() => {
      // Re-read under the write transaction: a thread may have been archived
      // while the provider's list or passive existence check was in flight.
      const candidates = this.listDiscoveryAbsenceCandidates(
        scope, environmentId, workspaceId, backendInstanceId, connectionProfileIds,
      );
      const changed: InventoryThreadAggregate[] = [];
      for (const candidate of candidates) {
        if (seenBackendConversationIds.has(candidate.backendConversationId)) continue;
        prepareCached(this.database,
            `
              UPDATE application_threads
              SET availability = 'missing', reconciliation_at = ?,
                revision = revision + 1, updated_at = ?
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
                AND availability = 'available'
            `,
          )
          .run(now, now, scope.tenantId, scope.principalId, candidate.applicationThreadId);
        changed.push(this.getThread(scope, candidate.applicationThreadId));
      }
      if (changed.length > 0) this.#bumpGeneration(scope);
      return changed;
    })();
  }

  quarantineDiscoveredConversations(
    scope: RequestScope,
    environmentId: string,
    backendInstanceId: string,
    backendConversationIds: readonly string[],
    now: number,
  ): InventoryThreadAggregate[] {
    if (backendConversationIds.length === 0) return [];
    return this.database.transaction(() => {
      const uniqueIds = [...new Set(backendConversationIds)];
      const placeholders = uniqueIds.map(() => "?").join(", ");
      const threadIds = (
        this.database
          .prepare(
            `
              SELECT thread.id
              FROM application_threads AS thread
              JOIN conversation_bindings AS binding
                ON binding.tenant_id = thread.tenant_id
                AND binding.owner_principal_id = thread.owner_principal_id
                AND binding.application_thread_id = thread.id
              WHERE thread.tenant_id = ? AND thread.owner_principal_id = ?
                AND thread.environment_id = ?
                AND thread.backend_instance_id = ?
                AND binding.backend_instance_id = ?
                AND binding.backend_conversation_id IN (${placeholders})
              ORDER BY thread.id
            `,
          )
          .all(
            scope.tenantId,
            scope.principalId,
            environmentId,
            backendInstanceId,
            backendInstanceId,
            ...uniqueIds,
          ) as Array<{ readonly id: string }>
      ).map(({ id }) => id);
      const changed: InventoryThreadAggregate[] = [];
      for (const threadId of threadIds) {
        const result = prepareCached(this.database,
            `
              UPDATE application_threads
              SET availability = 'quarantined', reconciliation_at = ?,
                revision = revision + 1, updated_at = ?
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
                AND availability <> 'quarantined'
            `,
          )
          .run(now, now, scope.tenantId, scope.principalId, threadId);
        if (result.changes === 1) changed.push(this.getThread(scope, threadId));
      }
      if (changed.length > 0) this.#bumpGeneration(scope);
      return changed;
    })();
  }

  #nextInventory(
    current: InventoryPrincipalStateRecord,
    change: InventoryTransition,
    now: number,
  ): InventoryPrincipalStateRecord {
    // Mirror the inventory transition trigger in snapshots returned to publishers.
    const { pendingAction: _action, turnActionNotice: _notice, ...previous } = current;
    const base = {
      ...previous,
      inventoryRevision: current.inventoryRevision + 1,
      stateChangedAt: now,
    };
    switch (change.action) {
      case "cancel_when_done":
        throw new Error("cancel_when_done_is_not_a_lifecycle_change");
      case "park":
        if (current.inventoryState === "parked") return current;
        if (
          current.inventoryState !== "active" &&
          current.inventoryState !== "snoozed" &&
          current.inventoryState !== "settled"
        ) {
          throw new DomainError(
            "invalid_transition",
            "Only an Active, Snoozed, or Settled thread can be parked.",
          );
        }
        return {
          ...base,
          inventoryState: "parked",
          snoozedAt: null,
          snoozedUntil: null,
          wokeAt: null,
          wakeReason: null,
          wakeAcknowledgedAt: null,
          wakeReminderText: null,
        };
      case "settle":
        if (current.inventoryState === "settled") return current;
        if (current.inventoryState !== "active" && current.inventoryState !== "parked") {
          throw new DomainError("invalid_transition", "Only an Active or Parked thread can be settled.");
        }
        return {
          ...base,
          inventoryState: "settled",
          wokeAt: null,
          wakeReason: null,
          wakeAcknowledgedAt: null,
          wakeReminderText: null,
        };
      case "unsettle":
        if (current.inventoryState === "active") return current;
        if (current.inventoryState !== "settled") {
          throw new DomainError("invalid_transition", "Only a Settled thread can be unsettled.");
        }
        return { ...base, inventoryState: "active" };
      case "unpark":
        if (current.inventoryState === "active") return current;
        if (current.inventoryState !== "parked") {
          throw new DomainError(
            "invalid_transition",
            "Only a parked thread can be unparked.",
          );
        }
        return { ...base, inventoryState: "active" };
      case "snooze":
        if (
          current.inventoryState !== "active" &&
          current.inventoryState !== "snoozed"
        ) {
          throw new DomainError(
            "invalid_transition",
            "Only an Active thread can be snoozed.",
          );
        }
        if (change.snoozedUntil <= now) {
          throw new DomainError(
            "invalid_transition",
            "The snooze deadline must be in the future.",
          );
        }
        if (
          current.inventoryState === "snoozed" &&
          current.snoozedUntil === change.snoozedUntil &&
          current.wakeReminderText === (change.wakeReminderText ?? null)
        ) {
          return current;
        }
        return {
          ...base,
          inventoryState: "snoozed",
          snoozedAt: now,
          snoozedUntil: change.snoozedUntil,
          wokeAt: null,
          wakeReason: null,
          wakeAcknowledgedAt: null,
          wakeReminderText: change.wakeReminderText ?? null,
        };
      case "wake":
        if (current.inventoryState === "active") return current;
        if (current.inventoryState !== "snoozed") {
          throw new DomainError(
            "invalid_transition",
            "Only a Snoozed thread can be woken.",
          );
        }
        return {
          ...base,
          inventoryState: "active",
          snoozedAt: null,
          snoozedUntil: null,
          wokeAt: now,
          wakeReason: "manual",
          wakeAcknowledgedAt: null,
        };
      case "archive":
        if (current.inventoryState === "archived") return current;
        return {
          ...base,
          inventoryState: "archived",
          snoozedAt: null,
          snoozedUntil: null,
          wokeAt: null,
          wakeReason: null,
          wakeAcknowledgedAt: null,
          wakeReminderText: null,
        };
      case "restore":
        if (current.inventoryState === "active") return current;
        if (current.inventoryState !== "archived") {
          throw new DomainError(
            "invalid_transition",
            "Only an Archived thread can be restored.",
          );
        }
        return { ...base, inventoryState: "active" };
    }
  }

  #assertTransitionNotBlocked(
    scope: RequestScope,
    threadId: string,
    change: InventoryTransition,
  ): void {
    if (change.action === "snooze") {
      const callback = prepareCached(this.database,
          `
            SELECT 1
            FROM thread_completion_callbacks
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND caller_thread_id = ? AND state = 'registered'
            LIMIT 1
          `,
        )
        .get(scope.tenantId, scope.principalId, threadId);
      if (callback) {
        throw new DomainError(
          "invalid_transition",
          "A thread awaiting an agent result cannot be snoozed.",
        );
      }
      const dispatching = prepareCached(this.database,
          `
            SELECT 1
            FROM automation_runs
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND anchor_thread_id = ? AND occurrence_kind = 'scheduled'
              AND state = 'dispatching'
            LIMIT 1
          `,
        )
        .get(scope.tenantId, scope.principalId, threadId);
      if (dispatching) {
        throw new DomainError(
          "invalid_transition",
          "The thread cannot be snoozed while a scheduled run is dispatching.",
        );
      }
    }
    if (change.action === "archive") {
      const active = prepareCached(this.database,
          `
            SELECT 1
            FROM automation_runs
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND anchor_thread_id = ?
              AND state IN (
                'claimed', 'dispatching', 'queued', 'running', 'uncertain'
              )
            LIMIT 1
          `,
        )
        .get(scope.tenantId, scope.principalId, threadId);
      if (active) {
        throw new DomainError(
          "invalid_transition",
          "The thread cannot be archived while an automation run is active.",
        );
      }
    }
  }

  #archiveFamilyThreadIds(
    scope: RequestScope,
    threadId: string,
  ): readonly string[] {
    const rows = prepareCached(this.database,
        `SELECT family.threadId
         FROM (
           SELECT root.id AS threadId, 0 AS familyOrder
           FROM application_threads AS root
           WHERE root.tenant_id = ? AND root.owner_principal_id = ?
             AND root.id = ?
           UNION ALL
           SELECT closure.descendant_thread_id AS threadId, 1 AS familyOrder
           FROM thread_lineage_closure AS closure
           INNER JOIN thread_fork_origins AS origin
             ON origin.tenant_id = closure.tenant_id
             AND origin.owner_principal_id = closure.owner_principal_id
             AND origin.child_thread_id = closure.descendant_thread_id
             AND origin.origin_state = 'committed'
           WHERE closure.tenant_id = ? AND closure.owner_principal_id = ?
             AND closure.ancestor_thread_id = ?
         ) AS family
         ORDER BY family.familyOrder, family.threadId
         LIMIT 10001`,
      )
      .all(
        scope.tenantId,
        scope.principalId,
        threadId,
        scope.tenantId,
        scope.principalId,
        threadId,
      ) as readonly { readonly threadId: string }[];
    if (rows.length > 10_000) {
      throw new DomainError(
        "invalid_transition",
        "The thread family is outside the supported application bounds.",
      );
    }
    return rows.map(({ threadId: candidate }) => candidate);
  }

  #assertPendingQuestionCount(scope: RequestScope, threadIds: readonly string[], expected: number | undefined): void {
    if (expected === undefined) return;
    let count = 0;
    for (let offset = 0; offset < threadIds.length; offset += 500) {
      const ids = threadIds.slice(offset, offset + 500);
      const row = this.database.prepare(`
        SELECT coalesce(sum(json_array_length(payload_json, '$.questions')), 0) AS count
        FROM question_requests
        WHERE tenant_id = ? AND principal_id = ? AND payload_json IS NOT NULL
          AND thread_id IN (${ids.map(() => "?").join(",")})
      `).get(scope.tenantId, scope.principalId, ...ids) as { count: number };
      count += row.count;
    }
    if (count !== expected) throw new DomainError(
      "conflict", "Pending questions changed while archive was being prepared. Review the updated impact and try again.");
  }

  #assertStashedPromptCount(
    scope: RequestScope,
    threadIds: readonly string[],
    expectedCount: number | undefined,
  ): void {
    if (expectedCount === undefined) return;
    if (this.#countStashedPrompts(scope, threadIds) !== expectedCount) {
      throw new DomainError(
        "conflict",
        "Stashed prompts changed while this action was being confirmed. Review the updated impact and try again.",
      );
    }
  }

  #countStashedPrompts(scope: RequestScope, threadIds: readonly string[]): number {
    let actualCount = 0;
    for (let offset = 0; offset < threadIds.length; offset += 500) {
      const page = threadIds.slice(offset, offset + 500);
      const row = this.database
        .prepare(
          `SELECT count(*) AS count
           FROM prompt_stashes
           WHERE tenant_id = ? AND principal_id = ?
             AND thread_id IN (${page.map(() => "?").join(", ")})`,
        )
        .get(scope.tenantId, scope.principalId, ...page) as {
        readonly count: number;
      };
      actualCount += row.count;
    }
    return actualCount;
  }

  // A recovery record is eligible for preparation at preview time. After
  // preparation, a remaining or freshly observed obligation blocks the commit.
  #assertArchiveRecoverySettled(scope: RequestScope, threadIds: readonly string[]): void {
    for (let offset = 0; offset < threadIds.length; offset += 500) {
      const page = threadIds.slice(offset, offset + 500);
      const row = this.database
        .prepare(
          `SELECT 1 FROM thread_archive_obligations
        WHERE tenant_id = ? AND principal_id = ? AND thread_id IN (${page.map(() => "?").join(", ")}) LIMIT 1`,
        )
        .get(scope.tenantId, scope.principalId, ...page);
      if (row) throw new DomainError("invalid_transition", "Sedes still needs to verify agent work or output before archiving. Try archiving again.", true);
    }
  }

  #assertArchiveThreadsDurablyInactive(
    scope: RequestScope,
    threadIds: readonly string[],
  ): void {
    if (this.findArchiveDurablyBlockedThreadIds(scope, threadIds).size > 0) {
      throw new DomainError(
        "invalid_transition",
        "The thread family cannot be archived while it has active or unresolved work.",
      );
    }
  }

  #assertBulkThreadsDurablyInactive(
    scope: RequestScope,
    threadIds: readonly string[],
  ): void {
    if (this.findArchiveDurablyBlockedThreadIds(scope, threadIds).size > 0) {
      throw new DomainError(
        "invalid_transition",
        "The stack cannot be changed while one of its affected threads has active or unresolved work.",
      );
    }
  }

  #assertBulkInventoryTargets(targets: readonly BulkInventoryTarget[]): void {
    if (
      targets.length < 2 ||
      targets.length > MAXIMUM_BULK_INVENTORY_TARGETS ||
      new Set(targets.map(({ threadId }) => threadId)).size !==
        targets.length ||
      targets.some(
        ({ threadId, expectedRevision }) =>
          !UUID_PATTERN.test(threadId) ||
          !Number.isInteger(expectedRevision) ||
          expectedRevision < 0,
      )
    ) {
      throw new Error("bulk_inventory_targets_invalid");
    }
  }

  #writeInventory(state: InventoryPrincipalStateRecord): void {
    const result = prepareCached(this.database,
        `
          UPDATE thread_principal_state
          SET inventory_state = ?, state_changed_at = ?,
            snoozed_at = ?, snoozed_until = ?, woke_at = ?, wake_reason = ?,
            wake_acknowledged_at = ?, inventory_revision = ?,
            wake_reminder_text = ?
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            AND inventory_revision = ?
        `,
      )
      .run(
        state.inventoryState,
        state.stateChangedAt,
        state.snoozedAt,
        state.snoozedUntil,
        state.wokeAt,
        state.wakeReason,
        state.wakeAcknowledgedAt,
        state.inventoryRevision,
        state.wakeReminderText,
        state.tenantId,
        state.principalId,
        state.threadId,
        state.inventoryRevision - 1,
      );
    if (result.changes !== 1) {
      throw new DomainError(
        "inventory_revision_conflict",
        "The thread inventory changed in another client.",
      );
    }
  }

  #targetTurn(current: InventoryPrincipalStateRecord, expected: string | null | undefined): string | undefined {
    const live = this.currentInventoryTurn?.(current, current.threadId);
    if (expected !== undefined && (live ?? null) !== expected) {
      throw new DomainError("conflict", "The running turn changed. Review the thread and try again.");
    }
    if (current.pendingAction && !live) {
      throw new DomainError("conflict", "The turn is ending. Wait for the pending action or cancel it.");
    }
    return live;
  }

  #setTurnAction(current: InventoryPrincipalStateRecord,
    request?: { turnId: string; action: "park" | "settle"; stashCount?: number }, notice?: string,
  ): void {
    if (request && current.inventoryState !== "active") {
      throw new DomainError("invalid_transition", "Return this thread to Active before scheduling an action.");
    }
    const changed = prepareCached(this.database, `
      UPDATE thread_principal_state SET inventory_turn_id = ?, turn_action = ?, turn_action_stash_count = ?,
        turn_action_notice = ?, inventory_revision = inventory_revision + 1
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND inventory_revision = ?
    `).run(request?.turnId ?? null, request?.action ?? null, request?.stashCount ?? null, notice ?? null,
      current.tenantId, current.principalId, current.threadId, current.inventoryRevision);
    if (!changed.changes) throw new DomainError("inventory_revision_conflict", "The pending action changed.");
    this.#bumpGeneration(current);
  }

  #receipt(
    scope: RequestScope,
    mutationId: string,
  ): MutationReceipt | undefined {
    return prepareCached(this.database,
        `
          SELECT thread_id AS threadId, operation_kind AS operationKind,
            request_fingerprint AS requestFingerprint,
            result_json AS resultJson
          FROM mutation_receipts
          WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, mutationId) as
      MutationReceipt | undefined;
  }

  #assertReceipt(
    receipt: MutationReceipt,
    threadId: string,
    operationKind: string,
    requestFingerprint: string,
  ): void {
    if (
      receipt.threadId !== threadId ||
      receipt.operationKind !== operationKind ||
      receipt.requestFingerprint !== requestFingerprint
    ) {
      throw new DomainError(
        "conflict",
        "The mutation ID was reused for a different operation.",
      );
    }
  }

  #insertReceipt(
    scope: RequestScope,
    threadId: string,
    mutationId: string,
    operationKind: string,
    requestFingerprint: string,
    result: unknown,
    now: number,
  ): void {
    prepareCached(this.database,
        `
          INSERT INTO mutation_receipts(
            tenant_id, principal_id, thread_id, mutation_id, operation_kind,
            request_fingerprint, result_code, result_json, replayable, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, 1, ?)
        `,
      )
      .run(
        scope.tenantId,
        scope.principalId,
        threadId,
        mutationId,
        operationKind,
        requestFingerprint,
        JSON.stringify(result),
        now,
      );
  }

  #project(scope: RequestScope, projectId: string): InventoryProjectRecord {
    const row = prepareCached(this.database, `SELECT ${projectColumns} FROM projects
      WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
      .get(scope.tenantId, scope.principalId, projectId) as InventoryProjectRecord | undefined;
    if (!row) throw new DomainError("not_found", "The project was not found.");
    return row;
  }

  #assertProjectRevision(project: InventoryProjectRecord, expectedRevision: number): void {
    if (project.revision !== expectedRevision) {
      throw new DomainError("conflict", "The project changed. Refresh and try again.");
    }
  }

  #assertProjectMembershipRevision(project: InventoryProjectRecord, expectedMembershipRevision: number): void {
    if (project.membershipRevision !== expectedMembershipRevision) {
      throw new DomainError("conflict", "The project's locations changed. Refresh and try again.");
    }
  }

  /** Resolves the project a location joins, creating a new one when asked. */
  #admitProject(scope: RequestScope, assignment: InventoryProjectAssignment, now: number): string {
    if (assignment.kind === "new") {
      assertProjectName(assignment.name);
      const id = randomUUID();
      prepareCached(this.database, `INSERT INTO projects(
          tenant_id, owner_principal_id, id, name, revision, membership_revision,
          removed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 0, 0, NULL, ?, ?)`)
        .run(scope.tenantId, scope.principalId, id, assignment.name, now, now);
      return id;
    }
    const project = this.#project(scope, assignment.projectId);
    if (project.removedAt !== null) {
      throw new DomainError("invalid_transition", "The project was removed. Restore it before adding locations to it.");
    }
    if (assignment.expectedMembershipRevision !== undefined) {
      this.#assertProjectMembershipRevision(project, assignment.expectedMembershipRevision);
    }
    return project.id;
  }

  #touchProjectMembership(scope: RequestScope, projectId: string, now: number): void {
    const result = prepareCached(this.database, `UPDATE projects
      SET membership_revision = membership_revision + 1, revision = revision + 1, updated_at = ?
      WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`)
      .run(now, scope.tenantId, scope.principalId, projectId);
    if (result.changes !== 1) throw new DomainError("not_found", "The project was not found.");
  }

  #threadIdsForWorkspace(scope: RequestScope, workspaceId: string): string[] {
    return (prepareCached(this.database, `SELECT id FROM application_threads
      WHERE tenant_id = ? AND owner_principal_id = ? AND workspace_id = ? ORDER BY id`)
      .all(scope.tenantId, scope.principalId, workspaceId) as Array<{ id: string }>).map(row => row.id);
  }

  #activeLocations(scope: RequestScope, projectId: string): ProjectRemovalLocation[] {
    return (prepareCached(this.database, `SELECT id AS workspaceId, environment_id AS environmentId FROM workspaces
      WHERE tenant_id = ? AND owner_principal_id = ? AND project_id = ? AND removed_at IS NULL ORDER BY id`)
      .all(scope.tenantId, scope.principalId, projectId) as Array<{ workspaceId: string; environmentId: string }>)
      .map(location => ({ ...location, threadIds: this.#threadIdsForWorkspace(scope, location.workspaceId) }));
  }

  /** Durable blockers to removing one location, in a fixed kind order. */
  #locationRemovalBlockers(
    scope: RequestScope,
    location: ProjectRemovalLocation,
  ): ProjectRemovalBlocker<DurableProjectRemovalBlockerKind>[] {
    const blocker = (
      kind: DurableProjectRemovalBlockerKind,
      threadIds: readonly string[],
    ): ProjectRemovalBlocker<DurableProjectRemovalBlockerKind>[] =>
      threadIds.length === 0 ? [] : [{ workspaceId: location.workspaceId, environmentId: location.environmentId, kind, threadIds }];
    const ids = (rows: unknown[]) => (rows as Array<{ threadId: string }>).map(row => row.threadId);
    const durable = this.findArchiveDurablyBlockedThreadIds(scope, location.threadIds);
    const scheduled = ids(prepareCached(this.database, `SELECT DISTINCT thread.id AS threadId FROM automation_definitions AS automation
      JOIN application_threads AS thread ON thread.tenant_id = automation.tenant_id
        AND thread.owner_principal_id = automation.owner_principal_id AND thread.id = automation.anchor_thread_id
      WHERE thread.tenant_id = ? AND thread.owner_principal_id = ? AND thread.workspace_id = ?
        AND automation.enabled = 1 AND automation.deleted_at IS NULL AND automation.completed_at IS NULL
      ORDER BY thread.id`).all(scope.tenantId, scope.principalId, location.workspaceId));
    const terminals = ids(prepareCached(this.database, `SELECT DISTINCT thread_id AS threadId FROM terminals
      WHERE tenant_id = ? AND owner_principal_id = ? AND workspace_id = ?
        AND lifecycle NOT IN ('exited', 'failed') ORDER BY thread_id`)
      .all(scope.tenantId, scope.principalId, location.workspaceId));
    return [
      ...blocker("durable_work", location.threadIds.filter(id => durable.has(id))),
      ...blocker("enabled_schedule", scheduled),
      ...blocker("live_terminal", terminals),
    ];
  }

  #projectListings(scope: RequestScope, projectId?: string): InventoryProjectListing[] {
    const only = projectId === undefined ? [] : [projectId];
    const projects = prepareCached(this.database, `SELECT ${projectColumns} FROM projects
      WHERE tenant_id = ? AND owner_principal_id = ? ${projectId === undefined ? "" : "AND id = ?"}
      ORDER BY name COLLATE NOCASE, id`)
      .all(scope.tenantId, scope.principalId, ...only) as InventoryProjectRecord[];
    const rows = prepareCached(this.database, `SELECT workspace.project_id AS projectId, workspace.id,
        workspace.environment_id AS environmentId, environment.label AS environmentLabel,
        workspace.display_name AS displayName, workspace.canonical_path AS canonicalPath,
        workspace.availability = 'available' AND environment.availability = 'available' AS available,
        workspace.removed_at AS removedAt, workspace.removed_with_project AS removedWithProject,
        workspace.revision,
        (SELECT COUNT(*) FROM application_threads AS thread WHERE thread.tenant_id = workspace.tenant_id
          AND thread.owner_principal_id = workspace.owner_principal_id AND thread.workspace_id = workspace.id) AS threadCount
      FROM workspaces AS workspace JOIN execution_environments AS environment
        ON environment.tenant_id = workspace.tenant_id AND environment.owner_principal_id = workspace.owner_principal_id
        AND environment.id = workspace.environment_id
      WHERE workspace.tenant_id = ? AND workspace.owner_principal_id = ?
        ${projectId === undefined ? "" : "AND workspace.project_id = ?"}
      ORDER BY environment.label COLLATE NOCASE, workspace.canonical_path, workspace.id`)
      .all(scope.tenantId, scope.principalId, ...only) as Array<
        Omit<InventoryProjectLocationRecord, "available" | "removedWithProject"> & {
          readonly projectId: string;
          readonly available: number;
          readonly removedWithProject: number;
        }>;
    const locations = new Map<string, InventoryProjectLocationRecord[]>();
    for (const { projectId: owner, available, removedWithProject, ...location } of rows) {
      const group = locations.get(owner) ?? [];
      group.push({ ...location, available: available === 1, removedWithProject: removedWithProject === 1 });
      locations.set(owner, group);
    }
    // Exact project ownership survives location/project removal. Count retained
    // objects, including completed tasks and archived workpads, without joining
    // locations (which would multiply shared objects across directories).
    const counts = (table: "tasks" | "workpads") => new Map(
      (prepareCached(this.database, `SELECT project_id AS projectId, COUNT(*) AS count FROM ${table}
        WHERE tenant_id = ? AND owner_principal_id = ? AND scope_kind = 'project'
          ${projectId === undefined ? "" : "AND project_id = ?"}
        GROUP BY project_id`).all(scope.tenantId, scope.principalId, ...only) as Array<{
          projectId: string; count: number;
        }>).map(({ projectId: id, count }) => [id, count]),
    );
    const tasks = counts("tasks");
    const workpads = counts("workpads");
    return projects.map(project => ({
      ...project, taskCount: tasks.get(project.id) ?? 0, workpadCount: workpads.get(project.id) ?? 0,
      locations: locations.get(project.id) ?? [],
    }));
  }

  #bumpGeneration(scope: RequestScope): void {
    const result = prepareCached(this.database,
        `
          UPDATE principal_generations
          SET inventory_generation = inventory_generation + 1
          WHERE tenant_id = ? AND principal_id = ?
        `,
      )
      .run(scope.tenantId, scope.principalId);
    if (result.changes !== 1) {
      throw new DomainError(
        "conflict",
        "The principal inventory generation is missing.",
      );
    }
  }
}
