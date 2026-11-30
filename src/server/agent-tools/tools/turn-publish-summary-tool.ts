import { Type } from "typebox";
import type { TurnSummaryService } from "../../domain/turn-summary-service.js";
import type { AgentToolDefinition } from "../contracts/agent-tool-contracts.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../registry/canonical-agent-tool-manifest.js";
import {
  AGENT_TOOL_JSON_SCHEMA_DIALECT,
  normalizeCanonicalAgentToolSchema,
} from "../schema/canonical-json-schema.js";
import { sharedAdapters } from "./management-tool-schemas.js";

export function createTurnPublishSummaryToolDefinition(
  service: Pick<TurnSummaryService, "publish">,
): AgentToolDefinition {
  const manifest = CANONICAL_AGENT_TOOL_MANIFEST["turn.publish_summary"];
  const object = (fields: Parameters<typeof Type.Object>[0]) =>
    Type.Object(fields, { additionalProperties: false, maxProperties: Object.keys(fields).length });
  const schema = (fields: Parameters<typeof Type.Object>[0]) =>
    normalizeCanonicalAgentToolSchema({ ...object(fields), $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT });
  return {
    ...manifest,
    inputSchema: schema({
      deliveryId: Type.String({
        minLength: 1,
        maxLength: 160,
        description: "Delivery ID in the incoming notification.",
      }),
      result: Type.Union([
        object({
          kind: Type.String({ enum: ["summary"], maxLength: 7 }),
          text: Type.String({
            minLength: 1,
            maxLength: 16_384,
            description: "Nonblank summary text with optional Markdown, at most 16 KiB UTF-8 and 32 KiB as a JSON string.",
          }),
        }),
        object({ kind: Type.String({ enum: ["use_original"], maxLength: 12 }) }),
      ]),
    }),
    outputSchema: schema({
      turnId: Type.String({ minLength: 1, maxLength: 160 }),
      available: Type.Boolean(),
      revision: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    }),
    requiredCapabilities: [],
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "supported",
      progress: "none",
      maximumInputBytes: 34 * 1024,
      maximumOutputBytes: 1024,
      concurrencyClass: "turn_summary",
      uncertainExternalOutcome: true,
    },
    exposure: { adapters: ["pi_sdk", "pi_rpc", "mcp", "http", "cli"] },
    adapters: {
      pi: {
        name: "sedes_turn_publish_summary",
        label: manifest.catalog.label,
        promptSnippet: manifest.description,
      },
      mcp: { name: "sedes_turn_publish_summary", title: manifest.catalog.label },
      http: { invocation: "inline" },
      cli: { command: manifest.id },
    },
    execute: (input, context) => service.publish(input, context),
  };
}
