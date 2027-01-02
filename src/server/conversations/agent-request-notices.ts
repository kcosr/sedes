import type Database from "better-sqlite3";
import { prepareCached } from "../db/prepared-statements.js";
import type { QueuedInputRecord, QueuedInputRepository } from "../db/repositories/queued-input-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";

export interface AgentRequestNotice {
  readonly callbackId: string;
  readonly callerThreadId: string;
  readonly workerThreadId: string;
  readonly requestIdentity: string;
  readonly noticeId: string;
  readonly kind: "approval" | "questionnaire" | "human_only";
  readonly actionable: boolean;
}

/** Undefined means the live projection is not authoritative yet. */
export type ListAgentRequests = (
  scope: RequestScope, workerThreadId: string,
) => readonly AgentRequestNotice[] | undefined;

const MAX_WAKES_PER_SEND = 8;
const MAX_REQUESTS_PER_WAKE = 16;

function wakeState(database: Database.Database, scope: RequestScope, callbackId: string, requestIdentity: string) {
  return prepareCached(database, `
    SELECT count(DISTINCT queued_input_id) AS count, max(request_identity = ?) AS covered
    FROM agent_request_notices
    WHERE tenant_id = ? AND owner_principal_id = ? AND callback_id = ? AND queued_input_id IS NOT NULL
  `).get(requestIdentity, scope.tenantId, scope.principalId, callbackId) as { count: number; covered: number | null };
}

/** Let the ordinary notification through for a new request after the last
 * wake. A delayed notification for the eighth wake itself is still covered. */
export function agentRequestWakeLimitReached(
  database: Database.Database, scope: RequestScope, callbackId: string, requestIdentity: string,
): boolean {
  const { count, covered } = wakeState(database, scope, callbackId, requestIdentity);
  return count >= MAX_WAKES_PER_SEND && !covered;
}

type Receipt = Omit<AgentRequestNotice, "actionable"> & {
  readonly actionable: number;
  readonly inputId: string | null;
  readonly state: string | null;
  readonly registered: number;
};

const receipts = `
  SELECT n.callback_id AS callbackId, n.caller_thread_id AS callerThreadId,
    c.target_thread_id AS workerThreadId, c.state = 'registered' AS registered,
    n.request_identity AS requestIdentity, n.notice_id AS noticeId,
    n.kind, n.actionable, n.queued_input_id AS inputId, q.state
  FROM agent_request_notices n JOIN thread_completion_callbacks c
    ON c.tenant_id = n.tenant_id AND c.owner_principal_id = n.owner_principal_id
    AND c.id = n.callback_id AND c.caller_thread_id = n.caller_thread_id
  LEFT JOIN queued_inputs q ON q.tenant_id = n.tenant_id AND q.owner_principal_id = n.owner_principal_id
    AND q.application_thread_id = n.caller_thread_id AND q.id = n.queued_input_id
  WHERE n.tenant_id = ? AND n.owner_principal_id = ?
`;

function matches(row: Receipt, live: AgentRequestNotice) {
  return row.registered === 1 && row.callbackId === live.callbackId &&
    row.workerThreadId === live.workerThreadId && row.callerThreadId === live.callerThreadId &&
    row.requestIdentity === live.requestIdentity && row.noticeId === live.noticeId &&
    row.kind === live.kind && row.actionable === Number(live.actionable);
}

/**
 * The live reader proves ownership. These receipts only deduplicate and
 * schedule delivery. Never use a receipt as permission to read or answer.
 */
export class AgentRequestNotices {
  constructor(
    private readonly queue: QueuedInputRepository,
    private readonly list: ListAgentRequests,
  ) {}

  workers(scope: RequestScope): string[] {
    // Scan registered callbacks and the active queue only. Historical
    // completions and accepted wakes are retained indefinitely.
    const workers = prepareCached(this.queue.database, `
      SELECT target_thread_id FROM thread_completion_callbacks
      WHERE tenant_id = @tenant AND owner_principal_id = @principal AND state = 'registered'
      UNION
      SELECT initiating_agent_thread_id FROM queued_inputs
      WHERE tenant_id = @tenant AND owner_principal_id = @principal AND state IN ('pending','retry_wait')
        AND initiating_agent_thread_id IS NOT NULL AND json_extract(input_origin_json, '$.kind') = 'agent_request'
    `).all({ tenant: scope.tenantId, principal: scope.principalId }) as { target_thread_id: string }[];
    return workers.map(row => row.target_thread_id);
  }

  hasPending(scope: RequestScope, callbackId: string): boolean {
    return !!prepareCached(this.queue.database, `
      SELECT 1 FROM agent_request_notices
      WHERE tenant_id = ? AND owner_principal_id = ? AND callback_id = ? AND queued_input_id IS NULL LIMIT 1
    `).get(scope.tenantId, scope.principalId, callbackId);
  }

  /** Record first sight even if the caller is itself blocked. If part of
   * a pending group disappeared, replace the whole unsent group together. */
  observe(scope: RequestScope, workerThreadId: string, now: number) {
    const db = this.queue.database;
    const owner = [scope.tenantId, scope.principalId];
    return db.transaction(() => {
      const live = this.list(scope, workerThreadId);
      const rows = prepareCached(db, receipts + `
        AND c.target_thread_id = ? AND (c.state = 'registered' OR q.state IN ('pending','retry_wait'))
      `).all(...owner, workerThreadId) as Receipt[];
      const cancelled = new Set<string>();
      const cancelledIds = new Set<string>();
      for (const row of rows) {
        if (row.registered && (!live || live.some(item => matches(row, item)))) continue;
        if (!row.inputId) {
          prepareCached(db, `DELETE FROM agent_request_notices WHERE tenant_id = ? AND owner_principal_id = ?
            AND callback_id = ? AND request_identity = ?`).run(...owner, row.callbackId, row.requestIdentity);
        } else if ((row.state === "pending" || row.state === "retry_wait") && !cancelledIds.has(row.inputId)) {
          this.withdraw(scope, row.callerThreadId, row.inputId, now);
          cancelledIds.add(row.inputId);
          cancelled.add(row.callerThreadId);
        }
      }
      const wakes = new Map<string, Set<string>>();
      for (const row of rows) {
        if (!row.inputId || cancelledIds.has(row.inputId)) continue;
        const ids = wakes.get(row.callbackId) ?? new Set<string>();
        ids.add(row.inputId);
        wakes.set(row.callbackId, ids);
      }
      const heads = new Map<string, string>();
      for (const item of live ?? []) {
        if (item.workerThreadId !== workerThreadId || item.callerThreadId === workerThreadId ||
            (wakes.get(item.callbackId)?.size ?? 0) >= MAX_WAKES_PER_SEND) continue;
        const prior = rows.find(row => row.callbackId === item.callbackId && row.requestIdentity === item.requestIdentity);
        if (prior?.inputId && !cancelledIds.has(prior.inputId)) continue;
        if (!prior || prior.inputId || !matches(prior, item)) {
          const inserted = prepareCached(db, `
            INSERT INTO agent_request_notices
              (tenant_id, owner_principal_id, callback_id, request_identity, caller_thread_id, notice_id, kind, actionable)
            SELECT tenant_id, owner_principal_id, id, ?, caller_thread_id, ?, ?, ? FROM thread_completion_callbacks
            WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?
              AND caller_thread_id = ? AND target_thread_id = ? AND state = 'registered'
            ON CONFLICT DO NOTHING
          `).run(item.requestIdentity, item.noticeId, item.kind, Number(item.actionable),
            ...owner, item.callbackId, item.callerThreadId, workerThreadId);
          if (!inserted.changes) continue;
        }
        heads.set(item.callerThreadId, item.callbackId);
      }
      // A second request can acquire evidence later, and a Steer can
      // change ownership. Watch only blocked workers and late evidence.
      const waiting = live?.length !== 0 && !!prepareCached(db, `
        SELECT 1 FROM thread_completion_callbacks
        WHERE tenant_id = ? AND owner_principal_id = ? AND target_thread_id = ? AND state = 'registered' LIMIT 1
      `).get(...owner, workerThreadId);
      return { heads, cancelled, waiting };
    }).immediate();
  }

  /** Recheck after asynchronous planning, inside the queue transaction. */
  pending(scope: RequestScope, callerThreadId: string): AgentRequestNotice[][] {
    const rows = prepareCached(this.queue.database, receipts + `
      AND n.caller_thread_id = ? AND n.queued_input_id IS NULL AND c.state = 'registered'
      ORDER BY c.registered_at, c.id, n.rowid
    `).all(scope.tenantId, scope.principalId, callerThreadId) as Receipt[];
    const groups = new Map<string, AgentRequestNotice[]>();
    const workers = new Map<string, readonly AgentRequestNotice[]>();
    for (const row of rows) {
      const live = workers.get(row.workerThreadId) ?? this.list(scope, row.workerThreadId) ?? [];
      workers.set(row.workerThreadId, live);
      const current = live.find(item => matches(row, item));
      if (!current) continue;
      const group = groups.get(row.callbackId) ?? [];
      group.push(current);
      groups.set(row.callbackId, group);
    }
    return [...groups.values()];
  }

  assign(scope: RequestScope, group: readonly AgentRequestNotice[], inputId: string): void {
    const update = prepareCached(this.queue.database, `
      UPDATE agent_request_notices SET queued_input_id = ? WHERE tenant_id = ? AND owner_principal_id = ?
        AND callback_id = ? AND request_identity = ? AND queued_input_id IS NULL
    `);
    for (const item of group) {
      if (update.run(inputId, scope.tenantId, scope.principalId, item.callbackId, item.requestIdentity).changes !== 1) {
        throw new Error("agent_request_notice_assignment_failed");
      }
    }
  }

  current(scope: RequestScope, item: QueuedInputRecord): boolean {
    const origin = item.inputOrigin;
    if (origin?.kind !== "agent_request") return true;
    const rows = prepareCached(this.queue.database, receipts + " AND n.caller_thread_id = ? AND n.queued_input_id = ?")
      .all(scope.tenantId, scope.principalId, item.applicationThreadId, item.id) as Receipt[];
    const live = this.list(scope, origin.sourceThreadId);
    return !!live && rows.some(row => row.noticeId === origin.noticeId) &&
      rows.every(row => row.workerThreadId === origin.sourceThreadId && live.some(entry => matches(row, entry)));
  }

  /** Only called after proving no native effect, inside the same write transaction. */
  withdraw(scope: RequestScope, caller: string, inputId: string, now: number): void {
    this.queue.cancel(scope, caller, inputId, { now, diagnostic: "The delegated request is no longer current." });
    prepareCached(this.queue.database, `DELETE FROM agent_request_notices
      WHERE tenant_id = ? AND owner_principal_id = ? AND caller_thread_id = ? AND queued_input_id = ?`)
      .run(scope.tenantId, scope.principalId, caller, inputId);
  }
}

export function agentRequestText(
  database: Database.Database, scope: RequestScope, group: readonly AgentRequestNotice[], title: string,
): string {
  const { callbackId, requestIdentity } = group[0]!;
  const { count } = wakeState(database, scope, callbackId, requestIdentity);
  const warning = count + 1 === MAX_WAKES_PER_SEND
    ? "\nThis is the last delegated request notice for this send. Further blocks may require human input."
    : "";
  const requests = group.slice(0, MAX_REQUESTS_PER_WAKE).map(({ noticeId, kind, actionable }) =>
    ({ noticeId, kind, actionable }));
  const worker = group[0]!.workerThreadId;
  const details = JSON.stringify({ threadId: worker, title, requestCount: group.length, requests });
  const inspect = group.length > 1
    ? "Call thread.requests with this threadId to inspect all pending requests."
    : "Call thread.requests with this threadId and noticeId to inspect the request.";
  return `Agent needs input\n${details}\n${group.some(item => item.actionable) ? inspect : "Needs human input."}${warning}`;
}
