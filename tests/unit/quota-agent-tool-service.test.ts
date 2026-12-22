import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executionBackendDefaults } from "../../src/shared/execution-configuration-defaults.js";
import type { BackendAccountUsage } from "../../src/shared/protocol/account-usage.js";
import type { ConfigurationDocument } from "../../src/shared/protocol/configuration-admin.js";
import { ExecutionManagementAccess } from "../../src/server/agent-tools/application/execution-management-access.js";
import type { TrustedToolInvocationContext } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import {
  AgentToolEnvironmentAuthorityResolver, createTrustedEnvironmentAuthorityGrant, type AgentToolEnvironmentAuthorityReader,
} from "../../src/server/agent-tools/environment/environment-authority.js";
import { CANONICAL_AGENT_TOOL_MANIFEST } from "../../src/server/agent-tools/registry/canonical-agent-tool-manifest.js";
import { QuotaAgentToolService } from "../../src/server/agent-tools/tools/quota-agent-tool-service.js";
import type { QuotaInput } from "../../src/server/agent-tools/tools/quota-get-tool.js";
import { NO_BACKEND_ACCOUNT_USAGE, type BackendAccountUsageSource } from "../../src/server/backends/backend-account-usage.js";
import type { BackendKind } from "../../src/server/backends/contracts.js";

const scope = { tenantId: "tenant", principalId: "principal" };
const source = { id: "caller", backendInstanceId: "codex", environmentId: "local", projectId: "project", workspaceId: "workspace" };
const defaults = { kind: "thread_agent", threadId: source.id, environmentId: "local", projectId: "project", workspaceId: "workspace" } as const;
const tool = CANONICAL_AGENT_TOOL_MANIFEST["quota.get"];
const policyIdentity = { ownerKind: "thread", ownerId: source.id, revision: 1 } as const;
const now = Date.parse("2026-12-21T20:00:00Z");
function usage(patch: Partial<BackendAccountUsage> = {}): BackendAccountUsage {
  return {
    capturedAt: now - 10_000, accountId: "private account", plan: "Pro", includedUsageAllowed: true,
    windows: [
      { scope: { kind: "account" }, durationMinutes: 300, remainingPercent: 70, resetsAt: now + 100_000 },
      { scope: { kind: "account" }, durationMinutes: 10080, remainingPercent: 32, resetsAt: now + 500_000 },
    ], ...patch,
  };
}

function reader(sample: BackendAccountUsage | null = usage()) {
  const refresh = vi.fn(async (_signal: AbortSignal): Promise<BackendAccountUsage | null> => sample = usage({ capturedAt: now }));
  const state = { ...NO_BACKEND_ACCOUNT_USAGE, supported: true,
    quotaSnapshot: () => sample, refresh, modelKeys: vi.fn((_model: string): string[] | undefined => undefined),
    set(value: BackendAccountUsage | null) { sample = value; },
  };
  return state;
}

function fixture(allowOtherEnvironments = true) {
  const resourceScope = { allowOtherEnvironments, allowOtherProjects: false };
  const config: ConfigurationDocument = { backends: [], targets: [], defaultTargetId: null, webSearch: null, executionEnvironments: [] };
  const sources = new Map<string, BackendAccountUsageSource | "blocked">();
  function add(id: string, kind: BackendKind, environment = "local") {
    const factory = executionBackendDefaults[kind];
    config.backends.push({ ...factory.createBackend(id), label: id });
    config.targets.push(factory.createTarget(id + "-connection", id, environment));
    const live = reader();
    sources.set(id, live);
    return live;
  }
  const codex = add("codex", "codex_app_server");
  const claude = add("claude", "claude_agent_sdk");
  const gemini = add("gemini", "antigravity", "remote");
  const environments = ["local", "remote"].map(id => ({ id, environmentId: id }));
  const accessReader: AgentToolEnvironmentAuthorityReader = {
    resolveBackend: (_scope, id) => {
      const target = config.targets.find(row => row.backendInstanceId === id);
      return target && { id, environmentId: target.executionEnvironmentId };
    },
    resolveThread: (_scope, id) => id === source.id ? source : id === "other" ? { ...source, id, projectId: "other" } :
      id === "worker" ? { ...source, id, backendInstanceId: "claude" } : undefined,
    resolveConfiguredEnvironment: (_scope, id) => environments.find(item => item.id === id),
    listEnvironments: () => environments,
    resolveTarget: () => undefined, resolveConfigurationTarget: () => undefined, resolveWorkspaceProject: () => undefined,
    resolveRuntimeReceipt: () => undefined, resolveConfigurationMutation: () => undefined, resolveThreadTemplate: () => undefined,
    resolveEnvironment: () => undefined, resolveWorkspace: () => undefined, resolveAutomation: () => undefined,
    resolveThreadFamily: () => undefined, resolveTask: () => undefined, resolveWorkpad: () => undefined,
    resolveProject: () => undefined, resolveSavedAgent: () => undefined,
  };
  const policy = {
    tenantId: scope.tenantId, ownerPrincipalId: scope.principalId, applicationThreadId: source.id, enabled: true,
    enabledToolIds: [tool.id], revision: 1, resourceScope, updatedAt: 0, policySet: null,
    presentation: { surface: "native", mode: "individual" } as const,
  };
  const access = new ExecutionManagementAccess(accessReader, { getDurable: () => policy });
  const prepare = vi.fn(async () => {});
  const threadModel = vi.fn(async (): Promise<string | undefined> => undefined);
  const service = new QuotaAgentToolService({
    scope, access, installationKey: Buffer.alloc(32, 42), configuration: () => config,
    resolve: target => sources.get(target.backendId) ?? "unavailable", prepare, threadModel,
  });
  const controller = new AbortController();
  async function call(input: QuotaInput, patch: Partial<TrustedToolInvocationContext> = {}) {
    const resolved = new AgentToolEnvironmentAuthorityResolver(accessReader).resolve({ tool, input, scope, defaults, resourceScope });
    const context: TrustedToolInvocationContext = {
      ...scope, invocationId: "invocation", mutationId: "mutation", requestId: "request",
      defaults, policyIdentity, adapter: "mcp", subject: { kind: "thread_agent", sourceThreadId: "caller", backendKind: "codex_app_server" },
      effectiveCapabilities: [], hasCapability: () => false, reportProgress: () => {}, abortSignal: controller.signal,
      environmentAuthority: createTrustedEnvironmentAuthorityGrant({ ...resolved, tool, callerKind: "thread_agent",
        defaults, policyIdentity, admittedEnvironmentIds: ["local", "remote"], resourceScope }),
      ...patch,
    };
    return (await service.execute(context, input)).items;
  }
  return { call, prepare, threadModel, codex, claude, gemini, controller, sources, policy, add };
}

describe("quota.get", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("defaults to the caller and exposes only window details and a scoped account pseudonym", async () => {
    const f = fixture();
    const [item] = await f.call({});
    expect(item).toMatchObject({ context: "thread", status: "available", backendId: "codex", source: "cached",
      accountFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), effectiveRemainingPercent: 32, ageSeconds: 10,
      windows: [{ selected: true, resetsAt: "2026-12-21T20:01:40.000Z", resetsInSeconds: 100 }, { selected: true, resetsInSeconds: 500 }] });
    expect(JSON.stringify(item)).not.toContain("private account");
    expect(f.codex.refresh).not.toHaveBeenCalled();
    expect((await f.call({ backendId: "codex", refresh: "always" }))[0]?.accountFingerprint).toBe(item?.accountFingerprint);
    expect(f.codex.refresh).toHaveBeenCalledOnce();
    f.codex.set(usage({ accountId: "switched" }));
    expect((await f.call({}))[0]?.accountFingerprint).not.toBe(item?.accountFingerprint);
  });

  it("checks every authorized supported backend once, refreshing only missing, reset or old observations", async () => {
    const f = fixture();
    f.claude.set(usage({ capturedAt: now - 300_000 }));
    f.gemini.set(null);
    const expired = f.add("reset", "codex_app_server");
    expired.set(usage({ windows: [{ ...usage().windows[0]!, resetsAt: now }] }));
    expect((await f.call({ all: true })).map(item => item.status)).toEqual(["available", "available", "unavailable", "stale"]);
    expect(f.gemini.refresh).not.toHaveBeenCalled();
    expect((await f.call({ all: true, refresh: "if_stale", maxAgeSeconds: 300 })).map(item => item.source))
      .toEqual(["cached", "probe", "probe", "probe"]);
    expect(f.codex.refresh).not.toHaveBeenCalled();
    expect(f.claude.refresh).toHaveBeenCalledOnce();
    expect(f.gemini.refresh).toHaveBeenCalledOnce();
    expect(expired.refresh).toHaveBeenCalledOnce();
    expect(await f.call({ environmentId: "local", kind: "claude_agent_sdk" })).toMatchObject([{ backendId: "claude" }]);
    expect((await f.call({ backendId: "codex", maxAgeSeconds: 5 }))[0]?.source).toBe("probe");
  });

  it("presents the latest account and windows when a background poll finishes during a bulk read", async () => {
    const f = fixture();
    const [before] = await f.call({ backendId: "codex" });
    f.claude.set(null);
    f.claude.refresh.mockImplementationOnce(async () => {
      f.codex.set(usage({ capturedAt: now, accountId: "new login",
        windows: [{ ...usage().windows[0]!, remainingPercent: 9 }] }));
      f.claude.set(usage());
      return f.claude.quotaSnapshot();
    });
    const [after] = await f.call({ all: true, refresh: "if_stale" });
    expect(after).toMatchObject({ source: "cached", status: "available", effectiveRemainingPercent: 9, ageSeconds: 0 });
    expect(after?.accountFingerprint).not.toBe(before?.accountFingerprint);
    expect(f.codex.refresh).not.toHaveBeenCalled();
  });

  it("isolates native failures and operator blocks and never advertises a failed refresh as cached success", async () => {
    const f = fixture();
    f.sources.set("gemini", "blocked");
    f.claude.refresh.mockRejectedValueOnce(new Error("credential detail"));
    const items = await f.call({ all: true, refresh: "always" });
    expect(items.map(row => row.status)).toEqual(["available", "unavailable", "blocked"]);
    expect(JSON.stringify(items)).not.toContain("credential detail");
    expect(f.gemini.refresh).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it("uses a cold start only for a permitted live request, and bounds parallel reads", async () => {
    const f = fixture();
    f.sources.delete("codex");
    expect((await f.call({ all: true }))[0]?.status).toBe("unavailable");
    expect(f.prepare).not.toHaveBeenCalled();
    f.prepare.mockImplementationOnce(async () => { f.sources.set("codex", f.codex); });
    let peak = 0, active = 0;
    for (let i = 0; i < 12; i++) {
      const entry = f.add("extra-" + i, "claude_agent_sdk");
      entry.refresh.mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        return entry.quotaSnapshot();
      });
    }
    const results = await f.call({ all: true, refresh: "always" });
    expect(results).toHaveLength(15);
    expect(results.every(row => row.source === "probe")).toBe(true);
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(peak).toBe(4);
  });

  it("honors verified membership and matches the requested model family without leaking eligible thread IDs", async () => {
    const f = fixture();
    f.claude.set(usage({ accountId: null, eligibleThreadIds: ["private-thread"], windows: [
      { scope: { kind: "model", label: "Family", key: "family" }, remainingPercent: 51, durationMinutes: 300, resetsAt: null },
      { scope: { kind: "model", label: "Other", key: "other" }, remainingPercent: 2, durationMinutes: 300, resetsAt: null },
    ] }));
    expect(await f.call({ threadId: "worker", refresh: "cached" })).toMatchObject([{ status: "unverified", windows: [] }]);
    f.claude.modelKeys.mockReturnValue(["version", "family"]);
    const items = await f.call({ backendId: "claude", model: "match" });
    expect(items).toMatchObject([{ status: "available", accountFingerprint: null, effectiveRemainingPercent: 51,
      windows: [{ selected: true, resetsAt: null, resetsInSeconds: null }, { selected: false }] }]);
    expect(JSON.stringify(items)).not.toContain("private-thread");
    f.claude.modelKeys.mockReturnValue([]);
    expect(await f.call({ backendId: "claude", model: "no-match" })).toMatchObject([{ status: "model_unmatched", effectiveRemainingPercent: null }]);
    f.claude.set(usage({ eligibleThreadIds: ["worker"] }));
    f.threadModel.mockImplementationOnce(async () => {
      f.claude.set(usage({ eligibleThreadIds: ["worker"], windows: [
        { scope: { kind: "model", label: "Family", key: "family" }, remainingPercent: 0, durationMinutes: 300, resetsAt: null },
      ] }));
      return "selected";
    });
    f.claude.modelKeys.mockImplementationOnce(() => [f.claude.quotaSnapshot()?.windows[0]?.remainingPercent === 0 ? "family" : "other"]);
    expect(await f.call({ threadId: "worker" })).toMatchObject([{ status: "available", effectiveRemainingPercent: 0 }]);
    expect(f.claude.modelKeys).toHaveBeenLastCalledWith("selected");
    f.threadModel.mockImplementationOnce(async () => { f.claude.set(usage({ eligibleThreadIds: [] })); return undefined; });
    expect(await f.call({ threadId: "worker" })).toMatchObject([{ status: "unverified", windows: [] }]);
  });

  it("denies direct scope escalation and filters broad reads before any provider work", async () => {
    const f = fixture(false);
    expect((await f.call({ all: true, refresh: "always" })).map(item => item.backendId)).toEqual(["codex", "claude"]);
    for (const input of [{ threadId: "other" }, { threadId: "other", backendId: "codex" },
      { threadId: "other", backendId: "claude" }, { environmentId: "remote" }, { backendId: "gemini" }]) {
      await expect(f.call(input)).rejects.toMatchObject({ code: "permission_denied" });
    }
    await expect(f.call({ threadId: "caller", backendId: "claude" })).rejects.toMatchObject({ code: "not_found" });
    await expect(f.call({}, { principalId: "other" })).rejects.toMatchObject({ code: "permission_denied" });
    await expect(f.call({}, { tenantId: "other" })).rejects.toMatchObject({ code: "permission_denied" });
    expect(f.gemini.refresh).not.toHaveBeenCalled();
  });

  it("fails closed on incompatible selectors and refresh options", async () => {
    const f = fixture();
    for (const input of [{ all: false }, { all: true, backendId: "codex" }, { threadId: "worker", environmentId: "local" },
      { all: true, model: "model" }, { all: true, environmentId: "local" }, { kind: "antigravity" },
      { maxAgeSeconds: 12, refresh: "always" }] as const) {
      await expect(f.call(input)).rejects.toMatchObject({ code: "invalid_input" });
    }
  });

  it("fences changes in grants and runtime during provider work", async () => {
    const f = fixture();
    f.codex.refresh.mockImplementationOnce(async () => {
      f.sources.set("codex", reader());
      return f.codex.quotaSnapshot();
    });
    expect(await f.call({ refresh: "always" })).toMatchObject([{ status: "unavailable", windows: [] }]);
    f.claude.refresh.mockImplementationOnce(async () => {
      f.policy.revision++;
      return f.claude.quotaSnapshot();
    });
    await expect(f.call({ backendId: "claude", refresh: "always" })).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("reserves a probe slot for a healthy backend behind four stalled hosts", async () => {
    const f = fixture();
    const fourth = f.add("fourth", "codex_app_server");
    const fifth = f.add("last", "claude_agent_sdk");
    const deadline = new AbortController();
    const firstSlot = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms < 26_000 ? firstSlot.signal : deadline.signal);
    for (const source of [f.codex, f.claude, f.gemini, fourth]) {
      source.refresh.mockImplementationOnce(() => new Promise(() => {}));
    }
    const read = f.call({ all: true, refresh: "always" });
    expect(fifth.refresh).not.toHaveBeenCalled();
    firstSlot.abort();
    await new Promise(resolve => setImmediate(resolve));
    deadline.abort();
    expect((await read).map(row => row.status)).toEqual(["timeout", "timeout", "timeout", "timeout", "available"]);
  });

  it("ends a stalled batch with partial results and cancels after the caller leaves", async () => {
    const f = fixture();
    const budget = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(budget.signal);
    f.gemini.refresh.mockImplementationOnce(async () => new Promise(() => {}));
    const read = f.call({ all: true, refresh: "always" });
    await new Promise(resolve => setImmediate(resolve));
    budget.abort();
    expect((await read).map(row => row.status)).toEqual(["available", "available", "timeout"]);
    f.controller.abort();
    await expect(f.call({})).rejects.toThrow();
  });

  it("explicitly reports unsupported backends and excludes them from bulk discovery", async () => {
    const f = fixture();
    for (const kind of ["pi", "pi_native", "grok_build", "opencode"] as const) {
      const unsupported = f.add(kind, kind);
      expect(await f.call({ backendId: kind })).toMatchObject([{ status: "unsupported", windows: [] }]);
      expect(unsupported.refresh).not.toHaveBeenCalled();
    }
    expect(await f.call({ all: true })).toHaveLength(3);
  });
});
