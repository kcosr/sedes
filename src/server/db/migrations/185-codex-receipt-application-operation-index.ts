import type { DatabaseMigration } from "../migrate.js";

export const codexReceiptApplicationOperationIndexMigration: DatabaseMigration = {
  version: 185,
  name: "codex_receipt_application_operation_index",
  sql: `
CREATE INDEX codex_receipts_by_application_operation ON codex_runtime_receipts(
  tenant_id, principal_id, application_thread_id, kind, application_operation_id
);
`,
};
