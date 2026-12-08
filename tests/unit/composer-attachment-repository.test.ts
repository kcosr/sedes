import { describe, expect, it, vi } from "vitest";
import { optimizeDatabase } from "../../src/server/db/database.js";
import {
  ComposerAttachmentRepository,
  queueAttachmentOwnerKey,
} from "../../src/server/db/repositories/composer-attachment-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { savedAgentDatabase } from "../support/saved-agent-fixture.js";

const THREAD_ID = "0198aa10-0000-7000-8000-000000000001";
const OWNER_ID = "0198aa10-0000-7000-8000-000000000002";
const DIGEST = "a".repeat(64);
type Owner = Parameters<ComposerAttachmentRepository["listForOwner"]>[1];

const owners: Owner[] = [
  { kind: "draft", threadId: THREAD_ID },
  { kind: "stash", threadId: THREAD_ID, stashId: OWNER_ID },
  { kind: "queue", threadId: THREAD_ID, queuedInputId: OWNER_ID },
  { kind: "creation", threadId: THREAD_ID, attemptId: OWNER_ID },
  { kind: "operation", threadId: THREAD_ID, mutationId: OWNER_ID },
  { kind: "submitted", threadId: THREAD_ID, operationId: OWNER_ID },
];

function fixture() {
  const current = savedAgentDatabase();
  const environment = current.database.prepare("SELECT id FROM execution_environments WHERE tenant_id = ? AND owner_principal_id = ? AND kind = 'local'")
    .get(current.scope.tenantId, current.scope.principalId) as { id: string };
  const profile = current.database.prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ?")
    .get(current.scope.tenantId, current.scope.principalId) as { id: string };
  const inventory = new InventoryRepository(current.database);
  const workspace = inventory.upsertWorkspace(current.scope, {
    id: "0198aa10-0000-7000-8000-000000000003", environmentId: environment.id,
    canonicalPath: "/tmp/attachment-query-workspace", displayName: "Attachment query",
    project: { kind: "new", name: "Attachment query" },
    available: true, trustState: "trusted", environmentConfigurationRevision: 0, now: 200,
  });
  new ConversationBindingRepository(current.database).createUnboundThread(current.scope, {
    id: THREAD_ID, workspaceId: workspace.id, connectionProfileId: profile.id, title: "Attachment query", now: 201,
  });
  const attachments = new ComposerAttachmentRepository(current.database);
  attachments.upsertBlob(current.scope, { sha256: DIGEST, byteLength: 12, storageKey: DIGEST, now: 202 });
  // Unrelated uploads must never become the outer scan for an empty owner.
  const ids = Array.from({ length: 64 }, (_, index) => `0198aa10-0000-7000-8000-${String(index + 100).padStart(12, "0")}`);
  for (const id of ids) attachments.createAttachment(current.scope, {
    id, originThreadId: THREAD_ID, blobSha256: DIGEST, displayName: `${id}.bin`,
    mediaType: "application/octet-stream", kind: "file", now: 202,
  });
  return { ...current, attachments, ids };
}

describe("composer attachment owner reads", () => {
  it.each(owners)("uses the bounded owner index before attachment/blob lookups for $kind", (owner) => {
    const current = fixture();
    try {
      const prepare = vi.spyOn(current.database, "prepare");
      expect(current.attachments.listForOwner(current.scope, owner)).toEqual([]);
      const sql = prepare.mock.calls.find(([query]) => query.includes("AS link"))![0];
      prepare.mockRestore();
      const parameters = [current.scope.tenantId, current.scope.principalId, THREAD_ID,
        ...(owner.kind === "draft" ? [] : [OWNER_ID])];
      const plan = current.database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as { detail: string }[];
      expect(plan[0]?.detail).toMatch(/^SEARCH link USING (?:COVERING )?INDEX /u);
      expect(plan[1]?.detail).toMatch(/^SEARCH attachment USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND id=\?\)/u);
      expect(plan[2]?.detail).toMatch(/^SEARCH blob USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND sha256=\?\)/u);
      expect(plan.some(({ detail }) => detail.includes("TEMP B-TREE"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      current.database.close();
    }
  });

  it("preserves attachment order, metadata, and exact principal/thread ownership", () => {
    const current = fixture();
    try {
      const selected = [current.ids[9]!, current.ids[2]!];
      const owner = { kind: "draft" as const, threadId: THREAD_ID };
      current.attachments.replaceOwnerLinks(current.scope, owner, selected);
      expect(current.attachments.descriptorsForOwner(current.scope, owner)).toEqual(selected.map(id => ({
        id, kind: "file", fileName: `${id}.bin`, mediaType: "application/octet-stream", byteSize: 12,
      })));
      expect(current.attachments.listForOwner({ ...current.scope, principalId: "another-principal" }, owner)).toEqual([]);
      expect(current.attachments.listForOwner({ ...current.scope, tenantId: "another-tenant" }, owner)).toEqual([]);
      expect(current.attachments.listForOwner(current.scope, { ...owner, threadId: OWNER_ID })).toEqual([]);
      expect(current.database.pragma("foreign_key_check")).toEqual([]);
    } finally { current.database.close(); }
  });

  it("batches queued-input attachment descriptors with bounded indexes, ordinal order, caching, and scope isolation", () => {
    const current = fixture();
    try {
      new ConversationBindingRepository(current.database).bindDiscoveredConversation(
        current.scope,
        THREAD_ID,
        { backendConversationId: "session-batch-queue", now: 205 },
      );
      const inventory = new InventoryRepository(current.database);
      const queue = new QueuedInputRepository(current.database);
      const enqueueComposer = (
        mutationId: string,
        text: string,
        attachmentIds: string[],
        now: number,
      ) => {
        const draft = inventory.saveDraft(current.scope, THREAD_ID, {
          text,
          contextExcerpts: [],
          attachmentIds,
          taskReferenceIds: [],
          expectedRevision: inventory.getDraft(current.scope, THREAD_ID).revision,
          now,
        });
        return queue.enqueue(current.scope, THREAD_ID, {
          mutationId,
          text,
          contextExcerpts: [],
          attachmentIds,
          taskReferences: [],
          source: {
            kind: "composer",
            expectedDraftRevision: draft.revision,
            expectedThreadRevision: queue.getThreadRevision(current.scope, THREAD_ID),
            requestedDeliveryMode: "queue",
            resolvedDeliveryMode: "queue",
          },
          now: now + 1,
        }).item;
      };
      const first = enqueueComposer(
        "0198aa10-0000-7000-8000-000000000101",
        "first queued",
        [current.ids[7]!, current.ids[1]!],
        300,
      );
      const second = enqueueComposer(
        "0198aa10-0000-7000-8000-000000000102",
        "second queued without attachments",
        [],
        302,
      );
      const third = enqueueComposer(
        "0198aa10-0000-7000-8000-000000000103",
        "third queued",
        [current.ids[4]!],
        304,
      );

      const ownersInput = [
        { threadId: THREAD_ID, queuedInputId: first.id },
        { threadId: THREAD_ID, queuedInputId: second.id },
        { threadId: THREAD_ID, queuedInputId: third.id },
        { threadId: THREAD_ID, queuedInputId: first.id },
      ];
      const prepare = vi.spyOn(current.database, "prepare");
      const batched = current.attachments.descriptorsForQueueOwners(current.scope, ownersInput);
      const batchSql = prepare.mock.calls.find(([query]) => query.includes("queued_input_composer_attachments AS link"))?.[0];
      expect(batchSql).toBeDefined();
      expect(batched.get(queueAttachmentOwnerKey(THREAD_ID, first.id))?.map(({ id }) => id)).toEqual([
        current.ids[7],
        current.ids[1],
      ]);
      expect(batched.get(queueAttachmentOwnerKey(THREAD_ID, second.id))).toBeUndefined();
      expect(batched.get(queueAttachmentOwnerKey(THREAD_ID, third.id))?.map(({ id }) => id)).toEqual([
        current.ids[4],
      ]);

      // Wrong-scope requests must return empty results and reuse the cached statement.
      prepare.mockClear();
      expect(
        current.attachments.descriptorsForQueueOwners(
          { ...current.scope, principalId: "another-principal" },
          ownersInput,
        ).size,
      ).toBe(0);
      expect(
        current.attachments.descriptorsForQueueOwners(
          { ...current.scope, tenantId: "another-tenant" },
          ownersInput,
        ).size,
      ).toBe(0);
      expect(prepare).not.toHaveBeenCalled();

      prepare.mockRestore();
      const plan = current.database
        .prepare(`EXPLAIN QUERY PLAN ${batchSql}`)
        .all(
          JSON.stringify([[THREAD_ID, first.id], [THREAD_ID, second.id], [THREAD_ID, third.id]]),
          current.scope.tenantId,
          current.scope.principalId,
        ) as { detail: string }[];
      expect(plan.some(({ detail }) => /^SEARCH link USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND application_thread_id=\? AND queued_input_id=\?\)/u.test(detail))).toBe(true);
      expect(plan.some(({ detail }) => /^SEARCH attachment USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND id=\?\)/u.test(detail))).toBe(true);
      expect(plan.some(({ detail }) => /^SEARCH blob USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND sha256=\?\)/u.test(detail))).toBe(true);
      expect(plan.some(({ detail }) => detail.includes("TEMP B-TREE"))).toBe(false);

      // Hydrating multiple queued rows uses one batched query instead of per-row lookups.
      const singleLookup = vi.spyOn(ComposerAttachmentRepository.prototype, "descriptorsForOwner");
      const batchLookup = vi.spyOn(ComposerAttachmentRepository.prototype, "descriptorsForQueueOwners");
      const active = queue.listActive(current.scope, THREAD_ID);
      expect(active.map((item) => item.attachments.map(({ id }) => id))).toEqual([
        [current.ids[7], current.ids[1]],
        [],
        [current.ids[4]],
      ]);
      expect(singleLookup).not.toHaveBeenCalled();
      expect(batchLookup).toHaveBeenCalledTimes(1);

      // Repeated listActive reuses cached prepared statements cleanly.
      const prepareRepeat = vi.spyOn(current.database, "prepare");
      expect(queue.listActive(current.scope, THREAD_ID)).toHaveLength(3);
      expect(prepareRepeat).not.toHaveBeenCalled();
      prepareRepeat.mockRestore();

      optimizeDatabase(current.database, "opened");
      for (let i = 0; i < 128; i++) {
        enqueueComposer(
          `0198aa10-0000-7000-8000-${String(100_000 + i).padStart(12, "0")}`,
          "Queue growth",
          current.ids.slice(0, 8),
          1_000 + i * 2,
        );
      }
      const grownPlan = current.database.prepare(`EXPLAIN QUERY PLAN ${batchSql}`).all(
        JSON.stringify([[THREAD_ID, first.id], [THREAD_ID, second.id]]),
        current.scope.tenantId,
        current.scope.principalId,
      ) as { detail: string }[];
      expect(grownPlan.find(({ detail }) => /^(SEARCH|SCAN) link\b/u.test(detail))?.detail)
        .toMatch(/SEARCH link .*application_thread_id=\? AND queued_input_id=\?/u);
      expect(grownPlan.find(({ detail }) => /^(SEARCH|SCAN) attachment\b/u.test(detail))?.detail)
        .toMatch(/^SEARCH attachment USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND id=\?\)/u);
      expect(grownPlan.find(({ detail }) => /^(SEARCH|SCAN) blob\b/u.test(detail))?.detail)
        .toMatch(/^SEARCH blob USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND sha256=\?\)/u);
    } finally {
      vi.restoreAllMocks();
      current.database.close();
    }
  });

  it("batches stash attachment descriptors with bounded indexes, ordinal order, caching, and scope isolation", () => {
    const current = fixture();
    try {
      const inventory = new InventoryRepository(current.database);
      const prepare = vi.spyOn(current.database, "prepare");
      const draft1 = inventory.saveDraft(current.scope, THREAD_ID, {
        text: "first stash",
        contextExcerpts: [],
        expectedRevision: 0,
        attachmentIds: [current.ids[5]!, current.ids[0]!],
        taskReferenceIds: [],
        now: 310,
      });
      const firstStash = inventory.stashDraft(current.scope, THREAD_ID, {
        expectedDraftRevision: draft1.revision,
        mutationId: "0198aa10-0000-7000-8000-000000000201",
        maximumStashes: 10,
        now: 311,
      });
      const draft2 = inventory.saveDraft(current.scope, THREAD_ID, {
        text: "second stash",
        contextExcerpts: [],
        expectedRevision: firstStash.draft.revision,
        attachmentIds: [current.ids[3]!],
        taskReferenceIds: [],
        now: 312,
      });
      const secondStash = inventory.stashDraft(current.scope, THREAD_ID, {
        expectedDraftRevision: draft2.revision,
        mutationId: "0198aa10-0000-7000-8000-000000000202",
        maximumStashes: 10,
        now: 313,
      });

      const singleLookup = vi.spyOn(ComposerAttachmentRepository.prototype, "descriptorsForOwner");
      const batchLookup = vi.spyOn(ComposerAttachmentRepository.prototype, "descriptorsForThreadStashes");
      const stashes = inventory.listStashes(current.scope, THREAD_ID);
      const batchSql = prepare.mock.calls.find(
        ([query]) =>
          query.includes("AS ownerStashId") &&
          query.includes("stash_composer_attachments AS link"),
      )?.[0];
      expect(batchSql).toBeDefined();
      expect(stashes.map((stash) => [stash.id, stash.attachments.map(({ id }) => id)])).toEqual([
        [secondStash.stash.id, [current.ids[3]]],
        [firstStash.stash.id, [current.ids[5], current.ids[0]]],
      ]);
      expect(singleLookup).not.toHaveBeenCalled();
      expect(batchLookup).toHaveBeenCalledTimes(1);

      prepare.mockClear();
      expect(
        current.attachments.descriptorsForThreadStashes(
          { ...current.scope, principalId: "another-principal" },
          THREAD_ID,
          [firstStash.stash.id, secondStash.stash.id],
        ).size,
      ).toBe(0);
      expect(
        current.attachments.descriptorsForThreadStashes(
          { ...current.scope, tenantId: "another-tenant" },
          THREAD_ID,
          [firstStash.stash.id, secondStash.stash.id],
        ).size,
      ).toBe(0);
      expect(prepare).not.toHaveBeenCalled();

      prepare.mockRestore();
      const plan = current.database
        .prepare(`EXPLAIN QUERY PLAN ${batchSql}`)
        .all(
          JSON.stringify([firstStash.stash.id, secondStash.stash.id]),
          current.scope.tenantId,
          current.scope.principalId,
          THREAD_ID,
        ) as { detail: string }[];
      expect(plan.some(({ detail }) => /^SEARCH link USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND principal_id=\? AND thread_id=\? AND stash_id=\?\)/u.test(detail))).toBe(true);
      expect(plan.some(({ detail }) => /^SEARCH attachment USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND id=\?\)/u.test(detail))).toBe(true);
      expect(plan.some(({ detail }) => /^SEARCH blob USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND sha256=\?\)/u.test(detail))).toBe(true);
      expect(plan.some(({ detail }) => detail.includes("TEMP B-TREE"))).toBe(false);

      optimizeDatabase(current.database, "opened");
      for (let i = 0; i < 48; i++) {
        const draft = inventory.saveDraft(current.scope, THREAD_ID, {
          text: "Stash growth",
          contextExcerpts: [],
          attachmentIds: current.ids.slice(0, 8),
          taskReferenceIds: [],
          expectedRevision: inventory.getDraft(current.scope, THREAD_ID).revision,
          now: 1_000 + i * 2,
        });
        inventory.stashDraft(current.scope, THREAD_ID, {
          expectedDraftRevision: draft.revision,
          mutationId: `0198aa10-0000-7000-8000-${String(200_000 + i).padStart(12, "0")}`,
          maximumStashes: 50,
          now: 1_001 + i * 2,
        });
      }
      const grownPlan = current.database.prepare(`EXPLAIN QUERY PLAN ${batchSql}`).all(
        JSON.stringify([firstStash.stash.id, secondStash.stash.id]),
        current.scope.tenantId,
        current.scope.principalId,
        THREAD_ID,
      ) as { detail: string }[];
      expect(grownPlan.find(({ detail }) => /^(SEARCH|SCAN) link\b/u.test(detail))?.detail)
        .toMatch(/SEARCH link .*thread_id=\? AND stash_id=\?/u);
      expect(grownPlan.find(({ detail }) => /^(SEARCH|SCAN) attachment\b/u.test(detail))?.detail)
        .toMatch(/^SEARCH attachment USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND id=\?\)/u);
      expect(grownPlan.find(({ detail }) => /^(SEARCH|SCAN) blob\b/u.test(detail))?.detail)
        .toMatch(/^SEARCH blob USING (?:COVERING )?INDEX \S+ \(tenant_id=\? AND owner_principal_id=\? AND sha256=\?\)/u);
    } finally {
      vi.restoreAllMocks();
      current.database.close();
    }
  });

  it("guards the exact composite primary-key autoindex columns referenced by INDEXED BY hints", () => {
    const current = fixture();
    try {
      const expected: ReadonlyArray<readonly [string, readonly string[]]> = [
        [
          "sqlite_autoindex_queued_input_composer_attachments_1",
          [
            "tenant_id",
            "owner_principal_id",
            "application_thread_id",
            "queued_input_id",
            "ordinal",
          ],
        ],
        [
          "sqlite_autoindex_stash_composer_attachments_1",
          ["tenant_id", "principal_id", "thread_id", "stash_id", "ordinal"],
        ],
        [
          "sqlite_autoindex_composer_attachments_1",
          ["tenant_id", "owner_principal_id", "id"],
        ],
        [
          "sqlite_autoindex_attachment_blobs_1",
          ["tenant_id", "owner_principal_id", "sha256"],
        ],
      ];
      for (const [indexName, columns] of expected) {
        const actual = (
          current.database
            .prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`)
            .all(indexName) as Array<{ readonly name: string }>
        ).map(({ name }) => name);
        expect(actual, indexName).toEqual(columns);
      }
    } finally {
      current.database.close();
    }
  });
});
