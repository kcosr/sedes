import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { InventoryRepository, type InventoryTransition } from "../../src/server/db/repositories/inventory-repository.js";
import { InventoryService } from "../../src/server/domain/inventory-service.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";

describe("Settled thread inventory", () => {
  it("migrates all prior states, preferences, indexes and triggers without touching historical Park receipts", () => {
    const { database, scope, inventory, ids } = applicationSummaryFixture(3, 199);
    const [parked, snoozed, archived] = ids as [string, string, string];
    const park = { expectedRevision: 0, mutationId: randomUUID(), now: 400, change: { action: "park" } } as const;
    try {
      new InventoryRepository(database, () => "foreground").transitionInventory(scope, parked, park);
      inventory.transitionInventory(scope, snoozed, { ...park, mutationId: randomUUID(),
        change: { action: "snooze", snoozedUntil: 5_000, wakeReminderText: "Run tests" } });
      inventory.transitionInventory(scope, archived, { ...park, mutationId: randomUUID(), change: { action: "archive" } });
      database.prepare(`UPDATE thread_principal_state SET pinned = 1, pin_revision = 2,
        delivery_mode = 'queue', delivery_mode_revision = 4, reply_view = 'summary', reply_view_revision = 3
        WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`).run(scope.tenantId, scope.principalId, parked);
      const rows = () => database.prepare("SELECT * FROM thread_principal_state ORDER BY thread_id").all();
      const schema = () => database.prepare(`SELECT type, name, sql FROM sqlite_schema
        WHERE tbl_name = 'thread_principal_state' AND type IN ('index','trigger') ORDER BY name`).all();
      const oldRows = rows();
      const oldSchema = schema();
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(rows()).toEqual(oldRows);
      expect(schema()).toEqual(oldSchema);
      expect(inventory.transitionInventory(scope, parked, park)).toMatchObject({ replayed: true, state: { inventoryState: "parked" } });
      expect(() => inventory.transitionInventory(scope, parked, { ...park, change: { action: "settle" } }))
        .toThrow(/mutation ID/i);
      expect(() => inventory.transitionInventory(scope, parked, {
        ...park, mutationId: randomUUID(), expectedRevision: 1, change: { action: "settle" },
      })).toThrow(/outstanding work/);
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("only settles quiet Active or Parked work and preserves a later decision on replay", async () => {
    const { database, scope, inventory, ids } = applicationSummaryFixture(2);
    const [threadId, other] = ids as [string, string];
    let busy = true;
    const publishMany = vi.fn();
    const service = new InventoryService(inventory, { publishMany, publishApplicationThread() {} },
      undefined, undefined, undefined, (_scope, id) => id === threadId && busy);
    const request = (change: InventoryTransition, expectedRevision: number) => ({ change, expectedRevision, mutationId: randomUUID() });
    const settle = request({ action: "settle" }, 0);
    try {
      expect(service.hasWorkPreventingSettle(scope, threadId)).toBe(true);
      expect(service.hasWorkPreventingSettle(scope, other)).toBe(false);
      await expect(service.transition(scope, threadId, settle, 400)).rejects.toMatchObject({ code: "invalid_transition" });
      busy = false;
      await expect(service.transition(scope, threadId, settle, 420)).resolves.toMatchObject({
        inventoryState: "settled", inventoryRevision: 1, stateChangedAt: 420,
      });
      await expect(service.transition(scope, threadId, request({ action: "settle" }, 1), 425))
        .resolves.toMatchObject({ stateChangedAt: 420, inventoryRevision: 1 });
      expect(inventory.observeBlockingRequest(scope, threadId, "a".repeat(43), 450)).toMatchObject({ inventoryState: "active" });
      await service.transition(scope, threadId, request({ action: "park" }, 2), 500);
      await expect(service.transition(scope, threadId, request({ action: "settle" }, 3), 600))
        .resolves.toMatchObject({ inventoryState: "settled", stateChangedAt: 600, inventoryRevision: 4 });
      expect(inventory.observeBlockingRequest(scope, threadId, "a".repeat(43), 650)).toBeUndefined();
      await service.transition(scope, threadId, request({ action: "park" }, 4), 700);
      busy = true;
      await service.transition(scope, threadId, settle, 800);
      expect(inventory.getInventory(scope, threadId)).toMatchObject({ inventoryState: "parked", inventoryRevision: 5 });
      expect(publishMany).toHaveBeenLastCalledWith(scope, [inventory.getInventory(scope, threadId)]);
      busy = false;
      await service.transition(scope, threadId, request({ action: "settle" }, 5), 810);
      await expect(service.transition(scope, threadId, request({ action: "unsettle" }, 6), 820))
        .resolves.toMatchObject({ inventoryState: "active", stateChangedAt: 820 });
      await service.transition(scope, threadId, request({ action: "snooze", snoozedUntil: 5_000 }, 7), 830);
      await expect(service.transition(scope, threadId, request({ action: "settle" }, 8), 840))
        .rejects.toMatchObject({ code: "invalid_transition" });
    } finally {
      database.close();
    }
  });
});
