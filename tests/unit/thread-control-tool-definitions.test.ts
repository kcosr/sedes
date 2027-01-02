import { describe, expect, it, vi } from "vitest";
import type {
  AgentToolDefinition,
  TrustedToolInvocationContext,
} from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import type { ThreadMutationGateway } from "../../src/server/conversations/thread-mutation-gateway.js";
import { AgentThreadControlService } from "../../src/server/agent-tools/application/agent-thread-control-service.js";
import { AgentToolRegistry } from "../../src/server/agent-tools/registry/agent-tool-registry.js";
import { CanonicalInlineAgentToolService } from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import {
  type AgentThreadControlToolServices,
  createThreadArchiveToolDefinition,
  createThreadForkToolDefinition,
  createThreadMessagesToolDefinition,
  createThreadRestoreToolDefinition,
  createThreadSendToolDefinition,
  createThreadSetStateToolDefinition,
} from "../../src/server/agent-tools/tools/thread-control-tools.js";

import {
  createThreadGroupCreateToolDefinition,
  createThreadRenameToolDefinition,
  createThreadSetGroupToolDefinition,
  createThreadSetPinnedToolDefinition,
} from "../../src/server/agent-tools/tools/thread-organization-tools.js";

function services(): AgentThreadControlToolServices {
  return {
    messages: {
      list: vi.fn(async () => ({
        turns: [],
        nextCursor: null,
        activeTurn: null,
      })),
    },
    conversations: {
      rename: vi.fn(),
      sendDirect: vi.fn(async () => ({
        status: "delivery_accepted" as const,
        deliveryMode: "submit" as const,
        operationId: "operation-1",
      })),
    },
    forks: {
      forkAgent: vi.fn(async () => ({
        status: "created" as const,
        childThreadId: "child-thread",
      })),
      forkPrincipalClient: vi.fn(async () => ({
        status: "created" as const,
        childThreadId: "child-thread",
      })),
    },
    inventory: {
      archive: vi.fn(async (_scope, input) => ({
        threadId: input.threadId,
        archivedThreadCount: input.includeDescendants ? 3 : 1,
      })),
      restore: vi.fn(async (_scope, input) => ({ threadId: input.threadId })),
      setPinned: vi.fn(async (_scope, input) => ({
        threadId: input.threadId ?? input.environmentAuthority.defaults.threadId!,
        pinned: input.pinned,
      })),
      setGroup: vi.fn(async (_scope, input) => ({
        threadId: input.threadId ?? input.environmentAuthority.defaults.threadId!,
        groupId: input.groupId,
      })),
      createGroup: vi.fn(async (_scope, input) => ({
        threadId: input.threadId ?? input.environmentAuthority.defaults.threadId!,
        groupId: "5d90f8cc-d73d-4cdc-b03a-37c80f7f9433",
      })),
      setState: vi.fn(async (_scope, input) => ({
        threadId: input.threadId ?? input.environmentAuthority.defaults.threadId!,
        lifecycle: input.lifecycle,
      })),
    },
  };
}

function context(): TrustedToolInvocationContext {
  return {
    invocationId: "invocation-1",
    mutationId: "mutation-1",
    tenantId: "tenant-1",
    principalId: "principal-1",
    subject: {
      kind: "thread_agent",
      sourceThreadId: "controller-thread",
      backendKind: "pi",
    },
    defaults: {
      kind: "thread_agent",
      environmentId: "environment-1",
      workspaceId: "controller-workspace",
      projectId: "project-1",
      threadId: "controller-thread",
    },
    policyIdentity: {
      ownerKind: "thread",
      ownerId: "controller-thread",
      revision: 1,
    },
    adapter: "http",
    effectiveCapabilities: [],
    hasCapability: () => false,
    environmentAuthority: {
      id: "grant-1",
      callerKind: "thread_agent",
      defaults: {
        kind: "thread_agent",
        environmentId: "environment-1",
        workspaceId: "controller-workspace",
        projectId: "project-1",
        threadId: "controller-thread",
      },
      policyIdentity: {
        ownerKind: "thread",
        ownerId: "controller-thread",
        revision: 1,
      },
      admittedEnvironmentIds: ["environment-1"],
      targetEnvironmentIds: [],
      resolvedResourceRefs: [
        {
          kind: "thread",
          id: "thread-1",
          environmentId: "environment-1",
          workspaceId: "workspace-1",
        },
        {
          kind: "thread_family",
          id: "thread-1",
          environmentId: "environment-1",
          workspaceId: "workspace-1",
        },
      ],
      canonicalInputDigest: "input-digest",
      authorityDigest: "authority-digest",
      display: { targetEnvironmentLabels: [], resourceLabels: [] },
    },
    requestId: "request-1",
    abortSignal: new AbortController().signal,
    reportProgress: () => undefined,
  };
}

describe("thread control tool definitions", () => {
  it("registers the conversation and lifecycle contracts with truthful effects", () => {
    const value = services();
    const definitions: AgentToolDefinition[] = [
      createThreadMessagesToolDefinition(value),
      createThreadSendToolDefinition(value),
      createThreadForkToolDefinition(value),
      createThreadArchiveToolDefinition(value),
      createThreadRestoreToolDefinition(value),
      createThreadSetStateToolDefinition(value),
    ];
    const registry = new AgentToolRegistry();
    definitions.forEach((definition) => registry.register(definition));

    expect(
      registry.list().map(({ id, schemaVersion }) => [id, schemaVersion]),
    ).toEqual([
      ["thread.messages", 7],
      ["thread.send", 5],
      ["thread.fork", 1],
      ["thread.archive", 2],
      ["thread.restore", 1],
      ["thread.set_state", 3],
    ]);
    expect(definitions.map(({ effects }) => effects)).toEqual([
      { application: "read", modelUsage: "none", external: "none" },
      {
        application: "write",
        modelUsage: "agent_execution",
        external: "durable_side_effect",
      },
      {
        application: "write",
        modelUsage: "none",
        external: "durable_side_effect",
      },
      { application: "write", modelUsage: "none", external: "none" },
      { application: "write", modelUsage: "none", external: "none" },
      { application: "write", modelUsage: "none", external: "none" },
    ]);
    expect(definitions[2]?.execution.adapterWaitCeilingMilliseconds).toEqual({
      pi_sdk: 90_000,
      pi_rpc: 90_000,
      mcp: 90_000,
      http: 90_000,
      cli: 90_000,
    });
    expect(
      definitions
        .filter(({ id }) => id !== "thread.fork")
        .map(({ execution }) => execution.adapterWaitCeilingMilliseconds),
    ).toEqual([
      {
        pi_sdk: 30_000,
        pi_rpc: 30_000,
        mcp: 30_000,
        http: 30_000,
        cli: 30_000,
      },
      {
        pi_sdk: 30_000,
        pi_rpc: 30_000,
        mcp: 30_000,
        http: 30_000,
        cli: 30_000,
      },
      {
        pi_sdk: 30_000,
        pi_rpc: 30_000,
        mcp: 30_000,
        http: 30_000,
        cli: 30_000,
      },
      {
        pi_sdk: 30_000,
        pi_rpc: 30_000,
        mcp: 30_000,
        http: 30_000,
        cli: 30_000,
      },
      {
        pi_sdk: 30_000,
        pi_rpc: 30_000,
        mcp: 30_000,
        http: 30_000,
        cli: 30_000,
      },
    ]);
    expect(definitions.at(-1)?.execution.concurrencyClass).toBe("thread_inventory_write");
  });

  it("exposes separately addressable organization writes and requires an explicit desired value", async () => {
    const value = services();
    const pin = createThreadSetPinnedToolDefinition(value);
    const group = createThreadSetGroupToolDefinition(value);
    const create = createThreadGroupCreateToolDefinition(value);
    const registry = new AgentToolRegistry();
    const id = "5d90f8cc-d73d-4cdc-b03a-37c80f7f9433";
    const definitions: AgentToolDefinition[] = [pin, group, create];
    for (const tool of definitions) {
      registry.register(tool);
      expect(tool.execution).toMatchObject({ concurrencyClass: "thread_inventory_write", uncertainExternalOutcome: true });
      expect(registry.validatesInput(tool.id, 1, {})).toBe(false);
    }
    expect(registry.validatesInput(group.id, 1, { groupId: null })).toBe(true);
    expect(registry.validatesInput(group.id, 1, { groupId: "Design" })).toBe(false);
    expect(registry.validatesInput(group.id, 1, { groupId: id, name: "Design" })).toBe(false);
    expect(registry.validatesInput(create.id, 1, { name: "Design", members: [] })).toBe(false);
    expect(registry.validatesInput(pin.id, 1, { pinned: true, expectedRevision: 1 })).toBe(false);
    const ctx = context();
    const authority = { environmentAuthority: ctx.environmentAuthority, mutationId: ctx.mutationId };
    const scope = { tenantId: ctx.tenantId, principalId: ctx.principalId };
    await pin.execute({ pinned: false }, ctx);
    await group.execute({ threadId: "thread-1", groupId: null }, ctx);
    await create.execute({ name: "Design" }, ctx);
    expect(value.inventory.setPinned).toHaveBeenCalledWith(scope, { pinned: false, ...authority });
    expect(value.inventory.setGroup).toHaveBeenCalledWith(scope, { threadId: "thread-1", groupId: null, ...authority });
    expect(value.inventory.createGroup).toHaveBeenCalledWith(scope, { name: "Design", ...authority });
  });

  it("publishes a separate retryable rename contract on every supported presentation", () => {
    const definition = createThreadRenameToolDefinition(services());
    const registry = new AgentToolRegistry();
    registry.register(definition);
    expect(definition).toMatchObject({
      id: "thread.rename",
      schemaVersion: 1,
      catalog: { groupId: "threads" },
      effects: { application: "write", modelUsage: "none", external: "durable_side_effect" },
      execution: { idempotency: "required", uncertainExternalOutcome: true },
      callerEligibility: ["thread_agent", "principal_client"],
    });
    expect(new Set(definition.exposure.adapters)).toEqual(new Set(["mcp", "http", "cli", "pi_sdk", "pi_rpc"]));
    const mutationId = "80fd574c-62a9-473e-87b5-bdece783b5ec";
    expect(registry.validatesInput(definition.id, 1, { title: "Planning" })).toBe(false);
    expect(registry.validatesInput(definition.id, 1, { mutationId })).toBe(false);
    expect(registry.validatesInput(definition.id, 1, { mutationId, title: "Planning", expectedRevision: 1 })).toBe(false);
    const receipt = { mutationId, threadId: "thread-1" };
    expect(registry.validatesOutput(definition.id, 1, { ...receipt, status: "accepted" })).toBe(true);
    expect(registry.validatesOutput(definition.id, 1, { ...receipt, status: "recovery_required", retryable: true })).toBe(true);
    expect(registry.validatesOutput(definition.id, 1, { ...receipt, status: "completed" })).toBe(false);
  });

  it("normalizes the title, retains the caller's UUID across recovery, and rechecks the target at dispatch", async () => {
    const invocation = context();
    const { tenantId, principalId } = invocation;
    const scope = { tenantId, principalId };
    const thread = {
      id: "controller-thread",
      workspaceId: "controller-workspace",
      projectId: "project-1",
      environmentId: "environment-1",
    };
    const getThread = vi.fn(() => ({ thread }) as never);
    const renameForAgent = vi.fn<ThreadMutationGateway["renameForAgent"]>();
    const canonical = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      threadControl: {
        ...services(),
        conversations: new AgentThreadControlService({ sendDirect: vi.fn(), renameForAgent }, { getThread }),
      },
    });
    const source = {
      ...invocation,
      scope,
      signal: invocation.abortSignal,
      environmentAuthority: {
        ...invocation.environmentAuthority,
        resourceScope: { allowOtherEnvironments: false, allowOtherProjects: false },
        resolvedResourceRefs: [{ kind: "thread" as const, ...thread }],
      },
    };
    const invoke = (input: unknown, requestId: string) =>
      canonical.invoke({ toolId: "thread.rename", schemaVersion: 1, input, requestId }, source);
    const mutationId = "80fd574c-62a9-473e-87b5-bdece783b5ec";
    const suffix = "b".repeat(237);
    const input = { title: `   A\r\n${suffix}  `, mutationId };
    // At the 240-character UI limit after trimming, before CR/LF normalization.
    const expectedOperation = { kind: "rename", title: `A ${suffix}`, mutationId };
    for (const invalidInput of [
      { ...input, title: "  \r\n" },
      { ...input, title: "x".repeat(241) },
      { ...input, mutationId: "x".repeat(36) },
    ]) {
      await expect(invoke(invalidInput, "invalid")).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(renameForAgent).not.toHaveBeenCalled();

    renameForAgent.mockImplementationOnce(async (_scope, _threadId, _operation, assertAdmission) => {
      assertAdmission();
      return { status: "recovery_required", retryable: true };
    });
    await expect(invoke(input, "initial")).resolves.toMatchObject({
      state: "completed",
      output: { threadId: thread.id, mutationId, status: "recovery_required", retryable: true },
    });
    renameForAgent.mockImplementationOnce(async (_scope, _threadId, operation, assertAdmission) => {
      assertAdmission();
      return { status: "accepted", operationId: operation.mutationId };
    });
    await expect(invoke(input, "retry")).resolves.toMatchObject({
      state: "completed",
      output: { threadId: thread.id, mutationId, status: "accepted" },
    });
    for (const call of renameForAgent.mock.calls) {
      expect(call.slice(0, 3)).toEqual([scope, thread.id, expectedOperation]);
    }

    renameForAgent.mockImplementationOnce(async (_scope, _threadId, operation, assertAdmission) => {
      thread.projectId = "another-project";
      assertAdmission();
      return { status: "accepted", operationId: operation.mutationId };
    });
    await expect(invoke({ ...input, threadId: thread.id }, "moved")).rejects.toMatchObject({ code: "permission_denied" });
    expect(getThread).toHaveBeenCalledWith(scope, thread.id);
  });

  it("keeps public inputs closed and enforces the messages and send bounds", () => {
    const value = services();
    const registry = new AgentToolRegistry();
    registry.register(createThreadMessagesToolDefinition(value));
    registry.register(createThreadSendToolDefinition(value));
    registry.register(createThreadForkToolDefinition(value));
    registry.register(createThreadArchiveToolDefinition(value));
    registry.register(createThreadRestoreToolDefinition(value));
    registry.register(createThreadSetStateToolDefinition(value));

    expect(
      registry.validatesInput("thread.messages", 7, {
        threadId: "thread-1",
        pageSize: 25,
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("thread.messages", 7, {
        threadId: "thread-1",
        pageSize: 26,
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("thread.send", 5, {
        threadId: "thread-1",
        message: "",
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("thread.archive", 2, {
        threadId: "thread-1",
        includeDescendants: true,
        openTaskDisposition: "move_to_project",
      }),
    ).toBe(true);
    for (const openTaskDisposition of ["delete", "move_to_workspace"]) {
      expect(
        registry.validatesInput("thread.archive", 2, {
          threadId: "thread-1",
          openTaskDisposition,
        }),
      ).toBe(false);
    }
    // This tool has no impact-review step; completion is deliberately unsupported.
    for (const extra of [{}, { expectedOpenTaskSnapshot: "a".repeat(64) }]) {
      expect(registry.validatesInput("thread.archive", 2, {
        threadId: "thread-1",
        openTaskDisposition: "complete",
        ...extra,
      })).toBe(false);
    }
    expect(
      registry.validatesInput("thread.restore", 1, {
        threadId: "thread-1",
        expectedRevision: 4,
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("thread.set_state", 3, { lifecycle: "active" }),
    ).toBe(true);
    expect(
      registry.validatesInput("thread.set_state", 3, {
        lifecycle: "snoozed",
        until: "2099-01-01T00:00:00.000Z",
        reminder: "x".repeat(1_000),
      }),
    ).toBe(true);
    expect(registry.validatesInput("thread.set_state", 3, { lifecycle: "settled" })).toBe(true);
    for (const input of [
      { lifecycle: "archived" },
      { lifecycle: "parked", expectedRevision: 4 },
      { lifecycle: "parked", expectedStashedPromptCount: 0 },
      {
        lifecycle: "snoozed",
        until: "2099-01-01T00:00:00.000Z",
        reminder: "x".repeat(1_001),
      },
    ]) {
      expect(registry.validatesInput("thread.set_state", 3, input)).toBe(false);
    }
    expect(
      registry.validatesInput("thread.fork", 1, {
        threadId: "thread-1",
        sourceTurnId: "turn-1",
        expectedTurnRevision: 0,
        mutationId: "not-public",
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("thread.send", 5, {
        threadId: "thread-1",
        message: "run",
        sourceThreadId: "not-public",
      }),
    ).toBe(false);
    expect(
      registry.validatesInput("thread.send", 5, {
        threadId: "thread-1",
        message: "run",
        callback: true,
      }),
    ).toBe(true);
    expect(
      registry.validatesInput("thread.send", 5, {
        threadId: "thread-1",
        message: "run",
        callback: "yes",
      }),
    ).toBe(false);
    expect(
      registry.validatesOutput("thread.send", 5, {
        status: "delivery_accepted",
        deliveryMode: "submit",
        operationId: "operation-1",
        callbackId: "callback-1",
      }),
    ).toBe(true);
    expect(
      registry.validatesOutput("thread.messages", 7, {
        turns: [
          {
            id: "application-turn-id-up-to-one-hundred-and-sixty-characters",
            revision: 2,
            status: "completed",
            forkable: true,
            messages: [
              ...["agent_request", "agent_question_response"].map(kind => ({
                role: "user",
                origin: {
                  kind,
                  sourceThreadId: "worker-thread",
                  sourceThreadLabel: { text: "Research agent" },
                },
                text: { text: "Worker input" },
              })),
              {
                role: "user",
                origin: {
                  kind: "agent_result",
                  callbackId: "callback-1",
                  sourceThreadId: "worker-thread",
                  sourceThreadLabel: { text: "Research agent" },
                },
                text: {
                  text: "image omitted",
                  truncation: {
                    truncated: true,
                    retainedBytes: 13,
                    reason: "binary_omitted",
                  },
                },
              },
            ],
            messagesTruncation: {
              truncated: true,
              omittedCount: 1,
              reason: "entry_limit",
            },
          },
        ],
        nextCursor: null,
        activeTurn: {
          id: "active-turn-1",
          status: "in_progress",
          startedAt: "2026-08-09T10:00:00.000Z",
          messages: [
            {
              id: "active-message-1",
              role: "assistant",
              text: { text: "Text-final commentary." },
            },
          ],
          messagesTruncation: {
            truncated: true,
            omittedCount: 2,
            reason: "entry_limit",
          },
        },
      }),
    ).toBe(true);
    expect(
      registry.validatesOutput("thread.messages", 7, {
        turns: [
          {
            id: "turn-1",
            revision: 0,
            status: "completed",
            forkable: false,
            messages: [],
            messagesTruncation: {
              truncated: true,
              omittedCount: 1,
              reason: "byte_limit",
            },
          },
        ],
        nextCursor: null,
        activeTurn: null,
      }),
    ).toBe(false);
  });

  it("keeps private request and question metadata out of thread message provenance", () => {
    const registry = new AgentToolRegistry();
    registry.register(createThreadMessagesToolDefinition(services()));
    for (const origin of [
      { kind: "agent_request", noticeId: "private" },
      { kind: "agent_request", callbackId: "final-only" },
      { kind: "agent_question_response", answers: [] },
    ]) {
      expect(registry.validatesOutput("thread.messages", 7, {
        turns: [{
          id: "turn-1", revision: 1, status: "completed", forkable: true,
          messages: [{
            role: "user", text: { text: "Worker input" },
            origin: { ...origin, sourceThreadId: "worker-thread", sourceThreadLabel: { text: "Worker" } },
          }],
        }],
        nextCursor: null, activeTurn: null,
      })).toBe(false);
    }
  });

  it("describes thread message ordering, turn paging, cursor lifetime, and omitted-only text", () => {
    const definition = createThreadMessagesToolDefinition(services());
    const input = definition.inputSchema as unknown as {
      properties: {
        pageSize: { description?: string };
        cursor: { description?: string };
      };
    };
    const output = definition.outputSchema as unknown as {
      properties: {
        turns: {
          description?: string;
          items: {
            properties: {
              messages: {
                items: {
                  properties: {
                    text: {
                      properties: {
                        text: { description?: string };
                        truncation: {
                          properties: {
                            reason: { description?: string };
                          };
                        };
                      };
                    };
                  };
                };
              };
            };
          };
        };
        nextCursor: { description?: string };
        activeTurn: {
          description?: string;
          anyOf: Array<{
            properties?: {
              messages?: {
                description?: string;
                items?: { description?: string };
              };
              messagesTruncation?: {
                properties?: {
                  omittedCount?: { description?: string };
                };
              };
            };
          }>;
        };
      };
    };

    expect(input.properties.pageSize.description).toContain(
      "settled terminal turns",
    );
    expect(input.properties.pageSize.description).toContain("newest turns");
    expect(input.properties.cursor.description).toContain("single-use");
    expect(input.properties.cursor.description).toContain("server restarts");
    expect(output.properties.turns.description).toContain(
      "chronological order",
    );
    expect(output.properties.nextCursor.description).toContain("older turns");
    expect(output.properties.activeTurn.description).toContain("fresh request");
    expect(output.properties.activeTurn.description).toContain(
      "Continuation pages omit",
    );
    const activeObject = output.properties.activeTurn.anyOf.find(
      ({ properties }) => properties?.messages,
    );
    expect(activeObject?.properties?.messages?.description).toContain(
      "newest text-finalized",
    );
    expect(activeObject?.properties?.messages?.items?.description).toContain(
      "does not assert",
    );
    expect(
      activeObject?.properties?.messagesTruncation?.properties?.omittedCount
        ?.description,
    ).toContain("older");

    const text =
      output.properties.turns.items.properties.messages.items.properties.text
        .properties;
    expect(text.text.description).toContain("only omitted image");
    expect(text.truncation.properties.reason.description).toContain(
      "binary_omitted",
    );
  });

  it("defaults callbacks only for cross-thread agents and respects explicit choices", async () => {
    const value = services();
    const send = createThreadSendToolDefinition(value);
    const target = { threadId: "target-thread", message: "Review." };
    const client: TrustedToolInvocationContext = {
      ...context(),
      subject: { kind: "principal_client", clientId: "client-1", credentialGeneration: 1 },
      defaults: { kind: "principal_client", environmentId: "environment-1" },
    };
    for (const invocation of [context(), client]) {
      for (const threadId of ["target-thread", "controller-thread"]) {
        for (const callback of [undefined, false, true]) {
          await send.execute({ ...target, threadId, ...(callback === undefined ? {} : { callback }) }, invocation);
          // Forward explicit true even for ineligible callers so the gateway rejects it.
          expect(value.conversations.sendDirect).toHaveBeenLastCalledWith(
            expect.anything(), expect.objectContaining({
              callback: callback ?? (invocation.subject.kind === "thread_agent" && threadId === target.threadId),
            }),
          );
        }
      }
    }
  });

  it("offers nonblocking guidance only for confirmed callback admissions", async () => {
    const value = services();
    const send = createThreadSendToolDefinition(value);
    const run = () => send.execute({ threadId: "target-thread", message: "Review." }, context());
    const direct = vi.mocked(value.conversations.sendDirect);
    await expect(run()).resolves.not.toHaveProperty("callbackGuidance");
    const ids = { operationId: "operation-1", callbackId: "callback-1" };
    direct.mockResolvedValueOnce({ ...ids, status: "recovery_required", retryable: false });
    await expect(run()).resolves.not.toHaveProperty("callbackGuidance");
    direct.mockResolvedValueOnce({ status: "aborted", operationId: ids.operationId });
    await expect(run()).resolves.not.toHaveProperty("callbackGuidance");
    for (const deliveryMode of ["submit", "steer", "queue"] as const) {
      direct.mockResolvedValueOnce({ ...ids, status: "delivery_accepted", deliveryMode });
      await expect(run()).resolves.toMatchObject({
        ...ids, deliveryMode, callbackGuidance: expect.stringMatching(/automatically.*cleanup.*without polling/),
      });
    }
  });

  it("passes trusted scope, controller identity, mutation identity, and defaults only below the public contract", async () => {
    const value = services();
    const invocation = context();

    await createThreadMessagesToolDefinition(value).execute(
      { threadId: "target-thread" },
      invocation,
    );
    expect(value.messages.list).toHaveBeenCalledWith(
      { tenantId: "tenant-1", principalId: "principal-1" },
      "target-thread",
      {
        pageSize: 10,
        environmentAuthority: invocation.environmentAuthority,
      },
    );

    await createThreadSendToolDefinition(value).execute(
      { threadId: "target-thread", message: "Continue." },
      invocation,
    );
    expect(value.conversations.sendDirect).toHaveBeenCalledWith(
      { tenantId: "tenant-1", principalId: "principal-1" },
      {
        initiator: {
          kind: "thread_agent",
          sourceThreadId: "controller-thread",
          sourceWorkspaceId: "controller-workspace",
        },
        targetThreadId: "target-thread",
        message: "Continue.",
        callback: true,
        mutationId: "mutation-1",
        environmentAuthority: invocation.environmentAuthority,
      },
    );

    await createThreadSendToolDefinition(value).execute(
      { threadId: "target-thread", message: "Continue.", callback: true },
      invocation,
    );
    expect(value.conversations.sendDirect).toHaveBeenLastCalledWith(
      { tenantId: "tenant-1", principalId: "principal-1" },
      expect.objectContaining({
        initiator: expect.objectContaining({
          kind: "thread_agent",
          sourceThreadId: "controller-thread",
        }),
        callback: true,
      }),
    );

    await createThreadForkToolDefinition(value).execute(
      {
        threadId: "target-thread",
        sourceTurnId: "turn-7",
        expectedTurnRevision: 3,
      },
      invocation,
    );
    expect(value.forks.forkAgent).toHaveBeenCalledWith({
      scope: { tenantId: "tenant-1", principalId: "principal-1" },
      controllerThreadId: "controller-thread",
      sourceThreadId: "target-thread",
      sourceTurnId: "turn-7",
      expectedTurnRevision: 3,
      mutationId: "mutation-1",
      environmentAuthority: invocation.environmentAuthority,
    });

    await createThreadArchiveToolDefinition(value).execute(
      {
        threadId: "target-thread",
        includeDescendants: true,
        openTaskDisposition: "move_to_global",
      },
      invocation,
    );
    expect(value.inventory.archive).toHaveBeenCalledWith(
      { tenantId: "tenant-1", principalId: "principal-1" },
      {
        threadId: "target-thread",
        includeDescendants: true,
        openTaskDisposition: "move_to_global",
        mutationId: "mutation-1",
        environmentAuthority: invocation.environmentAuthority,
      },
    );

    await createThreadRestoreToolDefinition(value).execute(
      { threadId: "target-thread" },
      invocation,
    );
    expect(value.inventory.restore).toHaveBeenCalledWith(
      { tenantId: "tenant-1", principalId: "principal-1" },
      {
        threadId: "target-thread",
        mutationId: "mutation-1",
        environmentAuthority: invocation.environmentAuthority,
      },
    );
  });

  it("rejects a schema-valid multibyte send above the durable UTF-8 byte limit", async () => {
    const value = services();
    const canonical = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      threadControl: value,
      invocationId: () => "invocation-1",
      mutationId: () => "mutation-1",
    });
    const source = {
      scope: { tenantId: "tenant-1", principalId: "principal-1" },
      subject: context().subject,
      defaults: context().defaults,
      policyIdentity: context().policyIdentity,
      environmentAuthority: context().environmentAuthority,
      adapter: "http" as const,
      signal: new AbortController().signal,
    };

    await expect(
      canonical.invoke(
        {
          toolId: "thread.send",
          schemaVersion: 5,
          requestId: "oversized-multibyte",
          input: { threadId: "target-thread", message: "😀".repeat(20_000) },
        },
        source,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(value.conversations.sendDirect).not.toHaveBeenCalled();

    await expect(
      canonical.invoke(
        {
          toolId: "thread.send",
          schemaVersion: 5,
          requestId: "maximum-ascii",
          input: { threadId: "target-thread", message: "a".repeat(65_536) },
        },
        source,
      ),
    ).resolves.toMatchObject({
      state: "completed",
      output: { status: "delivery_accepted", operationId: "operation-1" },
    });
  });
});

describe("delegated worker requests", () => {
  const target = {
    threadId: "thread-1",
    handle: "opaque-request",
    mutationId: "9cc5070a-a170-4f2e-baaa-39dd402b8f77",
  };
  const decision = { ...target, decision: "allow_once", reason: "The user requested this check." };
  const text = { questionId: "q1", answer: { kind: "text", value: "Use main." } };
  const choice = { questionId: "q2", answer: { kind: "single_choice", selectedOptionId: "o1", note: "Yes." } };
  const questionnaire = { ...target, response: { kind: "questionnaire", answers: [text, choice] } };
  const inbox = {
    ...target,
    response: { kind: "inbox", revision: 3, answers: [{ questionIndex: 4, answer: "Yes" }] },
  };

  function setup() {
    const service = {
      requests: vi.fn().mockResolvedValue({ requests: [], hasMore: false }),
      decide: vi.fn().mockResolvedValue({ status: "completed" }),
      answer: vi.fn().mockResolvedValue({ status: "admitted", deliveryOperationId: "op", deliveryState: "pending" }),
    };
    const canonical = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      delegatedRequests: service,
    });
    const caller = context();
    const invoke = (toolId: string, input: object) => canonical.invoke(
      { toolId, schemaVersion: 1, input, requestId: "request-1" },
      {
        scope: { tenantId: caller.tenantId, principalId: caller.principalId },
        subject: caller.subject,
        defaults: caller.defaults,
        policyIdentity: caller.policyIdentity,
        environmentAuthority: caller.environmentAuthority,
        adapter: "http",
        signal: caller.abortSignal,
      },
    );
    return { canonical, service, invoke };
  }

  it("binds the coordinator from trusted context across reads, decisions, questionnaires and partial inbox replies", async () => {
    const { canonical, service, invoke } = setup();
    const read = { threadId: "thread-1", noticeId: "notice" };
    service.requests.mockResolvedValue({
      requests: [
        { kind: "human_only", blocking: true },
        { kind: "approval", blocking: true, handle: target.handle, command: "git status", cwd: "/workspace" },
        { kind: "approval", blocking: true, handle: "check", command: "ls /tmp/review", blockedPath: "/tmp/review" },
        {
          kind: "questionnaire", blocking: true, handle: "question",
          questions: [
            { id: "q1", header: "Branch", prompt: "Which branch?", input: { kind: "text" } },
            { id: "q2", header: "Review", prompt: "Review?", input: {
              kind: "single_choice", options: [{ id: "o1", label: "Yes" }], allowNote: true,
            } },
          ],
        },
        { kind: "inbox", blocking: false, handle: "inbox", revision: 3,
          questions: [{ index: 4, title: "Complete?", options: null }] },
      ],
      hasMore: false,
    });
    const trusted = expect.objectContaining({ subject: context().subject, policyIdentity: context().policyIdentity });
    for (const [toolId, input, method] of [
      ["thread.requests", read, service.requests],
      ["thread.approval.decide", decision, service.decide],
      ["thread.approval.decide", { ...decision, decision: "deny" }, service.decide],
      ["thread.question.answer", questionnaire, service.answer],
      ["thread.question.answer", inbox, service.answer],
    ] as const) {
      expect(() => canonical.prepareInlineInvocation("http", "principal_client", {
        toolId, schemaVersion: 1, requestId: "request-1", input,
      })).toThrow(expect.objectContaining({ code: "permission_denied" }));
      await expect(invoke(toolId, input)).resolves.toMatchObject({ state: "completed" });
      expect(method).toHaveBeenLastCalledWith(input, trusted);
      await expect(invoke(toolId, { ...input, threadId: "controller-thread" }))
        .rejects.toMatchObject({ code: "permission_denied" });
    }
  });

  it("rejects forged authority, stale shapes and invalid responses before dispatch", async () => {
    const { invoke, service, canonical } = setup();
    for (const input of [{}, { threadId: "thread-1", sourceThreadId: "spoof" }, { threadId: "thread-1", grant: true }]) {
      await expect(invoke("thread.requests", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const override of [
      { decision: "allow_for_session" }, { decision: "cancel" }, { reason: " " }, { reason: "x".repeat(513) },
      { mutationId: "x".repeat(36) }, { handle: "x".repeat(513) }, { callbackId: "not-authority" },
    ]) {
      await expect(invoke("thread.approval.decide", { ...decision, ...override })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const response of [
      { kind: "questionnaire", answers: [text, text] },
      { kind: "questionnaire", answers: [{ questionId: "q1", answer: { kind: "unanswered" } }] },
      { kind: "questionnaire", answers: [{ questionId: "q1", answer: { kind: "text", value: "  " } }] },
      { kind: "questionnaire", answers: inbox.response.answers },
      { kind: "inbox", answers: inbox.response.answers },
      { ...inbox.response, answers: [...inbox.response.answers, ...inbox.response.answers] },
      { ...inbox.response, answers: [{ questionIndex: 1, answer: "😀".repeat(5000) }] },
    ]) {
      await expect(invoke("thread.question.answer", { ...target, response })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(canonical.registry.validatesOutput("thread.requests", 1, {
      requests: [{ kind: "human_only", blocking: true, handle: "sensitive" }], hasMore: false,
    })).toBe(false);
    expect(canonical.registry.validatesOutput("thread.requests", 1, {
      requests: [{ kind: "human_only", blocking: true, blockedPath: "/private" }], hasMore: false,
    })).toBe(false);
    expect(canonical.registry.validatesOutput("thread.requests", 1, {
      requests: [{ kind: "approval", blocking: true, handle: "check", command: "ls", blockedPath: "x".repeat(4097) }],
      hasMore: false,
    })).toBe(false);
    expect(service.requests).not.toHaveBeenCalled();
    expect(service.decide).not.toHaveBeenCalled();
    expect(service.answer).not.toHaveBeenCalled();
  });
});
