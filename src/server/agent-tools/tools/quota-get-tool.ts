import { Type, type Static, type TProperties, type TSchema } from "typebox";
import {
  MAXIMUM_ACCOUNT_USAGE_AGE_MS,
  MAXIMUM_ACCOUNT_USAGE_MODEL_LABEL_LENGTH,
  MAXIMUM_ACCOUNT_USAGE_WINDOWS,
  MAXIMUM_BACKEND_ACCOUNT_USAGES,
} from "../../../shared/protocol/account-usage.js";
import {
  nativeAgentToolName,
  type AgentToolDefinition,
  type TrustedToolInvocationContext,
} from "../contracts/agent-tool-contracts.js";
import { executionBackendKinds } from "../execution/execution-configuration-contracts.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../registry/canonical-agent-tool-manifest.js";
import {
  AGENT_TOOL_JSON_SCHEMA_DIALECT,
  normalizeCanonicalAgentToolSchema,
} from "../schema/canonical-json-schema.js";
import { isoDateSchema, sharedAdapters, targetIdentifierSchema } from "./management-tool-schemas.js";

const object = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false, maxProperties: Object.keys(properties).length });
const enumeration = <const T extends string[]>(values: readonly [...T], description?: string) =>
  Type.Enum(values, {
    type: "string", maxLength: Math.max(...values.map(value => value.length)),
    ...(description ? { description } : {}),
  });
const nullable = <T extends TSchema>(schema: T, description?: string) =>
  Type.Union([schema, Type.Null()], description ? { description } : {});
const percent = Type.Number({ minimum: 0, maximum: 100 });
const seconds = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

const input = object({
  backendId: Type.Optional(Type.String({
    minLength: 1, maxLength: 160,
    description: "Read the configured login for this backend. If threadId is also set, the thread must use this backend.",
  })),
  threadId: Type.Optional(Type.String({
    minLength: 1, maxLength: 160,
    description: "Check this thread's login context. Omit selectors to check the calling thread.",
  })),
  environmentId: Type.Optional(Type.String({
    minLength: 1, maxLength: 160, description: "Bulk query for one authorized environment.",
  })),
  all: Type.Optional(Type.Boolean({
    description: "Set true for all authorized environments. Omit for a specific backend, thread or environment.",
  })),
  kind: Type.Optional(enumeration(["codex_app_server", "claude_agent_sdk", "antigravity"], "Bulk provider filter.")),
  model: Type.Optional(Type.String({
    minLength: 1, maxLength: 160, description: "Model ID for a single backend or thread. Codex reports ordinary account windows only.",
  })),
  refresh: Type.Optional(enumeration(
    ["cached", "if_stale", "always"],
    "Defaults to cached for bulk and if_stale for single reads. A probe can return a provider-cached reading.",
  )),
  maxAgeSeconds: Type.Optional(Type.Integer({
    minimum: 1, maximum: MAXIMUM_ACCOUNT_USAGE_AGE_MS / 1_000,
    description: "Freshness threshold in seconds, valid only with if_stale. Defaults to 300.",
  })),
});

const quotaWindow = object({
  scope: enumeration(["account", "model"]),
  modelLabel: nullable(Type.String({ minLength: 1, maxLength: MAXIMUM_ACCOUNT_USAGE_MODEL_LABEL_LENGTH })),
  selected: Type.Boolean({ description: "This window contributes to effectiveRemainingPercent for the selected context." }),
  durationMinutes: nullable(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  remainingPercent: percent,
  resetsAt: nullable(isoDateSchema),
  resetsInSeconds: nullable(seconds),
});
const observation = object({
  backendId: targetIdentifierSchema,
  environmentId: targetIdentifierSchema,
  label: Type.String({ minLength: 1, maxLength: 240 }),
  kind: enumeration(executionBackendKinds),
  status: enumeration([
    "available", "unsupported", "blocked", "unavailable", "stale", "unverified", "model_unmatched", "timeout",
  ]),
  context: enumeration(["backend", "thread"]),
  source: enumeration(["cached", "probe", "none"]),
  observedAt: nullable(isoDateSchema, "Time of the Sedes observation. The provider can have older data."),
  ageSeconds: nullable(seconds),
  providerMayCache: Type.Boolean(),
  accountFingerprint: nullable(targetIdentifierSchema, "Opaque account comparison value. Null means the account identity is unknown."),
  plan: nullable(Type.String({ minLength: 1, maxLength: 80 })),
  includedUsageAllowed: nullable(Type.Boolean(), "Check separately from status. False rules out included usage. Null means unknown."),
  effectiveRemainingPercent: nullable(percent, "Minimum across selected windows. Null when no current window matches."),
  windows: Type.Array(quotaWindow, { maxItems: MAXIMUM_ACCOUNT_USAGE_WINDOWS }),
});
const output = object({ items: Type.Array(observation, { maxItems: MAXIMUM_BACKEND_ACCOUNT_USAGES }) });

export type QuotaInput = Static<typeof input>;
export type QuotaResult = Static<typeof output>;

export interface QuotaService {
  execute(context: TrustedToolInvocationContext, input: QuotaInput): Promise<QuotaResult>;
}

export function createQuotaGetToolDefinition(service: QuotaService): AgentToolDefinition<QuotaInput, QuotaResult> {
  const manifest = CANONICAL_AGENT_TOOL_MANIFEST["quota.get"];
  const name = nativeAgentToolName(manifest.id);
  return {
    ...manifest,
    inputSchema: normalizeCanonicalAgentToolSchema({ ...input, $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT }),
    outputSchema: normalizeCanonicalAgentToolSchema({ ...output, $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT }),
    requiredCapabilities: [],
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "not_applicable",
      progress: "none",
      maximumInputBytes: 8 * 1_024,
      maximumOutputBytes: 1_024 * 1_024,
      concurrencyClass: "quota_get",
      uncertainExternalOutcome: false,
    },
    exposure: { adapters: ["pi_sdk", "pi_rpc", "mcp", "http", "cli"] },
    adapters: {
      pi: { name, label: manifest.catalog.label, promptSnippet: manifest.description },
      mcp: { name, title: manifest.catalog.label },
      http: { invocation: "inline" },
      cli: { command: manifest.id },
    },
    execute: (input, context) => service.execute(context, input),
  };
}
