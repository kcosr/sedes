import { Type } from "typebox";
import {
  TASK_DETAILS_MAX_CHARACTERS,
  TASK_FILES_MAX_COUNT,
  TASK_FILE_MAX_PATH_BYTES,
  TASK_QUERY_MAX_CHARACTERS,
} from "../../../shared/protocol/tasks.js";
import { SAVED_AGENT_NAME_MAX_CHARACTERS } from "../../../shared/protocol/saved-agents.js";
import { inventoryWakeReasons } from "../../db/repositories/inventory-repository.js";
import { AGENT_TOOL_JSON_SCHEMA_DIALECT } from "../schema/canonical-json-schema.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-agent-tool-request-error.js";

export const identifierSchema = Type.String({ minLength: 1, maxLength: 128 });
export const targetIdentifierSchema = Type.String({
  minLength: 1,
  maxLength: 160,
});
export const cursorSchema = Type.String({ minLength: 1, maxLength: 2_048 });
export const pageSizeSchema = Type.Integer({ minimum: 1, maximum: 100 });
export const isoDateSchema = Type.String({ minLength: 20, maxLength: 40 });
export const threadTitleSchema = Type.String({ minLength: 1, maxLength: 240 });
export const threadGroupIdToolSchema = Type.String({
  minLength: 36, maxLength: 36, description: "Thread Group UUID.",
});
export const threadGroupSummaryToolSchema = Type.Object(
  { id: threadGroupIdToolSchema, name: Type.String({ minLength: 1, maxLength: 120 }) },
  { additionalProperties: false, maxProperties: 2 },
);
export const threadGroupMembershipToolSchema = Type.Union([threadGroupSummaryToolSchema, Type.Null()], {
  description: "The current user's Group for this thread, or null when ungrouped.",
});
export const threadCreationOutputProperties = {
  createdBy: Type.Optional(Type.Union([
    Type.Object({
      kind: Type.String({ enum: ["thread"], maxLength: 6 }),
      threadId: identifierSchema,
      title: threadTitleSchema,
    }, { additionalProperties: false, maxProperties: 3 }),
    Type.Object({
      kind: Type.String({ enum: ["principal_client"], maxLength: 16 }),
    }, { additionalProperties: false, maxProperties: 1 }),
  ], { description: "Tool caller that created this draft, when recorded and visible." })),
  savedAgent: Type.Optional(Type.Object({
    id: Type.String({ minLength: 36, maxLength: 36 }),
    name: Type.String({ minLength: 1, maxLength: SAVED_AGENT_NAME_MAX_CHARACTERS }),
  }, {
    additionalProperties: false,
    maxProperties: 2,
    description: "Saved Agent ID and name at thread creation, when recorded.",
  })),
};
export const threadSnoozeOutputProperties = {
  snoozedUntil: Type.Optional(
    Type.String({
      minLength: 20,
      maxLength: 40,
      description: "ISO timestamp of the wake deadline, present when snoozed.",
    }),
  ),
  wakeReminder: Type.Optional(
    Type.Union([Type.String({ minLength: 1, maxLength: 1_000 }), Type.Null()], {
      description: "Reminder text, or null when snoozed without a reminder.",
    }),
  ),
};
export const threadAttentionOutputProperties = {
  unseenCompletion: Type.Optional(Type.Boolean({
    description: "True when the thread has an unacknowledged completion. Omitted otherwise.",
  })),
  wake: Type.Optional(Type.Object(
    {
      wokeAt: isoDateSchema,
      reason: Type.String({ enum: [...inventoryWakeReasons], maxLength: 11 }),
      reminderText: Type.Optional(Type.String({ minLength: 1, maxLength: 1_000 })),
    },
    {
      additionalProperties: false,
      maxProperties: 3,
      description: "An unacknowledged wake notice with the original reminder text when present.",
    },
  )),
};
export const taskTitleSchema = Type.String({ minLength: 1, maxLength: 240 });
export const taskDetailsSchema = Type.String({
  maxLength: TASK_DETAILS_MAX_CHARACTERS,
});
export const taskQuerySchema = Type.String({
  minLength: 1,
  maxLength: TASK_QUERY_MAX_CHARACTERS,
  description:
    "Nonblank ASCII-case-insensitive substring matched against task titles and details; non-ASCII characters match exactly.",
});
export const taskFilesSchema = Type.Array(
  Type.String({
    minLength: 1,
    maxLength: TASK_FILE_MAX_PATH_BYTES,
    description:
      "Absolute POSIX metadata path; the authoritative task protocol also enforces the 4096-byte UTF-8 limit and rejects NUL.",
  }),
  { maxItems: TASK_FILES_MAX_COUNT, uniqueItems: true },
);

export const taskScopeSchema = Type.Union([
  Type.Object(
    { kind: Type.String({ enum: ["global"], maxLength: 9 }) },
    { additionalProperties: false, maxProperties: 1 },
  ),
  Type.Object(
    {
      kind: Type.String({ enum: ["project"], maxLength: 9 }),
      projectId: identifierSchema,
    },
    { additionalProperties: false, maxProperties: 2 },
  ),
  Type.Object(
    {
      kind: Type.String({ enum: ["thread"], maxLength: 9 }),
      threadId: identifierSchema,
    },
    { additionalProperties: false, maxProperties: 2 },
  ),
]);

export const taskTargetScopeSchema = Type.Union([
  Type.Object(
    { kind: Type.String({ enum: ["global"], maxLength: 9 }) },
    { additionalProperties: false, maxProperties: 1 },
  ),
  Type.Object(
    {
      kind: Type.String({ enum: ["project"], maxLength: 9 }),
      projectId: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 128,
          description:
            "Defaults to the caller's project. A project spans its locations: directories on one or more hosts.",
        }),
      ),
    },
    { additionalProperties: false, maxProperties: 2 },
  ),
  Type.Object(
    {
      kind: Type.String({ enum: ["thread"], maxLength: 9 }),
      threadId: Type.Optional(identifierSchema),
    },
    { additionalProperties: false, maxProperties: 2 },
  ),
]);

export const taskPinnedDescription =
  "Pinned tasks sort first within their section. Completing a task unpins it.";
export const taskBacklogDescription =
  "Backlog tasks are open but not current work. Completing a task takes it out of the backlog.";

const taskOutputProperties = {
  id: identifierSchema,
  scope: taskScopeSchema,
  title: taskTitleSchema,
  details: taskDetailsSchema,
  pinned: Type.Boolean({ description: taskPinnedDescription }),
  backlog: Type.Boolean({ description: taskBacklogDescription }),
  files: taskFilesSchema,
  completedAt: Type.Union([isoDateSchema, Type.Null()]),
  revision: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
} as const;

export const nestedTaskOutputSchema = Type.Object(
  {
    ...taskOutputProperties,
    associatedProjectId: Type.Union([identifierSchema, Type.Null()], {
      description:
        "Read-only project association: the task's project, or the current project of a thread task's thread; null only for global tasks.",
    }),
  },
  { additionalProperties: false, maxProperties: 12 },
);

export const taskOutputSchema = Type.Object(taskOutputProperties, {
  $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT,
  additionalProperties: false,
  maxProperties: 11,
});

export function resolveTaskTargetScope(
  input: {
    readonly kind: "global" | "project" | "thread";
    readonly projectId?: string;
    readonly threadId?: string;
  },
  caller: {
    readonly defaults: {
      readonly projectId?: string;
      readonly threadId?: string;
    };
  },
) {
  if (input.kind === "global") return { kind: "global" as const };
  if (input.kind === "project") {
    const projectId = input.projectId ?? caller.defaults.projectId;
    if (!projectId) throw missingCallerDefault();
    return { kind: "project" as const, projectId };
  }
  const threadId = input.threadId ?? caller.defaults.threadId;
  if (!threadId) throw missingCallerDefault();
  return { kind: "thread" as const, threadId };
}

function missingCallerDefault(): CanonicalAgentToolRequestError {
  return new CanonicalAgentToolRequestError(
    "invalid_input",
    "The requested operation requires a configured caller default.",
  );
}

export const sharedAdapters = {
  pi_sdk: 30_000, pi_rpc: 30_000,
  mcp: 30_000,
  http: 30_000,
  cli: 30_000,
} as const;
