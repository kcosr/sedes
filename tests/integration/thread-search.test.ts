import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { searchThreads, type ThreadSearchAccess } from "../../src/server/application/thread-search.js";
import { applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { realtimeStandbyMigration } from "../../src/server/db/migrations/192-realtime-standby.js";
import { ThreadGroupRepository } from "../../src/server/db/repositories/thread-group-repository.js";
import { TurnSummaryRepository } from "../../src/server/db/repositories/turn-summary-repository.js";
import {
  threadSearchPageSchema,
  threadSearchRequestSchema,
  type ThreadSearchInput,
} from "../../src/shared/protocol/thread-search.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function fixture(threadCount: number, schemaVersion?: number) {
  const f = applicationSummaryFixture(threadCount, schemaVersion);
  databases.push(f.database);
  const { id: localTargetId } = f.database.prepare("SELECT id FROM agent_connection_profiles WHERE enabled = 1").get() as { id: string };
  const insert = f.database.prepare(`
    INSERT INTO turn_summaries (tenant_id, principal_id, thread_id, turn_id,
      source_digest, summary_text, revision, origin) VALUES (?, ?, ?, ?, ?, ?, 1, 'manual')
  `);
  return {
    ...f,
    localTargetId,
    saveSummary: (threadId: string, turnId: string, text: string) =>
      insert.run(f.scope.tenantId, f.scope.principalId, threadId, turnId, "a".repeat(64), text),
    search: (input: ThreadSearchInput, access?: ThreadSearchAccess, scope = f.scope) =>
      threadSearchPageSchema.parse(searchThreads(f.database, scope, threadSearchRequestSchema.parse(input), access)),
  };
}

describe("durable thread search", () => {
  it("backfills existing summaries on upgrade and scans their stored search text", () => {
    const original = fixture(1, realtimeStandbyMigration.version);
    const body = "Published résumé, with İNPUT details";
    original.saveSummary(original.ids[0]!, "existing-turn", body);
    const database = new Database(original.database.serialize());
    databases.push(database);
    applyDatabaseMigrations(database, backendNormalizedMigrations);

    expect(database.prepare(`SELECT summary_text, summary_search_text, revision FROM turn_summaries`).get()).toEqual({
      summary_text: body, summary_search_text: body.toLowerCase(), revision: 1,
    });
    const lowered: string[] = [];
    database.function("sedes_lower", { deterministic: true }, (value) => {
      const text = String(value);
      lowered.push(text);
      return text.toLowerCase();
    });
    const search = (query: string) => searchThreads(database, original.scope, threadSearchRequestSchema.parse({ query }));
    expect(search("RÉSUMÉ").items[0]?.summary).toMatchObject({ turnId: "existing-turn", excerpt: { match: "résumé" } });
    expect(search("missing summary text").items).toEqual([]);
    expect(lowered).not.toContain(body);
  });

  it("combines literal details and summary hits across the full inventory", () => {
    const f = fixture(5);
    const [active, archived, parked, snoozed, settled] = f.ids as [string, string, string, string, string];
    const rename = f.database.prepare("UPDATE application_threads SET title = ? WHERE id = ?");
    rename.run("Préflight proposal", active);
    rename.run("Préflight decision", archived);
    const group = new ThreadGroupRepository(f.database).createAndAssign(f.scope, archived, {
      name: "Release", members: [{ threadId: archived, expectedRevision: 0 }], mutationId: randomUUID(), now: 400,
    });
    const inventory = f.database.prepare(
      "UPDATE thread_principal_state SET inventory_state = ?, snoozed_at = ?, snoozed_until = ? WHERE thread_id = ?",
    );
    inventory.run("archived", null, null, archived);
    inventory.run("parked", null, null, parked);
    inventory.run("snoozed", 500, 2_000, snoozed);
    inventory.run("settled", null, null, settled);
    f.saveSummary(archived, "archive-turn", "Keep the PRÉFLIGHT changes.");
    f.saveSummary(parked, "parked-turn", "Next préflight work.");
    f.saveSummary(settled, "settled-turn", "Merged the préflight change.");
    f.saveSummary(snoozed, "snoozed-turn", "préflight follow-up.");
    f.saveSummary(archived, "unrelated-turn", "Unrelated saved text.");

    const result = f.search({ query: "  PRÉFLIGHT  " });
    expect(result.items.map(({ thread, summary }) => [thread.id, thread.lifecycle, summary?.turnId])).toEqual([
      [settled, "settled", "settled-turn"],
      [snoozed, "snoozed", "snoozed-turn"],
      [parked, "parked", "parked-turn"],
      [active, "active", undefined],
      [archived, "archived", "archive-turn"],
    ]);
    expect(f.search({ query: "préflight", lifecycle: "settled" }).items.map(hit => hit.thread.id)).toEqual([settled]);
    const archiveHits = f.search({ query: "préflight", lifecycle: "archived", groupId: group.groupId });
    expect(archiveHits.items[0]?.summary).toEqual({
      turnId: "archive-turn", revision: 1,
      excerpt: { before: "Keep the ", match: "PRÉFLIGHT", after: " changes." },
    });
    expect(f.search({ query: "préflight", groupId: null }).items.map(({ thread }) => thread.id)).toEqual([settled, snoozed, parked, active]);
    expect(f.search({ query: "Summary SQL fixture", projectId: f.workspace.projectId }).items).toHaveLength(5);
    expect(f.search({ query: "Primary Pi", workspaceId: f.workspace.id, targetId: f.localTargetId }).items).toHaveLength(5);
    expect(f.search({ query: "Primary Pi", targetId: "different-target" }).items).toEqual([]);
    expect(f.search({ query: f.workspace.canonicalPath }).items).toEqual([]);
  });

  it("searches the current saved revision and follows invalidation and deletion", () => {
    const f = fixture(1);
    const threadId = f.ids[0]!;
    f.saveSummary(threadId, "turn-1", "Initial review outcome");
    expect(f.search({ query: "initial" }).items[0]?.summary?.revision).toBe(1);
    f.database.prepare("UPDATE turn_summaries SET summary_text = 'Updated results', revision = 2").run();
    expect(f.search({ query: "initial" }).items).toEqual([]);
    expect(f.search({ query: "updated" }).items[0]?.summary?.revision).toBe(2);

    const repository = new TurnSummaryRepository(f.database, f.inventory);
    expect(repository.invalidate(f.scope, threadId, "turn-1", "b".repeat(64))).toMatchObject({ revision: 3, available: false });
    expect(f.search({ query: "updated" }).items).toEqual([]);
    expect(f.database.prepare("SELECT summary_search_text FROM turn_summaries").pluck().get()).toBeNull();

    f.saveSummary(threadId, "turn-2", "Fresh results");
    expect(f.search({ query: "fresh" }).items).toHaveLength(1);
    f.database.prepare("DELETE FROM thread_drafts WHERE thread_id = ?").run(threadId);
    f.database.prepare("DELETE FROM thread_principal_state WHERE thread_id = ?").run(threadId);
    f.database.prepare("DELETE FROM application_threads WHERE id = ?").run(threadId);
    expect(f.search({ query: "fresh" }).items).toEqual([]);
  });

  it("preserves literal Unicode match offsets and bounded surrounding text", () => {
    const f = fixture(1);
    const threadId = f.ids[0]!;
    const title = "😀".repeat(240);
    const rename = f.database.prepare("UPDATE application_threads SET title = ? WHERE id = ?");
    rename.run(title, threadId);
    f.saveSummary(threadId, "turn", "😀".repeat(90) + "İnput 100%_OK" + "😼".repeat(90));
    const hit = f.search({ query: "nput 100%_" }).items[0];
    expect(hit?.thread.title).toBe(title);
    expect(hit?.summary?.excerpt).toEqual({
      before: "…" + "😀".repeat(78) + "İ",
      match: "nput 100%_",
      after: "OK" + "😼".repeat(77) + "…",
    });
    expect(f.search({ query: "\u0307nput" }).items[0]?.summary?.excerpt.match).toBe("İnput");
    expect(f.search({ query: "101%_" }).items).toEqual([]);
    // SQLite length(TEXT) stops at the first NUL, even when the stored title continues.
    rename.run("T\0" + "😀".repeat(300), threadId);
    expect(f.search({ query: "nput 100%_" }).items[0]?.thread.title).toBe("T\0" + "😀".repeat(126) + "…");
  });

  it("intersects summary-only actor access with requested inventory and hides removed locations", () => {
    const f = fixture(2);
    const [local, detailsOnly] = f.ids as [string, string];
    const remoteId = randomUUID();
    const remoteTarget = "summary-search-remote";
    f.database.prepare(`
      INSERT INTO execution_environments(tenant_id, owner_principal_id, id, kind, label,
        availability, configuration_fingerprint, created_at, updated_at)
      SELECT tenant_id, owner_principal_id, ?, 'ssh', 'Remote', 'unavailable', configuration_fingerprint, 400, 400
      FROM execution_environments WHERE id = ?
    `).run(remoteId, f.environment.id);
    f.database.prepare(`
      INSERT INTO agent_connection_profiles(tenant_id, owner_principal_id, id, template_id, backend_instance_id,
        backend_kind, execution_environment_id, kind, label, enabled, created_at, updated_at)
      SELECT tenant_id, owner_principal_id, ?, ?, backend_instance_id, backend_kind, ?, kind, 'Remote Pi', 1, 400, 400
      FROM agent_connection_profiles WHERE id = ?
    `).run(remoteTarget, remoteTarget, remoteId, f.localTargetId);
    const location = f.inventory.upsertWorkspace(f.scope, {
      environmentId: remoteId, canonicalPath: "/tmp/thread-search-remote", displayName: "Remote location",
      project: { kind: "new", name: "Remote project" }, available: false, trustState: "trusted",
      environmentConfigurationRevision: 0, now: 400,
    });
    const remote = f.bindings.createUnboundThread(f.scope, {
      workspaceId: location.id, connectionProfileId: remoteTarget, title: "Remote thread", now: 500,
    }).id;
    f.saveSummary(remote, "remote-turn", "Review remote outcome");
    f.saveSummary(local, "local-turn", "Review local outcome");
    f.database.prepare("UPDATE application_threads SET title = 'Review thread' WHERE id = ?").run(detailsOnly);

    const access = { environmentIds: [f.environment.id, remoteId], continuationScope: "reviewer" };
    expect(f.search({ query: "review" }, access).items.map(({ thread }) => thread.id)).toEqual([remote, local]);
    expect(f.search({ query: "review" }, { ...access, projectId: f.workspace.projectId }).items.map(({ thread }) => thread.id)).toEqual([local]);
    expect(f.search({ query: "review", environmentId: remoteId }, { ...access, environmentIds: [f.environment.id] }).items).toEqual([]);
    expect(f.search({ query: "review" }, { ...access, environmentIds: [] }).items).toEqual([]);
    expect(f.search({ query: "review" }, undefined, { ...f.scope, principalId: "different-principal" }).items).toEqual([]);
    expect(f.search({ query: "review" }, undefined, { ...f.scope, tenantId: "different-tenant" }).items).toEqual([]);

    f.inventory.removeWorkspace(f.scope, location.id, {
      expectedRevision: location.revision, expectedThreadIds: [remote], now: 600,
    });
    expect(f.search({ query: "review" }).items.map(({ thread }) => thread.id)).toEqual([local, detailsOnly]);
  });

  it("continues through activity and turn ties and binds the cursor to the request and actor", () => {
    const f = fixture(2);
    const [first, second] = f.ids as [string, string];
    f.saveSummary(first, "turn-b", "same term");
    f.saveSummary(first, "turn-a", "same term");
    f.saveSummary(second, "turn-a", "same term");
    const access = { environmentIds: [f.environment.id], continuationScope: "caller-policy" };
    const firstPage = f.search({ query: "term", pageSize: 1 }, access);
    expect(firstPage.items.map(({ thread, summary }) => [thread.id, summary?.turnId])).toEqual([[first, "turn-a"]]);
    expect(firstPage.nextCursor).toBeDefined();
    const continuation = { query: " TERM ", pageSize: 1, cursor: firstPage.nextCursor };
    const nextPage = f.search(continuation, access);
    expect(nextPage.items.map(({ thread, summary }) => [thread.id, summary?.turnId])).toEqual([[first, "turn-b"]]);
    expect(nextPage.nextCursor).toBeDefined();
    const lastPage = f.search({ ...continuation, cursor: nextPage.nextCursor }, access);
    expect(lastPage.items.map(({ thread, summary }) => [thread.id, summary?.turnId])).toEqual([[second, "turn-a"]]);
    expect(lastPage.nextCursor).toBeUndefined();

    const invalidCursor = expect.objectContaining({ code: "cursor_invalid" });
    expect(() => f.search(continuation)).toThrow(invalidCursor);
    expect(() => f.search(continuation, { ...access, continuationScope: "other-policy" })).toThrow(invalidCursor);
    expect(() => f.search({ ...continuation, lifecycle: "active" }, access)).toThrow(invalidCursor);
    expect(() => f.search({ ...continuation, pageSize: 2 }, access)).toThrow(invalidCursor);
    expect(() => f.search({ ...continuation, query: "same" }, access)).toThrow(invalidCursor);
    expect(() => f.search(continuation, access, { ...f.scope, principalId: "other-caller" })).toThrow(invalidCursor);
  });
});
