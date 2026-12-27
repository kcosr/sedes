import { describe, expect, it, vi } from "vitest";
import { agentToolCliResultSchema } from "../../src/internal/agent-tool-cli-protocol/index.js";
import { projectSedesMcpTool, sedesMcpGatewayTools } from "../../src/internal/agent-tool-mcp/mcp-tool-projection.js";
import { OPENCODE_MCP_PROTOCOL_VERSION, opencodeMcpHello } from "../../src/internal/opencode-mcp/contracts.js";
import type { QuotaResult, QuotaService } from "../../src/server/agent-tools/tools/quota-get-tool.js";
import { BackendError } from "../../src/server/backends/contracts.js";
import { DomainError } from "../../src/server/domain/errors.js";
import { AgentToolOutput } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import type { AgentToolDefinition } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import {
  CanonicalAgentToolRequestError,
  CanonicalInlineAgentToolService,
  mapAgentToolDomainError,
} from "../../src/server/agent-tools/invocation/canonical-inline-agent-tool-service.js";
import { agentContextToolDefinition } from "../../src/server/agent-tools/tools/agent-context-tool.js";
import type { AgentManagementService } from "../../src/server/agent-tools/application/agent-management-service.js";
import { createTaskUpdateToolDefinition } from "../../src/server/agent-tools/tools/task-management-tools.js";
import { AutomationAgentToolService } from "../../src/server/agent-tools/tools/automation-agent-tool-service.js";
import { createAutomationCreateToolDefinition } from "../../src/server/agent-tools/tools/automation-create-tool.js";
import { maximumPreviewResult, maximumPreviewPng } from "../helpers/page-preview-media-fixture.js";

const source = {
  scope: { tenantId: "tenant-1", principalId: "principal-1" },
  subject: {
    kind: "thread_agent" as const,
    sourceThreadId: "source-thread",
    backendKind: "pi" as const,
    runtimeGeneration: "runtime-1",
    activeTurnId: "turn-1",
    trigger: "agent_call" as const,
  },
  defaults: {
    kind: "thread_agent" as const,
    environmentId: "environment-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    threadId: "source-thread",
  },
  policyIdentity: {
    ownerKind: "thread" as const,
    ownerId: "source-thread",
    revision: 1,
  },
  environmentAuthority: {
    id: "grant-1",
    callerKind: "thread_agent" as const,
    resourceScope: { allowOtherEnvironments: true, allowOtherProjects: true },
    defaults: {
      kind: "thread_agent" as const,
      environmentId: "environment-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      threadId: "source-thread",
    },
    policyIdentity: {
      ownerKind: "thread" as const,
      ownerId: "source-thread",
      revision: 1,
    },
    admittedEnvironmentIds: ["environment-1"],
    targetEnvironmentIds: ["environment-1"],
    resolvedResourceRefs: [],
    canonicalInputDigest: "input-digest",
    authorityDigest: "authority-digest",
    display: { targetEnvironmentLabels: [], resourceLabels: [] },
  },
  adapter: "http" as const,
  signal: new AbortController().signal,
};

function writeDefinition(input: {
  readonly execute: AgentToolDefinition["execute"];
  readonly effects?: AgentToolDefinition["effects"];
}): AgentToolDefinition {
  return {
    ...agentContextToolDefinition,
    id: "example.write",
    schemaVersion: 2,
    outputMediaTypes: ["image/png"],
    description: "Writes one bounded example.",
    effects: input.effects ?? {
      application: "write",
      modelUsage: "none",
      external: "none",
    },
    execution: {
      ...agentContextToolDefinition.execution,
      supportsCancellation: false,
      concurrencyClass: "example_write",
      uncertainExternalOutcome: true,
    },
    catalog: { groupId: "tasks", label: "Example write", order: 999 },
    adapters: {
      pi: { name: "sedes_example_write", label: "Sedes example write" },
      mcp: { name: "sedes_example_write" },
      http: { invocation: "inline" },
      cli: { command: "example.write" },
    },
    execute: input.execute,
  };
}

describe("CanonicalInlineAgentToolService", () => {
  it("exposes quota reads independently to authorized thread agents on every adapter", async () => {
    const execute = vi.fn<QuotaService["execute"]>().mockResolvedValue({ items: [] });
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined }, quota: { execute },
    });
    const request = { toolId: "quota.get", schemaVersion: 1, requestId: "read-quota",
      input: { all: true, refresh: "if_stale", maxAgeSeconds: 300 } };
    for (const adapter of ["pi_sdk", "pi_rpc", "mcp", "http", "cli"] as const) {
      const summaries = service.catalogSummaries(adapter, "thread_agent", new Set(["quota.get"]));
      expect(summaries).toMatchObject([{ id: "quota.get", group: { id: "quota" } }]);
      expect(service.catalogSummaries(adapter, "thread_agent", new Set())).toEqual([]);
      expect(() => service.prepareInlineInvocation(adapter, "principal_client", request))
        .toThrowError(expect.objectContaining({ code: "permission_denied" }));
      await expect(service.invoke(request, { ...source, adapter })).resolves.toMatchObject({
        state: "completed", output: { items: [] },
      });
      expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({
        adapter, tenantId: "tenant-1", principalId: "principal-1", abortSignal: expect.any(AbortSignal),
      }), request.input);
    }
    const tools = service.catalogSummaries("mcp", "thread_agent", new Set(["quota.get"]));
    expect(opencodeMcpHello.safeParse({
      protocolVersion: OPENCODE_MCP_PROTOCOL_VERSION, streamID: "10000000-0000-4000-8000-000000000001", catalog: tools,
    }).success).toBe(true);
    expect(sedesMcpGatewayTools(tools, "2025-11-25").map(tool => tool.name)).toEqual(["sedes_catalog", "sedes_read"]);
    const [description] = service.describeMany("mcp", "thread_agent", ["quota.get"]);
    expect(projectSedesMcpTool(description!, "2025-11-25")).toMatchObject({
      name: "sedes_quota_get", annotations: { readOnlyHint: true },
    });
  });

  it("bounds the largest quota report and rejects provider identity fields at the tool boundary", async () => {
    const reading: QuotaResult["items"][number] = {
      backendId: "backend", environmentId: "environment", label: "Antigravity", kind: "antigravity",
      status: "available", context: "backend", source: "probe", observedAt: "2026-12-21T16:00:00.000Z",
      ageSeconds: 0, providerMayCache: true, accountFingerprint: null, plan: null,
      includedUsageAllowed: null, effectiveRemainingPercent: null,
      windows: Array.from({ length: 8 }, () => ({
        scope: "model", modelLabel: "Gemini", selected: false, durationMinutes: 300,
        remainingPercent: 33.5, resetsAt: "2026-12-21T16:45:00.000Z", resetsInSeconds: 2700,
      })),
    };
    const output = { items: Array.from({ length: 64 }, (_, index) => ({ ...reading, backendId: String(index) })) };
    const execute = vi.fn<QuotaService["execute"]>().mockResolvedValue(output);
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined }, quota: { execute },
    });
    const request = { toolId: "quota.get", schemaVersion: 1, requestId: "batch", input: { all: true } };
    for (const input of [{ maxAgeSeconds: 0 }, { maxAgeSeconds: 601 }, { refresh: "sometimes" }, { tenantId: "other" }]) {
      await expect(service.invoke({ ...request, input }, source)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(execute).not.toHaveBeenCalled();
    const value = await service.invoke(request, source);
    expect(agentToolCliResultSchema.safeParse({ type: "invoke", value }).success).toBe(true);
    const leaked = { ...reading, accountId: "private" };
    execute.mockResolvedValueOnce({ items: [leaked] });
    await expect(service.invoke(request, source)).rejects.toMatchObject({ code: "internal_error" });
  });

  const media = { type: "image" as const, mimeType: "image/png" as const,
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3x8AAAAASUVORK5CYII=" };
  const mediaOutput = { threadId: "source-thread", workspaceId: "workspace-1", projectId: "project-1", backend: "pi" };
  const mediaRequest = { toolId: "example.write", schemaVersion: 2, requestId: "media-request", input: {} };

  it("keeps validated model media outside the canonical JSON output", async () => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [writeDefinition({ execute: async () => new AgentToolOutput(mediaOutput, [media]) })],
    });
    await expect(service.invoke(mediaRequest, source)).resolves.toMatchObject({ state: "completed", output: mediaOutput, modelContent: [media] });
  });

  it("rejects undeclared image output and advertises declared media independently of outputSchema", async () => {
    const { outputMediaTypes: _media, ...undeclared } = writeDefinition({ execute: async () => new AgentToolOutput(mediaOutput, [media]) });
    const service = new CanonicalInlineAgentToolService({ application: { readThreadStatus: async () => undefined }, additionalDefinitions: [undeclared] });
    await expect(service.invoke(mediaRequest, source)).rejects.toMatchObject({ code: "internal_error" });
    const declared = new CanonicalInlineAgentToolService({ application: { readThreadStatus: async () => undefined }, additionalDefinitions: [writeDefinition({ execute: async () => new AgentToolOutput(mediaOutput, [media]) })] });
    expect(declared.describeMany("http", "thread_agent", ["example.write"])[0]).toMatchObject({ outputMediaTypes: ["image/png"], outputSchema: agentContextToolDefinition.outputSchema });
    expect(declared.catalogSummaries("http", "thread_agent").find(tool => tool.id === "example.write")).toMatchObject({ outputMediaTypes: ["image/png"] });
  });

  it("admits maximum PNG and worst escaped production console, rejecting one decoded byte over", async () => {
    const maximum = maximumPreviewResult();
    let result = new AgentToolOutput(maximum.output, maximum.modelContent);
    const service = new CanonicalInlineAgentToolService({ application: { readThreadStatus: async () => undefined }, pages: { execute: async () => result } as never });
    const request = { toolId: "page.preview", schemaVersion: 1, requestId: "max-preview", input: { html: "<p>test</p>" } };
    await expect(service.invoke(request, source)).resolves.toMatchObject({ output: maximum.output, modelContent: maximum.modelContent });
    result = new AgentToolOutput(maximum.output, [{ ...maximum.modelContent[0]!, data: maximumPreviewPng(1).toString("base64") }]);
    await expect(service.invoke({ ...request, requestId: "over-preview" }, source)).rejects.toMatchObject({ code: "internal_error" });
  });

  it.each([
    [{ ...media, data: "not a png" }],
    [{ ...media, mimeType: "image/jpeg" }],
    [{ ...media, data: Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(2 * 1024 * 1024)]).toString("base64") }],
  ])("rejects invalid model content without returning partial output", async (content) => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [writeDefinition({ execute: async () => new AgentToolOutput(mediaOutput, content as never) })],
    });
    await expect(service.invoke(mediaRequest, source)).rejects.toMatchObject({ code: "internal_error" });
  });

  it("counts model content against the declared output budget", async () => {
    const definition = writeDefinition({ execute: async () => new AgentToolOutput(mediaOutput, [media]) });
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [{ ...definition, execution: { ...definition.execution, maximumOutputBytes: 150 } }],
    });
    await expect(service.invoke(mediaRequest, source)).rejects.toMatchObject({ code: "internal_error" });
  });

  it("drops completed media when the caller cancels before delivery", async () => {
    const controller = new AbortController();
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [writeDefinition({ execute: async () => {
        controller.abort();
        return new AgentToolOutput(mediaOutput, [media]);
      } })],
    });
    await expect(service.invoke(mediaRequest, { ...source, signal: controller.signal })).rejects.toMatchObject({ code: "cancelled" });
  });

  it("lists only explicit deterministic deployment exposure", () => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
    });
    expect(service.catalog("http", "thread_agent").map(({ id }) => id)).toEqual(
      ["agent.context", "thread.status", "client.list", "client.end_interaction", "client.switch_thread", "client.settings.get", "client.settings.update", "client.replay_turn", "client.open_url",
        "voice.list_pending", "voice.submit_result", "voice.send_update"],
    );
    expect(
      service
        .catalog("http", "thread_agent")
        .every(({ deployment }) => deployment?.eligible),
    ).toBe(true);
  });

  it("filters and denies tools for a caller kind they do not admit", async () => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
    });
    const principalDefaults = {
      kind: "principal_client" as const,
      environmentId: "environment-1",
    };
    const principalPolicyIdentity = {
      ownerKind: "principal_client" as const,
      ownerId: "client-1",
      revision: 1,
      credentialGeneration: 1,
    };
    const principalSource = {
      ...source,
      subject: {
        kind: "principal_client" as const,
        clientId: "client-1",
        credentialGeneration: 1,
      },
      defaults: principalDefaults,
      policyIdentity: principalPolicyIdentity,
      environmentAuthority: {
        ...source.environmentAuthority,
        callerKind: "principal_client" as const,
        defaults: principalDefaults,
        policyIdentity: principalPolicyIdentity,
      },
    };

    expect(
      service.catalog("http", "principal_client").map(({ id }) => id),
    ).toEqual(["thread.status"]);
    expect(
      service.catalogSummaries("http", "principal_client").map(({ id }) => id),
    ).toEqual(["thread.status"]);
    expect(() =>
      service.describeMany("http", "principal_client", ["agent.context"]),
    ).toThrow(expect.objectContaining({ code: "not_found" }));
    await expect(
      service.invoke(
        {
          toolId: "agent.context",
          schemaVersion: 5,
          requestId: "ineligible-principal-client",
          input: {},
        },
        principalSource,
      ),
    ).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("returns resolved source context without accepting identity input", async () => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      invocationId: () => "invocation-1",
    });
    await expect(
      service.invoke(
        {
          toolId: "agent.context",
          schemaVersion: 5,
          requestId: "request-1",
          input: {},
        },
        source,
      ),
    ).resolves.toEqual({
      invocationId: "invocation-1",
      state: "completed",
      output: {
        threadId: "source-thread",
        workspaceId: "workspace-1",
        projectId: "project-1",
        backend: "pi",
      },
    });
    await expect(
      service.invoke(
        {
          toolId: "agent.context",
          schemaVersion: 5,
          requestId: "request-2",
          input: { sourceThreadId: "forged" },
        },
        source,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("rejects mismatched caller, defaults, policy, and environment authority", async () => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
    });
    await expect(
      service.invoke(
        {
          toolId: "agent.context",
          schemaVersion: 5,
          requestId: "incoherent-authority",
          input: {},
        },
        {
          ...source,
          policyIdentity: {
            ...source.policyIdentity,
            ownerId: "different-thread",
          },
        },
      ),
    ).rejects.toThrow("trusted_agent_tool_authority_incoherent");
  });

  it("scopes thread status through the injected reader and bounds its output", async () => {
    const snoozedUntil = "2026-11-30T00:00:00.000Z";
    const wakeReminder = "\u0001".repeat(1_000);
    const readThreadStatus = vi.fn(async () => ({
      threadId: "target-thread",
      backend: "codex_app_server" as const,
      lifecycle: "snoozed" as const,
      snoozedUntil,
      wakeReminder,
      unseenCompletion: true as const,
      pinned: false,
      group: null,
      activity: "waiting_for_input" as const,
    }));
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus },
      invocationId: () => "invocation-2",
    });
    await expect(
      service.invoke(
        {
          toolId: "thread.status",
          schemaVersion: 11,
          requestId: "request-3",
          input: { threadId: "target-thread" },
        },
        source,
      ),
    ).resolves.toMatchObject({
      state: "completed",
      output: {
        threadId: "target-thread",
        lifecycle: "snoozed",
        snoozedUntil,
        wakeReminder,
        unseenCompletion: true,
        pinned: false,
        group: null,
        activity: "waiting_for_input",
      },
    });
    expect(readThreadStatus).toHaveBeenCalledWith(
      source.scope,
      "target-thread",
      source.environmentAuthority,
      expect.any(AbortSignal),
    );
  });

  it("returns stable not-found and cancellation errors", async () => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
    });
    await expect(
      service.invoke(
        {
          toolId: "thread.status",
          schemaVersion: 11,
          requestId: "missing",
          input: { threadId: "missing-thread" },
        },
        source,
      ),
    ).rejects.toEqual(
      expect.objectContaining<Partial<CanonicalAgentToolRequestError>>({
        code: "not_found",
        retryable: false,
      }),
    );

    const abort = new AbortController();
    abort.abort();
    await expect(
      service.invoke(
        {
          toolId: "agent.context",
          schemaVersion: 5,
          requestId: "cancelled",
          input: {},
        },
        { ...source, signal: abort.signal },
      ),
    ).rejects.toMatchObject({ code: "cancelled" });
  });

  it("cancels an in-flight execution through the advertised signal", async () => {
    let executionSignal: AbortSignal | undefined;
    const service = new CanonicalInlineAgentToolService({
      application: {
        readThreadStatus: async (_scope, _threadId, _authority, signal) => {
          executionSignal = signal;
          return new Promise(() => undefined);
        },
      },
    });
    const abort = new AbortController();
    const invocation = service.invoke(
      {
        toolId: "thread.status",
        schemaVersion: 11,
        requestId: "in-flight-cancel",
        input: { threadId: "target-thread" },
      },
      { ...source, signal: abort.signal },
    );

    await vi.waitFor(() => expect(executionSignal).toBeInstanceOf(AbortSignal));
    abort.abort(new Error("caller_cancelled"));
    await expect(invocation).rejects.toMatchObject({ code: "cancelled" });
    expect(executionSignal?.aborted).toBe(true);
  });

  it("aborts active execution signals and drains them before close settles", async () => {
    let executionSignal: AbortSignal | undefined;
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [
        {
          ...agentContextToolDefinition,
          id: "example.shutdown-aware",
          schemaVersion: 2,
          adapters: {
            pi: {
              name: "sedes_example_shutdown_aware",
              label: "Sedes shutdown-aware example",
            },
            mcp: { name: "sedes_example_shutdown-aware" },
            http: { invocation: "inline" },
            cli: { command: "example.shutdown-aware" },
          },
          async execute(_input, context) {
            executionSignal = context.abortSignal;
            await new Promise<void>((resolve) => {
              context.abortSignal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
            return {
              threadId: context.defaults.threadId!,
              workspaceId: context.defaults.workspaceId!,
              projectId: "project-1",
              backend:
                context.subject.kind === "thread_agent"
                  ? context.subject.backendKind
                  : "pi",
            };
          },
        },
      ],
    });
    const invocation = service.invoke(
      {
        toolId: "example.shutdown-aware",
        schemaVersion: 2,
        requestId: "shutdown-aware",
        input: {},
      },
      source,
    );
    await vi.waitFor(() => expect(executionSignal).toBeInstanceOf(AbortSignal));

    const firstClose = service.close();
    expect(service.close()).toBe(firstClose);
    await expect(invocation).rejects.toMatchObject({ code: "cancelled" });
    await expect(firstClose).resolves.toBeUndefined();
    expect(executionSignal?.aborted).toBe(true);
  });

  it("bounds an execution that ignores cancellation by its adapter deadline", async () => {
    vi.useFakeTimers();
    try {
      let executionSignal: AbortSignal | undefined;
      const service = new CanonicalInlineAgentToolService({
        application: {
        readThreadStatus: async (_scope, _threadId, _authority, signal) => {
            executionSignal = signal;
            return new Promise(() => undefined);
          },
        },
      });
      const invocation = service.invoke(
        {
          toolId: "thread.status",
          schemaVersion: 11,
          requestId: "deadline",
          input: { threadId: "target-thread" },
        },
        source,
      );

      const rejection = expect(invocation).rejects.toMatchObject({
        code: "timed_out",
        retryable: true,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await rejection;
      expect(executionSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("executes admitted writes once with a fresh hidden mutation id", async () => {
    const calls: Array<{ mutationId: string; requestId: string }> = [];
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      invocationId: () => "invocation-write",
      mutationId: (() => {
        let next = 0;
        return () => `mutation-${++next}`;
      })(),
      additionalDefinitions: [
        writeDefinition({
          execute: async (_input, context) => {
            calls.push({
              mutationId: context.mutationId,
              requestId: context.requestId,
            });
            return {
              threadId: context.defaults.threadId!,
              workspaceId: context.defaults.workspaceId!,
              projectId: "project-1",
              backend:
                context.subject.kind === "thread_agent"
                  ? context.subject.backendKind
                  : "pi",
            };
          },
        }),
      ],
    });

    for (let index = 0; index < 2; index += 1) {
      await expect(
        service.invoke(
          {
            toolId: "example.write",
            schemaVersion: 2,
            requestId: "same-correlation-id",
            input: {},
          },
          source,
        ),
      ).resolves.toMatchObject({ state: "completed" });
    }
    expect(calls).toEqual([
      { mutationId: "mutation-1", requestId: "same-correlation-id" },
      { mutationId: "mutation-2", requestId: "same-correlation-id" },
    ]);
  });

  it("announces invocation identity before entering domain execution", async () => {
    const order: string[] = [];
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      invocationId: () => "invocation-before-write",
      additionalDefinitions: [
        writeDefinition({
          execute: async (_input, context) => {
            order.push(`execute:${context.invocationId}`);
            return {
              threadId: context.defaults.threadId!,
              workspaceId: context.defaults.workspaceId!,
              projectId: "project-1",
              backend:
                context.subject.kind === "thread_agent"
                  ? context.subject.backendKind
                  : "pi",
            };
          },
        }),
      ],
    });
    await service.invoke(
      {
        toolId: "example.write",
        schemaVersion: 2,
        requestId: "invocation-start-order",
        input: {},
      },
      {
        ...source,
        onInvocationStarted: (invocationId) => {
          order.push(`started:${invocationId}`);
        },
      },
    );
    expect(order).toEqual([
      "started:invocation-before-write",
      "execute:invocation-before-write",
    ]);
  });

  it("never enters a write after shutdown interrupts its invocation-start hook", async () => {
    let releaseStart!: () => void;
    const invocationStarted = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const execute = vi.fn(async (_input, context) => ({
      threadId: context.defaults.threadId!,
      workspaceId: context.defaults.workspaceId!,
      projectId: "project-1",
      backend:
        context.subject.kind === "thread_agent"
          ? context.subject.backendKind
          : "pi",
    }));
    const onInvocationStarted = vi.fn(() => invocationStarted);
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [writeDefinition({ execute })],
    });
    const invocation = service.invoke(
      {
        toolId: "example.write",
        schemaVersion: 2,
        requestId: "shutdown-before-write",
        input: {},
      },
      { ...source, onInvocationStarted },
    );
    await vi.waitFor(() => expect(onInvocationStarted).toHaveBeenCalledOnce());

    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    await expect(invocation).rejects.toMatchObject({ code: "cancelled" });
    await Promise.resolve();
    expect(closed).toBe(false);
    releaseStart();
    await closing;
    expect(execute).not.toHaveBeenCalled();
  });

  it("mirrors a source abort raced between admission and boundary setup", async () => {
    const execute = vi.fn(async () => ({}));
    const live = new AbortController();
    const aborted = new AbortController();
    aborted.abort(new Error("raced_source_abort"));
    let signalReads = 0;
    const racedSource = { ...source };
    Object.defineProperty(racedSource, "signal", {
      get: () => (++signalReads === 1 ? live.signal : aborted.signal),
    });
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [writeDefinition({ execute })],
    });

    await expect(
      service.invoke(
        {
          toolId: "example.write",
          schemaVersion: 2,
          requestId: "raced-source-abort",
          input: {},
        },
        racedSource,
      ),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("admits the approved durable-effect combinations", async () => {
    const execute = vi.fn(async (_input, context) => ({
      threadId: context.defaults.threadId!,
      workspaceId: context.defaults.workspaceId!,
      projectId: "project-1",
      backend:
        context.subject.kind === "thread_agent"
          ? context.subject.backendKind
          : "pi",
    }));
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [
        writeDefinition({
          execute,
          effects: {
            application: "write",
            modelUsage: "agent_execution",
            external: "durable_side_effect",
          },
        }),
      ],
    });
    await expect(
      service.invoke(
        {
          toolId: "example.write",
          schemaVersion: 2,
          requestId: "model-start",
          input: {},
        },
        source,
      ),
    ).resolves.toMatchObject({ state: "completed" });
    expect(execute).toHaveBeenCalledTimes(1);

    const externalWrite = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [
        writeDefinition({
          execute,
          effects: {
            application: "write",
            modelUsage: "none",
            external: "durable_side_effect",
          },
        }),
      ],
    });
    await expect(
      externalWrite.invoke(
        {
          toolId: "example.write",
          schemaVersion: 2,
          requestId: "durable-write",
          input: {},
        },
        source,
      ),
    ).resolves.toMatchObject({ state: "completed" });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("admits destructive external actions while rejecting unsupported model-usage mixtures", async () => {
    const execute = vi.fn(async () => mediaOutput);
    const destructive = writeDefinition({ execute });
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [
        {
          ...destructive,
          effects: {
            application: "destructive",
            modelUsage: "none",
            external: "durable_side_effect",
          },
        },
      ],
    });
    await expect(
      service.invoke(
        {
          toolId: "example.write",
          schemaVersion: 2,
          requestId: "destructive",
          input: {},
        },
        source,
      ),
    ).resolves.toMatchObject({ state: "completed", output: mediaOutput });
    expect(execute).toHaveBeenCalledOnce();
    const unsupported = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [{ ...destructive, effects: { application: "destructive", modelUsage: "agent_execution", external: "durable_side_effect" } }],
    });
    await expect(unsupported.invoke({
      toolId: "example.write", schemaVersion: 2, requestId: "unsupported-effects", input: {},
    }, source)).rejects.toMatchObject({ code: "permission_denied" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("ends only the wait when a write times out and never replays it", async () => {
    vi.useFakeTimers();
    try {
      const committed: string[] = [];
      const execute = vi.fn(
        async (
          _input: unknown,
          context: Parameters<AgentToolDefinition["execute"]>[1],
        ) =>
          new Promise((resolve) => {
            setTimeout(() => {
              committed.push(context.mutationId);
              resolve({
                threadId: context.defaults.threadId!,
                workspaceId: context.defaults.workspaceId!,
                projectId: "project-1",
                backend:
                  context.subject.kind === "thread_agent"
                    ? context.subject.backendKind
                    : "pi",
              });
            }, 31_000);
          }),
      );
      const service = new CanonicalInlineAgentToolService({
        application: { readThreadStatus: async () => undefined },
        mutationId: () => "late-write-mutation",
        additionalDefinitions: [writeDefinition({ execute })],
      });
      const invocation = service.invoke(
        {
          toolId: "example.write",
          schemaVersion: 2,
          requestId: "late-write",
          input: {},
        },
        source,
      );

      const rejection = expect(invocation).rejects.toMatchObject({
        code: "timed_out",
        retryable: true,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await rejection;
      expect(execute).toHaveBeenCalledTimes(1);
      expect(committed).toEqual([]);
      let closed = false;
      const closing = service.close().then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await closing;
      expect(committed).toEqual(["late-write-mutation"]);
      expect(execute).toHaveBeenCalledTimes(1);
      await expect(
        service.invoke(
          {
            toolId: "example.write",
            schemaVersion: 2,
            requestId: "after-close",
            input: {},
          },
          source,
        ),
      ).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps shared Zod refinements to invalid_input", async () => {
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [
        createTaskUpdateToolDefinition({} as AgentManagementService),
      ],
    });

    await expect(
      service.invoke(
        {
          toolId: "task.update",
          schemaVersion: 3,
          requestId: "empty-task-update",
          input: {
            taskId: "0191cfe0-7d51-7a51-ae51-111111111111",
            expectedRevision: 0,
          },
        },
        source,
      ),
    ).rejects.toMatchObject({ code: "invalid_input", retryable: false });
  });

  it("rejects a blank automation prompt as invalid input before domain mutation", async () => {
    const create = vi.fn();
    const automations = new AutomationAgentToolService({
      toolPolicies: {} as never,
      principalToolClients: {} as never,
      automations: { create } as never,
      mutationRecords: {} as never,
      threads: { snapshot: vi.fn() } as never,
      inventory: {
        getThread: vi.fn(() => ({
          thread: {
            id: source.defaults.threadId,
            environmentId: source.defaults.environmentId,
          },
        })),
      } as never,
    });
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [
        createAutomationCreateToolDefinition(automations),
      ],
    });

    await expect(
      service.invoke(
        {
          toolId: "automation.create",
          schemaVersion: 4,
          requestId: "blank-automation-prompt",
          input: {
            name: "Review", initialState: "paused", mutationId: "6ba7b810-9dad-41d1-80b4-00c04fd430c8", misfirePolicy: null,
            prompt: " \n ",
            runMode: "same_thread",
            schedule: {
              kind: "date_time",
              runAt: "2026-08-09T00:00:00.000Z",
            },
          },
        },
        {
          ...source,
          environmentAuthority: {
            ...source.environmentAuthority,
            resolvedResourceRefs: [
              {
                kind: "thread" as const,
                id: source.defaults.threadId,
                environmentId: source.defaults.environmentId,
              },
            ],
          },
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_input", retryable: false });
    expect(create).not.toHaveBeenCalled();
  });

  it("maps domain failures to bounded stable tool errors", () => {
    expect(
      mapAgentToolDomainError(new DomainError("not_found", "secret")),
    ).toMatchObject({ code: "not_found", retryable: false });
    expect(
      mapAgentToolDomainError(
        new DomainError("task_revision_conflict", "secret"),
      ),
    ).toMatchObject({ code: "conflict", retryable: false });
    expect(
      mapAgentToolDomainError(
        new DomainError("workspace_file_download_too_large", "secret"),
      ),
    ).toMatchObject({ code: "conflict", retryable: false });
    for (const retryable of [false, true]) {
      const error = mapAgentToolDomainError(new DomainError("invalid_transition", "private details", retryable));
      expect(error).toMatchObject({ code: "conflict", retryable });
      expect(error.message).not.toContain("private details");
    }
    expect(
      mapAgentToolDomainError(new DomainError("cursor_invalid", "secret")),
    ).toMatchObject({ code: "invalid_input", retryable: false });
    expect(
      mapAgentToolDomainError(
        new DomainError("runtime_unavailable", "secret", true),
      ),
    ).toMatchObject({ code: "unavailable", retryable: true });
    expect(
      mapAgentToolDomainError(
        new DomainError("operation_outcome_uncertain", "secret"),
      ),
    ).toMatchObject({ code: "uncertain_outcome", retryable: false });
  });

  it.each([
    ["not_found", "not_found"], ["permission_denied", "permission_denied"],
    ["invalid_state", "conflict"], ["unavailable", "unavailable"], ["internal", "internal_error"],
  ] as const)("maps %s backend failures to safe tool errors", async (category, code) => {
    const safeMessage = "The native conversation history is unavailable.";
    const failure = new BackendError({ category, retryable: category === "unavailable",
      crossedSubmissionBoundary: false, safeMessage, backendCode: "native_private_code" },
      { cause: new Error("private provider credential diagnostic") });
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [writeDefinition({ execute: async () => { throw failure; } })],
    });
    await expect(service.invoke({ toolId: "example.write", schemaVersion: 2, requestId: `backend-${category}`, input: {} }, source))
      .rejects.toMatchObject({ code, message: category === "internal" ? "The tool invocation failed." : safeMessage,
        retryable: category === "unavailable" });
    await service.close();
  });

  it("explains a removed-project write rejection without exposing other database errors", async () => {
    const message = "The project was removed. Restore it before adding saved work.";
    const execute = vi.fn(async () => {
      throw Object.assign(new Error(message), { code: "SQLITE_CONSTRAINT_TRIGGER" });
    });
    const service = new CanonicalInlineAgentToolService({
      application: { readThreadStatus: async () => undefined },
      additionalDefinitions: [writeDefinition({ execute })],
    });
    const request = { toolId: "example.write", schemaVersion: 2, requestId: "removed-project", input: {} };
    await expect(service.invoke(request, source)).rejects.toMatchObject({
      code: "conflict",
      message: "This project or location was removed. Restore it before adding saved work.",
      retryable: false,
    });
    execute.mockRejectedValueOnce(Object.assign(new Error("private database diagnostic"), { code: "SQLITE_CONSTRAINT_TRIGGER" }));
    await expect(service.invoke({ ...request, requestId: "unrelated-database-failure" }, source))
      .rejects.toMatchObject({ code: "internal_error", message: "The tool invocation failed." });
    await service.close();
  });
});
