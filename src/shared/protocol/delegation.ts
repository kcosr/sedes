import { z } from "zod";
import { threadIdSchema } from "./domain.js";

export const delegationModeSchema = z.enum(["off", "notify", "questions", "decide"]);
export type DelegationMode = z.infer<typeof delegationModeSchema>;

export const requestTools = ["thread.requests", "thread.question.answer", "thread.approval.decide"] as const;

export function requiredDelegationTools(mode: DelegationMode) {
  return requestTools.slice(0, mode === "decide" ? 3 : mode === "questions" ? 2 : 0);
}

// Grants are edited by the signed-in user on a single thread. Ownership and
// the target thread come from the authenticated route, never from the body.
export const updateDelegationSchema = z.strictObject({
  mode: delegationModeSchema,
  expectedRevision: z.int().nonnegative(),
});
export type UpdateDelegation = z.infer<typeof updateDelegationSchema>;

export const delegationSettingsSchema = z.strictObject({
  mode: delegationModeSchema,
  revision: z.int().nonnegative(),
  missingTools: z.array(z.enum(requestTools)).max(requestTools.length),
  recent: z.array(z.strictObject({
    workerThreadId: threadIdSchema,
    workerTitle: z.string().max(4096),
    responderThreadId: threadIdSchema,
    responderTitle: z.string().max(4096),
    decision: z.enum(["allow_once", "deny", "answer"]),
    reason: z.string().max(4096).optional(),
    createdAt: z.iso.datetime(),
    status: z.enum(["accepted", "uncertain", "rejected"]),
  })).max(20),
});
export type DelegationSettings = z.infer<typeof delegationSettingsSchema>;
