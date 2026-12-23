export const retryOnInputAcceptanceMigration = {
  version: 207,
  name: "retry_on_input_acceptance",
  sql: `
ALTER TABLE model_failure_retry_state DROP COLUMN last_input_sequence;
`,
} as const;
