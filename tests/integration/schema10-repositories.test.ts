import { createHash, randomUUID } from "node:crypto";
import { importLegacyDatabaseConfigurationFixture } from "../support/database-configuration-fixture.js";
import { ConfigurationRepository } from "../../src/server/configuration-admin/configuration-repository.js";
import { ConfigurationProjection } from "../../src/server/configuration-admin/configuration-projection.js";
import { compiledBackendModuleCatalog } from "../../src/server/backends/compiled-module-catalog.js";
import type { ConfigurationDocument } from "../../src/shared/protocol/configuration-admin.js";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { parseResolvedBackendConfiguration } from "../support/resolved-backend-configuration.js";
import { databaseSnapshotFixture } from "../support/database-snapshot.js";
import { serializePiBindingDetail } from "../../src/server/backends/pi/pi-session-store.js";
import { openOverlayDatabase } from "../../src/server/db/database.js";
import {
  applyBackendNormalizationMigration,
  applyDatabaseMigrations,
  backendNormalizedMigrations,
} from "../../src/server/db/migrate.js";
import { BackendCheckpointRepository } from "../../src/server/db/repositories/backend-checkpoint-repository.js";
import { BackendConfigurationRepository } from "../../src/server/db/repositories/backend-configuration-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { ConversationCreationRepository } from "../../src/server/db/repositories/conversation-creation-repository.js";
import { ConversationDraftRepository } from "../../src/server/db/repositories/conversation-draft-repository.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { NativeArchiveOperationRepository } from "../../src/server/db/repositories/native-archive-operation-repository.js";
import { ThreadForceResetRepository } from "../../src/server/db/repositories/thread-force-reset-repository.js";
import { ComposerAttachmentRepository } from "../../src/server/db/repositories/composer-attachment-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { ThreadGroupRepository } from "../../src/server/db/repositories/thread-group-repository.js";
import { ConversationTurnBookmarkRepository } from "../../src/server/db/repositories/conversation-turn-bookmark-repository.js";
import { ConnectionSettingPreferenceRepository } from "../../src/server/db/repositories/connection-setting-preference-repository.js";
import { OverlayRepository } from "../support/schema9/overlay-repository.js";
import { PiConversationRepository } from "../../src/server/backends/pi/pi-conversation-repository.js";
import {
  QueuedInputRepository,
  SteerBlockedByEarlierInputError,
  DEFAULT_QUEUE_RETRY_POLICY,
  MAXIMUM_ACTIVE_QUEUED_INPUTS,
  type QueuedInputRecord,
  type QueueRetryPolicy,
} from "../../src/server/db/repositories/queued-input-repository.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { AutomationRepository } from "../../src/server/db/repositories/automation-repository.js";
import { DomainError } from "../../src/server/domain/errors.js";
import { InventoryService } from "../../src/server/domain/inventory-service.js";
import { TaskRepository } from "../../src/server/db/repositories/task-repository.js";
import { WorkpadRepository } from "../../src/server/db/repositories/workpad-repository.js";
import { ThreadLineageRepository } from "../../src/server/db/repositories/thread-lineage-repository.js";
import { DeliveryInputSnapshotRepository } from "../../src/server/db/repositories/delivery-input-snapshot-repository.js";
import { completionCallbackText, ThreadCompletionCallbackRepository } from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { ThreadInventoryService } from "../support/schema9/thread-inventory-service.js";
import type { RequestScope } from "../../src/server/identity/identity-provider.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import { presentTask } from "../../src/server/application/task-presentation.js";
import { materializeTaskContext } from "../../src/server/domain/materialized-task-contexts.js";
import { formatInlineThreadReferenceText, formatThreadReferenceText, readThreadReferenceBody, splitThreadReferenceText } from "../../src/shared/thread-references.js";
import {
  composerInputUtf8Bytes,
  MAXIMUM_THREAD_INPUT_BYTES,
  MAXIMUM_THREAD_STASH_BYTES,
} from "../../src/shared/protocol/context-excerpts.js";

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

describe("thread completion callback persistence", () => {
  it("materializes a finalized callback into exactly one provenance-bearing queue row", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const bindings = new ConversationBindingRepository(fixture.database);
      const pi = new PiConversationRepository(fixture.database);
      fixture.database.transaction(() => {
        const backendConversationId = `session-${fixture.secondThreadId}`;
        bindings.bindDiscoveredConversation(
          fixture.scope,
          fixture.secondThreadId,
          { backendConversationId, now: 510 },
        );
        pi.saveBindingDetails(fixture.scope, fixture.secondThreadId, {
          backendConversationId,
          opaqueBindingDetail: serializePiBindingDetail(
            backendConversationId,
            `/tmp/${fixture.secondThreadId}.jsonl`,
          ),
          nativeSessionPath: `/tmp/${fixture.secondThreadId}.jsonl`,
        });
      })();

      const callbacks = new ThreadCompletionCallbackRepository(
        fixture.database,
      );
      const completion = new SubmissionCompletionRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const callbackId = "018f47cb-5f45-7f93-8d8d-bdb808b1f031";
      expect(
        callbacks.register(fixture.scope, {
          id: callbackId,
          callerThreadId: fixture.secondThreadId,
          targetThreadId: fixture.threadId,
          targetOperationId: "callback-target-operation",
          registeredAt: 600,
        }),
      ).toMatchObject({ replayed: false, callback: { state: "registered" } });
      expect(
        callbacks.register(fixture.scope, {
          id: callbackId,
          callerThreadId: fixture.secondThreadId,
          targetThreadId: fixture.threadId,
          targetOperationId: "callback-target-operation",
          registeredAt: 999,
        }),
      ).toMatchObject({ replayed: true, callback: { id: callbackId } });
      expect(() =>
        callbacks.register(fixture.scope, {
          callerThreadId: fixture.threadId,
          targetThreadId: fixture.threadId,
          targetOperationId: "self-callback-operation",
          registeredAt: 601,
        }),
      ).toThrow(/cannot register.*itself/i);
      expect(
        callbacks.find(
          {
            tenantId: fixture.scope.tenantId,
            principalId: "different-principal",
          },
          callbackId,
        ),
      ).toBeUndefined();
      completion.recordAccepted(fixture.scope, fixture.threadId, {
        operationId: "callback-target-operation",
        acceptedAt: 610,
        backendCorrelation: "callback-target-correlation",
      });
      completion.observeCompletion(
        fixture.scope,
        fixture.threadId,
        "callback-target-operation",
        {
          completionIdentity: "callback-completion-identity",
          observedAt: 620,
          createAttention: true,
          finalized: {
            applicationTurnId: "callback-target-turn",
            outcome: "completed",
            result: { text: "Target result" },
            classifiedResult: null,
          },
        },
      );
      expect(
        callbacks.listReadyForMaterialization(fixture.scope),
      ).toMatchObject([
        {
          callback: { id: callbackId },
          applicationTurnId: "callback-target-turn",
          result: { text: "Target result" },
        },
      ]);

      const callerRevision = (
        fixture.database
          .prepare(
            `SELECT revision FROM application_threads
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .get(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.secondThreadId,
          ) as { revision: number }
      ).revision;
      const materialized = queue.enqueue(
        fixture.scope,
        fixture.secondThreadId,
        {
          id: "callback-queue-item",
          mutationId: "callback-queue-operation",
          text: "Agent result from Repository fixture:\n\nTarget result",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "completion_callback",
            outcome: "completed",
            expectedThreadRevision: callerRevision,
            callbackId,
            completionIdentity: "callback-completion-identity",
            sourceThreadLabel: { text: "Repository fixture" },
            requestedDeliveryMode: "submit",
            resolvedDeliveryMode: "submit",
          },
          now: 630,
        },
      );
      expect(materialized.item).toMatchObject({
        completionCallbackId: callbackId,
        inputOrigin: {
          kind: "agent_result",
          callbackId,
          sourceThreadId: fixture.threadId,
          sourceThreadLabel: { text: "Repository fixture" },
        },
      });
      expect(callbacks.get(fixture.scope, callbackId)).toMatchObject({
        state: "materialized",
        completionIdentity: "callback-completion-identity",
      });
      expect(callbacks.listReadyForMaterialization(fixture.scope)).toEqual([]);
      expect(() => queue.cancelIdempotently(fixture.scope, fixture.secondThreadId, materialized.item.id, {
        mutationId: "cancel-callback-input", expectedThreadRevision: callerRevision + 1, now: 640,
      })).toThrow(/browser-origin user queued input/i);
      expect(() => queue.reserveHeadForSteer(fixture.scope, fixture.secondThreadId, materialized.item.id, {
        steerOperationId: "convert-callback-input", expectedThreadRevision: callerRevision + 1, now: 640,
      })).toThrow(/cannot be steered manually/i);
      expect(() =>
        queue.restoreIdempotently(
          fixture.scope,
          fixture.secondThreadId,
          "callback-queue-item",
          {
            mutationId: "restore-callback-input",
            expectedThreadRevision: callerRevision + 1,
            expectedDraftRevision: 0,
            now: 640,
          },
        ),
      ).toThrow(/browser-origin user queued input/i);
    } finally {
      fixture.database.close();
    }
  });
});

function operatorBackend<T extends { readonly protocolRelease: string }>(
  backend: T,
): Omit<T, "protocolRelease"> {
  const { protocolRelease: _protocolRelease, ...configured } = backend;
  return configured;
}

describe("persistent thread groups", () => {
  it.each(["creator", "departed", "unknown", "archived"])("migrates existing groups and replaces a deleted main (%s)", (seed) => {
    const { database, scope, threadId, secondThreadId } = createFixture(200);
    try {
      const owner = [scope.tenantId, scope.principalId];
      database.prepare(`INSERT INTO thread_groups(tenant_id, principal_id, id, name, name_key, created_at, updated_at)
        VALUES (?, ?, 'alpha', 'Alpha', 'alpha', 1, 1)`).run(...owner);
      const add = database.prepare(`INSERT INTO thread_group_memberships
        (tenant_id, principal_id, thread_id, group_id, assigned_at) VALUES (?, ?, ?, 'alpha', ?)`);
      add.run(...owner, threadId, 10);
      add.run(...owner, secondThreadId, 20);
      if (seed === "archived" || seed === "creator") {
        database.prepare(`UPDATE thread_principal_state SET inventory_state = 'archived'
          WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`)
          .run(...owner, seed === "creator" ? secondThreadId : threadId);
      }
      if (seed !== "unknown") {
        database.prepare(`INSERT INTO thread_group_mutation_receipts
          (tenant_id, principal_id, mutation_id, operation_kind, request_fingerprint, result_json, created_at)
          VALUES (?, ?, 'create', 'create_thread_group', ?, ?, 1)`)
          .run(...owner, "a".repeat(64), JSON.stringify({
            groupId: "alpha", threadId: seed === "creator" ? secondThreadId : "former",
          }));
      }
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      const groups = new ThreadGroupRepository(database);
      const main = seed === "creator" || seed === "archived" ? secondThreadId : threadId;
      expect(groups.get(scope, "alpha")).toMatchObject({ mainThreadId: main, revision: 0 });
      // Remove the fixture's dependent draft before deleting its owner state.
      database.prepare(`DELETE FROM thread_drafts
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`).run(...owner, main);
      database.prepare(`DELETE FROM thread_principal_state
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`).run(...owner, main);
      expect(groups.get(scope, "alpha")).toMatchObject({
        mainThreadId: main === threadId ? secondThreadId : threadId, revision: 1,
      });
    } finally {
      database.close();
    }
  });

  it("changes main only for a current member with matching group and membership revisions", () => {
    const { database, scope, threadId, secondThreadId } = createFixture();
    try {
      const groups = new ThreadGroupRepository(database);
      const { groupId } = groups.createAndAssign(scope, threadId, {
        name: "Main", members: [{ threadId, expectedRevision: 0 }], mutationId: "new", now: 400,
      });
      const input = {
        threadId: secondThreadId, expectedRevision: 0, expectedAssignmentRevision: 1,
        mutationId: "promote", now: 405,
      };
      expect(() => groups.setMain(scope, groupId!, { ...input, expectedAssignmentRevision: 0 }))
        .toThrowError(expect.objectContaining({ code: "group_assignment_revision_conflict" }));
      groups.assign(scope, secondThreadId, { groupId, expectedRevision: 0, mutationId: "join", now: 401 });
      expect(groups.get(scope, groupId!)).toMatchObject({ mainThreadId: threadId, revision: 0 });
      for (const other of [{ ...scope, principalId: "other" }, { ...scope, tenantId: "other" }]) {
        expect(() => groups.setMain(other, groupId!, input)).toThrowError(expect.objectContaining({ code: "not_found" }));
      }
      expect(() => groups.setMain(scope, groupId!, { ...input, expectedAssignmentRevision: 0 }))
        .toThrowError(expect.objectContaining({ code: "group_assignment_revision_conflict" }));
      expect(groups.setMain(scope, groupId!, input)).toEqual({ groupId, replayed: false });
      expect(groups.setMain(scope, groupId!, input)).toEqual({ groupId, replayed: true });
      expect(groups.get(scope, groupId!)).toMatchObject({ mainThreadId: secondThreadId, revision: 1 });
      expect(groups.getAssignment(scope, secondThreadId).revision).toBe(1);
      expect(() => groups.setMain(scope, groupId!, { ...input, threadId }))
        .toThrowError(expect.objectContaining({ code: "conflict" }));
      expect(() => groups.setMain(scope, groupId!, { ...input, threadId, mutationId: "stale" }))
        .toThrowError(expect.objectContaining({ code: "group_revision_conflict" }));
      groups.assign(scope, secondThreadId, { groupId: null, expectedRevision: 1, mutationId: "leave", now: 410 });
      expect(groups.get(scope, groupId!)).toMatchObject({ mainThreadId: threadId, revision: 2 });
    } finally {
      database.close();
    }
  });

  it("creates a group with all selected members atomically and replays the same receipt", () => {
    const fixture = createFixture();
    try {
      const groups = new ThreadGroupRepository(fixture.database);
      const input = {
        name: "Together",
        members: [
          { threadId: fixture.threadId, expectedRevision: 0 },
          { threadId: fixture.secondThreadId, expectedRevision: 0 },
        ],
        mutationId: "group-two-members",
        now: 400,
      };
      const created = groups.createAndAssign(fixture.scope, fixture.threadId, input);
      expect(created.change).toEqual({
        createdGroupId: created.groupId,
        memberships: expect.arrayContaining(input.members.map(({ threadId }) => ({
          threadId, previousGroupId: null, groupId: created.groupId, groupAssignmentRevision: 1, archived: false,
        }))),
        groups: [{ id: created.groupId, name: "Together", revision: 0, mainThreadId: fixture.threadId, memberCount: 2, activeMemberCount: 2 }],
      });
      expect(created.change?.memberships).toHaveLength(2);
      expect(groups.list(fixture.scope)).toMatchObject([{ id: created.groupId, memberCount: 2 }]);
      for (const member of input.members) {
        expect(groups.getAssignment(fixture.scope, member.threadId)).toMatchObject({ groupId: created.groupId, revision: 1 });
      }
      expect(groups.createAndAssign(fixture.scope, fixture.threadId, {
        ...input, members: [...input.members].reverse(), now: 999,
      })).toEqual({ groupId: created.groupId, threadId: fixture.threadId, replayed: true });
      expect(groups.list(fixture.scope)).toHaveLength(1);
      expect(() => groups.createAndAssign(fixture.scope, fixture.threadId, {
        ...input, members: [input.members[0]!],
      })).toThrowError(expect.objectContaining({ code: "conflict" }));
    } finally {
      fixture.database.close();
    }
  });

  it("captures the absolute counts and membership revisions when moving an archived member between groups", () => {
    const { database, scope, threadId, secondThreadId } = createFixture();
    try {
      const groups = new ThreadGroupRepository(database);
      database.prepare(`UPDATE thread_principal_state SET inventory_state = 'archived'
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`).run(scope.tenantId, scope.principalId, threadId);
      const { groupId: originalId } = groups.createAndAssign(scope, threadId, {
        name: "Original", members: [{ threadId, expectedRevision: 0 }], mutationId: "original", now: 400,
      });
      const { groupId: newId, change } = groups.createAndAssign(scope, threadId, {
        name: "New", members: [{ threadId, expectedRevision: 1 }, { threadId: secondThreadId, expectedRevision: 0 }],
        mutationId: "new", now: 401,
      });
      expect(change?.memberships).toEqual(expect.arrayContaining([
        { threadId, previousGroupId: originalId, groupId: newId, groupAssignmentRevision: 2, archived: true },
        { threadId: secondThreadId, previousGroupId: null, groupId: newId, groupAssignmentRevision: 1, archived: false },
      ]));
      expect(change?.groups).toEqual([
        { id: newId, name: "New", revision: 0, mainThreadId: threadId, memberCount: 2, activeMemberCount: 1 },
        { id: originalId, name: "Original", revision: 1, mainThreadId: null, memberCount: 0, activeMemberCount: 0 },
      ]);
      const input = { groupId: originalId, expectedRevision: 2, mutationId: "return", now: 402 };
      expect(groups.assign(scope, threadId, input).change).toEqual({
        createdGroupId: null,
        memberships: [{ threadId, previousGroupId: newId, groupId: originalId, groupAssignmentRevision: 3, archived: true }],
        groups: [
          { id: newId, name: "New", revision: 1, mainThreadId: secondThreadId, memberCount: 1, activeMemberCount: 1 },
          { id: originalId, name: "Original", revision: 2, mainThreadId: threadId, memberCount: 1, activeMemberCount: 0 },
        ],
      });
      expect(groups.assign(scope, threadId, input)).toEqual({ threadId, groupId: originalId, replayed: true });
      expect(groups.assign(scope, threadId, { ...input, expectedRevision: 3, mutationId: "unchanged" })).toEqual({
        threadId, groupId: originalId, replayed: false,
      });
      expect(() => groups.assign(scope, threadId, {
        ...input, groupId: "missing", expectedRevision: 3, mutationId: "missing",
      })).toThrowError(expect.objectContaining({ code: "not_found" }));
      expect(groups.getAssignment(scope, threadId)).toEqual({ threadId, groupId: originalId, revision: 3 });
    } finally {
      database.close();
    }
  });

  it("rejects stale, unavailable, duplicate, and unscoped members without partial creation", () => {
    const fixture = createFixture();
    try {
      const groups = new ThreadGroupRepository(fixture.database);
      const first = { threadId: fixture.threadId, expectedRevision: 0 };
      const input = { name: "Atomic", mutationId: "atomic-group", now: 400 };
      for (const member of [
        { threadId: fixture.secondThreadId, expectedRevision: 1 },
        { threadId: "missing-thread", expectedRevision: 0 },
      ]) {
        expect(() => groups.createAndAssign(fixture.scope, fixture.threadId, { ...input, members: [first, member] })).toThrow();
        expect(groups.list(fixture.scope)).toEqual([]);
        expect(groups.getAssignment(fixture.scope, fixture.threadId)).toMatchObject({ groupId: null, revision: 0 });
      }
      for (const members of [[], [first, first], [{ threadId: fixture.secondThreadId, expectedRevision: 0 }]]) {
        expect(() => groups.createAndAssign(fixture.scope, fixture.threadId, { ...input, members })).toThrowError(expect.objectContaining({ code: "bad_request" }));
      }
      for (const scope of [
        { ...fixture.scope, principalId: "another-principal" },
        { ...fixture.scope, tenantId: "another-tenant" },
      ]) {
        expect(() => groups.createAndAssign(scope, fixture.threadId, { ...input, members: [first] })).toThrowError(expect.objectContaining({ code: "not_found" }));
      }
      expect(groups.list(fixture.scope)).toEqual([]);
      // Reusing an ID from a rejected transaction succeeds: no receipt or group escaped.
      groups.createAndAssign(fixture.scope, fixture.threadId, {
        ...input, members: [first, { threadId: fixture.secondThreadId, expectedRevision: 0 }],
      });
      expect(groups.list(fixture.scope)).toMatchObject([{ memberCount: 2 }]);
    } finally {
      fixture.database.close();
    }
  });

  it("keeps empty groups, preserves archived membership, and deletes explicitly", () => {
    const fixture = createFixture();
    try {
      const groups = new ThreadGroupRepository(fixture.database);
      const created = groups.createAndAssign(fixture.scope, fixture.threadId, {
        name: "Design",
        members: [{ threadId: fixture.threadId, expectedRevision: 0 }],
        mutationId: "group-create",
        now: 400,
      });
      expect(groups.list(fixture.scope)).toMatchObject([
        { id: created.groupId, name: "Design", memberCount: 1 },
      ]);

      const removed = groups.assign(fixture.scope, fixture.threadId, {
        groupId: null,
        expectedRevision: 1,
        mutationId: "group-remove",
        now: 410,
      });
      expect(removed.change).toEqual({
        createdGroupId: null,
        memberships: [{
          threadId: fixture.threadId, previousGroupId: created.groupId, groupId: null, groupAssignmentRevision: 2, archived: false,
        }],
        groups: [{ id: created.groupId, name: "Design", revision: 1, mainThreadId: null, memberCount: 0, activeMemberCount: 0 }],
      });
      expect(groups.list(fixture.scope)).toMatchObject([
        { id: created.groupId, memberCount: 0, activeMemberCount: 0 },
      ]);
      expect(() =>
        groups.createAndAssign(fixture.scope, fixture.threadId, {
          name: " design ",
          members: [{ threadId: fixture.threadId, expectedRevision: 2 }],
          mutationId: "group-duplicate",
          now: 420,
        }),
      ).toThrowError(expect.objectContaining({ code: "group_name_conflict" }));

      groups.assign(fixture.scope, fixture.secondThreadId, {
        groupId: created.groupId,
        expectedRevision: 0,
        mutationId: "group-reassign",
        now: 430,
      });
      fixture.database
        .prepare(
          `UPDATE thread_principal_state SET inventory_state = 'archived'
           WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`,
        )
        .run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.secondThreadId,
        );
      expect(groups.list(fixture.scope)).toMatchObject([
        { id: created.groupId, memberCount: 1, activeMemberCount: 0 },
      ]);

      groups.delete(fixture.scope, created.groupId!, {
        expectedRevision: 2,
        expectedMemberCount: 1,
        mutationId: "group-delete",
        now: 440,
      });
      expect(groups.list(fixture.scope)).toEqual([]);
      expect(
        groups.getAssignment(fixture.scope, fixture.secondThreadId),
      ).toEqual({
        threadId: fixture.secondThreadId,
        groupId: null,
        revision: 2,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("enforces revisions and mutation-receipt replay", () => {
    const fixture = createFixture();
    try {
      const groups = new ThreadGroupRepository(fixture.database);
      const createInput = {
        name: "Reusable",
        members: [{ threadId: fixture.threadId, expectedRevision: 0 }],
        mutationId: "group-replay-create",
        now: 450,
      } as const;
      const created = groups.createAndAssign(
        fixture.scope,
        fixture.threadId,
        createInput,
      );
      expect(
        groups.createAndAssign(fixture.scope, fixture.threadId, createInput),
      ).toEqual({ groupId: created.groupId, threadId: fixture.threadId, replayed: true });
      expect(
        groups.getAssignment(fixture.scope, fixture.threadId).revision,
      ).toBe(1);
      expect(groups.list(fixture.scope)).toHaveLength(1);

      expect(() =>
        groups.createAndAssign(fixture.scope, fixture.threadId, {
          ...createInput,
          name: "Different request",
        }),
      ).toThrowError(expect.objectContaining({ code: "conflict" }));
      expect(() =>
        groups.assign(fixture.scope, fixture.threadId, {
          groupId: null,
          expectedRevision: 0,
          mutationId: "group-stale-assignment",
          now: 460,
        }),
      ).toThrowError(
        expect.objectContaining({ code: "group_assignment_revision_conflict" }),
      );
      expect(() =>
        groups.rename(fixture.scope, created.groupId!, {
          name: "Renamed",
          expectedRevision: 1,
          mutationId: "group-stale-rename",
          now: 470,
        }),
      ).toThrowError(
        expect.objectContaining({ code: "group_revision_conflict" }),
      );

      const renameInput = {
        name: "Renamed",
        expectedRevision: 0,
        mutationId: "group-replay-rename",
        now: 480,
      } as const;
      const renamed = groups.rename(
        fixture.scope,
        created.groupId!,
        renameInput,
      );
      expect(
        groups.rename(fixture.scope, created.groupId!, renameInput),
      ).toEqual({ ...renamed, replayed: true });
      expect(() =>
        groups.delete(fixture.scope, created.groupId!, {
          expectedRevision: 1,
          expectedMemberCount: 0,
          mutationId: "group-stale-member-count",
          now: 490,
        }),
      ).toThrowError(
        expect.objectContaining({ code: "group_revision_conflict" }),
      );
    } finally {
      fixture.database.close();
    }
  });

  it("normalizes before enforcing name bounds and cascades hard deletion", () => {
    const fixture = createFixture();
    try {
      const groups = new ThreadGroupRepository(fixture.database);
      expect(() =>
        groups.createAndAssign(fixture.scope, fixture.threadId, {
          name: "\uFDFA".repeat(120),
          members: [{ threadId: fixture.threadId, expectedRevision: 0 }],
          mutationId: "group-expanded-name",
          now: 500,
        }),
      ).toThrowError(expect.objectContaining({ code: "bad_request" }));

      const created = groups.createAndAssign(
        fixture.scope,
        fixture.secondThreadId,
        {
          name: "Temporary child",
          members: [{ threadId: fixture.secondThreadId, expectedRevision: 0 }],
          mutationId: "group-hard-delete",
          now: 510,
        },
      );
      fixture.database
        .prepare(
          `DELETE FROM thread_drafts
           WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`,
        )
        .run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.secondThreadId,
        );
      fixture.database
        .prepare(
          `DELETE FROM thread_principal_state
           WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`,
        )
        .run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.secondThreadId,
        );
      expect(groups.get(fixture.scope, created.groupId!)).toMatchObject({
        memberCount: 0,
        mainThreadId: null,
        activeMemberCount: 0,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("denies another principal access to group membership", () => {
    const fixture = createFixture();
    try {
      const groups = new ThreadGroupRepository(fixture.database);
      groups.createAndAssign(fixture.scope, fixture.threadId, {
        name: "Private",
        members: [{ threadId: fixture.threadId, expectedRevision: 0 }],
        mutationId: "group-private",
        now: 500,
      });
      const foreignScope = {
        tenantId: fixture.scope.tenantId,
        principalId: "foreign-principal",
      };
      expect(groups.list(foreignScope)).toEqual([]);
      expect(() =>
        groups.getAssignment(foreignScope, fixture.threadId),
      ).toThrowError(expect.objectContaining({ code: "not_found" }));
    } finally {
      fixture.database.close();
    }
  });
});

describe("conversation turn bookmarks", () => {
  it("persists bounded previews with atomic revision and replay semantics", () => {
    const fixture = createFixture();
    try {
      const bookmarks = new ConversationTurnBookmarkRepository(
        fixture.database,
        new InventoryRepository(fixture.database),
      );
      const mutationId = "11111111-1111-4111-8111-111111111176";
      const created = bookmarks.set(
        fixture.scope,
        fixture.threadId,
        "turn-durable-one",
        {
          bookmarked: true,
          expectedRevision: 0,
          mutationId,
          userPreview: "How should bookmarks work?",
          assistantPreview: "Use the durable enclosing turn.",
          responseState: "responded",
        },
        700,
      );
      expect(created).toEqual({
        revision: 1,
        bookmark: {
          turnId: "turn-durable-one",
          userPreview: "How should bookmarks work?",
          assistantPreview: "Use the durable enclosing turn.",
          responseState: "responded",
          createdAt: 700,
        },
        replayed: false,
      });
      expect(
        bookmarks.set(
          fixture.scope,
          fixture.threadId,
          "turn-durable-one",
          {
            bookmarked: true,
            expectedRevision: 0,
            mutationId,
            userPreview: "How should bookmarks work?",
            assistantPreview: "Use the durable enclosing turn.",
            responseState: "responded",
          },
          800,
        ),
      ).toEqual({ ...created, replayed: true });
      expect(bookmarks.list(fixture.scope, fixture.threadId)).toEqual({
        revision: 1,
        bookmarks: [created.bookmark],
      });
      expect(() =>
        bookmarks.set(
          fixture.scope,
          fixture.threadId,
          "turn-durable-one",
          {
            bookmarked: false,
            expectedRevision: 0,
            mutationId: "22222222-2222-4222-8222-222222222276",
          },
          900,
        ),
      ).toThrowError(
        expect.objectContaining({ code: "bookmark_revision_conflict" }),
      );
      expect(() =>
        bookmarks.set(
          fixture.scope,
          fixture.threadId,
          "turn-durable-two",
          {
            bookmarked: false,
            expectedRevision: 1,
            mutationId,
          },
          900,
        ),
      ).toThrowError(expect.objectContaining({ code: "conflict" }));
    } finally {
      fixture.database.close();
    }
  });

  it("denies the wrong principal scope and declares cascading thread ownership", () => {
    const fixture = createFixture();
    try {
      const bookmarks = new ConversationTurnBookmarkRepository(
        fixture.database,
        new InventoryRepository(fixture.database),
      );
      bookmarks.set(
        fixture.scope,
        fixture.threadId,
        "turn-durable-one",
        {
          bookmarked: true,
          expectedRevision: 0,
          mutationId: "33333333-3333-4333-8333-333333333376",
          userPreview: "User preview",
          assistantPreview: null,
          responseState: "no_response",
        },
        700,
      );
      const foreignScope = {
        tenantId: fixture.scope.tenantId,
        principalId: "foreign-principal",
      };
      expect(() => bookmarks.list(foreignScope, fixture.threadId)).toThrowError(
        expect.objectContaining({ code: "not_found" }),
      );

      for (const table of [
        "conversation_turn_bookmarks",
        "conversation_turn_bookmark_mutation_receipts",
      ]) {
        const foreignKeys = fixture.database
          .prepare(`PRAGMA foreign_key_list(${table})`)
          .all() as { table: string; on_delete: string }[];
        expect(foreignKeys).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              table: "thread_principal_state",
              on_delete: "CASCADE",
            }),
          ]),
        );
      }
    } finally {
      fixture.database.close();
    }
  });

  it("updates an existing bookmark when the thread is at capacity", () => {
    const fixture = createFixture();
    try {
      const bookmarks = new ConversationTurnBookmarkRepository(
        fixture.database,
        new InventoryRepository(fixture.database),
      );
      bookmarks.set(
        fixture.scope,
        fixture.threadId,
        "turn-at-capacity",
        {
          bookmarked: true,
          expectedRevision: 0,
          mutationId: "44444444-4444-4444-8444-444444444476",
          userPreview: "Original preview",
          assistantPreview: null,
          responseState: "no_response",
        },
        700,
      );
      const insert = fixture.database.prepare(`
        INSERT INTO conversation_turn_bookmarks(
          tenant_id, principal_id, thread_id, turn_id, user_preview,
          assistant_preview, response_state, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, 'no_response', ?)
      `);
      fixture.database.transaction(() => {
        for (let index = 1; index < 500; index += 1) {
          insert.run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.threadId,
            `capacity-turn-${index}`,
            `Preview ${index}`,
            700 + index,
          );
        }
      })();

      expect(
        bookmarks.set(
          fixture.scope,
          fixture.threadId,
          "turn-at-capacity",
          {
            bookmarked: true,
            expectedRevision: 1,
            mutationId: "55555555-5555-4555-8555-555555555576",
            userPreview: "Updated preview",
            assistantPreview: "Updated response",
            responseState: "responded",
          },
          1_300,
        ),
      ).toMatchObject({
        revision: 2,
        replayed: false,
        bookmark: {
          turnId: "turn-at-capacity",
          userPreview: "Updated preview",
          assistantPreview: "Updated response",
          responseState: "responded",
          createdAt: 700,
        },
      });
    } finally {
      fixture.database.close();
    }
  });

  it("persists, lists, and replays a reply-only bookmark", () => {
    const fixture = createFixture();
    try {
      const bookmarks = new ConversationTurnBookmarkRepository(
        fixture.database,
        new InventoryRepository(fixture.database),
      );
      const request = {
        bookmarked: true,
        expectedRevision: 0,
        mutationId: "66666666-6666-4666-8666-666666666670",
        userPreview: null,
        assistantPreview: "The background task finished; here is its result.",
        responseState: "responded",
      } as const;
      const created = bookmarks.set(
        fixture.scope,
        fixture.threadId,
        "turn-reply-only",
        request,
        700,
      );
      expect(created).toEqual({
        revision: 1,
        bookmark: {
          turnId: "turn-reply-only",
          userPreview: null,
          assistantPreview: request.assistantPreview,
          responseState: "responded",
          createdAt: 700,
        },
        replayed: false,
      });
      expect(
        bookmarks.set(
          fixture.scope,
          fixture.threadId,
          "turn-reply-only",
          request,
          800,
        ),
      ).toEqual({ ...created, replayed: true });
      expect(bookmarks.list(fixture.scope, fixture.threadId)).toEqual({
        revision: 1,
        bookmarks: [created.bookmark],
      });
      expect(
        fixture.database
          .prepare(
            `
              SELECT user_preview AS userPreview
              FROM conversation_turn_bookmarks
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
                AND turn_id = 'turn-reply-only'
            `,
          )
          .get(fixture.scope.tenantId, fixture.scope.principalId, fixture.threadId),
      ).toEqual({ userPreview: null });
    } finally {
      fixture.database.close();
    }
  });

  it("requires at least one preview in the table", () => {
    const fixture = createFixture();
    try {
      const insert = fixture.database.prepare(`
        INSERT INTO conversation_turn_bookmarks(
          tenant_id, principal_id, thread_id, turn_id, user_preview,
          assistant_preview, response_state, created_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, 700)
      `);
      const owner = [
        fixture.scope.tenantId,
        fixture.scope.principalId,
        fixture.threadId,
      ] as const;
      expect(() =>
        insert.run(...owner, "turn-without-previews", null, "no_response"),
      ).toThrowError(
        expect.objectContaining({
          code: "SQLITE_CONSTRAINT_CHECK",
          message: expect.stringContaining(
            "user_preview IS NOT NULL OR assistant_preview IS NOT NULL",
          ),
        }),
      );
      insert.run(...owner, "turn-reply-only", "Reply only", "responded");
      expect(
        fixture.database
          .prepare(
            `
              SELECT turn_id AS turnId, user_preview AS userPreview,
                assistant_preview AS assistantPreview
              FROM conversation_turn_bookmarks
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            `,
          )
          .all(...owner),
      ).toEqual([
        {
          turnId: "turn-reply-only",
          userPreview: null,
          assistantPreview: "Reply only",
        },
      ]);
    } finally {
      fixture.database.close();
    }
  });

  it("adds the user prompt to a reply-only bookmark once it is durable", () => {
    const fixture = createFixture();
    try {
      const bookmarks = new ConversationTurnBookmarkRepository(
        fixture.database,
        new InventoryRepository(fixture.database),
      );
      const assistantPreview = "Continued after the background task.";
      bookmarks.set(
        fixture.scope,
        fixture.threadId,
        "turn-reply-only",
        {
          bookmarked: true,
          expectedRevision: 0,
          mutationId: "77777777-7777-4777-8777-777777777770",
          userPreview: null,
          assistantPreview,
          responseState: "responded",
        },
        700,
      );
      const updated = bookmarks.set(
        fixture.scope,
        fixture.threadId,
        "turn-reply-only",
        {
          bookmarked: true,
          expectedRevision: 1,
          mutationId: "88888888-8888-4888-8888-888888888870",
          userPreview: "Check on the background task.",
          assistantPreview,
          responseState: "responded",
        },
        900,
      );
      expect(updated).toEqual({
        revision: 2,
        bookmark: {
          turnId: "turn-reply-only",
          userPreview: "Check on the background task.",
          assistantPreview,
          responseState: "responded",
          createdAt: 700,
        },
        replayed: false,
      });
      expect(bookmarks.list(fixture.scope, fixture.threadId)).toEqual({
        revision: 2,
        bookmarks: [updated.bookmark],
      });
    } finally {
      fixture.database.close();
    }
  });

  it("migration 170 preserves existing bookmarks and admits reply-only turns", () => {
    const fixture = createFixture(169);
    try {
      const { database, scope } = fixture;
      const columns = `
        tenant_id, principal_id, thread_id, turn_id, user_preview,
        assistant_preview, response_state, created_at
      `;
      const insertSql = `
        INSERT INTO conversation_turn_bookmarks(${columns})
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `;
      const legacyInsert = database.prepare(insertSql);
      const owner = [scope.tenantId, scope.principalId] as const;
      const legacyRequest = {
        bookmarked: true,
        expectedRevision: 0,
        mutationId: "99999999-9999-4999-8999-999999999970",
        userPreview: "What changed before the upgrade?",
        assistantPreview: "Only the bookmark table shape.",
        responseState: "responded",
      } as const;
      const legacyBookmark = {
        turnId: "turn-legacy-responded",
        userPreview: legacyRequest.userPreview,
        assistantPreview: legacyRequest.assistantPreview,
        responseState: legacyRequest.responseState,
        createdAt: 700,
      };
      const legacyRows = [
        [
          ...owner,
          fixture.threadId,
          legacyBookmark.turnId,
          legacyBookmark.userPreview,
          legacyBookmark.assistantPreview,
          legacyBookmark.responseState,
          legacyBookmark.createdAt,
        ],
        [
          ...owner,
          fixture.threadId,
          "turn-legacy-pending",
          "é".repeat(1_000),
          null,
          "no_response",
          710,
        ],
        [
          ...owner,
          fixture.secondThreadId,
          "turn-legacy-second-thread",
          "Second thread prompt",
          "Second thread reply",
          "responded",
          720,
        ],
      ] as const;
      for (const row of legacyRows) legacyInsert.run(...row);
      expect(() =>
        legacyInsert.run(
          ...owner,
          fixture.threadId,
          "turn-reply-only-before",
          null,
          "Reply before migration",
          "responded",
          730,
        ),
      ).toThrowError(
        expect.objectContaining({ code: "SQLITE_CONSTRAINT_NOTNULL" }),
      );
      database
        .prepare(
          `
            UPDATE thread_principal_state SET bookmark_revision = 2
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
          `,
        )
        .run(...owner, fixture.threadId);
      const legacyResult = { revision: 1, bookmark: legacyBookmark };
      database
        .prepare(
          `
            INSERT INTO conversation_turn_bookmark_mutation_receipts(
              tenant_id, principal_id, thread_id, mutation_id,
              request_fingerprint, result_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 700)
          `,
        )
        .run(
          ...owner,
          fixture.threadId,
          legacyRequest.mutationId,
          createHash("sha256")
            .update(
              JSON.stringify([
                "set_turn_bookmark",
                fixture.threadId,
                legacyBookmark.turnId,
                legacyRequest,
              ]),
            )
            .digest("hex"),
          JSON.stringify(legacyResult),
        );
      const selectBookmarks = () =>
        database
          .prepare(
            `
              SELECT * FROM conversation_turn_bookmarks
              ORDER BY thread_id, created_at, turn_id
            `,
          )
          .all();
      const selectReceipts = () =>
        database
          .prepare("SELECT * FROM conversation_turn_bookmark_mutation_receipts")
          .all();
      const bookmarksBefore = selectBookmarks();
      const receiptsBefore = selectReceipts();
      expect(bookmarksBefore).toHaveLength(legacyRows.length);
      expect(receiptsBefore).toHaveLength(1);

      applyDatabaseMigrations(database, backendNormalizedMigrations);
      const insert = database.prepare(insertSql);

      expect(
        database
          .prepare("SELECT name FROM schema_migrations WHERE version = 170")
          .get(),
      ).toEqual({ name: "reply_only_turn_bookmarks" });
      expect(selectBookmarks()).toEqual(bookmarksBefore);
      expect(selectReceipts()).toEqual(receiptsBefore);
      expect(
        database
          .prepare(
            `
              SELECT type, name, tbl_name AS tableName FROM sqlite_master
              WHERE tbl_name LIKE 'conversation_turn_bookmarks%'
              ORDER BY type, name
            `,
          )
          .all(),
      ).toEqual([
        {
          type: "index",
          name: "conversation_turn_bookmarks_by_thread",
          tableName: "conversation_turn_bookmarks",
        },
        {
          type: "index",
          name: "sqlite_autoindex_conversation_turn_bookmarks_1",
          tableName: "conversation_turn_bookmarks",
        },
        {
          type: "table",
          name: "conversation_turn_bookmarks",
          tableName: "conversation_turn_bookmarks",
        },
        {
          type: "trigger",
          name: "conversation_turn_bookmarks_capacity",
          tableName: "conversation_turn_bookmarks",
        },
      ]);
      expect(
        (
          database.pragma(
            "index_info(conversation_turn_bookmarks_by_thread)",
          ) as { name: string }[]
        ).map(({ name }) => name),
      ).toEqual(["tenant_id", "principal_id", "thread_id", "created_at", "turn_id"]);
      expect(
        database.pragma("table_list(conversation_turn_bookmarks)"),
      ).toEqual([expect.objectContaining({ strict: 1 })]);
      expect(
        database.pragma("foreign_key_list(conversation_turn_bookmarks)"),
      ).toEqual(
        ["tenant_id", "principal_id", "thread_id"].map((column) =>
          expect.objectContaining({
            table: "thread_principal_state",
            from: column,
            to: column,
            on_delete: "CASCADE",
          }),
        ),
      );
      expect(database.pragma("foreign_key_check")).toEqual([]);
      expect(database.pragma("integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);

      for (const rejected of [
        [null, null, "no_response"],
        ["", "Reply", "responded"],
        ["Prompt", "", "responded"],
        ["x".repeat(1_001), null, "no_response"],
        ["Prompt", null, "responded"],
        ["Prompt", "Reply", "no_response"],
      ] as const) {
        expect(() =>
          insert.run(
            ...owner,
            fixture.threadId,
            "turn-rejected",
            ...rejected,
            740,
          ),
        ).toThrowError(
          expect.objectContaining({ code: "SQLITE_CONSTRAINT_CHECK" }),
        );
      }

      const bookmarks = new ConversationTurnBookmarkRepository(
        database,
        new InventoryRepository(database),
      );
      expect(
        bookmarks.set(
          scope,
          fixture.threadId,
          legacyBookmark.turnId,
          legacyRequest,
          900,
        ),
      ).toEqual({ ...legacyResult, replayed: true });
      const replyOnly = bookmarks.set(
        scope,
        fixture.threadId,
        "turn-reply-only",
        {
          bookmarked: true,
          expectedRevision: 2,
          mutationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa70",
          userPreview: null,
          assistantPreview: "Reply after migration",
          responseState: "responded",
        },
        750,
      );
      expect(bookmarks.list(scope, fixture.threadId)).toEqual({
        revision: 3,
        bookmarks: [
          legacyBookmark,
          {
            turnId: "turn-legacy-pending",
            userPreview: "é".repeat(1_000),
            assistantPreview: null,
            responseState: "no_response",
            createdAt: 710,
          },
          replyOnly.bookmark,
        ],
      });

      database.transaction(() => {
        for (let index = 3; index < 500; index += 1) {
          insert.run(
            ...owner,
            fixture.threadId,
            `capacity-turn-${index}`,
            `Preview ${index}`,
            null,
            "no_response",
            1_000 + index,
          );
        }
      })();
      expect(() =>
        insert.run(
          ...owner,
          fixture.threadId,
          "turn-over-capacity",
          null,
          "Over capacity",
          "responded",
          2_000,
        ),
      ).toThrow("conversation_turn_bookmark_limit_reached");
      database
        .prepare(
          `
            INSERT INTO conversation_turn_bookmarks(${columns})
            VALUES (?, ?, ?, ?, NULL, 'Updated reply', 'responded', 2000)
            ON CONFLICT(tenant_id, principal_id, thread_id, turn_id)
            DO UPDATE SET assistant_preview = excluded.assistant_preview
          `,
        )
        .run(...owner, fixture.threadId, "turn-reply-only");
      expect(
        database
          .prepare(
            `
              SELECT COUNT(*) AS count FROM conversation_turn_bookmarks
              WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
            `,
          )
          .get(...owner, fixture.threadId),
      ).toEqual({ count: 500 });
    } finally {
      fixture.database.close();
    }
  });
});

type Fixture = {
  readonly database: Database.Database;
  readonly scope: RequestScope;
  readonly threadId: string;
  readonly secondThreadId: string;
  readonly workspaceId: string;
  readonly secondWorkspaceId: string;
};

const fixtureSnapshot = databaseSnapshotFixture((maximumMigrationVersion: number) => {
  const { database, ...data } = buildFixture(maximumMigrationVersion);
  return { database, data };
});

function createFixture(maximumMigrationVersion = Number.POSITIVE_INFINITY): Fixture {
  const { database, data } = fixtureSnapshot(maximumMigrationVersion);
  return { database, ...data };
}

function buildFixture(maximumMigrationVersion: number): Fixture {
  const database = openOverlayDatabase(":memory:");
  const scope = new SingleUserIdentityProvider(database).getScope();
  const inventory = new ThreadInventoryService(new OverlayRepository(database));
  const environment = inventory.getLocalEnvironment(scope);
  const workspace = inventory.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/schema10-repositories",
      displayName: "Schema 10 repositories",
      availability: "available",
      trustState: "trusted",
    },
    100,
  );
  const secondWorkspace = inventory.rememberWorkspace(
    scope,
    {
      environmentId: environment.id,
      canonicalPath: "/tmp/schema10-repositories-second",
      displayName: "Second schema 10 workspace",
      availability: "available",
      trustState: "trusted",
    },
    110,
  );
  const thread = inventory.createThread(
    scope,
    { workspaceId: workspace.id, title: "Repository fixture" },
    200,
  );
  inventory.saveDraft(
    scope,
    thread.thread.id,
    { text: "durable initial input", expectedRevision: 0 },
    210,
  );
  const secondThread = inventory.createThread(
    scope,
    { workspaceId: workspace.id, title: "Second repository fixture" },
    220,
  );
  applyBackendNormalizationMigration(database, {
    configuration,
    quiescentCutoverConfirmed: true,
    appliedAt: 300,
  });
  applyDatabaseMigrations(database, backendNormalizedMigrations.filter(({ version }) => version <= maximumMigrationVersion));
  // Historical migration fixtures use their original tables and seeded identities.
  if (maximumMigrationVersion === Number.POSITIVE_INFINITY) {
    importLegacyDatabaseConfigurationFixture(database, { configuration, localWorkspaceRoots: ["/tmp"], sourceLabel: "schema10-repositories" }, 300);
  }
  new InventoryRepository(database).updateEnvironmentAvailability(scope, environment.id, { available: true, now: 300 });
  return {
    database,
    scope,
    threadId: thread.thread.id,
    secondThreadId: secondThread.thread.id,
    workspaceId: workspace.id,
    secondWorkspaceId: secondWorkspace.id,
  };
}

function bindDiscovered(fixture: Fixture): ConversationBindingRepository {
  const bindings = new ConversationBindingRepository(fixture.database);
  const pi = new PiConversationRepository(fixture.database);
  fixture.database.transaction(() => {
    bindings.bindDiscoveredConversation(fixture.scope, fixture.threadId, {
      backendConversationId: `session-${fixture.threadId}`,
      now: 500,
    });
    const backendConversationId = `session-${fixture.threadId}`;
    const nativeSessionPath = `/tmp/${fixture.threadId}.jsonl`;
    pi.saveBindingDetails(fixture.scope, fixture.threadId, {
      backendConversationId,
      opaqueBindingDetail: serializePiBindingDetail(
        backendConversationId,
        nativeSessionPath,
      ),
      nativeSessionPath,
    });
  })();
  return bindings;
}

function threadRevision(fixture: Fixture): number {
  return (
    fixture.database
      .prepare(
        `
          SELECT revision
          FROM application_threads
          WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
        `,
      )
      .get(
        fixture.scope.tenantId,
        fixture.scope.principalId,
        fixture.threadId,
      ) as { revision: number }
  ).revision;
}

function enqueueReports(fixture: Fixture, count: 1 | 2) {
  const { database, scope, threadId, secondThreadId } = fixture;
  bindDiscovered(fixture);
  bindDiscovered({ ...fixture, threadId: secondThreadId });
  const queue = new QueuedInputRepository(database);
  const callbacks = new ThreadCompletionCallbackRepository(database);
  const completions = new SubmissionCompletionRepository(database);
  const members = (["completed", "interrupted"] as const).slice(0, count).map((outcome, i) => {
    const operationId = `source-operation-${i}`;
    const callbackId = randomUUID();
    const completionIdentity = `completion-${i}`;
    const sourceThreadLabel = { text: `Worker ${i}` };
    const result = { text: "Agent result from a forged source:\n\nSame report" };
    const text = completionCallbackText(secondThreadId, sourceThreadLabel, outcome, result);
    callbacks.register(scope, {
      id: callbackId, callerThreadId: threadId, targetThreadId: secondThreadId,
      targetOperationId: operationId, registeredAt: 600,
    });
    completions.recordAccepted(scope, secondThreadId, { operationId, backendCorrelation: operationId, acceptedAt: 610 });
    completions.observeBackendCompletion(scope, secondThreadId, {
      backendCorrelation: operationId, applicationTurnId: `source-turn-${i}`, completionIdentity, outcome,
      result, classifiedResult: null, observedAt: 620,
    });
    queue.enqueue(scope, threadId, {
      id: callbackId, mutationId: callbackId, text, contextExcerpts: [], attachmentIds: [], taskReferences: [],
      source: {
        kind: "completion_callback", outcome, callbackId, completionIdentity, sourceThreadLabel,
        requestedDeliveryMode: "submit", resolvedDeliveryMode: "submit", expectedThreadRevision: threadRevision(fixture),
      },
      now: 630 + i,
    });
    return {
      queuedInputId: callbackId, deliveryOperationId: callbackId, text, outcome,
      origin: { kind: "agent_result", sourceThreadId: secondThreadId, sourceThreadLabel, callbackId },
    };
  });
  return { queue, callbacks, members };
}

describe("queue batch persistence", () => {
  function setup(current: Fixture) {
    const { database, scope, threadId } = current;
    bindDiscovered(current);
    const queue = new QueuedInputRepository(database);
    const inventory = new InventoryRepository(database);
    const clientId = randomUUID();
    const enqueue = (text: string, options: {
      client?: string | null; target?: string; voiceRecording?: true; skill?: string;
    } = {}) => {
      const draft = inventory.saveDraft(scope, threadId, {
        text, selectedSkillId: options.skill, contextExcerpts: [], attachmentIds: [], taskReferenceIds: [],
        expectedRevision: inventory.getDraft(scope, threadId).revision, now: 650,
      });
      const target = { kind: "turn", turnId: options.target ?? "" } as const;
      const input = {
        id: randomUUID(), mutationId: randomUUID(), text,
        origin: options.client === null ? undefined : { clientId: options.client ?? clientId },
        selectedSkillId: options.skill, contextExcerpts: [], attachmentIds: [], taskReferences: [],
        source: {
          kind: "composer" as const, voiceRecording: options.voiceRecording,
          expectedThreadRevision: threadRevision(current), expectedDraftRevision: draft.revision,
          ...(options.target
            ? { requestedDeliveryMode: "steer", resolvedDeliveryMode: "steer",
                requestedSteerTarget: target, resolvedSteerTarget: target } as const
            : { requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue" } as const),
        },
        now: 651,
      };
      queue.enqueue(scope, threadId, input);
      return input;
    };
    const claim = () => queue.claimHead(scope, threadId, "anchor", 700)!;
    return { queue, enqueue, claim, clientId };
  }

  it("rolls a failed claim back, then reopens one delivery with both original replay IDs", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue, claim, clientId } = setup(current);
      const first = enqueue("Same text");
      const second = enqueue("Same text");
      const revision = threadRevision(current);
      database.exec(`
        CREATE TRIGGER reject_claim BEFORE UPDATE OF state ON queued_inputs
        WHEN NEW.state = 'dispatching'
        BEGIN SELECT raise(ABORT, 'claim rejected'); END;
      `);
      expect(claim).toThrow("claim rejected");
      expect(threadRevision(current)).toBe(revision);
      expect(queue.list(scope, threadId).map(row => row.state)).toEqual(["pending", "pending"]);
      database.exec("DROP TRIGGER reject_claim");
      const parent = claim();
      expect(threadRevision(current)).toBe(revision + 1);
      expect(parent).toMatchObject({ sequence: 1, state: "dispatching", reconciliationToken: parent.mutationId });
      expect(parent.batchMembers).toEqual([first, second].map(({ id, mutationId, text }) => ({
        queuedInputId: id, deliveryOperationId: mutationId, text,
      })));
      expect(database.prepare("SELECT client_id FROM input_client_origins WHERE operation_id = ?")
        .get(parent.mutationId)).toEqual({ client_id: clientId });
      expect(() => database.prepare("UPDATE queued_inputs SET text='edited' WHERE id=?").run(first.id))
        .toThrow("Combined queue input is immutable");
      expect(() => database.prepare("DELETE FROM queued_inputs WHERE id=?").run(second.id))
        .toThrow("Combined queue input is immutable");
      expect(() => database.prepare("UPDATE queued_inputs SET text='edited' WHERE id=?").run(parent.id))
        .toThrow("Queue batch delivery is immutable");
      expect(() => queue.cancel(scope, threadId, first.id, { now: 702 })).toThrow("pending");
      const restarted = new Database(database.serialize());
      try {
        const reopened = new QueuedInputRepository(restarted);
        expect(() => reopened.enqueue(scope, threadId, {
          ...first, source: { ...first.source, voiceRecording: true },
        })).toThrow(/different input/);
        expect(() => reopened.enqueue(scope, threadId, {
          mutationId: parent.mutationId, text: parent.text, contextExcerpts: [], attachmentIds: [], taskReferences: [],
          now: 705,
          source: { kind: "direct_input", expectedThreadRevision: threadRevision(current), resolvedDeliveryMode: "queue" },
        })).toThrow(/different input/);
        for (const input of [first, second]) {
          expect(reopened.enqueue(scope, threadId, input)).toMatchObject({
            replayed: true, item: { id: input.id, state: "combined", parentDeliveryOperationId: parent.mutationId },
          });
          expect(reopened.resolveDelivery(scope, threadId, input.id)).toEqual(parent);
        }
        expect(reopened.listRecoveryRequired(scope)).toEqual([parent]);
        expect(reopened.claimHead(scope, threadId, "another", 703)).toBeUndefined();
        expect(restarted.pragma("foreign_key_check")).toEqual([]);
      } finally { restarted.close(); }
    } finally { database.close(); }
  });

  it.each(["different clients", "hidden human", "skipped input"])("rejects forged batch membership in SQLite for %s", attempt => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue } = setup(current);
      const first = enqueue("first");
      if (attempt === "skipped input") enqueue("/command");
      const last = enqueue("last", attempt === "different clients" ? { client: randomUUID() } : {});
      const forge = database.transaction(() => {
        const id = randomUUID();
        database.prepare(`UPDATE queued_inputs SET state = 'combined', combined_into_id = ?, resolved_at = 710
          WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND id IN (?, ?)`)
          .run(id, scope.tenantId, scope.principalId, threadId, first.id, last.id);
        database.prepare(`INSERT INTO queued_inputs(tenant_id, owner_principal_id, application_thread_id, id,
          mutation_id, sequence, text, state, created_at, is_user_input, admission_source, batch_size)
          VALUES (?, ?, ?, ?, ?, 1, 'first' || char(10, 10) || 'last', 'pending', 710, ?, 'batch', 2)`)
          .run(scope.tenantId, scope.principalId, threadId, id, randomUUID(), attempt === "hidden human" ? 0 : 1);
      });
      expect(forge).toThrow("Queue batch membership is invalid");
      expect(queue.list(scope, threadId).every(item => item.state === "pending")).toBe(true);
    } finally { database.close(); }
  });

  it("rejects forged report batch retries and keeps their failed parent's proof immutable", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, members } = enqueueReports(current, 2);
      const parent = queue.claimHead(scope, threadId, "anchor", 700)!;
      queue.handleCleanFailure(scope, threadId, parent.id, {
        expectedState: "dispatching", retryable: false, diagnostic: "Refused", now: 710,
        retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
      });
      const forge = (origin: string, text: string, human: number) => database.prepare(`
        INSERT INTO queued_inputs(tenant_id, owner_principal_id, application_thread_id, id,
          mutation_id, sequence, text, state, created_at, is_user_input, admission_source, batch_size,
          retry_of_id, batch_origin_id, retry_thread_revision)
        VALUES (?, ?, ?, ?, ?, 3, ?, 'pending', 720, ?, 'retry', 2, ?, ?, ?)
      `).run(scope.tenantId, scope.principalId, threadId, randomUUID(), randomUUID(), text, human,
        parent.id, origin, threadRevision(current));
      expect(() => forge(members[0]!.queuedInputId, parent.text, 0)).toThrow(/provenance/);
      expect(() => forge(parent.id, "Edited", 0)).toThrow(/provenance/);
      expect(() => forge(parent.id, parent.text, 1)).toThrow(/provenance/);
      expect(() => database.prepare("UPDATE queued_inputs SET non_blocking_failure = 0 WHERE id = ?").run(parent.id))
        .toThrow(/immutable/);
      expect(queue.get(scope, threadId, parent.id)).toMatchObject({ failureAcknowledgedAt: null, nonBlockingFailure: 1 });
    } finally { database.close(); }
  });

  it.each([1, 2] as const)("allows explicit requeue of %i reports after clean Submit failures, never after unknown delivery", count => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, members } = enqueueReports(current, count);
      const retryPolicy = { ...DEFAULT_QUEUE_RETRY_POLICY, maximumRetries: 1 };
      const reject = (id: string, retryable: boolean, now: number) =>
        queue.handleCleanFailure(scope, threadId, id, {
          expectedState: "dispatching", retryable, diagnostic: "rejected", now, retryPolicy,
        });
      const requeue = (id: string, now: number) => queue.retryFailed(scope, threadId, id, {
        mutationId: randomUUID(), expectedThreadRevision: threadRevision(current), agentResultsOnly: true, now,
      }).item;
      const first = queue.claimHead(scope, threadId, "first", 700)!;
      const retry = reject(first.id, true, 701);
      expect(retry.state).toBe("retry_wait");
      const due = retry.nextAttemptAt!;
      expect(queue.claimHead(scope, threadId, "retry", due)?.id).toBe(first.id);
      expect(reject(first.id, true, due + 1)).toMatchObject({ state: "failed", failureReason: "not_sent" });

      const second = requeue(first.id, due + 2);
      expect(second.inputOrigin).toEqual(count === 1 ? members[0]!.origin : null);
      expect(second.batchMembers).toEqual(count === 1 ? undefined : members);
      expect(queue.claimHead(scope, threadId, "second", due + 3)?.id).toBe(second.id);
      expect(reject(second.id, false, due + 4)).toMatchObject({ state: "failed", failureReason: "not_sent" });
      const third = requeue(second.id, due + 5);
      expect(third.inputOrigin).toEqual(second.inputOrigin);
      expect(third.batchMembers).toEqual(second.batchMembers);
      expect(third.retryOriginId).toBe(count === 1 ? members[0]!.origin.callbackId : null);
      expect(third.batchOriginId).toBe(count === 2 ? first.id : undefined);
      expect(queue.claimHead(scope, threadId, "third", due + 6)?.id).toBe(third.id);
      queue.markUncertain(scope, threadId, third.id, { now: due + 7, diagnostic: "no response" });
      const unknown = queue.failSubmitUnknown(scope, threadId, third.id, { now: due + 8, diagnostic: "unknown" });
      expect(unknown.failureReason).toBeNull();
      expect(() => requeue(third.id, due + 9)).toThrow(/proof it was not delivered/);
    } finally { database.close(); }
  });

  it.each(["dismissal", "force reset"])("retires original optimistic submissions together on %s", action => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue, claim } = setup(current);
      const operations = new ConversationOperationRepository(database);
      const ids = [enqueue("alpha").mutationId, enqueue("beta").mutationId];
      const parent = claim();
      expect(operations.listAbandonedOperations(scope, threadId, ids)).toEqual([]);
      if (action === "force reset") {
        const resets = new ThreadForceResetRepository(database);
        const impact = resets.impact(scope, threadId);
        expect(impact.blockers).toContainEqual({ kind: "queued_input", count: 1 });
        resets.forceReset(scope, threadId, {
          expectedBlockerFingerprint: impact.blockerFingerprint, mutationId: randomUUID(), now: 702,
        });
        expect(operations.isOperationAbandoned(scope, threadId, parent.mutationId)).toBe(true);
      } else {
        queue.handleCleanFailure(scope, threadId, parent.id, {
          expectedState: "dispatching", retryable: false, diagnostic: "refused", failureReason: "not_sent",
          now: 701, retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
        });
        expect(operations.listAbandonedOperations(scope, threadId, ids)).toEqual([]);
        queue.acknowledgeFailure(scope, threadId, parent.id, 702);
      }
      expect(queue.get(scope, threadId, parent.id).batchMembers).toEqual(parent.batchMembers);
      expect(operations.listAbandonedOperations(scope, threadId, ids)).toEqual(ids);
      expect(operations.listAbandonedOperations({ ...scope, principalId: randomUUID() }, threadId, ids)).toEqual([]);
      for (const id of ids) expect(operations.isOperationAbandoned(scope, threadId, id)).toBe(false);
    } finally { database.close(); }
  });

  it("respects byte boundaries on the rendered body, including multi-byte text and separators", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue, claim } = setup(current);
      const half = "😀".repeat(MAXIMUM_THREAD_INPUT_BYTES / 8);
      enqueue(half);
      enqueue(half);
      enqueue("third");
      const first = claim();
      expect(first.text).toBe(half);
      queue.markAccepted(scope, threadId, first.id, { expectedState: "dispatching", acceptedAt: 701 });
      expect(claim().batchMembers?.map(input => input.text)).toEqual([half, "third"]);
    } finally { database.close(); }
  });

  it("counts repeated selected threads across members, stopping before the seventeenth", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue, claim } = setup(current);
      const ref = { threadId: randomUUID(), title: "A [reference]" };
      const linked = formatInlineThreadReferenceText([ref]);
      const first = enqueue(formatInlineThreadReferenceText(Array(15).fill(ref)));
      const last = enqueue(linked);
      const overflow = enqueue(linked);
      const tail = enqueue("next");
      const parent = claim();
      expect(parent.batchMembers?.map(member => member.queuedInputId)).toEqual([first.id, last.id]);
      expect(parent.text).toContain(`\n\n[A %5Breference%5D](sedes-thread:${ref.threadId})`);
      queue.markAccepted(scope, threadId, parent.id, { expectedState: "dispatching", acceptedAt: 701 });
      expect(claim().batchMembers?.map(member => member.queuedInputId)).toEqual([overflow.id, tail.id]);
    } finally { database.close(); }
  });

  it("keeps historical leading lists separate while allowing escaped lookalikes as literal text", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue, claim } = setup(current);
      const legacy = formatThreadReferenceText("check", [{ threadId: randomUUID(), title: "Previous" }]);
      const before = enqueue("before");
      const listed = enqueue(legacy);
      enqueue(formatInlineThreadReferenceText([legacy]));
      enqueue("after");
      for (const input of [before, listed]) {
        const row = claim();
        expect(row.id).toBe(input.id);
        queue.markAccepted(scope, threadId, row.id, { expectedState: "dispatching", acceptedAt: 701 });
      }
      expect(claim().batchMembers).toMatchObject([{ text: legacy, threadReferenceParts: [legacy] }, { text: "after" }]);
    } finally { database.close(); }
  });

  it("leaves a malformed pasted character in its original envelope without splitting valid emoji", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue, claim } = setup(current);
      const ref = { threadId: randomUUID(), title: "Thread" };
      const malformed = enqueue(formatInlineThreadReferenceText(["See ", ref, " cut \ud83d off"]));
      const valid = enqueue(formatInlineThreadReferenceText(["See ", ref, " 😀"]));
      const next = enqueue("next");
      const single = claim();
      expect(single).toMatchObject({ id: malformed.id, text: malformed.text, hasThreadReferenceBody: 1 });
      queue.markAccepted(scope, threadId, single.id, { expectedState: "dispatching", acceptedAt: 701 });
      expect(claim().batchMembers?.map(member => member.queuedInputId)).toEqual([valid.id, next.id]);
    } finally { database.close(); }
  });

  it("takes the longest prefix that still fits as a draft with reference metadata and escaped text", () => {
    const current = createFixture();
    const { database } = current;
    try {
      const { enqueue, claim } = setup(current);
      const ref = { threadId: randomUUID(), title: "Thread", project: "Project" };
      const arbitrary = '"'.repeat(500);
      const remaining = MAXIMUM_THREAD_INPUT_BYTES - Buffer.byteLength(formatInlineThreadReferenceText([ref, "\n\n" + arbitrary]));
      const first = enqueue(formatInlineThreadReferenceText([ref]));
      const last = enqueue(arbitrary + "x".repeat(remaining));
      enqueue("a");
      enqueue("b");
      const parent = claim();
      expect(parent.batchMembers?.map(member => member.queuedInputId)).toEqual([first.id, last.id]);
      expect(Buffer.byteLength(parent.text)).toBeLessThan(MAXIMUM_THREAD_INPUT_BYTES - 6);
    } finally { database.close(); }
  });

  it("keeps skill, slash, voice, unknown-client and different-client inputs separate", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue, claim } = setup(current);
      const expected = [
        enqueue("before"), enqueue("  /command args"), enqueue("after"),
        enqueue(formatInlineThreadReferenceText([" /command ", { threadId: randomUUID(), title: "Thread" }])),
        enqueue("skill", { skill: "skill-id" }), enqueue("recording", { voiceRecording: true }),
        enqueue("unknown", { client: null }), enqueue("unknown twice", { client: null }),
        enqueue("another device", { client: randomUUID() }),
      ];
      enqueue("last one");
      enqueue("last two");
      for (const input of expected) {
        const row = claim();
        expect(row.id).toBe(input.id);
        queue.markAccepted(scope, threadId, row.id, { expectedState: "dispatching", acceptedAt: 701 });
      }
      expect(claim().batchMembers?.map(m => m.text)).toEqual(["last one", "last two"]);
    } finally { database.close(); }
  });

  it("stops before a different Steer target and counts all members against active capacity", () => {
    const current = createFixture();
    const { database, scope, threadId } = current;
    try {
      const { queue, enqueue } = setup(current);
      const a = enqueue("a", { target: "first" });
      const b = enqueue("b", { target: "first" });
      const c = enqueue("c", { target: "second" });
      const claimed = queue.reserveHeadForSteer(scope, threadId, a.id, {
        steerOperationId: a.mutationId, target: { kind: "turn", turnId: "first" },
        expectedThreadRevision: threadRevision(current), now: 700,
      }).item;
      expect(claimed.batchMembers?.map(m => m.queuedInputId)).toEqual([a.id, b.id]);
      expect(queue.get(scope, threadId, c.id).state).toBe("pending");
      const fill = database.prepare(`INSERT INTO queued_inputs(tenant_id, owner_principal_id, application_thread_id,
        id, mutation_id, sequence, text, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', 'pending', 702)`);
      for (let index = 4; index <= MAXIMUM_ACTIVE_QUEUED_INPUTS; index++) {
        fill.run(scope.tenantId, scope.principalId, threadId, randomUUID(), randomUUID(), index);
      }
      expect(() => enqueue("overflow")).toThrow("active-item limit");
    } finally { database.close(); }
  });

  it("upgrades an existing delivery and retry chain without inventing a trusted source", () => {
    const { database, scope, threadId } = createFixture(209);
    try {
      const insert = database.prepare(`
        INSERT INTO queued_inputs(tenant_id, owner_principal_id, application_thread_id, sequence,
          id, mutation_id, retry_of_id, text, state, created_at, is_user_input)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'old text', 'pending', 600, 1)
      `);
      insert.run(scope.tenantId, scope.principalId, threadId, 1, "one", "one-op", null);
      database.exec("UPDATE queued_inputs SET state='failed', resolved_at=601, diagnostic='rejected', failure_acknowledged_at=602");
      insert.run(scope.tenantId, scope.principalId, threadId, 2, "two", "two-op", "one");
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      const repository = new QueuedInputRepository(database);
      expect(repository.list(scope, threadId)).toMatchObject([
        { id: "one", state: "failed", failureAcknowledgedAt: 602 },
        { id: "two", retryOfId: "one", state: "pending" },
      ]);
      expect(database.pragma("foreign_key_check")).toEqual([]);
      expect(database.prepare("SELECT DISTINCT admission_source FROM queued_inputs").all()).toEqual([{ admission_source: null }]);
    } finally { database.close(); }
  });
});

describe("queue dispatch priority", () => {
  const target = { kind: "turn", turnId: "active-turn-1" } as const;

  function setup(fixture: Fixture) {
    bindDiscovered(fixture);
    const { database, scope, threadId } = fixture;
    const queue = new QueuedInputRepository(database);
    const operations = new ConversationOperationRepository(database);
    const head = () => queue.findDispatchHead(scope, threadId);
    const claim = () => queue.claimHead(scope, threadId, "ordinary-anchor", 660);
    const enqueue = (
      id: string,
      resolvedDeliveryMode: "submit" | "queue" | "steer",
      source: "direct_input" | "agent_control" | "question_response" = "direct_input",
    ) => queue.enqueue(scope, threadId, {
      id, mutationId: `operation-${id}`, text: id, contextExcerpts: [], attachmentIds: [], taskReferences: [], now: 600,
      source: {
        ...(source === "agent_control" ? { kind: source, initiatingAgentThreadId: fixture.secondThreadId } :
          source === "question_response" ? {
            kind: source, inputOrigin: {
              kind: "question_response" as const, requestId: "request-1", sourceItemId: "question-1",
              answers: [{ questionIndex: 0, question: "Which color?", answer: "Blue" }],
            },
          } : { kind: source }),
        expectedThreadRevision: threadRevision(fixture), resolvedDeliveryMode,
        ...(resolvedDeliveryMode === "steer" ? { resolvedSteerTarget: target } : {}),
      },
    }).item;
    const reserve = (item: QueuedInputRecord) => queue.reserveHeadForSteer(scope, threadId, item.id, {
      expectedThreadRevision: threadRevision(fixture), steerOperationId: item.mutationId, target, now: 610,
    });
    return { queue, operations, head, claim, enqueue, reserve };
  }

  it("selects and reserves the same Steer across pending Queue, Submit and proven materialization waits", () => {
    const fixture = createFixture();
    const { database, scope, threadId } = fixture;
    try {
      const { queue, operations, head, claim, enqueue, reserve } = setup(fixture);
      const first = enqueue("first", "queue");
      enqueue("idle-send", "submit");
      expect(head()?.id).toBe(first.id);
      const correction = enqueue("correction", "steer");
      enqueue("answer", "submit", "question_response");
      const result = enqueue("result", "steer", "agent_control");
      expect(queue.findDispatchHead({ ...scope, principalId: "other" }, threadId)).toBeUndefined();
      expect(queue.findDispatchHead({ ...scope, tenantId: "other" }, threadId)).toBeUndefined();
      expect(head()?.id).toBe(correction.id);
      expect(claim()).toBeUndefined();
      const expectedThreadRevision = threadRevision(fixture);
      expect(() => queue.reserveHeadForSteer(scope, threadId, first.id, {
        steerOperationId: "manual-promotion", expectedThreadRevision, now: 610,
      })).toThrow(SteerBlockedByEarlierInputError);
      for (const request of [
        { steerOperationId: correction.mutationId },
        { steerOperationId: "different-operation", target },
        { steerOperationId: correction.mutationId, target: { kind: "conversation" as const } },
        { steerOperationId: correction.mutationId, target: { kind: "turn" as const, turnId: "replacement" } },
      ]) {
        expect(() => queue.reserveHeadForSteer(scope, threadId, correction.id, {
          ...request, expectedThreadRevision, now: 610,
        })).toThrow(/operation or target/);
      }
      expect(() => reserve(result)).toThrow(SteerBlockedByEarlierInputError);
      const reservation = reserve(correction);
      operations.prepareQueuedInputSteer(scope, threadId, {
        mutationId: correction.mutationId, queuedInputId: correction.id,
        text: correction.text, contextExcerpts: [], attachmentIds: [], taskContexts: [],
        expectedThreadRevision, priorQueueState: reservation.priorState,
        priorNextAttemptAt: null, priorDiagnostic: null, now: 610,
      });
      expect(head()?.id).toBe(correction.id);
      expect(() => reserve(result)).toThrow(SteerBlockedByEarlierInputError);
      operations.markSteerSubmissionStarted(scope, correction.mutationId, target);
      operations.markSteerInFlight(scope, correction.mutationId, 620, "dispatched");
      expect(head()?.id).toBe(correction.id);
      expect(() => reserve(result)).toThrow(SteerBlockedByEarlierInputError);
      operations.markSteerInFlight(scope, correction.mutationId, 625, "pending_materialization");
      const associateReceipt = database.prepare(`
        UPDATE mutation_receipts SET result_json = json_set(result_json, '$.queuedInputId', ?)
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ? AND mutation_id = ?
      `);
      associateReceipt.run(result.id, scope.tenantId, scope.principalId, threadId, correction.mutationId);
      expect(head()?.id).toBe(correction.id);
      expect(() => reserve(result)).toThrow(SteerBlockedByEarlierInputError);
      associateReceipt.run(correction.id, scope.tenantId, scope.principalId, threadId, correction.mutationId);
      expect(head()?.id).toBe(result.id);
      expect(reserve(result).item).toMatchObject({ id: result.id, state: "dispatching", isUserInput: 0 });
      queue.acceptSteered(scope, threadId, result.id, {
        expectedState: "dispatching", steerOperationId: result.mutationId, acceptedAt: 630,
      });
      expect(head()?.id).toBe(correction.id);
      expect(claim()).toBeUndefined();
      operations.acceptSteer(scope, correction.mutationId, 640);
      queue.acceptSteered(scope, threadId, correction.id, {
        expectedState: "dispatching", steerOperationId: correction.mutationId, acceptedAt: 640,
      });
      expect(claim()?.id).toBe(first.id);
    } finally {
      database.close();
    }
  });

  it.each([
    ["direct_input", "not_sent", true],
    ["question_response", "not_sent", true],
    ["agent_control", "unknown", false],
    ["direct_input", "unknown", false],
    ["agent_control", "not_sent", false],
  ] as const)("preserves dispatch order for %s with outcome %s", (source, outcome, pausesAll) => {
    const fixture = createFixture();
    const { database, scope, threadId } = fixture;
    try {
      const { queue, head, claim, enqueue, reserve } = setup(fixture);
      const earlier = enqueue("earlier", "queue");
      const steer = enqueue("steer", "steer", source);
      reserve(steer);
      queue.markSteerUncertain(scope, threadId, steer.id, {
        steerOperationId: steer.mutationId, diagnostic: "No confirmation", now: 620,
      });
      const later = enqueue("later", "steer");
      expect(head()).toMatchObject({ id: steer.id, state: "uncertain" });
      expect(() => reserve(later)).toThrow(SteerBlockedByEarlierInputError);
      expect(claim()).toBeUndefined();
      const failure = { expectedState: "uncertain" as const, steerOperationId: steer.mutationId, diagnostic: outcome, now: 630 };
      if (outcome === "unknown") {
        queue.failSteerUnknown(scope, threadId, steer.id, failure);
        const newest = enqueue("new", "steer");
        expect(head()?.id).toBe(later.id);
        expect(() => reserve(newest)).toThrow(SteerBlockedByEarlierInputError);
        expect(reserve(later).item.state).toBe("dispatching");
        expect(queue.get(scope, threadId, steer.id)).toMatchObject({
          state: "failed", failureReason: null, failureAcknowledgedAt: null, nonBlockingFailure: 1,
        });
        return;
      }
      queue.failSteerNotSent(scope, threadId, steer.id, failure);
      expect(() => enqueue("new", "steer")).toThrow(SteerBlockedByEarlierInputError);
      expect(() => reserve(later)).toThrow(SteerBlockedByEarlierInputError);
      if (pausesAll) {
        expect(claim()).toBeUndefined();
      } else {
        expect(head()?.id).toBe(earlier.id);
        expect(() => queue.reserveHeadForSteer(scope, threadId, earlier.id, {
          steerOperationId: "manual-promotion", expectedThreadRevision: threadRevision(fixture), now: 650,
        })).toThrow(SteerBlockedByEarlierInputError);
        expect(claim()?.id).toBe(earlier.id);
        queue.markAccepted(scope, threadId, earlier.id, { expectedState: "dispatching", acceptedAt: 670 });
      }
      expect(head()).toMatchObject({ id: steer.id, state: "failed" });
      queue.acknowledgeFailure(scope, threadId, steer.id, 680);
      expect(head()?.id).toBe(later.id);
    } finally {
      database.close();
    }
  });

  it("keeps automatic retries and unresolved ordinary claims ahead of new Steer intents", () => {
    const fixture = createFixture();
    const { database, scope, threadId } = fixture;
    try {
      const { queue, enqueue, claim } = setup(fixture);
      const retry = queue.enqueue(scope, threadId, {
        mutationId: "auto-retry", text: "Continue", contextExcerpts: [], attachmentIds: [], taskReferences: [], now: 600,
        source: {
          kind: "automatic_retry", sourceFailureIdentity: "failed-turn", executionSource: { kind: "user" },
          expectedThreadRevision: threadRevision(fixture),
        },
      }).item;
      expect(() => queue.cancelIdempotently(scope, threadId, retry.id, {
        mutationId: "cancel-retry", expectedThreadRevision: threadRevision(fixture), now: 605,
      })).toThrow(/browser-origin user queued input/i);
      expect(() => enqueue("correction", "steer")).toThrow(SteerBlockedByEarlierInputError);
      expect(claim()?.id).toBe(retry.id);
      queue.markAccepted(scope, threadId, retry.id, { expectedState: "dispatching", acceptedAt: 670 });
      const ordinary = enqueue("ordinary", "submit");
      expect(claim()?.id).toBe(ordinary.id);
      queue.markUncertain(scope, threadId, ordinary.id, { diagnostic: "Unknown result", now: 680 });
      expect(() => enqueue("correction", "steer")).toThrow(SteerBlockedByEarlierInputError);
      expect(claim()).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it("allows a user to promote the head of a full queue without admitting an extra Steer", () => {
    const fixture = createFixture();
    const { database, scope, threadId } = fixture;
    try {
      const { queue, enqueue } = setup(fixture);
      const first = enqueue("first", "queue");
      for (let i = 1; i < MAXIMUM_ACTIVE_QUEUED_INPUTS; i++) enqueue(`later-${i}`, "queue");
      expect(() => enqueue("too-many", "steer")).toThrow("active-item limit");
      expect(queue.reserveHeadForSteer(scope, threadId, first.id, {
        steerOperationId: "promote-first", expectedThreadRevision: threadRevision(fixture), now: 610,
      }).item).toMatchObject({ id: first.id, state: "dispatching", deliveryMode: "steer" });
      expect(queue.listActive(scope, threadId)).toHaveLength(MAXIMUM_ACTIVE_QUEUED_INPUTS);
    } finally {
      database.close();
    }
  });
});

function inventoryGeneration(fixture: Fixture): number {
  return (
    fixture.database
      .prepare(
        `SELECT inventory_generation AS generation
         FROM principal_generations
         WHERE tenant_id = ? AND principal_id = ?`,
      )
      .get(fixture.scope.tenantId, fixture.scope.principalId) as {
      generation: number;
    }
  ).generation;
}

describe("native archive operation recovery", () => {
  it("survives restart, preserves local archive and restore, and uses existing force reset", () => {
    const fixture = createFixture();
    try {
      const bindings = bindDiscovered(fixture);
      const record = bindings.getBinding(fixture.scope, fixture.threadId)!;
      const binding = { ...record, createdAt: new Date(record.createdAt).toISOString() };
      const native = new NativeArchiveOperationRepository(fixture.database);
      const operations = new ConversationOperationRepository(fixture.database);
      const mutationId = native.begin(fixture.scope, binding, "archive", 510)!;
      expect(mutationId).toBeTypeOf("string");
      expect(operations.hasBlockingThreadOperation(fixture.scope, fixture.threadId)).toBe(true);
      expect(operations.findUncertainThreadOperation(fixture.scope, fixture.threadId)).toMatchObject({
        category: "other", operationKind: "conversation_native_archive", mutationId,
      });
      expect(native.begin(fixture.scope, binding, "restore", 511)).toBeUndefined();

      const restartedDatabase = new Database(fixture.database.serialize());
      try {
        expect(new NativeArchiveOperationRepository(restartedDatabase).hasUncertain(fixture.scope, fixture.threadId)).toBe(true);
        expect(new ConversationOperationRepository(restartedDatabase).hasBlockingThreadOperation(fixture.scope, fixture.threadId)).toBe(true);
      } finally { restartedDatabase.close(); }

      for (const foreignScope of [
        { ...fixture.scope, tenantId: "other-tenant" },
        { ...fixture.scope, principalId: "other-principal" },
      ]) {
        expect(native.hasUncertain(foreignScope, fixture.threadId)).toBe(false);
        expect(() => native.begin(foreignScope, binding, "restore")).toThrow("binding was not found");
        native.complete(foreignScope, mutationId);
      }
      expect(native.hasUncertain(fixture.scope, fixture.threadId)).toBe(true);

      const inventory = new InventoryRepository(fixture.database);
      expect(inventory.findArchiveDurablyBlockedThreadIds(fixture.scope, [fixture.threadId])).toEqual(new Set());
      const revision = inventory.getInventory(fixture.scope, fixture.threadId).inventoryRevision;
      inventory.archiveThreads(fixture.scope, fixture.threadId, {
        expectedRevision: revision, mutationId: "local-archive-with-native-uncertainty",
        includeDescendants: false, expectedThreadIds: [fixture.threadId],
        blockedThreadIds: new Set(), now: 512,
      });
      inventory.transitionInventory(fixture.scope, fixture.threadId, {
        expectedRevision: revision + 1, mutationId: "local-restore-with-native-uncertainty",
        change: { action: "restore" }, now: 513,
      });
      expect(operations.hasBlockingThreadOperation(fixture.scope, fixture.threadId)).toBe(true);
      const resets = new ThreadForceResetRepository(fixture.database);
      const impact = resets.impact(fixture.scope, fixture.threadId);
      expect(impact.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "conversation_operation", count: 1 })]));
      resets.forceReset(fixture.scope, fixture.threadId, {
        expectedBlockerFingerprint: impact.blockerFingerprint,
        mutationId: "reset-native-archive-uncertainty", now: 514,
      });
      expect(native.hasUncertain(fixture.scope, fixture.threadId)).toBe(false);
      expect(operations.hasBlockingThreadOperation(fixture.scope, fixture.threadId)).toBe(false);
      native.complete(fixture.scope, mutationId);
      expect(fixture.database.prepare("SELECT result_code AS state FROM mutation_receipts WHERE mutation_id = ?").get(mutationId)).toEqual({ state: "abandoned" });
    } finally { fixture.database.close(); }
  });

  it.each(["archive", "restore"] as const)("completes conclusive %s operations without retaining an execution blocker", (action) => {
    const fixture = createFixture();
    try {
      const bindings = bindDiscovered(fixture);
      const record = bindings.getBinding(fixture.scope, fixture.threadId)!;
      const binding = { ...record, createdAt: new Date(record.createdAt).toISOString() };
      const native = new NativeArchiveOperationRepository(fixture.database);
      expect(() => native.begin(fixture.scope, { ...binding, backendConversationId: "foreign-native-id" }, action)).toThrow("binding was not found");
      const mutationId = native.begin(fixture.scope, binding, action)!;
      native.complete(fixture.scope, mutationId);
      expect(new ConversationOperationRepository(fixture.database).hasBlockingThreadOperation(fixture.scope, fixture.threadId)).toBe(false);
      expect(native.hasUncertain(fixture.scope, fixture.threadId)).toBe(false);
    } finally { fixture.database.close(); }
  });
});

describe("discovered thread revisions", () => {
  it("preserves archived history and bindings when active discovery omits them", () => {
    const fixture = createFixture();
    try {
      const bindings = bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const before = inventory.getThread(fixture.scope, fixture.threadId);
      const namespace = [
        fixture.scope, before.thread.environmentId, fixture.workspaceId,
        before.thread.backendInstanceId, [before.thread.connectionProfileId],
      ] as const;
      expect(inventory.listDiscoveryAbsenceCandidates(...namespace)).toMatchObject([
        { applicationThreadId: fixture.threadId, backendConversationId: `session-${fixture.threadId}` },
      ]);

      // Archive after the scan captured its candidates. The final transaction
      // must recompute the set instead of marking this history missing.
      inventory.transitionInventory(fixture.scope, fixture.threadId, {
        expectedRevision: before.inventory.inventoryRevision,
        mutationId: "archive-before-discovery-finishes",
        change: { action: "archive" }, now: 510,
      });
      const archived = inventory.getThread(fixture.scope, fixture.threadId);
      const generation = inventoryGeneration(fixture);
      expect(inventory.listDiscoveryAbsenceCandidates(...namespace)).toEqual([]);
      expect(inventory.finishDiscovery(...namespace, new Set(), 520)).toEqual([]);
      expect(inventory.getThread(fixture.scope, fixture.threadId)).toEqual(archived);
      expect(inventoryGeneration(fixture)).toBe(generation);
      expect(bindings.getBinding(fixture.scope, fixture.threadId)).toMatchObject({
        backendConversationId: `session-${fixture.threadId}`,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("restricts discovery absence candidates to their exact principal and target namespace", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const { thread } = inventory.getThread(fixture.scope, fixture.threadId);
      const namespaces = [
        [{ ...fixture.scope, tenantId: "other-tenant" }, thread.environmentId, fixture.workspaceId, thread.backendInstanceId, [thread.connectionProfileId]],
        [{ ...fixture.scope, principalId: "other-principal" }, thread.environmentId, fixture.workspaceId, thread.backendInstanceId, [thread.connectionProfileId]],
        [fixture.scope, "other-environment", fixture.workspaceId, thread.backendInstanceId, [thread.connectionProfileId]],
        [fixture.scope, thread.environmentId, fixture.secondWorkspaceId, thread.backendInstanceId, [thread.connectionProfileId]],
        [fixture.scope, thread.environmentId, fixture.workspaceId, "other-backend", [thread.connectionProfileId]],
        [fixture.scope, thread.environmentId, fixture.workspaceId, thread.backendInstanceId, ["other-profile"]],
      ] as const;
      for (const [candidateScope, environmentId, workspaceId, backendId, profileIds] of namespaces) {
        expect(inventory.listDiscoveryAbsenceCandidates(candidateScope, environmentId, workspaceId, backendId, profileIds)).toEqual([]);
        expect(inventory.finishDiscovery(candidateScope, environmentId, workspaceId, backendId, profileIds, new Set(), 520)).toEqual([]);
      }
      expect(inventory.getThread(fixture.scope, fixture.threadId).thread.availability).toBe("available");
    } finally {
      fixture.database.close();
    }
  });

  it("admits the initial composer input after unchanged rediscovery", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const before = inventory.getThread(fixture.scope, fixture.threadId);
      const generation = inventoryGeneration(fixture);

      for (const [index, observed] of [
        { title: before.thread.title, updatedAt: before.thread.lastActivityAt },
        { updatedAt: before.thread.lastActivityAt },
        {
          title: before.thread.title,
          updatedAt: before.thread.lastActivityAt - 1,
        },
        { updatedAt: before.thread.lastActivityAt - 1 },
      ].entries()) {
        const now = 600 + index;
        const reconciled = inventory.markDiscoveredAvailable(
          fixture.scope,
          fixture.threadId,
          { ...observed, now },
        );
        expect(reconciled.thread).toMatchObject({
          title: before.thread.title,
          availability: "available",
          lastActivityAt: before.thread.lastActivityAt,
          revision: before.thread.revision,
          reconciliationAt: now,
        });
        expect(inventoryGeneration(fixture)).toBe(generation);
      }

      const accepted = queue.enqueue(fixture.scope, fixture.threadId, {
        mutationId: "submit-after-unchanged-rediscovery",
        text: before.draft.text,
        contextExcerpts: before.draft.contextExcerpts,
        attachmentIds: before.draft.attachments.map(({ id }) => id),
        taskReferences: before.draft.taskReferences,
        source: {
          kind: "composer",
          requestedDeliveryMode: "submit",
          resolvedDeliveryMode: "submit",
          expectedThreadRevision: before.thread.revision,
          expectedDraftRevision: before.draft.revision,
        },
        now: 610,
      });
      expect(accepted.item).toMatchObject({
        text: before.draft.text,
        requestedDeliveryMode: "submit",
        resolvedDeliveryMode: "submit",
        requestedThreadRevision: before.thread.revision,
      });
      expect(inventory.getDraft(fixture.scope, fixture.threadId)).toMatchObject({
        text: "",
        revision: before.draft.revision + 1,
      });
    } finally {
      fixture.database.close();
    }
  });

  it.each(["title", "availability", "activity"] as const)(
    "rejects stale composer input after discovery changes %s",
    (dimension) => {
      const fixture = createFixture();
      try {
        bindDiscovered(fixture);
        const inventory = new InventoryRepository(fixture.database);
        const queue = new QueuedInputRepository(fixture.database);
        if (dimension === "availability") {
          const { thread } = inventory.getThread(
            fixture.scope,
            fixture.threadId,
          );
          inventory.finishDiscovery(
            fixture.scope,
            thread.environmentId,
            fixture.workspaceId,
            thread.backendInstanceId,
            [thread.connectionProfileId],
            new Set(),
            510,
          );
        }
        const before = inventory.getThread(fixture.scope, fixture.threadId);
        const generation = inventoryGeneration(fixture);
        const title =
          dimension === "title" ? "Renamed by provider" : before.thread.title;
        const lastActivityAt =
          before.thread.lastActivityAt + (dimension === "activity" ? 1 : 0);
        const reconciled = inventory.markDiscoveredAvailable(
          fixture.scope,
          fixture.threadId,
          {
            ...(dimension === "title" ? { title } : {}),
            updatedAt: lastActivityAt,
            now: 600,
          },
        );
        expect(reconciled.thread).toMatchObject({
          title,
          availability: "available",
          lastActivityAt,
          revision: before.thread.revision + 1,
          reconciliationAt: 600,
        });
        expect(inventoryGeneration(fixture)).toBe(generation + 1);
        expect(() =>
          queue.enqueue(fixture.scope, fixture.threadId, {
            mutationId: `submit-after-changed-${dimension}`,
            text: before.draft.text,
            contextExcerpts: before.draft.contextExcerpts,
            attachmentIds: before.draft.attachments.map(({ id }) => id),
            taskReferences: before.draft.taskReferences,
            source: {
              kind: "composer",
              requestedDeliveryMode: "submit",
              resolvedDeliveryMode: "submit",
              expectedThreadRevision: before.thread.revision,
              expectedDraftRevision: before.draft.revision,
            },
            now: 610,
          }),
        ).toThrow("The thread changed before the input could be queued.");
        expect(queue.list(fixture.scope, fixture.threadId)).toEqual([]);
        expect(inventory.getDraft(fixture.scope, fixture.threadId)).toEqual(
          before.draft,
        );
      } finally {
        fixture.database.close();
      }
    },
  );

  it("rejects wrong-scope and unbound discovery without changing inventory", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const before = inventory.getThread(fixture.scope, fixture.threadId);
      const unbound = inventory.getThread(fixture.scope, fixture.secondThreadId);
      const generation = inventoryGeneration(fixture);
      for (const scope of [
        { ...fixture.scope, tenantId: "other-tenant" },
        { ...fixture.scope, principalId: "other-principal" },
      ]) {
        expect(() =>
          inventory.markDiscoveredAvailable(scope, fixture.threadId, {
            title: "Wrong scope",
            updatedAt: 600,
            now: 600,
          }),
        ).toThrow(new DomainError("not_found", "The thread was not found."));
      }
      expect(() =>
        inventory.markDiscoveredAvailable(
          fixture.scope,
          fixture.secondThreadId,
          {
            title: "Unbound",
            updatedAt: 600,
            now: 600,
          },
        ),
      ).toThrow("Only a bound thread can be reconciled from discovery.");
      expect(inventory.getThread(fixture.scope, fixture.threadId)).toEqual(before);
      expect(inventory.getThread(fixture.scope, fixture.secondThreadId)).toEqual(
        unbound,
      );
      expect(inventoryGeneration(fixture)).toBe(generation);
    } finally {
      fixture.database.close();
    }
  });
});

function createAutomationQueueSource(
  fixture: Fixture,
  mutationId: string,
): {
  readonly automationId: string;
  readonly automationRunId: string;
  readonly claimToken: string;
} {
  const automationId = "queue-provenance-automation";
  const automationRunId = "queue-provenance-run";
  const repository = new AutomationRepository(fixture.database);
  repository.createDefinition(fixture.scope, {
    id: automationId,
    anchorThreadId: fixture.threadId,
    name: "Queue provenance",
    prompt: "Queue provenance fixture",
    precheck: null,
    runMode: "same_thread",
    enabled: true,
    schedule: { kind: "date_time", runAt: 10_000 },
    misfirePolicy: "coalesce",
    nextRunAt: 10_000,
    now: 580,
  });
  const claimToken = "queue-provenance-claim";
  repository.createManualRun(fixture.scope, automationId, {
    runId: automationRunId,
    occurrenceKey: "queue-provenance-occurrence",
    scheduledFor: 581,
    claimToken,
    leaseExpiresAt: 10_000,
    dispatchMutationId: mutationId,
    now: 581,
  });
  repository.checkRunAdmission(fixture.scope, automationId, automationRunId, {
    claimToken, now: 581, dispatch: true,
  });
  return { automationId, automationRunId, claimToken };
}

describe("inactive schema-10 repositories", () => {
  it("attests the pre-dispatch park revision only for a newly prepared, accepted root submit in its own thread", () => {
    const {database, scope, threadId, secondThreadId} = createFixture();
    try {
      const snapshots = new DeliveryInputSnapshotRepository(database);
      const submissions = new SubmissionCompletionRepository(database);
      const inventory = new InventoryRepository(database);
      const input = (operation: string) => ({
        applicationOperationId: operation, text: operation, contextExcerpts: [], taskContexts: [], attachments: [], createdAt: 600,
      });
      const accept = (operation: string, target = threadId) => submissions.recordAccepted(scope, target, {
        operationId: operation, acceptedAt: 605, backendCorrelation: operation + "-correlation",
      });
      const proof = (operation: string, target = threadId) =>
        submissions.rootSubmitParkRevision(scope, target, [operation + "-correlation"]);
      const change = (action: "park" | "unpark") => inventory.transitionInventory(scope, threadId, {
        change: {action}, now: 600, mutationId: action, expectedRevision: inventory.getInventory(scope, threadId).inventoryRevision,
      });

      snapshots.prepare(scope, threadId, {...input("prior-root"), rootSubmit: true});
      change("park");
      snapshots.prepare(scope, threadId, {...input("muted-root"), rootSubmit: true});
      change("unpark");
      for (const operation of ["prior-root", "muted-root"]) {
        snapshots.prepare(scope, threadId, {...input(operation), rootSubmit: true});
        accept(operation); // Reconciled acceptance after Unpark cannot refresh the original epoch.
      }
      expect(proof("prior-root")).toBe(0);
      expect(proof("muted-root")).toBeUndefined();

      snapshots.prepare(scope, threadId, input("steer"));
      accept("steer");
      expect(proof("steer")).toBeUndefined();
      snapshots.prepare(scope, threadId, {...input("new-root"), rootSubmit: true});
      expect(proof("new-root")).toBeUndefined();
      accept("new-root");
      expect(submissions.rootSubmitParkRevision(scope, threadId, ["steer-correlation", "new-root-correlation"])).toBe(1);
      expect(submissions.rootSubmitParkRevision({...scope, principalId: "someone-else"}, threadId, ["new-root-correlation"])).toBeUndefined();
      snapshots.copyThread(scope, threadId, secondThreadId);
      accept("new-root", secondThreadId);
      snapshots.prepare(scope, secondThreadId, {...input("new-root"), rootSubmit: true});
      expect(proof("new-root", secondThreadId)).toBeUndefined();
    } finally { database.close(); }
  });

  it("quotes only exact pre-upgrade authoring-envelope look-alikes in drafts and stashes without changing revisions", () => {
    const fixture = createFixture(174);
    try {
      const inventory = new InventoryRepository(fixture.database);
      const raw = formatInlineThreadReferenceText(["compare ", { threadId: fixture.threadId, title: "target" }]);
      const save = (text: string) => inventory.saveDraft(fixture.scope, fixture.threadId, { text,
        contextExcerpts: [], taskReferenceIds: [], attachmentIds: [],
        expectedRevision: inventory.getDraft(fixture.scope, fixture.threadId).revision, now: 700 });
      const stashed = save(raw);
      inventory.stashDraft(fixture.scope, fixture.threadId, { mutationId: "old-stash", expectedDraftRevision: stashed.revision,
        maximumStashes: 4, now: 701 });
      const draft = save(raw);
      const otherRaw = "Sedes inline thread reference body:\njust a note";
      const other = inventory.saveDraft(fixture.scope, fixture.secondThreadId, { text: otherRaw,
        contextExcerpts: [], taskReferenceIds: [], attachmentIds: [],
        expectedRevision: inventory.getDraft(fixture.scope, fixture.secondThreadId).revision, now: 700 });
      applyDatabaseMigrations(fixture.database, backendNormalizedMigrations);
      const current = inventory.getDraft(fixture.scope, fixture.threadId);
      expect(current.revision).toBe(draft.revision);
      expect(readThreadReferenceBody(current.text).parts).toEqual([raw]);
      expect(readThreadReferenceBody(inventory.listStashes(fixture.scope, fixture.threadId)[0]!.text).parts).toEqual([raw]);
      expect(inventory.getDraft(fixture.scope, fixture.secondThreadId)).toEqual(other);
    } finally { fixture.database.close(); }
  });

  it("binds authored inline-body provenance in the immutable snapshot and retains it through forks", () => {
    const fixture = createFixture();
    try {
      const repository = new DeliveryInputSnapshotRepository(fixture.database);
      const text = formatInlineThreadReferenceText(["compare ", { threadId: fixture.secondThreadId, title: "target" }]);
      const input = { applicationOperationId: "mention", text, contextExcerpts: [], taskContexts: [], attachments: [], createdAt: 601 };
      const typed = { ...input, hasThreadReferenceBody: true as const };
      const expected = { text, hasThreadReferenceBody: true };
      expect(repository.prepare(fixture.scope, fixture.threadId, typed)).toMatchObject(expected);
      expect(() => repository.prepare(fixture.scope, fixture.threadId, input)).toThrow(/different prepared input/);
      repository.copyThread(fixture.scope, fixture.threadId, fixture.secondThreadId);
      expect(repository.find(fixture.scope, fixture.secondThreadId, "mention")).toMatchObject(expected);
    } finally { fixture.database.close(); }
  });

  it("binds a delivery to its ordered batch and copies it through a fork without queue state", () => {
    const fixture = createFixture();
    const { database, scope, threadId, secondThreadId } = fixture;
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(database);
      const snapshots = new DeliveryInputSnapshotRepository(database);
      const inventory = new InventoryRepository(database);
      const origin = { clientId: randomUUID() };
      const members = [" First\n", "Second", "Second"].map((text, index) => {
        const draft = inventory.saveDraft(scope, threadId, {
          text, contextExcerpts: [], taskReferenceIds: [], attachmentIds: [],
          expectedRevision: inventory.getDraft(scope, threadId).revision, now: 600 + index,
        });
        const { item } = queue.enqueue(scope, threadId, {
          mutationId: randomUUID(), origin, text: draft.text, contextExcerpts: [],
          attachmentIds: [], taskReferences: [],
          source: {
            kind: "composer", requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue",
            expectedThreadRevision: threadRevision(fixture), expectedDraftRevision: draft.revision,
          },
          now: 600 + index,
        });
        return { queuedInputId: item.id, deliveryOperationId: item.mutationId, text };
      });
      const parent = queue.claimHead(scope, threadId, "retry-anchor", 610)!;
      const input = {
        applicationOperationId: parent.mutationId, text: parent.text,
        attachments: [], contextExcerpts: [], taskContexts: [], createdAt: 620,
      };
      expect(() => snapshots.prepare(scope, threadId, { ...input, text: "a different prompt" }))
        .toThrow(/does not match its original batch/);
      const original = snapshots.prepare(scope, threadId, input);
      expect(original.batchMembers).toEqual(members);
      expect(snapshots.prepare(scope, threadId, input)).toEqual(original);
      expect(snapshots.find({ ...scope, principalId: "other" }, threadId, parent.mutationId)).toBeUndefined();
      expect(snapshots.find(scope, secondThreadId, parent.mutationId)).toBeUndefined();
      expect(snapshots.copyThread(scope, threadId, secondThreadId)).toBe(1);
      expect(queue.list(scope, secondThreadId)).toEqual([]);
      const copied = snapshots.find(scope, secondThreadId, parent.mutationId)!;
      expect(copied.batchMembers).toEqual(members);
      expect(copied.fingerprint).not.toBe(original.fingerprint);
      expect(Object.isFrozen(copied.batchMembers?.[0])).toBe(true);
      expect(() => database.prepare("UPDATE delivery_input_snapshots SET batch_members_json = NULL").run())
        .toThrow(/immutable/);
      // Changing just the order of two identical texts still invalidates the snapshot.
      database.exec("DROP TRIGGER delivery_input_snapshots_immutable");
      database.prepare("UPDATE delivery_input_snapshots SET batch_members_json = ? WHERE application_thread_id = ?")
        .run(JSON.stringify([members[0], members[2], members[1]]), secondThreadId);
      expect(() => snapshots.find(scope, secondThreadId, parent.mutationId)).toThrow(/corrupt/);
    } finally { database.close(); }
  });

  it("retains callback identities, original labels, outcomes and exact reports through a snapshot fork", () => {
    const fixture = createFixture();
    const { database, scope, threadId, secondThreadId } = fixture;
    try {
      const { queue, callbacks, members } = enqueueReports(fixture, 2);
      const snapshots = new DeliveryInputSnapshotRepository(database);
      const parent = queue.claimHead(scope, threadId, "retry-anchor", 640)!;
      const snapshot = snapshots.prepare(scope, threadId, {
        applicationOperationId: parent.mutationId, text: parent.text,
        attachments: [], contextExcerpts: [], taskContexts: [], createdAt: 650,
      });
      expect(snapshot.origin).toBeUndefined();
      expect(snapshot.batchMembers).toEqual(members);
      expect(snapshots.copyThread(scope, threadId, secondThreadId)).toBe(1);
      const fork = snapshots.find(scope, secondThreadId, parent.mutationId);
      expect(fork?.batchMembers).toEqual(members);
      expect(callbacks.listReadyForMaterialization(scope)).toEqual([]);
    } finally { database.close(); }
  });

  it("persists immutable scoped delivery input snapshots with exact replay semantics", () => {
    const fixture = createFixture();
    try {
      const repository = new DeliveryInputSnapshotRepository(fixture.database);
      const tasks = new TaskRepository(fixture.database);
      const task = materializeTaskContext(
        presentTask(
          tasks.create(fixture.scope, {
            title: "Snapshot task",
            details: "Immutable delivery context",
            scope: { kind: "global" },
            mutationId: "delivery-snapshot-task",
            now: 600,
          }),
        ),
      );
      const excerpt = {
        id: "018f47cb-5f45-7f93-8d8d-bdb808b1f021",
        excerpt: "durable excerpt",
        note: "retain this",
        source: {
          kind: "conversation_message" as const,
          itemId: "snapshot-source-message",
          itemRevision: 1,
        },
        locator: { kind: "text_quote" as const },
      };
      const input = {
        applicationOperationId: "delivery-operation-1",
        text: "original prompt",
        selectedSkillId: "selected-skill",
        contextExcerpts: [excerpt],
        taskContexts: [task],
        attachments: [
          {
            descriptor: {
              id: "018f47cb-5f45-7f93-8d8d-bdb808b1f022",
              kind: "image" as const,
              fileName: "evidence.png",
              mediaType: "image/png" as const,
              byteSize: 123,
            },
            sha256: "a".repeat(64),
          },
        ],
        origin: {
          kind: "agent_result" as const,
          callbackId: "018f47cb-5f45-7f93-8d8d-bdb808b1f030",
          sourceThreadId: fixture.secondThreadId,
          sourceThreadLabel: { text: "Worker agent" },
        },
        createdAt: 610,
      };

      const prepared = repository.prepare(
        fixture.scope,
        fixture.threadId,
        input,
      );
      expect(prepared).toMatchObject({
        deliveryOperationId: "delivery-operation-1",
        text: "original prompt",
        selectedSkillId: "selected-skill",
        contextExcerpts: [excerpt],
        taskContexts: [task],
        attachments: input.attachments,
        origin: input.origin,
        createdAt: 610,
      });
      expect(prepared.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.isFrozen(prepared)).toBe(true);
      expect(Object.isFrozen(prepared.attachments)).toBe(true);

      expect(
        repository.prepare(fixture.scope, fixture.threadId, {
          ...input,
          createdAt: 999,
        }),
      ).toEqual(prepared);
      expect(() =>
        repository.prepare(fixture.scope, fixture.threadId, {
          ...input,
          text: "different prompt",
          createdAt: 999,
        }),
      ).toThrow(/different prepared input/i);

      const wrongScope = {
        tenantId: fixture.scope.tenantId,
        principalId: "someone-else",
      };
      expect(
        repository.find(wrongScope, fixture.threadId, "delivery-operation-1"),
      ).toBeUndefined();
      expect(() =>
        repository.prepare(wrongScope, fixture.threadId, {
          ...input,
          applicationOperationId: "wrong-scope-operation",
        }),
      ).toThrow(/thread was not found/i);

      expect(() =>
        fixture.database
          .prepare(
            `
              UPDATE delivery_input_snapshots SET original_text = 'mutated'
              WHERE tenant_id = ? AND owner_principal_id = ?
                AND application_thread_id = ? AND application_operation_id = ?
            `,
          )
          .run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.threadId,
            "delivery-operation-1",
          ),
      ).toThrow(/immutable/i);
      expect(
        repository.remove(
          fixture.scope,
          fixture.threadId,
          "delivery-operation-1",
        ),
      ).toBe(true);
      expect(
        repository.find(
          fixture.scope,
          fixture.threadId,
          "delivery-operation-1",
        ),
      ).toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });

  it("persists principal thread pins independently from inventory lifecycle", () => {
    const fixture = createFixture();
    try {
      const inventory = new InventoryRepository(fixture.database);
      const initial = inventory.getInventory(fixture.scope, fixture.threadId);
      expect(initial).toMatchObject({
        pinned: 0,
        pinRevision: 0,
        inventoryRevision: 0,
        stateChangedAt: 200,
      });

      const pinned = inventory.setThreadPinned(
        fixture.scope,
        fixture.threadId,
        {
          pinned: true,
          expectedRevision: 0,
          mutationId: "pin-thread",
          now: 400,
        },
      );
      expect(pinned).toEqual({
        pinned: true,
        pinRevision: 1,
        replayed: false,
      });
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId),
      ).toMatchObject({
        pinned: 1,
        pinRevision: 1,
        inventoryRevision: 0,
        stateChangedAt: 200,
      });

      for (const [index, action] of [
        "snooze",
        "wake",
        "park",
        "archive",
        "restore",
      ].entries()) {
        const current = inventory.getInventory(fixture.scope, fixture.threadId);
        inventory.transitionInventory(fixture.scope, fixture.threadId, {
          expectedRevision: current.inventoryRevision,
          mutationId: `pin-preserving-transition-${action}`,
          change:
            action === "snooze"
              ? { action, snoozedUntil: 10_000 }
              : ({ action } as
                  | { readonly action: "wake" }
                  | { readonly action: "park" }
                  | { readonly action: "archive" }
                  | { readonly action: "restore" }),
          now: 500 + index,
        });
        expect(
          inventory.getInventory(fixture.scope, fixture.threadId),
        ).toMatchObject({ pinned: 1, pinRevision: 1 });
      }

      const unpinned = inventory.setThreadPinned(
        fixture.scope,
        fixture.threadId,
        {
          pinned: false,
          expectedRevision: 1,
          mutationId: "unpin-archived-restored-thread",
          now: 600,
        },
      );
      expect(unpinned).toEqual({
        pinned: false,
        pinRevision: 2,
        replayed: false,
      });
      expect(
        inventory.setThreadPinned(fixture.scope, fixture.threadId, {
          pinned: false,
          expectedRevision: 1,
          mutationId: "unpin-archived-restored-thread",
          now: 700,
        }),
      ).toEqual({ pinned: false, pinRevision: 2, replayed: true });
      expect(() =>
        inventory.setThreadPinned(fixture.scope, fixture.threadId, {
          pinned: true,
          expectedRevision: 1,
          mutationId: "stale-pin-revision",
          now: 700,
        }),
      ).toThrowError(
        expect.objectContaining({ code: "pin_revision_conflict" }),
      );
      expect(() =>
        inventory.setThreadPinned(
          { ...fixture.scope, principalId: "foreign-principal" },
          fixture.threadId,
          {
            pinned: true,
            expectedRevision: 0,
            mutationId: "foreign-pin",
            now: 700,
          },
        ),
      ).toThrowError(expect.objectContaining({ code: "not_found" }));
    } finally {
      fixture.database.close();
    }
  });

  it.each([["park", "parked"], ["settle", "settled"]] as const)("reactivates after %s when composer input enters the durable queue", (action, expectedState) => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const before = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: inventory.getInventory(
            fixture.scope,
            fixture.threadId,
          ).inventoryRevision,
          mutationId: "park-before-submit",
          change: { action },
          now: 510,
        },
      );
      expect(before.state.inventoryState).toBe(expectedState);

      const queued = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "parked-submit",
        mutationId: "parked-submit-operation",
        text: "durable initial input",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "submit",
          resolvedDeliveryMode: "submit",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: 1,
        },
        now: 520,
      });
      expect(queued.replayed).toBe(false);
      const active = inventory.getInventory(fixture.scope, fixture.threadId);
      expect(active).toMatchObject({
        inventoryState: "active",
        inventoryRevision: before.state.inventoryRevision + 1,
        stateChangedAt: 520,
      });

      // Provider dispatch may still be waiting; queue admission is the durable
      // Sedes acceptance boundary that consumed the composer input.
      expect(queued.item.state).toBe("pending");
      expect(() => inventory.transitionInventory(fixture.scope, fixture.threadId, {
        change: { action: "settle" }, expectedRevision: active.inventoryRevision, mutationId: randomUUID(), now: 525,
      })).toThrow(/outstanding work/);
      expect(
        queue.claimHead(
          fixture.scope,
          fixture.threadId,
          "parked-submit-anchor",
          530,
        )?.state,
      ).toBe("dispatching");
      queue.markAccepted(fixture.scope, fixture.threadId, queued.item.id, {
        expectedState: "dispatching",
        acceptedAt: 540,
        backendCorrelation: "parked-submit-correlation",
      });
      const settledAgain = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: active.inventoryRevision,
          mutationId: "park-after-submit",
          change: { action },
          now: 550,
        },
      );
      expect(
        queue.enqueue(fixture.scope, fixture.threadId, {
          id: "ignored-parked-submit-replay-id",
          mutationId: "parked-submit-operation",
          text: "durable initial input",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "composer",
            requestedDeliveryMode: "submit",
            resolvedDeliveryMode: "submit",
            expectedThreadRevision: queued.item.requestedThreadRevision!,
            expectedDraftRevision: 1,
          },
          now: 580,
        }),
      ).toMatchObject({ replayed: true, item: { id: queued.item.id } });
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId),
      ).toMatchObject({
        inventoryState: expectedState,
        inventoryRevision: settledAgain.state.inventoryRevision,
        stateChangedAt: 550,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("activates a parked bound thread for a direct agent send while it waits in queue", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const parked = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: inventory.getInventory(
            fixture.scope,
            fixture.threadId,
          ).inventoryRevision,
          mutationId: "park-before-agent-send",
          change: { action: "park" },
          now: 510,
        },
      );
      const queued = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "parked-agent-send",
        mutationId: "parked-agent-send-operation",
        text: "Agent-originated follow-up",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "agent_control",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          initiatingAgentThreadId: fixture.secondThreadId,
        },
        now: 520,
      });
      expect(queued.item).toMatchObject({
        state: "pending",
        initiatingAgentThreadId: fixture.secondThreadId,
        inputOrigin: {
          kind: "agent_message",
          sourceThreadId: fixture.secondThreadId,
        },
      });
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId),
      ).toMatchObject({
        inventoryState: "active",
        inventoryRevision: parked.state.inventoryRevision + 1,
        stateChangedAt: 520,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("leaves a parked bound thread parked when queue admission is rejected", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const parked = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: inventory.getInventory(
            fixture.scope,
            fixture.threadId,
          ).inventoryRevision,
          mutationId: "park-before-rejected-admission",
          change: { action: "park" },
          now: 510,
        },
      );
      expect(() =>
        queue.enqueue(fixture.scope, fixture.threadId, {
          id: "rejected-parked-admission",
          mutationId: "rejected-parked-admission-operation",
          text: "Rejected before admission",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "agent_control",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: threadRevision(fixture) - 1,
            initiatingAgentThreadId: fixture.secondThreadId,
          },
          now: 520,
        }),
      ).toThrow("thread changed before the input could be queued");
      expect(queue.list(fixture.scope, fixture.threadId)).toEqual([]);
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId),
      ).toMatchObject({
        inventoryState: "parked",
        inventoryRevision: parked.state.inventoryRevision,
        stateChangedAt: 510,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("activates a parked unbound thread at first-send acceptance but not on replay", () => {
    const fixture = createFixture();
    try {
      const inventory = new InventoryRepository(fixture.database);
      const creation = new ConversationCreationRepository(fixture.database);
      const bindings = new ConversationBindingRepository(fixture.database);
      const parked = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: inventory.getInventory(
            fixture.scope,
            fixture.threadId,
          ).inventoryRevision,
          mutationId: "park-before-first-send",
          change: { action: "park" },
          now: 510,
        },
      );
      creation.prepare(fixture.scope, fixture.threadId, {
        attemptId: "parked-first-send-attempt",
        mutationId: "parked-first-send-operation",
        expectedThreadRevision: threadRevision(fixture),
        creationKind: "first_input",
        sourceKind: "agent_control",
        initiatingAgentThreadId: fixture.secondThreadId,
        initialInputText: "Start from an agent tool",
        initialAttachmentIds: [],
        backendCreationCorrelation: "parked-first-send-conversation",
        now: 520,
      });
      creation.markExternalCallStarted(
        fixture.scope,
        fixture.threadId,
        "parked-first-send-attempt",
        530,
      );
      creation.recordConversationIdentified(
        fixture.scope,
        fixture.threadId,
        "parked-first-send-attempt",
        {
          backendConversationId: "parked-first-send-conversation",
          opaqueBindingDetail: "parked-first-send-detail",
          reconciliationToken: "parked-first-send-create-token",
          now: 540,
        },
      );
      creation.markFirstSubmissionStarted(
        fixture.scope,
        fixture.threadId,
        "parked-first-send-attempt",
        {
          reconciliationToken: "parked-first-send-submit-token",
          retryAnchor: "parked-first-send-anchor",
          now: 550,
        },
      );
      creation.markAcceptedUnpersisted(
        fixture.scope,
        fixture.threadId,
        "parked-first-send-attempt",
        {
          expected: "first_submission_started",
          acceptedAt: 560,
          reconciliationToken: "parked-first-send-submit-token",
          backendCorrelation: "parked-first-send-operation",
        },
      );
      const active = inventory.getInventory(fixture.scope, fixture.threadId);
      expect(active).toMatchObject({
        inventoryState: "active",
        inventoryRevision: parked.state.inventoryRevision + 1,
        stateChangedAt: 560,
      });

      bindings.bindCreatedConversation(fixture.scope, fixture.threadId, {
        attemptId: "parked-first-send-attempt",
        backendConversationId: "parked-first-send-conversation",
        acceptedAt: 560,
      });
      const settledAgain = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: active.inventoryRevision,
          mutationId: "park-after-first-send",
          change: { action: "park" },
          now: 570,
        },
      );
      expect(() =>
        creation.markAcceptedUnpersisted(
          fixture.scope,
          fixture.threadId,
          "parked-first-send-attempt",
          {
            expected: "first_submission_started",
            acceptedAt: 560,
          },
        ),
      ).toThrow("not in the expected phase");
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId),
      ).toMatchObject({
        inventoryState: "parked",
        inventoryRevision: settledAgain.state.inventoryRevision,
        stateChangedAt: 570,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("activates a parked thread only when a prepared Steer becomes accepted", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const operations = new ConversationOperationRepository(fixture.database);
      const draft = new ConversationDraftRepository(fixture.database).get(
        fixture.scope,
        fixture.threadId,
      );
      const parked = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: inventory.getInventory(
            fixture.scope,
            fixture.threadId,
          ).inventoryRevision,
          mutationId: "park-before-steer",
          change: { action: "park" },
          now: 510,
        },
      );
      const receipt = operations.prepareSteer(fixture.scope, fixture.threadId, {
        mutationId: "parked-steer-operation",
        text: draft.text,
        contextExcerpts: draft.contextExcerpts,
        attachmentIds: [],
        taskReferences: [],
        expectedThreadRevision: threadRevision(fixture),
        expectedDraftRevision: draft.revision,
        now: 520,
      });
      expect(receipt.state).toBe("prepared");
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId).inventoryState,
      ).toBe("parked");

      operations.markSteerSubmissionStarted(
        fixture.scope,
        receipt.mutationId,
        { kind: "turn" as const, turnId: "parked-steer-active-turn" },
      );
      operations.acceptSteer(fixture.scope, receipt.mutationId, 530);
      const active = inventory.getInventory(fixture.scope, fixture.threadId);
      expect(active).toMatchObject({
        inventoryState: "active",
        inventoryRevision: parked.state.inventoryRevision + 1,
        stateChangedAt: 530,
      });

      const settledAgain = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: active.inventoryRevision,
          mutationId: "park-after-steer",
          change: { action: "park" },
          now: 540,
        },
      );
      expect(
        operations.acceptSteer(fixture.scope, receipt.mutationId, 550).state,
      ).toBe("accepted");
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId),
      ).toMatchObject({
        inventoryState: "parked",
        inventoryRevision: settledAgain.state.inventoryRevision,
        stateChangedAt: 540,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("leaves a parked thread parked when a prepared Steer is rejected", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const operations = new ConversationOperationRepository(fixture.database);
      const draft = new ConversationDraftRepository(fixture.database).get(
        fixture.scope,
        fixture.threadId,
      );
      const parked = inventory.transitionInventory(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: inventory.getInventory(
            fixture.scope,
            fixture.threadId,
          ).inventoryRevision,
          mutationId: "park-before-rejected-steer",
          change: { action: "park" },
          now: 510,
        },
      );
      const receipt = operations.prepareSteer(fixture.scope, fixture.threadId, {
        mutationId: "rejected-parked-steer-operation",
        text: draft.text,
        contextExcerpts: draft.contextExcerpts,
        attachmentIds: [],
        taskReferences: [],
        expectedThreadRevision: threadRevision(fixture),
        expectedDraftRevision: draft.revision,
        now: 520,
      });
      operations.rejectSteerBeforeAcceptance(fixture.scope, receipt.mutationId);
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId),
      ).toMatchObject({
        inventoryState: "parked",
        inventoryRevision: parked.state.inventoryRevision,
        stateChangedAt: 510,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("saves, stashes, restores and admits a first composer input at the shared UTF-8 limit", () => {
    const fixture = createFixture();
    try {
      const inventory = new InventoryRepository(fixture.database);
      const service = new InventoryService(inventory, { publishMany() {}, publishApplicationThread() {} });
      const text = "é".repeat(MAXIMUM_THREAD_INPUT_BYTES / 2);
      const saved = service.saveDraft(fixture.scope, fixture.threadId, {
        text, contextExcerpts: [], attachmentIds: [], taskReferenceIds: [],
        expectedRevision: inventory.getDraft(fixture.scope, fixture.threadId).revision,
      }, 310);
      expect(() => service.saveDraft(fixture.scope, fixture.threadId, {
        text: text + "x", contextExcerpts: [], attachmentIds: [], taskReferenceIds: [], expectedRevision: saved.revision,
      }, 311)).toThrow("Draft exceeds its 262144-byte limit.");
      expect(inventory.getDraft(fixture.scope, fixture.threadId)).toEqual(saved);
      const stashed = service.stashDraft(fixture.scope, fixture.threadId, {
        expectedDraftRevision: saved.revision, mutationId: randomUUID(),
      }, 312);
      expect(stashed.stash.text).toBe(text);
      const restored = service.restoreStash(fixture.scope, fixture.threadId, stashed.stash.id, {
        expectedDraftRevision: stashed.draft.revision, mutationId: randomUUID(),
      }, 313);
      expect(restored.draft.text).toBe(text);
      const prepared = new ConversationCreationRepository(fixture.database).prepare(fixture.scope, fixture.threadId, {
        attemptId: randomUUID(), mutationId: randomUUID(), expectedThreadRevision: threadRevision(fixture),
        creationKind: "first_input", sourceKind: "composer", initialInputText: restored.draft.text,
        initialContextExcerpts: [], initialAttachmentIds: [], initialTaskReferences: [],
        expectedDraftRevision: restored.draft.revision, backendCreationCorrelation: randomUUID(), now: 314,
      });
      expect(prepared.initialInputText).toBe(text);
      expect(inventory.getDraft(fixture.scope, fixture.threadId).text).toBe("");
    } finally { fixture.database.close(); }
  });

  it("bounds serialized stash overlays without consuming the rejected draft or admitting another principal", () => {
    const fixture = createFixture();
    try {
      const inventory = new InventoryRepository(fixture.database);
      const service = new InventoryService(inventory, { publishMany() {}, publishApplicationThread() {} });
      const text = "\u0001".repeat(MAXIMUM_THREAD_INPUT_BYTES);
      for (let index = 0; index < 5; index++) {
        const saved = service.saveDraft(fixture.scope, fixture.threadId, {
          text, contextExcerpts: [], attachmentIds: [], taskReferenceIds: [],
          expectedRevision: inventory.getDraft(fixture.scope, fixture.threadId).revision,
        }, 310 + index);
        service.stashDraft(fixture.scope, fixture.threadId, {
          expectedDraftRevision: saved.revision, mutationId: randomUUID(),
        }, 320 + index);
      }
      const stashes = inventory.listStashes(fixture.scope, fixture.threadId);
      expect(stashes).toHaveLength(5);
      expect(Buffer.byteLength(JSON.stringify(stashes))).toBeLessThan(MAXIMUM_THREAD_STASH_BYTES);
      const saved = service.saveDraft(fixture.scope, fixture.threadId, {
        text, selectedSkillId: "retained-skill", contextExcerpts: [], attachmentIds: [], taskReferenceIds: [],
        expectedRevision: inventory.getDraft(fixture.scope, fixture.threadId).revision,
      }, 330);
      const mutationId = randomUUID();
      expect(() => service.stashDraft(fixture.scope, fixture.threadId, {
        expectedDraftRevision: saved.revision, mutationId,
      }, 331)).toThrow("8 MiB prompt stash storage limit");
      expect(inventory.getDraft(fixture.scope, fixture.threadId)).toEqual(saved);
      expect(inventory.listStashes(fixture.scope, fixture.threadId)).toEqual(stashes);
      expect(fixture.database.prepare("SELECT 1 FROM mutation_receipts WHERE mutation_id = ?").get(mutationId)).toBeUndefined();
      const foreignScope = { ...fixture.scope, principalId: "other-principal" };
      expect(() => inventory.listStashes(foreignScope, fixture.threadId)).toThrow("The thread was not found.");
      expect(() => service.stashDraft(foreignScope, fixture.threadId, {
        expectedDraftRevision: saved.revision, mutationId: randomUUID(),
      }, 332)).toThrow("The thread draft was not found.");
      expect(inventory.getDraft(fixture.scope, fixture.threadId)).toEqual(saved);
      expect(inventory.listStashes(fixture.scope, fixture.threadId)).toEqual(stashes);
    } finally { fixture.database.close(); }
  });

  it("persists, stashes, and restores an annotated context-only composer snapshot", () => {
    const fixture = createFixture();
    try {
      const inventory = new InventoryRepository(fixture.database);
      const excerpt = {
        id: "018f47cb-5f45-7f93-8d8d-bdb808b1f011",
        excerpt: "const answer = 42;",
        note: "Please explain this line.",
        source: {
          kind: "conversation_message" as const,
          itemId: "normalized-user-message-1",
          itemRevision: 4,
        },
        locator: {
          kind: "text_quote" as const,
          prefix: "Earlier: ",
          suffix: " Later.",
        },
      };
      const saved = inventory.saveDraft(fixture.scope, fixture.threadId, {
        text: "",
        contextExcerpts: [excerpt],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: 1,
        now: 310,
      });
      expect(saved.contextExcerpts).toEqual([excerpt]);
      const bindings = new ConversationBindingRepository(fixture.database);
      expect(() =>
        bindings.moveUnboundThreadWorkspace(fixture.scope, fixture.threadId, {
          workspaceId: fixture.secondWorkspaceId,
          expectedThreadRevision: threadRevision(fixture),
          mutationId: "move-with-active-context",
          now: 315,
        }),
      ).toThrow("Remove this draft's context excerpts");

      const stashed = inventory.stashDraft(fixture.scope, fixture.threadId, {
        expectedDraftRevision: saved.revision,
        mutationId: "stash-context-only",
        maximumStashes: 50,
        now: 320,
      });
      expect(stashed.stash).toMatchObject({
        text: "",
        contextExcerpts: [excerpt],
      });
      expect(stashed.draft.contextExcerpts).toEqual([]);

      const duplicateDraft = inventory.saveDraft(
        fixture.scope,
        fixture.threadId,
        {
          text: "",
          contextExcerpts: [excerpt],
          attachmentIds: [],
          taskReferenceIds: [],
          expectedRevision: stashed.draft.revision,
          now: 322,
        },
      );
      const service = new InventoryService(inventory, {
        publishMany() {},
        publishApplicationThread() {},
      });
      expect(() =>
        service.restoreStash(
          fixture.scope,
          fixture.threadId,
          stashed.stash.id,
          {
            expectedDraftRevision: duplicateDraft.revision,
            mutationId: "restore-duplicate-context",
          },
          323,
        ),
      ).toThrow(
        new DomainError(
          "invalid_transition",
          "The stashed prompt contains a context excerpt already in the draft.",
        ),
      );
      const clearedDraft = inventory.saveDraft(
        fixture.scope,
        fixture.threadId,
        {
          text: "",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferenceIds: [],
          expectedRevision: duplicateDraft.revision,
          now: 324,
        },
      );
      expect(() =>
        bindings.moveUnboundThreadWorkspace(fixture.scope, fixture.threadId, {
          workspaceId: fixture.secondWorkspaceId,
          expectedThreadRevision: threadRevision(fixture),
          mutationId: "move-with-stashed-context",
          now: 325,
        }),
      ).toThrow("Remove this draft's context excerpts");

      const restored = inventory.restoreStash(
        fixture.scope,
        fixture.threadId,
        stashed.stash.id,
        {
          expectedDraftRevision: clearedDraft.revision,
          mutationId: "restore-context-only",
          now: 330,
        },
      );
      expect(restored.draft).toMatchObject({
        text: "",
        contextExcerpts: [excerpt],
      });
      expect(inventory.listStashes(fixture.scope, fixture.threadId)).toEqual(
        [],
      );
    } finally {
      fixture.database.close();
    }
  });

  it("reports the restored context excerpt count limit as a domain error", () => {
    const fixture = createFixture();
    try {
      const inventory = new InventoryRepository(fixture.database);
      const excerpts = Array.from({ length: 16 }, (_, index) => ({
        id: `018f47cb-5f45-7f93-8d8d-${String(index + 1).padStart(12, "0")}`,
        excerpt: `selected text ${index + 1}`,
        source: {
          kind: "workspace_file" as const,
          rootId: "primary" as const,
          path: "src/example.ts",
          revision: "revision-1",
        },
        locator: {
          kind: "line_range" as const,
          startLine: index + 1,
          endLine: index + 1,
        },
      }));
      const saved = inventory.saveDraft(fixture.scope, fixture.threadId, {
        text: "",
        contextExcerpts: excerpts,
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: 1,
        now: 331,
      });
      const stashed = inventory.stashDraft(fixture.scope, fixture.threadId, {
        expectedDraftRevision: saved.revision,
        mutationId: "stash-maximum-context",
        maximumStashes: 50,
        now: 332,
      });
      const current = inventory.saveDraft(fixture.scope, fixture.threadId, {
        text: "",
        contextExcerpts: [
          {
            ...excerpts[0]!,
            id: "018f47cb-5f45-7f93-8d8d-999999999999",
          },
        ],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: stashed.draft.revision,
        now: 333,
      });
      const service = new InventoryService(inventory, {
        publishMany() {},
        publishApplicationThread() {},
      });

      expect(() =>
        service.restoreStash(
          fixture.scope,
          fixture.threadId,
          stashed.stash.id,
          {
            expectedDraftRevision: current.revision,
            mutationId: "restore-too-many-context",
          },
          334,
        ),
      ).toThrow(
        new DomainError(
          "invalid_transition",
          "A draft can contain at most 16 context excerpts.",
        ),
      );
    } finally {
      fixture.database.close();
    }
  });

  it("maps corrupt steering context receipts to a domain conflict", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const drafts = new ConversationDraftRepository(fixture.database);
      const draft = drafts.get(fixture.scope, fixture.threadId);
      const operations = new ConversationOperationRepository(fixture.database);
      operations.prepareSteer(fixture.scope, fixture.threadId, {
        mutationId: "corrupt-steer-context",
        text: draft.text,
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        expectedThreadRevision: threadRevision(fixture),
        expectedDraftRevision: draft.revision,
        now: 340,
      });
      const row = fixture.database
        .prepare(
          `SELECT result_json AS resultJson
           FROM mutation_receipts
           WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?`,
        )
        .get(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          "corrupt-steer-context",
        ) as { resultJson: string };
      const result = JSON.parse(row.resultJson) as Record<string, unknown>;
      result.contextExcerpts = [{ id: "not-an-excerpt" }];
      fixture.database
        .prepare(
          `UPDATE mutation_receipts SET result_json = ?
           WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?`,
        )
        .run(
          JSON.stringify(result),
          fixture.scope.tenantId,
          fixture.scope.principalId,
          "corrupt-steer-context",
        );

      expect(() =>
        operations.getSteer(fixture.scope, "corrupt-steer-context"),
      ).toThrow(
        new DomainError(
          "conflict",
          "The steering operation receipt is corrupt.",
        ),
      );
    } finally {
      fixture.database.close();
    }
  });

  it("materializes current task state atomically and preserves accepted replays after deletion", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const tasks = new TaskRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const acceptedTask = tasks.create(fixture.scope, {
        title: "Draft label",
        details: "Draft details",
        scope: { kind: "global" },
        mutationId: "task-context-create-accepted",
        now: 560,
      });
      const draft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [acceptedTask.id],
        expectedRevision: drafts.get(fixture.scope, fixture.threadId).revision,
        now: 561,
      });
      expect(draft.taskReferences).toEqual([
        { taskId: acceptedTask.id, titleSnapshot: "Draft label" },
      ]);
      tasks.update(fixture.scope, acceptedTask.id, {
        title: "Current title",
        details: "Current details",
        expectedRevision: acceptedTask.revision,
        mutationId: "task-context-update-accepted",
        now: 562,
      });
      const request = {
        mutationId: "task-context-enqueue-accepted",
        text: draft.text,
        contextExcerpts: draft.contextExcerpts,
        attachmentIds: draft.attachments.map(({ id }) => id),
        taskReferences: draft.taskReferences,
        source: {
          kind: "composer" as const,
          requestedDeliveryMode: "queue" as const,
          resolvedDeliveryMode: "queue" as const,
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: draft.revision,
        },
        now: 563,
      };
      const accepted = queue.enqueue(fixture.scope, fixture.threadId, request);
      expect(accepted.item).toMatchObject({
        requestedDeliveryMode: "queue",
        resolvedDeliveryMode: "queue",
        requestedThreadRevision: request.source.expectedThreadRevision,
        requestedDraftRevision: request.source.expectedDraftRevision,
      });
      expect(() =>
        fixture.database
          .prepare(
            `UPDATE queued_inputs SET requested_delivery_mode = NULL
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            accepted.item.id,
          ),
      ).toThrow();
      expect(accepted.item.taskContexts).toMatchObject([
        {
          id: acceptedTask.id,
          title: "Current title",
          details: "Current details",
          revision: 1,
        },
      ]);
      expect(tasks.remove(fixture.scope, acceptedTask.id)).toBe(true);
      expect(
        queue.findComposerDeliveryReplay(fixture.scope, fixture.threadId, {
          mutationId: request.mutationId,
          requestedDeliveryMode: "queue",
          expectedThreadRevision: request.source.expectedThreadRevision,
          expectedDraftRevision: request.source.expectedDraftRevision,
        }),
      ).toEqual(accepted.item);
      expect(() =>
        queue.findComposerDeliveryReplay(fixture.scope, fixture.threadId, {
          mutationId: request.mutationId,
          requestedDeliveryMode: "submit",
          expectedThreadRevision: request.source.expectedThreadRevision,
          expectedDraftRevision: request.source.expectedDraftRevision,
        }),
      ).toThrow("delivery mutation ID was reused");
      expect(() =>
        queue.findComposerDeliveryReplay(fixture.scope, fixture.threadId, {
          mutationId: request.mutationId,
          requestedDeliveryMode: "queue",
          expectedThreadRevision: request.source.expectedThreadRevision + 1,
          expectedDraftRevision: request.source.expectedDraftRevision,
        }),
      ).toThrow("delivery mutation ID was reused");
      expect(
        queue.enqueue(fixture.scope, fixture.threadId, {
          ...request,
          id: "ignored-task-context-replay-id",
          now: 999,
        }),
      ).toMatchObject({
        replayed: true,
        item: {
          taskContexts: [{ id: acceptedTask.id, title: "Current title" }],
        },
      });

      const missingTask = tasks.create(fixture.scope, {
        title: "Will disappear",
        scope: { kind: "global" },
        mutationId: "task-context-create-missing",
        now: 570,
      });
      const missingDraft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [missingTask.id],
        expectedRevision: drafts.get(fixture.scope, fixture.threadId).revision,
        now: 571,
      });
      tasks.remove(fixture.scope, missingTask.id);
      const retained = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "Still keep the stale chip",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [missingTask.id],
        expectedRevision: missingDraft.revision,
        now: 572,
      });
      expect(retained.taskReferences).toEqual(missingDraft.taskReferences);
      expect(() =>
        queue.enqueue(fixture.scope, fixture.threadId, {
          mutationId: "task-context-enqueue-missing",
          text: retained.text,
          contextExcerpts: retained.contextExcerpts,
          attachmentIds: [],
          taskReferences: retained.taskReferences,
          source: {
            kind: "composer",
            requestedDeliveryMode: "queue",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: threadRevision(fixture),
            expectedDraftRevision: retained.revision,
          },
          now: 573,
        }),
      ).toThrow(
        new DomainError(
          "task_reference_unresolved",
          "An attached task no longer exists. Remove the missing task before sending.",
        ),
      );
      expect(drafts.get(fixture.scope, fixture.threadId)).toEqual(retained);
      expect(queue.list(fixture.scope, fixture.threadId)).toMatchObject([
        { mutationId: "task-context-enqueue-accepted" },
      ]);
    } finally {
      fixture.database.close();
    }
  });

  it("persists an exact target-bound composer Steer intent", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const drafts = new ConversationDraftRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const draft = drafts.get(fixture.scope, fixture.threadId);
      const request = {
        mutationId: "target-bound-steer-intent",
        text: draft.text,
        contextExcerpts: draft.contextExcerpts,
        attachmentIds: draft.attachments.map(({ id }) => id),
        taskReferences: draft.taskReferences,
        source: {
          kind: "composer" as const,
          requestedDeliveryMode: "steer" as const,
          resolvedDeliveryMode: "steer" as const,
          requestedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
          resolvedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: draft.revision,
        },
        now: 580,
      };

      const accepted = queue.enqueue(fixture.scope, fixture.threadId, request);
      expect(accepted.item).toMatchObject({
        requestedDeliveryMode: "steer",
        resolvedDeliveryMode: "steer",
        requestedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
        resolvedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
        state: "pending",
        deliveryMode: null,
      });
      expect(() =>
        fixture.database
          .prepare(
            `UPDATE queued_inputs SET resolved_delivery_mode = NULL
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            accepted.item.id,
          ),
      ).toThrow();
      expect(() =>
        fixture.database
          .prepare(
            `UPDATE queued_inputs SET resolved_steer_target_json = NULL
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            accepted.item.id,
          ),
      ).toThrow();
      expect(
        queue.claimHead(
          fixture.scope,
          fixture.threadId,
          "submission-anchor-must-not-claim-steer",
          581,
        ),
      ).toBeUndefined();
      expect(
        queue.get(fixture.scope, fixture.threadId, accepted.item.id),
      ).toMatchObject({ state: "pending", deliveryMode: null });
      expect(
        fixture.database
          .prepare(
            `SELECT requested_delivery_mode AS requestedDeliveryMode,
              requested_steer_target_json AS requestedSteerTargetJson
             FROM queued_inputs
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .get(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            accepted.item.id,
          ),
      ).toEqual({
        requestedDeliveryMode: "queue",
        requestedSteerTargetJson: JSON.stringify({ kind: "turn", turnId: "active-turn-1" }),
      });
      expect(
        queue.findComposerDeliveryReplay(fixture.scope, fixture.threadId, {
          mutationId: request.mutationId,
          requestedDeliveryMode: "steer",
          requestedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
          expectedThreadRevision: request.source.expectedThreadRevision,
          expectedDraftRevision: request.source.expectedDraftRevision,
        }),
      ).toEqual(accepted.item);
      expect(() =>
        queue.findComposerDeliveryReplay(fixture.scope, fixture.threadId, {
          mutationId: request.mutationId,
          requestedDeliveryMode: "steer",
          requestedSteerTarget: { kind: "turn" as const, turnId: "different-active-turn" },
          expectedThreadRevision: request.source.expectedThreadRevision,
          expectedDraftRevision: request.source.expectedDraftRevision,
        }),
      ).toThrow("delivery mutation ID was reused");
      expect(() =>
        queue.enqueue(fixture.scope, fixture.threadId, {
          ...request,
          source: {
            ...request.source,
            requestedSteerTarget: { kind: "turn" as const, turnId: "different-active-turn" },
            resolvedSteerTarget: { kind: "turn" as const, turnId: "different-active-turn" },
          },
          now: 999,
        }),
      ).toThrow("queue mutation ID was reused");
      expect(() =>
        fixture.database
          .prepare(
            `UPDATE queued_inputs SET requested_delivery_mode = 'submit'
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            accepted.item.id,
          ),
      ).toThrow();
    } finally {
      fixture.database.close();
    }
  });

  it("preserves a blocked Steer draft until the ordinary Submit releases its claim", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const drafts = new ConversationDraftRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const firstDraft = drafts.get(fixture.scope, fixture.threadId);
      const ordinary = queue.enqueue(fixture.scope, fixture.threadId, {
        mutationId: "ordinary-queue-before-steer",
        text: firstDraft.text,
        contextExcerpts: firstDraft.contextExcerpts,
        attachmentIds: firstDraft.attachments.map(({ id }) => id),
        taskReferences: firstDraft.taskReferences,
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: firstDraft.revision,
        },
        now: 590,
      }).item;
      expect(queue.hasSteerBlockingInput(fixture.scope, fixture.threadId)).toBe(false);
      queue.claimHead(fixture.scope, fixture.threadId, "claimed", 590);
      const emptyDraft = drafts.get(fixture.scope, fixture.threadId);
      const steerDraft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "Apply this correction now",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: emptyDraft.revision,
        now: 591,
      });

      const admit = () => queue.enqueue(fixture.scope, fixture.threadId, {
        mutationId: "steer-behind-queue",
        text: steerDraft.text,
        contextExcerpts: steerDraft.contextExcerpts,
        attachmentIds: steerDraft.attachments.map(({ id }) => id),
        taskReferences: steerDraft.taskReferences,
        source: {
          kind: "composer",
          requestedDeliveryMode: "steer",
          resolvedDeliveryMode: "steer",
          requestedSteerTarget: { kind: "turn", turnId: "active-turn-1" },
          resolvedSteerTarget: { kind: "turn", turnId: "active-turn-1" },
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: steerDraft.revision,
        },
        now: 592,
      });
      expect(admit).toThrow(SteerBlockedByEarlierInputError);
      expect(drafts.get(fixture.scope, fixture.threadId)).toEqual(steerDraft);
      expect(queue.handleInvalidState(fixture.scope, fixture.threadId, ordinary.id, {
        now: 592, diagnostic: "Still running", retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
      })).toMatchObject({
        state: "pending", deliveryMode: null, reconciliationToken: null, retryAnchor: null,
        dispatchStartedAt: null, invalidStateRequeues: 1,
      });
      const steer = admit().item;
      expect(drafts.get(fixture.scope, fixture.threadId)).toMatchObject({ text: "", revision: steerDraft.revision + 1 });
      expect(queue.findActiveHead(fixture.scope, fixture.threadId)?.id).toBe(ordinary.id);
      expect(queue.findDispatchHead(fixture.scope, fixture.threadId)?.id).toBe(steer.id);
      expect(queue.claimHead(fixture.scope, fixture.threadId, "must-yield", 593)).toBeUndefined();
      queue.demotePendingRequestedSteer(fixture.scope, fixture.threadId, steer.id, { now: 594 });
      expect(queue.list(fixture.scope, fixture.threadId)).toMatchObject([
        { id: ordinary.id, sequence: 1, state: "pending", text: firstDraft.text },
        { id: steer.id, sequence: 2, state: "pending", text: steerDraft.text, resolvedDeliveryMode: "queue",
          requestedSteerTarget: { kind: "turn", turnId: "active-turn-1" } },
      ]);
      expect(queue.claimHead(fixture.scope, fixture.threadId, "fallback", 595)?.id).toBe(ordinary.id);
      expect(queue.handleInvalidState(fixture.scope, fixture.threadId, ordinary.id, {
        now: 596, diagnostic: "Still running", retryPolicy: DEFAULT_QUEUE_RETRY_POLICY,
      })).toMatchObject({ state: "retry_wait" });
      expect(queue.hasSteerBlockingInput(fixture.scope, fixture.threadId)).toBe(true);
    } finally {
      fixture.database.close();
    }
  });

  it("allows resolved Steers to stack even when Send supplied the first intent", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const drafts = new ConversationDraftRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const firstDraft = drafts.get(fixture.scope, fixture.threadId);
      const first = queue.enqueue(fixture.scope, fixture.threadId, {
        mutationId: "send-resolved-steer-1",
        text: firstDraft.text,
        contextExcerpts: firstDraft.contextExcerpts,
        attachmentIds: firstDraft.attachments.map(({ id }) => id),
        taskReferences: firstDraft.taskReferences,
        source: {
          kind: "composer",
          requestedDeliveryMode: "submit",
          resolvedDeliveryMode: "steer",
          resolvedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: firstDraft.revision,
        },
        now: 593,
      });
      const emptyDraft = drafts.get(fixture.scope, fixture.threadId);
      const secondDraft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "Stack this behind the first resolved Steer",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: emptyDraft.revision,
        now: 594,
      });

      const second = queue.enqueue(fixture.scope, fixture.threadId, {
        mutationId: "explicit-steer-2",
        text: secondDraft.text,
        contextExcerpts: secondDraft.contextExcerpts,
        attachmentIds: secondDraft.attachments.map(({ id }) => id),
        taskReferences: secondDraft.taskReferences,
        source: {
          kind: "composer",
          requestedDeliveryMode: "steer",
          requestedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
          resolvedDeliveryMode: "steer",
          resolvedSteerTarget: { kind: "turn" as const, turnId: "active-turn-1" },
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: secondDraft.revision,
        },
        now: 595,
      });

      expect(queue.list(fixture.scope, fixture.threadId)).toMatchObject([
        { id: first.item.id, resolvedDeliveryMode: "steer" },
        { id: second.item.id, resolvedDeliveryMode: "steer" },
      ]);
    } finally {
      fixture.database.close();
    }
  });

  it("snapshots task context when accepting a first-input creation attempt", () => {
    const fixture = createFixture();
    try {
      const tasks = new TaskRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const creation = new ConversationCreationRepository(fixture.database);
      const task = tasks.create(fixture.scope, {
        title: "Creation draft label",
        details: "Creation draft details",
        scope: { kind: "global" },
        mutationId: "creation-task-context-create",
        now: 580,
      });
      const draft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [task.id],
        expectedRevision: drafts.get(fixture.scope, fixture.threadId).revision,
        now: 581,
      });
      tasks.update(fixture.scope, task.id, {
        title: "Creation current title",
        details: "Creation current details",
        expectedRevision: task.revision,
        mutationId: "creation-task-context-update",
        now: 582,
      });
      const request = {
        attemptId: "creation-task-context-attempt",
        mutationId: "creation-task-context-prepare",
        expectedThreadRevision: 0,
        creationKind: "first_input" as const,
        sourceKind: "composer" as const,
        initialInputText: draft.text,
        initialContextExcerpts: draft.contextExcerpts,
        initialAttachmentIds: draft.attachments.map(({ id }) => id),
        initialTaskReferences: draft.taskReferences,
        expectedDraftRevision: draft.revision,
        backendCreationCorrelation: "creation-task-context-correlation",
        now: 583,
      };
      const prepared = creation.prepare(
        fixture.scope,
        fixture.threadId,
        request,
      );
      expect(prepared.initialTaskContexts).toMatchObject([
        {
          id: task.id,
          title: "Creation current title",
          details: "Creation current details",
          revision: 1,
        },
      ]);
      tasks.remove(fixture.scope, task.id);
      expect(
        creation.prepare(fixture.scope, fixture.threadId, {
          ...request,
          now: 999,
        }),
      ).toEqual(prepared);
    } finally {
      fixture.database.close();
    }
  });

  it("retains 16 thread and task references through draft, stash, queue, replay and restore", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const inventory = new InventoryRepository(fixture.database);
      const service = new InventoryService(inventory, { publishMany() {}, publishApplicationThread() {} });
      const tasks = new TaskRepository(fixture.database);
      const selected = Array.from({ length: 16 }, (_, index) => tasks.create(fixture.scope, {
        title: `Selected task ${index + 1}`, details: `Captured details ${index + 1}`,
        scope: { kind: "global" }, mutationId: randomUUID(), now: 560 + index,
      }));
      const references = selected.map((_, index) => ({ threadId: randomUUID(), title: `Reference ${index + 1}` }));
      const text = formatThreadReferenceText("Preserve these selections 🌍", references);
      const saved = service.saveDraft(fixture.scope, fixture.threadId, {
        text, contextExcerpts: [], attachmentIds: [], taskReferenceIds: selected.map(({ id }) => id),
        expectedRevision: inventory.getDraft(fixture.scope, fixture.threadId).revision,
      }, 580);
      expect(inventory.getDraft(fixture.scope, fixture.threadId)).toEqual(saved);
      const stashed = service.stashDraft(fixture.scope, fixture.threadId, {
        expectedDraftRevision: saved.revision, mutationId: randomUUID(),
      }, 581);
      expect(stashed.stash).toMatchObject({ text, taskReferences: saved.taskReferences });
      const restored = service.restoreStash(fixture.scope, fixture.threadId, stashed.stash.id, {
        expectedDraftRevision: stashed.draft.revision, mutationId: randomUUID(),
      }, 582);
      const queue = new QueuedInputRepository(fixture.database);
      const mutationId = randomUUID();
      const expectedThreadRevision = threadRevision(fixture);
      const accepted = queue.enqueue(fixture.scope, fixture.threadId, {
        mutationId, text: restored.draft.text, contextExcerpts: [], attachmentIds: [],
        taskReferences: restored.draft.taskReferences,
        source: { kind: "composer", requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue",
          expectedThreadRevision, expectedDraftRevision: restored.draft.revision }, now: 583,
      }).item;
      expect(accepted.taskContexts.map(({ id }) => id)).toEqual(selected.map(({ id }) => id));
      expect(queue.list(fixture.scope, fixture.threadId)[0]).toEqual(accepted);
      expect(queue.findComposerDeliveryReplay(fixture.scope, fixture.threadId, {
        mutationId, requestedDeliveryMode: "queue", expectedThreadRevision,
        expectedDraftRevision: restored.draft.revision,
      })).toEqual(accepted);
      const recovered = queue.restoreIdempotently(fixture.scope, fixture.threadId, accepted.id, {
        mutationId: randomUUID(), expectedThreadRevision: threadRevision(fixture),
        expectedDraftRevision: inventory.getDraft(fixture.scope, fixture.threadId).revision, now: 584,
      });
      expect(recovered.draft.taskReferences).toEqual(saved.taskReferences);
      expect(splitThreadReferenceText(recovered.draft.text)).toEqual({ text: "Preserve these selections 🌍", references });
    } finally { fixture.database.close(); }
  });

  it.each([0, 1])("uses canonical 16-task byte accounting at the exact acceptance boundary (extra bytes: %s)", (extraByte) => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const tasks = new TaskRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const queue = new QueuedInputRepository(fixture.database);
      const taskContexts = Array.from({ length: 16 }, (_, index) => `task-${index + 1}`).map(
        (suffix, index) =>
          materializeTaskContext(
            presentTask(
              tasks.create(fixture.scope, {
                title: `Boundary ${suffix}`,
                details: `${suffix}:`.padEnd(12_250, "d"),
                scope: { kind: "global" },
                mutationId: `task-context-boundary-create-${suffix}`,
                now: 590 + index,
              }),
            ),
          ),
      );
      const taskBytes = composerInputUtf8Bytes({
        text: "",
        contextExcerpts: [],
        taskContexts,
      });
      const text = "x".repeat(
        MAXIMUM_THREAD_INPUT_BYTES - taskBytes + extraByte,
      );
      expect(
        composerInputUtf8Bytes({
          text,
          contextExcerpts: [],
          taskContexts,
        }),
      ).toBe(MAXIMUM_THREAD_INPUT_BYTES + extraByte);
      const draft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text,
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: taskContexts.map(({ id }) => id),
        expectedRevision: drafts.get(fixture.scope, fixture.threadId)
          .revision,
        now: 592,
      });
      const enqueue = () =>
        queue.enqueue(fixture.scope, fixture.threadId, {
          mutationId: `task-context-boundary-enqueue-${extraByte}`,
          text: draft.text,
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: draft.taskReferences,
          source: {
            kind: "composer",
            requestedDeliveryMode: "queue",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: threadRevision(fixture),
            expectedDraftRevision: draft.revision,
          },
          now: 593,
        });
      if (extraByte === 0) {
        expect(enqueue().item.taskContexts).toEqual(taskContexts);
        expect(queue.list(fixture.scope, fixture.threadId)).toHaveLength(1);
      } else {
        expect(enqueue).toThrow(
          new DomainError(
            "task_context_too_large",
            "The attached task content is too large to send. Remove a task or shorten its details.",
          ),
        );
        expect(queue.list(fixture.scope, fixture.threadId)).toEqual([]);
        expect(drafts.get(fixture.scope, fixture.threadId)).toEqual(draft);
      }
    } finally {
      fixture.database.close();
    }
  });

  it("links an already-materialized descendant subtree when an imported parent resolves", () => {
    const fixture = createFixture();
    try {
      const bindings = bindDiscovered(fixture);
      bindings.bindDiscoveredConversation(
        fixture.scope,
        fixture.secondThreadId,
        {
          backendConversationId: `session-${fixture.secondThreadId}`,
          now: 510,
        },
      );
      const lineage = new ThreadLineageRepository(fixture.database);
      lineage.recordImportedNativeOrigin(fixture.scope, {
        childThreadId: fixture.secondThreadId,
        providerParentBackendConversationId: `session-${fixture.threadId}`,
        sourceTurnState: "unresolved",
        branchMethod: "provider_native",
        now: 520,
      });
      const secondDefinition = bindings.findThreadDefinition(
        fixture.scope,
        fixture.secondThreadId,
      )!;
      const grandchild = bindings.createUnboundThread(fixture.scope, {
        workspaceId: fixture.workspaceId,
        connectionProfileId: secondDefinition.connectionProfileId,
        title: "Already imported grandchild",
        now: 530,
      });
      bindings.bindDiscoveredConversation(fixture.scope, grandchild.id, {
        backendConversationId: `session-${grandchild.id}`,
        now: 531,
      });
      lineage.recordImportedNativeOrigin(fixture.scope, {
        childThreadId: grandchild.id,
        providerParentBackendConversationId: `session-${fixture.secondThreadId}`,
        sourceThreadId: fixture.secondThreadId,
        sourceTurnState: "unresolved",
        branchMethod: "provider_native",
        now: 532,
      });

      expect(
        lineage.listDescendants(fixture.scope, fixture.threadId, { limit: 10 })
          .descendants,
      ).toEqual([]);
      expect(
        lineage
          .listDescendants(fixture.scope, fixture.secondThreadId, { limit: 10 })
          .descendants.map(({ childThreadId }) => childThreadId),
      ).toEqual([grandchild.id]);

      lineage.reconcileImportedNativeSource(
        fixture.scope,
        fixture.secondThreadId,
        {
          providerParentBackendConversationId: `session-${fixture.threadId}`,
          sourceThreadId: fixture.threadId,
          sourceTurnState: "unresolved",
          now: 540,
        },
      );

      expect(
        lineage
          .listDescendants(fixture.scope, fixture.threadId, { limit: 10 })
          .descendants.map(({ childThreadId }) => childThreadId),
      ).toEqual([grandchild.id, fixture.secondThreadId]);
      expect(
        fixture.database
          .prepare(
            `SELECT depth FROM thread_lineage_closure
             WHERE tenant_id = ? AND owner_principal_id = ?
               AND ancestor_thread_id = ? AND descendant_thread_id = ?`,
          )
          .get(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.threadId,
            grandchild.id,
          ),
      ).toEqual({ depth: 2 });
    } finally {
      fixture.database.close();
    }
  });

  it("keeps an unresolved imported parent top-level until reconciliation without overriding explicit placement", () => {
    const fixture = createFixture();
    try {
      const bindings = bindDiscovered(fixture);
      bindings.bindDiscoveredConversation(
        fixture.scope,
        fixture.secondThreadId,
        {
          backendConversationId: `session-${fixture.secondThreadId}`,
          now: 510,
        },
      );
      const lineage = new ThreadLineageRepository(fixture.database);
      const imported = lineage.recordImportedNativeOrigin(fixture.scope, {
        childThreadId: fixture.secondThreadId,
        providerParentBackendConversationId: `session-${fixture.threadId}`,
        sourceTurnState: "unresolved",
        branchMethod: "provider_native",
        now: 520,
      });
      expect(imported).toMatchObject({
        sourceThreadState: "unresolved",
        sourceThreadId: null,
      });
      expect(
        lineage.getPlacement(fixture.scope, fixture.secondThreadId),
      ).toMatchObject({
        placementMode: "top_level",
        placementState: "default",
        revision: 0,
      });
      expect(() =>
        lineage.updatePlacement(fixture.scope, fixture.secondThreadId, {
          placementMode: "nested_under_source",
          expectedRevision: 0,
          mutationId: "invalid-unresolved-nesting",
          now: 530,
        }),
      ).toThrow("cannot nest under an unresolved source");

      const explicit = lineage.updatePlacement(
        fixture.scope,
        fixture.secondThreadId,
        {
          placementMode: "top_level",
          expectedRevision: 0,
          mutationId: "explicit-top-level",
          now: 540,
        },
      );
      expect(() =>
        lineage.reconcileImportedNativeSource(
          fixture.scope,
          fixture.secondThreadId,
          {
            providerParentBackendConversationId: "changed-native-parent",
            sourceThreadId: fixture.threadId,
            sourceTurnState: "unresolved",
            now: 545,
          },
        ),
      ).toThrow("provider parent evidence changed");
      lineage.reconcileImportedNativeSource(
        fixture.scope,
        fixture.secondThreadId,
        {
          providerParentBackendConversationId: `session-${fixture.threadId}`,
          sourceThreadId: fixture.threadId,
          sourceTurnState: "unresolved",
          now: 550,
        },
      );
      expect(
        lineage.getPlacement(fixture.scope, fixture.secondThreadId),
      ).toEqual(explicit);
      expect(
        lineage.reconcileImportedNativeSource(
          fixture.scope,
          fixture.secondThreadId,
          {
            providerParentBackendConversationId: `session-${fixture.threadId}`,
            sourceThreadId: fixture.threadId,
            sourceTurnState: "resolved",
            sourceTurnId: "later-resolved-turn",
            now: 555,
          },
        ),
      ).toMatchObject({
        sourceThreadState: "resolved",
        sourceTurnState: "resolved",
        sourceTurnId: "later-resolved-turn",
      });

      lineage.updatePlacement(fixture.scope, fixture.secondThreadId, {
        placementMode: "nested_under_source",
        expectedRevision: 1,
        mutationId: "explicit-nested",
        now: 560,
      });
      expect(
        lineage.updatePlacement(fixture.scope, fixture.secondThreadId, {
          placementMode: "top_level",
          expectedRevision: 0,
          mutationId: "explicit-top-level",
          now: 540,
        }),
      ).toEqual(explicit);
      const secondDefinition = bindings.findThreadDefinition(
        fixture.scope,
        fixture.secondThreadId,
      )!;
      const grandchild = bindings.createUnboundThread(fixture.scope, {
        workspaceId: fixture.workspaceId,
        connectionProfileId: secondDefinition.connectionProfileId,
        title: "Nested imported grandchild",
        now: 570,
      });
      bindings.bindDiscoveredConversation(fixture.scope, grandchild.id, {
        backendConversationId: `session-${grandchild.id}`,
        now: 571,
      });
      lineage.recordImportedNativeOrigin(fixture.scope, {
        childThreadId: grandchild.id,
        providerParentBackendConversationId: `session-${fixture.secondThreadId}`,
        sourceThreadId: fixture.secondThreadId,
        sourceTurnState: "unresolved",
        branchMethod: "provider_native",
        now: 572,
      });
      const foreignScope: RequestScope = {
        tenantId: fixture.scope.tenantId,
        principalId: "foreign-principal",
      };
      expect(() =>
        lineage.updatePlacement(foreignScope, fixture.secondThreadId, {
          placementMode: "top_level",
          expectedRevision: 0,
          mutationId: "explicit-top-level",
          now: 540,
        }),
      ).toThrow("fork origin was not found");
      expect(
        lineage
          .listDescendants(fixture.scope, fixture.threadId, { limit: 10 })
          .descendants.map((origin) => origin.childThreadId),
      ).toEqual([grandchild.id, fixture.secondThreadId]);
      expect(
        lineage
          .listDescendants(fixture.scope, fixture.secondThreadId, { limit: 10 })
          .descendants.map((origin) => origin.childThreadId),
      ).toEqual([grandchild.id]);
      expect(
        lineage.countDescendants(fixture.scope, [
          fixture.threadId,
          fixture.secondThreadId,
        ]),
      ).toEqual(
        expect.arrayContaining([
          { sourceThreadId: fixture.threadId, descendantCount: 2 },
          { sourceThreadId: fixture.secondThreadId, descendantCount: 1 },
        ]),
      );
      expect(
        lineage.countDescendants(foreignScope, [fixture.threadId]),
      ).toEqual([]);
      expect(
        fixture.database
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT closure.descendant_thread_id
             FROM thread_lineage_closure AS closure
             JOIN thread_fork_origins AS origin
               ON origin.tenant_id = closure.tenant_id
               AND origin.owner_principal_id = closure.owner_principal_id
               AND origin.child_thread_id = closure.descendant_thread_id
             WHERE closure.tenant_id = ? AND closure.owner_principal_id = ?
               AND closure.ancestor_thread_id = ?
               AND origin.origin_state = 'committed'
               AND (closure.descendant_created_at,
                 closure.descendant_thread_id) < (?, ?)
             ORDER BY closure.descendant_created_at DESC,
               closure.descendant_thread_id DESC
             LIMIT 11`,
          )
          .all(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.threadId,
            Number.MAX_SAFE_INTEGER,
            "page-cursor-ceiling",
          ),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: expect.stringContaining("thread_lineage_closure_page"),
          }),
        ]),
      );
      expect(
        fixture.database
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT ancestor_thread_id, depth
             FROM thread_lineage_closure
             WHERE tenant_id = ? AND owner_principal_id = ?
               AND descendant_thread_id = ?`,
          )
          .all(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            grandchild.id,
          ),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: expect.stringContaining("thread_lineage_closure_ancestors"),
          }),
        ]),
      );
    } finally {
      fixture.database.close();
    }
  });

  it("commits prepared fork provenance atomically with the child binding", () => {
    const fixture = createFixture();
    try {
      const bindings = bindDiscovered(fixture);
      const checkpoint = new BackendCheckpointRepository(
        fixture.database,
      ).create(fixture.scope, fixture.threadId, {
        id: "fork-checkpoint",
        applicationTurnId: "fork-source-turn",
        opaqueReference: "fork-source-leaf",
        now: 520,
      });
      const lineage = new ThreadLineageRepository(fixture.database);
      expect(() =>
        lineage.prepareOrigin(fixture.scope, {
          childThreadId: fixture.secondThreadId,
          sourceThreadId: fixture.threadId,
          sourceTurnId: "fork-source-turn",
          sourceTurnCompletedAt: 510,
          sourceTurnRevision: 1,
          sourceCheckpointId: checkpoint.id,
          originKind: "user_fork",
          initiatingPrincipalId: fixture.scope.principalId,
          branchMethod: "provider_native",
          creationOperationId: "x".repeat(129),
          now: 529,
        }),
      ).toThrow();
      lineage.prepareOrigin(fixture.scope, {
        childThreadId: fixture.secondThreadId,
        sourceThreadId: fixture.threadId,
        sourceTurnId: "fork-source-turn",
        sourceTurnCompletedAt: 510,
        sourceTurnRevision: 1,
        sourceCheckpointId: checkpoint.id,
        originKind: "user_fork",
        initiatingPrincipalId: fixture.scope.principalId,
        branchMethod: "provider_native",
        creationOperationId: "fork-mutation",
        now: 530,
      });
      const creation = new ConversationCreationRepository(fixture.database);
      creation.prepare(fixture.scope, fixture.secondThreadId, {
        attemptId: "fork-attempt",
        mutationId: "fork-mutation",
        expectedThreadRevision: 0,
        creationKind: "fork",
        forkChildIdentity: "application_reserved",
        forkCreationRecovery: "idempotent",
        sourceKind: "user_fork",
        initialInputText: null,
        initialAttachmentIds: [],
        backendCreationCorrelation: "fork-correlation",
        now: 540,
      });
      creation.markExternalCallStarted(
        fixture.scope,
        fixture.secondThreadId,
        "fork-attempt",
        550,
      );
      creation.recordConversationIdentified(
        fixture.scope,
        fixture.secondThreadId,
        "fork-attempt",
        {
          backendConversationId: "fork-child-native",
          opaqueBindingDetail: "fork-child-detail",
          now: 560,
        },
      );
      bindings.bindCreatedConversation(fixture.scope, fixture.secondThreadId, {
        attemptId: "fork-attempt",
        backendConversationId: "fork-child-native",
        acceptedAt: 570,
      });
      expect(
        lineage.getOrigin(fixture.scope, fixture.secondThreadId),
      ).toMatchObject({
        originState: "committed",
        committedAt: 570,
        creationOperationId: "fork-mutation",
        sourceTurnCompletedAt: 510,
      });
      expect(() =>
        fixture.database
          .prepare(
            `UPDATE thread_fork_origins
             SET source_turn_completed_at = ?
             WHERE child_thread_id = ?`,
          )
          .run(511, fixture.secondThreadId),
      ).toThrow("Fork origins are immutable");
    } finally {
      fixture.database.close();
    }
  });

  it("persists provider-snapshot checkpoints and unresolved-turn lineage fail closed", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const checkpoints = new BackendCheckpointRepository(fixture.database);
      const checkpoint = checkpoints.createProviderSnapshot(
        fixture.scope,
        fixture.threadId,
        {
          id: "provider-snapshot-checkpoint",
          opaqueReference: "provider-snapshot-reference",
          now: 520,
        },
      );
      expect(checkpoint).toMatchObject({
        applicationTurnId: null,
        boundaryKind: "provider_snapshot_at_acceptance",
      });
      expect(
        checkpoints.createProviderSnapshot(fixture.scope, fixture.threadId, {
          id: "provider-snapshot-checkpoint",
          opaqueReference: "provider-snapshot-reference",
          now: 999,
        }),
      ).toEqual(checkpoint);

      const lineage = new ThreadLineageRepository(fixture.database);
      const origin = lineage.prepareProviderSnapshotOrigin(fixture.scope, {
        childThreadId: fixture.secondThreadId,
        sourceThreadId: fixture.threadId,
        sourceCheckpointId: checkpoint.id,
        initiatingPrincipalId: fixture.scope.principalId,
        branchMethod: "provider_native",
        creationOperationId: "provider-snapshot-fork",
        now: 530,
      });
      expect(origin).toMatchObject({
        sourceThreadState: "resolved",
        sourceTurnState: "unresolved",
        sourceTurnId: null,
        sourceTurnRevision: null,
        sourceTurnCompletedAt: null,
        boundaryKind: "provider_snapshot_at_acceptance",
        originKind: "user_fork",
      });
      expect(
        lineage.prepareProviderSnapshotOrigin(fixture.scope, {
          childThreadId: fixture.secondThreadId,
          sourceThreadId: fixture.threadId,
          sourceCheckpointId: checkpoint.id,
          initiatingPrincipalId: fixture.scope.principalId,
          branchMethod: "provider_native",
          creationOperationId: "provider-snapshot-fork",
          now: 999,
        }),
      ).toEqual(origin);

      const completed = checkpoints.create(fixture.scope, fixture.threadId, {
        id: "completed-checkpoint-for-snapshot-denial",
        applicationTurnId: "completed-turn",
        opaqueReference: "completed-reference",
        now: 540,
      });
      expect(() =>
        lineage.prepareProviderSnapshotOrigin(fixture.scope, {
          childThreadId: fixture.secondThreadId,
          sourceThreadId: fixture.threadId,
          sourceCheckpointId: completed.id,
          initiatingPrincipalId: fixture.scope.principalId,
          branchMethod: "provider_native",
          creationOperationId: "different-provider-snapshot-fork",
          now: 550,
        }),
      ).toThrow("The fork checkpoint does not match its source turn.");
      expect(() =>
        lineage.prepareOrigin(fixture.scope, {
          childThreadId: fixture.secondThreadId,
          sourceThreadId: fixture.threadId,
          sourceTurnId: "completed-turn",
          sourceTurnCompletedAt: 500,
          sourceTurnRevision: 1,
          sourceCheckpointId: checkpoint.id,
          originKind: "user_fork",
          initiatingPrincipalId: fixture.scope.principalId,
          branchMethod: "provider_native",
          creationOperationId: "completed-with-snapshot-checkpoint",
          now: 560,
        }),
      ).toThrow("The fork checkpoint does not match its source turn.");

      const creation = new ConversationCreationRepository(fixture.database);
      creation.prepare(fixture.scope, fixture.secondThreadId, {
        attemptId: "provider-snapshot-attempt",
        mutationId: "provider-snapshot-fork",
        expectedThreadRevision: 0,
        creationKind: "fork",
        forkChildIdentity: "application_reserved",
        forkCreationRecovery: "idempotent",
        sourceKind: "user_fork",
        initialInputText: null,
        initialAttachmentIds: [],
        backendCreationCorrelation: "provider-snapshot-correlation",
        now: 570,
      });
      creation.markExternalCallStarted(
        fixture.scope,
        fixture.secondThreadId,
        "provider-snapshot-attempt",
        580,
      );
      expect(() =>
        lineage.abortPreparedFork(fixture.scope, fixture.secondThreadId, {
          creationOperationId: "provider-snapshot-fork",
          diagnostic: "Provider rejected the snapshot fork.",
          restartable: true,
          now: 590,
        }),
      ).toThrow("Only a proven-uncreated prepared fork can be removed.");
      const aborted = lineage.abortPreparedProviderSnapshotFork(
        fixture.scope,
        fixture.secondThreadId,
        {
          creationOperationId: "provider-snapshot-fork",
          diagnostic: "Provider rejected the snapshot fork.",
          restartable: true,
          now: 590,
        },
      );
      expect(aborted).toMatchObject({
        sourceTurnId: null,
        sourceTurnRevision: null,
        boundaryKind: "provider_snapshot_at_acceptance",
      });
      expect(() =>
        lineage.abortPreparedFork(fixture.scope, fixture.secondThreadId, {
          creationOperationId: "provider-snapshot-fork",
          diagnostic: "Provider rejected the snapshot fork.",
          restartable: true,
          now: 590,
        }),
      ).toThrow("The aborted fork operation changed during replay.");
    } finally {
      fixture.database.close();
    }
  });

  it("atomically tombstones and removes a proven-uncreated prepared fork", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const checkpoint = new BackendCheckpointRepository(
        fixture.database,
      ).create(fixture.scope, fixture.threadId, {
        id: "aborted-fork-checkpoint",
        applicationTurnId: "aborted-source-turn",
        opaqueReference: "aborted-source-leaf",
        now: 520,
      });
      const lineage = new ThreadLineageRepository(fixture.database);
      lineage.prepareOrigin(fixture.scope, {
        childThreadId: fixture.secondThreadId,
        sourceThreadId: fixture.threadId,
        sourceTurnId: "aborted-source-turn",
        sourceTurnCompletedAt: 510,
        sourceTurnRevision: 3,
        sourceCheckpointId: checkpoint.id,
        originKind: "user_fork",
        initiatingPrincipalId: fixture.scope.principalId,
        branchMethod: "provider_native",
        creationOperationId: "aborted-fork-operation",
        now: 530,
      });
      const creation = new ConversationCreationRepository(fixture.database);
      creation.prepare(fixture.scope, fixture.secondThreadId, {
        attemptId: "aborted-fork-attempt",
        mutationId: "aborted-fork-operation",
        expectedThreadRevision: 0,
        creationKind: "fork",
        forkChildIdentity: "application_reserved",
        forkCreationRecovery: "idempotent",
        sourceKind: "user_fork",
        initialInputText: null,
        initialAttachmentIds: [],
        backendCreationCorrelation: "aborted-fork-correlation",
        now: 540,
      });
      creation.markExternalCallStarted(
        fixture.scope,
        fixture.secondThreadId,
        "aborted-fork-attempt",
        550,
      );

      expect(
        lineage.abortPreparedFork(fixture.scope, fixture.secondThreadId, {
          creationOperationId: "aborted-fork-operation",
          diagnostic: "Provider rejected the fork before creation.",
          restartable: true,
          now: 560,
        }),
      ).toMatchObject({
        reservedChildThreadId: fixture.secondThreadId,
        sourceTurnId: "aborted-source-turn",
        sourceTurnRevision: 3,
      });
      expect(
        lineage.findAbortedOperation(fixture.scope, "aborted-fork-operation"),
      ).toMatchObject({ reservedChildThreadId: fixture.secondThreadId });
      expect(
        new ConversationBindingRepository(
          fixture.database,
        ).findThreadDefinition(fixture.scope, fixture.secondThreadId),
      ).toBeUndefined();
      expect(
        creation.findByMutationId(fixture.scope, "aborted-fork-operation"),
      ).toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });

  it("promotes an aborted fork child's tasks to its workspace before deletion", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const checkpoint = new BackendCheckpointRepository(
        fixture.database,
      ).create(fixture.scope, fixture.threadId, {
        id: "task-abort-checkpoint",
        applicationTurnId: "task-abort-source-turn",
        opaqueReference: "task-abort-source-leaf",
        now: 520,
      });
      const lineage = new ThreadLineageRepository(fixture.database);
      lineage.prepareOrigin(fixture.scope, {
        childThreadId: fixture.secondThreadId,
        sourceThreadId: fixture.threadId,
        sourceTurnId: "task-abort-source-turn",
        sourceTurnCompletedAt: 510,
        sourceTurnRevision: 3,
        sourceCheckpointId: checkpoint.id,
        originKind: "user_fork",
        initiatingPrincipalId: fixture.scope.principalId,
        branchMethod: "provider_native",
        creationOperationId: "task-abort-operation",
        now: 530,
      });
      const creation = new ConversationCreationRepository(fixture.database);
      creation.prepare(fixture.scope, fixture.secondThreadId, {
        attemptId: "task-abort-attempt",
        mutationId: "task-abort-operation",
        expectedThreadRevision: 0,
        creationKind: "fork",
        forkChildIdentity: "application_reserved",
        forkCreationRecovery: "idempotent",
        sourceKind: "user_fork",
        initialInputText: null,
        initialAttachmentIds: [],
        backendCreationCorrelation: "task-abort-correlation",
        now: 540,
      });
      creation.markExternalCallStarted(
        fixture.scope,
        fixture.secondThreadId,
        "task-abort-attempt",
        550,
      );
      const tasks = new TaskRepository(fixture.database);
      const openTask = tasks.create(fixture.scope, {
        title: "Pinned to the provisional child",
        scope: { kind: "thread", threadId: fixture.secondThreadId },
        mutationId: "task-abort-open-task",
        now: 545,
      });
      const doneTask = tasks.create(fixture.scope, {
        title: "Completed on the provisional child",
        scope: { kind: "thread", threadId: fixture.secondThreadId },
        mutationId: "task-abort-done-task",
        now: 546,
      });
      tasks.update(fixture.scope, doneTask.id, {
        completed: true,
        expectedRevision: 0,
        mutationId: "task-abort-done-complete",
        now: 547,
      });

      const { projectId: childProjectId } = fixture.database
        .prepare(
          `SELECT location.project_id AS projectId
           FROM application_threads AS thread
           JOIN workspaces AS location ON location.id = thread.workspace_id
           WHERE thread.id = ?`,
        )
        .get(fixture.secondThreadId) as { readonly projectId: string };
      const promoted: string[][] = [];
      lineage.abortPreparedFork(fixture.scope, fixture.secondThreadId, {
        creationOperationId: "task-abort-operation",
        diagnostic: "Provider rejected the fork before creation.",
        restartable: true,
        now: 560,
        onThreadTasksPromoted: (taskIds) => promoted.push([...taskIds]),
      });

      expect(promoted).toHaveLength(1);
      expect([...promoted[0]!].sort()).toEqual(
        [openTask.id, doneTask.id].sort(),
      );
      for (const promotedTaskId of [openTask.id, doneTask.id]) {
        // A discarded fork's tasks go to the project of its location.
        expect(tasks.get(fixture.scope, promotedTaskId)).toMatchObject({
          scopeKind: "project",
          threadId: null,
          revision: expect.any(Number),
          updatedAt: 560,
        });
        expect(tasks.get(fixture.scope, promotedTaskId).projectId).toBe(
          childProjectId,
        );
      }
      expect(
        new ConversationBindingRepository(
          fixture.database,
        ).findThreadDefinition(fixture.scope, fixture.secondThreadId),
      ).toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });

  it.each([
    { observer: "observed" },
    { observer: "unobserved" },
  ] as const)("promotes an aborted fork child's Workpads to its location's project with a revision ($observer)", ({ observer }) => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const checkpoint = new BackendCheckpointRepository(
        fixture.database,
      ).create(fixture.scope, fixture.threadId, {
        id: "workpad-abort-checkpoint",
        applicationTurnId: "workpad-abort-source-turn",
        opaqueReference: "workpad-abort-source-leaf",
        now: 520,
      });
      const lineage = new ThreadLineageRepository(fixture.database);
      lineage.prepareOrigin(fixture.scope, {
        childThreadId: fixture.secondThreadId,
        sourceThreadId: fixture.threadId,
        sourceTurnId: "workpad-abort-source-turn",
        sourceTurnCompletedAt: 510,
        sourceTurnRevision: 3,
        sourceCheckpointId: checkpoint.id,
        originKind: "user_fork",
        initiatingPrincipalId: fixture.scope.principalId,
        branchMethod: "provider_native",
        creationOperationId: "workpad-abort-operation",
        now: 530,
      });
      const creation = new ConversationCreationRepository(fixture.database);
      creation.prepare(fixture.scope, fixture.secondThreadId, {
        attemptId: "workpad-abort-attempt",
        mutationId: "workpad-abort-operation",
        expectedThreadRevision: 0,
        creationKind: "fork",
        forkChildIdentity: "application_reserved",
        forkCreationRecovery: "idempotent",
        sourceKind: "user_fork",
        initialInputText: null,
        initialAttachmentIds: [],
        backendCreationCorrelation: "workpad-abort-correlation",
        now: 540,
      });
      const workpads = new WorkpadRepository(fixture.database);
      const childScope = { kind: "thread" as const, threadId: fixture.secondThreadId };
      const open = workpads.create(fixture.scope, {
        title: "Notes on the provisional child", scope: childScope, content: "first",
      }, { kind: "user" }, 545);
      const toArchive = workpads.create(fixture.scope, {
        title: "Archived on the provisional child", scope: childScope,
      }, { kind: "user" }, 546);
      const archived = workpads.update(fixture.scope, toArchive.id, {
        expectedRevision: toArchive.revision, archived: true,
      }, { kind: "user" }, 547);
      const elsewhere = workpads.create(fixture.scope, {
        title: "Source thread notes", scope: { kind: "thread", threadId: fixture.threadId },
      }, { kind: "user" }, 548);
      const { projectId } = fixture.database
        .prepare(
          `SELECT location.project_id AS projectId
           FROM application_threads AS thread
           JOIN workspaces AS location ON location.id = thread.workspace_id
           WHERE thread.id = ?`,
        )
        .get(fixture.secondThreadId) as { readonly projectId: string };

      const promoted: Array<readonly { readonly id: string; readonly revision: number }[]> = [];
      lineage.abortPreparedFork(fixture.scope, fixture.secondThreadId, {
        creationOperationId: "workpad-abort-operation",
        diagnostic: "Provider rejected the fork before creation.",
        restartable: true,
        now: 560,
        // The move must not depend on a caller observing it.
        ...(observer === "observed"
          ? { onThreadWorkpadsPromoted: (moved: readonly { readonly id: string; readonly revision: number }[]) => promoted.push(moved) }
          : {}),
      });

      expect(promoted).toEqual(observer === "observed" ? [[
        { id: open.id, revision: open.revision + 1 },
        { id: archived.id, revision: archived.revision + 1 },
      ].sort((a, b) => a.id.localeCompare(b.id))] : []);
      for (const before of [open, archived]) {
        expect(workpads.get(fixture.scope, before.id)).toMatchObject({
          scope: { kind: "project", projectId },
          revision: before.revision + 1,
          content: before.content,
          archivedAt: before.archivedAt,
        });
        expect(workpads.revisions(fixture.scope, before.id).items[0]).toMatchObject({
          revision: before.revision + 1,
        });
      }
      expect(workpads.list(fixture.scope, {
        scope: { kind: "project", projectId },
      }).items.map(({ id }) => id)).toEqual([open.id]);
      expect(workpads.list(fixture.scope, {
        scope: { kind: "project", projectId }, archived: true,
      }).items.map(({ id }) => id)).toEqual([archived.id]);
      expect(workpads.get(fixture.scope, elsewhere.id)).toMatchObject({
        scope: { kind: "thread", threadId: fixture.threadId },
        revision: elsewhere.revision,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("moves unbound drafts with strict revision and mutation replay semantics", () => {
    const fixture = createFixture();
    try {
      const bindings = new ConversationBindingRepository(fixture.database);
      const profile = fixture.database
        .prepare(
          `
            SELECT id
            FROM agent_connection_profiles
            WHERE tenant_id = ? AND owner_principal_id = ?
            LIMIT 1
          `,
        )
        .get(fixture.scope.tenantId, fixture.scope.principalId) as {
        readonly id: string;
      };
      const created = bindings.createUnboundThread(fixture.scope, {
        id: "movable-draft",
        workspaceId: fixture.workspaceId,
        connectionProfileId: profile.id,
        title: "Movable draft",
        now: 400,
      });
      const firstMove = {
        workspaceId: fixture.secondWorkspaceId,
        expectedThreadRevision: 0,
        mutationId: "move-draft-1",
        now: 410,
      };

      expect(
        bindings.moveUnboundThreadWorkspace(
          fixture.scope,
          created.id,
          firstMove,
        ),
      ).toMatchObject({
        workspaceId: fixture.secondWorkspaceId,
        backingState: "unbound",
      });
      expect(
        bindings.moveUnboundThreadWorkspace(
          fixture.scope,
          created.id,
          firstMove,
        ),
      ).toMatchObject({ workspaceId: fixture.secondWorkspaceId });
      expect(() =>
        bindings.moveUnboundThreadWorkspace(fixture.scope, created.id, {
          ...firstMove,
          workspaceId: fixture.workspaceId,
        }),
      ).toThrow(/mutation ID was reused/i);
      expect(() =>
        bindings.moveUnboundThreadWorkspace(fixture.scope, created.id, {
          workspaceId: fixture.workspaceId,
          expectedThreadRevision: 0,
          mutationId: "move-draft-stale",
          now: 420,
        }),
      ).toThrow(/thread changed/i);

      const noOp = bindings.moveUnboundThreadWorkspace(
        fixture.scope,
        created.id,
        {
          workspaceId: fixture.secondWorkspaceId,
          expectedThreadRevision: 1,
          mutationId: "move-draft-no-op",
          now: 430,
        },
      );
      expect(noOp.workspaceId).toBe(fixture.secondWorkspaceId);
      expect(
        fixture.database
          .prepare(
            `
              SELECT revision
              FROM application_threads
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            `,
          )
          .get(fixture.scope.tenantId, fixture.scope.principalId, created.id),
      ).toEqual({ revision: 1 });

      bindings.bindDiscoveredConversation(fixture.scope, created.id, {
        backendConversationId: "conversation-after-move",
        now: 440,
      });
      expect(() =>
        bindings.moveUnboundThreadWorkspace(fixture.scope, created.id, {
          workspaceId: fixture.workspaceId,
          expectedThreadRevision: 2,
          mutationId: "move-after-first-send",
          now: 450,
        }),
      ).toThrow(/unbound draft/i);
      expect(
        bindings.isUnboundThreadWorkspaceMoveReplay(
          fixture.scope,
          created.id,
          firstMove,
        ),
      ).toBe(true);
    } finally {
      fixture.database.close();
    }
  });

  it("materializes scoped profiles and retains removed identities and preferences", () => {
    const fixture = createFixture();
    try {
      const reader = new BackendConfigurationRepository(fixture.database);
      const repository = new ConfigurationRepository(fixture.database);
      const projection = new ConfigurationProjection(fixture.database, {
        pi: compiledBackendModuleCatalog.protocolReleaseForBackendKind("pi"),
        codex_app_server: compiledBackendModuleCatalog.protocolReleaseForBackendKind("codex_app_server"),
        claude_agent_sdk: compiledBackendModuleCatalog.protocolReleaseForBackendKind("claude_agent_sdk"),
        grok_build: compiledBackendModuleCatalog.protocolReleaseForBackendKind("grok_build"),
      });
      const save = (configuration: ConfigurationDocument) => repository.save(fixture.scope, {
        mutationId: randomUUID(), expectedRevision: repository.get(fixture.scope).revision, configuration,
      }, document => projection.project(fixture.scope, document));
      const original = repository.get(fixture.scope).configuration;
      const expanded = structuredClone(original);
      expanded.backends.push({ ...expanded.backends[0]!, id: "pi-spare", label: "Spare Pi" });
      expanded.targets.push({ ...expanded.targets[0]!, id: "local-spare", backendInstanceId: "pi-spare", label: "Spare SDK" });
      save(expanded);
      const spare = reader.getProfileByTemplate(fixture.scope, "local-spare");
      expect(spare).toMatchObject({ enabled: 1, configurationRevision: 0 });
      const preferences = new ConnectionSettingPreferenceRepository(fixture.database);
      preferences.save(fixture.scope, spare.id, "model", "preserved-model", 410);
      save(original);
      expect(reader.getProfileByTemplate(fixture.scope, "local-spare")).toMatchObject({ id: spare.id, enabled: 0 });
      expect(reader.getBackend(fixture.scope, "pi-spare").enabled).toBe(0);
      expect(preferences.find(fixture.scope, spare.id, "model")).toMatchObject({ value: "preserved-model" });
      save(expanded);
      expect(reader.getProfileByTemplate(fixture.scope, "local-spare")).toMatchObject({ id: spare.id, enabled: 1 });
      expect(preferences.find(fixture.scope, spare.id, "model")).toMatchObject({ value: "preserved-model" });
      const retargeted = structuredClone(expanded);
      retargeted.targets[1]!.backendInstanceId = "pi-primary";
      retargeted.targets[0]!.backendInstanceId = "pi-spare";
      expect(() => save(retargeted)).toThrow(/immutable/);
      const replacementOnly = { ...original, backends: [], targets: [], defaultTargetId: null };
      save(replacementOnly);
      expect(reader.getBackend(fixture.scope, "pi-primary").enabled).toBe(0);
      expect(fixture.database.prepare("SELECT backend_instance_id AS backendId FROM application_threads WHERE id = ?").get(fixture.threadId)).toEqual({ backendId: "pi-primary" });
    } finally { fixture.database.close(); }
  });

  it("preserves an active backend generation across live policy changes and fences disable", () => {
    const fixture = createFixture();
    try {
      let now = 400;
      const repository = new ConfigurationRepository(fixture.database, () => now);
      const projection = new ConfigurationProjection(fixture.database, {
        pi: compiledBackendModuleCatalog.protocolReleaseForBackendKind("pi"), codex_app_server: "unused", claude_agent_sdk: "unused", grok_build: "unused",
      }, () => now);
      const reader = new BackendConfigurationRepository(fixture.database);
      const before = reader.getBackend(fixture.scope, "pi-primary");
      const document = repository.get(fixture.scope).configuration;
      document.backends[0]!.modelPolicy = { type: "allowlist", allowed: [{ providerIds: ["openai"], modelIds: ["model-a"] }] };
      const save = () => repository.save(fixture.scope, { mutationId: randomUUID(), expectedRevision: repository.get(fixture.scope).revision, configuration: document }, next => projection.project(fixture.scope, next));
      save();
      const first = reader.getBackend(fixture.scope, "pi-primary");
      expect(first.configurationRevision).toBe(before.configurationRevision);
      expect(first.configurationFingerprint).not.toBe(before.configurationFingerprint);
      now = 500;
      document.backends[0]!.modelPolicy = { type: "allowlist", allowed: [{ modelIds: ["model-a"], providerIds: ["openai"] }] };
      save();
      expect(reader.getBackend(fixture.scope, "pi-primary")).toEqual(first);
      now = 600;
      document.backends[0]!.enabled = false;
      document.targets[0]!.enabled = false;
      document.defaultTargetId = null;
      save();
      expect(reader.getBackend(fixture.scope, "pi-primary")).toMatchObject({ configurationRevision: before.configurationRevision + 1, enabled: 0 });
    } finally { fixture.database.close(); }
  });

  it("increments preference revisions without moving timestamps backward", () => {
    const fixture = createFixture();
    try {
      const profile = new BackendConfigurationRepository(
        fixture.database,
      ).getProfileByTemplate(fixture.scope, "local-primary");
      const preferences = new ConnectionSettingPreferenceRepository(
        fixture.database,
      );

      expect(
        preferences.save(fixture.scope, profile.id, "model", "first", 500),
      ).toMatchObject({
        value: "first",
        revision: 0,
        createdAt: 500,
        updatedAt: 500,
      });
      expect(
        preferences.save(fixture.scope, profile.id, "model", "second", 600),
      ).toMatchObject({
        value: "second",
        revision: 1,
        createdAt: 500,
        updatedAt: 600,
      });
      expect(
        preferences.save(fixture.scope, profile.id, "model", "third", 550),
      ).toMatchObject({
        value: "third",
        revision: 2,
        createdAt: 500,
        updatedAt: 600,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("persists creation recovery, binding, Pi details/settings, and checkpoints", () => {
    const fixture = createFixture();
    try {
      const creation = new ConversationCreationRepository(fixture.database);
      const bindings = new ConversationBindingRepository(fixture.database);
      const pi = new PiConversationRepository(fixture.database);
      const prepared = creation.prepare(fixture.scope, fixture.threadId, {
        attemptId: "attempt-1",
        mutationId: "operation-1",
        expectedThreadRevision: 0,
        creationKind: "first_input",
        sourceKind: "composer",
        initialInputText: "durable initial input",
        initialContextExcerpts: [],
        initialAttachmentIds: [],
        initialTaskReferences: [],
        expectedDraftRevision: 1,
        backendCreationCorrelation: "pi-session-1",
        now: 400,
      });
      expect(prepared.phase).toBe("prepared");
      expect(
        creation.prepare(fixture.scope, fixture.threadId, {
          attemptId: "attempt-1",
          mutationId: "operation-1",
          expectedThreadRevision: 0,
          creationKind: "first_input",
          sourceKind: "composer",
          initialInputText: "durable initial input",
          initialContextExcerpts: [],
          initialAttachmentIds: [],
          initialTaskReferences: [],
          expectedDraftRevision: 1,
          backendCreationCorrelation: "pi-session-1",
          now: 401,
        }),
      ).toEqual(prepared);

      creation.markExternalCallStarted(
        fixture.scope,
        fixture.threadId,
        "attempt-1",
        410,
      );
      creation.recordConversationIdentified(
        fixture.scope,
        fixture.threadId,
        "attempt-1",
        {
          backendConversationId: "pi-session-1",
          opaqueBindingDetail: "pi-session-detail-1",
          reconciliationToken: "reconcile-1",
          now: 420,
        },
      );
      expect(() =>
        creation.markFirstSubmissionStarted(
          fixture.scope,
          fixture.threadId,
          "attempt-1",
          {
            reconciliationToken: "submission-reconcile-1",
            retryAnchor: "x".repeat(4_097),
            now: 429,
          },
        ),
      ).toThrow();
      creation.markFirstSubmissionStarted(
        fixture.scope,
        fixture.threadId,
        "attempt-1",
        {
          reconciliationToken: "submission-reconcile-1",
          retryAnchor: '{"version":1,"position":"entry-8"}',
          now: 430,
        },
      );

      const submission = pi.createSubmissionDetails(
        fixture.scope,
        fixture.threadId,
        {
          operationId: "operation-1",
          creationAttemptId: "attempt-1",
        },
      );
      expect(submission).toMatchObject({
        operationId: "operation-1",
        creationAttemptId: "attempt-1",
      });
      pi.recordAcceptedUserEntry(
        fixture.scope,
        fixture.threadId,
        "operation-1",
        "user-entry-10",
      );

      expect(() =>
        bindings.bindCreatedConversation(fixture.scope, fixture.threadId, {
          attemptId: "attempt-1",
          backendConversationId: "pi-session-1",
          acceptedAt: 440,
        }),
      ).toThrow("cannot be bound");
      creation.markAcceptedUnpersisted(
        fixture.scope,
        fixture.threadId,
        "attempt-1",
        {
          expected: "first_submission_started",
          acceptedAt: 440,
          reconciliationToken: "submission-reconcile-1",
          backendCorrelation: "pi-turn-1",
        },
      );
      expect(
        fixture.database.transaction(() => {
          const bound = bindings.bindCreatedConversation(
            fixture.scope,
            fixture.threadId,
            {
              attemptId: "attempt-1",
              backendConversationId: "pi-session-1",
              acceptedAt: 440,
            },
          );
          pi.saveBindingDetails(fixture.scope, fixture.threadId, {
            backendConversationId: "pi-session-1",
            opaqueBindingDetail: serializePiBindingDetail(
              "pi-session-1",
              "/tmp/pi-session-1.jsonl",
            ),
            nativeSessionPath: "/tmp/pi-session-1.jsonl",
          });
          return bound;
        })(),
      ).toMatchObject({
        backendConversationId: "pi-session-1",
        backendInstanceId: "pi-primary",
      });
      expect(
        creation.get(fixture.scope, fixture.threadId, "attempt-1"),
      ).toMatchObject({ phase: "bound", acceptedAt: 440, reconciledAt: 440 });
      expect(
        pi.getBindingDetails(fixture.scope, fixture.threadId),
      ).toMatchObject({ nativeSessionPath: "/tmp/pi-session-1.jsonl" });
      expect(
        fixture.database
          .prepare(
            "SELECT text, revision FROM thread_drafts WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?",
          )
          .get(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.threadId,
          ),
      ).toEqual({ text: "", revision: 2 });

      expect(
        pi.updateSettings(fixture.scope, fixture.threadId, {
          expectedRevision: 0,
          modelProvider: "openai",
          modelId: "gpt-5.6-luna",
          thinkingLevel: "low",
          toolMode: "full",
        }),
      ).toMatchObject({
        revision: 1,
        modelProvider: "openai",
        modelId: "gpt-5.6-luna",
      });
      expect(() =>
        pi.updateSettings(fixture.scope, fixture.threadId, {
          expectedRevision: 1,
          modelProvider: "openai",
          modelId: "gpt-5.6-luna",
          thinkingLevel: "unsupported",
          toolMode: "full",
        }),
      ).toThrow("thinking level is not supported");
      expect(
        new BackendCheckpointRepository(fixture.database).create(
          fixture.scope,
          fixture.threadId,
          {
            id: "checkpoint-1",
            applicationTurnId: "turn-1",
            opaqueReference: "pi-leaf-entry-10",
            now: 450,
          },
        ),
      ).toMatchObject({
        id: "checkpoint-1",
        backendInstanceId: "pi-primary",
        opaqueReference: "pi-leaf-entry-10",
      });
      expect(() =>
        fixture.database.transaction(() => {
          bindings.bindDiscoveredConversation(
            fixture.scope,
            fixture.secondThreadId,
            {
              backendConversationId: "pi-session-1",
              now: 460,
            },
          );
          pi.saveBindingDetails(fixture.scope, fixture.secondThreadId, {
            backendConversationId: "pi-session-1",
            opaqueBindingDetail: serializePiBindingDetail(
              "pi-session-1",
              "/tmp/pi-session-1.jsonl",
            ),
            nativeSessionPath: "/tmp/pi-session-1.jsonl",
          });
        })(),
      ).toThrow("already owned");

      const foreignScope = {
        tenantId: fixture.scope.tenantId,
        principalId: "another-principal",
      };
      expect(() => bindings.getTarget(foreignScope, fixture.threadId)).toThrow(
        "thread was not found",
      );
      expect(fixture.database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      fixture.database.close();
    }
  });

  it("enforces phase fields and revises the thread when retry authority changes", () => {
    const fixture = createFixture();
    try {
      const creation = new ConversationCreationRepository(fixture.database);
      creation.prepare(fixture.scope, fixture.threadId, {
        attemptId: "attempt-phase-constraints",
        mutationId: "operation-phase-constraints",
        expectedThreadRevision: 0,
        creationKind: "first_input",
        sourceKind: "composer",
        initialInputText: "durable initial input",
        initialContextExcerpts: [],
        initialAttachmentIds: [],
        initialTaskReferences: [],
        expectedDraftRevision: 1,
        backendCreationCorrelation: "pi-session-phase-constraints",
        now: 500,
      });
      creation.markExternalCallStarted(
        fixture.scope,
        fixture.threadId,
        "attempt-phase-constraints",
        510,
      );
      creation.recordConversationIdentified(
        fixture.scope,
        fixture.threadId,
        "attempt-phase-constraints",
        {
          backendConversationId: "pi-session-phase-constraints",
          opaqueBindingDetail: "pi-session-phase-detail",
          now: 520,
        },
      );
      creation.markFirstSubmissionStarted(
        fixture.scope,
        fixture.threadId,
        "attempt-phase-constraints",
        {
          reconciliationToken: "phase-reconciliation",
          retryAnchor: '{"version":1,"position":"phase"}',
          now: 530,
        },
      );

      expect(() =>
        fixture.database
          .prepare(
            `
              UPDATE conversation_creation_attempts
              SET accepted_at = NULL, phase = 'accepted_unpersisted'
              WHERE application_thread_id = ?
            `,
          )
          .run(fixture.threadId),
      ).toThrow();
      expect(() =>
        fixture.database
          .prepare(
            `
              UPDATE conversation_creation_attempts
              SET provisional_backend_conversation_id = NULL
              WHERE application_thread_id = ?
            `,
          )
          .run(fixture.threadId),
      ).toThrow();

      creation.markRecoveryRequired(
        fixture.scope,
        fixture.threadId,
        "attempt-phase-constraints",
        {
          expected: "first_submission_started",
          reconciliationToken: "phase-reconciliation",
          diagnostic: "submission result unknown",
          now: 540,
        },
      );
      const beforeAuthorization = fixture.database
        .prepare(
          `
            SELECT revision, updated_at AS updatedAt
            FROM application_threads WHERE id = ?
          `,
        )
        .get(fixture.threadId) as { revision: number; updatedAt: number };
      creation.authorizeRetry(
        fixture.scope,
        fixture.threadId,
        "attempt-phase-constraints",
        {
          expectedRetryMutationId: null,
          diagnostic: "not accepted",
          now: 550,
        },
      );
      const afterAuthorization = fixture.database
        .prepare(
          `
            SELECT revision, updated_at AS updatedAt
            FROM application_threads WHERE id = ?
          `,
        )
        .get(fixture.threadId) as { revision: number; updatedAt: number };
      expect(afterAuthorization).toEqual({
        revision: beforeAuthorization.revision + 1,
        updatedAt: 550,
      });

      creation.claimRetry(
        fixture.scope,
        fixture.threadId,
        "attempt-phase-constraints",
        {
          retryMutationId: "retry-phase-constraints",
          reconciliationToken: "retry-phase-constraints",
          retryAnchor: '{"version":1,"position":"retry"}',
          now: 560,
        },
      );
      expect(
        fixture.database
          .prepare(
            `
              SELECT revision, updated_at AS updatedAt
              FROM application_threads WHERE id = ?
            `,
          )
          .get(fixture.threadId),
      ).toEqual({
        revision: afterAuthorization.revision + 1,
        updatedAt: 560,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("enforces ordered durable queue retries, uncertainty, cancellation, and explicit retry", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const queuedConversationExcerpt = {
        id: "018f47cb-5f45-7f93-8d8d-bdb808b1f014",
        excerpt: "Retry this selected response.",
        source: {
          kind: "conversation_message" as const,
          itemId: "normalized-assistant-message-retry",
          itemRevision: 11,
        },
        locator: {
          kind: "text_quote" as const,
          prefix: "Before retry: ",
          suffix: " After retry.",
        },
      };
      new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "first",
        contextExcerpts: [queuedConversationExcerpt],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: 1,
        now: 590,
      });
      const retryPolicy: QueueRetryPolicy = {
        maximumRetries: 1,
        baseDelayMilliseconds: 100,
        maximumDelayMilliseconds: 1_000,
      };
      const automationSource = createAutomationQueueSource(
        fixture,
        "queue-operation-2",
      );
      expect(() =>
        queue.enqueue(fixture.scope, fixture.threadId, {
          id: "automation-with-context",
          mutationId: "automation-with-context-operation",
          text: "automation input",
          contextExcerpts: [
            {
              id: "018f47cb-5f45-7f93-8d8d-bdb808b1f012",
              excerpt: "selected text",
              source: {
                kind: "workspace_file",
                rootId: "primary",
                path: "src/example.ts",
                revision: "revision-2",
              },
              locator: {
                kind: "line_range",
                startLine: 1,
                endLine: 1,
              },
            },
          ],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "automation",
            claimToken: automationSource.claimToken,
            automationId: automationSource.automationId,
            automationRunId: automationSource.automationRunId,
          },
          now: 598,
        }),
      ).toThrow(
        new DomainError(
          "invalid_transition",
          "Automation queue inputs cannot contain interactive composer context.",
        ),
      );
      expect(() =>
        queue.enqueue(fixture.scope, fixture.threadId, {
          id: "stale-queue",
          mutationId: "stale-operation",
          text: "first",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "composer",
            requestedDeliveryMode: "queue",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: 1,
            expectedDraftRevision: 1,
          },
          now: 599,
        }),
      ).toThrow("composer draft changed");
      expect(queue.list(fixture.scope, fixture.threadId)).toEqual([]);
      const first = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "queue-1",
        mutationId: "queue-operation-1",
        text: "first",
        contextExcerpts: [queuedConversationExcerpt],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: 1,
          expectedDraftRevision: 2,
        },
        now: 600,
      });
      expect(first.replayed).toBe(false);
      expect(first.item.contextExcerpts).toEqual([queuedConversationExcerpt]);
      expect(
        fixture.database
          .prepare(
            "SELECT text, revision FROM thread_drafts WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?",
          )
          .get(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.threadId,
          ),
      ).toEqual({ text: "", revision: 3 });
      expect(
        queue.enqueue(fixture.scope, fixture.threadId, {
          id: "ignored-replay-id",
          mutationId: "queue-operation-1",
          text: "first",
          contextExcerpts: [queuedConversationExcerpt],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "composer",
            requestedDeliveryMode: "queue",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: 1,
            expectedDraftRevision: 2,
          },
          now: 601,
        }),
      ).toMatchObject({ replayed: true, item: { id: "queue-1", sequence: 1 } });
      queue.enqueue(fixture.scope, fixture.threadId, {
        id: "queue-2",
        mutationId: "queue-operation-2",
        text: "second",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "automation",
          claimToken: automationSource.claimToken,
          automationId: automationSource.automationId,
          automationRunId: automationSource.automationRunId,
        },
        now: 610,
      });

      expect(() =>
        queue.claimHead(
          fixture.scope,
          fixture.threadId,
          "x".repeat(4_097),
          619,
        ),
      ).toThrow();
      expect(
        queue.get(fixture.scope, fixture.threadId, "queue-1"),
      ).toMatchObject({ state: "pending", retryAnchor: null });
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-1", 620)?.id,
      ).toBe("queue-1");
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-2", 621),
      ).toBeUndefined();
      expect(
        queue.handleCleanFailure(fixture.scope, fixture.threadId, "queue-1", {
          expectedState: "dispatching",
          retryable: true,
          diagnostic: "temporary",
          now: 630,
          retryPolicy,
        }),
      ).toMatchObject({
        state: "retry_wait",
        retryCount: 1,
        nextAttemptAt: 730,
      });
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-3", 729),
      ).toBeUndefined();
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-4", 730)?.id,
      ).toBe("queue-1");
      const beforeFailureRevision = threadRevision(fixture);
      expect(
        queue.handleCleanFailure(fixture.scope, fixture.threadId, "queue-1", {
          expectedState: "dispatching",
          retryable: true,
          diagnostic: "retry exhausted",
          now: 740,
          retryPolicy,
        }),
      ).toMatchObject({ state: "failed", failureAcknowledgedAt: null });
      expect(threadRevision(fixture)).toBe(beforeFailureRevision + 1);
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-5", 741),
      ).toBeUndefined();
      expect(() =>
        fixture.database
          .prepare(
            `
              INSERT INTO queued_inputs(
                tenant_id, owner_principal_id, id, application_thread_id,
                sequence, mutation_id, text, state, retry_of_id, created_at
              )
              VALUES (?, ?, 'cross-thread-retry', ?, 1,
                'cross-thread-retry-operation', 'first', 'pending',
                'queue-1', 745)
            `,
          )
          .run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.secondThreadId,
          ),
      ).toThrow();
      const beforeExplicitRetryRevision = threadRevision(fixture);
      const failedRetry = queue.retryFailed(
        fixture.scope,
        fixture.threadId,
        "queue-1",
        {
          id: "queue-4",
          mutationId: "queue-operation-4",
          now: 750,
        },
      );
      expect(failedRetry).toMatchObject({
        replayed: false,
        item: {
          retryOfId: "queue-1",
          retryCount: 0,
          state: "pending",
          text: "first",
          contextExcerpts: [queuedConversationExcerpt],
        },
      });
      expect(threadRevision(fixture)).toBe(beforeExplicitRetryRevision + 1);
      expect(() =>
        fixture.database
          .prepare(
            `
              INSERT INTO queued_inputs(
                tenant_id, owner_principal_id, id, application_thread_id,
                sequence, mutation_id, text, state, retry_of_id, created_at
              )
              VALUES (?, ?, 'duplicate-retry', ?, 4,
                'duplicate-retry-operation', 'first', 'pending',
                'queue-1', 751)
            `,
          )
          .run(
            fixture.scope.tenantId,
            fixture.scope.principalId,
            fixture.threadId,
          ),
      ).toThrow();

      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-6", 760)?.id,
      ).toBe("queue-2");
      queue.markUncertain(fixture.scope, fixture.threadId, "queue-2", {
        now: 761,
        reconciliationToken: "queue-reconcile-2",
        diagnostic: "connection lost",
      });
      expect(queue.listRecoveryRequired(fixture.scope)).toMatchObject([
        { id: "queue-2", state: "uncertain" },
      ]);
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-7", 761),
      ).toBeUndefined();
      const beforeAcceptanceRevision = threadRevision(fixture);
      expect(
        queue.markAccepted(fixture.scope, fixture.threadId, "queue-2", {
          expectedState: "uncertain",
          acceptedAt: 770,
          backendCorrelation: "pi-user-entry-2",
        }),
      ).toMatchObject({ state: "accepted", acceptedAt: 770 });
      expect(threadRevision(fixture)).toBe(beforeAcceptanceRevision + 1);
      expect(queue.listRecoveryRequired(fixture.scope)).toEqual([]);

      const automations = new AutomationRepository(fixture.database);
      automations.updateRunState(
        fixture.scope,
        automationSource.automationId,
        automationSource.automationRunId,
        {
          expectedState: "dispatching",
          state: "failed",
          claimToken: automationSource.claimToken,
          errorCode: "fixture_superseded",
          errorDiagnostic: "The fixture created a newer queue dispatch.",
          now: 775,
        },
      );
      const nextAutomationRunId = "queue-provenance-run-2";
      automations.createManualRun(
        fixture.scope,
        automationSource.automationId,
        {
          runId: nextAutomationRunId,
          occurrenceKey: "queue-provenance-occurrence-2",
          scheduledFor: 776,
          claimToken: "queue-provenance-claim-2",
          leaseExpiresAt: 10_000,
          dispatchMutationId: "queue-operation-3",
          now: 776,
        },
      );

      automations.checkRunAdmission(fixture.scope, automationSource.automationId, nextAutomationRunId, {
        claimToken: "queue-provenance-claim-2", now: 776, dispatch: true,
      });

      const cancellable = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "queue-3",
        mutationId: "queue-operation-3",
        text: "cancel me",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "automation",
          claimToken: "queue-provenance-claim-2",
          automationId: automationSource.automationId,
          automationRunId: nextAutomationRunId,
        },
        now: 780,
      }).item;
      const beforeCancellationRevision = threadRevision(fixture);
      expect(
        queue.cancel(fixture.scope, fixture.threadId, cancellable.id, {
          diagnostic: "user cancelled",
          now: 790,
        }),
      ).toMatchObject({ state: "cancelled", resolvedAt: 790 });
      expect(threadRevision(fixture)).toBe(beforeCancellationRevision + 1);
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-8", 810)?.id,
      ).toBe("queue-4");
      expect(
        queue.handleInvalidState(fixture.scope, fixture.threadId, "queue-4", {
          diagnostic: "actor became busy",
          now: 820,
          retryPolicy,
        }),
      ).toMatchObject({
        state: "pending",
        invalidStateRequeues: 1,
        retryCount: 0,
      });
      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "anchor-9", 830)?.id,
      ).toBe("queue-4");
      expect(
        queue.handleInvalidState(fixture.scope, fixture.threadId, "queue-4", {
          diagnostic: "actor raced twice",
          now: 840,
          retryPolicy,
        }),
      ).toMatchObject({
        state: "retry_wait",
        invalidStateRequeues: 1,
        retryCount: 1,
        nextAttemptAt: 940,
      });
      expect(fixture.database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      fixture.database.close();
    }
  });

  it("persists idempotent user cancellation and queue-source Steer without touching the current draft", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const operations = new ConversationOperationRepository(fixture.database);
      const completions = new SubmissionCompletionRepository(fixture.database);

      const initialDraft = drafts.get(fixture.scope, fixture.threadId);
      const cancellable = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "cancel-idempotent-row",
        mutationId: "cancel-idempotent-enqueue",
        text: initialDraft.text,
        contextExcerpts: initialDraft.contextExcerpts,
        attachmentIds: initialDraft.attachments.map(({ id }) => id),
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: initialDraft.revision,
        },
        now: 600,
      }).item;
      const cancelRevision = threadRevision(fixture);
      const cancellation = queue.cancelIdempotently(
        fixture.scope,
        fixture.threadId,
        cancellable.id,
        {
          mutationId: "cancel-idempotent-operation",
          expectedThreadRevision: cancelRevision,
          now: 610,
        },
      );
      expect(cancellation).toMatchObject({
        replayed: false,
        item: {
          state: "cancelled",
          cancellationMutationId: "cancel-idempotent-operation",
        },
      });
      expect(threadRevision(fixture)).toBe(cancelRevision + 1);
      expect(
        queue.cancelIdempotently(
          fixture.scope,
          fixture.threadId,
          cancellable.id,
          {
            mutationId: "cancel-idempotent-operation",
            expectedThreadRevision: 0,
            now: 999,
          },
        ),
      ).toMatchObject({ replayed: true, item: { resolvedAt: 610 } });
      expect(() =>
        queue.cancelIdempotently(
          fixture.scope,
          fixture.threadId,
          "another-row",
          {
            mutationId: "cancel-idempotent-operation",
            expectedThreadRevision: threadRevision(fixture),
            now: 620,
          },
        ),
      ).toThrow(
        new DomainError(
          "conflict",
          "The cancellation mutation ID is already used for another queued input.",
        ),
      );

      const queuedDraft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "steer this queued input",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: drafts.get(fixture.scope, fixture.threadId).revision,
        now: 630,
      });
      const steerExpectedThreadRevision = threadRevision(fixture);
      const steered = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "queue-source-steer-row",
        mutationId: "queue-source-steer-enqueue",
        text: queuedDraft.text,
        contextExcerpts: queuedDraft.contextExcerpts,
        attachmentIds: queuedDraft.attachments.map(({ id }) => id),
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: steerExpectedThreadRevision,
          expectedDraftRevision: queuedDraft.revision,
        },
        now: 640,
      }).item;
      const currentDraft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "do not clear this current draft",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: drafts.get(fixture.scope, fixture.threadId).revision,
        now: 650,
      });
      const reservationRevision = threadRevision(fixture);
      const reservation = queue.reserveHeadForSteer(
        fixture.scope,
        fixture.threadId,
        steered.id,
        {
          steerOperationId: "queue-source-steer-operation",
          expectedThreadRevision: reservationRevision,
          now: 660,
        },
      );
      expect(reservation).toMatchObject({
        priorState: "pending",
        priorNextAttemptAt: null,
        priorDiagnostic: null,
        item: { state: "dispatching", deliveryMode: "steer" },
      });
      const receipt = operations.prepareQueuedInputSteer(
        fixture.scope,
        fixture.threadId,
        {
          mutationId: "queue-source-steer-operation",
          queuedInputId: steered.id,
          text: steered.text,
          contextExcerpts: steered.contextExcerpts,
          attachmentIds: steered.attachments.map(({ id }) => id),
          taskContexts: steered.taskContexts,
          expectedThreadRevision: reservationRevision,
          priorQueueState: reservation.priorState,
          priorNextAttemptAt: reservation.priorNextAttemptAt,
          priorDiagnostic: reservation.priorDiagnostic,
          now: 660,
        },
      );
      expect(receipt).toMatchObject({
        source: "queued_input",
        queuedInputId: steered.id,
        state: "prepared",
      });
      operations.markSteerSubmissionStarted(
        fixture.scope,
        receipt.mutationId,
        { kind: "turn" as const, turnId: "active-turn-1" },
      );
      operations.markSteerInFlight(
        fixture.scope,
        receipt.mutationId,
        670,
        "pending_materialization",
      );
      expect(
        operations.getSteer(fixture.scope, receipt.mutationId),
      ).toMatchObject({ state: "pending_materialization" });
      expect(
        queue.get(fixture.scope, fixture.threadId, steered.id),
      ).toMatchObject({ state: "dispatching", deliveryMode: "steer" });
      const acceptanceRevision = threadRevision(fixture);
      fixture.database.transaction(() => {
        operations.acceptSteer(fixture.scope, receipt.mutationId, 680);
        completions.recordAccepted(fixture.scope, fixture.threadId, {
          operationId: receipt.applicationOperationId,
          acceptedAt: 680,
          backendCorrelation: "backend-queue-steer",
        });
        queue.acceptSteered(fixture.scope, fixture.threadId, steered.id, {
          steerOperationId: receipt.mutationId,
          expectedState: "dispatching",
          acceptedAt: 680,
          backendCorrelation: "backend-queue-steer",
        });
      })();
      expect(threadRevision(fixture)).toBe(acceptanceRevision + 1);
      expect(
        queue.get(fixture.scope, fixture.threadId, steered.id),
      ).toMatchObject({ state: "accepted", deliveryMode: null });
      expect(drafts.get(fixture.scope, fixture.threadId)).toMatchObject({
        text: currentDraft.text,
        revision: currentDraft.revision,
      });
      expect(
        completions.find(
          fixture.scope,
          fixture.threadId,
          receipt.applicationOperationId,
        ),
      ).toMatchObject({ backendCorrelation: "backend-queue-steer" });
      expect(
        completions.find(fixture.scope, fixture.threadId, steered.mutationId),
      ).toBeUndefined();
      expect(() =>
        fixture.database
          .prepare(
            `UPDATE queued_inputs SET delivery_mode = 'steer'
             WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?`,
          )
          .run(fixture.scope.tenantId, fixture.scope.principalId, steered.id),
      ).toThrow();
    } finally {
      fixture.database.close();
    }
  });

  it("rejects cancel and restore after a failed user input is acknowledged", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const source = drafts.get(fixture.scope, fixture.threadId);
      const queued = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "acknowledged-failure-row",
        mutationId: "acknowledged-failure-enqueue",
        text: source.text,
        contextExcerpts: source.contextExcerpts,
        attachmentIds: source.attachments.map(({ id }) => id),
        taskReferences: source.taskReferences,
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: source.revision,
        },
        now: 600,
      }).item;
      expect(
        queue.claimHead(
          fixture.scope,
          fixture.threadId,
          "acknowledged-failure-anchor",
          610,
        ),
      ).toMatchObject({ id: queued.id, state: "dispatching" });
      expect(
        queue.handleCleanFailure(fixture.scope, fixture.threadId, queued.id, {
          expectedState: "dispatching",
          retryable: false,
          diagnostic: "proven not accepted",
          now: 620,
          retryPolicy: {
            maximumRetries: 0,
            baseDelayMilliseconds: 100,
            maximumDelayMilliseconds: 100,
          },
        }),
      ).toMatchObject({ state: "failed", failureAcknowledgedAt: null });
      expect(
        queue.acknowledgeFailure(
          fixture.scope,
          fixture.threadId,
          queued.id,
          630,
        ),
      ).toMatchObject({ state: "failed", failureAcknowledgedAt: 630 });

      const expectedThreadRevision = threadRevision(fixture);
      const expectedDraftRevision = drafts.get(
        fixture.scope,
        fixture.threadId,
      ).revision;
      expect(() =>
        queue.cancelIdempotently(fixture.scope, fixture.threadId, queued.id, {
          mutationId: "acknowledged-failure-cancel",
          expectedThreadRevision,
          now: 640,
        }),
      ).toThrow("unacknowledged failed");
      expect(() =>
        queue.restoreIdempotently(fixture.scope, fixture.threadId, queued.id, {
          mutationId: "acknowledged-failure-restore",
          expectedThreadRevision,
          expectedDraftRevision,
          now: 650,
        }),
      ).toThrow("unacknowledged failed");
      expect(
        queue.get(fixture.scope, fixture.threadId, queued.id),
      ).toMatchObject({
        state: "failed",
        failureAcknowledgedAt: 630,
        cancellationMutationId: null,
      });
      expect(drafts.get(fixture.scope, fixture.threadId)).toMatchObject({
        text: "",
        revision: expectedDraftRevision,
      });
      expect(threadRevision(fixture)).toBe(expectedThreadRevision);
    } finally {
      fixture.database.close();
    }
  });

  it.each([65_536, 65_537, 262_144])("restores %i-byte direct input within the shared composer budget", bytes => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const initialDraft = drafts.get(fixture.scope, fixture.threadId);
      new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, { text: "", contextExcerpts: [], attachmentIds: [], taskReferenceIds: [],
        expectedRevision: initialDraft.revision, now: 590 });
      const text = "é".repeat(Math.floor(bytes / 2)) + (bytes % 2 ? "x" : "");
      const queued = queue.enqueue(fixture.scope, fixture.threadId, {
        mutationId: randomUUID(), text, contextExcerpts: [], attachmentIds: [], taskReferences: [],
        source: { kind: "direct_input", resolvedDeliveryMode: "queue", expectedThreadRevision: threadRevision(fixture) }, now: 600,
      }).item;
      const before = drafts.get(fixture.scope, fixture.threadId);
      const revision = threadRevision(fixture);
      const mutationId = randomUUID();
      const restore = () => queue.restoreIdempotently(fixture.scope, fixture.threadId, queued.id, {
        mutationId, expectedThreadRevision: revision, expectedDraftRevision: before.revision, now: 610,
      });
      expect(restore()).toMatchObject({ item: { state: "cancelled" }, draft: { text } });
      expect(restore()).toMatchObject({ replayed: true, draft: { text } });
    } finally { fixture.database.close(); }
  });

  it.each(["direct_input", "composer", "at_byte_limit"] as const)(
    "preserves the source of an inline-body look-alike on queue restoration (%s)", source => {
      const fixture = createFixture();
      try {
        bindDiscovered(fixture);
        const queue = new QueuedInputRepository(fixture.database);
        const drafts = new ConversationDraftRepository(fixture.database);
        const ref = { threadId: fixture.threadId, title: "Related work" };
        const overhead = Buffer.byteLength(formatInlineThreadReferenceText([ref, "x"])) - 1;
        const suffix = source === "at_byte_limit" ? "x".repeat(MAXIMUM_THREAD_INPUT_BYTES - overhead) : " here";
        const parts = [ref, suffix];
        const text = formatInlineThreadReferenceText(parts);
        const initial = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
          text: source === "composer" ? text : "", contextExcerpts: [], attachmentIds: [], taskReferenceIds: [],
          expectedRevision: drafts.get(fixture.scope, fixture.threadId).revision, now: 590,
        });
        const queued = queue.enqueue(fixture.scope, fixture.threadId, {
          mutationId: randomUUID(), text, contextExcerpts: [], attachmentIds: [], taskReferences: [],
          source: source === "composer"
            ? { kind: "composer", requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue",
                expectedThreadRevision: threadRevision(fixture), expectedDraftRevision: initial.revision }
            : { kind: "direct_input", resolvedDeliveryMode: "queue", expectedThreadRevision: threadRevision(fixture) },
          now: 600,
        }).item;
        const request = { mutationId: randomUUID(), expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: drafts.get(fixture.scope, fixture.threadId).revision, now: 610 };
        const restore = () => queue.restoreIdempotently(fixture.scope, fixture.threadId, queued.id, request);
        if (source === "at_byte_limit") {
          expect(Buffer.byteLength(text)).toBe(MAXIMUM_THREAD_INPUT_BYTES);
          expect(restore).toThrow(/exceeds the composer size limit/);
          expect(drafts.get(fixture.scope, fixture.threadId).text).toBe("");
          expect(queue.get(fixture.scope, fixture.threadId, queued.id).state).toBe("pending");
        } else {
          const restored = restore();
          expect(readThreadReferenceBody(restored.draft.text).parts).toEqual(source === "composer" ? parts : [text]);
          expect(restore()).toMatchObject({ replayed: true, draft: restored.draft });
        }
      } finally { fixture.database.close(); }
    },
  );

  it("atomically restores the complete queued composer payload and replays its receipt", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const attachments = new ComposerAttachmentRepository(fixture.database);
      const firstAttachmentId = "018f47cb-5f45-7f93-8d8d-111111111111";
      const secondAttachmentId = "018f47cb-5f45-7f93-8d8d-222222222222";
      for (const [index, attachmentId] of [
        firstAttachmentId,
        secondAttachmentId,
      ].entries()) {
        attachments.recordUpload(
          fixture.scope,
          fixture.threadId,
          attachmentId,
          {
            digest: String(index + 1).repeat(64),
            byteSize: index + 1,
            descriptor:
              index === 0
                ? {
                    id: attachmentId,
                    kind: "image",
                    fileName: "first.png",
                    mediaType: "image/png",
                    byteSize: index + 1,
                  }
                : {
                    id: attachmentId,
                    kind: "file",
                    fileName: "second.txt",
                    mediaType: "application/octet-stream",
                    byteSize: index + 1,
                  },
            ...(index === 0 ? { imageWidth: 10, imageHeight: 20 } : {}),
          },
          600 + index,
        );
      }
      const excerpt = {
        id: "018f47cb-5f45-7f93-8d8d-333333333333",
        excerpt: "selected restore context",
        source: {
          kind: "workspace_file" as const,
          rootId: "primary" as const,
          path: "src/restore.ts",
          revision: "restore-revision",
        },
        locator: {
          kind: "line_range" as const,
          startLine: 3,
          endLine: 4,
        },
      };
      const current = drafts.get(fixture.scope, fixture.threadId);
      const source = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "restore every structured field",
        selectedSkillId: "skill:restore",
        contextExcerpts: [excerpt],
        attachmentIds: [secondAttachmentId, firstAttachmentId],
        taskReferenceIds: [],
        expectedRevision: current.revision,
        now: 610,
      });
      const queued = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "structured-restore-row",
        mutationId: "structured-restore-enqueue",
        text: source.text,
        selectedSkillId: source.selectedSkillId ?? undefined,
        contextExcerpts: source.contextExcerpts,
        attachmentIds: source.attachments.map(({ id }) => id),
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: source.revision,
        },
        now: 620,
      }).item;
      const emptyDraft = drafts.get(fixture.scope, fixture.threadId);
      const expectedThreadRevision = threadRevision(fixture);
      const restored = queue.restoreIdempotently(
        fixture.scope,
        fixture.threadId,
        queued.id,
        {
          mutationId: "structured-restore-operation",
          expectedThreadRevision,
          expectedDraftRevision: emptyDraft.revision,
          now: 630,
        },
      );
      expect(restored).toMatchObject({
        replayed: false,
        item: { state: "cancelled", diagnostic: "Restored to composer." },
        draft: {
          text: source.text,
          selectedSkillId: "skill:restore",
          contextExcerpts: [excerpt],
          revision: emptyDraft.revision + 1,
        },
      });
      expect(restored.draft.attachments.map(({ id }) => id)).toEqual([
        secondAttachmentId,
        firstAttachmentId,
      ]);
      expect(threadRevision(fixture)).toBe(expectedThreadRevision + 1);
      expect(
        queue.restoreIdempotently(fixture.scope, fixture.threadId, queued.id, {
          mutationId: "structured-restore-operation",
          expectedThreadRevision,
          expectedDraftRevision: emptyDraft.revision,
          now: 999,
        }),
      ).toMatchObject({
        replayed: true,
        draft: { revision: restored.draft.revision },
      });
      expect(() =>
        queue.restoreIdempotently(fixture.scope, fixture.threadId, queued.id, {
          mutationId: "structured-restore-operation",
          expectedThreadRevision: expectedThreadRevision + 1,
          expectedDraftRevision: emptyDraft.revision,
          now: 1000,
        }),
      ).toThrow("mutation ID is already used");
      expect(fixture.database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      fixture.database.close();
    }
  });

  it.each(["text", "skill", "context", "attachments"] as const)(
    "rejects restoration when the durable draft has nonempty %s",
    (dimension) => {
      const fixture = createFixture();
      try {
        bindDiscovered(fixture);
        const queue = new QueuedInputRepository(fixture.database);
        const drafts = new ConversationDraftRepository(fixture.database);
        const current = drafts.get(fixture.scope, fixture.threadId);
        const source = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
          text: "queued restore source",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferenceIds: [],
          expectedRevision: current.revision,
          now: 600,
        });
        const queued = queue.enqueue(fixture.scope, fixture.threadId, {
          id: `nonempty-${dimension}-restore-row`,
          mutationId: `nonempty-${dimension}-restore-enqueue`,
          text: source.text,
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "composer",
            requestedDeliveryMode: "queue",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: threadRevision(fixture),
            expectedDraftRevision: source.revision,
          },
          now: 610,
        }).item;
        const empty = drafts.get(fixture.scope, fixture.threadId);
        let attachmentIds: string[] = [];
        if (dimension === "attachments") {
          const attachmentId = "018f47cb-5f45-7f93-8d8d-444444444444";
          new ComposerAttachmentRepository(fixture.database).recordUpload(
            fixture.scope,
            fixture.threadId,
            attachmentId,
            {
              digest: "4".repeat(64),
              byteSize: 4,
              descriptor: {
                id: attachmentId,
                kind: "file",
                fileName: "occupied.txt",
                mediaType: "application/octet-stream",
                byteSize: 4,
              },
            },
            620,
          );
          attachmentIds = [attachmentId];
        }
        const excerpt = {
          id: "018f47cb-5f45-7f93-8d8d-555555555555",
          excerpt: "occupied context",
          source: {
            kind: "workspace_file" as const,
            rootId: "primary" as const,
            path: "src/occupied.ts",
            revision: "occupied-revision",
          },
          locator: {
            kind: "line_range" as const,
            startLine: 1,
            endLine: 1,
          },
        };
        const occupied = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
          text: dimension === "text" ? " " : "",
          ...(dimension === "skill"
            ? { selectedSkillId: "skill:occupied" }
            : {}),
          contextExcerpts: dimension === "context" ? [excerpt] : [],
          attachmentIds,
          taskReferenceIds: [],
          expectedRevision: empty.revision,
          now: 630,
        });
        const beforeThreadRevision = threadRevision(fixture);
        expect(() =>
          queue.restoreIdempotently(
            fixture.scope,
            fixture.threadId,
            queued.id,
            {
              mutationId: `nonempty-${dimension}-restore-operation`,
              expectedThreadRevision: beforeThreadRevision,
              expectedDraftRevision: occupied.revision,
              now: 640,
            },
          ),
        ).toThrow("composer must be empty");
        expect(drafts.get(fixture.scope, fixture.threadId)).toMatchObject({
          revision: occupied.revision,
          text: occupied.text,
        });
        expect(
          queue.get(fixture.scope, fixture.threadId, queued.id).state,
        ).toBe("pending");
        expect(threadRevision(fixture)).toBe(beforeThreadRevision);
      } finally {
        fixture.database.close();
      }
    },
  );

  it("rejects non-browser provenance, terminal state, wrong scope, and stale revision fences without partial changes", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const agent = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "agent-control-restore-row",
        mutationId: "agent-control-restore-enqueue",
        text: "agent control input",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "agent_control",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          initiatingAgentThreadId: fixture.secondThreadId,
        },
        now: 600,
      }).item;
      expect(() =>
        queue.restoreIdempotently(fixture.scope, fixture.threadId, agent.id, {
          mutationId: "agent-control-restore-operation",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: drafts.get(fixture.scope, fixture.threadId)
            .revision,
          now: 610,
        }),
      ).toThrow("Only browser-origin user queued input");

      const automationSource = createAutomationQueueSource(
        fixture,
        "automation-restore-enqueue",
      );
      const automation = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "automation-restore-row",
        mutationId: "automation-restore-enqueue",
        text: "automation input",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "automation",
          claimToken: automationSource.claimToken,
          automationId: automationSource.automationId,
          automationRunId: automationSource.automationRunId,
        },
        now: 620,
      }).item;
      expect(() =>
        queue.restoreIdempotently(
          fixture.scope,
          fixture.threadId,
          automation.id,
          {
            mutationId: "automation-restore-operation",
            expectedThreadRevision: threadRevision(fixture),
            expectedDraftRevision: drafts.get(fixture.scope, fixture.threadId)
              .revision,
            now: 630,
          },
        ),
      ).toThrow("Only browser-origin user queued input");

      const current = drafts.get(fixture.scope, fixture.threadId);
      const source = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "browser restore input",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: current.revision,
        now: 640,
      });
      const browser = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "browser-restore-fences-row",
        mutationId: "browser-restore-fences-enqueue",
        text: source.text,
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: source.revision,
        },
        now: 650,
      }).item;
      const empty = drafts.get(fixture.scope, fixture.threadId);
      const currentThreadRevision = threadRevision(fixture);
      expect(() =>
        queue.restoreIdempotently(fixture.scope, fixture.threadId, browser.id, {
          mutationId: "stale-thread-restore-operation",
          expectedThreadRevision: currentThreadRevision - 1,
          expectedDraftRevision: empty.revision,
          now: 660,
        }),
      ).toThrow("thread changed");
      expect(() =>
        queue.restoreIdempotently(fixture.scope, fixture.threadId, browser.id, {
          mutationId: "stale-draft-restore-operation",
          expectedThreadRevision: currentThreadRevision,
          expectedDraftRevision: empty.revision - 1,
          now: 670,
        }),
      ).toThrow("draft changed");
      expect(() =>
        queue.restoreIdempotently(
          fixture.scope,
          fixture.secondThreadId,
          browser.id,
          {
            mutationId: "wrong-thread-restore-operation",
            expectedThreadRevision: currentThreadRevision,
            expectedDraftRevision: empty.revision,
            now: 680,
          },
        ),
      ).toThrow();
      expect(queue.get(fixture.scope, fixture.threadId, browser.id).state).toBe(
        "pending",
      );
      expect(drafts.get(fixture.scope, fixture.threadId)).toMatchObject({
        text: "",
        revision: empty.revision,
      });
      expect(threadRevision(fixture)).toBe(currentThreadRevision);
      queue.cancel(fixture.scope, fixture.threadId, browser.id, { now: 690 });
      expect(() =>
        queue.restoreIdempotently(fixture.scope, fixture.threadId, browser.id, {
          mutationId: "terminal-restore-operation",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: empty.revision,
          now: 700,
        }),
      ).toThrow(
        "Only pending, retry-scheduled, or unacknowledged failed",
      );
    } finally {
      fixture.database.close();
    }
  });

  it("retains a scope-authorized cancellation projection after archival", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const draft = new ConversationDraftRepository(fixture.database).get(
        fixture.scope,
        fixture.threadId,
      );
      const item = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "cancel-before-archive",
        mutationId: "cancel-before-archive-enqueue",
        text: draft.text,
        contextExcerpts: draft.contextExcerpts,
        attachmentIds: draft.attachments.map(({ id }) => id),
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: draft.revision,
        },
        now: 600,
      }).item;
      const expectedThreadRevision = threadRevision(fixture);
      queue.cancelIdempotently(fixture.scope, fixture.threadId, item.id, {
        mutationId: "cancel-before-archive-operation",
        expectedThreadRevision,
        now: 610,
      });
      fixture.database
        .prepare(
          `
            UPDATE thread_principal_state
            SET inventory_state = 'archived'
            WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?
          `,
        )
        .run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.threadId,
        );

      expect(
        queue.cancelIdempotently(fixture.scope, fixture.threadId, item.id, {
          mutationId: "cancel-before-archive-operation",
          expectedThreadRevision: 0,
          now: 999,
        }),
      ).toMatchObject({ replayed: true, item: { state: "cancelled" } });
      // The cancelled row is retained history, outside the presented queue.
      expect(
        queue.readProjectionState(fixture.scope, fixture.threadId),
      ).toEqual({
        threadRevision: expectedThreadRevision + 1,
        records: [],
      });
      expect(queue.list(fixture.scope, fixture.threadId)).toEqual([
        expect.objectContaining({ id: item.id, state: "cancelled" }),
      ]);
      expect(() =>
        queue.readProjectionState(
          { ...fixture.scope, principalId: "another-principal" },
          fixture.threadId,
        ),
      ).toThrow("thread was not found");
    } finally {
      fixture.database.close();
    }
  });

  it("restores the exact retry boundary when a prepared queue-source Steer is proven not applied", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const drafts = new ConversationDraftRepository(fixture.database);
      const operations = new ConversationOperationRepository(fixture.database);
      const draft = drafts.get(fixture.scope, fixture.threadId);
      const item = queue.enqueue(fixture.scope, fixture.threadId, {
        id: "restore-queue-source-steer-row",
        mutationId: "restore-queue-source-enqueue",
        text: draft.text,
        contextExcerpts: draft.contextExcerpts,
        attachmentIds: draft.attachments.map(({ id }) => id),
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: draft.revision,
        },
        now: 600,
      }).item;
      queue.claimHead(fixture.scope, fixture.threadId, "retry-boundary", 610);
      const retry = queue.handleCleanFailure(
        fixture.scope,
        fixture.threadId,
        item.id,
        {
          expectedState: "dispatching",
          retryable: true,
          diagnostic: "temporary failure",
          now: 620,
          retryPolicy: {
            maximumRetries: 2,
            baseDelayMilliseconds: 100,
            maximumDelayMilliseconds: 1_000,
          },
        },
      );
      expect(retry).toMatchObject({
        state: "retry_wait",
        nextAttemptAt: 720,
        diagnostic: "temporary failure",
      });
      const expectedThreadRevision = threadRevision(fixture);
      const reservation = queue.reserveHeadForSteer(
        fixture.scope,
        fixture.threadId,
        item.id,
        {
          steerOperationId: "restore-queue-source-steer",
          expectedThreadRevision,
          now: 630,
        },
      );
      expect(reservation).toMatchObject({
        priorState: "retry_wait",
        priorNextAttemptAt: 720,
        priorDiagnostic: "temporary failure",
      });
      const receipt = operations.prepareQueuedInputSteer(
        fixture.scope,
        fixture.threadId,
        {
          mutationId: "restore-queue-source-steer",
          queuedInputId: item.id,
          text: item.text,
          contextExcerpts: item.contextExcerpts,
          attachmentIds: item.attachments.map(({ id }) => id),
          taskContexts: item.taskContexts,
          expectedThreadRevision,
          priorQueueState: reservation.priorState,
          priorNextAttemptAt: reservation.priorNextAttemptAt,
          priorDiagnostic: reservation.priorDiagnostic,
          now: 630,
        },
      );
      const beforeRestoreRevision = threadRevision(fixture);
      fixture.database.transaction(() => {
        operations.rejectSteerBeforeAcceptance(
          fixture.scope,
          receipt.mutationId,
        );
        queue.restoreSteerReservation(
          fixture.scope,
          fixture.threadId,
          item.id,
          {
            steerOperationId: receipt.mutationId,
            expectedState: "dispatching",
            priorState: receipt.priorQueueState,
            priorNextAttemptAt: receipt.priorNextAttemptAt,
            priorDiagnostic: receipt.priorDiagnostic,
            now: 640,
          },
        );
      })();
      expect(threadRevision(fixture)).toBe(beforeRestoreRevision + 1);
      expect(queue.get(fixture.scope, fixture.threadId, item.id)).toMatchObject(
        {
          state: "retry_wait",
          deliveryMode: null,
          nextAttemptAt: 720,
          diagnostic: "temporary failure",
        },
      );
      expect(
        operations.findSteer(fixture.scope, receipt.mutationId),
      ).toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });

  it("prepares a skill-only steering operation from the authoritative draft", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const draft = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "",
        selectedSkillId: "opaque-review-skill",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: 1,
        now: 590,
      });
      const operations = new ConversationOperationRepository(fixture.database);

      expect(
        operations.prepareSteer(fixture.scope, fixture.threadId, {
          mutationId: "skill-only-steer",
          text: "",
          selectedSkillId: "opaque-review-skill",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: draft.revision,
          now: 600,
        }),
      ).toMatchObject({
        mutationId: "skill-only-steer",
        selectedSkillId: "opaque-review-skill",
        expectedDraftRevision: draft.revision,
        state: "prepared",
      });
      expect(operations.listPreparedDraftSteers(fixture.scope)).toEqual([
        expect.objectContaining({
          mutationId: "skill-only-steer",
          source: "draft",
          state: "prepared",
        }),
      ]);
    } finally {
      fixture.database.close();
    }
  });

  it("retains a pending steer draft and preserves a newer edit on materialization", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const drafts = new ConversationDraftRepository(fixture.database);
      const operations = new ConversationOperationRepository(fixture.database);
      const submitted = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "Steer this exact draft",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: drafts.get(fixture.scope, fixture.threadId).revision,
        now: 600,
      });
      const receipt = operations.prepareSteer(fixture.scope, fixture.threadId, {
        mutationId: "pending-draft-steer",
        text: submitted.text,
        contextExcerpts: submitted.contextExcerpts,
        attachmentIds: submitted.attachments.map(({ id }) => id),
        taskReferences: [],
        expectedThreadRevision: threadRevision(fixture),
        expectedDraftRevision: submitted.revision,
        now: 610,
      });
      expect(() =>
        operations.prepareSteer(fixture.scope, fixture.threadId, {
          mutationId: "second-prepared-draft-steer",
          text: submitted.text,
          contextExcerpts: submitted.contextExcerpts,
          attachmentIds: submitted.attachments.map(({ id }) => id),
          taskReferences: [],
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: submitted.revision,
          now: 611,
        }),
      ).toThrow("Wait for the previous steering input to appear");
      operations.markSteerSubmissionStarted(
        fixture.scope,
        receipt.mutationId,
        { kind: "turn" as const, turnId: "active-turn-1" },
      );
      expect(operations.listPreparedDraftSteers(fixture.scope)).toEqual([]);
      const beforePendingRevision = threadRevision(fixture);
      expect(
        operations.markSteerInFlight(
          fixture.scope,
          receipt.mutationId,
          620,
          "pending_materialization",
        ),
      ).toMatchObject({ state: "pending_materialization" });
      expect(threadRevision(fixture)).toBe(beforePendingRevision + 1);
      expect(drafts.get(fixture.scope, fixture.threadId)).toMatchObject({
        text: submitted.text,
        revision: submitted.revision,
      });
      expect(
        operations.hasPendingMaterializationSteer(
          fixture.scope,
          fixture.threadId,
        ),
      ).toBe(true);
      expect(() =>
        operations.prepareSteer(fixture.scope, fixture.threadId, {
          mutationId: "second-pending-draft-steer",
          text: submitted.text,
          contextExcerpts: submitted.contextExcerpts,
          attachmentIds: submitted.attachments.map(({ id }) => id),
          taskReferences: [],
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: submitted.revision,
          now: 630,
        }),
      ).toThrow("Wait for the previous steering input to appear");

      const newer = new InventoryRepository(fixture.database).saveDraft(fixture.scope, fixture.threadId, {
        text: "A newer composer edit",
        contextExcerpts: [],
        attachmentIds: [],
        taskReferenceIds: [],
        expectedRevision: submitted.revision,
        now: 640,
      });
      operations.acceptSteer(fixture.scope, receipt.mutationId, 650);

      expect(
        operations.getSteer(fixture.scope, receipt.mutationId),
      ).toMatchObject({ state: "accepted" });
      expect(drafts.get(fixture.scope, fixture.threadId)).toMatchObject({
        text: newer.text,
        revision: newer.revision,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("arbitrates archive atomically with durable queue work and stores a compact replay receipt", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const inventory = new InventoryRepository(fixture.database);
      const draft = fixture.database
        .prepare(
          "SELECT text, revision FROM thread_drafts WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?",
        )
        .get(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.threadId,
        ) as { text: string; revision: number };
      queue.enqueue(fixture.scope, fixture.threadId, {
        id: "archive-barrier-queue",
        mutationId: "archive-barrier-queue-operation",
        text: draft.text,
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: draft.revision,
        },
        now: 600,
      });
      expect(
        inventory.findArchiveDurablyBlockedThreadIds(fixture.scope, [
          fixture.threadId,
        ]),
      ).toEqual(new Set([fixture.threadId]));

      expect(() =>
        inventory.archiveThreads(fixture.scope, fixture.threadId, {
          expectedRevision: 0,
          mutationId: "archive-barrier",
          includeDescendants: false,
          expectedThreadIds: [fixture.threadId],
          blockedThreadIds: new Set(),
          executionWorkspaceDisposition: { kind: "keep" },
          now: 610,
        }),
      ).toThrow("active or unresolved work");
      expect(
        inventory.getInventory(fixture.scope, fixture.threadId).inventoryState,
      ).toBe("active");

      fixture.database
        .prepare(
          "UPDATE queued_inputs SET state = 'cancelled', resolved_at = ? WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?",
        )
        .run(
          620,
          fixture.scope.tenantId,
          fixture.scope.principalId,
          "archive-barrier-queue",
        );
      const archived = inventory.archiveThreads(
        fixture.scope,
        fixture.threadId,
        {
          expectedRevision: 0,
          mutationId: "archive-barrier",
          includeDescendants: false,
          expectedThreadIds: [fixture.threadId],
          blockedThreadIds: new Set(),
          executionWorkspaceDisposition: { kind: "keep" },
          now: 630,
        },
      );
      expect(archived).toMatchObject({
        replayed: false,
        states: [{ threadId: fixture.threadId, inventoryState: "archived" }],
      });
      const receipt = fixture.database
        .prepare(
          "SELECT result_json AS resultJson FROM mutation_receipts WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?",
        )
        .get(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          "archive-barrier",
        ) as { resultJson: string };
      expect(JSON.parse(receipt.resultJson)).toEqual({
        version: 2,
        threadIds: [fixture.threadId],
        movedTaskIds: [],
      });

      fixture.database
        .prepare(
          "UPDATE application_threads SET availability = 'missing' WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?",
        )
        .run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.threadId,
        );
      expect(
        inventory.findArchiveThreadsReplay(fixture.scope, fixture.threadId, {
          expectedRevision: 0,
          mutationId: "archive-barrier",
          includeDescendants: false,
        }),
      ).toMatchObject({
        threadIds: [fixture.threadId],
        states: [{ threadId: fixture.threadId, inventoryState: "archived" }],
      });
      expect(() =>
        inventory.findArchiveThreadsReplay(fixture.scope, fixture.threadId, {
          expectedRevision: 1,
          mutationId: "archive-barrier",
          includeDescendants: false,
        }),
      ).toThrow("mutation ID was reused");
    } finally {
      fixture.database.close();
    }
  });

  it("rejects enqueue and dispatch claims after archival", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const queue = new QueuedInputRepository(fixture.database);
      const draft = fixture.database
        .prepare(
          "SELECT text, revision FROM thread_drafts WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?",
        )
        .get(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.threadId,
        ) as { text: string; revision: number };
      queue.enqueue(fixture.scope, fixture.threadId, {
        id: "archived-claim-queue",
        mutationId: "archived-claim-operation",
        text: draft.text,
        contextExcerpts: [],
        attachmentIds: [],
        taskReferences: [],
        source: {
          kind: "composer",
          requestedDeliveryMode: "queue",
          resolvedDeliveryMode: "queue",
          expectedThreadRevision: threadRevision(fixture),
          expectedDraftRevision: draft.revision,
        },
        now: 600,
      });
      fixture.database
        .prepare(
          "UPDATE thread_principal_state SET inventory_state = 'archived', inventory_revision = inventory_revision + 1 WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?",
        )
        .run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.threadId,
        );

      expect(
        queue.claimHead(fixture.scope, fixture.threadId, "archive-anchor", 610),
      ).toBeUndefined();
      expect(
        queue.get(fixture.scope, fixture.threadId, "archived-claim-queue"),
      ).toMatchObject({ state: "pending", retryAnchor: null });
      expect(() =>
        queue.enqueue(fixture.scope, fixture.threadId, {
          id: "archived-enqueue",
          mutationId: "archived-enqueue-operation",
          text: "blocked",
          contextExcerpts: [],
          attachmentIds: [],
          taskReferences: [],
          source: {
            kind: "composer",
            requestedDeliveryMode: "queue",
            resolvedDeliveryMode: "queue",
            expectedThreadRevision: threadRevision(fixture),
            expectedDraftRevision: draft.revision + 1,
          },
          now: 620,
        }),
      ).toThrow("archived thread cannot accept queued input");
    } finally {
      fixture.database.close();
    }
  });

  it("acknowledges one thread-level completion state through the visible completion", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const repository = new SubmissionCompletionRepository(fixture.database);
      repository.recordAccepted(fixture.scope, fixture.threadId, {
        operationId: "send-1",
        acceptedAt: 600,
        backendCorrelation: "user-entry-1",
      });
      expect(
        repository.observeCompletion(
          fixture.scope,
          fixture.threadId,
          "send-1",
          {
            completionIdentity: "assistant-entry-1",
            observedAt: 700,
            createAttention: true,
          },
        ),
      ).toMatchObject({
        lastCompletionIdentity: "assistant-entry-1",
        attentionCreatedAt: 700,
        acknowledgedAt: null,
      });
      expect(repository.listUnacknowledged(fixture.scope)).toHaveLength(1);
      repository.recordAccepted(fixture.scope, fixture.threadId, {
        operationId: "z-visible",
        acceptedAt: 710,
        backendCorrelation: "user-entry-2",
      });
      repository.observeCompletion(
        fixture.scope,
        fixture.threadId,
        "z-visible",
        {
          completionIdentity: "assistant-entry-2",
          observedAt: 750,
          createAttention: true,
        },
      );
      repository.recordAccepted(fixture.scope, fixture.threadId, {
        operationId: "a-late",
        acceptedAt: 740,
        backendCorrelation: "user-entry-3",
      });
      expect(
        repository.observeCompletion(
          fixture.scope,
          fixture.threadId,
          "a-late",
          {
            completionIdentity: "assistant-entry-3",
            observedAt: 750,
            createAttention: true,
          },
        ),
      ).toMatchObject({ attentionCreatedAt: 751 });
      expect(repository.listUnacknowledged(fixture.scope)).toHaveLength(3);

      expect(
        repository.acknowledgeThrough(
          fixture.scope,
          fixture.threadId,
          "z-visible",
          800,
        ),
      ).toMatchObject({ acknowledgedAt: 800 });
      expect(repository.listUnacknowledged(fixture.scope)).toMatchObject([
        { operationId: "a-late", acknowledgedAt: null },
      ]);
      expect(
        repository.acknowledgeThrough(
          fixture.scope,
          fixture.threadId,
          "z-visible",
          900,
        ),
      ).toMatchObject({ acknowledgedAt: 800 });
      expect(
        repository.find(
          {
            tenantId: fixture.scope.tenantId,
            principalId: "another-principal",
          },
          fixture.threadId,
          "send-1",
        ),
      ).toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });

  it("strictly parses interaction-response receipts and scrubs accepted response content", () => {
    const fixture = createFixture();
    const operationId = "00000000-0000-4000-8000-000000000001";
    try {
      const repository = new ConversationOperationRepository(fixture.database);
      repository.prepareRecoverableInteractionResponse(
        fixture.scope,
        fixture.threadId,
        {
          operationId,
          interactionId: "interaction-1",
          response: { kind: "text_input", value: "private response text" },
          backendResponse: {
            applicationOperationId: operationId,
            interactionId: "pi-interaction-1",
            kind: "text_input",
            value: "private response text",
          },
          now: 600,
        },
      );
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId)).toBe(false);
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)).toBeUndefined();
      expect(repository.isOperationAbandoned(fixture.scope, fixture.threadId, operationId)).toBe(false);
      repository.markInteractionResponseStarted(fixture.scope, operationId);
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)).toMatchObject({
        operationId, interactionId: "interaction-1", state: "uncertain",
        response: { kind: "text_input", value: "private response text" },
      });
      expect(repository.isOperationAbandoned(fixture.scope, fixture.threadId, operationId)).toBe(false);
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId)).toBe(true);
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId, operationId)).toBe(false);
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId, "another-operation")).toBe(true);
      expect(repository.hasUncertainNonSteerOperation({ ...fixture.scope, tenantId: "another-tenant" }, fixture.threadId)).toBe(false);
      expect(repository.hasUncertainNonSteerOperation({ ...fixture.scope, principalId: "another-principal" }, fixture.threadId)).toBe(false);
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, "another-thread")).toBe(false);
      const accepted = repository.acceptInteractionResponse(
        fixture.scope,
        operationId,
      );
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId)).toBe(false);
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)).toBeUndefined();
      expect(repository.isOperationAbandoned(fixture.scope, fixture.threadId, operationId)).toBe(false);

      expect(accepted).toMatchObject({
        operationId,
        interactionId: "interaction-1",
        state: "accepted",
      });
      expect(accepted.response).toBeUndefined();
      expect(accepted.backendResponse).toBeUndefined();
      const stored = fixture.database
        .prepare(
          `
            SELECT result_json AS resultJson
            FROM mutation_receipts
            WHERE mutation_id = ?
          `,
        )
        .get(operationId) as { resultJson: string };
      expect(stored.resultJson).not.toContain("private response text");

      fixture.database
        .prepare(
          `
            UPDATE mutation_receipts
            SET result_json = json_set(
              result_json,
              '$.response',
              json('{"kind":"text_input","value":"injected"}')
            )
            WHERE mutation_id = ?
          `,
        )
        .run(operationId);
      expect(() =>
        repository.getInteractionResponse(fixture.scope, operationId),
      ).toThrow("conversation_interaction_response_receipt_payload_invalid");
    } finally {
      fixture.database.close();
    }
  });

  it.each([
    { name: "Stop", operation: null },
    { name: "settings", operation: { action: "set_setting", settingId: "model", value: "native-model" } },
    { name: "rename", operation: { action: "rename", title: "A title" } },
    { name: "compaction", operation: { action: "compact" } },
  ] as const)("does not let an older uncertain Steer hide a newer uncertain $name", ({ operation }) => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const repository = new ConversationOperationRepository(fixture.database);
      const draft = new ConversationDraftRepository(fixture.database).get(fixture.scope, fixture.threadId);
      repository.prepareSteer(fixture.scope, fixture.threadId, { mutationId: "older-steer", text: draft.text,
        contextExcerpts: draft.contextExcerpts, attachmentIds: [], taskReferences: draft.taskReferences,
        expectedThreadRevision: threadRevision(fixture), expectedDraftRevision: draft.revision, now: 600 });
      repository.markSteerSubmissionStarted(fixture.scope, "older-steer", { kind: "turn", turnId: "native-turn" });
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId)).toBe(false);
      if (operation === null) {
        repository.prepareInterrupt(fixture.scope, fixture.threadId, { operationId: "newer-operation", now: 700 });
        repository.markInterruptStarted(fixture.scope, "newer-operation");
      } else {
        repository.prepareBackendAction(fixture.scope, fixture.threadId, { mutationId: "newer-operation", operation,
          expectedThreadRevision: threadRevision(fixture), ...(operation.action === "set_setting" ? { expectedSettingsRevision: 0 } : {}), now: 700 });
        repository.markBackendActionStarted(fixture.scope, "newer-operation");
      }
      expect(repository.findUncertainThreadOperation(fixture.scope, fixture.threadId)?.mutationId).toBe("older-steer");
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId)).toBe(true);
      // An arbitrary supplied operation ID must never exempt Stop/settings.
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId, "newer-operation")).toBe(true);
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId, "older-steer")).toBe(true);
      expect(repository.hasUncertainNonSteerOperation({ ...fixture.scope, tenantId: "foreign" }, fixture.threadId)).toBe(false);
      expect(repository.hasUncertainNonSteerOperation({ ...fixture.scope, principalId: "foreign" }, fixture.threadId)).toBe(false);
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, "foreign-thread")).toBe(false);
    } finally { fixture.database.close(); }
  });

  it("finds the oldest scoped uncertain permission independently of an older Steer and preserves a later Stop fence", () => {
    const fixture = createFixture();
    try {
      bindDiscovered(fixture);
      const repository = new ConversationOperationRepository(fixture.database);
      const draft = new ConversationDraftRepository(fixture.database).get(fixture.scope, fixture.threadId);
      repository.prepareSteer(fixture.scope, fixture.threadId, {
        mutationId: "older-steer", text: draft.text, contextExcerpts: draft.contextExcerpts,
        attachmentIds: [], taskReferences: draft.taskReferences,
        expectedThreadRevision: threadRevision(fixture), expectedDraftRevision: draft.revision, now: 500,
      });
      repository.markSteerSubmissionStarted(fixture.scope, "older-steer", { kind: "conversation" });
      const response = { kind: "confirmation" as const, confirmed: false };
      const earliest = "00000000-0000-4000-8000-000000000001";
      const next = "00000000-0000-4000-8000-000000000002";
      const later = "00000000-0000-4000-8000-000000000003";
      // Insert out of order to exercise both creation time and operation-ID ordering.
      for (const [operationId, now] of [[later, 700], [next, 600], [earliest, 600]] as const) {
        repository.prepareRecoverableInteractionResponse(fixture.scope, fixture.threadId, {
          operationId, interactionId: `interaction-${operationId}`, response,
          backendResponse: { applicationOperationId: operationId, interactionId: `provider-${operationId}`, ...response }, now,
        });
        repository.markInteractionResponseStarted(fixture.scope, operationId);
      }
      expect(repository.findUncertainThreadOperation(fixture.scope, fixture.threadId)?.mutationId).toBe("older-steer");
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)).toMatchObject({
        operationId: earliest, interactionId: `interaction-${earliest}`, response,
        backendResponse: { applicationOperationId: earliest, interactionId: `provider-${earliest}`, ...response },
      });
      expect(repository.findUncertainInteractionResponseForThread({ ...fixture.scope, tenantId: "foreign" }, fixture.threadId)).toBeUndefined();
      expect(repository.findUncertainInteractionResponseForThread({ ...fixture.scope, principalId: "foreign" }, fixture.threadId)).toBeUndefined();
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.secondThreadId)).toBeUndefined();

      repository.acceptInteractionResponse(fixture.scope, earliest);
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)?.operationId).toBe(next);
      repository.acceptInteractionResponse(fixture.scope, next);
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)?.operationId).toBe(later);
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId, later)).toBe(false);

      repository.prepareInterrupt(fixture.scope, fixture.threadId, { operationId: "newer-stop", now: 800 });
      repository.markInterruptStarted(fixture.scope, "newer-stop");
      expect(repository.hasUncertainNonSteerOperation(fixture.scope, fixture.threadId, later)).toBe(true);
      expect(repository.findUncertainThreadOperation(fixture.scope, fixture.threadId)?.mutationId).toBe("older-steer");
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)?.operationId).toBe(later);
    } finally { fixture.database.close(); }
  });

  it("CAS-accepts only the exact uncertain interaction response and preserves abandonment", () => {
    const fixture = createFixture();
    const repository = new ConversationOperationRepository(fixture.database);
    const operationId = "00000000-0000-4000-8000-000000000002";
    const response = { kind: "confirmation" as const, confirmed: true };
    try {
      repository.prepareRecoverableInteractionResponse(
        fixture.scope,
        fixture.threadId,
        {
          operationId,
          interactionId: "interaction-cas",
          response,
          backendResponse: {
            applicationOperationId: operationId,
            interactionId: "provider-interaction-cas",
            ...response,
          },
          now: 610,
        },
      );
      repository.markInteractionResponseStarted(fixture.scope, operationId);

      expect(
        repository.acceptInteractionResponseIfUncertain(
          fixture.scope,
          fixture.threadId,
          {
            operationId,
            interactionId: "interaction-cas",
            response: { kind: "confirmation", confirmed: false },
          },
        ),
      ).toBe(false);
      expect(
        repository.acceptInteractionResponseIfUncertain(
          { ...fixture.scope, principalId: "another-principal" },
          fixture.threadId,
          { operationId, interactionId: "interaction-cas", response },
        ),
      ).toBe(false);
      expect(
        repository.acceptInteractionResponseIfUncertain(
          fixture.scope,
          fixture.threadId,
          { operationId, interactionId: "interaction-cas", response },
        ),
      ).toBe(true);
      expect(
        repository.getInteractionResponse(fixture.scope, operationId),
      ).toMatchObject({ state: "accepted", interactionId: "interaction-cas" });

      const abandonedOperationId = "00000000-0000-4000-8000-000000000003";
      repository.prepareRecoverableInteractionResponse(
        fixture.scope,
        fixture.threadId,
        {
          operationId: abandonedOperationId,
          interactionId: "interaction-abandoned",
          response,
          backendResponse: {
            applicationOperationId: abandonedOperationId,
            interactionId: "provider-interaction-abandoned",
            ...response,
          },
          now: 620,
        },
      );
      repository.markInteractionResponseStarted(
        fixture.scope,
        abandonedOperationId,
      );
      fixture.database
        .prepare(
          `
            UPDATE mutation_receipts
            SET result_code = 'abandoned'
            WHERE tenant_id = ? AND principal_id = ? AND mutation_id = ?
          `,
        )
        .run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          abandonedOperationId,
        );

      expect(
        repository.acceptInteractionResponseIfUncertain(
          fixture.scope,
          fixture.threadId,
          {
            operationId: abandonedOperationId,
            interactionId: "interaction-abandoned",
            response,
          },
        ),
      ).toBe(false);
      expect(() =>
        repository.getInteractionResponse(fixture.scope, abandonedOperationId),
      ).toThrow("explicitly abandoned");
      expect(repository.findUncertainInteractionResponseForThread(fixture.scope, fixture.threadId)).toBeUndefined();
      expect(repository.isOperationAbandoned(fixture.scope, fixture.threadId, abandonedOperationId)).toBe(true);
      expect(repository.isOperationAbandoned({ ...fixture.scope, tenantId: "foreign" }, fixture.threadId, abandonedOperationId)).toBe(false);
      expect(repository.isOperationAbandoned({ ...fixture.scope, principalId: "foreign" }, fixture.threadId, abandonedOperationId)).toBe(false);
      expect(repository.isOperationAbandoned(fixture.scope, fixture.secondThreadId, abandonedOperationId)).toBe(false);
      expect(repository.isOperationAbandoned(fixture.scope, fixture.threadId, "missing-operation")).toBe(false);
    } finally {
      fixture.database.close();
    }
  });

  it("replays every abandoned conversation-operation receipt as a precise conflict", () => {
    const fixture = createFixture();
    const repository = new ConversationOperationRepository(fixture.database);
    const cases = [
      {
        mutationId: "abandoned-steer",
        operationKind: "conversation_steer",
        replay: () => repository.getSteer(fixture.scope, "abandoned-steer"),
        message: "The steering operation was explicitly abandoned.",
      },
      {
        mutationId: "abandoned-interrupt",
        operationKind: "conversation_interrupt",
        replay: () =>
          repository.getInterrupt(fixture.scope, "abandoned-interrupt"),
        message: "The interrupt operation was explicitly abandoned.",
      },
      ...[
        ["rename", "conversation_rename"],
        ["compact", "conversation_compact"],
        ["settings", "conversation_settings"],
      ].map(([suffix, operationKind]) => ({
        mutationId: `abandoned-${suffix}`,
        operationKind: operationKind!,
        replay: () =>
          repository.getBackendAction(fixture.scope, `abandoned-${suffix}`),
        message: "The backend action operation was explicitly abandoned.",
      })),
    ];
    try {
      const insert = fixture.database.prepare(
        `
          INSERT INTO mutation_receipts(
            tenant_id, principal_id, thread_id, mutation_id,
            operation_kind, request_fingerprint, result_code, result_json,
            replayable, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'abandoned', '{}', 0, 700)
        `,
      );
      for (const testCase of cases) {
        insert.run(
          fixture.scope.tenantId,
          fixture.scope.principalId,
          fixture.threadId,
          testCase.mutationId,
          testCase.operationKind,
          "f".repeat(64),
        );
        expect(testCase.replay).toThrow(
          new DomainError("conflict", testCase.message),
        );
        expect(repository.isOperationAbandoned(fixture.scope, fixture.threadId, testCase.mutationId)).toBe(true);
        expect(repository.isOperationAbandoned({ ...fixture.scope, tenantId: "foreign" }, fixture.threadId, testCase.mutationId)).toBe(false);
        expect(repository.isOperationAbandoned({ ...fixture.scope, principalId: "foreign" }, fixture.threadId, testCase.mutationId)).toBe(false);
        expect(repository.isOperationAbandoned(fixture.scope, fixture.secondThreadId, testCase.mutationId)).toBe(false);
      }
    } finally {
      fixture.database.close();
    }
  });

  it("strictly restores server-private decision and questionnaire response receipts", () => {
    const fixture = createFixture();
    const questionnaireOperationId = "00000000-0000-4000-8000-000000000011";
    const decisionOperationId = "00000000-0000-4000-8000-000000000012";
    try {
      const repository = new ConversationOperationRepository(fixture.database);
      repository.prepareRecoverableInteractionResponse(
        fixture.scope,
        fixture.threadId,
        {
          operationId: questionnaireOperationId,
          interactionId: "browser-questionnaire",
          response: {
            kind: "questionnaire",
            answers: [
              {
                questionId: "browser-question",
                answer: { kind: "unanswered" },
              },
            ],
          },
          backendResponse: {
            applicationOperationId: questionnaireOperationId,
            interactionId: "q".repeat(512),
            kind: "questionnaire",
            answers: [
              {
                questionId: "question".repeat(64),
                answer: { kind: "unanswered" },
              },
            ],
          },
          now: 700,
        },
      );
      expect(
        repository.getInteractionResponse(
          fixture.scope,
          questionnaireOperationId,
        ).backendResponse,
      ).toMatchObject({ kind: "questionnaire" });

      repository.prepareRecoverableInteractionResponse(
        fixture.scope,
        fixture.threadId,
        {
          operationId: decisionOperationId,
          interactionId: "browser-decision",
          response: { kind: "decision", selectedActionId: "browser-action" },
          backendResponse: {
            applicationOperationId: decisionOperationId,
            interactionId: "backend-decision",
            kind: "decision",
            selectedActionId: "a".repeat(512),
          },
          now: 701,
        },
      );
      expect(
        repository.getInteractionResponse(fixture.scope, decisionOperationId)
          .backendResponse,
      ).toMatchObject({ kind: "decision", selectedActionId: "a".repeat(512) });

      expect(() =>
        repository.prepareRecoverableInteractionResponse(
          fixture.scope,
          fixture.threadId,
          {
            operationId: "00000000-0000-4000-8000-000000000013",
            interactionId: "obsolete-auto-resolution",
            response: {
              kind: "questionnaire",
              answers: [
                {
                  questionId: "browser-question",
                  answer: { kind: "text", value: "answered" },
                },
              ],
            },
            backendResponse: {
              applicationOperationId: "00000000-0000-4000-8000-000000000013",
              interactionId: "backend-questionnaire",
              kind: "questionnaire",
              resolution: "auto",
              answers: [
                {
                  questionId: "backend-question",
                  answer: { kind: "text", value: "answered" },
                },
              ],
            } as never,
            now: 702,
          },
        ),
      ).toThrow("conversation_interaction_response_backend_payload_invalid");
    } finally {
      fixture.database.close();
    }
  });
});


describe("explicit Steer target persistence", () => {
  it("migrates exact-turn queue and v4 receipt targets once, preserving scoped identity", () => {
    const fixture = createFixture(100);
    try {
      fixture.database.prepare(`INSERT INTO queued_inputs (
        tenant_id, owner_principal_id, application_thread_id, id, sequence, mutation_id,
        text, state, created_at, requested_delivery_mode, requested_thread_revision,
        requested_draft_revision, requested_steer_turn_id, resolved_delivery_mode, resolved_steer_turn_id
      ) VALUES (?, ?, ?, 'old-steer', 1, 'old-operation', 'original text', 'pending', 600,
        'queue', 1, 1, 'original-turn', 'steer', 'original-turn')`).run(
          fixture.scope.tenantId, fixture.scope.principalId, fixture.threadId);
      fixture.database.prepare(`INSERT INTO mutation_receipts (
        tenant_id, principal_id, thread_id, mutation_id, operation_kind, request_fingerprint,
        result_code, result_json, task_contexts_json, replayable, created_at
      ) VALUES (?, ?, ?, 'old-steer-receipt', 'conversation_steer', ?, 'pending_materialization', ?, '[]', 1, 601)`).run(
        fixture.scope.tenantId, fixture.scope.principalId, fixture.threadId, "a".repeat(64),
        JSON.stringify({ version: 4, source: "draft", applicationOperationId: "old-steer-receipt",
          reconciliationToken: "old-steer-receipt", expectedThreadRevision: 1, expectedDraftRevision: 1,
          selectedSkillId: null, contextExcerpts: [], expectedActiveTurnId: "original-turn" }));
      applyDatabaseMigrations(fixture.database, backendNormalizedMigrations);
      const queue = new QueuedInputRepository(fixture.database);
      expect(queue.get(fixture.scope, fixture.threadId, "old-steer")).toMatchObject({
        state: "pending", requestedSteerTarget: { kind: "turn", turnId: "original-turn" },
        resolvedSteerTarget: { kind: "turn", turnId: "original-turn" }, text: "original text",
      });
      expect(new ConversationOperationRepository(fixture.database).getSteer(fixture.scope, "old-steer-receipt")).toMatchObject({
        state: "pending_materialization", target: { kind: "turn", turnId: "original-turn" },
      });
      expect(() => queue.get({ ...fixture.scope, principalId: "other-principal" }, fixture.threadId, "old-steer")).toThrow();
      expect(fixture.database.pragma("foreign_key_check")).toEqual([]);
      expect(fixture.database.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(() => fixture.database.prepare("SELECT requested_steer_turn_id FROM queued_inputs")).toThrow();
    } finally { fixture.database.close(); }
  });

  it("rejects malformed persisted targets and round trips conversation targets without sentinel IDs", () => {
    const fixture = createFixture();
    try {
      const insert = fixture.database.prepare(`INSERT INTO queued_inputs (
        tenant_id, owner_principal_id, application_thread_id, id, sequence, mutation_id,
        text, state, created_at, requested_delivery_mode, requested_thread_revision,
        requested_draft_revision, requested_steer_target_json, resolved_delivery_mode, resolved_steer_target_json
      ) VALUES (?, ?, ?, 'conversation-target', 1, 'conversation-operation', 'new guidance', 'pending', 600,
        'queue', 1, 1, ?, 'steer', ?)`);
      for (const malformed of [{}, { kind: null }, { kind: "turn" }, { kind: "turn", turnId: "" },
        { kind: "turn", turnId: 1 }, { kind: "conversation", turnId: "invented" }, { kind: "unknown" }]) {
        expect(() => insert.run(fixture.scope.tenantId, fixture.scope.principalId, fixture.threadId,
          JSON.stringify(malformed), JSON.stringify(malformed))).toThrow();
      }
      insert.run(fixture.scope.tenantId, fixture.scope.principalId, fixture.threadId,
        '{"kind":"conversation"}', '{"kind":"conversation"}');
      expect(new QueuedInputRepository(fixture.database).get(fixture.scope, fixture.threadId, "conversation-target")).toMatchObject({
        requestedSteerTarget: { kind: "conversation" }, resolvedSteerTarget: { kind: "conversation" },
      });
    } finally { fixture.database.close(); }
  });
});
