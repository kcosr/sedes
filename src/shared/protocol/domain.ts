import { z } from "zod";

export const backendBrandSchema = z.enum(["pi", "codex", "claude", "grok", "opencode", "antigravity"]);
export type BackendBrand = z.infer<typeof backendBrandSchema>;

const opaqueIdPattern = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export const opaqueIdSchema = z.string().min(1).max(128).regex(opaqueIdPattern);
export const applicationEntityIdSchema = z.string().min(1).max(160);
export const threadIdSchema = z.uuid();
export const threadInventoryStateSchema = z.enum(["active", "snoozed", "parked", "settled", "archived"]);
export const workspaceIdSchema = z.uuid();
export const projectIdSchema = z.uuid();
export const environmentIdSchema = z.uuid();
export const stashIdSchema = z.uuid();
export const taskIdSchema = z.uuid();
export const outputArtifactIdSchema = z
  .uuid()
  .regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
export const mutationIdSchema = z.uuid();
export const applicationTurnIdSchema = z.string().min(1).max(160);

/** Project names are bounded in code points, as SQLite length() counts them. */
export const MAXIMUM_PROJECT_NAME_LENGTH = 240;
export const projectNameSchema = z
  .string()
  .min(1)
  .refine(
    (name) => [...name].length <= MAXIMUM_PROJECT_NAME_LENGTH,
    `A project name must contain at most ${MAXIMUM_PROJECT_NAME_LENGTH} characters.`,
  );

export const automationRunModeSchema = z.enum(["same_thread", "clone"]);
export type AutomationRunMode = z.infer<typeof automationRunModeSchema>;

export const automationScheduleKindSchema = z.enum([
  "date_time",
  "interval",
  "cron",
]);
export type AutomationScheduleKind = z.infer<
  typeof automationScheduleKindSchema
>;

export const automationMisfirePolicySchema = z.enum(["coalesce", "skip"]);
export type AutomationMisfirePolicy = z.infer<
  typeof automationMisfirePolicySchema
>;

export const automationDefinitionStatusSchema = z.enum(["enabled", "paused", "exhausted"]);
export type AutomationDefinitionStatus = z.infer<
  typeof automationDefinitionStatusSchema
>;

export const automationRunStateSchema = z.enum([
  "deferred",
  "cancelled",
  "claimed",
  "dispatching",
  "queued",
  "running",
  "completed",
  "failed",
  "skipped",
  "uncertain",
]);
export type AutomationRunState = z.infer<typeof automationRunStateSchema>;

/**
 * How the agent turn an automation run started ended, from the completion
 * rail. Recorded once; a delivered run has none until its turn settles.
 */
export const automationTurnOutcomeSchema = z.enum([
  "completed",
  "interrupted",
  "failed",
]);
export type AutomationTurnOutcome = z.infer<typeof automationTurnOutcomeSchema>;

/** Run-history filter: `problems` is failed or uncertain runs, or a failed turn. */
export const automationRunFilterSchema = z.enum(["all", "problems", "skipped"]);
export type AutomationRunFilter = z.infer<typeof automationRunFilterSchema>;

export const environmentAvailabilitySchema = z.enum([
  "available",
  "unavailable",
]);
export type EnvironmentAvailability = z.infer<
  typeof environmentAvailabilitySchema
>;

export const environmentSummarySchema = z.object({
  id: environmentIdSchema,
  label: z.string().min(1).max(120),
  availability: environmentAvailabilitySchema,
  diagnosticCode: z.string().max(120).nullable(),
  revision: z.number().int().nonnegative(),
});
export type EnvironmentSummary = z.infer<typeof environmentSummarySchema>;

export const workspaceSummarySchema = z.object({
  id: workspaceIdSchema,
  environmentId: environmentIdSchema,
  displayName: z.string().min(1).max(240),
  displayPath: z.string().min(1).max(4096),
  availability: environmentAvailabilitySchema,
  trustState: z.enum(["trusted", "untrusted"]),
  revision: z.number().int().nonnegative(),
});
export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;
