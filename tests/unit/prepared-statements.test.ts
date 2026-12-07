import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAXIMUM_CACHED_STATEMENTS_PER_CONNECTION,
  prepareCached,
} from "../../src/server/db/prepared-statements.js";
import { AutomationRepository } from "../../src/server/db/repositories/automation-repository.js";
import { ComposerAttachmentRepository } from "../../src/server/db/repositories/composer-attachment-repository.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { DirectInputRepository } from "../../src/server/db/repositories/direct-input-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { NotificationRepository } from "../../src/server/db/repositories/notification-repository.js";
import { QuestionRequestRepository } from "../../src/server/db/repositories/question-request-repository.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { SubmissionCompletionRepository } from "../../src/server/db/repositories/submission-completion-repository.js";
import { ThreadCompletionCallbackRepository } from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { TurnSummaryRepository } from "../../src/server/db/repositories/turn-summary-repository.js";
import { savedAgentDatabase } from "../support/saved-agent-fixture.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const release of cleanup.splice(0)) release();
});

function open(filename = ":memory:") {
  const database = new Database(filename);
  cleanup.push(() => { if (database.open) database.close(); });
  database.exec("CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
  return database;
}

describe("per-connection prepared statements", () => {
  it("prepares static SQL once per connection and binds parameters on every execution", () => {
    const database = open();
    const prepare = vi.spyOn(database, "prepare");
    const insert = "INSERT INTO entries (value) VALUES (?)";
    const select = "SELECT value FROM entries WHERE id = ?";
    prepareCached(database, insert).run("first");
    prepareCached(database, insert).run("second");
    expect(prepareCached(database, select).get(1)).toEqual({ value: "first" });
    expect(prepareCached(database, select).get(2)).toEqual({ value: "second" });
    expect(prepareCached(database, select)).toBe(prepareCached(database, select));
    expect(prepare).toHaveBeenCalledTimes(2);

    // Reads inside a transaction observe its uncommitted writes and its rollback.
    const transaction = database.transaction(() => {
      prepareCached(database, insert).run("rolled back");
      expect(prepareCached(database, select).get(3)).toEqual({ value: "rolled back" });
      throw new Error("rollback");
    });
    expect(transaction).toThrow("rollback");
    expect(prepareCached(database, select).get(3)).toBeUndefined();
  });

  it("keeps statements with their own connection across reopen and close", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "sedes-prepared-"));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const filename = path.join(directory, "state.sqlite");
    const sql = "SELECT count(*) AS count FROM entries";
    const first = open(filename);
    const firstStatement = prepareCached(first, sql);
    first.prepare("INSERT INTO entries (value) VALUES ('kept')").run();
    first.close();
    expect(() => prepareCached(first, sql)).toThrow(/not open/);

    const reopened = open(filename);
    const reopenedStatement = prepareCached(reopened, sql);
    expect(reopenedStatement).not.toBe(firstStatement);
    expect(reopenedStatement.get()).toEqual({ count: 1 });
    const other = open();
    expect(prepareCached(other, sql)).not.toBe(reopenedStatement);
    expect(prepareCached(other, sql).get()).toEqual({ count: 0 });
  });

  it("stops caching beyond the per-connection bound", () => {
    const database = open();
    for (let index = 0; index < MAXIMUM_CACHED_STATEMENTS_PER_CONNECTION; index += 1) {
      prepareCached(database, `SELECT ${index} AS value`);
    }
    const beyond = "SELECT 'beyond' AS value";
    expect(prepareCached(database, beyond)).not.toBe(prepareCached(database, beyond));
    expect(prepareCached(database, beyond).get()).toEqual({ value: "beyond" });
    expect(prepareCached(database, "SELECT 0 AS value")).toBe(prepareCached(database, "SELECT 0 AS value"));
  });

  it("reuses cached statements across hot runtime repositories on repeated reads", () => {
    const fixture = savedAgentDatabase();
    cleanup.push(() => { if (fixture.database.open) fixture.database.close(); });
    const { database, scope } = fixture;
    const threadId = "0198aa10-0000-7000-8000-000000000999";
    const environment = database
      .prepare("SELECT id FROM execution_environments WHERE tenant_id = ? AND owner_principal_id = ? AND kind = 'local'")
      .get(scope.tenantId, scope.principalId) as { id: string };
    const profile = database
      .prepare("SELECT id FROM agent_connection_profiles WHERE tenant_id = ? AND owner_principal_id = ?")
      .get(scope.tenantId, scope.principalId) as { id: string };
    const inventory = new InventoryRepository(database);
    const workspace = inventory.upsertWorkspace(scope, {
      id: "0198aa10-0000-7000-8000-000000000998",
      environmentId: environment.id,
      canonicalPath: "/tmp/prepared-statements-workspace",
      displayName: "Prepared statements",
      project: { kind: "new", name: "Prepared statements" },
      available: true,
      trustState: "trusted",
      environmentConfigurationRevision: 0,
      now: 100,
    });
    const automations = new AutomationRepository(database);
    const attachments = new ComposerAttachmentRepository(database);
    const bindings = new ConversationBindingRepository(database);
    bindings.createUnboundThread(scope, {
      id: threadId,
      workspaceId: workspace.id,
      connectionProfileId: profile.id,
      title: "Prepared statements thread",
      now: 101,
    });
    const directInputs = new DirectInputRepository(database);
    const notifications = new NotificationRepository(database);
    const questions = new QuestionRequestRepository(database, inventory);
    const queue = new QueuedInputRepository(database);
    const completions = new SubmissionCompletionRepository(database);
    const callbacks = new ThreadCompletionCallbackRepository(database);
    const summaries = new TurnSummaryRepository(database, inventory);

    const runHotReads = () => {
      automations.findRunByDispatchMutation(scope, threadId, "mut-1");
      automations.listDueDefinitions(1_000, 10);
      automations.getNearestDeadline();
      attachments.descriptorsForOwner(scope, { kind: "draft", threadId });
      attachments.descriptorsForQueueOwners(scope, [{ threadId, queuedInputId: "q-1" }]);
      bindings.findThreadDefinition(scope, threadId);
      directInputs.find(scope, "mut-1");
      notifications.read(scope);
      notifications.readThreadPlayback(scope, threadId);
      questions.list(scope, threadId);
      queue.listActive(scope, threadId);
      queue.findActiveHead(scope, threadId);
      completions.find(scope, threadId, "op-1");
      completions.listUnacknowledged(scope);
      callbacks.listReadyForMaterialization(scope);
      callbacks.countRegisteredForThread(scope, threadId);
      summaries.readBodies(scope, threadId, { turns: [{ turnId: "turn-1", revision: 1 }] });
    };

    // Warm the per-connection cache once.
    runHotReads();

    // Every statement executed by these hot-path reads should reuse the
    // per-connection cache. If a new SQL string appears here, either convert it
    // to prepareCached or explicitly allow-list it when it is iterated,
    // mode-mutated, or has a variable placeholder count.
    const prepare = vi.spyOn(database, "prepare");
    runHotReads();
    expect(prepare.mock.calls.map(([sql]) => sql)).toEqual([]);
  });
});
