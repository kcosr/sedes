import type { InventoryWakeReason } from "../../db/repositories/inventory-repository.js";
import {
  unacknowledgedCompletionSql,
  unacknowledgedWakeSql,
} from "../../db/repositories/thread-attention-sql.js";

// Archived threads leave the sidebar even if their completion receipts remain.
const unseenCompletionSql = `(principal.inventory_state <> 'archived' AND EXISTS (
  SELECT 1 FROM submission_completion_observations AS completion
  WHERE completion.tenant_id = principal.tenant_id
    AND completion.owner_principal_id = principal.principal_id
    AND completion.application_thread_id = principal.thread_id
    AND ${unacknowledgedCompletionSql("completion")}
))`;
const pendingWakeSql = unacknowledgedWakeSql("principal");

export const agentThreadHasUnseenUpdateSql = `(${unseenCompletionSql} OR ${pendingWakeSql})`;
export const agentThreadAttentionColumns = `
  ${unseenCompletionSql} AS unseenCompletion,
  CASE WHEN ${pendingWakeSql} THEN principal.woke_at END AS pendingWakeAt,
  principal.wake_reason AS wakeReason,
  principal.wake_reminder_text AS wakeReminderText`;

export interface AgentThreadAttentionRow {
  readonly unseenCompletion: 0 | 1;
  readonly pendingWakeAt: number | null;
  readonly wakeReason: InventoryWakeReason | null;
  readonly wakeReminderText: string | null;
}

export interface AgentThreadAttentionFields {
  readonly unseenCompletion?: true;
  readonly wake?: {
    readonly wokeAt: string;
    readonly reason: InventoryWakeReason;
    readonly reminderText?: string;
  };
}

export function projectAgentThreadAttention(
  row: AgentThreadAttentionRow,
): AgentThreadAttentionFields {
  const { unseenCompletion, pendingWakeAt, wakeReason, wakeReminderText } = row;
  return {
    ...(unseenCompletion === 1 ? { unseenCompletion: true } : {}),
    ...(pendingWakeAt !== null && wakeReason !== null
      ? {
          wake: {
            wokeAt: new Date(pendingWakeAt).toISOString(),
            reason: wakeReason,
            ...(wakeReminderText === null ? {} : { reminderText: wakeReminderText }),
          },
        }
      : {}),
  };
}
