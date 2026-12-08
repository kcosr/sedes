import { Type, type Static, type TProperties } from "typebox";
import { DomainError } from "../../domain/errors.js";
import {
  MAX_PENDING_VOICE_REQUESTS,
  MAX_VOICE_REQUEST_ID_LENGTH,
  MAX_VOICE_REQUEST_TEXT_LENGTH,
  MAX_VOICE_RESULT_TEXT_LENGTH,
  type RealtimeVoiceReplyTools,
} from "../../domain/realtime-voice-reply-tools-port.js";
import {
  nativeAgentToolName,
  type AgentToolAdapter,
  type AgentToolDefinition,
  type TrustedToolInvocationContext,
} from "../contracts/agent-tool-contracts.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-agent-tool-request-error.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../registry/canonical-agent-tool-manifest.js";
import {
  AGENT_TOOL_JSON_SCHEMA_DIALECT,
  normalizeCanonicalAgentToolSchema,
} from "../schema/canonical-json-schema.js";
import { sharedAdapters } from "./management-tool-schemas.js";

const closedObject = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false, maxProperties: Object.keys(properties).length });

const rootSchema = (object: ReturnType<typeof closedObject>) =>
  normalizeCanonicalAgentToolSchema({ ...object, $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT });

const requestId = Type.String({
  minLength: 1,
  maxLength: MAX_VOICE_REQUEST_ID_LENGTH,
  description: "Opaque request ID supplied by Sedes for this call.",
});

const listOutput = closedObject({
  requests: Type.Array(closedObject({
    requestId,
    text: Type.String({
      minLength: 1,
      maxLength: MAX_VOICE_REQUEST_TEXT_LENGTH,
      description: "Caller speech delivered to this thread for the request.",
    }),
  }), { maxItems: MAX_PENDING_VOICE_REQUESTS }),
});

const submitInput = closedObject({
  requestIds: Type.Array(requestId, {
    minItems: 1,
    maxItems: MAX_PENDING_VOICE_REQUESTS,
    uniqueItems: true,
    description: "One or more delivered requests addressed by the same answer.",
  }),
  text: Type.String({
    minLength: 1,
    maxLength: MAX_VOICE_RESULT_TEXT_LENGTH,
    description: "One nonblank plain-text answer for the caller. Sedes sends up to 500 tokens to GPT-Live.",
  }),
});

const updateInput = closedObject({
  text: Type.String({
    minLength: 1,
    maxLength: MAX_VOICE_RESULT_TEXT_LENGTH,
    description: "One nonblank plain-text notice. The 500-token budget includes the label Sedes adds.",
  }),
});

const availableAdapters: readonly AgentToolAdapter[] = ["pi_sdk", "pi_rpc", "mcp", "http", "cli"];

function toolContract(id: "voice.list_pending" | "voice.submit_result" | "voice.send_update") {
  const manifest = CANONICAL_AGENT_TOOL_MANIFEST[id];
  const name = nativeAgentToolName(id);
  return {
    ...manifest,
    requiredCapabilities: [],
    exposure: { adapters: availableAdapters },
    adapters: {
      pi: { name, label: manifest.catalog.label, promptSnippet: manifest.description },
      mcp: { name, title: manifest.catalog.label },
      http: { invocation: "inline" as const },
      cli: { command: id },
    },
  };
}

function voiceToolCaller(context: TrustedToolInvocationContext, service?: RealtimeVoiceReplyTools) {
  if (context.subject.kind !== "thread_agent") {
    throw new CanonicalAgentToolRequestError("not_found", "The requested tool is unavailable.");
  }
  if (!service) {
    throw new CanonicalAgentToolRequestError("unavailable", "Realtime voice tools are unavailable.");
  }
  context.abortSignal.throwIfAborted();
  return {
    service,
    scope: { tenantId: context.tenantId, principalId: context.principalId },
    threadId: context.subject.sourceThreadId,
  };
}

export function createRealtimeVoiceReplyToolDefinitions(service?: RealtimeVoiceReplyTools): AgentToolDefinition[] {
  const list: AgentToolDefinition = {
    ...toolContract("voice.list_pending"),
    inputSchema: rootSchema(closedObject({})),
    outputSchema: rootSchema(listOutput),
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "not_applicable",
      progress: "none",
      maximumInputBytes: 128,
      maximumOutputBytes: 256 * 1024,
      concurrencyClass: "realtime_voice_reply",
      uncertainExternalOutcome: false,
    },
    async execute(_input, context) {
      const caller = voiceToolCaller(context, service);
      return caller.service.listPendingVoiceRequests(caller.scope, caller.threadId);
    },
  };
  const submit: AgentToolDefinition<Static<typeof submitInput>> = {
    ...toolContract("voice.submit_result"),
    inputSchema: rootSchema(submitInput),
    outputSchema: rootSchema(closedObject({
      status: Type.String({ enum: ["submitted"], maxLength: "submitted".length }),
    })),
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "supported",
      progress: "none",
      maximumInputBytes: 128 * 1024,
      maximumOutputBytes: 1024,
      concurrencyClass: "realtime_voice_reply",
      uncertainExternalOutcome: true,
    },
    async execute({ requestIds, text }, context) {
      const caller = voiceToolCaller(context, service);
      if (!text.trim() || text.length > MAX_VOICE_RESULT_TEXT_LENGTH) {
        throw new CanonicalAgentToolRequestError("invalid_input", "Supply a nonblank voice result within the text limit.");
      }
      try {
        return await caller.service.submitVoiceResult(caller.scope, caller.threadId, requestIds, text, context.abortSignal);
      } catch (cause) {
        if (cause instanceof DomainError && cause.code === "invalid_transition" && cause.retryable) {
          throw new CanonicalAgentToolRequestError("conflict", cause.message, true);
        }
        throw cause;
      }
    },
  };
  const update: AgentToolDefinition<Static<typeof updateInput>> = {
    ...toolContract("voice.send_update"),
    inputSchema: rootSchema(updateInput),
    outputSchema: rootSchema(closedObject({
      result: Type.Union([
        closedObject({ status: Type.String({ enum: ["accepted"], maxLength: "accepted".length }) }),
        closedObject({
          status: Type.String({ enum: ["noop"], maxLength: "noop".length }),
          reason: Type.String({ enum: ["no_call", "not_ready"], maxLength: "not_ready".length }),
        }),
      ]),
    })),
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "not_applicable",
      progress: "none",
      maximumInputBytes: 128 * 1024,
      maximumOutputBytes: 1024,
      concurrencyClass: "realtime_voice_update",
      uncertainExternalOutcome: true,
    },
    async execute({ text }, context) {
      const caller = voiceToolCaller(context, service);
      if (!text.trim() || text.length > MAX_VOICE_RESULT_TEXT_LENGTH) {
        throw new CanonicalAgentToolRequestError("invalid_input", "Supply a nonblank voice update within the text limit.");
      }
      try {
        const result = await caller.service.sendVoiceUpdate(caller.scope, text, context.abortSignal);
        return { result };
      } catch (cause) {
        if (cause instanceof DomainError) {
          switch (cause.code) {
            case "bad_request":
              throw new CanonicalAgentToolRequestError("invalid_input", cause.message);
            case "runtime_unavailable":
              throw new CanonicalAgentToolRequestError("unavailable", cause.message, cause.retryable);
            case "operation_outcome_uncertain":
              throw new CanonicalAgentToolRequestError("uncertain_outcome", cause.message);
          }
        }
        throw cause;
      }
    },
  };
  return [list, submit, update];
}
