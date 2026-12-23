import { createHash } from "node:crypto";
import type { SteerTurnInput, SubmitTurnInput } from "../../contracts.js";

/** Keep the journal's existing request identity. The Submit form always
 * hashes the same payload independently of the original steering target. */
export function nativeSubmissionRequestHash(input: SubmitTurnInput | SteerTurnInput, mode: "submit" | "steer"): string {
  const target = mode === "steer" && "target" in input ? input.target : undefined;
  return createHash("sha256").update(JSON.stringify({
    mode, mutationId: input.mutationId, reconciliationToken: input.reconciliationToken,
    text: input.text, target, selectedSkillId: input.selectedSkillId,
    contextExcerpts: input.contextExcerpts, taskContexts: input.taskContexts, attachments: input.attachments,
  })).digest("hex");
}

/** Only an exact, live pre-intent refusal can authorize this one change of
 * request hash. A recovered not_applied receipt conveys no such authority. */
export function staleSteerReceipt(
  steer: { readonly requestHash: string; readonly prepareAttempt: number },
  submitRequestHash: string,
) {
  return {
    outcome: "not_applied", reason: "target_no_longer_active",
    steerRequestHash: steer.requestHash, prepareAttempt: steer.prepareAttempt, submitRequestHash,
  } as const;
}
