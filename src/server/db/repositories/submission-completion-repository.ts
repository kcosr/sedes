import {
  classifiedAssistantResultSchema,
  type ClassifiedAssistantResult,
} from "../../../shared/protocol/completion-result.js";
import type Database from "better-sqlite3";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import {
  boundedTextSchema,
  type BoundedText,
} from "../../../shared/protocol/payload.js";
import { ComposerAttachmentRepository } from "./composer-attachment-repository.js";

export type SubmissionCompletionObservationRecord = {
  readonly tenantId: string;
  readonly ownerPrincipalId: string;
  readonly applicationThreadId: string;
  readonly operationId: string;
  readonly acceptedAt: number;
  readonly backendCorrelation: string | null;
  readonly lastCompletionIdentity: string | null;
  readonly completionObservedAt: number | null;
  readonly applicationTurnId: string | null;
  readonly completionOutcome: "completed" | "interrupted" | "failed" | null;
  readonly assistantResult: BoundedText | null;
  readonly classifiedResult: ClassifiedAssistantResult | null;
  readonly attentionCreatedAt: number | null;
  readonly acknowledgedAt: number | null;
};

export type SubmissionCompletionObservationResult = {
  readonly record: SubmissionCompletionObservationRecord;
  /** A new terminal fact, finalized snapshot, or attention marker was stored. */
  readonly changed: boolean;
};

type ObservationRow = Omit<
  SubmissionCompletionObservationRecord,
  "assistantResult" | "classifiedResult"
> & { readonly assistantResultJson: string | null; readonly classifiedResultJson: string | null };

const columns = `
  tenant_id AS tenantId,
  owner_principal_id AS ownerPrincipalId,
  application_thread_id AS applicationThreadId,
  operation_id AS operationId,
  accepted_at AS acceptedAt,
  backend_correlation AS backendCorrelation,
  last_completion_identity AS lastCompletionIdentity,
  completion_observed_at AS completionObservedAt,
  application_turn_id AS applicationTurnId,
  completion_outcome AS completionOutcome,
  assistant_result_json AS assistantResultJson,
  classified_result_json AS classifiedResultJson,
  attention_created_at AS attentionCreatedAt,
  acknowledged_at AS acknowledgedAt
`;

function present(row: ObservationRow): SubmissionCompletionObservationRecord {
  let assistantResult: BoundedText | null = null;
  if (row.assistantResultJson !== null) {
    try {
      assistantResult = boundedTextSchema.parse(
        JSON.parse(row.assistantResultJson) as unknown,
      );
    } catch (error) {
      throw new DomainError(
        "conflict",
        "The stored completion assistant result is invalid.",
        false,
        { cause: error },
      );
    }
  }
  const classifiedResult = row.classifiedResultJson === null
    ? null
    : classifiedAssistantResultSchema.parse(JSON.parse(row.classifiedResultJson));
  const { assistantResultJson: _assistantResultJson, classifiedResultJson: _classifiedResultJson, ...record } = row;
  return Object.freeze({ ...record, assistantResult, classifiedResult });
}

/** Keyset position in newest-first unresolved-submission thread order. */
export interface UnresolvedSubmissionThread {
  readonly threadId: string;
  readonly latestAcceptedAt: number;
}

type FinalizedCompletion = {
  readonly applicationTurnId: string;
  readonly outcome: "completed" | "interrupted" | "failed";
  readonly result: BoundedText;
  readonly classifiedResult: ClassifiedAssistantResult | null;
};

export class SubmissionCompletionRepository {
  readonly #attachments: ComposerAttachmentRepository;

  constructor(readonly database: Database.Database) {
    this.#attachments = new ComposerAttachmentRepository(database);
  }

  recordAccepted(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly operationId: string;
      readonly acceptedAt: number;
      readonly backendCorrelation?: string;
      readonly attachmentIds?: readonly string[];
    },
  ): SubmissionCompletionObservationRecord {
    return this.database.transaction(() => {
      const current = this.find(scope, applicationThreadId, input.operationId);
      if (current) {
        if (
          current.acceptedAt !== input.acceptedAt ||
          current.backendCorrelation !== (input.backendCorrelation ?? null)
        ) {
          throw new DomainError(
            "conflict",
            "The operation acceptance anchor does not match its durable record.",
          );
        }
        if (input.attachmentIds !== undefined) {
          const storedIds = this.#attachments
            .descriptorsForOwner(scope, {
              kind: "submitted",
              threadId: applicationThreadId,
              operationId: input.operationId,
            })
            .map(({ id }) => id);
          if (storedIds.join("\0") !== input.attachmentIds.join("\0")) {
            throw new DomainError(
              "conflict",
              "The operation acceptance attachments do not match its durable record.",
            );
          }
        }
        return current;
      }
      this.database
        .prepare(
          `
            INSERT INTO submission_completion_observations(
              tenant_id, owner_principal_id, application_thread_id,
              operation_id, accepted_at, backend_correlation
            )
            VALUES (?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          input.operationId,
          input.acceptedAt,
          input.backendCorrelation ?? null,
        );
      this.#attachments.replaceOwnerLinks(
        scope,
        {
          kind: "submitted",
          threadId: applicationThreadId,
          operationId: input.operationId,
        },
        input.attachmentIds ?? [],
      );
      return this.get(scope, applicationThreadId, input.operationId);
    })();
  }

  observeCompletion(
    scope: RequestScope,
    applicationThreadId: string,
    operationId: string,
    input: {
      readonly completionIdentity: string;
      readonly observedAt: number;
      readonly createAttention: boolean;
      readonly finalized?: FinalizedCompletion;
    },
  ): SubmissionCompletionObservationRecord {
    return this.#observeCompletion(scope, applicationThreadId, operationId, input).record;
  }

  #observeCompletion(
    scope: RequestScope,
    applicationThreadId: string,
    operationId: string,
    input: {
      readonly completionIdentity: string;
      readonly observedAt: number;
      readonly createAttention: boolean;
      readonly finalized?: FinalizedCompletion;
    },
  ): SubmissionCompletionObservationResult {
    return this.database.transaction(() => {
      const current = this.get(scope, applicationThreadId, operationId);
      if (
        current.lastCompletionIdentity !== null &&
        current.lastCompletionIdentity !== input.completionIdentity
      ) {
        throw new DomainError(
          "conflict",
          "The accepted operation already has a different completion identity.",
        );
      }
      const finalized = input.finalized
        ? {
            ...input.finalized,
            result: boundedTextSchema.parse(input.finalized.result),
            classifiedResult: input.finalized.classifiedResult === null
              ? null
              : classifiedAssistantResultSchema.parse(input.finalized.classifiedResult),
          }
        : undefined;
      if (
        finalized &&
        current.applicationTurnId !== null &&
        (current.applicationTurnId !== finalized.applicationTurnId ||
          current.completionOutcome !== finalized.outcome ||
          JSON.stringify(current.assistantResult) !==
            JSON.stringify(finalized.result))
      ) {
        throw new DomainError(
          "conflict",
          "The accepted operation already has a different finalized completion snapshot.",
        );
      }
      // Classification is derived metadata. A newer projector can partition the
      // same reply differently; the first finalized snapshot remains authoritative.
      if (
        current.lastCompletionIdentity !== null &&
        current.completionObservedAt !== null &&
        (!input.createAttention || current.attentionCreatedAt !== null) &&
        (!finalized || current.applicationTurnId !== null)
      ) {
        return { record: current, changed: false };
      }
      const attentionCreatedAt =
        input.createAttention && current.attentionCreatedAt === null
          ? this.#nextAttentionCreatedAt(scope, applicationThreadId, input.observedAt)
          : input.observedAt;
      const result = this.database
        .prepare(
          `
            UPDATE submission_completion_observations
            SET last_completion_identity =
                  coalesce(last_completion_identity, ?),
              completion_observed_at =
                  coalesce(completion_observed_at, ?),
              attention_created_at = CASE
                WHEN ? = 1 THEN coalesce(attention_created_at, ?)
                ELSE attention_created_at
              END,
              application_turn_id = coalesce(application_turn_id, ?),
              completion_outcome = coalesce(completion_outcome, ?),
              assistant_result_json = coalesce(assistant_result_json, ?),
              classified_result_json = CASE WHEN application_turn_id IS NULL
                THEN ? ELSE classified_result_json END
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND operation_id = ?
              AND (
                last_completion_identity IS NULL
                OR last_completion_identity = ?
              )
          `,
        )
        .run(
          input.completionIdentity,
          input.observedAt,
          input.createAttention ? 1 : 0,
          attentionCreatedAt,
          finalized?.applicationTurnId ?? null,
          finalized?.outcome ?? null,
          finalized ? JSON.stringify(finalized.result) : null,
          finalized?.classifiedResult ? JSON.stringify(finalized.classifiedResult) : null,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          operationId,
          input.completionIdentity,
        );
      if (result.changes !== 1) {
        throw new DomainError(
          "conflict",
          "The completion observation changed concurrently.",
        );
      }
      return { record: this.get(scope, applicationThreadId, operationId), changed: true };
    })();
  }

  /**
   * Observer seam for authoritative terminal backend-turn events. Imported
   * history has no Sedes acceptance anchor and is intentionally ignored.
   */
  observeBackendCompletion(
    scope: RequestScope,
    applicationThreadId: string,
    input: {
      readonly backendCorrelation: string;
      readonly completionIdentity: string;
      readonly observedAt: number;
      readonly applicationTurnId: string;
      readonly outcome: "completed" | "interrupted" | "failed";
      readonly result: BoundedText;
      readonly classifiedResult: ClassifiedAssistantResult | null;
    },
    purpose?: "archive",
  ): SubmissionCompletionObservationResult | undefined {
    return this.database.transaction(() => {
      const matches = this.database
        .prepare(
          `
            SELECT operation_id AS operationId
            FROM submission_completion_observations
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ? AND backend_correlation = ?
            ORDER BY operation_id
            LIMIT 2
          `,
        )
        .all(
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          input.backendCorrelation,
        ) as Array<{ operationId: string }>;
      if (matches.length === 0) return undefined;
      if (matches.length > 1) {
        throw new DomainError(
          "conflict",
          "The backend completion correlation is not unique.",
        );
      }
      const current = this.get(
        scope,
        applicationThreadId,
        matches[0]!.operationId,
      );
      if (
        current.lastCompletionIdentity !== null &&
        current.lastCompletionIdentity !== input.completionIdentity
      ) {
        throw new DomainError(
          "conflict",
          "The accepted operation already has a different completion identity.",
        );
      }
      const observed = this.#observeCompletion(
        scope,
        applicationThreadId,
        matches[0]!.operationId,
        {
          completionIdentity: input.completionIdentity,
          observedAt: input.observedAt,
          createAttention: purpose !== "archive",
          finalized: {
            applicationTurnId: input.applicationTurnId,
            outcome: input.outcome,
            result: input.result,
            classifiedResult: input.classifiedResult,
          },
        },
      );
      // Reconciliation may have recorded the same terminal identity before
      // normalized history was available. Enrich that durable observation,
      // but do not replay thread activity/attention side effects.
      if (current.lastCompletionIdentity !== null || purpose === "archive") {
        return observed;
      }
      const thread = this.database
        .prepare(
          `
            UPDATE application_threads
            SET revision = revision + 1,
              last_activity_at = max(last_activity_at, ?), updated_at = ?
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
              AND backing_state = 'bound'
          `,
        )
        .run(
          input.observedAt,
          input.observedAt,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
        );
      if (thread.changes !== 1) {
        throw new DomainError(
          "invalid_transition",
          "The bound thread changed while completion attention was recorded.",
        );
      }
      return observed;
    })();
  }

  acknowledgeThrough(
    scope: RequestScope,
    applicationThreadId: string,
    operationId: string,
    now: number,
  ): SubmissionCompletionObservationRecord {
    return this.database.transaction(() => {
      const target = this.get(scope, applicationThreadId, operationId);
      if (target.attentionCreatedAt === null) {
        throw new DomainError(
          "invalid_transition",
          "There is no completion attention to acknowledge.",
        );
      }
      this.database
        .prepare(
          `
            UPDATE submission_completion_observations
            SET acknowledged_at = coalesce(acknowledged_at, ?)
            WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ?
              AND attention_created_at IS NOT NULL
              AND acknowledged_at IS NULL
              AND (
                attention_created_at < ?
                OR (
                  attention_created_at = ?
                  AND operation_id <= ?
                )
              )
          `,
        )
        .run(
          now,
          scope.tenantId,
          scope.principalId,
          applicationThreadId,
          target.attentionCreatedAt,
          target.attentionCreatedAt,
          operationId,
        );
      return this.get(scope, applicationThreadId, operationId);
    })();
  }

  listUnacknowledged(
    scope: RequestScope,
  ): SubmissionCompletionObservationRecord[] {
    const rows = this.database
      .prepare(
        `
          SELECT ${columns}
          FROM submission_completion_observations
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND attention_created_at IS NOT NULL
            AND acknowledged_at IS NULL
          ORDER BY attention_created_at, application_thread_id, operation_id
        `,
      )
      .all(scope.tenantId, scope.principalId) as ObservationRow[];
    return rows.map(present);
  }

  /**
   * Non-archived, available, bound threads of one backend instance with a
   * correlated submission accepted at or after `acceptedSince` whose terminal
   * outcome was never observed, newest first. The result is a recovery hint:
   * an open row proves acceptance, not that provider work is still running.
   */
  listUnresolvedSubmissionThreads(
    scope: RequestScope,
    input: {
      readonly backendInstanceId: string;
      readonly acceptedSince: number;
      readonly after?: UnresolvedSubmissionThread;
      readonly limit: number;
    },
  ): UnresolvedSubmissionThread[] {
    const after = input.after;
    return this.database
      .prepare(
        `
          SELECT candidate.threadId, candidate.latestAcceptedAt
          FROM (
            SELECT
              observation.application_thread_id AS threadId,
              max(observation.accepted_at) AS latestAcceptedAt
            FROM submission_completion_observations AS observation
            INNER JOIN application_threads AS thread
              ON thread.tenant_id = observation.tenant_id
              AND thread.owner_principal_id = observation.owner_principal_id
              AND thread.id = observation.application_thread_id
            INNER JOIN conversation_bindings AS binding
              ON binding.tenant_id = thread.tenant_id
              AND binding.owner_principal_id = thread.owner_principal_id
              AND binding.application_thread_id = thread.id
            INNER JOIN thread_principal_state AS principal
              ON principal.tenant_id = thread.tenant_id
              AND principal.principal_id = thread.owner_principal_id
              AND principal.thread_id = thread.id
            WHERE observation.tenant_id = ?
              AND observation.owner_principal_id = ?
              AND observation.completion_observed_at IS NULL
              AND observation.backend_correlation IS NOT NULL
              AND observation.accepted_at >= ?
              AND thread.backend_instance_id = ?
              AND thread.availability = 'available'
              AND principal.inventory_state <> 'archived'
            GROUP BY observation.application_thread_id
          ) AS candidate
          WHERE ? IS NULL
            OR candidate.latestAcceptedAt < ?
            OR (candidate.latestAcceptedAt = ? AND candidate.threadId > ?)
          ORDER BY candidate.latestAcceptedAt DESC, candidate.threadId
          LIMIT ?
        `,
      )
      .all(
        scope.tenantId,
        scope.principalId,
        input.acceptedSince,
        input.backendInstanceId,
        after?.latestAcceptedAt ?? null,
        after?.latestAcceptedAt ?? null,
        after?.latestAcceptedAt ?? null,
        after?.threadId ?? null,
        input.limit,
      ) as UnresolvedSubmissionThread[];
  }

  find(
    scope: RequestScope,
    applicationThreadId: string,
    operationId: string,
  ): SubmissionCompletionObservationRecord | undefined {
    const row = this.database
      .prepare(
        `
          SELECT ${columns}
          FROM submission_completion_observations
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND operation_id = ?
        `,
      )
      .get(
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
        operationId,
      ) as ObservationRow | undefined;
    return row ? present(row) : undefined;
  }

  /**
   * The stored completion classification of one application turn. Steers give
   * a turn several observations; the latest accepted one with a classification
   * wins. Null when the turn has none, including turns Sedes never submitted.
   */
  latestClassifiedResult(
    scope: RequestScope,
    applicationThreadId: string,
    applicationTurnId: string,
  ): ClassifiedAssistantResult | null {
    const row = this.database
      .prepare(
        `
          SELECT classified_result_json AS classifiedResultJson
          FROM submission_completion_observations
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND application_turn_id = ?
            AND classified_result_json IS NOT NULL
          ORDER BY accepted_at DESC, operation_id DESC
          LIMIT 1
        `,
      )
      .get(
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
        applicationTurnId,
      ) as { readonly classifiedResultJson: string } | undefined;
    if (!row) return null;
    try {
      return classifiedAssistantResultSchema.parse(
        JSON.parse(row.classifiedResultJson) as unknown,
      );
    } catch (error) {
      throw new DomainError(
        "conflict",
        "The stored completion classification is invalid.",
        false,
        { cause: error },
      );
    }
  }

  /**
   * The stored whole reply of one application turn: every assistant message
   * joined and bounded at completion, whether or not it was classified. Like
   * `latestClassifiedResult`, the latest accepted observation wins. Null when
   * the turn has none, including turns Sedes never submitted.
   */
  latestAssistantResult(
    scope: RequestScope,
    applicationThreadId: string,
    applicationTurnId: string,
  ): BoundedText | null {
    const row = this.database
      .prepare(
        `
          SELECT assistant_result_json AS assistantResultJson
          FROM submission_completion_observations
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND application_turn_id = ?
            AND assistant_result_json IS NOT NULL
          ORDER BY accepted_at DESC, operation_id DESC
          LIMIT 1
        `,
      )
      .get(
        scope.tenantId,
        scope.principalId,
        applicationThreadId,
        applicationTurnId,
      ) as { readonly assistantResultJson: string } | undefined;
    if (!row) return null;
    try {
      return boundedTextSchema.parse(
        JSON.parse(row.assistantResultJson) as unknown,
      );
    } catch (error) {
      throw new DomainError(
        "conflict",
        "The stored completion assistant result is invalid.",
        false,
        { cause: error },
      );
    }
  }

  /**
   * The application turn id of a thread's most recently completed turn with a
   * stored reply: the newest finalized observation by completion time, then
   * acceptance. A turn still in progress has no finalized observation, so it
   * is never returned, and a turn that ended without assistant text (a failure
   * or interruption before any reply) is skipped. Null when the thread has none.
   */
  latestReplyTurnId(
    scope: RequestScope,
    applicationThreadId: string,
  ): string | null {
    // SQL drops ASCII-blank replies cheaply; the JavaScript check applies the same
    // blank test as reply selection (String.prototype.trim) to whatever remains.
    const rows = this.database
      .prepare(
        `
          SELECT application_turn_id AS applicationTurnId,
            json_extract(assistant_result_json, '$.text') AS text
          FROM submission_completion_observations
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ?
            AND application_turn_id IS NOT NULL
            AND assistant_result_json IS NOT NULL
            AND trim(coalesce(json_extract(assistant_result_json, '$.text'), ''), char(32, 9, 10, 13)) <> ''
          ORDER BY completion_observed_at DESC, accepted_at DESC, operation_id DESC
        `,
      )
      .iterate(scope.tenantId, scope.principalId, applicationThreadId) as IterableIterator<{
        readonly applicationTurnId: string;
        readonly text: unknown;
      }>;
    for (const row of rows) {
      if (typeof row.text === "string" && row.text.trim() !== "") return row.applicationTurnId;
    }
    return null;
  }

  hasActiveAcceptedCorrelation(scope: RequestScope, applicationThreadId: string, correlations: readonly string[]): boolean {
    const statement = this.database.prepare(`SELECT 1 FROM submission_completion_observations
      WHERE tenant_id = ? AND owner_principal_id = ? AND application_thread_id = ?
        AND backend_correlation = ? AND completion_observed_at IS NULL LIMIT 1`);
    return correlations.some(correlation => statement.get(scope.tenantId, scope.principalId, applicationThreadId, correlation) !== undefined);
  }

  /** A human first send or queued Submit owns its reply, including a model retry
   * of its confirmed failure. Providers may report a consumed Steer first. */
  hasHumanRootSubmit(scope: RequestScope, threadId: string, turnId: string, correlations: readonly string[]): boolean {
    return this.database.prepare(`
      WITH RECURSIVE consumed(operation_id) AS (
        SELECT operation_id FROM submission_completion_observations
        WHERE tenant_id = @tenant AND owner_principal_id = @principal AND application_thread_id = @thread
          AND application_turn_id = @turn
        UNION
        SELECT operation_id FROM submission_completion_observations
        WHERE tenant_id = @tenant AND owner_principal_id = @principal AND application_thread_id = @thread
          AND completion_observed_at IS NULL AND backend_correlation IN (SELECT value FROM json_each(@correlations))
        UNION
        SELECT previous.operation_id FROM consumed
        JOIN queued_inputs AS retry ON retry.mutation_id = consumed.operation_id
          AND retry.tenant_id = @tenant AND retry.owner_principal_id = @principal AND retry.application_thread_id = @thread
          AND retry.state = 'accepted' AND retry.resolved_delivery_mode = 'submit'
          AND json_extract(retry.input_origin_json, '$.kind') = 'automatic_retry'
        JOIN submission_completion_observations AS previous ON previous.tenant_id = @tenant
          AND previous.owner_principal_id = @principal AND previous.application_thread_id = @thread
          AND previous.completion_outcome = 'failed' AND previous.application_turn_id = (
            -- Multiple submissions can share one failure. Conflicting turn identities prove no source.
            SELECT min(f.application_turn_id) FROM submission_completion_observations AS f
            WHERE f.tenant_id = @tenant AND f.owner_principal_id = @principal AND f.application_thread_id = @thread
              AND f.last_completion_identity = json_extract(retry.input_origin_json, '$.sourceFailureIdentity')
            HAVING count(DISTINCT f.application_turn_id) = 1
              AND count(*) = count(*) FILTER (WHERE f.application_turn_id IS NOT NULL AND f.completion_outcome = 'failed')
          )
      )
      SELECT 1 FROM consumed JOIN conversation_creation_attempts AS c ON c.mutation_id = consumed.operation_id
      WHERE c.tenant_id = @tenant AND c.owner_principal_id = @principal AND c.application_thread_id = @thread
        AND c.creation_kind = 'first_input' AND c.source_kind IN ('composer', 'direct_input')
        AND c.notification_origin_json IS NULL AND c.phase = 'bound'
      UNION ALL
      SELECT 1 FROM consumed JOIN queued_inputs AS q ON q.mutation_id = consumed.operation_id
      WHERE q.tenant_id = @tenant AND q.owner_principal_id = @principal AND q.application_thread_id = @thread
        AND q.state = 'accepted' AND q.is_user_input = 1 AND q.resolved_delivery_mode IN ('submit', 'queue')
        -- Promoting a queued message to Steer retains its original resolution.
        AND NOT EXISTS (SELECT 1 FROM mutation_receipts AS m
          WHERE m.tenant_id = @tenant AND m.principal_id = @principal AND m.thread_id = @thread
            AND m.mutation_id = consumed.operation_id AND m.operation_kind = 'conversation_steer')
      LIMIT 1
    `).get({tenant: scope.tenantId, principal: scope.principalId, thread: threadId, turn: turnId,
      correlations: JSON.stringify(correlations)}) !== undefined;
  }

  /** A scoped accepted root submission precedes every assistant item on its turn.
   * Steers, historical fork copies and pre-upgrade snapshots supply no such proof. */
  rootSubmitParkRevision(scope: RequestScope, threadId: string, correlations: readonly string[]): number | undefined {
    const row = this.database.prepare(`
      SELECT s.root_submit_park_revision AS revision FROM submission_completion_observations AS o
      JOIN delivery_input_snapshots AS s ON s.tenant_id = o.tenant_id AND s.owner_principal_id = o.owner_principal_id
        AND s.application_thread_id = o.application_thread_id AND s.application_operation_id = o.operation_id
      WHERE o.tenant_id = ? AND o.owner_principal_id = ? AND o.application_thread_id = ?
        AND o.backend_correlation IN (SELECT value FROM json_each(?)) AND o.completion_observed_at IS NULL
        AND s.root_submit_park_revision IS NOT NULL LIMIT 1
    `).get(scope.tenantId, scope.principalId, threadId, JSON.stringify(correlations)) as {revision: number} | undefined;
    return row?.revision;
  }

  #nextAttentionCreatedAt(
    scope: RequestScope,
    applicationThreadId: string,
    observedAt: number,
  ): number {
    // This timestamp is also the durable per-thread attention watermark.
    // Advancing equal or regressed clocks preserves causal acknowledgement:
    // a completion recorded after a visible snapshot must sort after it.
    const latest = this.database
      .prepare(
        `
          SELECT max(attention_created_at) AS latest
          FROM submission_completion_observations
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ?
            AND attention_created_at IS NOT NULL
        `,
      )
      .get(scope.tenantId, scope.principalId, applicationThreadId) as {
      latest: number | null;
    };
    const next = Math.max(observedAt, (latest.latest ?? observedAt - 1) + 1);
    if (!Number.isSafeInteger(next)) {
      throw new DomainError(
        "conflict",
        "The completion attention watermark is exhausted.",
      );
    }
    return next;
  }

  get(
    scope: RequestScope,
    applicationThreadId: string,
    operationId: string,
  ): SubmissionCompletionObservationRecord {
    const row = this.find(scope, applicationThreadId, operationId);
    if (!row) {
      throw new DomainError(
        "not_found",
        "The completion observation was not found.",
      );
    }
    return row;
  }
}
