import { readThreadAutomationContexts } from "../../src/server/application/thread-automation-context.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
import {
  applyBackendNormalizationMigration,
  applyDatabaseMigrations,
  backendNormalizedMigrations,
} from "../../src/server/db/migrate.js";
import { AutomationRepository } from "../../src/server/db/repositories/automation-repository.js";
import { BackendCheckpointRepository } from "../../src/server/db/repositories/backend-checkpoint-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { ConversationCreationRepository } from "../../src/server/db/repositories/conversation-creation-repository.js";
import { ThreadLineageRepository } from "../../src/server/db/repositories/thread-lineage-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { OverlayRepository } from "../support/schema9/overlay-repository.js";
import {
  AutomationService,
  type AutomationRunLifecycleObserver,
} from "../../src/server/domain/automation-service.js";
import { NotificationLifecycleObserver } from "../../src/server/domain/notification-lifecycle-observer.js";
import { AutomationQueueRunObserver } from "../../src/server/runtime/automation-conversation-gateway.js";
import { DomainError } from "../../src/server/domain/errors.js";
import { ThreadInventoryService } from "../support/schema9/thread-inventory-service.js";
import {
  SingleUserIdentityProvider,
  type RequestScope,
} from "../../src/server/identity/identity-provider.js";
import { AutomationDispatcher } from "../../src/server/runtime/automation-dispatcher.js";
import type { AutomationConversationGateway } from "../../src/server/runtime/automation-conversation-gateway.js";
import type { AutomationPrecheckResult } from "../../src/server/runtime/automation-precheck-executor.js";

type AutomationDispatchInput = Parameters<
  AutomationConversationGateway["dispatch"]
>[0];
type AutomationDispatchResult = Awaited<
  ReturnType<AutomationConversationGateway["dispatch"]>
>;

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
      label: "Local Pi",
      backendInstanceId: "pi-primary",
      executionEnvironmentId: "019196f7-a0a8-7bc4-a89b-8cf013978405",
      enabled: true,
    },
  ],
  defaultTargetId: "local-primary",
});

const fixtureDatabase = databaseSnapshotFixture(() => {
  const database = openOverlayDatabase(":memory:");
  const scope = new SingleUserIdentityProvider(database).getScope();
  const legacyInventory = new ThreadInventoryService(
    new OverlayRepository(database),
  );
  const environment = legacyInventory.getLocalEnvironment(scope);
  const workspace = legacyInventory.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/automation-lifecycle/workspace",
      displayName: "Workspace",
      availability: "available",
      trustState: "trusted",
    },
    100,
  );
  const threadId = legacyInventory.createThread(
    scope,
    { workspaceId: workspace.id, title: "Scheduled work" },
    200,
  ).thread.id;
  applyBackendNormalizationMigration(database, {
    configuration,
    quiescentCutoverConfirmed: true,
    appliedAt: 300,
  });
  applyDatabaseMigrations(database, backendNormalizedMigrations);
  return { database, data: { scope, threadId } };
});

describe("thread automation lifecycle", () => {
  let database: Database.Database;
  let scope: RequestScope;
  let inventory: InventoryRepository;
  let bindings: ConversationBindingRepository;
  let checkpoints: BackendCheckpointRepository;
  let repository: AutomationRepository;
  let service: AutomationService;
  let dispatcher: AutomationDispatcher;
  let threadId: string;
  let clock: number;
  let invokeAutomation: ReturnType<
    typeof vi.fn<
      (input: AutomationDispatchInput) => Promise<AutomationDispatchResult>
    >
  >;
  let precheckResult: AutomationPrecheckResult;
  let precheckError: Error | undefined;
  let beforePrecheckResult: (() => void) | undefined;
  let precheckCalls: number;
  let publishedThreads: string[];
  let reconcileErrors: unknown[];
  let onRunLifecycle: ReturnType<typeof vi.fn<AutomationRunLifecycleObserver>>;
  let assertCanAutomate: ReturnType<
    typeof vi.fn<(scope: RequestScope, applicationThreadId: string) => void>
  >;

  beforeEach(() => {
    ({ database, data: { scope, threadId } } = fixtureDatabase());
    repository = new AutomationRepository(database);
    assertCanAutomate =
      vi.fn<(scope: RequestScope, applicationThreadId: string) => void>();
    publishedThreads = [];
    reconcileErrors = [];
    onRunLifecycle = vi.fn<AutomationRunLifecycleObserver>();
    inventory = new InventoryRepository(database);
    bindings = new ConversationBindingRepository(database);
    checkpoints = new BackendCheckpointRepository(database);
    service = new AutomationService({
      repository,
      inventory,
      publisher: {
        publish: (_eventScope, applicationThreadId) => {
          publishedThreads.push(applicationThreadId);
        },
      },
      executionPolicy: { assertCanAutomate },
      onReconcileError: (error) => reconcileErrors.push(error),
      onRunLifecycle,
    });
    clock = 1_000;
    invokeAutomation = vi.fn<
      (input: AutomationDispatchInput) => Promise<AutomationDispatchResult>
    >(async (input) => ({
      status: "accepted",
      targetThreadId: input.anchorThreadId,
    }));
    precheckResult = {
      decision: "invoke",
      effectivePrompt: "Base prompt",
      durationMilliseconds: 5,
      exitCode: 0,
      stdoutBytes: 0,
      stdoutIncluded: false,
    };
    precheckError = undefined;
    beforePrecheckResult = undefined;
    precheckCalls = 0;
    dispatcher = new AutomationDispatcher({
      queueObserver: { reconcile: () => undefined },
      repository,
      inventory,
      service,
      gateway: {
        dispatch: async (input) => {
          if (input.runMode === "same_thread") {
            return invokeAutomation(input);
          }
          const anchor = inventory.getThread(scope, input.anchorThreadId);
          if (!bindings.getBinding(scope, input.anchorThreadId)) {
            bindings.bindDiscoveredConversation(scope, input.anchorThreadId, {
              backendConversationId: `anchor-${input.anchorThreadId}`,
              now: clock,
            });
          }
          const checkpoint = checkpoints.create(scope, input.anchorThreadId, {
            id: input.dispatchMutationId,
            applicationTurnId: `turn-${input.automationRunId}`,
            opaqueReference: JSON.stringify({ leaf: input.automationRunId }),
            now: clock,
          });
          const child = bindings.createUnboundThread(scope, {
            workspaceId: anchor.thread.workspaceId,
            connectionProfileId: anchor.thread.connectionProfileId,
            title: anchor.thread.title,
            now: clock,
          });
          const lineage = new ThreadLineageRepository(database);
          lineage.prepareOrigin(scope, {
            childThreadId: child.id,
            sourceThreadId: input.anchorThreadId,
            sourceTurnId: `turn-${input.automationRunId}`,
            sourceTurnCompletedAt: null,
            sourceCheckpointId: checkpoint.id,
            originKind: "automation_fork",
            initiatingPrincipalId: scope.principalId,
            sourceAutomationId: input.automationId,
            sourceAutomationRunId: input.automationRunId,
            branchMethod: "provider_native",
            creationOperationId: input.dispatchMutationId,
            now: clock,
          });
          const creation = new ConversationCreationRepository(database);
          const attemptId = `attempt-${input.automationRunId}`;
          creation.prepare(scope, child.id, {
            attemptId,
            mutationId: input.dispatchMutationId,
            expectedThreadRevision: 0,
            creationKind: "fork",
            forkChildIdentity: "application_reserved",
            forkCreationRecovery: "idempotent",
            sourceKind: "automation",
            sourceAutomationId: input.automationId,
            sourceAutomationRunId: input.automationRunId,
            initialInputText: null,
            initialAttachmentIds: [],
            backendCreationCorrelation: `fork-${input.automationRunId}`,
            now: clock,
          });
          creation.markExternalCallStarted(scope, child.id, attemptId, clock);
          creation.recordConversationIdentified(scope, child.id, attemptId, {
            backendConversationId: `clone-${input.automationRunId}`,
            opaqueBindingDetail: JSON.stringify({
              backendConversationId: `clone-${input.automationRunId}`,
            }),
            now: clock,
          });
          bindings.bindCreatedConversation(scope, child.id, {
            attemptId,
            backendConversationId: `clone-${input.automationRunId}`,
            acceptedAt: clock,
          });
          repository.bindResultChild(
            scope,
            input.automationId,
            input.automationRunId,
            {
              childThreadId: child.id,
              now: clock,
            },
          );
          expect(lineage.getOrigin(scope, child.id)).toMatchObject({
            originKind: "automation_fork",
            originState: "committed",
            sourceThreadId: input.anchorThreadId,
            sourceAutomationId: input.automationId,
            sourceAutomationRunId: input.automationRunId,
          });
          const result = await invokeAutomation(input);
          return {
            ...result,
            targetThreadId: child.id,
          };
        },
      },
      prechecks: {
        execute: async () => {
          precheckCalls += 1;
          if (precheckError) throw precheckError;
          beforePrecheckResult?.();
          return {
            result: precheckResult,
            execution: {
              kind: "exited",
              exitCode:
                (
                  precheckResult as AutomationPrecheckResult & {
                    exitCode?: number;
                  }
                ).exitCode ?? 0,
              stdoutPreview: new Uint8Array(),
              stderrPreview: new Uint8Array(),
              stdoutBytes: precheckResult.stdoutBytes,
              stderrBytes: 0,
              stdoutTruncated: false,
              stderrTruncated: false,
              durationMilliseconds: precheckResult.durationMilliseconds,
            },
          };
        },
      },
      now: () => clock,
    });
    service.bindDispatcher(dispatcher);
  });

  afterEach(() => {
    database.close();
  });

  function contexts(id = threadId) {
    return readThreadAutomationContexts(database, scope, id);
  }
  function latestRun() {
    const definition = currentAutomation();
    return definition
      ? repository.listRuns(scope, definition.id, { limit: 1 })[0]
      : undefined;
  }

  function currentAutomation() {
    return repository.listDefinitions(scope, { threadId, limit: 100 })[0];
  }
  function createAutomation(
    scope: RequestScope,
    threadId: string,
    input: Omit<
      Parameters<AutomationService["create"]>[2],
      "name" | "initialState"
    >,
    now: number,
  ) {
    return service.create(
      scope,
      threadId,
      {
        ...input,
        name: "Scheduled work",
        initialState: "paused",
        misfirePolicy:
          input.schedule.kind === "date_time" ? null : input.misfirePolicy,
      },
      now,
    );
  }

  function createEnabled(
    input: Omit<
      Parameters<AutomationService["create"]>[2],
      "name" | "initialState"
    >,
    now: number,
  ) {
    const created = createAutomation(scope, threadId, input, now);
    return service.setState(
      scope,
      currentAutomation()!.id,
      {
        action: "enable",
        expectedRevision: created.revision,
        mutationId: randomUUID(),
      },
      now,
    );
  }

  function park(now: number) {
    return inventory.transitionInventory(scope, threadId, {
      expectedRevision: inventory.getInventory(scope, threadId)
        .inventoryRevision,
      mutationId: randomUUID(),
      change: { action: "park" },
      now,
    }).state;
  }

  function inventoryGeneration(): number {
    return (
      database
        .prepare(
          `SELECT inventory_generation AS value
           FROM principal_generations
           WHERE tenant_id = ? AND principal_id = ?`,
        )
        .get(scope.tenantId, scope.principalId) as { readonly value: number }
    ).value;
  }

  function createManual(
    precheck: Omit<
      Parameters<AutomationService["create"]>[2],
      "name" | "initialState"
    >["precheck"] = null,
  ) {
    createAutomation(
      scope,
      threadId,
      {
        prompt: "Manual prompt",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(100_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck,
        mutationId: randomUUID(),
      },
      1_000,
    );
    return currentAutomation()!;
  }

  it("persists a new automation paused until an explicit enable", () => {
    const created = createAutomation(
      scope,
      threadId,
      {
        prompt: "Review after approval",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    expect(created).toMatchObject({ status: "paused", revision: 0 });
    expect(created).not.toHaveProperty("nextRunAt");
    expect(currentAutomation()).toMatchObject({
      enabled: false,
      nextRunAt: null,
    });
    expect(assertCanAutomate).not.toHaveBeenCalled();

    const enabled = service.setState(
      scope,
      currentAutomation()!.id,
      {
        action: "enable",
        expectedRevision: created.revision,
        mutationId: randomUUID(),
      },
      1_100,
    );
    expect(enabled).toMatchObject({
      status: "enabled",
      nextRunAt: new Date(2_000).toISOString(),
    });
    expect(assertCanAutomate).toHaveBeenCalledOnce();
  });

  it.each(["queued", "uncertain"] as const)(
    "does not announce an automation start while submission is %s",
    async (status) => {
      createEnabled(
        {
          prompt: "Queued work",
          runMode: "same_thread",
          schedule: {
            kind: "interval",
            anchorAt: new Date(10_000).toISOString(),
            everySeconds: 300,
          },
          misfirePolicy: "coalesce",
          precheck: null,
          mutationId: randomUUID(),
        },
        1_000,
      );
      invokeAutomation.mockResolvedValue({
        status,
        targetThreadId: threadId,
        diagnostic: "Acceptance is not established",
      });

      clock = 2_000;
      const result = await service.runNow(
        scope,
        currentAutomation()!.id,
        randomUUID(),
        clock,
      );
      expect(result.state).toBe(status);
      expect(onRunLifecycle).not.toHaveBeenCalled();
    },
  );

  it.each(["immediate", "queued", "recovered"] as const)(
    "projects automation start at actual %s acceptance, not queue admission",
    async (mode) => {
      createEnabled(
        {
          prompt: "Private automation prompt",
          runMode: "same_thread",
          schedule: {
            kind: "interval",
            anchorAt: new Date(10_000).toISOString(),
            everySeconds: 300,
          },
          misfirePolicy: "coalesce",
          precheck: null,
          mutationId: randomUUID(),
        },
        1_000,
      );
      const emit = vi.fn<NotificationLifecycleObserver["emit"]>();
      const observer = new NotificationLifecycleObserver(inventory, emit);
      onRunLifecycle.mockImplementation((eventScope, input) =>
        observer.automation(eventScope, input),
      );
      if (mode !== "immediate")
        invokeAutomation.mockResolvedValue({
          status: "queued",
          targetThreadId: threadId,
        });
      clock = 2_000;
      const result = await service.runNow(
        scope,
        currentAutomation()!.id,
        randomUUID(),
        clock,
      );
      if (mode !== "immediate") {
        expect(emit).not.toHaveBeenCalled();
        const run = repository.findRunByScopedId(scope, result.id)!;
        expect(run.acceptedAt).toBe(2_000);
        const item = {
          mutationId: run.dispatchMutationId,
          state: "accepted",
        } as never;
        const queueObserver = new AutomationQueueRunObserver({
          repository,
          queue: { findByMutationId: () => item },
          publisher: service,
          now: () => clock,
        });
        clock = 3_000;
        if (mode === "recovered") queueObserver.recover();
        else queueObserver.observe(scope, threadId, item);
      }
      expect(emit).toHaveBeenCalledOnce();
      expect(emit.mock.calls[0]![1]).toMatchObject({
        event: "automation.started",
        occurredAt: new Date(clock).toISOString(),
        thread: { id: threadId },
        automation: { runId: result.id, trigger: "manual" },
      });
      expect(emit.mock.calls[0]![1]).not.toHaveProperty("prompt");
    },
  );

  it.each(["throw", "reject"] as const)(
    "keeps accepted automation work successful when a passive observer fails by %s",
    async (failure) => {
      createEnabled(
        {
          prompt: "Accepted work",
          runMode: "same_thread",
          schedule: {
            kind: "interval",
            anchorAt: new Date(10_000).toISOString(),
            everySeconds: 300,
          },
          misfirePolicy: "coalesce",
          precheck: null,
          mutationId: randomUUID(),
        },
        1_000,
      );
      onRunLifecycle.mockImplementation(() => {
        if (failure === "throw") throw new Error("Notification failed");
        return Promise.reject(new Error("Notification failed"));
      });

      clock = 2_000;
      const result = await service.runNow(
        scope,
        currentAutomation()!.id,
        randomUUID(),
        clock,
      );
      expect(result.state).toBe("completed");
      expect(onRunLifecycle).toHaveBeenCalledOnce();
      expect(invokeAutomation).toHaveBeenCalledOnce();
    },
  );

  it("replays an accepted enable before applying a tightened backend policy", () => {
    const created = createAutomation(
      scope,
      threadId,
      {
        prompt: "Review after approval",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const mutationId = randomUUID();
    const request = {
      action: "enable" as const,
      expectedRevision: created.revision,
      mutationId,
    };
    const first = service.setState(
      scope,
      currentAutomation()!.id,
      request,
      1_100,
    );
    assertCanAutomate.mockImplementation(() => {
      throw new DomainError(
        "invalid_transition",
        "The backend policy does not permit automation.",
      );
    });

    expect(
      service.setState(scope, currentAutomation()!.id, request, 1_200),
    ).toEqual(first);
    expect(() =>
      service.setState(
        scope,
        currentAutomation()!.id,
        {
          action: "enable",
          expectedRevision: first.revision,
          mutationId: randomUUID(),
        },
        1_300,
      ),
    ).toThrow(expect.objectContaining({ code: "invalid_transition" }));
    expect(currentAutomation()).toMatchObject({
      revision: first.revision,
      enabled: true,
    });
  });

  it("replays an accepted enabled update before applying a tightened backend policy", () => {
    const enabled = createEnabled(
      {
        prompt: "Recurring prompt",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(10_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const mutationId = randomUUID();
    const request = {
      name: "Scheduled work",
      prompt: "Updated recurring prompt",
      runMode: "same_thread" as const,
      schedule: {
        kind: "interval" as const,
        anchorAt: new Date(10_000).toISOString(),
        everySeconds: 600,
      },
      misfirePolicy: "coalesce" as const,
      precheck: null,
      expectedRevision: enabled.revision,
      mutationId,
    };
    const first = service.update(
      scope,
      currentAutomation()!.id,
      request,
      1_100,
    );
    assertCanAutomate.mockImplementation(() => {
      throw new DomainError(
        "invalid_transition",
        "The backend policy does not permit automation.",
      );
    });

    expect(
      service.update(scope, currentAutomation()!.id, request, 1_200),
    ).toEqual(first);
    expect(() =>
      service.update(
        scope,
        currentAutomation()!.id,
        {
          ...request,
          expectedRevision: first.revision,
          mutationId: randomUUID(),
        },
        1_300,
      ),
    ).toThrow(expect.objectContaining({ code: "invalid_transition" }));
    expect(currentAutomation()).toMatchObject({
      revision: first.revision,
      prompt: "Updated recurring prompt",
    });
  });

  it("pages run history with an opaque query-bound keyset cursor", () => {
    createAutomation(
      scope,
      threadId,
      {
        prompt: "Review history",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(10_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      500,
    );
    const definition = currentAutomation()!;
    const createFinishedRun = (runId: string, now: number) => {
      const claimToken = randomUUID();
      repository.createManualRun(scope, definition.id, {
        runId,
        occurrenceKey: `manual:${runId}`,
        scheduledFor: now,
        claimToken,
        leaseExpiresAt: now + 60_000,
        dispatchMutationId: randomUUID(),
        now,
      });
      repository.updateRunState(scope, definition.id, runId, {
        expectedState: "claimed",
        state: "failed",
        claimToken,
        errorCode: "test_failure",
        now: now + 1,
      });
    };
    const oldestRunId = "00000000-0000-4000-8000-000000000001";
    const middleRunId = "00000000-0000-4000-8000-000000000002";
    const newestRunId = "00000000-0000-4000-8000-000000000003";
    createFinishedRun(oldestRunId, 1_000);
    createFinishedRun(middleRunId, 2_000);

    const firstPage = service.listRuns(scope, currentAutomation()!.id, {
      pageSize: 1,
    });
    expect(firstPage.items.map(({ id }) => id)).toEqual([middleRunId]);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    expect(firstPage.nextCursor).not.toBe("1");

    createFinishedRun(newestRunId, 3_000);
    const secondPage = service.listRuns(scope, currentAutomation()!.id, {
      cursor: firstPage.nextCursor!,
      pageSize: 1,
    });
    expect(secondPage.items.map(({ id }) => id)).toEqual([oldestRunId]);
    expect(secondPage.nextCursor).toBeNull();
    expect(
      service
        .listRuns(scope, currentAutomation()!.id, { pageSize: 1 })
        .items.map(({ id }) => id),
    ).toEqual([newestRunId]);

    expect(() =>
      service.listRuns(scope, currentAutomation()!.id, {
        cursor: "not-a-cursor",
        pageSize: 1,
      }),
    ).toThrow(expect.objectContaining({ code: "cursor_invalid" }));
    expect(() =>
      service.listRuns(scope, currentAutomation()!.id, {
        cursor: firstPage.nextCursor!,
        pageSize: 2,
      }),
    ).toThrow(expect.objectContaining({ code: "cursor_invalid" }));

    const authorityPage = service.listRuns(scope, currentAutomation()!.id, {
      pageSize: 1,
      environmentAuthority: {
        sourceEnvironmentId: "environment-a",
        targetEnvironmentIds: ["environment-b"],
        policyRevision: 4,
      },
    });
    expect(() =>
      service.listRuns(scope, currentAutomation()!.id, {
        cursor: authorityPage.nextCursor!,
        pageSize: 1,
        environmentAuthority: {
          sourceEnvironmentId: "environment-a",
          targetEnvironmentIds: ["environment-b"],
          policyRevision: 5,
        },
      }),
    ).toThrow(expect.objectContaining({ code: "cursor_invalid" }));
  });

  it("rejects a blank normalized prompt before persisting an automation", () => {
    expect(() =>
      createAutomation(
        scope,
        threadId,
        {
          prompt: " \n ",
          runMode: "same_thread",
          schedule: {
            kind: "date_time",
            runAt: new Date(2_000).toISOString(),
          },
          misfirePolicy: "coalesce",
          precheck: null,
          mutationId: randomUUID(),
        },
        1_000,
      ),
    ).toThrow(expect.objectContaining({ code: "invalid_transition" }));
    expect(currentAutomation()).toBeUndefined();
    expect(publishedThreads).toEqual([]);
  });

  it("durably defers a recurring occurrence for the full snooze window", async () => {
    createEnabled(
      {
        prompt: "Recurring prompt",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(1_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: 0,
      mutationId: randomUUID(),
      change: {
        action: "snooze",
        snoozedUntil: 1_000_000,
        wakeReminderText: null,
      },
      now: 1_100,
    });

    clock = 400_000;
    await service.reconcileDue(clock);

    const stored = currentAutomation();
    expect(stored).toMatchObject({ enabled: true });
    expect(stored!.nextRunAt).toBe(601_000);
    expect(repository.listRuns(scope, stored!.id, { limit: 10 })).toEqual([
      expect.objectContaining({
        state: "deferred",
        deferredReason: "snoozed",
        eligibleAt: 1_000_000,
      }),
    ]);
    expect(invokeAutomation).not.toHaveBeenCalled();
    expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
      inventoryState: "snoozed",
    });
  });

  it("retains a deferred one-shot whose time passes while snoozed", async () => {
    createEnabled(
      {
        prompt: "One shot",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: 0,
      mutationId: randomUUID(),
      change: {
        action: "snooze",
        snoozedUntil: 5_000,
        wakeReminderText: null,
      },
      now: 1_100,
    });

    clock = 2_100;
    await service.reconcileDue(clock);

    expect(currentAutomation()).toBeDefined();
    expect(invokeAutomation).not.toHaveBeenCalled();
    expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
      inventoryState: "snoozed",
    });
    expect(publishedThreads).toContain(threadId);
  });

  it("permits a one-shot exactly at its wake boundary", async () => {
    createEnabled(
      {
        prompt: "Boundary one shot",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(5_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const definition = currentAutomation()!;
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: 0,
      mutationId: randomUUID(),
      change: {
        action: "snooze",
        snoozedUntil: 5_000,
        wakeReminderText: null,
      },
      now: 1_100,
    });

    clock = 5_000;
    await service.reconcileDue(clock);

    await vi.waitFor(() => expect(latestRun()?.state).toBe("completed"));
    expect(currentAutomation()).toMatchObject({
      deletedAt: null,
      completedAt: 5_000,
    });
    expect(invokeAutomation).toHaveBeenCalledOnce();
    expect(inventory.getThread(scope, threadId).inventory.inventoryState).toBe(
      "snoozed",
    );
  });

  it("isolates a malformed due definition and reconciles the next item", async () => {
    repository.createDefinition(scope, {
      id: "a-malformed",
      anchorThreadId: threadId,
      name: "Malformed",
      prompt: "Never runs",
      precheck: null,
      runMode: "same_thread",
      enabled: true,
      schedule: {
        kind: "cron",
        expression: "0 * * * *",
        timeZone: "Not/A-Time-Zone",
      },
      misfirePolicy: "coalesce",
      nextRunAt: 2_000,
      now: 1_000,
    });
    const anchor = inventory.getThread(scope, threadId).thread;
    const secondThreadId = bindings.createUnboundThread(scope, {
      workspaceId: anchor.workspaceId,
      connectionProfileId: anchor.connectionProfileId,
      title: "Healthy schedule",
      now: 1_200,
    }).id;
    repository.createDefinition(scope, {
      id: "z-healthy",
      anchorThreadId: secondThreadId,
      name: "Healthy",
      prompt: "Still runs",
      precheck: null,
      runMode: "same_thread",
      enabled: true,
      schedule: { kind: "date_time", runAt: 2_000 },
      misfirePolicy: "coalesce",
      nextRunAt: 2_000,
      now: 1_000,
    });

    clock = 2_000;
    await service.reconcileDue(clock);
    await vi.waitFor(() => expect(invokeAutomation).toHaveBeenCalledOnce());

    expect(reconcileErrors).toHaveLength(1);
    expect(reconcileErrors[0]).toBeInstanceOf(Error);
    expect(service.getNearestDeadline()).toBe(3_000);
    expect(invokeAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        anchorThreadId: secondThreadId,
        prompt: "Still runs",
      }),
    );
  });

  it("retains a successful scheduled one-shot and keeps context until acknowledgement", async () => {
    createEnabled(
      {
        prompt: "One shot",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );

    clock = 2_000;
    await service.reconcileDue(clock);
    await vi.waitFor(() => {
      expect(latestRun()?.state).toMatch(
        /^(completed|failed|skipped|deferred)$/,
      );
    });

    const context = contexts()[0]!;
    expect(onRunLifecycle).toHaveBeenCalledExactlyOnceWith(scope, {
      event: "automation.started",
      run: expect.objectContaining({
        state: "completed",
        occurrenceKind: "scheduled",
      }),
      definition: expect.objectContaining({ anchorThreadId: threadId }),
    });
    expect(context).toMatchObject({
      outcome: "triggered",
      triggeredAt: new Date(2_000).toISOString(),
      sourceThreadId: threadId,
    });
    expect(context.runId).toEqual(expect.any(String));
    service.acknowledgeThreadRun(scope, threadId, context.runId, "triggered", 2_100);
    expect(contexts()).toEqual([]);
  });

  it.each([["park", "parked"], ["settle", "settled"]] as const)("keeps the clone anchor after %s when its one-shot succeeds", async (action, expectedState) => {
    createEnabled(
      {
        prompt: "Clone once",
        runMode: "clone",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const definition = currentAutomation()!;
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: 0,
      mutationId: randomUUID(),
      change: { action },
      now: 1_500,
    });

    clock = 2_000;
    await service.reconcileDue(clock);
    await vi.waitFor(() => {
      expect(latestRun()?.state).toMatch(
        /^(completed|failed|skipped|deferred)$/,
      );
    });

    const run = repository.listRuns(scope, definition.id, { limit: 10 })[0]!;
    expect(run.errorDiagnostic).toBeNull();
    expect(run).toMatchObject({
      state: "completed",
      childThreadId: expect.any(String),
    });
    expect(run.childThreadId).not.toBe(threadId);
    expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
      inventoryState: expectedState,
    });
    expect(
      inventory.getThread(scope, run.childThreadId!).inventory,
    ).toMatchObject({
      inventoryState: "active",
      wokeAt: null,
      wakeReason: null,
    });
  });

  it.each(["park", "settle"] as const)("reactivates the clone anchor after %s when its one-shot fails", async (action) => {
    createEnabled(
      {
        prompt: "Fail once",
        runMode: "clone",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const definition = currentAutomation()!;
    const before = inventory.transitionInventory(scope, threadId, { expectedRevision: 0, mutationId: randomUUID(), change: { action }, now: 1_500 }).state;
    const generation = inventoryGeneration();
    invokeAutomation.mockRejectedValueOnce(new Error("Backend rejected work"));
    publishedThreads.length = 0;

    clock = 2_000;
    await service.reconcileDue(clock);
    await vi.waitFor(() => {
      expect(latestRun()?.state).toMatch(
        /^(completed|failed|skipped|deferred)$/,
      );
    });

    const run = repository.listRuns(scope, definition.id, { limit: 10 })[0]!;
    expect(run).toMatchObject({
      state: "failed",
      childThreadId: expect.any(String),
    });
    expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
      inventoryState: "active",
      inventoryRevision: before.inventoryRevision + 1,
      stateChangedAt: 2_000,
    });
    // The anchor's activation advances inventory; run attention has its own revision.
    expect(inventoryGeneration()).toBe(generation + 1);
    expect(publishedThreads).toContain(threadId);
    expect(
      inventory.getThread(scope, run.childThreadId!).inventory,
    ).toMatchObject({
      inventoryState: "active",
      wokeAt: null,
      wakeReason: null,
    });
  });

  it.each([
    {
      outcome: "fails",
      state: "failed",
      dispatch: () =>
        invokeAutomation.mockRejectedValueOnce(
          new Error("Backend rejected work"),
        ),
    },
    {
      outcome: "becomes uncertain",
      state: "uncertain",
      dispatch: () =>
        invokeAutomation.mockResolvedValueOnce({
          status: "uncertain",
          targetThreadId: threadId,
          diagnostic: "Acceptance could not be proven.",
        }),
    },
  ] as const)(
    "returns a parked anchor to Active when its run $outcome",
    async ({ state, dispatch }) => {
      createManual();
      const parked = park(1_500);
      const generation = inventoryGeneration();
      dispatch();
      publishedThreads.length = 0;

      clock = 2_000;
      await expect(
        service.runNow(scope, currentAutomation()!.id, randomUUID(), clock),
      ).resolves.toMatchObject({ state });

      expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
        inventoryState: "active",
        inventoryRevision: parked.inventoryRevision + 1,
        stateChangedAt: 2_000,
      });
      expect(inventoryGeneration()).toBe(generation + 1);
      expect(publishedThreads).toContain(threadId);
    },
  );

  it.each(["reports a failure", "throws"] as const)(
    "returns a parked anchor to Active when its pre-check %s",
    async (failure) => {
      createEnabled(
        {
          prompt: "Gated one-shot",
          runMode: "same_thread",
          schedule: {
            kind: "date_time",
            runAt: new Date(2_000).toISOString(),
          },
          misfirePolicy: "coalesce",
          precheck: {
            command: "gate",
            timeoutSeconds: 30,
            includeStdout: false,
          },
          mutationId: randomUUID(),
        },
        1_000,
      );
      const definition = currentAutomation()!;
      park(1_500);
      if (failure === "throws") {
        precheckError = new Error("provider failed before execution");
      } else {
        precheckResult = {
          decision: "failed",
          durationMilliseconds: 4,
          diagnosticCode: "automation_precheck_timeout",
          diagnostic: "The pre-check timed out.",
          stdoutBytes: 0,
        };
      }
      publishedThreads.length = 0;

      clock = 2_000;
      await service.reconcileDue(clock);
      await vi.waitFor(() => {
        expect(latestRun()?.state).toMatch(
          /^(completed|failed|skipped|deferred)$/,
        );
      });

      expect(
        repository.listRuns(scope, definition.id, { limit: 10 })[0],
      ).toMatchObject({ state: "failed", precheckStatus: "failed" });
      expect(invokeAutomation).not.toHaveBeenCalled();
      expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
        inventoryState: "active",
        stateChangedAt: 2_000,
      });
      expect(publishedThreads).toContain(threadId);
    },
  );

  it("returns a parked anchor to Active when restart fails its interrupted pre-check", async () => {
    const definition = createManual({
      command: "gate",
      timeoutSeconds: 30,
      includeStdout: false,
    });
    const claimed = repository.createManualRun(scope, definition.id, {
      runId: randomUUID(),
      occurrenceKey: `manual:${randomUUID()}`,
      scheduledFor: 1_500,
      claimToken: randomUUID(),
      leaseExpiresAt: 2_000,
      dispatchMutationId: randomUUID(),
      now: 1_500,
    }).run;
    repository.beginPrecheck(scope, definition.id, claimed.id, {
      claimToken: claimed.claimToken!,
      now: 1_600,
    });
    const parked = park(1_700);
    publishedThreads.length = 0;

    await service.reconcileDue(2_000);

    expect(repository.getRun(scope, definition.id, claimed.id)).toMatchObject({
      state: "failed",
      errorCode: "automation_precheck_interrupted",
    });
    expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
      inventoryState: "active",
      inventoryRevision: parked.inventoryRevision + 1,
      stateChangedAt: 2_000,
    });
    expect(publishedThreads).toContain(threadId);
  });

  it("returns a parked anchor to Active when restart finds its dispatch uncertain", async () => {
    const definition = createManual();
    const claimed = repository.createManualRun(scope, definition.id, {
      runId: randomUUID(),
      occurrenceKey: `manual:${randomUUID()}`,
      scheduledFor: 1_500,
      claimToken: randomUUID(),
      leaseExpiresAt: 2_000,
      dispatchMutationId: randomUUID(),
      now: 1_500,
    }).run;
    repository.updateRunState(scope, definition.id, claimed.id, {
      expectedState: "claimed",
      state: "dispatching",
      claimToken: claimed.claimToken!,
      retainPromptSnapshot: true,
      now: 1_600,
    });
    const parked = park(1_700);
    publishedThreads.length = 0;

    await service.reconcileDue(2_000);

    expect(repository.getRun(scope, definition.id, claimed.id)).toMatchObject({
      state: "uncertain",
      errorCode: "automation_dispatch_uncertain",
    });
    expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
      inventoryState: "active",
      inventoryRevision: parked.inventoryRevision + 1,
      stateChangedAt: 2_000,
    });
    expect(publishedThreads).toContain(threadId);
  });

  it.each([
    {
      item: "failed",
      state: "failed",
      errorCode: "automation_dispatch_failed",
    },
    {
      item: "cancelled",
      state: "cancelled",
      errorCode: "automation_dispatch_cancelled",
    },
    {
      item: "uncertain",
      state: "uncertain",
      errorCode: "automation_dispatch_uncertain",
    },
  ] as const)(
    "updates run and parked inventory when its queued input ends $item",
    async ({ item: itemState, state, errorCode }) => {
      createManual();
      invokeAutomation.mockResolvedValueOnce({
        status: "queued",
        targetThreadId: threadId,
      });
      clock = 2_000;
      const queued = await service.runNow(
        scope,
        currentAutomation()!.id,
        randomUUID(),
        clock,
      );
      expect(queued.state).toBe("queued");
      const run = repository.findRunByScopedId(scope, queued.id)!;
      const parked = park(2_500);
      const generation = inventoryGeneration();
      publishedThreads.length = 0;
      const item = {
        mutationId: run.dispatchMutationId,
        state: itemState,
        diagnostic: null,
      } as never;
      clock = 3_000;
      new AutomationQueueRunObserver({
        repository,
        queue: { findByMutationId: () => item },
        publisher: service,
        now: () => clock,
      }).observe(scope, threadId, item);

      expect(repository.getRun(scope, run.automationId, run.id)).toMatchObject({
        state,
        errorCode,
      });
      if (itemState === "cancelled") {
        expect(inventory.getThread(scope, threadId).inventory).toEqual(parked);
        expect(inventoryGeneration()).toBe(generation);
        expect(service.get(scope, run.automationId).attention).toBeUndefined();
      } else {
        expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
          inventoryState: "active",
          inventoryRevision: parked.inventoryRevision + 1,
          stateChangedAt: 3_000,
        });
        expect(inventoryGeneration()).toBe(generation + 1);
      }
      expect(publishedThreads).toContain(threadId);
    },
  );

  it.each(["pre-check", "misfire"] as const)(
    "leaves a parked anchor parked when a %s skips its run",
    async (skip) => {
      createEnabled(
        {
          prompt: "Skippable one-shot",
          runMode: "same_thread",
          schedule:
            skip === "misfire"
              ? {
                  kind: "interval",
                  anchorAt: new Date(2_000).toISOString(),
                  everySeconds: 300,
                }
              : {
                  kind: "date_time",
                  runAt: new Date(2_000).toISOString(),
                },
          misfirePolicy: skip === "misfire" ? "skip" : "coalesce",
          precheck:
            skip === "pre-check"
              ? { command: "exit 1", timeoutSeconds: 30, includeStdout: false }
              : null,
          mutationId: randomUUID(),
        },
        1_000,
      );
      const definition = currentAutomation()!;
      const parked = park(1_500);
      const generation = inventoryGeneration();
      precheckResult = {
        decision: "skip",
        durationMilliseconds: 4,
        exitCode: 1,
        stdoutBytes: 0,
      };

      clock = skip === "misfire" ? 2_000 + 60_001 : 2_000;
      await service.reconcileDue(clock);
      await vi.waitFor(() => {
        expect(latestRun()?.state).toMatch(
          /^(completed|failed|skipped|deferred)$/,
        );
      });

      expect(
        repository.listRuns(scope, definition.id, { limit: 10 })[0],
      ).toMatchObject({
        state: "skipped",
        errorCode:
          skip === "misfire"
            ? "automation_misfire_skipped"
            : "automation_precheck_nonzero",
      });
      expect(invokeAutomation).not.toHaveBeenCalled();
      expect(inventory.getThread(scope, threadId).inventory).toEqual(parked);
      expect(inventoryGeneration()).toBe(generation);
    },
  );

  it("keeps a re-parked anchor parked when its uncertain run is resolved", async () => {
    createManual();
    park(1_500);
    invokeAutomation.mockResolvedValueOnce({
      status: "uncertain",
      targetThreadId: threadId,
      diagnostic: "Acceptance could not be proven.",
    });
    clock = 2_000;
    const uncertain = await service.runNow(
      scope,
      currentAutomation()!.id,
      randomUUID(),
      clock,
    );
    expect(inventory.getThread(scope, threadId).inventory.inventoryState).toBe(
      "active",
    );
    const reparked = park(2_500);
    const generation = inventoryGeneration();

    expect(
      service.resolveUncertainRun(
        scope,
        currentAutomation()!.id,
        uncertain.id,
        { resume: false },
        3_000,
      ),
    ).toMatchObject({
      run: { state: "failed", errorCode: "automation_uncertain_resolved" },
    });
    expect(inventory.getThread(scope, threadId).inventory).toEqual(reparked);
    expect(inventoryGeneration()).toBe(generation);
  });

  it("leaves an Active anchor's inventory unchanged when its run fails", async () => {
    createManual();
    const before = inventory.getThread(scope, threadId).inventory;
    const generation = inventoryGeneration();
    invokeAutomation.mockRejectedValueOnce(new Error("Backend rejected work"));

    clock = 2_000;
    const failed = await service.runNow(
      scope,
      currentAutomation()!.id,
      randomUUID(),
      clock,
    );
    expect(failed.state).toBe("failed");
    // Replaying the terminal run neither repeats it nor touches inventory.
    await dispatcher.dispatch(repository.findRunByScopedId(scope, failed.id)!);

    expect(invokeAutomation).toHaveBeenCalledOnce();
    expect(inventory.getThread(scope, threadId).inventory).toEqual(before);
    expect(inventoryGeneration()).toBe(generation);
  });

  it("uses exit status as the pre-check gate and does not create a skip notice", async () => {
    const created = createEnabled(
      {
        prompt: "One shot",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: {
          command: "exit 3",
          timeoutSeconds: 30,
          includeStdout: true,
        },
        mutationId: randomUUID(),
      },
      1_000,
    );
    precheckResult = {
      decision: "skip",
      durationMilliseconds: 4,
      exitCode: 3,
      stdoutBytes: 12,
    };

    clock = 2_000;
    await service.reconcileDue(clock);
    await vi.waitFor(() => {
      expect(latestRun()?.state).toMatch(
        /^(completed|failed|skipped|deferred)$/,
      );
    });

    expect(invokeAutomation).not.toHaveBeenCalled();
    expect(onRunLifecycle).not.toHaveBeenCalled();
    expect(contexts()).toEqual([]);
    const definition = repository
      .listDefinitions(scope, { includeDeleted: true, limit: 10 })
      .find(
        ({ createdAt }) => new Date(created.createdAt).getTime() === createdAt,
      )!;
    expect(
      repository.listRuns(scope, definition.id, { limit: 10 })[0],
    ).toMatchObject({
      state: "skipped",
      precheckStatus: "skipped",
      precheckExitCode: 3,
    });
  });

  it("adds opted-in stdout to a manual run without consuming the one-shot", async () => {
    createEnabled(
      {
        prompt: "Base prompt",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(10_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: {
          command: "printf context",
          timeoutSeconds: 30,
          includeStdout: true,
        },
        mutationId: randomUUID(),
      },
      1_000,
    );
    precheckResult = {
      decision: "invoke",
      effectivePrompt:
        "Base prompt\n\n<automation-precheck-output>\ncontext\n</automation-precheck-output>",
      durationMilliseconds: 3,
      exitCode: 0,
      stdoutBytes: 7,
      stdoutIncluded: true,
    };

    clock = 2_000;
    await service.runNow(scope, currentAutomation()!.id, randomUUID(), clock);

    expect(invokeAutomation).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining("<automation-precheck-output>"),
      }),
    );
    expect(currentAutomation()).toBeDefined();
  });

  it("records a thrown precheck provider failure without leaving checking state", async () => {
    const created = createEnabled(
      {
        prompt: "One shot",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: {
          command: "provider-owned command",
          timeoutSeconds: 30,
          includeStdout: false,
        },
        mutationId: randomUUID(),
      },
      1_000,
    );
    precheckError = new Error("provider failed before execution");

    clock = 2_000;
    await service.reconcileDue(clock);
    await vi.waitFor(() => {
      expect(latestRun()?.state).toMatch(
        /^(completed|failed|skipped|deferred)$/,
      );
    });

    const definition = repository
      .listDefinitions(scope, { includeDeleted: true, limit: 10 })
      .find(
        ({ createdAt }) => new Date(created.createdAt).getTime() === createdAt,
      )!;
    expect(
      repository.listRuns(scope, definition.id, { limit: 10 })[0],
    ).toMatchObject({
      state: "failed",
      precheckStatus: "failed",
      errorCode: "automation_precheck_execution_failed",
    });
    expect(invokeAutomation).not.toHaveBeenCalled();
    expect(onRunLifecycle).toHaveBeenCalledExactlyOnceWith(scope, {
      event: "automation.failed",
      run: expect.objectContaining({ precheckStatus: "failed" }),
      definition: expect.objectContaining({ anchorThreadId: threadId }),
    });
  });

  it("lets Snooze win while a precheck is running and creates no notice", async () => {
    createEnabled(
      {
        prompt: "One shot",
        runMode: "same_thread",
        schedule: {
          kind: "date_time",
          runAt: new Date(2_000).toISOString(),
        },
        misfirePolicy: "coalesce",
        precheck: {
          command: "slow gate",
          timeoutSeconds: 30,
          includeStdout: false,
        },
        mutationId: randomUUID(),
      },
      1_000,
    );
    beforePrecheckResult = () => {
      inventory.transitionInventory(scope, threadId, {
        expectedRevision: 0,
        mutationId: randomUUID(),
        change: {
          action: "snooze",
          snoozedUntil: 5_000,
          wakeReminderText: null,
        },
        now: 2_001,
      });
    };

    clock = 2_000;
    await service.reconcileDue(clock);
    await vi.waitFor(() => {
      expect(latestRun()?.state).toMatch(
        /^(completed|failed|skipped|deferred)$/,
      );
    });

    expect(invokeAutomation).not.toHaveBeenCalled();
    expect(inventory.getThread(scope, threadId).inventory).toMatchObject({
      inventoryState: "snoozed",
    });
  });

  it("suspends an automation while its thread is archived", async () => {
    createEnabled(
      {
        prompt: "Archived work",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(2_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: {
          command: "must not run",
          timeoutSeconds: 30,
          includeStdout: false,
        },
        mutationId: randomUUID(),
      },
      1_000,
    );
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: 0,
      mutationId: randomUUID(),
      change: { action: "archive" },
      now: 1_500,
    });

    clock = 2_000;
    await service.reconcileDue(clock);
    const definition = currentAutomation()!;

    expect(definition).toMatchObject({
      enabled: true,
      nextRunAt: 2_000,
    });
    expect(repository.listRuns(scope, definition.id, { limit: 10 })).toEqual(
      [],
    );
    expect(repository.getNearestDeadline()).toBeNull();
    expect(precheckCalls).toBe(0);
    expect(invokeAutomation).not.toHaveBeenCalled();
  });

  it("rejects archive while an automation run is nonterminal", () => {
    createEnabled(
      {
        prompt: "Run now",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(2_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const definition = currentAutomation()!;
    repository.createManualRun(scope, definition.id, {
      runId: randomUUID(),
      occurrenceKey: `manual:${randomUUID()}`,
      scheduledFor: 1_500,
      claimToken: randomUUID(),
      leaseExpiresAt: 61_500,
      dispatchMutationId: randomUUID(),
      now: 1_500,
    });

    expect(() =>
      inventory.transitionInventory(scope, threadId, {
        expectedRevision: 0,
        mutationId: randomUUID(),
        change: { action: "archive" },
        now: 1_600,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "invalid_transition",
        retryable: false,
      }),
    );
    expect(inventory.getThread(scope, threadId).inventory.inventoryState).toBe(
      "active",
    );
    expect(currentAutomation()).toMatchObject({
      id: definition.id,
      enabled: true,
    });
  });

  it("re-enters an expired clone dispatch after restart instead of marking it uncertain", async () => {
    const definition = repository.createDefinition(scope, {
      id: randomUUID(),
      anchorThreadId: threadId,
      name: "Restart-safe clone",
      prompt: "Finish the clone dispatch",
      precheck: null,
      runMode: "clone",
      enabled: true,
      schedule: {
        kind: "interval",
        anchorAt: 100_000,
        everySeconds: 300,
      },
      misfirePolicy: "coalesce",
      nextRunAt: 100_000,
      now: 1_000,
    });
    const claimed = repository.createManualRun(scope, definition.id, {
      runId: randomUUID(),
      occurrenceKey: `manual:${randomUUID()}`,
      scheduledFor: 1_500,
      claimToken: randomUUID(),
      leaseExpiresAt: 2_000,
      dispatchMutationId: randomUUID(),
      now: 1_500,
    }).run;
    const dispatching = repository.updateRunState(
      scope,
      definition.id,
      claimed.id,
      {
        expectedState: "claimed",
        state: "dispatching",
        claimToken: claimed.claimToken!,
        retainPromptSnapshot: true,
        now: 1_600,
      },
    );
    const dispatch = vi
      .spyOn(dispatcher, "dispatch")
      .mockResolvedValue(dispatching);

    await service.reconcileDue(2_000);
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(dispatching));

    expect(repository.getRun(scope, definition.id, claimed.id)).toMatchObject({
      state: "dispatching",
      errorCode: null,
    });
  });

  it("replays an authorized Run now after the thread is later snoozed", async () => {
    createEnabled(
      {
        prompt: "Recurring prompt",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(10_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const mutationId = randomUUID();
    clock = 2_000;
    const first = await service.runNow(
      scope,
      currentAutomation()!.id,
      mutationId,
      2_000,
    );
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: inventory.getThread(scope, threadId).inventory
        .inventoryRevision,
      mutationId: randomUUID(),
      change: {
        action: "snooze",
        snoozedUntil: 20_000,
        wakeReminderText: null,
      },
      now: 3_000,
    });

    await expect(
      service.runNow(scope, currentAutomation()!.id, mutationId, 4_000),
    ).resolves.toEqual(first);
    expect(invokeAutomation).toHaveBeenCalledTimes(1);
  });

  it("replays an accepted Run now before applying a tightened backend policy", async () => {
    createAutomation(
      scope,
      threadId,
      {
        prompt: "Manual prompt",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(10_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const definition = currentAutomation()!;
    const mutationId = randomUUID();
    clock = 2_000;
    const first = await service.runNow(
      scope,
      currentAutomation()!.id,
      mutationId,
      2_000,
    );
    assertCanAutomate.mockImplementation(() => {
      throw new DomainError(
        "invalid_transition",
        "The backend policy does not permit automation.",
      );
    });

    await expect(
      service.runNow(scope, currentAutomation()!.id, mutationId, 3_000),
    ).resolves.toEqual(first);
    await expect(
      service.runNow(scope, currentAutomation()!.id, randomUUID(), 4_000),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    expect(
      repository.listRuns(scope, definition.id, { limit: 10 }),
    ).toHaveLength(1);
    expect(invokeAutomation).toHaveBeenCalledTimes(1);
  });

  it("rejects a new manual run while the anchor is snoozed", async () => {
    createAutomation(
      scope,
      threadId,
      {
        prompt: "Manual prompt",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(10_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const definition = currentAutomation()!;
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: inventory.getThread(scope, threadId).inventory
        .inventoryRevision,
      mutationId: randomUUID(),
      change: {
        action: "snooze",
        snoozedUntil: 20_000,
        wakeReminderText: null,
      },
      now: 2_000,
    });

    clock = 3_000;
    await expect(
      service.runNow(scope, currentAutomation()!.id, randomUUID(), 3_000),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    expect(repository.listRuns(scope, definition.id, { limit: 10 })).toEqual(
      [],
    );
    expect(invokeAutomation).not.toHaveBeenCalled();
  });

  it("rejects a manual run when backend execution policy is ineligible", async () => {
    createAutomation(
      scope,
      threadId,
      {
        prompt: "Manual prompt",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(10_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const definition = currentAutomation()!;
    assertCanAutomate.mockImplementation(() => {
      throw new DomainError(
        "invalid_transition",
        "The backend policy does not permit automation.",
      );
    });

    await expect(
      service.runNow(scope, currentAutomation()!.id, randomUUID(), 2_000),
    ).rejects.toMatchObject({ code: "invalid_transition" });
    expect(repository.listRuns(scope, definition.id, { limit: 10 })).toEqual(
      [],
    );
    expect(invokeAutomation).not.toHaveBeenCalled();
  });

  it("preserves an already-deferred manual run through archive and restoration", async () => {
    const definition = createManual({
      command: "prepare once",
      timeoutSeconds: 30,
      includeStdout: false,
    });
    invokeAutomation.mockResolvedValueOnce({
      status: "deferred",
      reason: "source_busy",
      eligibleAt: null,
    });
    clock = 2_000;
    const mutationId = randomUUID();
    const waiting = await service.runNow(
      scope,
      definition.id,
      mutationId,
      clock,
    );
    expect(waiting).toMatchObject({
      state: "deferred",
      deferredReason: "source_busy",
    });
    expect(precheckCalls).toBe(1);
    expect(invokeAutomation).toHaveBeenCalledTimes(1);

    clock = 3_000;
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: inventory.getThread(scope, threadId).inventory
        .inventoryRevision,
      mutationId: randomUUID(),
      change: { action: "archive" },
      now: clock,
    });
    service.requestDeferredReconcile(clock);
    await service.reconcileDue(clock);
    expect(repository.getRun(scope, definition.id, waiting.id)).toMatchObject({
      state: "deferred",
      deferredReason: "archived",
      claimToken: null,
      leaseExpiresAt: null,
      eligibleAt: null,
      promptSnapshot: "Base prompt",
      precheckStatus: "passed",
    });
    expect(precheckCalls).toBe(1);
    expect(invokeAutomation).toHaveBeenCalledTimes(1);

    clock = 4_000;
    inventory.transitionInventory(scope, threadId, {
      expectedRevision: inventory.getThread(scope, threadId).inventory
        .inventoryRevision,
      mutationId: randomUUID(),
      change: { action: "restore" },
      now: clock,
    });
    service.requestDeferredReconcile(clock);
    await service.reconcileDue(clock);
    await vi.waitFor(() => {
      expect(repository.getRun(scope, definition.id, waiting.id).state).toBe(
        "completed",
      );
    });
    expect(precheckCalls).toBe(1);
    expect(invokeAutomation).toHaveBeenCalledTimes(2);
    expect(invokeAutomation.mock.calls[1]![0]).toMatchObject({
      automationId: definition.id,
      automationRunId: waiting.id,
      dispatchMutationId: mutationId,
      prompt: "Base prompt",
    });
    expect(repository.listRuns(scope, definition.id, { limit: 10 })).toEqual([
      expect.objectContaining({ id: waiting.id, state: "completed" }),
    ]);
    expect(currentAutomation()).toMatchObject({ enabled: false });
    expect(reconcileErrors).toEqual([]);
  });

  it("rejects UTF-8 oversized precheck commands before persistence", () => {
    expect(() =>
      createAutomation(
        scope,
        threadId,
        {
          prompt: "Manual prompt",
          runMode: "same_thread",
          schedule: {
            kind: "interval",
            anchorAt: new Date(10_000).toISOString(),
            everySeconds: 300,
          },
          misfirePolicy: "coalesce",
          precheck: {
            command: "😀".repeat(1_025),
            timeoutSeconds: 30,
            includeStdout: false,
          },
          mutationId: randomUUID(),
        },
        1_000,
      ),
    ).toThrow(expect.objectContaining({ code: "invalid_transition" }));
    expect(currentAutomation()).toBeUndefined();
  });

  it("resolves an uncertain run and resumes in one transaction", () => {
    createAutomation(
      scope,
      threadId,
      {
        prompt: "Recurring review",
        runMode: "same_thread",
        schedule: {
          kind: "interval",
          anchorAt: new Date(10_000).toISOString(),
          everySeconds: 300,
        },
        misfirePolicy: "coalesce",
        precheck: null,
        mutationId: randomUUID(),
      },
      1_000,
    );
    const automationId = currentAutomation()!.id;
    const claimed = repository.createManualRun(scope, automationId, {
      runId: randomUUID(),
      occurrenceKey: "manual:uncertain",
      scheduledFor: 2_000,
      claimToken: "uncertain-claim",
      leaseExpiresAt: 60_000,
      dispatchMutationId: randomUUID(),
      now: 2_000,
    }).run;
    repository.updateRunState(scope, claimed.automationId, claimed.id, {
      expectedState: "claimed",
      state: "dispatching",
      claimToken: "uncertain-claim",
      retainPromptSnapshot: true,
      now: 2_100,
    });
    repository.markRunUncertainAndPause(
      scope,
      claimed.automationId,
      claimed.id,
      {
        expectedState: "dispatching",
        claimToken: "uncertain-claim",
        errorCode: "automation_dispatch_uncertain",
        errorDiagnostic: "Acceptance could not be proven.",
        now: 2_200,
      },
    );
    const paused = repository.getDefinition(scope, claimed.automationId);

    // A rejected enable rolls the resolution back with it.
    assertCanAutomate.mockImplementationOnce(() => {
      throw new DomainError(
        "invalid_transition",
        "The backend policy does not permit automation.",
      );
    });
    expect(() =>
      service.resolveUncertainRun(
        scope,
        currentAutomation()!.id,
        claimed.id,
        { resume: true },
        20_000,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "invalid_transition",
        message: "The backend policy does not permit automation.",
      }),
    );
    expect(
      repository.getRun(scope, claimed.automationId, claimed.id).state,
    ).toBe("uncertain");
    expect(repository.getDefinition(scope, claimed.automationId)).toEqual(
      paused,
    );

    publishedThreads.length = 0;
    const resolved = service.resolveUncertainRun(
      scope,
      currentAutomation()!.id,
      claimed.id,
      { resume: true },
      20_000,
    );
    expect(resolved).toMatchObject({
      run: {
        id: claimed.id,
        state: "failed",
        errorCode: "automation_uncertain_resolved",
      },
      automation: {
        status: "enabled",
        revision: paused.revision + 1,
        nextRunAt: new Date(310_000).toISOString(),
        lastRun: { id: claimed.id, state: "failed" },
      },
    });
    expect(publishedThreads).toContain(threadId);
    expect(repository.getDefinition(scope, claimed.automationId)).toMatchObject(
      {
        enabled: true,
        nextRunAt: 310_000,
      },
    );
  });

  it("replays a resolved uncertain one-shot while retaining its exhausted definition", () => {
    const definition = repository.createDefinition(scope, {
      id: randomUUID(),
      anchorThreadId: threadId,
      name: "Uncertain one-shot",
      prompt: "Run once",
      precheck: null,
      runMode: "same_thread",
      enabled: true,
      schedule: { kind: "date_time", runAt: 2_000 },
      misfirePolicy: "coalesce",
      nextRunAt: 2_000,
      now: 1_000,
    });
    const claimed = repository.claimScheduledOccurrence(scope, definition.id, {
      runId: randomUUID(),
      occurrenceKey: "scheduled:2000",
      scheduledFor: 2_000,
      lastScheduledAt: 2_000,
      nextRunAt: null,
      coalescedCount: 0,
      claimToken: randomUUID(),
      leaseExpiresAt: 10_000,
      dispatchMutationId: randomUUID(),
      now: 2_000,
    }).run;
    const dispatching = repository.updateRunState(
      scope,
      definition.id,
      claimed.id,
      {
        expectedState: "claimed",
        state: "dispatching",
        claimToken: claimed.claimToken!,
        retainPromptSnapshot: true,
        now: 2_100,
      },
    );
    repository.markRunUncertainAndPause(scope, definition.id, claimed.id, {
      expectedState: "dispatching",
      claimToken: dispatching.claimToken!,
      errorCode: "automation_dispatch_uncertain",
      errorDiagnostic: "Acceptance could not be proven.",
      now: 2_200,
    });

    expect(() =>
      service.resolveUncertainRun(
        scope,
        currentAutomation()!.id,
        claimed.id,
        { resume: true },
        2_250,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "invalid_transition",
        message:
          "This one-shot is exhausted. Choose a new future time to rearm it.",
      }),
    );
    expect(repository.getRun(scope, definition.id, claimed.id).state).toBe(
      "uncertain",
    );

    const first = service.resolveUncertainRun(
      scope,
      currentAutomation()!.id,
      claimed.id,
      { resume: false },
      2_300,
    );
    const replay = service.resolveUncertainRun(
      scope,
      currentAutomation()!.id,
      claimed.id,
      { resume: true },
      2_400,
    );

    expect(first).toMatchObject({
      run: { state: "failed", errorCode: "automation_uncertain_resolved" },
      automation: { id: definition.id, status: "exhausted" },
    });
    expect(replay).toEqual(first);
    expect(currentAutomation()).toMatchObject({ deletedAt: null });
  });
});
