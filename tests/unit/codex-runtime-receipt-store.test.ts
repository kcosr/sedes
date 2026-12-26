import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { codexApplicationReceiptProofsMigration } from "../../src/server/db/migrations/095-codex-application-receipt-proofs.js";
import { codexRuntimeReceiptsMigration } from "../../src/server/db/migrations/094-codex-runtime-receipts.js";
import {
  CodexRuntimeReceiptStore,
  type CodexRuntimeReceiptAuthority,
  type CodexRuntimeReceiptObservation,
  type CodexRuntimeReceiptReservation,
} from "../../src/server/backends/codex/runtime/codex-runtime-receipt-store.js";

const authority: CodexRuntimeReceiptAuthority = {
  scope: { tenantId: "tenant", principalId: "principal", executionEnvironmentId: "environment", backendInstanceId: "backend" },
  runtimeId: "incarnation",
};
const reservation: CodexRuntimeReceiptReservation = {
  operationId: "operation", method: "thread/start", requestFingerprint: "a".repeat(64),
  correlation: { kind: "create", applicationOperationId: "app-operation", applicationThreadId: "app-thread" },
};
const observation: CodexRuntimeReceiptObservation = {
  status: "completed", operationId: "operation", method: "thread/start",
  receipt: { result: { thread: { id: "native-thread", turns: [{ secret: "transcript" }] }, secret: "not retained" },
    generation: 1, inboundSequence: 25 },
};
const resources: (() => void)[] = [];
afterEach(() => { for (const cleanup of resources.splice(0).reverse()) cleanup(); });
function setup(limits?: { maximumRecords: number; maximumRecordsPerRuntime: number; maximumRetiredRuntimes?: number }) {
  const database = new Database(":memory:");
  resources.push(() => database.close());
  initialize(database);
  return new CodexRuntimeReceiptStore(database, limits);
}
function initialize(database: Database.Database) {
  database.exec(codexRuntimeReceiptsMigration.sql);
  database.exec(`ALTER TABLE codex_runtime_receipts ADD COLUMN native_generation INTEGER;
    CREATE TABLE codex_speed_publications (tenant_id TEXT, owner_principal_id TEXT, application_thread_id TEXT,
      mutation_id TEXT, codex_runtime_receipts_json TEXT NOT NULL DEFAULT '{}');`);
  database.exec(`CREATE TABLE application_threads (
    tenant_id TEXT, owner_principal_id TEXT, id TEXT, backing_state TEXT,
    backend_instance_id TEXT, environment_id TEXT, connection_profile_id TEXT);
    CREATE TABLE mutation_receipts (tenant_id TEXT, principal_id TEXT, thread_id TEXT, mutation_id TEXT,
      operation_kind TEXT, result_code TEXT);
    CREATE TABLE queued_inputs (tenant_id TEXT, owner_principal_id TEXT, application_thread_id TEXT,
      steer_original_operation_id TEXT, steer_resend_id TEXT, state TEXT, backend_correlation TEXT,
      mutation_id TEXT DEFAULT 'app-operation', accepted_at INTEGER, failure_acknowledged_at INTEGER,
      resolved_delivery_mode TEXT DEFAULT 'steer', steer_queue_allowed INTEGER, failure_reason TEXT);
    CREATE TABLE conversation_bindings (tenant_id TEXT, owner_principal_id TEXT,
    application_thread_id TEXT, backend_instance_id TEXT, execution_environment_id TEXT, backend_conversation_id TEXT, connection_profile_id TEXT);
    CREATE TABLE submission_completion_observations (tenant_id TEXT, owner_principal_id TEXT,
    application_thread_id TEXT, operation_id TEXT, backend_correlation TEXT);
    CREATE TABLE conversation_creation_attempts (tenant_id TEXT, owner_principal_id TEXT,
    application_thread_id TEXT, mutation_id TEXT, phase TEXT, execution_environment_id TEXT, backend_instance_id TEXT);`);
  database.exec(codexApplicationReceiptProofsMigration.sql);
}
function applicationState(store: CodexRuntimeReceiptStore) {
  store.database.exec(`INSERT INTO application_threads VALUES ('tenant', 'principal', 'app-thread', 'bound', 'backend', 'environment', 'profile');
    INSERT INTO conversation_bindings VALUES ('tenant', 'principal', 'app-thread', 'backend', 'environment', 'native-thread', 'profile');
    INSERT INTO conversation_creation_attempts
      (tenant_id, owner_principal_id, application_thread_id, mutation_id, phase, execution_environment_id, backend_instance_id)
      VALUES ('tenant', 'principal', 'app-thread', 'app-operation', 'bound', 'environment', 'backend');`);
}

const releasedThread = { applicationThreadId: "app-thread", nativeThreadId: "native-thread", connectionProfileId: "profile" };
const replacement = { ...authority, runtimeId: "replacement" };
const steer = {
  ...reservation, method: "turn/steer", nativeGeneration: 1,
  correlation: { ...reservation.correlation, kind: "steer" as const },
};
const steerTimeout: CodexRuntimeReceiptObservation = {
  operationId: steer.operationId, method: steer.method, status: "failed",
  failure: { kind: "delivery", code: "codex_rpc_request_timeout", delivery: "sent_outcome_unknown", generation: 1 },
};

function timedOutAttempts(manual: boolean, linked: boolean) {
  const store = setup();
  applicationState(store);
  const queueId = manual ? "original-queue" : "app-operation";
  store.database.prepare(`INSERT INTO queued_inputs (tenant_id, owner_principal_id, application_thread_id,
    mutation_id, steer_original_operation_id, steer_resend_id, state, resolved_delivery_mode)
    VALUES ('tenant', 'principal', 'app-thread', ?, 'app-operation', ?, 'uncertain', ?)`)
    .run(queueId, linked ? "resend" : null, manual ? "queue" : "steer");
  const attempts = [steer];
  if (linked) attempts.push({ ...steer, operationId: "resend-wire", correlation: { ...steer.correlation, applicationOperationId: "resend" } });
  for (const attempt of attempts) {
    store.reserve(authority, attempt);
    store.recordOutcome(authority, { ...steerTimeout, operationId: attempt.operationId });
  }
  return { store, attempts, queueId };
}

function acceptedTurn(kind: "start" | "steer" = "start") {
  const store = setup();
  applicationState(store);
  store.database.exec(`INSERT INTO submission_completion_observations
    (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation)
    VALUES ('tenant', 'principal', 'app-thread', 'app-operation', 'app-operation')`);
  const input = { ...reservation, method: `turn/${kind}`, correlation: { ...reservation.correlation, kind } };
  const success = { ...observation, method: input.method, receipt: {
    result: kind === "start" ? { turn: { id: "native-turn" } } : { turnId: "native-turn" }, generation: 1, inboundSequence: 1,
  } };
  store.reserve(authority, input);
  store.recordOutcome(authority, success);
  const ownerProof = () => store.database.prepare("SELECT codex_runtime_receipts_json FROM submission_completion_observations").pluck().get() as string;
  return { store, input, success, ownerProof };
}

describe("durable Codex critical receipt handoff", () => {
  it.each([[true, true], [false, true], [true, false], [false, false]])(
    "settles only dismissed timeout notes, retaining both fingerprints (manual %s, linked %s)", (manual, linked) => {
      const { store, attempts } = timedOutAttempts(manual, linked);
      store.database.exec(`UPDATE queued_inputs SET state = 'failed';
        INSERT INTO mutation_receipts VALUES
          ('tenant', 'principal', 'app-thread', 'app-operation', 'conversation_steer', 'failed_unknown')`);
      expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
      expect(store.hasPendingForThread(authority.scope, "app-thread")).toBe(true);
      store.database.exec("UPDATE queued_inputs SET failure_acknowledged_at = 100");
      expect(store.reconcileRecordedApplicationState(authority)).toBe(attempts.length);
      expect(store.hasPendingForThread(authority.scope, "app-thread")).toBe(false);
      const reopened = new CodexRuntimeReceiptStore(store.database);
      for (const attempt of attempts) {
        expect(reopened.reserve(authority, { ...attempt, operationId: "new-wire" }))
          .toMatchObject({ state: "reconciled", operationId: attempt.operationId });
        expect(() => reopened.recordOutcome(authority, { ...observation, operationId: attempt.operationId, method: attempt.method,
          receipt: { generation: 1, inboundSequence: 31, result: { turnId: "native-turn" } } })).toThrow("outcome_conflict");
      }
      expect(reopened.compactRetiredRuntime(authority, { disposition: "confirmed_retired", runtimeId: authority.runtimeId,
        retirementOperationId: "retire", retiredAt: 500 })).toBe(attempts.length);
    },
  );

  it.each(["accepted", "cancelled"] as const)("leaves no pending Steer receipt after a Queue fallback is %s", state => {
    for (const manual of [false, true]) {
      const { store, queueId, attempts } = timedOutAttempts(manual, true);
      store.database.exec("UPDATE queued_inputs SET state = 'pending', resolved_delivery_mode = 'queue', steer_queue_allowed = 0");
      expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
      if (state === "accepted") {
        store.database.exec("UPDATE queued_inputs SET state = 'accepted', accepted_at = 5, backend_correlation = mutation_id");
        expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
        store.database.prepare(`INSERT INTO submission_completion_observations
          (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation)
          VALUES ('tenant', 'principal', 'app-thread', ?, ?)`).run(queueId, queueId);
      } else store.database.exec("UPDATE queued_inputs SET state = 'cancelled'");
      expect(store.reconcileRecordedApplicationState(authority)).toBe(attempts.length);
      expect(store.pending(authority)).toEqual([]);
      for (const attempt of attempts) expect(store.reserve(authority, attempt).state).toBe("reconciled");
    }
  });

  it.each(["app-operation", "resend", "original-queue"])("keeps dismissed timeout receipts on conflicting %s evidence", id => {
    const { store } = timedOutAttempts(true, true);
    store.database.exec(`UPDATE queued_inputs SET state = 'failed', failure_acknowledged_at = 100;
      INSERT INTO mutation_receipts VALUES
        ('tenant', 'principal', 'app-thread', 'app-operation', 'conversation_steer', 'failed_unknown')`);
    store.database.prepare(`INSERT INTO submission_completion_observations
      (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation)
      VALUES ('tenant', 'principal', 'app-thread', 'other', ?)`).run(id);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(store.pending(authority)).toHaveLength(2);
  });

  it("does not infer acceptance from a missing winner on a single timed-out Steer", () => {
    const { store } = timedOutAttempts(false, false);
    store.database.exec(`UPDATE queued_inputs SET state = 'accepted', accepted_at = 5;
      INSERT INTO submission_completion_observations
        (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation)
        VALUES ('tenant', 'principal', 'app-thread', 'app-operation', 'app-operation')`);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(store.pending(authority)).toHaveLength(1);
  });

  it("requires a unique, generation-matched native Steer timeout with no application acceptance", () => {
    const store = setup();
    applicationState(store);
    const check = () => store.confirmTimedOutSteer(authority, "app-thread", "app-operation", 1);
    expect(check()).toBe(false);
    store.reserve(authority, steer);
    expect(check()).toBe(false);
    store.recordOutcome(authority, steerTimeout);
    expect(check()).toBe(true);
    expect(store.confirmTimedOutSteer(authority, "app-thread", "app-operation", 2)).toBe(false);
    expect(store.confirmTimedOutSteer(replacement, "app-thread", "app-operation", 1)).toBe(false);
    expect(store.confirmTimedOutSteer(authority, "another-thread", "app-operation", 1)).toBe(false);
    expect(store.confirmTimedOutSteer(authority, "app-thread", "another-operation", 1)).toBe(false);
    store.database.exec(`INSERT INTO submission_completion_observations
      (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation)
      VALUES ('tenant', 'principal', 'app-thread', 'app-operation', 'app-operation')`);
    expect(check()).toBe(false);
    store.database.exec("DELETE FROM submission_completion_observations");
    store.reserve(replacement, steer);
    expect(check()).toBe(false);
  });

  it.each(["app-operation", "resend"])("retains both Steer identities until %s is confirmed, then compacts both", winner => {
    const store = setup();
    applicationState(store);
    store.database.exec(`INSERT INTO queued_inputs (tenant_id, owner_principal_id, application_thread_id,
      steer_original_operation_id, steer_resend_id, state, backend_correlation) VALUES
      ('tenant', 'principal', 'app-thread', 'app-operation', 'resend', 'uncertain', NULL)`);
    store.reserve(authority, steer);
    store.recordOutcome(authority, steerTimeout);
    const second = { ...steer, operationId: "resend-wire", correlation: { ...steer.correlation, applicationOperationId: "resend" } };
    const success = { ...observation, operationId: second.operationId, method: steer.method,
      receipt: { generation: 1, inboundSequence: 26, result: { turnId: "native-turn" } } };
    store.reserve(authority, second);
    store.recordOutcome(authority, success);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    store.database.prepare("UPDATE queued_inputs SET state = 'accepted', backend_correlation = ?").run(winner);
    store.database.exec(`INSERT INTO submission_completion_observations
      (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation)
      VALUES ('tenant', 'principal', 'app-thread', 'app-operation', 'other')`);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(store.pending(authority)).toHaveLength(2);
    store.database.prepare("UPDATE submission_completion_observations SET backend_correlation = ?").run(winner);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(2);
    expect(store.pending(authority)).toEqual([]);
    const restarted = new CodexRuntimeReceiptStore(store.database);
    for (const original of [steer, second]) {
      expect(restarted.reserve(authority, { ...original, operationId: "new-wire" }))
        .toMatchObject({ state: "reconciled", operationId: original.operationId });
    }
    expect(restarted.recordOutcome(authority, steerTimeout)).toBe("recorded");
    expect(restarted.recordOutcome(authority, success)).toBe("recorded");
    expect(() => restarted.recordOutcome(authority, { ...success, operationId: steer.operationId }))
      .toThrow("codex_runtime_receipt_outcome_conflict");
  });

  it("compacts a timed-out Steer if its authenticated message arrives before a second attempt", () => {
    const store = setup();
    applicationState(store);
    store.reserve(authority, steer);
    store.recordOutcome(authority, steerTimeout);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    store.database.exec(`INSERT INTO submission_completion_observations
      (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation)
      VALUES ('tenant', 'principal', 'app-thread', 'app-operation', 'app-operation')`);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(1);
    expect(store.pending(authority)).toEqual([]);
    expect(store.reserve(authority, { ...steer, operationId: "new-wire" }))
      .toMatchObject({ state: "reconciled", operationId: steer.operationId });
  });

  it("does not allow a linked Steer to outlive abandonment of the original operation", () => {
    const store = setup();
    applicationState(store);
    store.database.exec(`INSERT INTO queued_inputs (tenant_id, owner_principal_id, application_thread_id,
      steer_original_operation_id, steer_resend_id, state, backend_correlation) VALUES
      ('tenant', 'principal', 'app-thread', 'app-operation', 'resend', 'failed', NULL);
      INSERT INTO mutation_receipts VALUES
      ('tenant', 'principal', 'app-thread', 'app-operation', 'conversation_steer', 'abandoned')`);
    expect(() => store.reserve(authority, {
      ...steer, operationId: "resend-wire", correlation: { ...steer.correlation, applicationOperationId: "resend" },
    })).toThrow("codex_runtime_steer_abandoned");
  });

  it("recovers reserved operation identity and minimal outcome after main process database reopen", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codex-receipts-"));
    resources.push(() => rmSync(directory, { recursive: true, force: true }));
    const filename = path.join(directory, "application.sqlite");
    const first = new Database(filename);
    initialize(first);
    const store = new CodexRuntimeReceiptStore(first);
    store.reserve(authority, reservation);
    store.recordOutcome(authority, observation);
    first.close();
    const second = new Database(filename);
    resources.push(() => second.close());
    const recovered = new CodexRuntimeReceiptStore(second);
    const replay = recovered.reserve(authority, { ...reservation, operationId: "fresh-process-random-id" });
    expect(replay.operationId).toBe("operation");
    expect(replay.outcome).toEqual({ status: "completed", generation: 1, inboundSequence: 25, nativeThreadId: "native-thread" });
    expect(JSON.stringify(recovered.pending(authority))).not.toContain("transcript");
    expect(recovered.recordOutcome(authority, observation)).toBe("recorded");
  });

  it("commits authoritative application state and receipt reconciliation atomically", () => {
    const store = setup();
    store.database.exec("CREATE TABLE app_effects (id TEXT PRIMARY KEY)");
    store.reserve(authority, reservation);
    store.recordOutcome(authority, observation);
    expect(() => store.reconcile(authority, "operation", () => {
      store.database.prepare("INSERT INTO app_effects VALUES (?)").run("bound");
      throw new Error("crash before commit");
    })).toThrow("crash before commit");
    expect(store.database.prepare("SELECT * FROM app_effects").all()).toEqual([]);
    expect(store.pending(authority)[0]?.state).toBe("recorded");
    let commits = 0;
    const commit = () => { commits++; store.database.prepare("INSERT INTO app_effects VALUES (?)").run("bound"); };
    expect(store.reconcile(authority, "operation", commit)).toBe("committed");
    expect(store.reconcile(authority, "operation", commit)).toBe("already_reconciled");
    expect(commits).toBe(1);
    expect(store.pending(authority)).toEqual([]);
    expect(store.reserve(authority, { ...reservation, operationId: "new-id" })).toMatchObject({ operationId: "operation", state: "reconciled", outcome: null });
    expect(store.recordOutcome(authority, observation)).toBe("recorded");
  });

  it.each(["tenantId", "principalId", "executionEnvironmentId", "backendInstanceId"] as const)("denies critical receipt handoff and reconciliation under wrong %s", (axis) => {
    const store = setup();
    store.reserve(authority, reservation);
    const wrong = { ...authority, scope: { ...authority.scope, [axis]: "wrong" } };
    expect(store.pending(wrong)).toEqual([]);
    expect(() => store.recordOutcome(wrong, observation)).toThrow("codex_runtime_receipt_not_found");
    expect(() => store.reconcile(wrong, "operation", () => {})).toThrow("codex_runtime_receipt_not_found");
    expect(store.pending(authority)[0]?.state).toBe("reserved");
  });

  it("does not confuse backend incarnations", () => {
    const store = setup();
    store.reserve(authority, reservation);
    expect(() => store.recordOutcome({ ...authority, runtimeId: "replacement" }, observation)).toThrow("not_found");
  });

  it("rejects operation identity reuse with changed payload, correlation, or outcome", () => {
    const store = setup();
    store.reserve(authority, reservation);
    expect(() => store.reserve(authority, { ...reservation, requestFingerprint: "b".repeat(64) })).toThrow("identity_conflict");
    expect(() => store.reserve(authority, { ...reservation, correlation: { ...reservation.correlation, applicationThreadId: "other" } })).toThrow("identity_conflict");
    store.recordOutcome(authority, observation);
    expect(() => store.recordOutcome(authority, { ...observation, receipt: { ...observation.receipt!, generation: 2 } })).toThrow("outcome_conflict");
  });

  it("preserves unsettled work and dedup tombstones at capacity instead of evicting", () => {
    const store = setup({ maximumRecords: 2, maximumRecordsPerRuntime: 1 });
    store.reserve(authority, reservation);
    const another = { ...reservation, operationId: "second", correlation: { ...reservation.correlation, applicationOperationId: "second" } };
    expect(() => store.reserve(authority, another)).toThrow("capacity_exhausted");
    store.recordOutcome(authority, observation);
    store.reconcile(authority, "operation", () => {});
    expect(() => store.reserve(authority, another)).toThrow("capacity_exhausted");
    store.reserve({ ...authority, runtimeId: "another-incarnation" }, reservation);
    expect(() => store.reserve({ ...authority, runtimeId: "third-incarnation" }, reservation)).toThrow("capacity_exhausted");
    expect(store.reserve(authority, reservation).state).toBe("reconciled");
  });

  it.each([
    { method: "thread/fork", kind: "fork", result: { thread: { id: "fork", turns: ["secret"] } }, identity: { nativeThreadId: "fork" } },
    { method: "turn/start", kind: "start", result: { turn: { id: "turn", items: ["secret"] } }, identity: { nativeTurnId: "turn" } },
    { method: "turn/steer", kind: "steer", result: { turnId: "turn" }, identity: { nativeTurnId: "turn" } },
  ] as const)("retains bounded native identity for $method", ({ method, kind, result, identity }) => {
    const store = setup();
    store.reserve(authority, { ...reservation, method, correlation: { ...reservation.correlation, kind } });
    store.recordOutcome(authority, { ...observation, method, receipt: { result, generation: 1, inboundSequence: 2 } });
    expect(store.pending(authority)[0]?.outcome).toEqual({ status: "completed", generation: 1, inboundSequence: 2, ...identity });
  });

  it("retains uncertainty without copying remote failure messages and tool data", () => {
    const store = setup();
    store.reserve(authority, reservation);
    store.recordOutcome(authority, { status: "failed", operationId: "operation", method: "thread/start",
      failure: { kind: "delivery", code: "timeout", generation: 1, delivery: "sent_outcome_unknown" } });
    expect(store.pending(authority)[0]?.outcome).toEqual({ status: "failed", generation: 1,
      failure: { kind: "delivery", code: "timeout", delivery: "sent_outcome_unknown" } });
  });

  it("permits reconstructible untracked reads but fails closed for missing critical reservations and malformed outcomes", () => {
    const store = setup();
    expect(store.recordOutcome(authority, { ...observation, method: "thread/read" })).toBe("untracked");
    expect(() => store.recordOutcome(authority, observation)).toThrow("not_found");
    store.reserve(authority, reservation);
    expect(() => store.recordOutcome(authority, { ...observation, status: "pending" })).toThrow("unsettled");
    expect(() => store.recordOutcome(authority, { ...observation, receipt: { result: { thread: { id: "x".repeat(257) } }, generation: 1, inboundSequence: 1 } })).toThrow();
    expect(() => store.reconcile(authority, "operation", () => {})).toThrow("unsettled");
  });

  it("reconciles create only after its exact native thread is durably bound in the matching scope", () => {
    const store = setup();
    applicationState(store);
    store.reserve(authority, reservation);
    store.recordOutcome(authority, observation);
    store.database.prepare("UPDATE conversation_bindings SET backend_conversation_id = ?").run("other-native-thread");
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    store.database.prepare("UPDATE conversation_bindings SET backend_conversation_id = ?, execution_environment_id = ?").run("native-thread", "other-environment");
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    store.database.prepare("UPDATE conversation_bindings SET execution_environment_id = ?").run("environment");
    expect(store.reconcileRecordedApplicationState(authority)).toBe(1);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
  });

  it.each(["start", "steer"] as const)("requires exact durable %s acceptance correlation, retaining unknown state", (kind) => {
    const store = setup();
    applicationState(store);
    const method = kind === "start" ? "turn/start" : "turn/steer";
    store.reserve(authority, { ...reservation, method, correlation: { ...reservation.correlation, kind } });
    store.recordOutcome(authority, { ...observation, method,
      receipt: { result: kind === "start" ? { turn: { id: "turn" } } : { turnId: "turn" }, generation: 1, inboundSequence: 1 } });
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    store.database.prepare("INSERT INTO submission_completion_observations (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation) VALUES (?, ?, ?, ?, ?)")
      .run("tenant", "principal", "app-thread", "app-operation", "other-correlation");
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    store.database.prepare("UPDATE submission_completion_observations SET backend_correlation = ?").run("app-operation");
    expect(store.reconcileRecordedApplicationState(authority)).toBe(1);
  });

  it("reconciles only the archived thread's recorded native outcomes against existing application proof", () => {
    const store = setup();
    applicationState(store);
    store.database.exec(`INSERT INTO application_threads VALUES ('tenant','principal','sibling','bound','backend','environment','profile');
      INSERT INTO conversation_bindings VALUES ('tenant','principal','sibling','backend','environment','native-sibling','profile');
      INSERT INTO submission_completion_observations (tenant_id,owner_principal_id,application_thread_id,operation_id,backend_correlation)
      VALUES ('tenant','principal','sibling','send','send'), ('tenant','principal','app-thread','send','send');`);
    store.reserve(authority, reservation);
    store.recordOutcome(authority, observation);
    for (const thread of ["sibling", "app-thread"]) {
      const operationId = `send-${thread}`;
      store.reserve(authority, { ...reservation, operationId, method: "turn/start",
        correlation: { applicationThreadId: thread, applicationOperationId: "send", kind: "start" } });
      store.recordOutcome(authority, { ...observation, operationId, method: "turn/start",
        receipt: { result: { turn: { id: "native-turn" } }, generation: 1, inboundSequence: 2 } });
    }
    expect(store.reconcileRecordedApplicationState({ ...authority, runtimeId: "replacement" }, "app-thread")).toBe(0);
    expect(store.reconcileRecordedApplicationState(authority, "app-thread")).toBe(2);
    expect(store.hasPendingForThread(authority.scope, "app-thread")).toBe(false);
    expect(store.pending(authority)).toMatchObject([{ operationId: "send-sibling", state: "recorded" }]);
    store.reserve(authority, { ...reservation, operationId: "unconfirmed", method: "turn/start",
      correlation: { applicationThreadId: "app-thread", applicationOperationId: "pending", kind: "start" } });
    expect(store.reconcileRecordedApplicationState(authority, "app-thread")).toBe(0);
    expect(store.hasPendingForThread(authority.scope, "app-thread")).toBe(true);
  });

  it.each([
    { mismatch: "native conversation", change: "UPDATE conversation_bindings SET backend_conversation_id = 'new-native'" },
    { mismatch: "connection profile", change: "UPDATE application_threads SET connection_profile_id = 'new-profile'; UPDATE conversation_bindings SET connection_profile_id = 'new-profile'" },
    { mismatch: "thread and binding profiles", change: "UPDATE application_threads SET connection_profile_id = 'new-profile'" },
    { mismatch: "bound environment", change: "UPDATE conversation_bindings SET execution_environment_id = 'other-environment'" },
    { mismatch: "thread backend", change: "UPDATE application_threads SET backend_instance_id = 'other-backend'" },
    { mismatch: "backing state", change: "UPDATE application_threads SET backing_state = 'unbound'" },
    { mismatch: "principal scope", scope: { ...authority.scope, principalId: "other-principal" } },
  ])("refuses a released thread with a mismatched $mismatch before transferring its receipt", ({ change, scope }) => {
    const { store, ownerProof } = acceptedTurn();
    const ledger = store.database.prepare("SELECT * FROM codex_runtime_receipts");
    const originalReceipt = ledger.all();
    const originalProof = ownerProof();
    if (change) store.database.exec(change);
    expect(store.reconcileReleasedThread(scope ?? authority.scope, releasedThread, authority.runtimeId)).toBe(false);
    expect(ledger.all()).toEqual(originalReceipt);
    expect(ownerProof()).toBe(originalProof);
  });

  it.each([
    ["reserved", "same"],
    ["recorded", "same"],
    ["recorded", "other-environment"],
    ["recorded", "other-backend"],
    ["reconciled", "same"],
  ] as const)("retains a completed start with a %s contender on %s authority", (state, location) => {
    const { store, input, success, ownerProof } = acceptedTurn();
    const contender = { runtimeId: replacement.runtimeId, scope: {
      ...authority.scope,
      executionEnvironmentId: location === "other-environment" ? "other" : authority.scope.executionEnvironmentId,
      backendInstanceId: location === "other-backend" ? "other" : authority.scope.backendInstanceId,
    } };
    const wire = "contending-wire-id";
    store.reserve(contender, { ...input, operationId: wire });
    if (state !== "reserved") store.recordOutcome(contender, { ...success, operationId: wire,
      receipt: { ...success.receipt, result: { turn: { id: "competing-native-turn" } } } });
    if (state === "reconciled") store.reconcile(contender, wire, () => {});

    expect(store.reconcileRecordedApplicationState(contender)).toBe(0);
    expect(store.reconcileReleasedThread(authority.scope, releasedThread, replacement.runtimeId)).toBe(true);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(ownerProof()).toBe("{}");
    expect(store.pending(authority)).toMatchObject([{ operationId: input.operationId, state: "recorded" }]);
    expect(store.hasPendingForThread(authority.scope, releasedThread.applicationThreadId)).toBe(true);
    if (state === "reconciled") {
      store.compactRetiredRuntime(contender, { disposition: "confirmed_retired", runtimeId: contender.runtimeId,
        retirementOperationId: "confirmed-stop", retiredAt: 100 });
      expect(() => store.reserve(contender, input)).toThrow("incarnation_retired");
      expect(store.reconcileReleasedThread(authority.scope, releasedThread)).toBe(true);
      expect(store.pending(authority)[0]?.state).toBe("recorded");
      expect(ownerProof()).toBe("{}");
    }
  });

  it.each(["start", "steer"] as const)("keeps a new %s pending when the operation already holds another runtime's proof", kind => {
    const { store, input, success, ownerProof } = acceptedTurn(kind);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(1);
    const originalProof = ownerProof();
    store.reserve(replacement, { ...input, operationId: "new-wire" });
    store.recordOutcome(replacement, { ...success, operationId: "new-wire" });
    expect(store.reconcileReleasedThread(authority.scope, releasedThread, replacement.runtimeId)).toBe(true);
    expect(store.reconcileRecordedApplicationState(replacement)).toBe(0);
    expect(store.pending(replacement)).toMatchObject([{ operationId: "new-wire", state: "recorded" }]);
    expect(ownerProof()).toBe(originalProof);
  });

  it.each(["null", "{}", "false"])("keeps a malformed existing start proof %s intact", invalid => {
    const { store, ownerProof } = acceptedTurn();
    const proofs = `{"start":${invalid}}`;
    store.database.prepare("UPDATE submission_completion_observations SET codex_runtime_receipts_json = ?").run(proofs);
    expect(store.reconcileReleasedThread(authority.scope, releasedThread)).toBe(true);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(store.pending(authority)[0]?.state).toBe("recorded");
    expect(ownerProof()).toBe(proofs);
  });

  it("settles historical steers and starts with separate proof for the same observation", () => {
    const { store, input, ownerProof } = acceptedTurn("steer");
    expect(store.reconcileReleasedThread(authority.scope, releasedThread, replacement.runtimeId)).toBe(true);
    expect(store.hasPendingForThread(authority.scope, releasedThread.applicationThreadId)).toBe(false);
    const steerProof = JSON.parse(ownerProof()).steer;
    expect(steerProof).toMatchObject({ kind: "steer", operationId: input.operationId, runtimeId: authority.runtimeId });
    const start = { ...input, operationId: "start-wire", method: "turn/start", correlation: { ...input.correlation, kind: "start" as const } };
    store.reserve(authority, start);
    store.recordOutcome(authority, { operationId: start.operationId, status: "completed", method: start.method,
      receipt: { result: { turn: { id: "native-turn" } }, generation: 1, inboundSequence: 2 } });
    expect(store.reconcileReleasedThread(authority.scope, releasedThread)).toBe(true);
    expect(JSON.parse(ownerProof())).toEqual({ steer: steerProof,
      start: expect.objectContaining({ kind: "start", operationId: "start-wire", runtimeId: authority.runtimeId }) });
  });

  it.each(["matching", "different fingerprint"] as const)("compares an existing owner proof by its contents: %s", variant => {
    const { store, ownerProof } = acceptedTurn();
    store.database.exec("CREATE TEMP TABLE saved_receipt AS SELECT * FROM codex_runtime_receipts");
    expect(store.reconcileRecordedApplicationState(authority)).toBe(1);
    const start = Object.fromEntries(Object.entries(JSON.parse(ownerProof()).start).reverse());
    if (variant === "different fingerprint") start.outcomeFingerprint = "b".repeat(64);
    const proofs = JSON.stringify({ start });
    store.database.prepare("UPDATE submission_completion_observations SET codex_runtime_receipts_json = ?").run(proofs);
    store.database.exec("INSERT INTO codex_runtime_receipts SELECT * FROM saved_receipt");
    expect(store.reconcileReleasedThread(authority.scope, releasedThread)).toBe(true);
    expect(JSON.parse(ownerProof())).toEqual(JSON.parse(proofs));
    expect(store.hasPendingForThread(authority.scope, releasedThread.applicationThreadId)).toBe(variant === "different fingerprint");
  });

  it.each(["missing native turn ID", "wrong method", "wrong outcome fingerprint"])("blocks an invalid native start with %s", condition => {
    const { store, ownerProof } = acceptedTurn();
    if (condition === "missing native turn ID") {
      const json = JSON.stringify({ status: "completed", generation: 1, inboundSequence: 1 });
      store.database.prepare("UPDATE codex_runtime_receipts SET outcome_json = ?, outcome_fingerprint = ?")
        .run(json, createHash("sha256").update(json).digest("hex"));
    } else if (condition === "wrong method") {
      store.database.exec("UPDATE codex_runtime_receipts SET method = 'turn/steer'");
    } else {
      store.database.prepare("UPDATE codex_runtime_receipts SET outcome_fingerprint = ?").run("b".repeat(64));
    }
    expect(store.reconcileReleasedThread(authority.scope, releasedThread)).toBe(true);
    expect(store.reconcileRecordedApplicationState(authority)).toBe(0);
    expect(store.pending(authority)[0]?.state).toBe("recorded");
    expect(ownerProof()).toBe("{}");
  });

  it("rolls back the proof write if the historical receipt cannot be deleted, preserving retry under its original authority", () => {
    const { store, ownerProof, input, success } = acceptedTurn();
    store.database.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON codex_runtime_receipts BEGIN SELECT RAISE(IGNORE); END");
    expect(() => store.reconcileReleasedThread(authority.scope, releasedThread, replacement.runtimeId)).toThrow();
    expect(ownerProof()).toBe("{}");
    expect(store.pending(authority)[0]?.state).toBe("recorded");
    store.database.exec("DROP TRIGGER refuse_delete");
    expect(store.reconcileReleasedThread(authority.scope, releasedThread, replacement.runtimeId)).toBe(true);
    expect(JSON.parse(ownerProof()).start).toMatchObject({ runtimeId: authority.runtimeId, operationId: input.operationId, requestFingerprint: input.requestFingerprint });
    expect(store.reserve(authority, { ...input, operationId: "replay-wire" })).toMatchObject({ operationId: input.operationId, state: "reconciled" });
    expect(store.recordOutcome(authority, success)).toBe("recorded");
    expect(store.hasPendingForThread(authority.scope, releasedThread.applicationThreadId)).toBe(false);
  });

  it("compacts only positively retired fully reconciled incarnations and permanently fences replay", () => {
    const store = setup({ maximumRecords: 3, maximumRecordsPerRuntime: 2 });
    const proof = { disposition: "confirmed_retired" as const, runtimeId: "incarnation", retirementOperationId: "stop-operation", retiredAt: 10 };
    store.reserve(authority, reservation);
    expect(() => store.compactRetiredRuntime(authority, proof)).toThrow("retirement_unreconciled");
    store.recordOutcome(authority, observation);
    expect(() => store.compactRetiredRuntime(authority, proof)).toThrow("retirement_unreconciled");
    store.reconcile(authority, "operation", () => {});
    expect(() => store.compactRetiredRuntime(authority, { ...proof, runtimeId: "replacement" })).toThrow("retirement_identity_mismatch");
    expect(() => store.compactRetiredRuntime(authority, { ...proof, disposition: "unreachable" } as never)).toThrow();
    expect(store.compactRetiredRuntime(authority, proof)).toBe(1);
    expect(store.compactRetiredRuntime(authority, proof)).toBe(0);
    expect(() => new CodexRuntimeReceiptStore(store.database).reserve(authority, reservation)).toThrow("incarnation_retired");
    expect(() => store.recordOutcome(authority, observation)).toThrow("not_found");
    expect(store.reserve({ ...authority, runtimeId: "replacement" }, reservation).state).toBe("reserved");
  });

  it("bounds retired-incarnation fences without discarding any previous fence", () => {
    const store = setup({ maximumRecords: 3, maximumRecordsPerRuntime: 2, maximumRetiredRuntimes: 1 });
    store.compactRetiredRuntime(authority, { disposition: "confirmed_retired", runtimeId: "incarnation", retirementOperationId: "stop", retiredAt: 1 });
    expect(() => store.compactRetiredRuntime({ ...authority, runtimeId: "second" }, {
      disposition: "confirmed_retired", runtimeId: "second", retirementOperationId: "stop-second", retiredAt: 2,
    })).toThrow("retirement_capacity_exhausted");
    expect(() => store.reserve(authority, reservation)).toThrow("incarnation_retired");
  });
  it("keeps a long-lived runtime below capacity using final application proof and rejects old replay after reopen", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codex-receipt-retention-"));
    resources.push(() => rmSync(directory, { recursive: true, force: true }));
    const filename = path.join(directory, "application.sqlite");
    const first = new Database(filename);
    initialize(first);
    const store = new CodexRuntimeReceiptStore(first, { maximumRecords: 2, maximumRecordsPerRuntime: 1 });
    applicationState(store);
    for (let index = 0; index < 12; index++) {
      const operationId = `operation-${index}`;
      const input = { ...reservation, operationId, method: "turn/start",
        correlation: { ...reservation.correlation, kind: "start" as const, applicationOperationId: operationId } };
      store.reserve(authority, input);
      store.recordOutcome(authority, { ...observation, operationId, method: "turn/start",
        receipt: { result: { turn: { id: `turn-${index}` } }, generation: 1, inboundSequence: index } });
      store.database.prepare(`INSERT INTO submission_completion_observations
        (tenant_id, owner_principal_id, application_thread_id, operation_id, backend_correlation) VALUES (?, ?, ?, ?, ?)`)
        .run("tenant", "principal", "app-thread", operationId, operationId);
      expect(store.reconcileRecordedApplicationState(authority)).toBe(1);
      expect(store.database.prepare("SELECT count(*) AS count FROM codex_runtime_receipts").get()).toEqual({ count: 0 });
    }
    first.close();
    const reopened = new Database(filename);
    resources.push(() => reopened.close());
    const recovered = new CodexRuntimeReceiptStore(reopened);
    const old = { ...reservation, operationId: "new-wire-operation", method: "turn/start",
      correlation: { ...reservation.correlation, kind: "start" as const, applicationOperationId: "operation-0" } };
    expect(recovered.reserve(authority, old)).toMatchObject({ operationId: "operation-0", state: "reconciled" });
    expect(() => recovered.reserve(authority, { ...old, requestFingerprint: "b".repeat(64) })).toThrow("identity_conflict");
    expect(() => recovered.reserve(authority, { ...old, operationId: "operation-0",
      correlation: { ...old.correlation, applicationOperationId: "different" } })).toThrow("identity_conflict");
    expect(recovered.recordOutcome(authority, { ...observation, operationId: "operation-0", method: "turn/start",
      receipt: { result: { turn: { id: "turn-0" } }, generation: 1, inboundSequence: 0 } })).toBe("recorded");
    expect(() => recovered.recordOutcome({ ...authority, scope: { ...authority.scope, principalId: "other" } },
      { ...observation, operationId: "operation-0", method: "turn/start" })).toThrow("not_found");
  });

  it("transfers old reconciled creation proof only onto its exact final application owner", () => {
    const store = setup({ maximumRecords: 2, maximumRecordsPerRuntime: 1 });
    applicationState(store);
    store.database.prepare("UPDATE conversation_creation_attempts SET phase = 'prepared'").run();
    store.reserve(authority, reservation);
    store.recordOutcome(authority, observation);
    store.reconcile(authority, reservation.operationId, () => {});
    const next = { ...reservation, operationId: "next", correlation: { ...reservation.correlation, applicationOperationId: "next" } };
    expect(() => store.reserve(authority, next)).toThrow("capacity_exhausted");
    store.database.prepare("UPDATE conversation_creation_attempts SET phase = 'bound'").run();
    expect(store.reserve(authority, next).state).toBe("reserved");
    expect(store.reserve(authority, { ...reservation, operationId: "new" }).state).toBe("reconciled");
    expect(store.recordOutcome(authority, observation)).toBe("recorded");
  });

  it("rolls back receipt compaction if final proof persistence fails", () => {
    const store = setup();
    applicationState(store);
    store.reserve(authority, reservation);
    store.recordOutcome(authority, observation);
    store.database.exec(`CREATE TRIGGER refuse_proof BEFORE UPDATE OF codex_runtime_receipts_json
      ON conversation_creation_attempts BEGIN SELECT RAISE(ABORT, 'proof disk failure'); END;`);
    expect(() => store.reconcileRecordedApplicationState(authority)).toThrow("proof disk failure");
    expect(store.pending(authority)[0]?.state).toBe("recorded");
  });

  it.each([
    { kind: "delivery" as const, code: "unsent", generation: 1, delivery: "not_sent" as const },
    { kind: "remote" as const, code: -32600, generation: 1, rejectionReason: "no_active_turn" as const },
    { kind: "remote" as const, code: -32600, generation: 1, rejectionReason: "expected_turn_mismatch" as const },
  ])("releases only a proven no-effect rejection for intended retry: $kind $rejectionReason", (failure) => {
    const store = setup({ maximumRecords: 1, maximumRecordsPerRuntime: 1 });
    const input = { ...reservation, method: "turn/steer", correlation: { ...reservation.correlation, kind: "steer" as const } };
    store.reserve(authority, input);
    store.recordOutcome(authority, { ...observation, status: "failed", method: "turn/steer", failure });
    const { generation, ...storedFailure } = failure;
    expect(store.pending(authority)[0]?.outcome).toMatchObject({ status: "failed", generation, failure: storedFailure });
    expect(store.releaseRejected({ ...authority, scope: { ...authority.scope, principalId: "wrong" } }, "operation")).toBe(false);
    expect(store.releaseRejected(authority, "operation")).toBe(true);
    expect(store.reserve(authority, { ...input, operationId: "retry" }).operationId).toBe("retry");
  });

  it.each([
    ["thread/start", "create"], ["thread/fork", "fork"], ["turn/start", "start"], ["turn/steer", "steer"],
  ] as const)("releases definitive overload rejection for %s and recovers receipt capacity", (method, kind) => {
    const store = setup({ maximumRecords: 1, maximumRecordsPerRuntime: 1 });
    const input = { ...reservation, method, correlation: { ...reservation.correlation, kind } };
    store.reserve(authority, input);
    store.recordOutcome(authority, { status: "failed", operationId: input.operationId, method,
      failure: { kind: "remote", code: -32001, generation: 1 } });
    expect(() => store.reserve(authority, { ...input, operationId: "other", correlation: { ...input.correlation, applicationOperationId: "other" } })).toThrow("capacity_exhausted");
    expect(store.releaseRejected(authority, input.operationId)).toBe(true);
    expect(store.reserve(authority, { ...input, operationId: "retry" }).operationId).toBe("retry");
  });

  it.each([
    { kind: "delivery" as const, code: "timeout", generation: 1, delivery: "sent_outcome_unknown" as const },
    { kind: "remote" as const, code: -32603, generation: 1 },
    { kind: "remote" as const, code: -32603, generation: 1, rejectionReason: "no_active_turn" as const },
    { kind: "remote" as const, code: -32600, generation: 1, rejectionReason: "no_active_turn" as const },
  ])("preserves unresolved rejection evidence: $kind", (failure) => {
    const store = setup();
    store.reserve(authority, reservation);
    expect(() => store.releaseRejected(authority, "operation")).toThrow("rejection_unconfirmed");
    store.recordOutcome(authority, { ...observation, status: "failed", failure });
    expect(() => store.releaseRejected(authority, "operation")).toThrow("rejection_unconfirmed");
    expect(store.pending(authority)).toHaveLength(1);
  });

});
