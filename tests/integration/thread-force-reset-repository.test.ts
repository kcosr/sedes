import { ThreadArchiveObligationRepository } from "../../src/server/db/repositories/thread-archive-obligation-repository.js";
import { describe, expect, it, vi } from "vitest";
import { AutomationForkTargetResolver } from "../../src/server/runtime/automation-fork-target.js";
import { AutomationDispatcher } from "../../src/server/runtime/automation-dispatcher.js";
import { AutomationService } from "../../src/server/domain/automation-service.js";
import type Database from "better-sqlite3";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import {
  applyBackendNormalizationMigration,
  applyDatabaseMigrations,
  backendNormalizedMigrations,
} from "../../src/server/db/migrate.js";
import { AutomationRepository } from "../../src/server/db/repositories/automation-repository.js";
import { BackendCheckpointRepository } from "../../src/server/db/repositories/backend-checkpoint-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { ConversationCreationRepository } from "../../src/server/db/repositories/conversation-creation-repository.js";
import { ConversationDraftRepository } from "../../src/server/db/repositories/conversation-draft-repository.js";
import { ConversationOperationRepository, queuedInputAbandonmentReceiptId } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ProviderFeatureMutationRepository } from "../../src/server/db/repositories/provider-feature-mutation-repository.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { TaskRepository } from "../../src/server/db/repositories/task-repository.js";
import { ThreadForceResetRepository } from "../../src/server/db/repositories/thread-force-reset-repository.js";
import { ThreadLineageRepository } from "../../src/server/db/repositories/thread-lineage-repository.js";
import { ThreadArchiveService } from "../../src/server/domain/thread-archive-service.js";
import { directThreadExecutionWorkspaceLifecycle } from "../../src/server/pi-sandbox/pi-sandbox-lifecycle-service.js";
import { DomainError } from "../../src/server/domain/errors.js";
import type { RequestScope } from "../../src/server/identity/identity-provider.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import type { ThreadRunState } from "../../src/shared/protocol/conversation.js";
import { OverlayRepository } from "../support/schema9/overlay-repository.js";
import { ThreadInventoryService } from "../support/schema9/thread-inventory-service.js";

const configuration = parseResolvedBackendConfiguration({
  schemaVersion: 10,
  executionEnvironments: [
    {
      id: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      kind: "local",
      label: "Local",
    },
  ],
  backends: [
    {
      id: "pi-primary",
      kind: "pi",
      label: "Primary Pi",
      enabled: true,
      modelPolicy: { type: "catalog" },
    },
  ],
  targets: [
    {
      id: "local-primary",
      kind: "pi_sdk",
      label: "Primary Local SDK",
      backendInstanceId: "pi-primary",
      executionEnvironmentId: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      enabled: true,
    },
  ],
  defaultTargetId: "local-primary",
});

type Fixture = {
  readonly database: Database.Database;
  readonly scope: RequestScope;
  readonly rootId: string;
  readonly childId: string;
  readonly grandchildId: string;
  readonly workspaceId: string;
};

const migratedFamily = databaseSnapshotFixture(() => {
  const database = openOverlayDatabase(":memory:");
  const scope = new SingleUserIdentityProvider(database).getScope();
  const legacy = new ThreadInventoryService(new OverlayRepository(database));
  const environment = legacy.getLocalEnvironment(scope);
  const workspace = legacy.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/thread-force-reset",
      displayName: "Thread force reset",
      availability: "available",
      trustState: "trusted",
    },
    100,
  );
  const create = (title: string, now: number) =>
    legacy.createThread(scope, { workspaceId: workspace.id, title }, now).thread
      .id;
  const rootId = create("Root", 200);
  const childId = create("Child", 210);
  const grandchildId = create("Grandchild", 220);
  legacy.saveDraft(
    scope,
    rootId,
    { text: "queued after reset audit", expectedRevision: 0 },
    230,
  );
  applyBackendNormalizationMigration(database, {
    configuration,
    quiescentCutoverConfirmed: true,
    appliedAt: 300,
  });
  applyDatabaseMigrations(database, backendNormalizedMigrations);
  return {
    database,
    data: {
      scope,
      rootId,
      childId,
      grandchildId,
      workspaceId: workspace.id,
    },
  };
});

function fixture(): Fixture {
  const { database, data } = migratedFamily();
  return { database, ...data };
}

function revision(current: Fixture, threadId: string): number {
  return (
    current.database
      .prepare(
        `SELECT revision FROM application_threads
         WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
      )
      .get(current.scope.tenantId, current.scope.principalId, threadId) as {
      readonly revision: number;
    }
  ).revision;
}

function bind(
  current: Fixture,
  threadId: string,
  nativeId = `session-${threadId}`,
): void {
  new ConversationBindingRepository(
    current.database,
  ).bindDiscoveredConversation(current.scope, threadId, {
    backendConversationId: nativeId,
    now: 400,
  });
}

function registerCompletionCallback(
  current: Fixture,
  input: {
    readonly id: string;
    readonly callerThreadId: string;
    readonly targetThreadId: string;
    readonly targetOperationId: string;
  },
): void {
  current.database
    .prepare(
      `INSERT INTO thread_completion_callbacks(
         tenant_id, owner_principal_id, id, caller_thread_id,
         target_thread_id, target_operation_id, state, registered_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'registered', ?)`,
    )
    .run(
      current.scope.tenantId,
      current.scope.principalId,
      input.id,
      input.callerThreadId,
      input.targetThreadId,
      input.targetOperationId,
      450,
    );
}

function prepareFork(
  current: Fixture,
  sourceThreadId: string,
  childThreadId: string,
  suffix: string,
): void {
  const checkpoint = new BackendCheckpointRepository(current.database).create(
    current.scope,
    sourceThreadId,
    {
      id: `checkpoint-${suffix}`,
      applicationTurnId: `turn-${suffix}`,
      opaqueReference: `leaf-${suffix}`,
      now: 500,
    },
  );
  new ThreadLineageRepository(current.database).prepareOrigin(current.scope, {
    childThreadId,
    sourceThreadId,
    sourceTurnId: `turn-${suffix}`,
    sourceTurnCompletedAt: 490,
    sourceTurnRevision: 1,
    sourceCheckpointId: checkpoint.id,
    originKind: "user_fork",
    initiatingPrincipalId: current.scope.principalId,
    branchMethod: "provider_native",
    creationOperationId: `fork-${suffix}`,
    now: 510,
  });
}

function prepareForkCreation(current: Fixture): void {
  prepareFork(current, current.rootId, current.childId, "root-child");
  const creation = new ConversationCreationRepository(current.database);
  creation.prepare(current.scope, current.childId, {
    attemptId: "fork-attempt",
    mutationId: "fork-root-child",
    expectedThreadRevision: revision(current, current.childId),
    creationKind: "fork",
    forkChildIdentity: "provider_assigned",
    forkCreationRecovery: "potentially_unknown",
    sourceKind: "user_fork",
    initialInputText: null,
    initialAttachmentIds: [],
    backendCreationCorrelation: "fork-correlation",
    now: 520,
  });
  creation.markExternalCallStarted(
    current.scope,
    current.childId,
    "fork-attempt",
    530,
  );
}

function prepareRootBlockers(current: Fixture): {
  readonly queueId: string;
  readonly interruptId: string;
  readonly featureMutationId: string;
  readonly automationId: string;
  readonly automationRunId: string;
  readonly taskId: string;
  readonly completedTaskId: string;
} {
  bind(current, current.rootId);

  const drafts = new ConversationDraftRepository(current.database);
  const draft = drafts.get(current.scope, current.rootId);
  const queue = new QueuedInputRepository(current.database);
  const queued = queue.enqueue(current.scope, current.rootId, {
    id: "reset-queue",
    mutationId: "reset-queue-mutation",
    text: draft.text,
    contextExcerpts: draft.contextExcerpts,
    taskReferences: draft.taskReferences,
    attachmentIds: draft.attachments.map(({ id }) => id),
    source: {
      kind: "composer",
      requestedDeliveryMode: "queue",
      resolvedDeliveryMode: "queue",
      expectedThreadRevision: revision(current, current.rootId),
      expectedDraftRevision: draft.revision,
    },
    now: 540,
  }).item;
  expect(
    queue.claimHead(current.scope, current.rootId, "reset-queue-anchor", 545)
      ?.id,
  ).toBe(queued.id);

  const interruptId = "00000000-0000-4000-8000-000000000111";
  new ConversationOperationRepository(current.database).prepareInterrupt(
    current.scope,
    current.rootId,
    { operationId: interruptId, now: 550 },
  );

  const featureMutationId = "feature-reset";
  new ProviderFeatureMutationRepository(current.database).prepare(
    current.scope,
    {
      applicationThreadId: current.rootId,
      mutationId: featureMutationId,
      featureId: "example.feature",
      schemaVersion: 1,
      actionId: "apply",
      requestFingerprint: "a".repeat(64),
      expectedThreadRevision: revision(current, current.rootId),
      expectedMutationRevision: 1,
      desiredPostcondition: { enabled: true },
      now: 560,
    },
  );

  const automations = new AutomationRepository(current.database);
  const automationId = "automation-reset";
  const automationRunId = "automation-reset-run";
  automations.createDefinition(current.scope, {
    id: automationId,
    anchorThreadId: current.rootId,
    name: "Reset audit",
    prompt: "Run after the reset audit",
    precheck: null,
    runMode: "same_thread",
    enabled: true,
    schedule: { kind: "date_time", runAt: 10_000 },
    misfirePolicy: "coalesce",
    nextRunAt: 10_000,
    now: 570,
  });
  const claimToken = "automation-reset-claim";
  automations.createManualRun(current.scope, automationId, {
    runId: automationRunId,
    occurrenceKey: "automation-reset-occurrence",
    scheduledFor: 571,
    claimToken,
    leaseExpiresAt: 20_000,
    dispatchMutationId: "automation-reset-dispatch",
    now: 571,
  });
  automations.updateRunState(current.scope, automationId, automationRunId, {
    expectedState: "claimed",
    state: "dispatching",
    claimToken,
    retainPromptSnapshot: true,
    now: 572,
  });

  prepareForkCreation(current);
  const taskId = new TaskRepository(current.database).create(current.scope, {
    title: "Follow up on provisional child",
    scope: { kind: "thread", threadId: current.childId },
    mutationId: "child-task-create",
    now: 580,
  }).id;
  const tasks = new TaskRepository(current.database);
  const completedTask = tasks.create(current.scope, {
    title: "Completed work on provisional child",
    scope: { kind: "thread", threadId: current.childId },
    mutationId: "completed-child-task-create",
    now: 581,
  });
  const completedTaskId = tasks.update(current.scope, completedTask.id, {
    completed: true,
    expectedRevision: completedTask.revision,
    mutationId: "completed-child-task-finish",
    now: 582,
  }).id;
  return {
    queueId: queued.id,
    interruptId,
    featureMutationId,
    automationId,
    automationRunId,
    taskId,
    completedTaskId,
  };
}

function archiveService(
  current: Fixture,
  runtimeStates = new Map<string, ThreadRunState>(),
): ThreadArchiveService {
  const inventory = new InventoryRepository(current.database);
  const tasks = new TaskRepository(current.database);
  return new ThreadArchiveService({
    inventory,
    lineage: new ThreadLineageRepository(current.database),
    summaries: {
      listByIds: (scope, threadIds) =>
        threadIds.map((threadId) => {
          const aggregate = inventory.getThread(scope, threadId);
          return {
            id: threadId,
            workspaceId: aggregate.thread.workspaceId,
            targetId: aggregate.thread.connectionProfileId,
            title: { text: aggregate.thread.title },
            backend: { label: { text: "Pi" }, brand: "pi" as const },
            backingState: aggregate.thread.backingState,
            inventoryState: aggregate.inventory.inventoryState,
            inventoryRevision: aggregate.inventory.inventoryRevision,
            preferredWorktree: null,
            preferredWorktreeRevision: 0,
            pinned: false,
            pinRevision: 0,
            bookmarkRevision: aggregate.inventory.bookmarkRevision,
            turnBookmarkCount: 0,
            nonArchivedWorkpadCount: 0,
            groupId: null,
            groupAssignmentRevision: 0,
            threadRevision: aggregate.thread.revision,
            queuedInputCount: 0,
          pendingQuestionCount: 0,
            stashedPromptCount: 0,
            available: aggregate.thread.availability === "available",
            lastActivityAt: new Date(
              aggregate.thread.lastActivityAt,
            ).toISOString(),
            stateChangedAt: new Date(
              aggregate.inventory.stateChangedAt,
            ).toISOString(),
            automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
            attention: {
              wake: false,
              automationContext: null,
              unseenCompletion: false,
              queueFailure: false,
            },
          };
        }),
    },
    runtimes: {
      captureLoadedState: async (_scope, threadId) => {
        const runState = runtimeStates.get(threadId);
        return runState ? { runState } : undefined;
      },
      runWithRuntimeRetired: async (_scope, _threadId, operation) =>
        operation(),
      releaseProviderResidency: async () => undefined,
    },
    publications: { publishCommitted: async () => undefined },
    tasks,
    taskPublications: { publishTaskChange: async () => undefined },
    executionWorkspaces: directThreadExecutionWorkspaceLifecycle,
    now: () => 900,
  });
}

describe("thread force-reset repository", () => {
  it.each(["dispatched", "pending_materialization", "failed_unknown", "not_sent", "lost_reply", "resend_reserved"] as const)("looks up composer and queued Steer abandonment after Force Reset: %s", state => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      const queue = new QueuedInputRepository(current.database);
      const operations = new ConversationOperationRepository(current.database);
      const draft = new ConversationDraftRepository(current.database).get(current.scope, current.rootId);
      const queued = queue.enqueue(current.scope, current.rootId, {
        id: "composer-steer-row", mutationId: "composer-steer-operation", text: draft.text,
        contextExcerpts: draft.contextExcerpts, taskReferences: draft.taskReferences, attachmentIds: [],
        // Manual promotion owns a distinct operation from the original queue admission.
        source: { kind: "composer", requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue",
          expectedThreadRevision: revision(current, current.rootId), expectedDraftRevision: draft.revision }, now: 500,
      }).item;
      const expectedThreadRevision = revision(current, current.rootId);
      const reservation = queue.reserveHeadForSteer(current.scope, current.rootId, queued.id, {
        steerOperationId: "queued-steer-operation", expectedThreadRevision, now: 510,
      });
      operations.prepareQueuedInputSteer(current.scope, current.rootId, {
        mutationId: "queued-steer-operation", queuedInputId: queued.id, text: queued.text,
        contextExcerpts: queued.contextExcerpts, attachmentIds: [], taskContexts: queued.taskContexts,
        expectedThreadRevision, priorQueueState: reservation.priorState,
        priorNextAttemptAt: reservation.priorNextAttemptAt, priorDiagnostic: reservation.priorDiagnostic, now: 511,
      });
      if (state === "lost_reply" || state === "resend_reserved") {
        operations.markSteerSubmissionStarted(current.scope, "queued-steer-operation", { kind: "turn", turnId: "live" });
        queue.markSteerUncertain(current.scope, current.rootId, queued.id, {
          steerOperationId: "queued-steer-operation", diagnostic: "Timed out", allowResend: true, now: 512,
        });
        if (state === "resend_reserved") {
          expect(queue.reserveSteerResend(current.scope, current.rootId, queued.id, "queued-steer-operation", "linked")).toBe(true);
        }
      } else {
        operations.markSteerSubmissionStarted(current.scope, "queued-steer-operation", { kind: "conversation" });
        operations.markSteerInFlight(current.scope, "queued-steer-operation", 512,
          state === "dispatched" ? "dispatched" : "pending_materialization");
      }
      const diagnostic = "Steer tracking ended before explicit abandonment.";
      if (state === "failed_unknown") {
        operations.failSteerUnknown(current.scope, "queued-steer-operation", diagnostic, 520);
        queue.failSteerUnknown(current.scope, current.rootId, queued.id, {
          steerOperationId: "queued-steer-operation", expectedState: "dispatching", diagnostic, now: 520,
        });
      } else if (state === "not_sent") {
        operations.rejectSteerBeforeAcceptance(current.scope, "queued-steer-operation");
        queue.failSteerNotSent(current.scope, current.rootId, queued.id, {
          steerOperationId: "queued-steer-operation", expectedState: "dispatching", diagnostic, now: 520,
        });
      }
      const terminalReceipt = current.database.prepare("SELECT result_code, result_json FROM mutation_receipts WHERE mutation_id = ?")
        .get("queued-steer-operation");
      const markerId = queuedInputAbandonmentReceiptId(current.rootId, queued.mutationId);
      const requested = [queued.mutationId, "queued-steer-operation", markerId, "reset-steers", "missing"];
      expect(operations.listAbandonedOperations(current.scope, current.rootId, requested)).toEqual([]);
      const resets = new ThreadForceResetRepository(current.database);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: resets.impact(current.scope, current.rootId).blockerFingerprint,
        mutationId: "reset-steers", now: 600,
      });
      expect(queue.get(current.scope, current.rootId, queued.id)).toMatchObject({
        state: "failed", failureAcknowledgedAt: 600, reconciliationToken: null,
      });
      expect(operations.listAbandonedOperations(current.scope, current.rootId, requested))
        .toEqual(state === "failed_unknown" || state === "not_sent" ? [queued.mutationId] : [queued.mutationId, "queued-steer-operation"]);
      expect(queue.steerRecovery(current.scope, current.rootId, queued.id, "queued-steer-operation")).toBeUndefined();
      expect(queue.reserveSteerResend(current.scope, current.rootId, queued.id, "queued-steer-operation", "another")).toBe(false);
      if (state === "failed_unknown" || state === "not_sent") {
        // The source queue operation proves explicit presentation abandonment;
        // native unknown/never-sent evidence retains its original meaning.
        expect(queue.get(current.scope, current.rootId, queued.id)).toMatchObject({
          resolvedAt: 520, diagnostic, failureReason: state === "not_sent" ? "not_sent" : null,
        });
        expect(current.database.prepare("SELECT result_code, result_json FROM mutation_receipts WHERE mutation_id = ?")
          .get("queued-steer-operation")).toEqual(terminalReceipt);
      }
      expect(operations.listAbandonedOperations(current.scope, current.childId, requested)).toEqual([]);
      expect(operations.listAbandonedOperations({ ...current.scope, tenantId: "foreign" }, current.rootId, requested)).toEqual([]);
      expect(operations.listAbandonedOperations({ ...current.scope, principalId: "foreign" }, current.rootId, requested)).toEqual([]);
    } finally { current.database.close(); }
  });

  it("preserves the exact question-response source identity through Force Reset", () => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      const questionId = "20000000-0000-4000-8000-000000000001";
      const operationId = `question:${questionId}:1`;
      new QueuedInputRepository(current.database).enqueue(current.scope, current.rootId, {
        id: "question-response-row", mutationId: operationId, text: "User responded: Yes",
        contextExcerpts: [], taskReferences: [], attachmentIds: [],
        source: {
          kind: "question_response", resolvedDeliveryMode: "queue", expectedThreadRevision: revision(current, current.rootId),
          inputOrigin: { kind: "question_response", requestId: questionId, sourceItemId: "question-tool",
            answers: [{ questionIndex: 0, question: "Continue?", answer: "Yes" }] },
        }, now: 500,
      });
      const operations = new ConversationOperationRepository(current.database);
      expect(operations.listAbandonedOperations(current.scope, current.rootId, [operationId])).toEqual([]);
      const resets = new ThreadForceResetRepository(current.database);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: resets.impact(current.scope, current.rootId).blockerFingerprint,
        mutationId: "reset-question-response", now: 600,
      });
      expect(operations.listAbandonedOperations(current.scope, current.rootId, [operationId, `question:${questionId}:2`, questionId]))
        .toEqual([operationId]);
      expect(operations.listAbandonedOperations(current.scope, current.childId, [operationId])).toEqual([]);
    } finally { current.database.close(); }
  });

  it("recognizes only the exact scoped First Send mutation after explicit force reset", () => {
    const current = fixture();
    try {
      const creation = new ConversationCreationRepository(current.database);
      const operations = new ConversationOperationRepository(current.database);
      creation.prepare(current.scope, current.rootId, {
        attemptId: "first-send-attempt", mutationId: "first-send-operation",
        expectedThreadRevision: revision(current, current.rootId),
        creationKind: "first_input", sourceKind: "direct_input",
        initialInputText: "First input", initialAttachmentIds: [],
        backendCreationCorrelation: "first-send-correlation", now: 500,
      });
      creation.markExternalCallStarted(current.scope, current.rootId, "first-send-attempt", 510);
      creation.markRecoveryRequired(current.scope, current.rootId, "first-send-attempt", {
        expected: "external_call_started", diagnostic: "Creation acceptance unknown", now: 520,
      });
      expect(operations.isOperationAbandoned(current.scope, current.rootId, "first-send-operation")).toBe(false);
      const resets = new ThreadForceResetRepository(current.database);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: resets.impact(current.scope, current.rootId).blockerFingerprint,
        mutationId: "reset-first-send", now: 600,
      });
      expect(operations.isOperationAbandoned(current.scope, current.rootId, "first-send-operation")).toBe(true);
      expect(operations.listAbandonedOperations(current.scope, current.rootId, ["first-send-operation", "first-send-attempt"]))
        .toEqual(["first-send-operation"]);
      for (const operationId of ["first-send-attempt", "first-send-correlation", "reset-first-send", "other-operation"]) {
        expect(operations.isOperationAbandoned(current.scope, current.rootId, operationId)).toBe(false);
      }
      expect(operations.isOperationAbandoned(current.scope, current.childId, "first-send-operation")).toBe(false);
      expect(operations.isOperationAbandoned({ ...current.scope, principalId: "another-principal" }, current.rootId, "first-send-operation")).toBe(false);
      expect(operations.isOperationAbandoned({ ...current.scope, tenantId: "another-tenant" }, current.rootId, "first-send-operation")).toBe(false);
    } finally {
      current.database.close();
    }
  });

  it("does not expose an abandoned fork creation as abandoned input", () => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      prepareForkCreation(current);
      const resets = new ThreadForceResetRepository(current.database);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: resets.impact(current.scope, current.rootId).blockerFingerprint,
        mutationId: "reset-fork-input-lookup", now: 600,
      });
      const operations = new ConversationOperationRepository(current.database);
      expect(operations.isOperationAbandoned(current.scope, current.childId, "fork-root-child")).toBe(true);
      expect(operations.listAbandonedOperations(current.scope, current.childId, ["fork-root-child"])).toEqual([]);
    } finally { current.database.close(); }
  });

  it.each(["dispatching", "failed"] as const)("rolls back Force Reset when a %s queue abandonment marker would collide with another receipt", state => {
    const current = fixture();
    try {
      const seeded = prepareRootBlockers(current);
      const queue = new QueuedInputRepository(current.database);
      if (state === "failed") queue.handleCleanFailure(current.scope, current.rootId, seeded.queueId, {
        expectedState: "dispatching", retryable: false, diagnostic: "Rejected before reset.", now: 640,
        retryPolicy: { maximumRetries: 1, baseDelayMilliseconds: 100, maximumDelayMilliseconds: 1_000 },
      });
      const operations = new ConversationOperationRepository(current.database);
      const markerId = queuedInputAbandonmentReceiptId(current.rootId, "reset-queue-mutation");
      operations.prepareInterrupt(current.scope, current.rootId, { operationId: markerId, now: 650 });
      const resets = new ThreadForceResetRepository(current.database);
      expect(() => resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: resets.impact(current.scope, current.rootId).blockerFingerprint,
        mutationId: "reset-marker-collision", now: 700,
      })).toThrow("UNIQUE constraint failed");
      expect(operations.findInterrupt(current.scope, markerId)?.state).toBe("prepared");
      expect(operations.isOperationAbandoned(current.scope, current.rootId, "reset-queue-mutation")).toBe(false);
      expect(queue.get(current.scope, current.rootId, seeded.queueId)).toMatchObject({ state, failureAcknowledgedAt: null });
      expect(current.database.prepare("SELECT 1 FROM thread_force_reset_receipts WHERE mutation_id = ?").get("reset-marker-collision")).toBeUndefined();
    } finally {
      current.database.close();
    }
  });

  it("retains exact operation abandonment after the original queued input is deleted", () => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      const queue = new QueuedInputRepository(current.database);
      const operations = new ConversationOperationRepository(current.database);
      const enqueue = (id: string, operationId: string, now: number) => queue.enqueue(current.scope, current.rootId, {
        id, mutationId: operationId, text: "Queued input", contextExcerpts: [], taskReferences: [], attachmentIds: [],
        source: { kind: "direct_input", resolvedDeliveryMode: "queue", expectedThreadRevision: revision(current, current.rootId) },
        now,
      });
      enqueue("old-queue", "old-operation", 500);
      queue.claimHead(current.scope, current.rootId, "old-anchor", 510);
      const resets = new ThreadForceResetRepository(current.database);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: resets.impact(current.scope, current.rootId).blockerFingerprint,
        mutationId: "reset-old-queue", now: 600,
      });
      expect(operations.isOperationAbandoned(current.scope, current.rootId, "old-operation")).toBe(true);
      current.database.prepare("DELETE FROM queued_inputs WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND id = ?")
        .run(current.scope.tenantId, current.scope.principalId, current.rootId, "old-queue");
      enqueue("new-queue", "new-operation", 700);
      expect(operations.isOperationAbandoned(current.scope, current.rootId, "old-operation")).toBe(true);
      expect(operations.isOperationAbandoned(current.scope, current.rootId, "new-operation")).toBe(false);
    } finally {
      current.database.close();
    }
  });

  it("blocks archive at both callback endpoints and atomically cancels registered callbacks", () => {
    const current = fixture();
    try {
      const callbackId = "11111111-1111-4111-8111-111111111111";
      registerCompletionCallback(current, {
        id: callbackId,
        callerThreadId: current.rootId,
        targetThreadId: current.childId,
        targetOperationId: "callback-target-operation",
      });
      const inventory = new InventoryRepository(current.database);
      expect(
        inventory.findArchiveDurablyBlockedThreadIds(current.scope, [
          current.rootId,
          current.childId,
          current.grandchildId,
        ]),
      ).toEqual(new Set([current.rootId, current.childId]));
      expect(() =>
        inventory.archiveThreads(current.scope, current.rootId, {
          expectedRevision: 0,
          mutationId: "archive-registered-callback",
          includeDescendants: false,
          expectedThreadIds: [current.rootId],
          blockedThreadIds: new Set(),
          executionWorkspaceDisposition: { kind: "keep" },
          now: 490,
        }),
      ).toThrow("active or unresolved work");

      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, current.childId);
      expect(impact).toMatchObject({
        resettable: true,
        blockers: [{ kind: "completion_callback", count: 1 }],
        affectedThreads: [{ threadId: current.childId, title: expect.any(String) }],
      });

      expect(() =>
        resets.forceReset(current.scope, current.childId, {
          expectedBlockerFingerprint: "0".repeat(64),
          mutationId: "stale-callback-reset",
          now: 500,
        }),
      ).toThrow("state changed");
      expect(
        current.database
          .prepare(
            `SELECT state FROM thread_completion_callbacks
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .get(current.scope.tenantId, current.scope.principalId, callbackId),
      ).toEqual({ state: "registered" });

      const committed = resets.forceReset(current.scope, current.childId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "callback-force-reset",
        now: 510,
      });
      expect(committed).toMatchObject({
        resetBlockers: [{ kind: "completion_callback", count: 1 }],
        releasedThreadIds: [current.childId, current.rootId].sort(),
      });
      expect(
        current.database
          .prepare(
            `SELECT state, cancelled_at AS cancelledAt,
               cancellation_reason AS cancellationReason,
               cancellation_mutation_id AS cancellationMutationId
             FROM thread_completion_callbacks
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .get(current.scope.tenantId, current.scope.principalId, callbackId),
      ).toEqual({
        state: "cancelled",
        cancelledAt: 510,
        cancellationReason:
          "The user force-reset an endpoint of this registered callback.",
        cancellationMutationId: "callback-force-reset",
      });
      expect(
        inventory.findArchiveDurablyBlockedThreadIds(current.scope, [
          current.rootId,
          current.childId,
        ]),
      ).toEqual(new Set());
    } finally {
      current.database.close();
    }
  });

  it("admits, fingerprints, and receipts pending interactions as the only blockers", () => {
    const current = fixture();
    try {
      const resets = new ThreadForceResetRepository(current.database);
      const pendingInteractions = [
        {
          kind: "pending_interaction" as const,
          id: "pending-approval",
          threadId: current.rootId,
        },
      ];
      const preview = resets.impact(
        current.scope,
        current.rootId,
        pendingInteractions,
      );
      expect(preview).toMatchObject({
        resettable: true,
        blockers: [{ kind: "pending_interaction", count: 1 }],
        warnings: expect.arrayContaining([
          expect.objectContaining({ code: "provider_side_effects_may_remain" }),
        ]),
      });

      expect(() =>
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: preview.blockerFingerprint,
          mutationId: "pending-interaction-changed",
          now: 500,
          pendingInteractions: [
            { ...pendingInteractions[0]!, id: "another-approval" },
          ],
        }),
      ).toThrow("state changed");

      const committed = resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: preview.blockerFingerprint,
        mutationId: "pending-interaction-reset",
        now: 510,
        pendingInteractions,
      });
      expect(committed).toMatchObject({
        replayed: false,
        resetAt: 510,
        resetBlockers: [{ kind: "pending_interaction", count: 1 }],
      });
      expect(
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: preview.blockerFingerprint,
          mutationId: "pending-interaction-reset",
          now: 999,
        }),
      ).toMatchObject({ replayed: true, resetAt: 510 });
    } finally {
      current.database.close();
    }
  });

  it("requires an exact scoped preview and replays before mutable eligibility", () => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      const operations = new ConversationOperationRepository(current.database);
      operations.prepareInterrupt(current.scope, current.rootId, {
        operationId: "00000000-0000-4000-8000-000000000201",
        now: 500,
      });
      const resets = new ThreadForceResetRepository(current.database);
      const preview = resets.impact(current.scope, current.rootId);
      expect(preview).toMatchObject({
        resettable: true,
        blockers: [{ kind: "conversation_operation", count: 1 }],
      });
      expect(() =>
        resets.impact(
          { ...current.scope, principalId: "wrong-principal" },
          current.rootId,
        ),
      ).toThrow("not found");

      operations.prepareInterrupt(current.scope, current.rootId, {
        operationId: "00000000-0000-4000-8000-000000000202",
        now: 510,
      });
      expect(() =>
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: preview.blockerFingerprint,
          mutationId: "force-reset-cas",
          now: 600,
        }),
      ).toThrow("state changed");

      const currentPreview = resets.impact(current.scope, current.rootId);
      const committed = resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: currentPreview.blockerFingerprint,
        mutationId: "force-reset-cas",
        now: 610,
      });
      expect(committed).toMatchObject({
        replayed: false,
        resetAt: 610,
        resetBlockers: [{ kind: "conversation_operation", count: 2 }],
      });

      operations.prepareInterrupt(current.scope, current.rootId, {
        operationId: "00000000-0000-4000-8000-000000000203",
        now: 620,
      });
      const replay = resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: currentPreview.blockerFingerprint,
        mutationId: "force-reset-cas",
        now: 999,
      });
      expect(replay).toMatchObject({ replayed: true, resetAt: 610 });
      expect(
        operations.findInterrupt(
          current.scope,
          "00000000-0000-4000-8000-000000000203",
        )?.state,
      ).toBe("prepared");
      expect(() =>
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: resets.impact(
            current.scope,
            current.rootId,
          ).blockerFingerprint,
          mutationId: "force-reset-cas",
          now: 630,
        }),
      ).toThrow("reused");
      expect(() =>
        resets.forceReset(
          { ...current.scope, principalId: "wrong-principal" },
          current.rootId,
          {
            expectedBlockerFingerprint: currentPreview.blockerFingerprint,
            mutationId: "force-reset-cas",
            now: 630,
          },
        ),
      ).toThrow("not found");
    } finally {
      current.database.close();
    }
  });

  it.each(["source"] as const)(
    "atomically tombstones every blocker from the prepared fork %s and preserves real runtime activity",
    async (invocation) => {
      const current = fixture();
      try {
        const seeded = prepareRootBlockers(current);
        const operations = new ConversationOperationRepository(current.database);
        expect(operations.isOperationAbandoned(current.scope, current.rootId, "reset-queue-mutation")).toBe(false);
        const resets = new ThreadForceResetRepository(current.database);
        const invokedThreadId =
          invocation === "source" ? current.rootId : current.childId;
        const impact = resets.impact(current.scope, invokedThreadId);
        expect(impact.blockers).toEqual([
          { kind: "queued_input", count: 1 },
          { kind: "conversation_operation", count: 1 },
          { kind: "provider_feature_operation", count: 1 },
          { kind: "creation_attempt", count: 1 },
          { kind: "thread_creation_state", count: 1 },
          { kind: "fork_origin", count: 1 },
          { kind: "automation_run", count: 1 },
        ]);
        expect(impact.affectedThreads.map(({ threadId }) => threadId)).toEqual(
          [current.rootId, current.childId].sort(),
        );
        expect(impact.warnings.map(({ code }) => code)).toEqual([
          "provider_side_effects_may_remain",
          "native_fork_orphan_may_remain",
          "provider_activity_may_reappear",
        ]);

        const reset = resets.forceReset(current.scope, invokedThreadId, {
          expectedBlockerFingerprint: impact.blockerFingerprint,
          mutationId: `force-reset-${invocation}`,
          now: 700,
        });
        expect(reset.affectedThreadIds).toEqual(
          [current.rootId, current.childId].sort(),
        );
        expect(reset.promotedTaskIds).toEqual(
          [seeded.taskId, seeded.completedTaskId].sort(),
        );

        const queue = new QueuedInputRepository(current.database).get(
          current.scope,
          current.rootId,
          seeded.queueId,
        );
        expect(queue).toMatchObject({
          state: "failed",
          resolvedAt: 700,
          failureAcknowledgedAt: 700,
        });
        expect(operations.isOperationAbandoned(current.scope, current.rootId, "reset-queue-mutation")).toBe(true);
        expect(operations.isOperationAbandoned(current.scope, current.rootId, seeded.interruptId)).toBe(true);
        for (const operationId of [seeded.queueId, `force-reset-${invocation}`, "other-operation", queuedInputAbandonmentReceiptId(current.rootId, "reset-queue-mutation")]) {
          expect(operations.isOperationAbandoned(current.scope, current.rootId, operationId)).toBe(false);
        }
        expect(operations.isOperationAbandoned(current.scope, current.childId, "reset-queue-mutation")).toBe(false);
        expect(operations.isOperationAbandoned({ ...current.scope, principalId: "another-principal" }, current.rootId, "reset-queue-mutation")).toBe(false);
        expect(operations.isOperationAbandoned({ ...current.scope, tenantId: "another-tenant" }, current.rootId, "reset-queue-mutation")).toBe(false);
        expect(
          current.database
            .prepare(
              `SELECT result_code AS resultCode FROM mutation_receipts
               WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?`,
            )
            .get(
              current.scope.tenantId,
              current.scope.principalId,
              seeded.interruptId,
            ),
        ).toEqual({ resultCode: "abandoned" });
        expect(
          new ProviderFeatureMutationRepository(current.database).find(
            current.scope,
            seeded.featureMutationId,
          ),
        ).toMatchObject({ state: "abandoned", forceResetAt: 700 });
        expect(
          new ConversationCreationRepository(
            current.database,
          ).findActiveForThread(current.scope, current.childId),
        ).toBeUndefined();
        expect(
          new ConversationCreationRepository(current.database).listActiveForks(
            current.scope,
          ),
        ).toEqual([]);
        const child = new InventoryRepository(current.database).getThread(
          current.scope,
          current.childId,
        );
        expect(child.thread.backingState).toBe("creation_unknown");
        expect(child.inventory.inventoryState).toBe("archived");
        expect(
          new TaskRepository(current.database).get(
            current.scope,
            seeded.taskId,
          ),
        ).toMatchObject({
          scopeKind: "thread",
          threadId: current.rootId,
          revision: 1,
        });
        expect(
          new TaskRepository(current.database).get(
            current.scope,
            seeded.completedTaskId,
          ),
        ).toMatchObject({
          scopeKind: "thread",
          threadId: current.rootId,
          revision: 2,
          completedAt: 582,
        });
        expect(
          new AutomationRepository(current.database).getRun(
            current.scope,
            seeded.automationId,
            seeded.automationRunId,
          ),
        ).toMatchObject({ state: "failed", errorCode: "force_reset" });
        expect(
          new AutomationRepository(current.database).getDefinition(
            current.scope,
            seeded.automationId,
          ),
        ).toMatchObject({ enabled: true, nextRunAt: 10_000 });

        const inventory = new InventoryRepository(current.database);
        expect(
          inventory.findArchiveDurablyBlockedThreadIds(current.scope, [
            current.rootId,
            current.childId,
          ]),
        ).toEqual(new Set());
        const runtimeStates = new Map<string, ThreadRunState>([
          [current.rootId, "running"],
        ]);
        const archives = archiveService(current, runtimeStates);
        await expect(
          archives.impact(current.scope, current.rootId),
        ).resolves.toMatchObject({
          archiveOnly: {
            available: false,
            unavailableReason: "This thread is running and cannot be archived.",
          },
        });
        runtimeStates.delete(current.rootId);
        await expect(
          archives.impact(current.scope, current.rootId),
        ).resolves.toMatchObject({
          archiveOnly: { available: true },
          archiveAll: { available: true },
        });
        expect(() =>
          new QueuedInputRepository(current.database).markAccepted(
            current.scope,
            current.rootId,
            seeded.queueId,
            { expectedState: "dispatching", acceptedAt: 710 },
          ),
        ).toThrow("not awaiting acceptance");
        expect(() =>
          new ConversationOperationRepository(current.database).acceptInterrupt(
            current.scope,
            seeded.interruptId,
          ),
        ).toThrow("explicitly abandoned");
        expect(() =>
          new ProviderFeatureMutationRepository(current.database).accept(
            current.scope,
            seeded.featureMutationId,
            {
              requestFingerprint: "a".repeat(64),
              result: { enabled: true },
              now: 710,
            },
          ),
        ).toThrow();
        expect(() =>
          current.database
            .prepare(
              `UPDATE conversation_creation_attempts SET phase = 'bound'
               WHERE tenant_id = ? AND owner_principal_id = ?
                 AND application_thread_id = ? AND attempt_id = ?`,
            )
            .run(
              current.scope.tenantId,
              current.scope.principalId,
              current.childId,
              "fork-attempt",
            ),
        ).toThrow("immutable");
        expect(() =>
          new ThreadLineageRepository(current.database).commitOrigin(
            current.scope,
            current.childId,
            "fork-root-child",
            710,
          ),
        ).toThrow();
        expect(() =>
          current.database
            .prepare(
              `UPDATE automation_runs SET state = 'completed'
               WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
            )
            .run(
              current.scope.tenantId,
              current.scope.principalId,
              seeded.automationRunId,
            ),
        ).toThrow("immutable");
        expect(() =>
          new QueuedInputRepository(current.database).enqueue(
            current.scope,
            current.rootId,
            {
              id: "late-automation-queue",
              mutationId: "automation-reset-dispatch",
              text: "Late automation work",
              contextExcerpts: [],
              taskReferences: [],
              attachmentIds: [],
              source: {
                kind: "automation",
                claimToken: "automation-reset-claim",
                automationId: seeded.automationId,
                automationRunId: seeded.automationRunId,
              },
              now: 720,
            },
          ),
        ).toThrow("The automation dispatch no longer owns an admissible claim.");
        expect(() =>
          new ConversationCreationRepository(current.database).prepare(
            current.scope,
            current.grandchildId,
            {
              attemptId: "late-automation-creation",
              mutationId: "automation-reset-dispatch",
              expectedThreadRevision: revision(current, current.grandchildId),
              creationKind: "first_input",
              sourceKind: "automation",
              sourceAutomationId: seeded.automationId,
              sourceAutomationRunId: seeded.automationRunId,
              initialInputText: "Late automation creation",
              initialAttachmentIds: [],
              backendCreationCorrelation: "late-automation-creation",
              now: 721,
            },
          ),
        ).toThrow("Force-reset automation cannot create a conversation");
        expect(() =>
          current.database
            .prepare(
              `INSERT INTO thread_fork_origins(
                 tenant_id, owner_principal_id, child_thread_id,
                 provider_parent_backend_conversation_id, source_thread_state,
                 source_thread_id, environment_id, workspace_id,
                 backend_instance_id, connection_profile_id, source_turn_state,
                 source_turn_id, source_turn_revision, source_checkpoint_id,
                 boundary_kind, origin_kind, initiating_principal_id,
                 source_automation_id, source_automation_run_id, branch_method,
                 creation_operation_id, origin_state, created_at, committed_at
               )
               SELECT tenant_id, owner_principal_id, ?,
                 provider_parent_backend_conversation_id, source_thread_state,
                 source_thread_id, environment_id, workspace_id,
                 backend_instance_id, connection_profile_id, source_turn_state,
                 source_turn_id, source_turn_revision, source_checkpoint_id,
                 boundary_kind, 'automation_fork', ?, ?, ?, branch_method,
                 ?, 'prepared', ?, NULL
               FROM thread_fork_origins
               WHERE tenant_id = ? AND owner_principal_id = ?
                 AND child_thread_id = ?`,
            )
            .run(
              current.grandchildId,
              current.scope.principalId,
              seeded.automationId,
              seeded.automationRunId,
              "automation-reset-dispatch",
              722,
              current.scope.tenantId,
              current.scope.principalId,
              current.childId,
            ),
        ).toThrow("Force-reset automation cannot create a fork");
        expect(() =>
          new ConversationCreationRepository(current.database).prepare(
            current.scope,
            current.childId,
            {
              attemptId: "replacement-attempt",
              mutationId: "replacement-create",
              expectedThreadRevision: revision(current, current.childId),
              creationKind: "fork",
              forkChildIdentity: "provider_assigned",
              forkCreationRecovery: "potentially_unknown",
              sourceKind: "user_fork",
              initialInputText: null,
              initialAttachmentIds: [],
              backendCreationCorrelation: "replacement-correlation",
              now: 730,
            },
          ),
        ).toThrow("no longer an unchanged unbound draft");
        await expect(
          archives.archive(current.scope, current.rootId, {
            includeDescendants: false,
            expectedRevision: new InventoryRepository(
              current.database,
            ).getInventory(current.scope, current.rootId).inventoryRevision,
            mutationId: `archive-after-force-reset-${invocation}`,
            executionWorkspaceDisposition: { kind: "keep" },
          }),
        ).resolves.toEqual([current.rootId]);
        expect(
          new InventoryRepository(current.database).getInventory(
            current.scope,
            current.rootId,
          ).inventoryState,
        ).toBe("archived");
      } finally {
        current.database.close();
      }
    },
  );

  it("preserves tasks retained by force-reset history when deletion is requested", () => {
    const current = fixture();
    try {
      const seeded = prepareRootBlockers(current);
      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, current.childId);
      const reset = resets.forceReset(current.scope, current.childId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "force-reset-retained-task-delete",
        now: 700,
      });
      expect(reset.promotedTaskIds).toContain(seeded.completedTaskId);
      const tasks = new TaskRepository(current.database);
      const completed = tasks.get(current.scope, seeded.completedTaskId);
      expect(completed.completedAt).not.toBeNull();
      expect(() =>
        tasks.removeCompleted(current.scope, completed.id, completed.revision),
      ).toThrow(
        expect.objectContaining({
          code: "conflict",
          message: "The task is still referenced by a thread reset.",
        }),
      );
      expect(tasks.get(current.scope, completed.id)).toEqual(completed);
      expect(() => tasks.remove(current.scope, completed.id)).toThrow(
        expect.objectContaining({
          code: "conflict",
          message: "The task is still referenced by a thread reset.",
        }),
      );
      expect(tasks.get(current.scope, completed.id)).toEqual(completed);
      expect(reset.promotedTaskIds).toContain(seeded.taskId);
      const open = tasks.get(current.scope, seeded.taskId);
      expect(open.completedAt).toBeNull();
      expect(() => tasks.remove(current.scope, open.id)).toThrow(
        expect.objectContaining({ code: "conflict" }),
      );
      expect(tasks.get(current.scope, open.id)).toEqual(open);
    } finally {
      current.database.close();
    }
  });

  it("resets only a prepared fork child when started from it and never reaches its running source", () => {
    const current = fixture();
    try {
      const seeded = prepareRootBlockers(current);
      const resets = new ThreadForceResetRepository(current.database);
      const running = { kind: "conversation_runtime" as const, threadId: current.rootId,
        generation: "source-generation", runState: "running" as const, activeTurnId: "source-turn" };
      // The source's loaded runtime is not part of a child-scoped reset.
      expect(() => resets.impact(current.scope, current.childId, [], [running])).toThrow("invalid or stale");
      const impact = resets.impact(current.scope, current.childId);
      expect(impact.affectedThreads).toEqual([{ threadId: current.childId, title: expect.any(String) }]);
      expect(impact.blockers).toEqual([
        { kind: "creation_attempt", count: 1 },
        { kind: "thread_creation_state", count: 1 },
        { kind: "fork_origin", count: 1 },
      ]);
      const reset = resets.forceReset(current.scope, current.childId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "force-reset-child-only",
        now: 700,
      });
      expect(reset.affectedThreadIds).toEqual([current.childId]);
      expect(reset.releasedThreadIds).toContain(current.rootId);
      // The child's tasks still move to the retained source.
      expect(reset.promotedTaskIds).toEqual([seeded.taskId, seeded.completedTaskId].sort());
      expect(new QueuedInputRepository(current.database).get(current.scope, current.rootId, seeded.queueId))
        .toMatchObject({ state: "dispatching" });
      expect(new ProviderFeatureMutationRepository(current.database).find(current.scope, seeded.featureMutationId))
        .not.toMatchObject({ state: "abandoned" });
      expect(new InventoryRepository(current.database).getThread(current.scope, current.childId).inventory.inventoryState)
        .toBe("archived");
      expect(new ConversationCreationRepository(current.database).findActiveForThread(current.scope, current.childId))
        .toBeUndefined();
    } finally {
      current.database.close();
    }
  });

  it("names affected threads with their loaded runtime's run state and background work", () => {
    const current = fixture();
    try {
      prepareRootBlockers(current);
      const resets = new ThreadForceResetRepository(current.database);
      const background = { state: "known" as const, agents: 2, commands: 0, other: 0 };
      const runtime = { kind: "conversation_runtime" as const, threadId: current.rootId,
        generation: "source-generation", runState: "idle" as const, backgroundActivity: background };
      const impact = resets.impact(current.scope, current.rootId, [], [runtime]);
      expect(impact.affectedThreads.find(({ threadId }) => threadId === current.rootId))
        .toMatchObject({ runtime: { runState: "idle", backgroundActivity: background } });
      expect(impact.warnings[0]).toMatchObject({ code: "running_work_will_stop" });
      const settled = resets.impact(current.scope, current.rootId, [], [{ ...runtime, backgroundActivity:
        { state: "known", agents: 0, commands: 0, other: 0 } }]);
      // A change in background work changes what the user reviewed.
      expect(settled.blockerFingerprint).not.toBe(impact.blockerFingerprint);
      expect(settled.warnings.map(({ code }) => code)).not.toContain("running_work_will_stop");
    } finally {
      current.database.close();
    }
  });

  it("moves every prepared-fork chain task to the first retained source", () => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      prepareFork(current, current.rootId, current.childId, "chain-one");
      // This simulates a legacy/corrupt partially-bound child. Force reset must
      // still avoid stranding the grandchild's task on the archived child.
      bind(current, current.childId, "session-chain-child");
      prepareFork(current, current.childId, current.grandchildId, "chain-two");
      const tasks = new TaskRepository(current.database);
      const childTask = tasks.create(current.scope, {
        title: "Child task",
        scope: { kind: "thread", threadId: current.childId },
        mutationId: "chain-child-task",
        now: 600,
      });
      const grandchildTask = tasks.create(current.scope, {
        title: "Grandchild task",
        scope: { kind: "thread", threadId: current.grandchildId },
        mutationId: "chain-grandchild-task",
        now: 601,
      });
      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, current.rootId);
      expect(impact.blockers).toEqual([{ kind: "fork_origin", count: 2 }]);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "force-reset-chain",
        now: 700,
      });
      for (const task of [childTask, grandchildTask]) {
        expect(tasks.get(current.scope, task.id)).toMatchObject({
          scopeKind: "thread",
          threadId: current.rootId,
          revision: 1,
        });
      }
    } finally {
      current.database.close();
    }
  });

  it.each(["Original provider rejection diagnostic.", "The user force-reset this unresolved Sedes input."])("writes abandonment only when Force Reset acknowledges a failed queue item: %s", (diagnostic) => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      const drafts = new ConversationDraftRepository(current.database);
      const draft = drafts.get(current.scope, current.rootId);
      const queue = new QueuedInputRepository(current.database);
      const queued = queue.enqueue(current.scope, current.rootId, {
        id: "failed-reset-queue",
        mutationId: "failed-reset-queue-mutation",
        text: draft.text,
        contextExcerpts: draft.contextExcerpts,
        taskReferences: draft.taskReferences,
        attachmentIds: draft.attachments.map(({ id }) => id),
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: revision(current, current.rootId),
          expectedDraftRevision: draft.revision,
        },
        now: 500,
      }).item;
      expect(
        queue.claimHead(current.scope, current.rootId, "failed-anchor", 510)
          ?.id,
      ).toBe(queued.id);
      queue.handleCleanFailure(current.scope, current.rootId, queued.id, {
        expectedState: "dispatching",
        retryable: false,
        diagnostic,
        now: 520,
        retryPolicy: {
          maximumRetries: 1,
          baseDelayMilliseconds: 100,
          maximumDelayMilliseconds: 1_000,
        },
      });
      expect(queue.get(current.scope, current.rootId, queued.id)).toMatchObject(
        {
          state: "failed",
          resolvedAt: 520,
          diagnostic,
          failureAcknowledgedAt: null,
        },
      );
      const operations = new ConversationOperationRepository(current.database);
      expect(operations.isOperationAbandoned(current.scope, current.rootId, queued.mutationId)).toBe(false);
      expect(operations.listAbandonedOperations(current.scope, current.rootId, [queued.mutationId])).toEqual([]);

      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, current.rootId);
      expect(impact.blockers).toEqual([{ kind: "queued_input", count: 1 }]);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "force-reset-failed-queue",
        now: 700,
      });

      expect(queue.get(current.scope, current.rootId, queued.id)).toMatchObject(
        {
          state: "failed",
          resolvedAt: 520,
          diagnostic,
          failureAcknowledgedAt: 700,
        },
      );
      expect(operations.isOperationAbandoned(current.scope, current.rootId, queued.mutationId)).toBe(true);
      expect(operations.listAbandonedOperations(current.scope, current.rootId, [queued.mutationId])).toEqual([queued.mutationId]);
    } finally {
      current.database.close();
    }
  });

  it("preserves a snoozed one-shot and its checked prompt through an unrelated runtime reset", async () => {
    const current = fixture();
    let dispatcher: AutomationDispatcher | undefined;
    try {
      bind(current, current.rootId);
      const automations = new AutomationRepository(current.database);
      const inventory = new InventoryRepository(current.database);
      const definition = automations.createDefinition(current.scope, {
        id: "waiting-reminder", anchorThreadId: current.rootId, name: "Reminder",
        prompt: "Send the reminder", precheck: { command: "printf context", timeoutSeconds: 30, includeStdout: true },
        runMode: "same_thread", enabled: true,
        schedule: { kind: "date_time", runAt: 500 }, misfirePolicy: null,
        nextRunAt: 500, now: 400,
      });
      const run = automations.claimScheduledOccurrence(current.scope, definition.id, {
        runId: "waiting-reminder-run", occurrenceKey: "scheduled:500", scheduledFor: 500,
        lastScheduledAt: 500, nextRunAt: null, coalescedCount: 0,
        claimToken: "reminder-claim", leaseExpiresAt: 10_000,
        dispatchMutationId: "reminder-dispatch", now: 500,
      }).run;
      automations.beginPrecheck(current.scope, definition.id, run.id, {
        claimToken: run.claimToken!, now: 501,
      });
      automations.passPrecheck(current.scope, definition.id, run.id, {
        claimToken: run.claimToken!, effectivePrompt: "Send the reminder\nCaptured context",
        stdoutAppendix: "Captured context", stdoutIncluded: true,
        stdoutBytes: 16, durationMilliseconds: 1, now: 502,
      });
      inventory.transitionInventory(current.scope, current.rootId, {
        expectedRevision: inventory.getInventory(current.scope, current.rootId).inventoryRevision,
        mutationId: "snooze-reminder", now: 503,
        change: { action: "snooze", snoozedUntil: 1_000, wakeReminderText: null },
      });
      const waiting = automations.checkRunAdmission(current.scope, definition.id, run.id, {
        claimToken: run.claimToken!, dispatch: false, now: 504,
      });
      expect(waiting).toMatchObject({ state: "deferred", deferredReason: "snoozed", eligibleAt: 1_000 });
      const resets = new ThreadForceResetRepository(current.database);
      expect(resets.impact(current.scope, current.rootId)).toMatchObject({ resettable: false, blockers: [] });
      const runtime = { kind: "conversation_runtime" as const, threadId: current.rootId,
        generation: "unrelated-runtime", runState: "running" as const, activeTurnId: "unrelated-turn" };
      const impact = resets.impact(current.scope, current.rootId, [], [runtime]);
      expect(impact.blockers).toEqual([{ kind: "conversation_runtime", count: 1 }]);
      const reset = resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "reset-unrelated-runtime", conversationRuntimes: [runtime], now: 600,
      });
      expect(reset.resetRunAnchorThreadIds).toEqual([]);
      expect(automations.getRun(current.scope, definition.id, run.id)).toEqual(waiting);
      expect(automations.isDefinitionExhausted(current.scope, definition.id)).toBe(false);

      let now = 999;
      const precheck = vi.fn();
      const dispatch = vi.fn(async () => ({ status: "accepted" as const, targetThreadId: current.rootId }));
      const service = new AutomationService({
        repository: automations, inventory, publisher: { publish: vi.fn() },
        executionPolicy: { assertCanAutomate: vi.fn() },
      });
      dispatcher = new AutomationDispatcher({
        queueObserver: { reconcile: () => undefined },
        repository: automations, inventory, service, prechecks: { execute: precheck },
        gateway: { dispatch }, now: () => now,
      });
      service.bindDispatcher(dispatcher);
      await service.reconcileDue(now);
      expect(dispatch).not.toHaveBeenCalled();
      now = 1_000;
      await service.reconcileDue(now);
      await vi.waitFor(() => expect(automations.getRun(current.scope, definition.id, run.id).state).toBe("completed"));
      await service.reconcileDue(1_001);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
        automationRunId: run.id, dispatchMutationId: "reminder-dispatch",
        prompt: "Send the reminder\nCaptured context",
      }));
      expect(precheck).not.toHaveBeenCalled();
      expect(automations.getRun(current.scope, definition.id, run.id)).toMatchObject({
        precheckStatus: "passed", precheckFinishedAt: 502, precheckStdout: "Captured context",
      });
      expect(automations.isExhausted(current.scope, definition.id)).toBe(true);
    } finally {
      await dispatcher?.dispose();
      current.database.close();
    }
  });

  it.each(["source", "result"] as const)("fails a deferred copied run when its %s creation is force-reset despite a future snooze", async (resetTarget) => {
    const current = fixture();
    try {
      const automations = new AutomationRepository(current.database);
      const bindings = new ConversationBindingRepository(current.database);
      const inventory = new InventoryRepository(current.database);
      const creation = new ConversationCreationRepository(current.database);
      const definition = automations.createDefinition(current.scope, {
        id: "deferred-copy", anchorThreadId: current.rootId, name: "Deferred copy",
        prompt: "Send the update", precheck: null, runMode: "clone", enabled: true,
        schedule: { kind: "date_time", runAt: 500 }, misfirePolicy: null,
        nextRunAt: 500, now: 400,
      });
      const run = automations.claimScheduledOccurrence(current.scope, definition.id, {
        runId: "deferred-copy-run", occurrenceKey: "scheduled:500", scheduledFor: 500,
        lastScheduledAt: 500, nextRunAt: null, coalescedCount: 0,
        claimToken: "copy-claim", leaseExpiresAt: 10_000,
        dispatchMutationId: "copy-dispatch", now: 500,
      }).run;
      automations.checkRunAdmission(current.scope, definition.id, run.id, {
        claimToken: run.claimToken!, dispatch: true, now: 501,
      });
      current.database.transaction(() => {
        bindings.recordThreadConfigurationCopyReceipt(current.scope, current.childId, {
          sourceApplicationThreadId: current.rootId, workspaceId: current.workspaceId,
          targetId: inventory.getThread(current.scope, current.childId).thread.connectionProfileId,
          title: "Copied result", mutationId: run.dispatchMutationId,
          automation: { automationId: definition.id, automationRunId: run.id }, now: 502,
        });
        automations.bindResultChild(current.scope, definition.id, run.id, {
          claimToken: run.claimToken!, childThreadId: current.childId, now: 502,
        });
      })();
      // Independent user input can start either draft after the copy is published.
      const resetThreadId = resetTarget === "source" ? current.rootId : current.childId;
      creation.prepare(current.scope, resetThreadId, {
        attemptId: "user-copy-start", mutationId: "user-copy-start",
        expectedThreadRevision: revision(current, resetThreadId),
        creationKind: "first_input", sourceKind: "direct_input",
        initialInputText: "User input", initialAttachmentIds: [],
        backendCreationCorrelation: "user-copy-start", now: 503,
      });
      creation.markExternalCallStarted(current.scope, resetThreadId, "user-copy-start", 504);
      creation.markRecoveryRequired(current.scope, resetThreadId, "user-copy-start", {
        expected: "external_call_started", diagnostic: "Creation acceptance unknown", now: 505,
      });
      expect(inventory.getThread(current.scope, resetThreadId).thread.backingState).toBe("creation_unknown");
      automations.deferRun(current.scope, definition.id, run.id, {
        expectedState: "dispatching", claimToken: run.claimToken!,
        reason: "source_recovery", eligibleAt: null, now: 506,
      });
      inventory.transitionInventory(current.scope, current.rootId, {
        expectedRevision: inventory.getInventory(current.scope, current.rootId).inventoryRevision,
        mutationId: "snooze-copy-source", now: 507,
        change: { action: "snooze", snoozedUntil: 100_000, wakeReminderText: null },
      });
      current.database.transaction(() => automations.refreshDeferredBlock(
        current.scope, automations.getRun(current.scope, definition.id, run.id), 508,
      )).immediate();
      expect(automations.listDeferredRuns(600, 10)).toEqual([]);
      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, resetThreadId);
      expect(impact.blockers).toEqual([
        { kind: "creation_attempt", count: 1 },
        { kind: "thread_creation_state", count: 1 },
      ]);
      const reset = resets.forceReset(current.scope, resetThreadId, {
        expectedBlockerFingerprint: impact.blockerFingerprint, mutationId: "reset-copied-result", now: 600,
      });
      expect(reset.resetRunAnchorThreadIds).toEqual([]);
      expect(automations.getRun(current.scope, definition.id, run.id)).toMatchObject({ state: "deferred", forceResetAt: null });
      expect(automations.listDeferredRuns(601, 10)).toHaveLength(1);
      const onRunLifecycle = vi.fn();
      const onReconcileError = vi.fn();
      const dispatch = vi.fn();
      const service = new AutomationService({
        repository: automations, inventory,
        publisher: { publish: vi.fn() },
        executionPolicy: { assertCanAutomate: vi.fn() },
        onRunLifecycle, onReconcileError,
      });
      service.bindDispatcher({ availableCapacity: () => 1, dispatch } as never);
      await service.reconcileDue(601);
      const abandoned = automations.getRun(current.scope, definition.id, run.id);
      expect(abandoned).toMatchObject({
        state: "failed", errorCode: "automation_source_force_reset", forceResetAt: null,
        childThreadId: current.childId, dispatchMutationId: "copy-dispatch",
        deferredReason: "snoozed", eligibleAt: null, suppressionPending: false,
      });
      expect(service.get(current.scope, definition.id).attention).toMatchObject({ kind: "failed", runId: run.id });
      await service.reconcileDue(602);
      expect(onRunLifecycle).toHaveBeenCalledTimes(1);
      expect(onRunLifecycle).toHaveBeenCalledWith(current.scope, expect.objectContaining({ event: "automation.failed" }));
      expect(dispatch).not.toHaveBeenCalled();
      expect(onReconcileError).not.toHaveBeenCalled();
      expect(automations.listDeferredRuns(100_000, 10)).toEqual([]);
      expect(automations.getNearestDeadline()).toBeNull();
      expect(automations.isExhausted(current.scope, definition.id)).toBe(true);
      expect(() => automations.reclaimDeferredRun(current.scope, definition.id, run.id, {
        claimToken: "late-claim", leaseExpiresAt: 100_000, now: 700,
      })).toThrow("deferred run changed");
      const copy = vi.fn();
      const resolver = new AutomationForkTargetResolver({
        automations, bindings, creation, inventory,
        savedAgents: { createAutomationForkFromDraft: copy } as never,
        policy: { assertCanAutomate: vi.fn() },
      });
      if (resetTarget === "result") {
        await expect(resolver.resolve({
          scope: current.scope, automationId: definition.id, automationRunId: run.id,
          anchorThreadId: current.rootId, dispatchMutationId: run.dispatchMutationId,
          claimToken: run.claimToken!, runMode: "clone", prompt: run.promptSnapshot!, resultTitleSuffix: " update",
        })).rejects.toMatchObject({ code: "invalid_transition" });
      }
      expect(copy).not.toHaveBeenCalled();
      expect(automations.getRun(current.scope, definition.id, run.id)).toEqual(abandoned);
      expect(current.database.prepare("SELECT count(*) AS count FROM application_threads").get()).toEqual({ count: 3 });

      // New work anchored to the abandoned source also terminates before a shell
      // precheck or a provider operation can be started, retaining the one-shot.
      const later = automations.createDefinition(current.scope, {
        id: "after-reset", anchorThreadId: resetThreadId, name: "After reset",
        prompt: "Should not submit", precheck: { command: "exit 0", timeoutSeconds: 30, includeStdout: false },
        runMode: "same_thread", enabled: true, schedule: { kind: "date_time", runAt: 800 },
        misfirePolicy: null, nextRunAt: 800, now: 700,
      });
      const laterRun = automations.claimScheduledOccurrence(current.scope, later.id, {
        runId: "after-reset-run", occurrenceKey: "scheduled:800", scheduledFor: 800,
        lastScheduledAt: 800, nextRunAt: null, coalescedCount: 0,
        claimToken: "later-claim", leaseExpiresAt: 10_000,
        dispatchMutationId: "after-reset-dispatch", now: 800,
      }).run;
      expect(automations.checkRunAdmission(current.scope, later.id, laterRun.id, {
        claimToken: laterRun.claimToken!, dispatch: false, now: 801,
      })).toMatchObject({ state: "failed", errorCode: "automation_source_force_reset", precheckStatus: "pending" });
      expect(automations.getDefinition(current.scope, later.id)).toMatchObject({ enabled: false, completedAt: 801, deletedAt: null });
      expect(automations.getNearestDeadline()).toBeNull();
    } finally {
      current.database.close();
    }
  });

  it("resets an automation run from the clone child it created and names its anchor", () => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      bind(current, current.childId);
      const automations = new AutomationRepository(current.database);
      const automation = automations.createDefinition(current.scope, {
        id: "clone-child-automation",
        anchorThreadId: current.rootId,
        name: "Clone child reset",
        prompt: "Review in a branch",
        precheck: null,
        runMode: "clone",
        enabled: true,
        schedule: { kind: "date_time", runAt: 10_000 },
        misfirePolicy: "coalesce",
        nextRunAt: 10_000,
        now: 500,
      });
      const claimed = automations.createManualRun(current.scope, automation.id, {
        runId: "clone-child-run",
        occurrenceKey: "clone-child-occurrence",
        scheduledFor: 510,
        claimToken: "clone-child-claim",
        leaseExpiresAt: 20_000,
        dispatchMutationId: "clone-child-dispatch",
        now: 510,
      }).run;
      automations.updateRunState(current.scope, automation.id, claimed.id, {
        expectedState: "claimed",
        state: "dispatching",
        claimToken: claimed.claimToken!,
        retainPromptSnapshot: true,
        now: 520,
      });
      // The run's prompt now waits in the child it forked.
      current.database
        .prepare(
          `UPDATE automation_runs SET child_thread_id = ?
           WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
        )
        .run(
          current.childId,
          current.scope.tenantId,
          current.scope.principalId,
          claimed.id,
        );
      automations.updateRunState(current.scope, automation.id, claimed.id, {
        expectedState: "dispatching",
        state: "queued",
        claimToken: claimed.claimToken!,
        now: 530,
      });

      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, current.childId);
      expect(impact.affectedThreads).toEqual([
        { threadId: current.childId, title: "Child" },
      ]);
      expect(impact.blockers).toEqual([{ kind: "automation_run", count: 1 }]);
      // From the anchor the same run is one blocker, as before.
      expect(resets.impact(current.scope, current.rootId).blockers).toEqual([
        { kind: "automation_run", count: 1 },
      ]);

      const reset = resets.forceReset(current.scope, current.childId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "force-reset-clone-child",
        now: 700,
      });
      expect(reset).toMatchObject({
        affectedThreadIds: [current.childId],
        resetRunAnchorThreadIds: [current.rootId],
      });
      expect(
        automations.getRun(current.scope, automation.id, claimed.id),
      ).toMatchObject({
        state: "failed",
        errorCode: "force_reset",
        finishedAt: 700,
        forceResetAt: 700,
        childThreadId: current.childId,
      });
      expect(
        resets.forceReset(current.scope, current.childId, {
          expectedBlockerFingerprint: impact.blockerFingerprint,
          mutationId: "force-reset-clone-child",
          now: 800,
        }),
      ).toMatchObject({
        replayed: true,
        resetRunAnchorThreadIds: [current.rootId],
      });
      // The reset run is immutable, so its turn never settles.
      expect(
        automations.settleRunTurn(
          current.scope,
          current.childId,
          claimed.dispatchMutationId,
          {
            turnId: "turn_after_reset",
            outcome: "completed",
            settledAt: 900,
            startedAt: null,
            endedAt: null,
          },
        ),
      ).toBeUndefined();
    } finally {
      current.database.close();
    }
  });

  it("rejects a late clone-child bind with a structured conflict after force reset", () => {
    const current = fixture();
    try {
      bind(current, current.rootId);
      const automations = new AutomationRepository(current.database);
      const automation = automations.createDefinition(current.scope, {
        id: "late-bind-automation",
        anchorThreadId: current.rootId,
        name: "Late bind reset audit",
        prompt: "Create a branch",
        precheck: null,
        runMode: "clone",
        enabled: true,
        schedule: { kind: "date_time", runAt: 10_000 },
        misfirePolicy: "coalesce",
        nextRunAt: 10_000,
        now: 500,
      });
      const run = automations.createManualRun(current.scope, automation.id, {
        runId: "late-bind-run",
        occurrenceKey: "late-bind-occurrence",
        scheduledFor: 510,
        claimToken: "late-bind-claim",
        leaseExpiresAt: 20_000,
        dispatchMutationId: "late-bind-dispatch",
        now: 510,
      }).run;
      const checkpoint = new BackendCheckpointRepository(
        current.database,
      ).create(current.scope, current.rootId, {
        id: "late-bind-checkpoint",
        applicationTurnId: "late-bind-source-turn",
        opaqueReference: "late-bind-leaf",
        now: 520,
      });
      new ThreadLineageRepository(current.database).prepareOrigin(
        current.scope,
        {
          childThreadId: current.childId,
          sourceThreadId: current.rootId,
          sourceTurnId: "late-bind-source-turn",
          sourceTurnCompletedAt: null,
          sourceCheckpointId: checkpoint.id,
          originKind: "automation_fork",
          initiatingPrincipalId: current.scope.principalId,
          sourceAutomationId: automation.id,
          sourceAutomationRunId: run.id,
          branchMethod: "provider_native",
          creationOperationId: run.dispatchMutationId,
          now: 530,
        },
      );
      const creation = new ConversationCreationRepository(current.database);
      creation.prepare(current.scope, current.childId, {
        attemptId: "late-bind-attempt",
        mutationId: run.dispatchMutationId,
        expectedThreadRevision: revision(current, current.childId),
        creationKind: "fork",
        forkChildIdentity: "application_reserved",
        forkCreationRecovery: "idempotent",
        sourceKind: "automation",
        sourceAutomationId: automation.id,
        sourceAutomationRunId: run.id,
        initialInputText: null,
        initialAttachmentIds: [],
        backendCreationCorrelation: "late-bind-correlation",
        now: 540,
      });
      creation.markExternalCallStarted(
        current.scope,
        current.childId,
        "late-bind-attempt",
        550,
      );
      creation.recordConversationIdentified(
        current.scope,
        current.childId,
        "late-bind-attempt",
        {
          backendConversationId: "late-bind-child",
          opaqueBindingDetail: "late-bind-detail",
          now: 560,
        },
      );
      new ConversationBindingRepository(
        current.database,
      ).bindCreatedConversation(current.scope, current.childId, {
        attemptId: "late-bind-attempt",
        backendConversationId: "late-bind-child",
        acceptedAt: 570,
      });

      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, current.rootId);
      expect(impact.blockers).toEqual([{ kind: "automation_run", count: 1 }]);
      resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "force-reset-late-bind",
        now: 700,
      });

      let thrown: unknown;
      try {
        automations.bindResultChild(current.scope, automation.id, run.id, {
          childThreadId: current.childId,
          now: 710,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(DomainError);
      expect(thrown).toMatchObject({
        code: "conflict",
        message: "The automation claim is no longer active.",
      });
    } finally {
      current.database.close();
    }
  });

  it.each(["observed", "retained"] as const)("confirms only the reviewed %s archive recovery evidence and replays without discarding newer work", kind => {
    const current = fixture();
    try {
      const { scope, rootId, childId, database } = current;
      const reset = new ThreadForceResetRepository(database);
      const obligations = new ThreadArchiveObligationRepository(database);
      const mark = () => kind === "observed" ? obligations.remember(scope, rootId)
        : obligations.markRetained(scope, rootId, "same-provider-owner");
      mark();
      obligations.remember(scope, childId);
      const initial = reset.impact(scope, rootId);
      expect(initial).toMatchObject({
        resettable: true, blockers: [{ kind: "archive_recovery", count: 1 }],
        affectedThreads: [{ threadId: rootId, archiveRecovery: kind === "retained" ? "retained_output" : "observed_work" }],
        warnings: expect.arrayContaining([expect.objectContaining({
          code: "unapplied_archive_output_may_be_lost", message: expect.stringContaining("permanently lost"),
        })]),
      });
      const request = { mutationId: "reset-archive-recovery", expectedBlockerFingerprint: initial.blockerFingerprint, now: 710 };
      for (const foreign of [{ ...scope, principalId: "other" }, { ...scope, tenantId: "other" }]) {
        expect(() => reset.forceReset(foreign, rootId, request)).toThrow();
      }
      mark();
      expect(() => reset.forceReset(scope, rootId, request)).toThrow(/resettable state changed/);
      if (kind === "retained") {
        const priorGeneration = { ...request, expectedBlockerFingerprint: reset.impact(scope, rootId).blockerFingerprint };
        obligations.markSettled(scope, rootId, "same-provider-owner");
        obligations.markRetained(scope, rootId, "replacement-owner");
        expect(() => reset.forceReset(scope, rootId, priorGeneration)).toThrow(/resettable state changed/);
      }
      const refreshed = { ...request, expectedBlockerFingerprint: reset.impact(scope, rootId).blockerFingerprint };
      expect(reset.forceReset(scope, rootId, refreshed)).toMatchObject({ replayed: false, resetBlockers: [{ kind: "archive_recovery", count: 1 }] });
      expect(obligations.read(scope, rootId)).toBeUndefined();
      expect(obligations.read(scope, childId)).toBeDefined();
      mark();
      expect(reset.forceReset(scope, rootId, refreshed)).toMatchObject({ replayed: true });
      expect(obligations.read(scope, rootId)).toBeDefined();
      expect(reset.impact(scope, rootId).blockerFingerprint).not.toBe(refreshed.expectedBlockerFingerprint);
    } finally { current.database.close(); }
  });

  it("reports a clean thread without inventing a resettable runtime blocker", () => {
    const current = fixture();
    try {
      const resets = new ThreadForceResetRepository(current.database);
      const impact = resets.impact(current.scope, current.rootId);
      expect(impact).toMatchObject({
        resettable: false,
        blockers: [],
        affectedThreads: [{ threadId: current.rootId, title: expect.any(String) }],
      });
      expect(() =>
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: impact.blockerFingerprint,
          mutationId: "force-reset-empty",
          now: 500,
        }),
      ).toThrow("no unresolved Sedes state");
    } finally {
      current.database.close();
    }
  });

  it("admits a runtime-only reset with exact generation and state CAS evidence", () => {
    const current = fixture();
    try {
      const resets = new ThreadForceResetRepository(current.database);
      const runtime = {
        kind: "conversation_runtime" as const,
        threadId: current.rootId,
        generation: "runtime-generation-1",
        runState: "waiting_for_input" as const,
        activeTurnId: "turn-1",
      };
      const impact = resets.impact(
        current.scope,
        current.rootId,
        [],
        [runtime],
      );
      expect(impact).toMatchObject({
        resettable: true,
        blockers: [{ kind: "conversation_runtime", count: 1 }],
      });

      expect(() =>
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: impact.blockerFingerprint,
          mutationId: "runtime-stale",
          now: 500,
          conversationRuntimes: [
            { ...runtime, generation: "runtime-generation-2" },
          ],
        }),
      ).toThrow("state changed");

      const committed = resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "runtime-reset",
        now: 510,
        conversationRuntimes: [runtime],
      });
      expect(committed).toMatchObject({
        replayed: false,
        resetBlockers: [{ kind: "conversation_runtime", count: 1 }],
        resetConversationRuntimes: [runtime],
      });
      expect(
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: impact.blockerFingerprint,
          mutationId: "runtime-reset",
          now: 999,
          conversationRuntimes: [
            { ...runtime, generation: "newer-generation" },
          ],
        }),
      ).toMatchObject({
        replayed: true,
        resetConversationRuntimes: [],
      });
    } finally {
      current.database.close();
    }
  });

  it("counts loaded runtimes' background work and makes a changed inventory stale", () => {
    const current = fixture();
    try {
      const resets = new ThreadForceResetRepository(current.database);
      const runtime = {
        kind: "conversation_runtime" as const,
        threadId: current.rootId,
        generation: "runtime-generation-1",
        runState: "idle" as const,
        backgroundActivity: { state: "known" as const, agents: 2, commands: 1, other: 0 },
      };
      const impact = resets.impact(current.scope, current.rootId, [], [runtime]);
      expect(impact).toMatchObject({
        resettable: true,
        warnings: expect.arrayContaining([
          expect.objectContaining({ code: "running_work_will_stop" }),
          expect.objectContaining({ code: "provider_side_effects_may_remain" }),
        ]),
      });
      expect(impact.affectedThreads.find(({ threadId }) => threadId === current.rootId)?.runtime)
        .toEqual({ runState: "idle", backgroundActivity: runtime.backgroundActivity });
      const unknown = { state: "unknown" as const, agents: 0, commands: 0, other: 0 };
      expect(resets.impact(current.scope, current.rootId, [], [{ ...runtime, backgroundActivity: unknown }])
        .affectedThreads.find(({ threadId }) => threadId === current.rootId)?.runtime)
        .toEqual({ runState: "idle", backgroundActivity: unknown });
      expect(() => resets.impact(current.scope, current.rootId, [], [{ ...runtime,
        backgroundActivity: { state: "known", agents: -1, commands: 0, other: 0 } }])).toThrow("invalid or stale");
      // Background work that started or ended after the preview needs a new one.
      expect(() =>
        resets.forceReset(current.scope, current.rootId, {
          expectedBlockerFingerprint: impact.blockerFingerprint,
          mutationId: "background-stale",
          now: 500,
          conversationRuntimes: [{ ...runtime, backgroundActivity: { ...runtime.backgroundActivity, agents: 3 } }],
        }),
      ).toThrow("state changed");
      expect(resets.forceReset(current.scope, current.rootId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "background-reset",
        now: 510,
        conversationRuntimes: [runtime],
      })).toMatchObject({ replayed: false, resetConversationRuntimes: [runtime] });
    } finally {
      current.database.close();
    }
  });
});
