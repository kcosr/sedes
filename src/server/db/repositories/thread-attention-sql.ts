export function unacknowledgedCompletionSql(observation: string): string {
  return `(${observation}.attention_created_at IS NOT NULL
    AND ${observation}.acknowledged_at IS NULL)`;
}

export function unacknowledgedWakeSql(principal: string): string {
  return `(${principal}.woke_at IS NOT NULL AND (
    ${principal}.wake_acknowledged_at IS NULL
    OR ${principal}.wake_acknowledged_at < ${principal}.woke_at
  ))`;
}
