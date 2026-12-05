import { z } from "zod";
import { AGENT_TOOL_CLI_CAPABILITY } from "../agent-tool-cli-protocol/capability.js";
import {
  agentToolCatalogSummariesSchema,
  agentToolCliErrorSchema,
  agentToolCliToolIdSchema,
  agentToolDescriptionSchema,
  agentToolInvocationResultSchema,
  createAgentToolInvocationRequestSchema,
} from "../agent-tool-cli-protocol/index.js";
import { defineSidecarOperation } from "./operation-registry.js";

const routeBindingSchema = z.strictObject({backendInstanceId:z.string().min(1).max(256),backendGeneration:z.number().int().positive(),capabilityGeneration:z.number().int().positive()});
export type AgentToolRouteBinding = z.infer<typeof routeBindingSchema>;
const sourceCapabilitySchema = z
  .string()
  .min(32)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/u);
const sourceCapabilityRequestSchema = z.strictObject({
  sourceCapability: sourceCapabilitySchema,
    routeBinding:routeBindingSchema.optional(),
});
const errorResultSchema = z.strictObject({
  outcome: z.literal("error"),
  error: agentToolCliErrorSchema,
});
const toolIdsSchema = z
  .array(agentToolCliToolIdSchema)
  .min(1)
  .max(16)
  .superRefine((toolIds, context) => {
    if (new Set(toolIds).size !== toolIds.length) {
      context.addIssue({ code: "custom", message: "Tool IDs must be unique." });
    }
  });

export const agentToolsCatalogOperation = defineSidecarOperation({
  ...AGENT_TOOL_CLI_CAPABILITY,
  operation: "catalog.list",
  lane: "operation",
  maximumDeadlineMilliseconds: 30_000,
  requestSchema: sourceCapabilityRequestSchema,
  responseSchema: z.discriminatedUnion("outcome", [
    z.strictObject({
      outcome: z.literal("ok"),
      tools: agentToolCatalogSummariesSchema,
    }),
    errorResultSchema,
  ]),
});

export const agentToolsDescribeOperation = defineSidecarOperation({
  ...AGENT_TOOL_CLI_CAPABILITY,
  operation: "catalog.describe",
  lane: "operation",
  maximumDeadlineMilliseconds: 30_000,
  requestSchema: z.strictObject({
    sourceCapability: sourceCapabilitySchema,
    routeBinding:routeBindingSchema.optional(),
    toolIds: toolIdsSchema,
  }),
  responseSchema: z.discriminatedUnion("outcome", [
    z.strictObject({
      outcome: z.literal("ok"),
      tools: z.array(agentToolDescriptionSchema).min(1).max(16).readonly(),
    }),
    errorResultSchema,
  ]),
});

export const agentToolsInvokeOperation = defineSidecarOperation({
  ...AGENT_TOOL_CLI_CAPABILITY,
  operation: "tool.invoke",
  lane: "operation",
  maximumDeadlineMilliseconds: "caller_abort",
  requestSchema: createAgentToolInvocationRequestSchema.safeExtend({
    sourceCapability: sourceCapabilitySchema,
    routeBinding:routeBindingSchema.optional(),
  }),
  responseSchema: z.discriminatedUnion("outcome", [
    z.strictObject({
      outcome: z.literal("ok"),
      result: agentToolInvocationResultSchema,
    }),
    errorResultSchema,
  ]),
});

export const agentToolsV8Operations = Object.freeze([
  agentToolsCatalogOperation,
  agentToolsDescribeOperation,
  agentToolsInvokeOperation,
]);
