import { describe, expect, it } from "vitest";
import {
  MAXIMUM_BULK_INVENTORY_TARGETS,
  SEDES_CLIENT_PROTOCOL_VERSION,
  bulkInventoryActionApplies,
  bulkInventoryDestination,
  bulkInventoryImpactRequestSchema,
  bulkInventoryImpactSchema,
  bulkInventoryMutationRequestSchema,
  inventoryTransitionSchema,
  threadInventoryStateSchema,
} from "../../src/shared/index.js";

const firstThreadId = "10000000-0000-4000-8000-000000000001";
const secondThreadId = "10000000-0000-4000-8000-000000000002";

describe("bulk inventory protocol", () => {
  it("advances the browser protocol fence", () => {
    expect(SEDES_CLIENT_PROTOCOL_VERSION).toBe(210);
  });

  it.each(["park", "unpark", "settle", "unsettle"])(
    "accepts %s for single threads and publishes the supported bulk actions",
    (action) => {
      const request = {
        action,
        mutationId: "20000000-0000-4000-8000-000000000001",
        ...(action === "park" ? { expectedStashedPromptCount: 0 } : {}),
      };
      const single = { ...request, expectedRevision: 0 };
      const bulk = {
        ...request,
        targets: [firstThreadId, secondThreadId].map((threadId) => ({ threadId, expectedRevision: 0 })),
      };
      expect(inventoryTransitionSchema.parse(single)).toEqual(single);
      expect(bulkInventoryMutationRequestSchema.parse(bulk)).toEqual(bulk);
      const previewTargets = bulk.targets.map((target) => ({ ...target, inventoryState: "parked" }));
      expect(bulkInventoryMutationRequestSchema.safeParse({ ...bulk, targets: previewTargets }).success).toBe(false);
    },
  );

  it.each([
    ["park", "parked", ["active", "snoozed", "settled"]],
    ["unpark", "active", ["parked"]],
    ["settle", "settled", ["active", "parked"]],
    ["unsettle", "active", ["settled"]],
    ["archive", "archived", ["active", "snoozed", "parked", "settled"]],
  ] as const)("applies %s to its eligible states with destination %s", (action, destination, eligible) => {
    expect(threadInventoryStateSchema.options.filter((state) => bulkInventoryActionApplies(action, state))).toEqual(eligible);
    expect(bulkInventoryDestination(action)).toBe(destination);
  });

  it("accepts only strict, unique, bounded impact target sets", () => {
    expect(
      bulkInventoryImpactRequestSchema.parse({
        action: "park",
        threadIds: [firstThreadId, secondThreadId],
      }),
    ).toEqual({
      action: "park",
      threadIds: [firstThreadId, secondThreadId],
    });
    expect(() =>
      bulkInventoryImpactRequestSchema.parse({
        action: "park",
        threadIds: [firstThreadId],
      }),
    ).toThrow();
    expect(() =>
      bulkInventoryImpactRequestSchema.parse({
        action: "archive",
        threadIds: [firstThreadId, firstThreadId],
      }),
    ).toThrow();
    expect(() =>
      bulkInventoryImpactRequestSchema.parse({
        action: "archive",
        threadIds: Array.from(
          { length: MAXIMUM_BULK_INVENTORY_TARGETS + 1 },
          (_, index) =>
            `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        ),
      }),
    ).toThrow();
    expect(() =>
      bulkInventoryImpactRequestSchema.parse({
        action: "unpark",
        threadIds: [firstThreadId, secondThreadId],
        tenantId: "browser-selected",
      }),
    ).toThrow();
  });

  it("requires stash counts for park and task confirmation only for archive", () => {
    const targets = [
      { threadId: firstThreadId, expectedRevision: 1 },
      { threadId: secondThreadId, expectedRevision: 2 },
    ];
    expect(
      bulkInventoryMutationRequestSchema.parse({
        action: "unpark",
        targets,
        mutationId: "20000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ action: "unpark", targets });
    expect(() =>
      bulkInventoryMutationRequestSchema.parse({
        action: "park",
        targets,
        mutationId: "20000000-0000-4000-8000-000000000002",
      }),
    ).toThrow();
    const park = {
      action: "park",
      targets,
      expectedStashedPromptCount: 0,
      mutationId: "20000000-0000-4000-8000-000000000002",
    };
    expect(bulkInventoryMutationRequestSchema.parse(park)).toEqual(park);
    for (const taskFields of [
      { expectedOpenTaskCount: 0 },
      { openTaskDisposition: "keep" },
      { expectedOpenTaskSnapshot: "a".repeat(64) },
    ]) {
      expect(
        bulkInventoryMutationRequestSchema.safeParse({ ...park, ...taskFields }).success,
      ).toBe(false);
    }
    expect(
      bulkInventoryMutationRequestSchema.parse({
        action: "archive",
        targets,
        expectedStashedPromptCount: 3,
        expectedPendingQuestionCount: 1,
        expectedOpenTaskSnapshot: "a".repeat(64),
        expectedOpenTaskCount: 4,
        openTaskDisposition: "move_to_project",
        mutationId: "20000000-0000-4000-8000-000000000003",
      }),
    ).toMatchObject({ action: "archive", targets });
  });

  it("requires a bounded reviewed snapshot for single and bulk completion", () => {
    const common = {
      mutationId: "20000000-0000-4000-8000-000000000010",
      expectedStashedPromptCount: 0,
      openTaskDisposition: "complete",
    };
    for (const action of ["park", "archive", "archive_family"]) {
      const request = {
        ...common, action, expectedRevision: 0,
        ...(action === "park" ? {} : { expectedPendingQuestionCount: 0, executionWorkspaceDisposition: { kind: "keep" } }),
      };
      expect(inventoryTransitionSchema.safeParse(request).success).toBe(false);
      expect(inventoryTransitionSchema.safeParse({ ...request, expectedOpenTaskSnapshot: "a".repeat(64) }).success).toBe(true);
      expect(inventoryTransitionSchema.safeParse({ ...request, expectedOpenTaskSnapshot: "not-a-snapshot" }).success).toBe(false);
    }
    const bulkArchive = {
      ...common, action: "archive", expectedPendingQuestionCount: 0, expectedOpenTaskCount: 0,
      targets: [{ threadId: firstThreadId, expectedRevision: 0 }, { threadId: secondThreadId, expectedRevision: 0 }],
    };
    expect(bulkInventoryMutationRequestSchema.safeParse(bulkArchive).success).toBe(false);
    expect(bulkInventoryMutationRequestSchema.safeParse({ ...bulkArchive, expectedOpenTaskSnapshot: "a".repeat(64) }).success).toBe(true);
  });

  it("rejects inconsistent impact counts and availability", () => {
    const base = {
      action: "park" as const,
      targets: [
        { threadId: firstThreadId, expectedRevision: 1, inventoryState: "settled" },
        { threadId: secondThreadId, expectedRevision: 2, inventoryState: "parked" },
      ],
      targetCount: 2,
      pendingQuestionCount: 0,
      affectedCount: 1,
      unchangedCount: 1,
      blockers: { items: [], total: 0, omitted: 0 },
      openTasks: { snapshot: "a".repeat(64), items: [], total: 0, omitted: 0 },
      stashedPromptCount: 0,
      available: true,
    };
    expect(bulkInventoryImpactSchema.parse(base)).toEqual(base);
    expect(() =>
      bulkInventoryImpactSchema.parse({ ...base, unchangedCount: 0 }),
    ).toThrow();
    expect(() =>
      bulkInventoryImpactSchema.parse({ ...base, available: false }),
    ).toThrow();
    expect(
      bulkInventoryImpactSchema.parse({
        ...base,
        targets: base.targets.map((target) => ({ ...target, inventoryState: "parked" })),
        affectedCount: 0,
        unchangedCount: 2,
        available: false,
      }),
    ).toMatchObject({ affectedCount: 0, available: false });
    expect(
      bulkInventoryImpactSchema.parse({
        ...base,
        action: "archive",
        affectedCount: 2,
        unchangedCount: 0,
        openTasks: { snapshot: "a".repeat(64), items: [], total: 10_001, omitted: 10_001 },
        available: false,
      }),
    ).toMatchObject({ available: false, openTasks: { total: 10_001 } });
    expect(bulkInventoryImpactSchema.safeParse({ ...base, affectedCount: 2, unchangedCount: 0 }).success).toBe(false);
    for (const action of ["park", "unpark", "settle", "unsettle"]) {
      expect(
        bulkInventoryImpactSchema.parse({
          ...base,
          action,
          openTasks: { snapshot: "a".repeat(64), items: [], total: 10_001, omitted: 10_001 },
        }),
      ).toMatchObject({ available: true });
    }
  });

  it("keeps a worst-case confirmed target list below the HTTP JSON limit", () => {
    const targets = Array.from(
      { length: MAXIMUM_BULK_INVENTORY_TARGETS },
      (_, index) => ({
        threadId: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        expectedRevision: Number.MAX_SAFE_INTEGER,
      }),
    );
    const request = bulkInventoryMutationRequestSchema.parse({
      action: "archive",
      targets,
      expectedStashedPromptCount: Number.MAX_SAFE_INTEGER,
      expectedPendingQuestionCount: Number.MAX_SAFE_INTEGER,
      expectedOpenTaskSnapshot: "a".repeat(64),
      expectedOpenTaskCount: 10_000,
      openTaskDisposition: "move_to_project",
      mutationId: "20000000-0000-4000-8000-000000000004",
    });
    expect(Buffer.byteLength(JSON.stringify(request), "utf8")).toBeLessThan(
      256 * 1_024,
    );
  });
});
