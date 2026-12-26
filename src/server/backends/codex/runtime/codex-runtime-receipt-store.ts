import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";
import { z } from "zod";
import { ConversationOperationRepository } from "../../../db/repositories/conversation-operation-repository.js";
import { CodexSpeedPublicationRepository } from "../codex-speed-publication-repository.js";
import { codexTurnSettingsUpdateMethod } from "../codex-active-speed-protocol.js";
import { CodexRuntimeReceiptCapacityError } from "../rpc/errors.js";
import type { ProviderTransportScope } from "../../../provider-protocol/transport/assured-framed-transport.js";

const id = z.string().min(1).max(256);
const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const methodSchema = z.enum(["thread/start", "thread/fork", "turn/start", "turn/steer", "turn/settings/update"]);
const correlationSchema = z.strictObject({
  kind: z.enum(["create", "fork", "start", "steer", "speed"]),
  applicationOperationId: id,
  applicationThreadId: id,
});
const methodForKind = { create: "thread/start", fork: "thread/fork", start: "turn/start", steer: "turn/steer", speed: "turn/settings/update" } as const;
export type CodexRuntimeReceiptCorrelation = z.infer<typeof correlationSchema>;
export type CodexRuntimeReceiptAuthority = Readonly<{ scope: ProviderTransportScope; runtimeId: string }>;
type ReleasedThread = Readonly<{ applicationThreadId: string; nativeThreadId: string; connectionProfileId: string }>;

/** Request-local evidence. Only a registered owner can distinguish a receipt
 * from an earlier runtime from one still awaiting the current owner's reply. */
export class CodexRegisteredArchiveRelease {
  constructor(readonly scope: ProviderTransportScope, readonly target: ReleasedThread,
    readonly runtimeId: string, readonly isCurrent: () => boolean) {}
}

export type CodexRuntimeReceiptRetirementProof = Readonly<{
  disposition: "confirmed_retired";
  runtimeId: string;
  retirementOperationId: string;
  retiredAt: number;
}>;

// Only native identity and delivery evidence survive. Native transcript bodies,
// prompt inputs, remote error messages/data and tool output are never copied.
const outcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed"), generation: sequence, inboundSequence: sequence,
    nativeThreadId: id.optional(), nativeTurnId: id.optional(), speedStatus: z.enum(["applied", "targetUnavailable"]).optional() }),
  z.strictObject({ status: z.literal("failed"), generation: sequence,
    failure: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("delivery"), code: id, delivery: z.enum(["not_sent", "sent_outcome_unknown"]) }),
      z.strictObject({ kind: z.literal("remote"), code: z.number().int(),
        rejectionReason: z.enum(["no_active_turn", "expected_turn_mismatch"]).optional(), speedNotEnabled: z.literal(true).optional() }),
    ]) }),
]);
export type CodexCriticalReceiptOutcome = z.infer<typeof outcomeSchema>;
export type CodexRuntimeReceipt = Readonly<{
  operationId: string;
  method: z.infer<typeof methodSchema>;
  requestFingerprint: string;
  correlation: CodexRuntimeReceiptCorrelation;
  state: "reserved" | "recorded" | "reconciled";
  outcome: CodexCriticalReceiptOutcome | null;
}>;
export type CodexRuntimeReceiptReservation = Readonly<{
  operationId: string; method: string; requestFingerprint: string;
  correlation: CodexRuntimeReceiptCorrelation;
  nativeGeneration?: number;
}>;
export type CodexRuntimeReceiptObservation = Readonly<{
  status: "pending" | "completed" | "failed";
  operationId: string; method: string;
  receipt?: Readonly<{ result: unknown; generation: number; inboundSequence: number }>;
  failure?: Readonly<{ kind: "delivery" | "remote"; code: string | number; generation: number;
    delivery?: "not_sent" | "sent_outcome_unknown";
    rejectionReason?: "no_active_turn" | "expected_turn_mismatch"; speedNotEnabled?: true }>;
}>;

export interface CodexRuntimeReceiptSink {
  confirmTimedOutSteer?(authority: CodexRuntimeReceiptAuthority, threadId: string, operationId: string, nativeGeneration: number): boolean;
  reserve(authority: CodexRuntimeReceiptAuthority, input: CodexRuntimeReceiptReservation): CodexRuntimeReceipt;
  recordOutcome(authority: CodexRuntimeReceiptAuthority, outcome: CodexRuntimeReceiptObservation): "recorded" | "untracked";
  releaseRejected(authority: CodexRuntimeReceiptAuthority, operationId: string): boolean;
  compactRetiredRuntime(authority: CodexRuntimeReceiptAuthority, proof: CodexRuntimeReceiptRetirementProof): number;
  pending(authority: CodexRuntimeReceiptAuthority): readonly CodexRuntimeReceipt[];
  reconcileRecordedApplicationState(authority: CodexRuntimeReceiptAuthority, archiveThreadId?: string): number;
  reconcileReleasedThread(scope: ProviderTransportScope, target: ReleasedThread, currentRuntimeId?: string): boolean;
}

const authoritySchema = z.strictObject({
  tenantId: id, principalId: id, executionEnvironmentId: id, backendInstanceId: id,
});
function scopeKey(input: ProviderTransportScope): string[] {
  const scope = authoritySchema.parse(input);
  return [scope.tenantId, scope.principalId, scope.executionEnvironmentId, scope.backendInstanceId];
}
function key(authority: CodexRuntimeReceiptAuthority): string[] {
  return [...scopeKey(authority.scope), id.parse(authority.runtimeId)];
}
const whereScope = `tenant_id = ? AND principal_id = ? AND execution_environment_id = ? AND backend_instance_id = ?`;
const where = `${whereScope} AND runtime_id = ?`;
// The application's proof slot is unique across every backend, environment and runtime.
const competingOperation = `SELECT 1 FROM codex_runtime_receipts AS contender
  WHERE contender.tenant_id = candidate.tenant_id AND contender.principal_id = candidate.principal_id
    AND contender.application_thread_id = candidate.application_thread_id
    AND contender.application_operation_id = candidate.application_operation_id
    AND (contender.execution_environment_id, contender.backend_instance_id, contender.runtime_id, contender.operation_id)
      != (candidate.execution_environment_id, candidate.backend_instance_id, candidate.runtime_id, candidate.operation_id)`;
const competingSubmission = `${competingOperation} AND contender.kind = candidate.kind`;
const columns = `operation_id AS operationId, method, request_fingerprint AS requestFingerprint,
  application_operation_id AS applicationOperationId, application_thread_id AS applicationThreadId,
  kind, native_generation AS nativeGeneration, state, outcome_json AS outcomeJson, outcome_fingerprint AS outcomeFingerprint`;
type Row = {
  nativeGeneration: number | null;
  operationId: string; method: CodexRuntimeReceipt["method"]; requestFingerprint: string;
  applicationOperationId: string; applicationThreadId: string; kind: CodexRuntimeReceiptCorrelation["kind"];
  state: CodexRuntimeReceipt["state"]; outcomeJson: string | null; outcomeFingerprint: string | null;
};
function receipt(row: Row): CodexRuntimeReceipt {
  return { operationId: row.operationId, method: row.method, requestFingerprint: row.requestFingerprint,
    correlation: { kind: row.kind, applicationOperationId: row.applicationOperationId,
      applicationThreadId: row.applicationThreadId }, state: row.state,
    outcome: row.outcomeJson === null ? null : outcomeSchema.parse(JSON.parse(row.outcomeJson)) };
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function timedOutSteer(outcome: CodexCriticalReceiptOutcome | null): boolean {
  return outcome?.status === "failed" && outcome.failure.kind === "delivery" &&
    outcome.failure.delivery === "sent_outcome_unknown" && outcome.failure.code === "codex_rpc_request_timeout";
}
function project(observation: CodexRuntimeReceiptObservation): CodexCriticalReceiptOutcome {
  if (observation.status === "failed") {
    const failure = observation.failure;
    if (!failure) throw new Error("codex_runtime_receipt_failure_missing");
    return outcomeSchema.parse({ status: "failed", generation: failure.generation,
      failure: failure.kind === "delivery"
        ? { kind: "delivery", code: failure.code, delivery: failure.delivery }
        : { kind: "remote", code: failure.code, ...(failure.rejectionReason ? { rejectionReason: failure.rejectionReason } : {}), ...(failure.speedNotEnabled ? { speedNotEnabled: true } : {}) } });
  }
  if (observation.status !== "completed" || !observation.receipt) {
    throw new Error("codex_runtime_receipt_outcome_unsettled");
  }
  const { result, generation, inboundSequence } = observation.receipt;
  switch (methodSchema.parse(observation.method)) {
    case "thread/start":
    case "thread/fork": {
      const parsed = z.object({ thread: z.object({ id }) }).parse(result);
      return outcomeSchema.parse({ status: "completed", generation, inboundSequence, nativeThreadId: parsed.thread.id });
    }
    case "turn/start": {
      const parsed = z.object({ turn: z.object({ id }) }).parse(result);
      return outcomeSchema.parse({ status: "completed", generation, inboundSequence, nativeTurnId: parsed.turn.id });
    }
    case "turn/settings/update": {
      const parsed = codexTurnSettingsUpdateMethod.decodeResult(result);
      return outcomeSchema.parse({ status: "completed", generation, inboundSequence, speedStatus: parsed.status });
    }
    case "turn/steer": {
      const parsed = z.object({ turnId: id }).parse(result);
      return outcomeSchema.parse({ status: "completed", generation, inboundSequence, nativeTurnId: parsed.turnId });
    }
  }
}

/** Durable application-side handoff. Settled proof moves to its authoritative
 * application operation; saturation never expires possibly applied work.
 * A runtime ID MUST name one enduring backend incarnation, not a reconnect.
 * Reconciliation's synchronous callback writes authoritative app state using the
 * same database transaction. A thrown callback rolls back both writes. */
export class CodexRuntimeReceiptStore implements CodexRuntimeReceiptSink {
  readonly #operations: ConversationOperationRepository;

  constructor(readonly database: Database.Database,
    readonly limits: Readonly<{ maximumRecords: number; maximumRecordsPerRuntime: number; maximumRetiredRuntimes?: number }> = {
      maximumRecords: 65_536, maximumRecordsPerRuntime: 4_096,
    }, readonly onSpeedChanged?: (scope: { tenantId: string; principalId: string }, threadId: string) => void) {
    this.#operations = new ConversationOperationRepository(database);
    for (const limit of Object.values(limits)) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("codex_runtime_receipt_limit_invalid");
    }
  }

  reserve(authority: CodexRuntimeReceiptAuthority, input: CodexRuntimeReceiptReservation): CodexRuntimeReceipt {
    const scope = key(authority);
    const operationId = id.parse(input.operationId);
    const method = methodSchema.parse(input.method);
    const correlation = correlationSchema.parse(input.correlation);
    const fingerprint = z.string().regex(/^[a-f0-9]{64}$/).parse(input.requestFingerprint);
    if (methodForKind[correlation.kind] !== method) throw new Error("codex_runtime_receipt_kind_mismatch");
    return this.database.transaction(() => {
      if (this.#retired(scope)) throw new Error("codex_runtime_receipt_incarnation_retired");
      // A reservation normally allows retry under its original wire ID. A
      // reset Steer must never be sent again, even on another incarnation.
      if (correlation.kind === "steer") {
        const linked = this.#steerLink(authority.scope, correlation.applicationThreadId, correlation.applicationOperationId);
        if (this.#operations.isSteerAbandoned(authority.scope, correlation.applicationThreadId, linked?.original ?? correlation.applicationOperationId)) {
          throw new Error("codex_runtime_steer_abandoned");
        }
      }
      const byId = this.#row(scope, operationId) ?? this.#applicationProofByOperation(authority, operationId);
      const existing = this.database.prepare(`SELECT ${columns} FROM codex_runtime_receipts WHERE ${where}
        AND application_operation_id = ? AND application_thread_id = ? AND kind = ?`)
        .get(...scope, correlation.applicationOperationId, correlation.applicationThreadId, correlation.kind) as Row | undefined;
      const row = byId ?? existing ?? this.#applicationProof(authority, correlation);
      if (row) {
        if (row.method !== method || row.requestFingerprint !== fingerprint || row.kind !== correlation.kind ||
          row.applicationOperationId !== correlation.applicationOperationId || row.applicationThreadId !== correlation.applicationThreadId ||
          (correlation.kind === "speed" && row.nativeGeneration !== input.nativeGeneration) ||
          (byId && existing && byId.operationId !== existing.operationId)) {
          throw new Error("codex_runtime_receipt_identity_conflict");
        }
        return receipt(row);
      }
      this.#compactApplicationReceipts(authority);
      const total = this.database.prepare(`SELECT (SELECT count(*) FROM codex_runtime_receipts)
        + (SELECT count(*) FROM codex_retired_runtime_receipt_fences) AS count`).get() as { count: number };
      const runtime = this.database.prepare(`SELECT count(*) AS count FROM codex_runtime_receipts WHERE ${where}`).get(...scope) as { count: number };
      if (total.count >= this.limits.maximumRecords || runtime.count >= this.limits.maximumRecordsPerRuntime) {
        throw new CodexRuntimeReceiptCapacityError();
      }
      this.database.prepare(`INSERT INTO codex_runtime_receipts
        (tenant_id, principal_id, execution_environment_id, backend_instance_id, runtime_id,
         operation_id, application_operation_id, application_thread_id, kind, method, request_fingerprint, native_generation, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved')`)
        .run(...scope, operationId, correlation.applicationOperationId, correlation.applicationThreadId,
          correlation.kind, method, fingerprint, input.nativeGeneration ?? null);
      if (correlation.kind === "speed") {
        const generation = sequence.parse(input.nativeGeneration);
        const linked = this.database.prepare(`UPDATE codex_speed_publications SET runtime_correlation_json = ?
          WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND mutation_id = ?
            AND phase = 'dispatching' AND runtime_correlation_json IS NULL`).run(JSON.stringify({
              executionEnvironmentId: authority.scope.executionEnvironmentId, backendInstanceId: authority.scope.backendInstanceId,
              runtimeId: authority.runtimeId, operationId, generation }), authority.scope.tenantId, authority.scope.principalId,
              correlation.applicationThreadId, correlation.applicationOperationId);
        if (linked.changes !== 1) throw new Error("codex_speed_runtime_owner_missing");
      }
      return receipt(this.#row(scope, operationId)!);
    }).immediate();
  }

  recordOutcome(authority: CodexRuntimeReceiptAuthority, observation: CodexRuntimeReceiptObservation): "recorded" | "untracked" {
    const scope = key(authority);
    const operationId = id.parse(observation.operationId);
    return this.database.transaction(() => {
      const row = this.#row(scope, operationId) ?? this.#applicationProofByOperation(authority, operationId);
      if (!row) {
        if (methodSchema.safeParse(observation.method).success) {
          throw new Error("codex_runtime_receipt_not_found");
        }
        return "untracked";
      }
      if (row.method !== observation.method) throw new Error("codex_runtime_receipt_method_mismatch");
      const json = JSON.stringify(project(observation));
      if (Buffer.byteLength(json) > 4096) throw new Error("codex_runtime_receipt_outcome_too_large");
      const fingerprint = digest(json);
      if (row.state !== "reserved") {
        if (row.outcomeFingerprint !== fingerprint) throw new Error("codex_runtime_receipt_outcome_conflict");
        return "recorded";
      }
      this.database.prepare(`UPDATE codex_runtime_receipts SET state = 'recorded', outcome_json = ?,
        outcome_fingerprint = ? WHERE ${where} AND operation_id = ?`).run(json, fingerprint, ...scope, operationId);
      if (row.kind === "speed") this.#refineSpeed(authority, { ...row, state: "recorded", outcomeJson: json, outcomeFingerprint: fingerprint });
      return "recorded";
    }).immediate();
  }

  hasPendingForThread(scope: Pick<ProviderTransportScope, "tenantId" | "principalId">, threadId: string,
    release?: object): boolean {
    const pending = `tenant_id = ? AND principal_id = ? AND application_thread_id = ? AND state != 'reconciled'`;
    const args = [scope.tenantId, scope.principalId, threadId];
    // Leave every reservation intact for late outcomes and ordinary recovery.
    // Only this Archive can disregard an unambiguous, explicitly reset Steer.
    return this.database.transaction(() => {
      if (!this.database.prepare(`SELECT 1 FROM codex_runtime_receipts WHERE ${pending} LIMIT 1`).get(...args)) return false;
      if (!(release instanceof CodexRegisteredArchiveRelease) || !release.isCurrent() ||
          release.scope.tenantId !== scope.tenantId || release.scope.principalId !== scope.principalId ||
          release.target.applicationThreadId !== threadId || !this.#matchesBinding(release.scope, release.target)) return true;
      const rows = this.database.prepare(`SELECT application_operation_id AS operationId,
          (execution_environment_id = ? AND backend_instance_id = ? AND runtime_id != ?
            AND kind = 'steer' AND method = 'turn/steer' AND state = 'reserved'
            AND outcome_json IS NULL AND outcome_fingerprint IS NULL
            AND NOT EXISTS (${competingOperation})) AS eligible
        FROM codex_runtime_receipts AS candidate WHERE ${pending}`)
        .iterate(release.scope.executionEnvironmentId, release.scope.backendInstanceId, release.runtimeId, ...args) as
          Iterable<{ operationId: string; eligible: number }>;
      for (const row of rows) {
        if (!row.eligible) return true;
        const original = this.#steerLink(release.scope, threadId, row.operationId)?.original ?? row.operationId;
        if (!this.#operations.isUnacceptedResetSteer(scope, threadId, original)) return true;
      }
      return false;
    })();
  }

  pending(authority: CodexRuntimeReceiptAuthority, threadId?: string): readonly CodexRuntimeReceipt[] {
    return this.#pendingRows(authority, threadId).map(receipt);
  }

  /** A late native success, a still-pending host request, or conflicting proof
   * all override an earlier timeout at the client. Never release the old ID. */
  confirmTimedOutSteer(authority: CodexRuntimeReceiptAuthority, threadId: string, operationId: string, nativeGeneration: number): boolean {
    const row = this.database.prepare(`SELECT ${columns} FROM codex_runtime_receipts AS candidate WHERE ${where}
      AND application_thread_id = ? AND application_operation_id = ? AND kind = 'steer' AND method = 'turn/steer'
      AND native_generation = ? AND state = 'recorded' AND NOT EXISTS (${competingOperation})
      AND NOT EXISTS (SELECT 1 FROM submission_completion_observations AS accepted
        WHERE accepted.tenant_id = candidate.tenant_id AND accepted.owner_principal_id = candidate.principal_id
          AND accepted.application_thread_id = candidate.application_thread_id
          AND accepted.operation_id = candidate.application_operation_id)`)
      .get(...key(authority), id.parse(threadId), id.parse(operationId), sequence.parse(nativeGeneration)) as Row | undefined;
    if (!row?.outcomeJson || digest(row.outcomeJson) !== row.outcomeFingerprint) return false;
    const outcome = receipt(row).outcome;
    return outcome?.generation === nativeGeneration && timedOutSteer(outcome);
  }

  #pendingRows(authority: CodexRuntimeReceiptAuthority, threadId?: string): Row[] {
    const target = threadId === undefined ? [] : [id.parse(threadId)];
    return this.database.prepare(`SELECT ${columns} FROM codex_runtime_receipts WHERE ${where}
      ${target.length ? "AND application_thread_id = ?" : ""} AND state != 'reconciled' ORDER BY operation_id`)
      .all(...key(authority), ...target) as Row[];
  }

  #binding(scope: ProviderTransportScope, threadId: string): Pick<ReleasedThread, "nativeThreadId" | "connectionProfileId"> | undefined {
    return this.database.prepare(`SELECT binding.backend_conversation_id AS nativeThreadId,
        binding.connection_profile_id AS connectionProfileId
      FROM conversation_bindings AS binding JOIN application_threads AS thread
        ON thread.tenant_id = binding.tenant_id AND thread.owner_principal_id = binding.owner_principal_id
        AND thread.id = binding.application_thread_id AND thread.backing_state = 'bound'
        AND thread.backend_instance_id = binding.backend_instance_id
        AND thread.environment_id = binding.execution_environment_id
        AND thread.connection_profile_id = binding.connection_profile_id
      WHERE binding.tenant_id = ? AND binding.owner_principal_id = ? AND binding.execution_environment_id = ?
        AND binding.backend_instance_id = ? AND binding.application_thread_id = ?`)
      .get(...scopeKey(scope), id.parse(threadId)) as Pick<ReleasedThread, "nativeThreadId" | "connectionProfileId"> | undefined;
  }

  #matchesBinding(scope: ProviderTransportScope, target: ReleasedThread): boolean {
    const binding = this.#binding(scope, target.applicationThreadId);
    return binding?.nativeThreadId === target.nativeThreadId && binding.connectionProfileId === target.connectionProfileId;
  }

  /** A released native inspection applies to precisely this binding. Historical
   * starts and steers are settled locally under their own runtime IDs.
   * The coordinator still checks for any remaining durable work before committing Archive. */
  reconcileReleasedThread(scope: ProviderTransportScope, target: ReleasedThread, currentRuntimeId?: string): boolean {
    return this.database.transaction(() => {
      if (!this.#matchesBinding(scope, target)) return false;
      if (currentRuntimeId !== undefined) {
        this.reconcileRecordedApplicationState({ scope, runtimeId: currentRuntimeId }, target.applicationThreadId);
      }
      const rows = this.database.prepare(`SELECT ${columns}, runtime_id AS runtimeId FROM codex_runtime_receipts
        WHERE ${whereScope} AND application_thread_id = ? AND state = 'recorded'
          AND ((kind = 'start' AND method = 'turn/start') OR (kind = 'steer' AND method = 'turn/steer'))
          AND runtime_id IS NOT ?`)
        .all(...scopeKey(scope), target.applicationThreadId, currentRuntimeId ?? null) as (Row & { runtimeId: string })[];
      for (const { runtimeId, ...row } of rows) this.#transferApplicationProof({ scope, runtimeId }, row);
      return true;
    }).immediate();
  }

  /** Observe committed application acceptance. A linked Steer can be confirmed
   * by either of its exact correlations, without releasing either native ID. */
  reconcileRecordedApplicationState(authority: CodexRuntimeReceiptAuthority, archiveThreadId?: string): number {
    return this.database.transaction(() => {
      let reconciled = 0;
      for (const row of this.#pendingRows(authority, archiveThreadId)) {
        if (row.state !== "recorded") continue;
        if (row.kind === "start" || row.kind === "steer") {
          if (this.#transferApplicationProof(authority, row)) reconciled++;
          continue;
        }
        if (row.kind === "speed") {
          if (!this.#refineSpeed(authority, row, archiveThreadId === undefined)) continue;
        } else {
          const { outcome } = receipt(row);
          if (outcome?.status !== "completed" || !outcome.nativeThreadId ||
              this.#binding(authority.scope, row.applicationThreadId)?.nativeThreadId !== outcome.nativeThreadId) continue;
        }
        this.reconcile(authority, row.operationId, () => {});
        reconciled++;
      }
      this.#compactApplicationReceipts(authority, archiveThreadId);
      return reconciled;
    }).immediate();
  }

  /** Call only with positive authoritative runtime-retirement evidence. Carrier
   * loss, main shutdown, and absent inventory are never retirement proof. Fence
   * installation and compaction are atomic; future admission stays forbidden. */
  compactRetiredRuntime(authority: CodexRuntimeReceiptAuthority, proof: CodexRuntimeReceiptRetirementProof): number {
    const scope = key(authority);
    const parsed = z.strictObject({ disposition: z.literal("confirmed_retired"), runtimeId: id,
      retirementOperationId: id, retiredAt: sequence }).parse(proof);
    if (parsed.runtimeId !== authority.runtimeId) throw new Error("codex_runtime_receipt_retirement_identity_mismatch");
    return this.database.transaction(() => {
      if (this.#retired(scope)) return 0;
      if (this.pending(authority).length !== 0) throw new Error("codex_runtime_receipt_retirement_unreconciled");
      const fences = this.database.prepare("SELECT count(*) AS count FROM codex_retired_runtime_receipt_fences").get() as { count: number };
      if (fences.count >= (this.limits.maximumRetiredRuntimes ?? 4_096)) {
        throw new Error("codex_runtime_receipt_retirement_capacity_exhausted");
      }
      // Older builds could leave a reconciled submission in the ledger. Its
      // identity still matters if an outstanding row claims the same proof.
      const removed = this.database.prepare(`DELETE FROM codex_runtime_receipts AS candidate WHERE ${where}
        AND (kind NOT IN ('start', 'steer') OR NOT EXISTS (${competingSubmission} AND contender.state != 'reconciled'))`)
        .run(...scope).changes;
      const total = this.database.prepare("SELECT count(*) AS count FROM codex_runtime_receipts").get() as { count: number };
      if (total.count + fences.count >= this.limits.maximumRecords) throw new Error("codex_runtime_receipt_capacity_exhausted");
      this.database.prepare(`INSERT INTO codex_retired_runtime_receipt_fences
        (tenant_id, principal_id, execution_environment_id, backend_instance_id, runtime_id, retirement_operation_id, retired_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(...scope, parsed.retirementOperationId, parsed.retiredAt);
      return removed;
    }).immediate();
  }

  reconcile(authority: CodexRuntimeReceiptAuthority, operationId: string,
    commit: (value: CodexRuntimeReceipt & { outcome: CodexCriticalReceiptOutcome }) => void): "committed" | "already_reconciled" {
    const scope = key(authority);
    id.parse(operationId);
    return this.database.transaction(() => {
      const row = this.#row(scope, operationId) ?? this.#applicationProofByOperation(authority, operationId);
      if (!row) throw new Error("codex_runtime_receipt_not_found");
      if (row.state === "reconciled") return "already_reconciled";
      const value = receipt(row);
      if (!value.outcome) throw new Error("codex_runtime_receipt_outcome_unsettled");
      const result: unknown = commit({ ...value, outcome: value.outcome });
      if (result && typeof result === "object" && "then" in result) {
        throw new Error("codex_runtime_receipt_commit_must_be_synchronous");
      }
      this.database.prepare(`UPDATE codex_runtime_receipts SET state = 'reconciled', outcome_json = NULL
        WHERE ${where} AND operation_id = ?`).run(...scope, operationId);
      return "committed";
    }).immediate();
  }

  /** Release only after the caller handles a proved rejection: unsent delivery,
   * native overload (-32001), or an exact stale-steer rejection. A timeout or
   * other uncertain outcome must continue to block another send. */
  releaseRejected(authority: CodexRuntimeReceiptAuthority, operationId: string): boolean {
    const scope = key(authority);
    id.parse(operationId);
    return this.database.transaction(() => {
      const row = this.#row(scope, operationId);
      if (!row) return false;
      const value = receipt(row);
      if (value.state !== "recorded" || value.outcome?.status !== "failed" ||
        (value.outcome.failure.kind === "delivery"
          ? value.outcome.failure.delivery !== "not_sent"
          : value.outcome.failure.code !== -32001 &&
            (value.method !== "turn/steer" || value.outcome.failure.code !== -32600 || !value.outcome.failure.rejectionReason))) {
        throw new Error("codex_runtime_receipt_rejection_unconfirmed");
      }
      this.database.prepare(`DELETE FROM codex_runtime_receipts WHERE ${where} AND operation_id = ?`).run(...scope, operationId);
      return true;
    }).immediate();
  }

  #refineSpeed(authority: CodexRuntimeReceiptAuthority, row: Row, publish = true): boolean {
    if (row.kind !== "speed" || !row.outcomeJson) return false;
    const value = outcomeSchema.parse(JSON.parse(row.outcomeJson));
    const stored = this.database.prepare(`SELECT runtime_correlation_json AS correlation FROM codex_speed_publications
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND mutation_id = ?`)
      .get(authority.scope.tenantId, authority.scope.principalId, row.applicationThreadId, row.applicationOperationId) as { correlation: string | null } | undefined;
    if (!stored?.correlation) return false;
    const expected = JSON.stringify({ executionEnvironmentId: authority.scope.executionEnvironmentId,
      backendInstanceId: authority.scope.backendInstanceId, runtimeId: authority.runtimeId,
      operationId: row.operationId, generation: row.nativeGeneration });
    if (stored.correlation !== expected || value.generation !== row.nativeGeneration) return false;
    const publications = new CodexSpeedPublicationRepository(this.database);
    const scope = { tenantId: authority.scope.tenantId, principalId: authority.scope.principalId };
    const child = publications.find(scope, row.applicationOperationId);
    if (!child) return false;
    if (child.phase === "settled") return true;
    const previous = child.result.currentRun;
    if (!("target" in previous)) return false;
    const attempt = { target: previous.target, selection: previous.selection };
    const changed = () => {
      if (publish) queueMicrotask(() => { try { this.onSpeedChanged?.(scope, row.applicationThreadId); } catch { /* Durable receipt remains authoritative if publication fails. */ } });
    };
    if (value.status === "completed" && value.speedStatus) {
      publications.refineRemote(scope, row.applicationOperationId, {
        status: value.speedStatus === "applied" ? "published" : "target_finished", ...attempt });
      changed();
      return true;
    }
    if (value.status === "failed" && value.failure.kind === "remote") {
      publications.refineRemote(scope, row.applicationOperationId, {
        status: "rejected", reason: value.failure.speedNotEnabled ? "not_enabled" : "provider_rejected", message: { text: "Codex rejected the requested Speed change." }, ...attempt });
      changed();
      return true;
    }
    if (value.status === "failed" && value.failure.kind === "delivery" && value.failure.delivery === "not_sent") {
      publications.refineRemote(scope, row.applicationOperationId, { status: "not_attempted", reason: "connection_changed", ...attempt });
      changed();
      return true;
    }
    if (value.status === "failed" && value.failure.kind === "delivery") {
      // A host-native timeout is a final unknown outcome, distinct from loss of
      // the carrier while the host still retains a pending/successful result.
      if (child.phase !== "uncertain") {
        publications.refineRemote(scope, row.applicationOperationId, { status: "uncertain", reason: "response_lost", ...attempt });
        changed();
      }
      return true;
    }
    return false;
  }

  #steerLink(scope: ProviderTransportScope, threadId: string, operationId: string) {
    const rows = this.database.prepare(`SELECT steer_original_operation_id AS original, steer_resend_id AS resend,
        state, backend_correlation AS winner FROM queued_inputs
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND (steer_original_operation_id = ? OR steer_resend_id = ?)`)
      .all(scope.tenantId, scope.principalId, threadId, operationId, operationId) as
        { original: string; resend: string | null; state: string; winner: string | null }[];
    if (rows.length > 1) throw new Error("codex_runtime_receipt_identity_conflict");
    return rows[0];
  }

  #applicationProof(authority: CodexRuntimeReceiptAuthority, correlation: CodexRuntimeReceiptCorrelation): Row | undefined {
    const creation = correlation.kind === "create" || correlation.kind === "fork";
    const table = correlation.kind === "speed" ? "codex_speed_publications" : creation ? "conversation_creation_attempts" : "submission_completion_observations";
    const operation = creation || correlation.kind === "speed" ? "mutation_id" : "operation_id";
    const result = this.database.prepare(`SELECT json_extract(codex_runtime_receipts_json, ?) AS proof
      FROM ${table} WHERE tenant_id = ? AND owner_principal_id = ?
        AND application_thread_id = ? AND ${operation} = ?`)
      .get(`$.${correlation.kind}`, authority.scope.tenantId, authority.scope.principalId,
        correlation.applicationThreadId, correlation.applicationOperationId) as { proof: string | null } | undefined;
    if (correlation.kind !== "steer" || result?.proof) return this.#decodeProof(authority, result?.proof);
    const resend = this.database.prepare(`SELECT json_extract(codex_runtime_receipts_json, '$.steerResend') AS proof
      FROM submission_completion_observations WHERE tenant_id = ? AND owner_principal_id = ?
        AND application_thread_id = ? AND json_extract(codex_runtime_receipts_json, '$.steerResend.applicationOperationId') = ?`)
      .get(authority.scope.tenantId, authority.scope.principalId, correlation.applicationThreadId,
        correlation.applicationOperationId) as { proof: string } | undefined;
    return this.#decodeProof(authority, resend?.proof);
  }

  #applicationProofByOperation(authority: CodexRuntimeReceiptAuthority, operationId: string): Row | undefined {
    for (const kind of ["create", "fork", "start", "steer", "steerResend", "speed"] as const) {
      const table = kind === "speed" ? "codex_speed_publications" : kind === "create" || kind === "fork" ? "conversation_creation_attempts" : "submission_completion_observations";
      const results = this.database.prepare(`SELECT json_extract(codex_runtime_receipts_json, '$.${kind}') AS proof
        FROM ${table} WHERE tenant_id = ? AND owner_principal_id = ?
          AND json_extract(codex_runtime_receipts_json, '$.${kind}.operationId') = ?`)
        .all(authority.scope.tenantId, authority.scope.principalId, operationId) as { proof: string }[];
      for (const result of results) {
        const row = this.#decodeProof(authority, result.proof);
        if (row) return row;
      }
    }
    return undefined;
  }

  #decodeProof(authority: CodexRuntimeReceiptAuthority, json: string | null | undefined): Row | undefined {
    if (!json) return undefined;
    const proof = JSON.parse(json) as Row & { executionEnvironmentId: string; backendInstanceId: string; runtimeId: string };
    if (proof.executionEnvironmentId !== authority.scope.executionEnvironmentId ||
      proof.backendInstanceId !== authority.scope.backendInstanceId || proof.runtimeId !== authority.runtimeId) return undefined;
    return proof;
  }

  /** Move only settled dedup evidence onto its existing final application
   * operation, in the same transaction as removing the transport ledger row.
   * Unresolved rows and rows without an authoritative application owner stay. */
  #compactApplicationReceipts(authority: CodexRuntimeReceiptAuthority, threadId?: string): void {
    const target = threadId === undefined ? [] : [id.parse(threadId)];
    const rows = this.database.prepare(`SELECT ${columns} FROM codex_runtime_receipts WHERE ${where}
      ${target.length ? "AND application_thread_id = ?" : ""} AND state = 'reconciled'`)
      .all(...key(authority), ...target) as Row[];
    for (const row of rows) this.#transferApplicationProof(authority, row);
  }

  /** A lost native reply cannot become a positive receipt. Its queue owner can
   * finish without an acceptance observation, or under a different Queue ID
   * after manual promotion. Keep the wire fingerprint in either case. */
  #closedSteerTimeout(scope: ProviderTransportScope, threadId: string, original: string, abandoned: boolean): boolean {
    if (abandoned) return this.#operations.isUnacceptedResetSteer(scope, threadId, original);
    return this.database.prepare(`SELECT 1 FROM queued_inputs AS q
      LEFT JOIN mutation_receipts AS m
        ON m.tenant_id = q.tenant_id AND m.principal_id = q.owner_principal_id AND m.thread_id = q.application_thread_id
          AND m.mutation_id = q.steer_original_operation_id AND m.operation_kind = 'conversation_steer'
      WHERE q.tenant_id = ? AND q.owner_principal_id = ? AND q.application_thread_id = ?
        AND q.steer_original_operation_id = ?
        AND (m.result_code = 'failed_unknown' OR (m.mutation_id IS NULL AND
          (q.failure_reason = 'not_sent' OR (q.resolved_delivery_mode = 'queue' AND q.steer_queue_allowed = 0))))
        AND ((q.accepted_at IS NULL AND q.backend_correlation IS NULL AND
            (q.state = 'cancelled' OR (q.state = 'failed' AND q.failure_acknowledged_at IS NOT NULL)))
          OR (q.state = 'accepted' AND q.resolved_delivery_mode = 'queue'
            AND q.mutation_id <> q.steer_original_operation_id AND q.backend_correlation = q.mutation_id
            AND EXISTS (SELECT 1 FROM submission_completion_observations AS accepted
              WHERE accepted.tenant_id = q.tenant_id AND accepted.owner_principal_id = q.owner_principal_id
                AND accepted.application_thread_id = q.application_thread_id
                AND accepted.operation_id = q.mutation_id AND accepted.backend_correlation = q.mutation_id)))
        AND NOT EXISTS (SELECT 1 FROM submission_completion_observations AS observed
          WHERE observed.tenant_id = q.tenant_id AND observed.owner_principal_id = q.owner_principal_id
            AND observed.application_thread_id = q.application_thread_id
            AND (observed.operation_id IN (q.steer_original_operation_id, q.steer_resend_id)
              OR observed.backend_correlation IN (q.steer_original_operation_id, q.steer_resend_id)
              OR (q.state <> 'accepted' AND q.mutation_id IN (observed.operation_id, observed.backend_correlation))))`)
      .get(scope.tenantId, scope.principalId, threadId, original) !== undefined;
  }

  /** The caller holds an immediate transaction. A submission can consume its
   * single application proof slot only when its own claim is unambiguous. */
  #transferApplicationProof(authority: CodexRuntimeReceiptAuthority, row: Row): boolean {
    const { tenantId, principalId, executionEnvironmentId, backendInstanceId } = authority.scope;
    const ledgerKey = [...key(authority), row.operationId];
    // A timed-out Steer and its one linked attempt have distinct native
    // identities. Preserve both proofs on the one confirmed application input.
    const link = row.kind === "steer" ? this.#steerLink(authority.scope, row.applicationThreadId, row.applicationOperationId) : undefined;
    const applicationId = link?.original ?? row.applicationOperationId;
    const slot = link?.resend === row.applicationOperationId ? "steerResend" : row.kind;
    if (row.kind === "start" || row.kind === "steer") {
      if (row.method !== methodForKind[row.kind]) return false;
      const abandoned = row.kind === "steer" && this.#operations.isSteerAbandoned(authority.scope, row.applicationThreadId, applicationId);
      let timeout = false;
      if (row.state === "recorded") {
        if (!row.outcomeJson || digest(row.outcomeJson) !== row.outcomeFingerprint) return false;
        const outcome = outcomeSchema.safeParse(JSON.parse(row.outcomeJson));
        if (!outcome.success) return false;
        timeout = row.kind === "steer" && timedOutSteer(outcome.data) && row.nativeGeneration === outcome.data.generation;
        if (!timeout && !(outcome.data.status === "completed" && outcome.data.nativeTurnId)) return false;
      }
      if (!this.#binding(authority.scope, row.applicationThreadId)) return false;
      const competitor = this.database.prepare(`SELECT 1 FROM codex_runtime_receipts AS candidate
        WHERE ${where} AND operation_id = ? AND EXISTS (${competingSubmission})`).get(...ledgerKey);
      if (competitor) return false;
      if (timeout && this.#closedSteerTimeout(authority.scope, row.applicationThreadId, applicationId, abandoned)) {
        return this.reconcile(authority, row.operationId, () => {}) === "committed";
      }
      // Neither a native success nor a conflicting observation can override reset.
      if (abandoned || (link && (link.state !== "accepted" || link.winner === null ||
          (link.winner !== link.original && link.winner !== link.resend)))) return false;
    }
    const creation = row.kind === "create" || row.kind === "fork";
    const table = row.kind === "speed" ? "codex_speed_publications" : creation ? "conversation_creation_attempts" : "submission_completion_observations";
    const operation = creation || row.kind === "speed" ? "mutation_id" : "operation_id";
    const accepted = row.kind === "speed" ? "phase = 'settled'" : creation ? "phase = 'bound' AND execution_environment_id = ? AND backend_instance_id = ?" : "backend_correlation = ?";
    const acceptance = row.kind === "speed" ? [] : creation ? [executionEnvironmentId, backendInstanceId] : [link?.winner ?? row.applicationOperationId];
    const predicate = `tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ? AND ${operation} = ? AND ${accepted}`;
    const args = [tenantId, principalId, row.applicationThreadId, applicationId, ...acceptance];
    const owner = this.database.prepare(`SELECT codex_runtime_receipts_json AS proofs FROM ${table} WHERE ${predicate}`)
      .get(...args) as { proofs: string } | undefined;
    if (!owner) return false;
    const proofs = JSON.parse(owner.proofs) as Record<string, unknown>;
    const proof = { ...row, state: "reconciled", outcomeJson: null, executionEnvironmentId, backendInstanceId, runtimeId: authority.runtimeId };
    if (Object.hasOwn(proofs, slot)) {
      if (!isDeepStrictEqual(proofs[slot], proof)) return false;
    } else {
      proofs[slot] = proof;
      const updated = this.database.prepare(`UPDATE ${table} SET codex_runtime_receipts_json = ? WHERE ${predicate}`)
        .run(JSON.stringify(proofs), ...args);
      if (updated.changes !== 1) throw new Error("codex_runtime_receipt_proof_write_failed");
    }
    const removed = this.database.prepare(`DELETE FROM codex_runtime_receipts WHERE ${where} AND operation_id = ? AND state = ?`)
      .run(...ledgerKey, row.state);
    if (removed.changes !== 1) throw new Error("codex_runtime_receipt_proof_transfer_failed");
    return true;
  }

  #row(scope: readonly string[], operationId: string): Row | undefined {
    return this.database.prepare(`SELECT ${columns} FROM codex_runtime_receipts WHERE ${where} AND operation_id = ?`)
      .get(...scope, operationId) as Row | undefined;
  }

  #retired(scope: readonly string[]): boolean {
    return !!this.database.prepare(`SELECT 1 FROM codex_retired_runtime_receipt_fences WHERE ${where}`).get(...scope);
  }
}
