/** Immutable with the rest of the snapshot, including in a fork without queue rows. */
export const deliveryBatchSnapshotsMigration = {
  version: 212,
  name: "delivery_batch_snapshots",
  sql: `
ALTER TABLE delivery_input_snapshots ADD COLUMN batch_members_json TEXT CHECK (
  batch_members_json IS NULL OR (
    length(CAST(batch_members_json AS BLOB)) <= 16777216
    AND json_valid(batch_members_json)
    AND json_type(batch_members_json) = 'array'
    AND json_array_length(batch_members_json) BETWEEN 2 AND 500
    AND origin_json IS NULL AND selected_skill_id IS NULL AND has_thread_reference_body = 0
    AND json_array_length(context_excerpts_json) = 0
    AND json_array_length(task_contexts_json) = 0
    AND json_array_length(attachments_json) = 0
  )
);
`,
} as const;
