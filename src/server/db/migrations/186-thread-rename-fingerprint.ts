import { createHash } from "node:crypto";
import type { DatabaseMigration } from "../migrate.js";

export const threadRenameFingerprintMigration: DatabaseMigration = {
  version: 186,
  name: "thread_rename_fingerprint",
  preflight(database) {
    database.function("sedes_rename_fingerprint_186", { deterministic: true }, (threadId: string, titleJson: string) => {
      const title: string = JSON.parse(titleJson);
      return createHash("sha256").update(JSON.stringify(["rename_thread", threadId, title])).digest("hex");
    });
  },
  sql: `
UPDATE mutation_receipts SET request_fingerprint = sedes_rename_fingerprint_186(thread_id, result_json -> '$.title')
WHERE operation_kind = 'rename_thread' AND result_code = 'completed' AND replayable = 1
  AND json_type(result_json, '$.title') = 'text';

-- An uncertain native rename must still match retries so its outcome can be reconciled.
UPDATE mutation_receipts SET request_fingerprint = sedes_rename_fingerprint_186(thread_id, result_json -> '$.operation.title')
WHERE operation_kind = 'conversation_rename' AND result_code IN ('prepared', 'uncertain', 'accepted')
  AND json_extract(result_json, '$.version') = 1 AND json_extract(result_json, '$.action') = 'rename'
  AND json_type(result_json, '$.operation.title') = 'text';
`,
};
