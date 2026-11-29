import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { ConversationOperationRepository } from "../../src/server/db/repositories/conversation-operation-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { savedAgentDatabase } from "../support/saved-agent-fixture.js";

it("matches pre-upgrade renames by title across binding and recovery without reapplying them", () => {
  const { database, scope } = savedAgentDatabase(185);
  try {
    const inventory = new InventoryRepository(database);
    const operations = new ConversationOperationRepository(database);
    const bindings = new ConversationBindingRepository(database);
    const environment = inventory.getLocalEnvironment(scope);
    const workspace = inventory.upsertWorkspace(scope, {
      environmentId: environment.id, canonicalPath: "/tmp/rename", displayName: "Rename",
      project: { kind: "new", name: "Rename" }, available: true, trustState: "trusted",
      environmentConfigurationRevision: environment.configurationRevision, now: 110,
    });
    const connectionProfileId = database.prepare("SELECT id FROM agent_connection_profiles WHERE kind = 'pi_sdk'").pluck().get() as string;
    const { id: threadId } = bindings.createUnboundThread(scope, {
      workspaceId: workspace.id, connectionProfileId, title: "New thread", now: 120,
    });
    const setOldFingerprint = (mutationId: string, tuple: unknown[]) => database.prepare(
      "UPDATE mutation_receipts SET request_fingerprint = ? WHERE mutation_id = ?",
    ).run(createHash("sha256").update(JSON.stringify(tuple)).digest("hex"), mutationId);

    const draft = { mutationId: randomUUID(), title: 'Original "draft" 🐙' };
    inventory.renameThread(scope, threadId, { ...draft, now: 130 });
    setOldFingerprint(draft.mutationId, ["rename_thread", threadId, draft.title, 0]);
    bindings.bindDiscoveredConversation(scope, threadId, { backendConversationId: randomUUID(), now: 140 });
    inventory.markDiscoveredAvailable(scope, threadId, { title: "Later title", updatedAt: 150, now: 150 });

    const receipts = (["prepared", "uncertain", "accepted", "rejected", "abandoned"] as const).map(state => {
      const mutationId = randomUUID();
      const operation = { action: "rename", title: `Bound ${state} 🐙` } as const;
      operations.prepareBackendAction(scope, threadId, { mutationId, operation, expectedThreadRevision: 2, now: 160 });
      setOldFingerprint(mutationId, ["conversation_backend_action", threadId, 2, null, operation]);
      if (state !== "prepared") operations.markBackendActionStarted(scope, mutationId);
      if (state === "accepted") operations.acceptBackendAction(scope, mutationId);
      if (state === "rejected") operations.rejectBackendActionProvenNotApplied(scope, mutationId);
      if (state === "abandoned") database.prepare(`UPDATE mutation_receipts SET result_code = 'abandoned', replayable = 0,
        result_json = json_object('version', 1, 'diagnostic', 'Force reset', 'forceResetMutationId', ?) WHERE mutation_id = ?`)
        .run(randomUUID(), mutationId);
      return { state, mutationId, operation };
    });

    applyDatabaseMigrations(database, backendNormalizedMigrations);
    expect(operations.isAcceptedRename(scope, threadId, draft)).toBe(true);
    inventory.renameThread(scope, threadId, { ...draft, now: 170 });
    expect(inventory.getThread(scope, threadId).thread.title).toBe("Later title");
    expect(() => inventory.renameThread(scope, threadId, { ...draft, mutationId: randomUUID(), now: 170 }))
      .toThrow("The thread can no longer be renamed as a draft.");
    expect(() => operations.isAcceptedRename(scope, threadId, { ...draft, title: "Different" })).toThrow("mutation ID");
    expect(() => operations.isAcceptedRename(scope, randomUUID(), draft)).toThrow("mutation ID");
    for (const { state, mutationId, operation } of receipts) {
      if (state === "abandoned") {
        expect(() => operations.isAcceptedRename(scope, threadId, { mutationId, title: operation.title })).toThrow("abandoned");
        continue;
      }
      expect(operations.isAcceptedRename(scope, threadId, { mutationId, title: operation.title })).toBe(state === "accepted");
      if (state === "rejected") {
        expect(operations.findRejectedBackendAction(scope, threadId, mutationId)).toMatchObject({ operation, state: "uncertain" });
      } else {
        expect(operations.prepareBackendAction(scope, threadId, { mutationId, operation, expectedThreadRevision: 99, now: 170 }))
          .toMatchObject({ state, operation, expectedThreadRevision: 2 });
      }
    }
  } finally {
    database.close();
  }
});
