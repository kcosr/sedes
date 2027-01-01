import { randomUUID } from "node:crypto";
import { prepareCached } from "../prepared-statements.js";
import type Database from "better-sqlite3";
import { classifiedAssistantResultSchema } from "../../../shared/protocol/completion-result.js";
import {
  boundedDisplayTextSchema,
  boundedTextSchema,
  type BoundedDisplayText,
  type BoundedText,
} from "../../../shared/protocol/payload.js";
import { boundText } from "../../conversations/payload-policy.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";

export const MAXIMUM_REGISTERED_COMPLETION_CALLBACKS_PER_THREAD = 100;

export type ThreadCompletionCallbackState =
  "registered" | "materialized" | "cancelled";

export type ThreadCompletionCallbackRecord = {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly id: string;
  readonly callerThreadId: string;
  readonly targetThreadId: string;
  readonly targetOperationId: string;
  readonly state: ThreadCompletionCallbackState;
  readonly registeredAt: number;
  readonly materializedAt: number | null;
  readonly cancelledAt: number | null;
  readonly cancellationReason: string | null;
  readonly cancellationMutationId: string | null;
  readonly completionIdentity: string | null;
  readonly sourceThreadLabel: BoundedDisplayText | null;
};

export type ReadyThreadCompletionCallback = {
  readonly callback: ThreadCompletionCallbackRecord;
  readonly applicationTurnId: string;
  readonly outcome: "completed" | "interrupted" | "failed";
  readonly result: BoundedText;
  readonly completionIdentity: string;
  readonly completionObservedAt: number;
};

type CallbackRow = Omit<ThreadCompletionCallbackRecord, "sourceThreadLabel"> & {
  readonly sourceThreadLabelJson: string | null;
};

type MaterializedReport = {
  readonly labelJson: string;
  readonly queuedInputId: string;
  readonly parentId: string | null;
  readonly originalCallbackId: string;
  readonly sourceThreadId: string;
  readonly siblingResultJson: string;
  readonly siblingClassifiedJson: string | null;
  readonly state: ThreadCompletionCallbackState;
  readonly ownDelivery: number;
  readonly outcome: ReadyThreadCompletionCallback["outcome"];
  readonly resultJson: string;
  readonly classifiedJson: string | null;
};

const CALLBACK_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const columns = `
  callback.tenant_id AS tenantId,
  callback.owner_principal_id AS ownerPrincipalId,
  callback.id,
  callback.caller_thread_id AS callerThreadId,
  callback.target_thread_id AS targetThreadId,
  callback.target_operation_id AS targetOperationId,
  callback.state,
  callback.registered_at AS registeredAt,
  callback.materialized_at AS materializedAt,
  callback.cancelled_at AS cancelledAt,
  callback.cancellation_reason AS cancellationReason,
  callback.cancellation_mutation_id AS cancellationMutationId,
  callback.completion_identity AS completionIdentity,
  callback.source_thread_label_json AS sourceThreadLabelJson
`;

const readyCallbacks = `
  FROM thread_completion_callbacks AS callback
  JOIN submission_completion_observations AS completion
    ON completion.tenant_id = callback.tenant_id
    AND completion.owner_principal_id = callback.owner_principal_id
    AND completion.application_thread_id = callback.target_thread_id
    AND completion.operation_id = callback.target_operation_id
  WHERE callback.tenant_id = ? AND callback.owner_principal_id = ?
    AND callback.state = 'registered'
    AND completion.application_turn_id IS NOT NULL
    AND completion.completion_outcome IS NOT NULL
    AND completion.assistant_result_json IS NOT NULL
    AND completion.last_completion_identity IS NOT NULL
    AND completion.completion_observed_at IS NOT NULL
`;
const readyOrder = "ORDER BY completion.completion_observed_at, callback.registered_at, callback.id";

function parseJson<T>(
  value: string,
  schema: { readonly parse: (candidate: unknown) => T },
  diagnostic: string,
): T {
  try {
    return schema.parse(JSON.parse(value) as unknown);
  } catch (error) {
    throw new DomainError("conflict", diagnostic, false, { cause: error });
  }
}

function present(row: CallbackRow): ThreadCompletionCallbackRecord {
  return Object.freeze({
    ...row,
    sourceThreadLabel:
      row.sourceThreadLabelJson === null
        ? null
        : parseJson(
            row.sourceThreadLabelJson,
            boundedDisplayTextSchema,
            "The stored completion callback source label is invalid.",
          ),
  });
}

function callbackResult(resultJson: string, classifiedJson: string | null): BoundedText {
  if (classifiedJson !== null) {
    const sections = parseJson(classifiedJson, classifiedAssistantResultSchema,
      "The stored completion callback result classification is invalid.");
    for (const section of [sections.final, sections.unclassified]) {
      if (section?.text.trim()) return section;
    }
  }
  return parseJson(resultJson, boundedTextSchema, "The stored completion callback result is invalid.");
}

/** The exact message admitted to the caller, also used to compare reopened turn results. */
export function completionCallbackText(
  sourceThreadId: string,
  label: BoundedDisplayText,
  outcome: ReadyThreadCompletionCallback["outcome"],
  result: BoundedText,
): string {
  const body = result.text.trim() || "No assistant text was produced.";
  return boundText(`Agent result from ${label.text} [sourceThreadId=${sourceThreadId}] (${outcome}):\n\n${body}`).text;
}

function assertTimestamp(value: number, description: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DomainError("conflict", `${description} is invalid.`);
  }
}

export class ThreadCompletionCallbackRepository {
  constructor(readonly database: Database.Database) {}

  register(
    scope: RequestScope,
    input: {
      readonly id?: string;
      readonly callerThreadId: string;
      readonly targetThreadId: string;
      readonly targetOperationId: string;
      readonly registeredAt: number;
    },
  ): {
    readonly callback: ThreadCompletionCallbackRecord;
    readonly replayed: boolean;
  } {
    assertTimestamp(input.registeredAt, "The callback registration timestamp");
    if (input.callerThreadId === input.targetThreadId) {
      throw new DomainError(
        "invalid_transition",
        "A thread cannot register a completion callback to itself.",
      );
    }
    if (
      input.targetOperationId.length < 1 ||
      input.targetOperationId.length > 200
    ) {
      throw new DomainError(
        "conflict",
        "The target operation identifier is invalid.",
      );
    }
    return this.database.transaction(() => {
      const replay = this.findForTargetOperation(
        scope,
        input.targetThreadId,
        input.targetOperationId,
      );
      if (replay) {
        if (replay.callerThreadId !== input.callerThreadId) {
          throw new DomainError(
            "conflict",
            "The target operation already has a different completion callback.",
          );
        }
        if (input.id !== undefined && replay.id !== input.id) {
          throw new DomainError(
            "conflict",
            "The callback identifier does not match its durable registration.",
          );
        }
        return { callback: replay, replayed: true };
      }
      for (const threadId of [input.callerThreadId, input.targetThreadId]) {
        const thread = prepareCached(this.database,
            `
              SELECT 1 FROM application_threads
              WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
            `,
          )
          .get(scope.tenantId, scope.principalId, threadId);
        if (!thread) {
          throw new DomainError(
            "not_found",
            "The callback thread was not found.",
          );
        }
      }
      const outstanding = prepareCached(this.database,
          `
            SELECT count(*) AS count
            FROM thread_completion_callbacks
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND caller_thread_id = ? AND state = 'registered'
          `,
        )
        .get(scope.tenantId, scope.principalId, input.callerThreadId) as {
        readonly count: number;
      };
      if (
        outstanding.count >= MAXIMUM_REGISTERED_COMPLETION_CALLBACKS_PER_THREAD
      ) {
        throw new DomainError(
          "conflict",
          "The calling thread has reached its outstanding completion callback limit.",
        );
      }
      const id = input.id ?? randomUUID();
      if (!CALLBACK_ID_PATTERN.test(id)) {
        throw new DomainError(
          "conflict",
          "The callback identifier is invalid.",
        );
      }
      prepareCached(this.database,
          `
            INSERT INTO thread_completion_callbacks(
              tenant_id, owner_principal_id, id, caller_thread_id,
              target_thread_id, target_operation_id, state, registered_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'registered', ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          id,
          input.callerThreadId,
          input.targetThreadId,
          input.targetOperationId,
          input.registeredAt,
        );
      return { callback: this.get(scope, id), replayed: false };
    })();
  }

  /** Select callers without loading every report body into the planning pass. */
  readyCallerHeads(scope: RequestScope): Map<string, string> {
    const rows = prepareCached(this.database, `
      SELECT callback.caller_thread_id AS callerThreadId, callback.id
      ${readyCallbacks} ${readyOrder}
    `).all(scope.tenantId, scope.principalId) as { callerThreadId: string; id: string }[];
    const heads = new Map<string, string>();
    for (const { callerThreadId, id } of rows) {
      if (!heads.has(callerThreadId)) heads.set(callerThreadId, id);
    }
    return heads;
  }

  listReadyForMaterialization(
    scope: RequestScope,
    callerThreadId?: string,
  ): ReadyThreadCompletionCallback[] {
    const rows = prepareCached(this.database,
        `
          SELECT ${columns},
            completion.application_turn_id AS applicationTurnId,
            completion.completion_outcome AS outcome,
            completion.assistant_result_json AS resultJson,
            completion.classified_result_json AS classifiedJson,
            completion.last_completion_identity AS readyCompletionIdentity,
            completion.completion_observed_at AS completionObservedAt
          ${readyCallbacks}
          ${callerThreadId === undefined ? "" : "AND callback.caller_thread_id = ?"}
          ${readyOrder}
        `,
      )
      .all(scope.tenantId, scope.principalId, ...(callerThreadId === undefined ? [] : [callerThreadId])) as Array<
      CallbackRow & {
        readonly applicationTurnId: string;
        readonly outcome: "completed" | "interrupted" | "failed";
        readonly resultJson: string;
        readonly classifiedJson: string | null;
        readonly readyCompletionIdentity: string;
        readonly completionObservedAt: number;
      }
    >;
    return rows.map((row) => ({
      callback: present(row),
      applicationTurnId: row.applicationTurnId,
      outcome: row.outcome,
      result: callbackResult(row.resultJson, row.classifiedJson),
      completionIdentity: row.readyCompletionIdentity,
      completionObservedAt: row.completionObservedAt,
    }));
  }

  /** Match the original report, even after a batch has taken over its delivery.
   * Materialization means queue admission and never proves provider consumption. */
  reuseTurnDelivery(scope: RequestScope, callerThreadId: string, callbackId: string,
    completionIdentity: string, now: number): string | undefined {
    const reports = this.database.prepare(`
      SELECT delivered.source_thread_label_json AS labelJson, queued.id AS queuedInputId, delivered.target_thread_id AS sourceThreadId,
        sibling.assistant_result_json AS siblingResultJson, sibling.classified_result_json AS siblingClassifiedJson,
        queued.combined_into_id AS parentId, delivered.id AS originalCallbackId,
        candidate.state, delivered.id = candidate.id AS ownDelivery, consumed.completion_outcome AS outcome,
        consumed.assistant_result_json AS resultJson, consumed.classified_result_json AS classifiedJson
      FROM thread_completion_callbacks AS candidate
      JOIN submission_completion_observations AS consumed
        ON consumed.tenant_id = candidate.tenant_id AND consumed.owner_principal_id = candidate.owner_principal_id
        AND consumed.application_thread_id = candidate.target_thread_id AND consumed.operation_id = candidate.target_operation_id
      JOIN submission_completion_observations AS sibling
        ON sibling.tenant_id = consumed.tenant_id AND sibling.owner_principal_id = consumed.owner_principal_id
        AND sibling.application_thread_id = consumed.application_thread_id AND sibling.application_turn_id = consumed.application_turn_id
      JOIN thread_completion_callbacks AS delivered
        ON delivered.tenant_id = sibling.tenant_id AND delivered.owner_principal_id = sibling.owner_principal_id
        AND delivered.target_thread_id = sibling.application_thread_id AND delivered.target_operation_id = sibling.operation_id
        AND delivered.caller_thread_id = candidate.caller_thread_id AND delivered.state = 'materialized'
      JOIN queued_inputs AS queued
        ON queued.tenant_id = delivered.tenant_id AND queued.owner_principal_id = delivered.owner_principal_id
        AND queued.application_thread_id = delivered.caller_thread_id AND queued.completion_callback_id = delivered.id
      WHERE candidate.tenant_id = ? AND candidate.owner_principal_id = ? AND candidate.id = ?
        AND candidate.caller_thread_id = ? AND consumed.last_completion_identity = ?
        AND consumed.application_turn_id IS NOT NULL
        AND COALESCE(queued.callback_outcome, sibling.completion_outcome) = consumed.completion_outcome
        AND candidate.state IN ('registered', 'materialized')
      ORDER BY ownDelivery DESC, delivered.materialized_at, delivered.id
    `).iterate(scope.tenantId, scope.principalId, callbackId, callerThreadId, completionIdentity) as Iterable<MaterializedReport>;
    let result: BoundedText | undefined;
    let winner: MaterializedReport | undefined;
    for (const report of reports) {
      if (!report.ownDelivery) {
        result ??= callbackResult(report.resultJson, report.classifiedJson);
        const label = parseJson(
          report.labelJson, boundedDisplayTextSchema, "The stored completion callback source label is invalid.",
        );
        // Render both frozen results with the same header. A rename or a change
        // in header wording must not cause a second report for the same reply.
        const sibling = callbackResult(report.siblingResultJson, report.siblingClassifiedJson);
        if (completionCallbackText(report.sourceThreadId, label, report.outcome, result) !==
            completionCallbackText(report.sourceThreadId, label, report.outcome, sibling)) continue;
      }
      winner = report;
      break;
    }
    if (winner?.state === "registered") {
      this.#recordMaterialized(scope, callbackId, now, completionIdentity, winner.labelJson);
    }
    // The original registration keeps its own queue identity for replay.
    if (!winner || winner.ownDelivery) return winner?.queuedInputId;
    // A sibling inherits the latest attempt. Single retries reference a
    // callback and whole-batch retries reference the first delivery row.
    const retry = prepareCached(this.database, `
      SELECT id FROM queued_inputs
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND ${winner.parentId ? "batch_origin_id" : "retry_origin_id"} = ?
      ORDER BY sequence DESC LIMIT 1
    `).get(scope.tenantId, scope.principalId, callerThreadId, winner.parentId ?? winner.originalCallbackId) as { id: string } | undefined;
    return retry?.id ?? winner.parentId ?? winner.queuedInputId;
  }

  markMaterialized(
    scope: RequestScope,
    id: string,
    input: {
      readonly queuedInputId: string;
      readonly completionIdentity: string;
      readonly sourceThreadLabel: BoundedDisplayText;
      readonly materializedAt: number;
    },
  ): ThreadCompletionCallbackRecord {
    assertTimestamp(
      input.materializedAt,
      "The callback materialization timestamp",
    );
    const label = boundedDisplayTextSchema.parse(input.sourceThreadLabel);
    return this.database.transaction(() => {
      const current = this.get(scope, id);
      if (current.state === "materialized") {
        const queuedInputId = this.reuseTurnDelivery(scope, current.callerThreadId, id, input.completionIdentity, input.materializedAt);
        if (
          queuedInputId !== input.queuedInputId ||
          current.completionIdentity !== input.completionIdentity ||
          JSON.stringify(current.sourceThreadLabel) !== JSON.stringify(label)
        ) {
          throw new DomainError(
            "conflict",
            "The callback materialization does not match its durable record.",
          );
        }
        return current;
      }
      if (current.state !== "registered") {
        throw new DomainError(
          "invalid_transition",
          "Only a registered completion callback can be materialized.",
        );
      }
      const queue = this.#findQueue(scope, id);
      if (
        !queue ||
        queue.id !== input.queuedInputId ||
        queue.applicationThreadId !== current.callerThreadId
      ) {
        throw new DomainError(
          "invalid_transition",
          "The callback queue materialization is missing or mismatched.",
        );
      }
      const completion = prepareCached(this.database,
          `
            SELECT last_completion_identity AS completionIdentity
            FROM submission_completion_observations
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND operation_id = ?
              AND application_turn_id IS NOT NULL
              AND completion_outcome IS NOT NULL
              AND assistant_result_json IS NOT NULL
          `,
        )
        .get(
          scope.tenantId,
          scope.principalId,
          current.targetThreadId,
          current.targetOperationId,
        ) as { readonly completionIdentity: string } | undefined;
      if (completion?.completionIdentity !== input.completionIdentity) {
        throw new DomainError(
          "conflict",
          "The callback completion identity does not match its finalized result.",
        );
      }
      this.#recordMaterialized(scope, id, input.materializedAt, input.completionIdentity, JSON.stringify(label));
      return this.get(scope, id);
    })();
  }

  #recordMaterialized(scope: RequestScope, id: string, at: number, identity: string, labelJson: string): void {
    const changed = prepareCached(this.database, `
      UPDATE thread_completion_callbacks
      SET state = 'materialized', materialized_at = ?, completion_identity = ?, source_thread_label_json = ?
      WHERE tenant_id = ? AND owner_principal_id = ? AND id = ? AND state = 'registered'
    `).run(at, identity, labelJson, scope.tenantId, scope.principalId, id);
    if (changed.changes !== 1) throw new DomainError("conflict", "The completion callback changed during materialization.");
  }

  cancelRegisteredForThread(
    scope: RequestScope,
    threadId: string,
    input: {
      readonly cancelledAt: number;
      readonly reason: string;
      readonly cancellationMutationId: string;
    },
  ): readonly Pick<ThreadCompletionCallbackRecord, "callerThreadId" | "targetThreadId">[] {
    assertTimestamp(input.cancelledAt, "The callback cancellation timestamp");
    this.#assertCancellationInput(input.reason, input.cancellationMutationId);
    return prepareCached(this.database,
        `
          UPDATE thread_completion_callbacks
          SET state = 'cancelled', cancelled_at = ?, cancellation_reason = ?,
            cancellation_mutation_id = ?
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND state = 'registered'
            AND (caller_thread_id = ? OR target_thread_id = ?)
          RETURNING caller_thread_id AS callerThreadId, target_thread_id AS targetThreadId
        `,
      )
      .all(
        input.cancelledAt,
        input.reason,
        input.cancellationMutationId,
        scope.tenantId,
        scope.principalId,
        threadId,
        threadId,
      ) as Pick<ThreadCompletionCallbackRecord, "callerThreadId" | "targetThreadId">[];
  }

  cancelRegistered(
    scope: RequestScope,
    id: string,
    input: {
      readonly cancelledAt: number;
      readonly reason: string;
      readonly cancellationMutationId: string;
    },
  ): ThreadCompletionCallbackRecord {
    assertTimestamp(input.cancelledAt, "The callback cancellation timestamp");
    this.#assertCancellationInput(input.reason, input.cancellationMutationId);
    return this.database.transaction(() => {
      const current = this.get(scope, id);
      if (current.state === "cancelled") {
        if (
          current.cancellationReason !== input.reason ||
          current.cancellationMutationId !== input.cancellationMutationId
        ) {
          throw new DomainError(
            "conflict",
            "The callback cancellation does not match its durable record.",
          );
        }
        return current;
      }
      if (current.state !== "registered") {
        throw new DomainError(
          "invalid_transition",
          "Only a registered completion callback can be cancelled.",
        );
      }
      const changed = prepareCached(this.database,
          `
            UPDATE thread_completion_callbacks
            SET state = 'cancelled', cancelled_at = ?, cancellation_reason = ?,
              cancellation_mutation_id = ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
              AND state = 'registered'
          `,
        )
        .run(
          input.cancelledAt,
          input.reason,
          input.cancellationMutationId,
          scope.tenantId,
          scope.principalId,
          id,
        );
      if (changed.changes !== 1) {
        throw new DomainError(
          "conflict",
          "The completion callback changed during cancellation.",
        );
      }
      return this.get(scope, id);
    })();
  }

  countRegisteredForThread(scope: RequestScope, threadId: string): number {
    return (
      prepareCached(this.database,
          `
            SELECT count(*) AS count FROM thread_completion_callbacks
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND state = 'registered'
              AND (caller_thread_id = ? OR target_thread_id = ?)
          `,
        )
        .get(scope.tenantId, scope.principalId, threadId, threadId) as {
        readonly count: number;
      }
    ).count;
  }

  findForTargetOperation(
    scope: RequestScope,
    targetThreadId: string,
    targetOperationId: string,
  ): ThreadCompletionCallbackRecord | undefined {
    const row = prepareCached(this.database,
        `
          SELECT ${columns}
          FROM thread_completion_callbacks AS callback
          WHERE callback.tenant_id = ? AND callback.owner_principal_id = ?
            AND callback.target_thread_id = ?
            AND callback.target_operation_id = ?
        `,
      )
      .get(
        scope.tenantId,
        scope.principalId,
        targetThreadId,
        targetOperationId,
      ) as CallbackRow | undefined;
    return row ? present(row) : undefined;
  }

  find(
    scope: RequestScope,
    id: string,
  ): ThreadCompletionCallbackRecord | undefined {
    const row = prepareCached(this.database,
        `
          SELECT ${columns}
          FROM thread_completion_callbacks AS callback
          WHERE callback.tenant_id = ? AND callback.owner_principal_id = ?
            AND callback.id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, id) as CallbackRow | undefined;
    return row ? present(row) : undefined;
  }

  get(scope: RequestScope, id: string): ThreadCompletionCallbackRecord {
    const callback = this.find(scope, id);
    if (!callback) {
      throw new DomainError(
        "not_found",
        "The completion callback was not found.",
      );
    }
    return callback;
  }

  #findQueue(
    scope: RequestScope,
    callbackId: string,
  ): { readonly id: string; readonly applicationThreadId: string } | undefined {
    return prepareCached(this.database,
        `
          SELECT id, application_thread_id AS applicationThreadId
          FROM queued_inputs
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND completion_callback_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, callbackId) as
      { readonly id: string; readonly applicationThreadId: string } | undefined;
  }

  #assertCancellationInput(reason: string, mutationId: string): void {
    if (
      Buffer.byteLength(reason, "utf8") < 1 ||
      Buffer.byteLength(reason, "utf8") > 500
    ) {
      throw new DomainError(
        "conflict",
        "The callback cancellation reason is invalid.",
      );
    }
    if (mutationId.length < 1 || mutationId.length > 160) {
      throw new DomainError(
        "conflict",
        "The callback cancellation mutation identifier is invalid.",
      );
    }
  }
}
