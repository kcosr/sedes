import { createHmac } from "node:crypto";
import { MAXIMUM_ACCOUNT_USAGE_AGE_MS, type BackendAccountUsage } from "../../../shared/protocol/account-usage.js";
import type { ConfigurationDocument } from "../../../shared/protocol/configuration-admin.js";
import type { BackendAccountUsageSource } from "../../backends/backend-account-usage.js";
import type { BackendKind } from "../../backends/contracts.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import { withAbort } from "../../runtime/with-abort.js";
import type { ExecutionManagementAccess } from "../application/execution-management-access.js";
import type { TrustedToolInvocationContext } from "../contracts/agent-tool-contracts.js";
import { CanonicalAgentToolRequestError } from "../invocation/canonical-agent-tool-request-error.js";
import type { QuotaInput, QuotaResult, QuotaService } from "./quota-get-tool.js";

type Item = QuotaResult["items"][number];
type Target = Pick<Item, "backendId" | "environmentId" | "label" | "kind" | "context">;
type Resolution = BackendAccountUsageSource | "blocked" | "unavailable";

interface Options {
  readonly scope: RequestScope;
  readonly access: ExecutionManagementAccess;
  readonly installationKey: Uint8Array;
  readonly configuration: () => ConfigurationDocument;
  /** Synchronous, local-only lookup, including operator intent and applied configuration. */
  readonly resolve: (target: Target) => Resolution;
  readonly prepare: (target: Target, signal: AbortSignal, authorize: () => void) => Promise<void>;
  readonly threadModel: (threadId: string) => Promise<string | undefined>;
}

// Discovery includes supported backends even before a runtime or sample exists.
const supportsQuota = {
  codex_app_server: true, claude_agent_sdk: true, antigravity: true,
  pi: false, pi_native: false, grok_build: false, opencode: false,
} satisfies Record<BackendKind, boolean>;

const DEFAULT_MAX_AGE_SECONDS = 300;
const MAX_CONCURRENT_PROBES = 4;
// Leave time to recheck scope and encode partial results before the adapter deadline.
const PROBE_BUDGET_MS = 26_000;

function expired(usage: BackendAccountUsage, now: number, ageLimit: number): boolean {
  return usage.capturedAt > now || now - usage.capturedAt >= ageLimit ||
    usage.windows.some(row => row.resetsAt !== null && row.resetsAt <= now);
}

function empty(target: Target, status: Item["status"]): Item {
  return {
    ...target, status, source: "none", observedAt: null, ageSeconds: null, providerMayCache: true,
    accountFingerprint: null, plan: null, includedUsageAllowed: null, effectiveRemainingPercent: null, windows: [],
  };
}

interface Reading {
  readonly source: BackendAccountUsageSource;
  readonly method: "cached" | "probe";
}
type Outcome = Reading | "blocked" | "unavailable" | "unsupported" | "timeout" | "unverified";

/** The account tools grant confers no lifecycle or configuration management rights. */
export class QuotaAgentToolService implements QuotaService {
  constructor(private readonly options: Options) {}

  async execute(context: TrustedToolInvocationContext, input: QuotaInput): Promise<QuotaResult> {
    const { scope, access } = this.options;
    if (context.tenantId !== scope.tenantId || context.principalId !== scope.principalId) {
      throw new CanonicalAgentToolRequestError("permission_denied", "Quota is unavailable in this scope.");
    }
    const configuration = this.options.configuration();
    const authorize = () => {
      context.abortSignal.throwIfAborted();
      const authority = access.revalidate(context, "quota.get", input);
      if (configuration !== this.options.configuration()) {
        throw new CanonicalAgentToolRequestError("conflict", "Execution settings changed during the quota read.", true);
      }
      return authority;
    };
    const authority = authorize();
    const backendId = authority.resolvedResourceRefs.find(ref => ref.kind === "backend")?.id;
    const threadId = authority.resolvedResourceRefs.find(ref => ref.kind === "thread")?.id;
    const bulk = input.all === true || input.environmentId !== undefined;
    if (!bulk && !backendId) throw new CanonicalAgentToolRequestError("not_found", "The requested backend was not found.");
    const targets: Target[] = [];
    for (const backend of configuration.backends) {
      if (bulk ? !supportsQuota[backend.kind] : backend.id !== backendId) continue;
      if (input.kind && backend.kind !== input.kind) continue;
      const environmentId = configuration.targets.find(target => target.backendInstanceId === backend.id)?.executionEnvironmentId;
      if (!environmentId || !authority.targetEnvironmentIds.includes(environmentId)) continue;
      targets.push({ backendId: backend.id, environmentId, label: backend.label, kind: backend.kind,
        context: threadId ? "thread" : "backend" });
    }
    if (!bulk && !targets.length) throw new CanonicalAgentToolRequestError("not_found", "The requested backend was not found.");

    const refresh = input.refresh ?? (bulk ? "cached" : "if_stale");
    const ageLimit = refresh === "if_stale" ? (input.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS) * 1000 : MAXIMUM_ACCOUNT_USAGE_AGE_MS;
    const stop = new AbortController();
    const deadline = AbortSignal.any([context.abortSignal, stop.signal, AbortSignal.timeout(PROBE_BUDGET_MS)]);
    const endsAt = performance.now() + PROBE_BUDGET_MS;
    const outcomes: Outcome[] = [];
    const pending: number[] = [];
    for (const [index, target] of targets.entries()) {
      const cached = this.#cached(target, threadId, refresh, ageLimit);
      if (cached) outcomes[index] = cached;
      else pending.push(index);
    }
    let next = 0;
    const worker = async () => {
      while (next < pending.length && !stop.signal.aborted) {
        // Reserve a fair share of this worker's remaining budget for later
        // backends, even if the first hosts in configuration order stall.
        const rounds = Math.ceil((pending.length - next) / MAX_CONCURRENT_PROBES);
        const index = pending[next++]!;
        const budget = Math.max(1, Math.floor((endsAt - performance.now()) / rounds));
        const signal = rounds === 1 ? deadline : AbortSignal.any([deadline, AbortSignal.timeout(budget)]);
        const target = targets[index]!;
        outcomes[index] = this.#cached(target, threadId, refresh, ageLimit) ?? await this.#probe(target, signal, authorize);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(pending.length, MAX_CONCURRENT_PROBES) }, worker));
    } catch (error) {
      stop.abort();
      throw error;
    }

    let model = input.model;
    if (threadId && !model && typeof outcomes[0] === "object") {
      try {
        model = await withAbort(this.options.threadModel(threadId), deadline);
      } catch {
        outcomes[0] = deadline.aborted ? "timeout" : "unverified";
      }
    }
    authorize();
    const now = Date.now();
    return { items: targets.map((target, index) =>
      this.#present(target, outcomes[index]!, threadId, model, now, ageLimit)) };
  }

  #cached(target: Target, threadId: string | undefined, refresh: NonNullable<QuotaInput["refresh"]>,
    ageLimit: number): Outcome | undefined {
    if (!supportsQuota[target.kind]) return "unsupported";
    const source = this.options.resolve(target);
    if (source === "blocked") return source;
    const usage = typeof source === "object" ? source.quotaSnapshot() : null;
    const verified = !threadId || !usage?.eligibleThreadIds || usage.eligibleThreadIds.includes(threadId);
    if (refresh === "cached" || (refresh === "if_stale" && usage && verified && !expired(usage, Date.now(), ageLimit))) {
      if (!verified) return "unverified";
      return usage && typeof source === "object" ? { source, method: "cached" } : "unavailable";
    }
    return undefined;
  }

  async #probe(target: Target, signal: AbortSignal, authorize: () => void): Promise<Outcome> {
    if (signal.aborted) return "timeout";
    try {
      let source = this.options.resolve(target);
      if (source === "unavailable") {
        await withAbort(this.options.prepare(target, signal, authorize), signal);
        source = this.options.resolve(target);
      }
      if (typeof source === "string") return source;
      if (!source.supported) return "unsupported";
      authorize();
      signal.throwIfAborted();
      const fresh = await withAbort(source.refresh(signal), signal);
      if (signal.aborted) return "timeout";
      return fresh ? { source, method: "probe" } : "unavailable";
    } catch (error) {
      if (error instanceof CanonicalAgentToolRequestError) throw error;
      // Native errors may contain credentials or host details. Never copy them to the agent.
      return signal.aborted ? "timeout" : "unavailable";
    }
  }

  #present(target: Target, outcome: Outcome, threadId: string | undefined, model: string | undefined,
    now: number, ageLimit: number): Item {
    if (typeof outcome === "string") return empty(target, outcome);
    const { source, method } = outcome;
    // A long batch can span a stop, runtime replacement, login change or thread detachment.
    const current = this.options.resolve(target);
    if (current !== source) return empty(target, current === "blocked" ? "blocked" : "unavailable");
    // Another poll can finish during the batch. Resolve membership, model
    // limits and account identity together against the current observation.
    const usage = source.quotaSnapshot();
    if (!usage) return empty(target, "unavailable");
    if (threadId && usage.eligibleThreadIds && !usage.eligibleThreadIds.includes(threadId)) return empty(target, "unverified");

    const keys = model || threadId ? source.modelKeys(model) : undefined;
    const matched = keys?.find(key => usage.windows.some(({ scope }) => scope.kind === "model" && scope.key === key));
    const stale = expired(usage, now, ageLimit);
    const unmatched = (keys !== undefined && matched === undefined) ||
      (threadId && !matched && !usage.windows.some(row => row.scope.kind === "account"));
    const status = stale ? "stale" : unmatched ? "model_unmatched" : "available";
    const windows = usage.windows.map(({ scope, durationMinutes, remainingPercent, resetsAt }) => ({
      scope: scope.kind,
      modelLabel: scope.kind === "model" ? scope.label : null,
      selected: status === "available" && (scope.kind === "account" || scope.key === matched),
      durationMinutes, remainingPercent,
      resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
      resetsInSeconds: resetsAt === null ? null : Math.max(0, Math.floor((resetsAt - now) / 1000)),
    }));
    const remaining = windows.filter(row => row.selected).map(row => row.remainingPercent);
    const { tenantId, principalId } = this.options.scope;
    const accountFingerprint = usage.accountId ? createHmac("sha256", this.options.installationKey)
      .update(JSON.stringify(["quota-account-v1", tenantId, principalId, target.kind, usage.accountId])).digest("hex") : null;
    return {
      ...target, status, source: method, observedAt: new Date(usage.capturedAt).toISOString(),
      ageSeconds: Math.max(0, Math.floor((now - usage.capturedAt) / 1000)), providerMayCache: true,
      accountFingerprint, plan: usage.plan, includedUsageAllowed: usage.includedUsageAllowed,
      effectiveRemainingPercent: remaining.length ? Math.min(...remaining) : null, windows,
    };
  }
}
