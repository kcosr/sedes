import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  deliveryBatchMembersSchema,
  deliveryInputOriginSchema,
  type DeliveryBatchMember,
  type DeliveryInputOrigin,
} from "../../../shared/protocol/conversation.js";
import {
  composerAttachmentArraySchema,
  type ComposerAttachmentDescriptor,
} from "../../../shared/protocol/composer-attachments.js";
import {
  contextExcerptArraySchema,
  type ContextExcerpt,
} from "../../../shared/protocol/context-excerpts.js";
import {
  materializedTaskContextsSchema,
  type MaterializedTaskContext,
} from "../../domain/materialized-task-contexts.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { prepareCached } from "../prepared-statements.js";
import { renderBatchText } from "../../../shared/delivery-batch.js";
import { readQueueBatchMembers } from "./queued-input-batches.js";
import {
  parseStoredContextExcerpts,
  serializeContextExcerpts,
} from "../context-excerpts-json.js";
import {
  assertMaterializedComposerBytes,
  parseStoredTaskContexts,
  serializeTaskContexts,
} from "../composer-tasks-json.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MAXIMUM_OPERATION_ID_LENGTH = 160;
const MAXIMUM_SKILL_ID_LENGTH = 160;

export type PrepareDeliveryInputSnapshot = {
  /** Only the actor preparing a new-turn submit can attest its pre-dispatch epoch. */
  readonly rootSubmit?: true;
  readonly applicationOperationId: string;
  readonly text: string;
  readonly hasThreadReferenceBody?: true;
  readonly selectedSkillId?: string | null;
  readonly contextExcerpts: readonly ContextExcerpt[];
  readonly taskContexts: readonly MaterializedTaskContext[];
  readonly attachments: readonly Readonly<{
    descriptor: {
      readonly id: string;
      readonly kind: "file" | "image";
      readonly fileName: string;
      readonly mediaType: string;
      readonly byteSize: number;
    };
    sha256: string;
  }>[];
  readonly origin?: DeliveryInputOrigin;
  readonly createdAt: number;
};

export type DeliveryInputAttachmentEvidence = Readonly<{
  descriptor: ComposerAttachmentDescriptor;
  sha256: string;
}>;

export type DeliveryInputSnapshot = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly deliveryOperationId: string;
  readonly text: string;
  readonly hasThreadReferenceBody?: true;
  readonly selectedSkillId?: string;
  readonly contextExcerpts: readonly ContextExcerpt[];
  readonly taskContexts: readonly MaterializedTaskContext[];
  readonly attachments: readonly DeliveryInputAttachmentEvidence[];
  readonly origin?: DeliveryInputOrigin;
  readonly batchMembers?: readonly DeliveryBatchMember[];
  readonly fingerprint: string;
  readonly createdAt: number;
};

type SnapshotRow = {
  readonly tenantId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly applicationOperationId: string;
  readonly text: string;
  readonly hasThreadReferenceBody: 0 | 1;
  readonly selectedSkillId: string | null;
  readonly contextExcerptsJson: string;
  readonly taskContextsJson: string;
  readonly attachmentsJson: string;
  readonly originJson: string | null;
  readonly batchMembersJson: string | null;
  readonly fingerprint: string;
  readonly createdAt: number;
};

const columns = `
  tenant_id AS tenantId,
  owner_principal_id AS principalId,
  application_thread_id AS threadId,
  application_operation_id AS applicationOperationId,
  original_text AS text,
  has_thread_reference_body AS hasThreadReferenceBody,
  selected_skill_id AS selectedSkillId,
  context_excerpts_json AS contextExcerptsJson,
  task_contexts_json AS taskContextsJson,
  attachments_json AS attachmentsJson,
  origin_json AS originJson,
  batch_members_json AS batchMembersJson,
  fingerprint,
  created_at AS createdAt
`;

function parseAttachments(value: string): DeliveryInputAttachmentEvidence[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) throw new Error("not_array");
    const descriptors = composerAttachmentArraySchema.parse(
      parsed.map((entry) =>
        typeof entry === "object" && entry !== null && "descriptor" in entry
          ? (entry as { readonly descriptor: unknown }).descriptor
          : undefined,
      ),
    );
    return descriptors.map((descriptor, index) => {
      const entry = parsed[index] as { readonly sha256?: unknown };
      if (
        typeof entry.sha256 !== "string" ||
        !SHA256_PATTERN.test(entry.sha256)
      ) {
        throw new Error("invalid_sha256");
      }
      if (Object.keys(entry).length !== 2) throw new Error("unknown_field");
      return { descriptor, sha256: entry.sha256 };
    });
  } catch (error) {
    throw new DomainError(
      "conflict",
      "The stored delivery attachment evidence is invalid.",
      false,
      { cause: error },
    );
  }
}

function normalizeInput(
  input: PrepareDeliveryInputSnapshot,
  members: readonly DeliveryBatchMember[] | undefined,
): {
  readonly applicationOperationId: string;
  readonly text: string;
  readonly hasThreadReferenceBody?: true;
  readonly selectedSkillId?: string;
  readonly contextExcerpts: readonly ContextExcerpt[];
  readonly taskContexts: readonly MaterializedTaskContext[];
  readonly attachments: readonly DeliveryInputAttachmentEvidence[];
  readonly origin?: DeliveryInputOrigin;
  readonly batchMembers?: readonly DeliveryBatchMember[];
  readonly createdAt: number;
} {
  if (
    input.applicationOperationId.length < 1 ||
    input.applicationOperationId.length > MAXIMUM_OPERATION_ID_LENGTH
  ) {
    throw new DomainError(
      "conflict",
      "The delivery operation identifier is invalid.",
    );
  }
  if (
    input.selectedSkillId != null &&
    (input.selectedSkillId.length < 1 ||
      input.selectedSkillId.length > MAXIMUM_SKILL_ID_LENGTH)
  ) {
    throw new DomainError(
      "conflict",
      "The selected skill identifier is invalid.",
    );
  }
  if (!Number.isSafeInteger(input.createdAt) || input.createdAt < 0) {
    throw new DomainError(
      "conflict",
      "The delivery snapshot timestamp is invalid.",
    );
  }
  const contextExcerpts = contextExcerptArraySchema.parse(
    input.contextExcerpts,
  );
  const taskContexts = materializedTaskContextsSchema.parse(input.taskContexts);
  const descriptors = composerAttachmentArraySchema.parse(
    input.attachments.map(({ descriptor }) => descriptor),
  );
  const attachments = descriptors.map((descriptor, index) => {
    const sha256 = input.attachments[index]?.sha256;
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
      throw new DomainError(
        "conflict",
        "A delivery attachment digest is invalid.",
      );
    }
    return { descriptor, sha256 };
  });
  const origin =
    input.origin === undefined
      ? undefined
      : deliveryInputOriginSchema.parse(input.origin);
  const batchMembers = members && deliveryBatchMembersSchema.parse(members);
  if (batchMembers && (
    origin || input.selectedSkillId || input.hasThreadReferenceBody || attachments.length ||
    contextExcerpts.length || taskContexts.length ||
    batchMembers.some(member => member.deliveryOperationId === input.applicationOperationId) ||
    renderBatchText(batchMembers) !== input.text
  )) {
    throw new DomainError("conflict", "The delivery does not match its original batch.");
  }
  assertMaterializedComposerBytes({
    text: input.text,
    contextExcerpts,
    taskContexts,
  });
  return {
    applicationOperationId: input.applicationOperationId,
    text: input.text,
    hasThreadReferenceBody: input.hasThreadReferenceBody,
    selectedSkillId: input.selectedSkillId ?? undefined,
    contextExcerpts,
    taskContexts,
    attachments,
    ...(origin === undefined ? {} : { origin }),
    ...(batchMembers ? { batchMembers } : {}),
    createdAt: input.createdAt,
  };
}

function snapshotFingerprint(
  threadId: string,
  input: ReturnType<typeof normalizeInput>,
): string {
  const fingerprintVersion = input.batchMembers ? 4 : input.hasThreadReferenceBody ? 3 : input.origin === undefined ? 1 : 2;
  return createHash("sha256")
    .update(
      JSON.stringify([
        "delivery_input_snapshot",
        fingerprintVersion,
        threadId,
        input.applicationOperationId,
        input.text,
        input.selectedSkillId ?? null,
        input.contextExcerpts,
        input.taskContexts,
        input.attachments,
        ...(input.origin === undefined ? [] : [input.origin]),
        ...(input.batchMembers ? [input.batchMembers] : []),
      ]),
    )
    .digest("hex");
}

function present(row: SnapshotRow): DeliveryInputSnapshot {
  const batchMembers = row.batchMembersJson === null ? undefined : Object.freeze(
    deliveryBatchMembersSchema.parse(JSON.parse(row.batchMembersJson)).map(member => {
      if (member.threadReferenceParts) {
        for (const part of member.threadReferenceParts) {
          if (typeof part !== "string") Object.freeze(part);
        }
        Object.freeze(member.threadReferenceParts);
      }
      if (member.origin) {
        if (member.origin.sourceThreadLabel.truncation) Object.freeze(member.origin.sourceThreadLabel.truncation);
        Object.freeze(member.origin.sourceThreadLabel);
        Object.freeze(member.origin);
      }
      return Object.freeze(member);
    }),
  );
  const snapshot = {
    tenantId: row.tenantId,
    principalId: row.principalId,
    threadId: row.threadId,
    deliveryOperationId: row.applicationOperationId,
    text: row.text,
    ...(row.hasThreadReferenceBody ? { hasThreadReferenceBody: true as const } : {}),
    ...(row.selectedSkillId === null
      ? {}
      : { selectedSkillId: row.selectedSkillId }),
    contextExcerpts: Object.freeze(
      parseStoredContextExcerpts(row.contextExcerptsJson),
    ),
    taskContexts: Object.freeze(parseStoredTaskContexts(row.taskContextsJson)),
    attachments: Object.freeze(
      parseAttachments(row.attachmentsJson).map((entry) =>
        Object.freeze({
          descriptor: Object.freeze(entry.descriptor),
          sha256: entry.sha256,
        }),
      ),
    ),
    ...(batchMembers ? { batchMembers } : {}),
    ...(row.originJson === null
      ? {}
      : {
          origin: Object.freeze(
            deliveryInputOriginSchema.parse(
              JSON.parse(row.originJson) as unknown,
            ),
          ),
        }),
    fingerprint: row.fingerprint,
    createdAt: row.createdAt,
  };
  const expected = snapshotFingerprint(row.threadId, {
    applicationOperationId: snapshot.deliveryOperationId,
    text: snapshot.text,
    hasThreadReferenceBody: snapshot.hasThreadReferenceBody,
    selectedSkillId: snapshot.selectedSkillId,
    contextExcerpts: snapshot.contextExcerpts,
    taskContexts: snapshot.taskContexts,
    attachments: snapshot.attachments,
    origin: snapshot.origin,
    batchMembers,
    createdAt: snapshot.createdAt,
  });
  if (expected !== row.fingerprint) {
    throw new DomainError(
      "conflict",
      "The stored delivery input snapshot is corrupt.",
    );
  }
  return Object.freeze(snapshot);
}

export class DeliveryInputSnapshotRepository {
  constructor(readonly database: Database.Database) {}

  prepare(
    scope: RequestScope,
    threadId: string,
    input: PrepareDeliveryInputSnapshot,
  ): DeliveryInputSnapshot {
    return this.database.transaction(() =>
      this.#store(scope, threadId, input, readQueueBatchMembers(
        this.database, scope, threadId, input.applicationOperationId,
      )),
    )();
  }

  /** Only the original queue or a verified source snapshot can attest membership. */
  #store(
    scope: RequestScope,
    threadId: string,
    input: PrepareDeliveryInputSnapshot,
    members: readonly DeliveryBatchMember[] | undefined,
  ): DeliveryInputSnapshot {
    const normalized = normalizeInput(input, members);
    const fingerprint = snapshotFingerprint(threadId, normalized);
    const current = this.find(
      scope,
      threadId,
      normalized.applicationOperationId,
    );
    if (current) {
      if (current.fingerprint !== fingerprint) {
        throw new DomainError(
          "conflict",
          "The delivery operation identifier already has different prepared input.",
        );
      }
      return current;
    }
    const thread = prepareCached(
      this.database,
      `
        SELECT CASE WHEN i.inventory_state <> 'parked' THEN i.progress_park_revision END AS parkRevision
        FROM application_threads AS t LEFT JOIN thread_principal_state AS i
          ON i.tenant_id = t.tenant_id AND i.principal_id = t.owner_principal_id AND i.thread_id = t.id
        WHERE t.tenant_id = ? AND t.owner_principal_id = ? AND t.id = ?
      `,
    ).get(scope.tenantId, scope.principalId, threadId) as { parkRevision: number | null } | undefined;
    if (!thread) {
      throw new DomainError(
        "not_found",
        "The application thread was not found.",
      );
    }
    prepareCached(
      this.database,
      `
        INSERT INTO delivery_input_snapshots(
          tenant_id, owner_principal_id, application_thread_id,
          application_operation_id, original_text, selected_skill_id,
          context_excerpts_json, task_contexts_json, attachments_json,
          origin_json, batch_members_json, fingerprint, created_at, root_submit_park_revision, has_thread_reference_body
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
    ).run(
      scope.tenantId,
      scope.principalId,
      threadId,
      normalized.applicationOperationId,
      normalized.text,
      normalized.selectedSkillId ?? null,
      serializeContextExcerpts(normalized.contextExcerpts),
      serializeTaskContexts(normalized.taskContexts),
      JSON.stringify(normalized.attachments),
      normalized.origin === undefined ? null : JSON.stringify(normalized.origin),
      normalized.batchMembers ? JSON.stringify(normalized.batchMembers) : null,
      fingerprint,
      normalized.createdAt,
      input.rootSubmit ? thread.parkRevision : null,
      normalized.hasThreadReferenceBody ? 1 : 0,
    );
    return this.find(scope, threadId, normalized.applicationOperationId)!;
  }

  find(
    scope: RequestScope,
    threadId: string,
    operationId: string,
  ): DeliveryInputSnapshot | undefined {
    const row = prepareCached(
      this.database,
      `
        SELECT ${columns}
        FROM delivery_input_snapshots
        WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND application_operation_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId, threadId, operationId) as
      SnapshotRow | undefined;
    return row ? present(row) : undefined;
  }

  /** Preserves canonical input projection across provider-native forks. */
  copyThread(
    scope: RequestScope,
    sourceThreadId: string,
    childThreadId: string,
  ): number {
    return this.database.transaction(() => {
      const rows = prepareCached(
        this.database,
        `
          SELECT ${columns}
          FROM delivery_input_snapshots
          WHERE tenant_id = ? AND owner_principal_id = ?
              AND application_thread_id = ?
            ORDER BY created_at, application_operation_id
          `,
        )
        .all(
          scope.tenantId,
          scope.principalId,
          sourceThreadId,
        ) as SnapshotRow[];
      for (const row of rows) {
        const snapshot = present(row);
        this.#store(scope, childThreadId, {
          applicationOperationId: snapshot.deliveryOperationId,
          text: snapshot.text,
          hasThreadReferenceBody: snapshot.hasThreadReferenceBody,
          selectedSkillId: snapshot.selectedSkillId ?? null,
          contextExcerpts: snapshot.contextExcerpts,
          taskContexts: snapshot.taskContexts,
          attachments: snapshot.attachments,
          origin: snapshot.origin,
          createdAt: snapshot.createdAt,
        }, snapshot.batchMembers);
      }
      return rows.length;
    })();
  }

  remove(scope: RequestScope, threadId: string, operationId: string): boolean {
    return (
      prepareCached(
        this.database,
        `
          DELETE FROM delivery_input_snapshots
          WHERE tenant_id = ? AND owner_principal_id = ?
            AND application_thread_id = ? AND application_operation_id = ?
          `,
        )
        .run(scope.tenantId, scope.principalId, threadId, operationId)
        .changes === 1
    );
  }
}
