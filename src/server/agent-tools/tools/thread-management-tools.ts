import { Type } from "typebox";
import { threadInventoryStateSchema } from "../../../shared/protocol/domain.js";
import type { ToolPolicySelection } from "../../../shared/protocol/tool-policies.js";
import type { AgentToolPresentation } from "../../../shared/protocol/conversation.js";
import { z } from "zod";
import { threadGroupIdSchema } from "../../../shared/protocol/thread-groups.js";
import { createThreadTitleSchema } from "../../../shared/protocol/api.js";
import {
  MAX_THREAD_SEARCH_PAGE_SIZE,
  MAX_THREAD_SEARCH_QUERY_LENGTH,
} from "../../../shared/protocol/thread-search.js";
import type { AgentToolDefinition } from "../contracts/agent-tool-contracts.js";
import {
  AGENT_TOOL_JSON_SCHEMA_DIALECT,
  normalizeCanonicalAgentToolSchema,
} from "../schema/canonical-json-schema.js";
import type {
  AgentManagementPage,
  AgentManagementService,
  AgentThreadListScope,
  AgentThreadSummary,
  AgentThreadSummarySearchHit,
  AgentThreadSummarySearchInput,
} from "../application/agent-management-service.js";
import {
  cursorSchema,
  identifierSchema,
  isoDateSchema,
  sharedAdapters,
  targetIdentifierSchema,
  threadAttentionOutputProperties,
  threadCreationOutputProperties,
  threadGroupIdToolSchema,
  threadGroupMembershipToolSchema,
  threadSnoozeOutputProperties,
  threadTitleSchema,
} from "./management-tool-schemas.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../registry/canonical-agent-tool-manifest.js";
import type {
  NormalizedAgentConfigurationOverrides,
} from "../../../shared/protocol/saved-agents.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import {
  toolPolicySelectionToolSchema,
  agentToolPresentationToolSchema,
  savedAgentOverridesToolSchema,
} from "./saved-agent-tool-schemas.js";
import type { TrustedEnvironmentAuthorityGrant } from "../environment/environment-authority.js";
import type { ToolInitiator } from "../contracts/tool-initiator.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-inline-agent-tool-service.js";

const threadListManifest = CANONICAL_AGENT_TOOL_MANIFEST["thread.list"];
const threadSearchSummariesManifest = CANONICAL_AGENT_TOOL_MANIFEST["thread.search_summaries"];
const threadCreateManifest = CANONICAL_AGENT_TOOL_MANIFEST["thread.create"];
const threadListLastActivityAfterSchema = z.iso.datetime();

export type ThreadListInput = {
  readonly scope?: AgentThreadListScope;
  readonly query?: string;
  readonly groupId?: string | null;
  readonly createdByMe?: boolean;
  readonly createdByThreadId?: string;
  readonly lifecycle?: AgentThreadSummary["lifecycle"];
  readonly lastActivityAfter?: string;
  readonly hasAutomation?: boolean;
  readonly hasUnseenUpdate?: boolean;
  readonly cursor?: string;
  readonly pageSize?: number;
};
export type ThreadCreateInput = {
  readonly title: string;
  readonly workspaceId?: string;
  readonly groupWithCaller?: boolean;
  readonly toolPolicySelection?: ToolPolicySelection;
  readonly toolPresentation?: AgentToolPresentation;
  readonly configuration:
    | {
        readonly kind: "saved_agent";
        readonly agentId: string;
        readonly targetId?: string;
      }
    | {
        readonly kind: "custom";
        readonly targetId: string;
        readonly backendOverrides?: NormalizedAgentConfigurationOverrides;
      };
};

export type AgentThreadCreateRequest = ThreadCreateInput & {
  readonly workspaceId: string;
  readonly executionWorkspace: { readonly kind: "direct" };
};

export interface AgentThreadCreationService {
  createThread(
    scope: RequestScope,
    request: AgentThreadCreateRequest,
    caller: {
      readonly kind: "agent_tool";
      readonly initiator: ToolInitiator;
      readonly mutationId: string;
      readonly environmentAuthority: TrustedEnvironmentAuthorityGrant;
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly threadId: string;
    readonly workspaceId: string;
    readonly targetId: string;
  }>;
}

const automationsSchema = Type.Object({
  totalCount: Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),
  enabledCount: Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),
  pausedCount: Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),
  exhaustedCount: Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),
  inFlightCount: Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),
  attentionCount: Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),
  nextRunAt: Type.Optional(isoDateSchema),
  revision: Type.Integer({minimum:0,maximum:Number.MAX_SAFE_INTEGER}),
}, {additionalProperties:false,maxProperties:8});

const threadItemSchema = Type.Object(
  {
    id: identifierSchema,
    title: threadTitleSchema,
    lastActivityAt: Type.String({
      minLength: 20,
      maxLength: 40,
      description:
        "Thread activity time; results are ordered by this field descending, then id ascending.",
    }),
    workspace: Type.Object(
      {
        id: identifierSchema,
        label: Type.String({ minLength: 1, maxLength: 240 }),
      },
      {
        additionalProperties: false,
        maxProperties: 2,
        description:
          "Principal-owned workspace identity and display label; no native path is exposed.",
      },
    ),
    environment: Type.Object(
      {
        id: identifierSchema,
        label: Type.String({ minLength: 1, maxLength: 240 }),
      },
      {
        additionalProperties: false,
        maxProperties: 2,
        description:
          "Execution-environment identity and safe display label; no host or transport topology is exposed.",
      },
    ),
    backend: Type.String({
      enum: ["pi", "pi_native", "codex_app_server", "claude_agent_sdk", "grok_build", "opencode", "antigravity"],
      maxLength: 32,
    }),
    lifecycle: Type.String({
      enum: threadInventoryStateSchema.options,
      maxLength: 8,
      description: "Thread inventory state.",
    }),
    pendingAction: Type.Optional(Type.String({ enum: ["park", "settle"], maxLength: 6 })),
    turnActionNotice: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
    ...threadSnoozeOutputProperties,
    ...threadAttentionOutputProperties,
    ...threadCreationOutputProperties,
    activity: Type.String({
      enum: ["idle", "running", "waiting_for_input"],
      maxLength: 17,
    }),
    automations: automationsSchema,
    group: threadGroupMembershipToolSchema,
    pinned: Type.Boolean({ description: "Whether this thread is pinned for the current user." }),
  },
  { additionalProperties: false, maxProperties: 19 },
);

const threadListScopeSchema = Type.Union(
  [
    Type.Object(
      {
        kind: Type.String({ enum: ["default_environment"], maxLength: 19 }),
      },
      {
        additionalProperties: false,
        maxProperties: 1,
        description: "Search the caller's configured default environment.",
      },
    ),
    Type.Object(
      {
        kind: Type.String({ enum: ["default_workspace"], maxLength: 17 }),
      },
      {
        additionalProperties: false,
        maxProperties: 1,
        description: "Search only the caller's configured default workspace.",
      },
    ),
    Type.Object(
      {
        kind: Type.String({ enum: ["workspace"], maxLength: 9 }),
        workspaceId: identifierSchema,
      },
      {
        additionalProperties: false,
        maxProperties: 2,
        description: "Search one exact principal-owned workspace.",
      },
    ),
    Type.Object(
      {
        kind: Type.String({
          enum: ["all_allowed_environments"],
          maxLength: 24,
        }),
      },
      {
        additionalProperties: false,
        maxProperties: 1,
        description: "Search every admitted execution environment.",
      },
    ),
  ],
  {
    description:
      "Search scope. Omit this field for the caller's configured default environment.",
  },
);

export function createThreadListToolDefinition(
  service: AgentManagementService,
): AgentToolDefinition<
  ThreadListInput,
  {
    readonly items: readonly AgentThreadSummary[];
    readonly nextCursor?: string;
  }
> {
  return {
    ...threadListManifest,
    inputSchema: normalizeCanonicalAgentToolSchema(
      Type.Object(
        {
          scope: Type.Optional(threadListScopeSchema),
          query: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 240,
              description:
                "ASCII-case-insensitive title substring to match; non-ASCII characters match exactly.",
            }),
          ),
          groupId: Type.Optional(Type.Union([threadGroupIdToolSchema, Type.Null()], {
            description: "Match one Group UUID. Use null for ungrouped threads. Omit to include all Groups and ungrouped threads.",
          })),
          createdByMe: Type.Optional(Type.Boolean({
            description: "True selects direct children of this calling thread. Omit createdByThreadId when true.",
          })),
          createdByThreadId: Type.Optional(Type.String({
            ...identifierSchema,
            description: "Match threads created directly by this accessible thread ID.",
          })),
          lifecycle: Type.Optional(
            Type.String({
              enum: threadInventoryStateSchema.options,
              maxLength: 8,
              description: "Thread inventory state to match.",
            }),
          ),
          lastActivityAfter: Type.Optional(
            Type.String({
              minLength: 20,
              maxLength: 40,
              description:
                "Return only threads with activity strictly later than this ISO timestamp.",
            }),
          ),
          hasAutomation: Type.Optional(Type.Boolean()),
          hasUnseenUpdate: Type.Optional(Type.Boolean({
            description:
              "Pass true for threads with an unacknowledged completion or wake, or false for threads with neither. Archived threads count as having neither.",
          })),
          cursor: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 2_048,
              description:
                "Opaque cursor for the next page of the same query and fixed recency order.",
            }),
          ),
          pageSize: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 100,
              description: "Maximum summaries to return; defaults to 50.",
            }),
          ),
        },
        {
          $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT,
          additionalProperties: false,
          maxProperties: 11,
        },
      ),
    ),
    outputSchema: normalizeCanonicalAgentToolSchema(
      Type.Object(
        {
          items: Type.Array(threadItemSchema, { maxItems: 100 }),
          nextCursor: Type.Optional(cursorSchema),
        },
        {
          $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT,
          additionalProperties: false,
          maxProperties: 2,
        },
      ),
    ),
    requiredCapabilities: [],
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "not_applicable",
      progress: "none",
      maximumInputBytes: 8_192,
      maximumOutputBytes: 1_536 * 1_024,
      concurrencyClass: "thread_list_read",
      uncertainExternalOutcome: false,
    },
    exposure: { adapters: ["pi_sdk", "pi_rpc", "mcp", "http", "cli"] },
    adapters: {
      pi: {
        name: "sedes_thread_list",
        label: "Sedes thread list",
        promptSnippet: "Discover Sedes threads, activity, and unseen updates.",
      },
      mcp: { name: "sedes_thread_list" },
      http: { invocation: "inline" },
      cli: { command: threadListManifest.id },
    },
    async execute(input, context) {
      if (input.createdByMe && (input.createdByThreadId !== undefined || context.subject.kind !== "thread_agent")) {
        throw new CanonicalAgentToolRequestError(
          "invalid_input",
          "createdByMe requires a calling thread and cannot be combined with createdByThreadId.",
        );
      }
      if (typeof input.groupId === "string") threadGroupIdSchema.parse(input.groupId);
      const lastActivityAfter =
        input.lastActivityAfter === undefined
          ? undefined
          : threadListLastActivityAfterSchema.parse(input.lastActivityAfter);
      return service.listThreads(
        { tenantId: context.tenantId, principalId: context.principalId },
        context.defaults.workspaceId,
        {
          ...input,
          scope: input.scope ?? { kind: "default_environment" },
          ...(lastActivityAfter === undefined ? {} : { lastActivityAfter }),
          pageSize: input.pageSize ?? 50,
        },
        context.environmentAuthority,
        context.abortSignal,
      );
    },
  };
}

export function createThreadSearchSummariesToolDefinition(
  service: Pick<AgentManagementService, "searchThreadSummaries">,
): AgentToolDefinition<AgentThreadSummarySearchInput, AgentManagementPage<AgentThreadSummarySearchHit>> {
  const resultId = Type.String({ minLength: 1, maxLength: 160 });
  const label = Type.String({ maxLength: 512 });
  const location = Type.Object({ id: resultId, label }, { additionalProperties: false, maxProperties: 2 });
  const lifecycle = Type.String({ enum: threadInventoryStateSchema.options, maxLength: 8 });
  return {
    ...threadSearchSummariesManifest,
    inputSchema: normalizeCanonicalAgentToolSchema(Type.Object({
      query: Type.String({
        minLength: 1,
        maxLength: MAX_THREAD_SEARCH_QUERY_LENGTH,
        description: "Case-insensitive literal substring of saved summary text.",
      }),
      scope: Type.Optional(threadListScopeSchema),
      lifecycle: Type.Optional(lifecycle),
      groupId: Type.Optional(Type.Union([threadGroupIdToolSchema, Type.Null()], {
        description: "Match one Group UUID. Use null for ungrouped threads.",
      })),
      cursor: Type.Optional(Type.String({
        minLength: 1,
        maxLength: 2_048,
        description: "Continue the exact query and filters with the same page size.",
      })),
      pageSize: Type.Optional(Type.Integer({
        minimum: 1,
        maximum: MAX_THREAD_SEARCH_PAGE_SIZE,
        description: "Maximum matching turns to return. Defaults to 25.",
      })),
    }, { $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT, additionalProperties: false, maxProperties: 6 })),
    outputSchema: normalizeCanonicalAgentToolSchema(Type.Object({
      items: Type.Array(Type.Object({
        threadId: resultId,
        title: label,
        lifecycle,
        lastActivityAt: isoDateSchema,
        project: Type.Object({ id: resultId, name: label }, { additionalProperties: false, maxProperties: 2 }),
        workspace: location,
        environment: location,
        turnId: resultId,
        revision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        excerpt: Type.Object({
          before: Type.String({ maxLength: 160 }),
          match: Type.String({ minLength: 1, maxLength: 512 }),
          after: Type.String({ maxLength: 160 }),
        }, { additionalProperties: false, maxProperties: 3 }),
      }, { additionalProperties: false, maxProperties: 10 }), { maxItems: MAX_THREAD_SEARCH_PAGE_SIZE }),
      nextCursor: Type.Optional(cursorSchema),
    }, { $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT, additionalProperties: false, maxProperties: 2 })),
    requiredCapabilities: [],
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "not_applicable",
      progress: "none",
      maximumInputBytes: 8_192,
      maximumOutputBytes: 1_536 * 1_024,
      concurrencyClass: "thread_summary_search_read",
      uncertainExternalOutcome: false,
    },
    exposure: { adapters: ["pi_sdk", "pi_rpc", "mcp", "http", "cli"] },
    adapters: {
      pi: {
        name: "sedes_thread_search_summaries",
        label: "Search Sedes thread summaries",
        promptSnippet: "Find text in saved turn summaries from admitted Sedes threads.",
      },
      mcp: { name: "sedes_thread_search_summaries" },
      http: { invocation: "inline" },
      cli: { command: threadSearchSummariesManifest.id },
    },
    async execute(input, context) {
      return service.searchThreadSummaries(
        { tenantId: context.tenantId, principalId: context.principalId },
        input,
        context.environmentAuthority,
        context.abortSignal,
      );
    },
  };
}

export function createThreadCreateToolDefinition(
  service: AgentThreadCreationService,
): AgentToolDefinition<
  ThreadCreateInput,
  {
    readonly threadId: string;
    readonly workspaceId: string;
    readonly targetId: string;
  }
> {
  return {
    ...threadCreateManifest,
    inputSchema: normalizeCanonicalAgentToolSchema(
      Type.Object(
        {
          title: threadTitleSchema,
          workspaceId: Type.Optional(identifierSchema),
          groupWithCaller: Type.Optional(Type.Boolean({
            description: "Join the calling thread's Group or create one from its title. Omit for automatic grouping when granted, false to opt out, true to require grouping.",
          })),
          toolPolicySelection: Type.Optional(toolPolicySelectionToolSchema),
          toolPresentation: Type.Optional(agentToolPresentationToolSchema),
          configuration: Type.Union([
            Type.Object(
              {
                kind: Type.String({ enum: ["saved_agent"], maxLength: 11 }),
                agentId: identifierSchema,
                targetId: Type.Optional(targetIdentifierSchema),
              },
              { additionalProperties: false, maxProperties: 3 },
            ),
            Type.Object(
              {
                kind: Type.String({ enum: ["custom"], maxLength: 6 }),
                targetId: targetIdentifierSchema,
                backendOverrides: Type.Optional(savedAgentOverridesToolSchema),
              },
              { additionalProperties: false, maxProperties: 3 },
            ),
          ]),
        },
        {
          $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT,
          additionalProperties: false,
          maxProperties: 6,
        },
      ),
    ),
    outputSchema: normalizeCanonicalAgentToolSchema(
      Type.Object(
        {
          threadId: identifierSchema,
          workspaceId: identifierSchema,
          targetId: targetIdentifierSchema,
        },
        {
          $schema: AGENT_TOOL_JSON_SCHEMA_DIALECT,
          additionalProperties: false,
          maxProperties: 3,
        },
      ),
    ),
    requiredCapabilities: [],
    execution: {
      form: "inline",
      adapterWaitCeilingMilliseconds: sharedAdapters,
      supportsCancellation: true,
      idempotency: "not_applicable",
      progress: "none",
      maximumInputBytes: 256 * 1_024,
      maximumOutputBytes: 1_024,
      concurrencyClass: "thread_create_write",
      uncertainExternalOutcome: true,
    },
    exposure: { adapters: ["pi_sdk", "pi_rpc", "mcp", "http", "cli"] },
    adapters: {
      pi: {
        name: "sedes_thread_create",
        label: "Create Sedes thread",
        promptSnippet: "Use saved_agent.list to choose a preset, create a draft, then use thread.send. Drafts join the caller's Group when permitted.",
      },
      mcp: { name: "sedes_thread_create" },
      http: { invocation: "inline" },
      cli: { command: threadCreateManifest.id },
    },
    async execute(input, context) {
      const initiator: ToolInitiator =
        context.subject.kind === "thread_agent" &&
        context.defaults.kind === "thread_agent"
          ? {
              kind: "thread_agent",
              sourceThreadId: context.subject.sourceThreadId,
              sourceWorkspaceId: context.defaults.workspaceId,
            }
          : context.subject.kind === "principal_client" &&
              context.defaults.kind === "principal_client"
            ? {
                kind: "principal_client",
                clientId: context.subject.clientId,
              }
            : (() => {
                throw new Error("agent_tool_caller_context_mismatch");
              })();
      const workspaceId = input.workspaceId ?? context.defaults.workspaceId;
      if (!workspaceId) {
        throw new CanonicalAgentToolRequestError(
          "invalid_input",
          "thread.create requires an explicit workspace or a configured default workspace.",
        );
      }
      return service.createThread(
        { tenantId: context.tenantId, principalId: context.principalId },
        {
          ...input,
          title: createThreadTitleSchema.parse(input.title),
          workspaceId,
          executionWorkspace: { kind: "direct" },
        },
        {
          kind: "agent_tool",
          initiator,
          mutationId: context.mutationId,
          environmentAuthority: context.environmentAuthority,
        },
        context.abortSignal,
      );
    },
  };
}
