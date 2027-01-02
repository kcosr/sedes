import { Type, type Static, type TProperties } from "typebox";
import { mutationIdSchema } from "../../../shared/protocol/domain.js";
import {
  browserQuestionnaireAnswerSchema,
  INTERACTION_LIMITS,
} from "../../../shared/protocol/interactions.js";
import { PAYLOAD_LIMITS } from "../../../shared/protocol/payload.js";
import {
  NONBLOCKING_QUESTIONS_MAXIMUM_OPTION_BYTES,
  NONBLOCKING_QUESTIONS_MAXIMUM_OPTIONS,
  NONBLOCKING_QUESTIONS_MAXIMUM_QUESTIONS,
  NONBLOCKING_QUESTIONS_MAXIMUM_TITLE_BYTES,
  respondToQuestionRequestSchema,
} from "../../../shared/protocol/questions.js";
import {
  nativeAgentToolName,
  type AgentToolDefinition,
  type TrustedToolInvocationContext,
} from "../contracts/agent-tool-contracts.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-agent-tool-request-error.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../registry/canonical-agent-tool-manifest.js";
import {
  AGENT_TOOL_JSON_SCHEMA_DIALECT,
  normalizeCanonicalAgentToolSchema,
} from "../schema/canonical-json-schema.js";
import { sharedAdapters, targetIdentifierSchema as id } from "./management-tool-schemas.js";

export const MAX_DELEGATED_REQUESTS = 8;
export const MAX_DELEGATED_REQUEST_OUTPUT_BYTES = 512 * 1024;

const object = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false, maxProperties: Object.keys(properties).length });
const enumeration = <const T extends string[]>(values: readonly [...T]) =>
  Type.Enum(values, { type: "string", maxLength: Math.max(...values.map(value => value.length)) });
const root = (schema: ReturnType<typeof object>) =>
  normalizeCanonicalAgentToolSchema({ ...schema, $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT });

const handle = Type.String({
  minLength: 1, maxLength: 512,
  description: "Opaque handle from thread.requests for this exact worker request.",
});
const displayText = Type.String({ maxLength: PAYLOAD_LIMITS.displayTextCharacters });
const option = object({ id, label: displayText, description: Type.Optional(displayText) });
const question = object({
  id, header: displayText, prompt: displayText,
  input: Type.Union([
    object({ kind: enumeration(["text"]) }),
    object({
      kind: enumeration(["single_choice"]),
      options: Type.Array(option, { minItems: 1, maxItems: INTERACTION_LIMITS.questionnaireOptionsPerQuestion }),
      other: Type.Optional(option),
      allowNote: Type.Boolean(),
    }),
  ]),
});
const index = Type.Integer({ minimum: 0, maximum: NONBLOCKING_QUESTIONS_MAXIMUM_QUESTIONS - 1 });
const revision = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const inboxLimits = { minItems: 1, maxItems: NONBLOCKING_QUESTIONS_MAXIMUM_QUESTIONS };
const questionnaireLimits = { minItems: 1, maxItems: INTERACTION_LIMITS.questionnaireQuestions };
const inboxQuestion = object({
  index, title: Type.String({ minLength: 1, maxLength: NONBLOCKING_QUESTIONS_MAXIMUM_TITLE_BYTES }),
  options: Type.Union([
    Type.Array(Type.String({ minLength: 1, maxLength: NONBLOCKING_QUESTIONS_MAXIMUM_OPTION_BYTES }),
      { minItems: 1, maxItems: NONBLOCKING_QUESTIONS_MAXIMUM_OPTIONS }),
    Type.Null(),
  ]),
});
const requestsInput = object({ threadId: id, noticeId: Type.Optional(id) });
const requestsOutput = object({
  requests: Type.Array(Type.Union([
    object({ kind: enumeration(["human_only"]), blocking: Type.Boolean() }),
    object({
      kind: enumeration(["approval"]), blocking: Type.Boolean(), handle,
      command: Type.String({ minLength: 1, maxLength: PAYLOAD_LIMITS.textCharacters }),
      cwd: Type.Optional(displayText),
      blockedPath: Type.Optional(Type.String({
        minLength: 1, maxLength: PAYLOAD_LIMITS.displayTextCharacters,
        description: "Path that triggered the permission request, when supplied by the worker.",
      })),
    }),
    object({
      kind: enumeration(["questionnaire"]), blocking: Type.Boolean(), handle,
      questions: Type.Array(question, questionnaireLimits),
    }),
    object({
      kind: enumeration(["inbox"]), blocking: Type.Boolean(), handle,
      revision, questions: Type.Array(inboxQuestion, inboxLimits),
    }),
  ]), { maxItems: MAX_DELEGATED_REQUESTS }),
  hasMore: Type.Boolean(),
});
const writeTarget = {
  threadId: id, handle,
  mutationId: Type.String({
    minLength: 36, maxLength: 36,
    description: "New UUID for this response. Reuse only when retrying the identical response.",
  }),
};
const approvalInput = object({
  ...writeTarget, decision: enumeration(["allow_once", "deny"]),
  reason: Type.String({ minLength: 1, maxLength: 512 }),
});
const questionnaireAnswer = object({
  questionId: id,
  answer: Type.Union([
    object({
      kind: enumeration(["single_choice"]), selectedOptionId: id,
      note: Type.Optional(Type.String({ maxLength: PAYLOAD_LIMITS.textCharacters })),
    }),
    object({
      kind: enumeration(["text"]),
      value: Type.String({ minLength: 1, maxLength: PAYLOAD_LIMITS.textCharacters }),
    }),
  ]),
});
const answerInput = object({
  ...writeTarget,
  response: Type.Union([
    object({
      kind: enumeration(["questionnaire"]),
      answers: Type.Array(questionnaireAnswer, questionnaireLimits),
    }),
    object({
      kind: enumeration(["inbox"]), revision,
      answers: Type.Array(object({
        questionIndex: index, answer: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
      }), inboxLimits),
    }),
  ]),
});
const responseOutput = object({
  status: enumeration(["completed", "recovery_required", "admitted"]),
  deliveryOperationId: Type.Optional(id),
  deliveryState: Type.Optional(enumeration(["pending", "accepted", "failed", "cancelled"])),
});

export type ThreadRequestsInput = Static<typeof requestsInput>;
export type ThreadRequestsResult = Static<typeof requestsOutput>;
export type DelegatedRequest = ThreadRequestsResult["requests"][number];
export type ThreadApprovalInput = Static<typeof approvalInput>;
export type ThreadAnswerInput = Static<typeof answerInput>;
export type ThreadResponseResult = Static<typeof responseOutput>;

export interface DelegatedRequestTools {
  requests(input: ThreadRequestsInput, context: TrustedToolInvocationContext): Promise<ThreadRequestsResult>;
  decide(input: ThreadApprovalInput, context: TrustedToolInvocationContext): Promise<ThreadResponseResult>;
  answer(input: ThreadAnswerInput, context: TrustedToolInvocationContext): Promise<ThreadResponseResult>;
}

function contract(id: "thread.requests" | "thread.approval.decide" | "thread.question.answer") {
  const manifest = CANONICAL_AGENT_TOOL_MANIFEST[id];
  const name = nativeAgentToolName(id);
  const write = id !== "thread.requests";
  return {
    ...manifest,
    requiredCapabilities: [],
    exposure: { adapters: ["pi_sdk", "pi_rpc", "mcp", "http", "cli"] },
    adapters: {
      pi: { name, label: manifest.catalog.label, promptSnippet: manifest.description },
      mcp: { name, title: manifest.catalog.label },
      http: { invocation: "inline" },
      cli: { command: id },
    },
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: !write,
      idempotency: write ? "required" : "not_applicable",
      progress: "none",
      maximumInputBytes: id === "thread.question.answer" ? 1024 * 1024 : 8 * 1024,
      maximumOutputBytes: write ? 2048 : MAX_DELEGATED_REQUEST_OUTPUT_BYTES,
      concurrencyClass: "delegated_requests",
      uncertainExternalOutcome: write,
    },
  } as const;
}

function validateTarget(
  input: ThreadRequestsInput | ThreadApprovalInput | ThreadAnswerInput,
  context: TrustedToolInvocationContext,
) {
  context.abortSignal.throwIfAborted();
  if (context.subject.kind !== "thread_agent" || context.subject.sourceThreadId === input.threadId) {
    throw new CanonicalAgentToolRequestError("permission_denied", "Only a coordinator can respond to a different worker.");
  }
  if (!input.threadId.trim() || ("noticeId" in input && !input.noticeId?.trim()) ||
    ("handle" in input && (!input.handle.trim() || !mutationIdSchema.safeParse(input.mutationId).success))) {
    throw new CanonicalAgentToolRequestError("invalid_input", "Provide nonblank IDs and a valid UUID for mutations.");
  }
}

function validateAnswers(response: ThreadAnswerInput["response"]) {
  if (response.kind === "inbox") {
    const { revision, answers } = response;
    if (!respondToQuestionRequestSchema.safeParse({ revision, answers }).success) {
      throw new CanonicalAgentToolRequestError("invalid_input", "Provide bounded nonblank answers for distinct inbox indices.");
    }
    return;
  }
  const { answers } = response;
  if (new Set(answers.map(({ questionId }) => questionId)).size !== answers.length ||
    answers.some(entry => !browserQuestionnaireAnswerSchema.safeParse(entry).success ||
      !entry.questionId.trim() || (entry.answer.kind === "text"
        ? !entry.answer.value.trim() : !entry.answer.selectedOptionId.trim()))) {
    throw new CanonicalAgentToolRequestError("invalid_input", "Provide one nonblank answer per question.");
  }
}

export function createDelegatedRequestToolDefinitions(service: DelegatedRequestTools): AgentToolDefinition[] {
  const requests: AgentToolDefinition<ThreadRequestsInput, ThreadRequestsResult> = {
    ...contract("thread.requests"),
    inputSchema: root(requestsInput),
    outputSchema: root(requestsOutput),
    async execute(input, context) {
      validateTarget(input, context);
      return service.requests(input, context);
    },
  };
  const decide: AgentToolDefinition<ThreadApprovalInput, ThreadResponseResult> = {
    ...contract("thread.approval.decide"),
    inputSchema: root(approvalInput),
    outputSchema: root(responseOutput),
    async execute(input, context) {
      validateTarget(input, context);
      if (!input.reason.trim() || input.reason.length > 512) {
        throw new CanonicalAgentToolRequestError("invalid_input", "Give a nonblank reason of up to 512 characters.");
      }
      return service.decide(input, context);
    },
  };
  const answer: AgentToolDefinition<ThreadAnswerInput, ThreadResponseResult> = {
    ...contract("thread.question.answer"),
    inputSchema: root(answerInput),
    outputSchema: root(responseOutput),
    async execute(input, context) {
      validateTarget(input, context);
      validateAnswers(input.response);
      return service.answer(input, context);
    },
  };
  return [requests, decide, answer];
}
