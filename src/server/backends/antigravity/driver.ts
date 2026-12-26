import { prepareAntigravityArchive, settleObservedAntigravityArchive } from "./archive-preparation.js";
import type { AntigravityArchiveReceipts } from "./archive-receipts.js";
import { randomUUID } from "node:crypto";
import { backendConversationSnapshotSchema, type BackendCapabilityDocument } from "../../../shared/protocol/backend.js";
import type { EnvironmentVariableOverrides } from "../../../shared/protocol/environment-variables.js";
import { boundDisplayText } from "../../conversations/payload-policy.js";
import type { RequestScope } from "../../identity/identity-provider.js";
import type { UsageSink } from "../../usage/contracts.js";
import { BackendError, type AgentBackendInstance, type AgentConnectionProfile, type AttachConversationInput,
  type BackendCatalogContext, type ConversationBackendDriver, type ConversationHistoryReader,
  type CreateConversationInput, type DiscoverConversationsInput, type ReadConversationInput,
  type PrepareConversationArchiveInput, type ReconcileSubmissionInput, type ReleaseConversationResidencyInput, type SubmissionReconciliation } from "../contracts.js";
import type { CompiledBackendModelPolicy } from "../model-policy.js";
import { parseAntigravityBinding, serializeAntigravityBinding, type AntigravityBinding } from "./binding.js";
import { ANTIGRAVITY_CATALOG_TTL_MS, antigravityCapabilities, antigravityCatalog } from "./catalog.js";
import type { AntigravityModeCatalog } from "./mode-catalog.js";
import { AntigravityHandle } from "./handle.js";
import { antigravityHistoryPage, antigravityWindowSnapshot, locateAntigravityTurn, projectAntigravityHistory } from "./history.js";
import { AntigravityError, antigravityInputOutcome, type AntigravityOutcome, type AntigravityHistory, type AntigravityPort, type AntigravitySetup } from "./port.js";
import { antigravityReconciliationTag, inspectAntigravityInput } from "./submission.js";
import type { AntigravityThreadRepository } from "./thread-repository.js";
import type { AntigravityAgentToolService, AntigravityToolSource } from "./agent-tools.js";
import { antigravityReadError, antigravitySettingRejection, antigravityTransportError } from "./errors.js";

import type { AntigravityAccountUsageSource } from "./account-usage-source.js";

export interface AntigravityDriverInput {
  readonly accountUsage?: Pick<AntigravityAccountUsageSource, "retain">;
  readonly instance: AgentBackendInstance;
  readonly connection: AgentConnectionProfile;
  readonly scope: RequestScope;
  readonly port: AntigravityPort;
  readonly settings: Pick<AntigravityThreadRepository, "get" | "assertConnection">;
  readonly modelPolicy: CompiledBackendModelPolicy;
  readonly nativeNamespaceKey: string;
  readonly correlationKey: Uint8Array;
  readonly usage?: UsageSink;
  readonly archiveObserver?: {
    retained(threadId: string): string | null | undefined;
    settle(threadId: string, owner: string, snapshot: import("../../../shared/protocol/backend.js").BackendConversationSnapshot, turns: readonly string[]): void;
    release(threadId: string, owner: string): void;
  };
  readonly archiveReceipts?: Pick<AntigravityArchiveReceipts, "apply" | "creationBound">;
  readonly agentTools?: AntigravityAgentToolService;
  readonly modeCatalog: AntigravityModeCatalog;
  readonly executionEnvironmentVariables?: (applicationThreadId: string) => EnvironmentVariableOverrides;
  readonly isOperationAbandoned?: (applicationThreadId: string, operationId: string) => boolean;
}
export class AntigravityDriver implements ConversationBackendDriver {
  readonly instance; readonly connection;
  readonly handles = new Set<AntigravityHandle>();
  #catalog?: { setup: AntigravitySetup; expires: number };
  readonly #discoveryPages = new Map<string, { cwd: string; page: Awaited<ReturnType<AntigravityPort["listSessions"]>>; expires: number; bytes: number }>();
  #closed = false;
  constructor(readonly input: AntigravityDriverInput) {
    this.instance = input.instance; this.connection = input.connection;
    this.assertScope(input.scope);
    if (this.instance.kind !== "antigravity" || this.connection.kind !== "antigravity_acp" || this.connection.backendInstanceId !== this.instance.id)
      throw unavailable("The Antigravity connection is invalid.");
  }
  assertScope(scope: RequestScope): void {
    if (this.#closed || scope.tenantId !== this.input.scope.tenantId || scope.principalId !== this.input.scope.principalId ||
      this.instance.tenantId !== scope.tenantId || this.connection.tenantId !== scope.tenantId || this.connection.ownerPrincipalId !== scope.principalId)
      throw unavailable("The Antigravity target is unavailable in this scope.");
  }
  async environment(threadId: string): Promise<EnvironmentVariableOverrides> {
    return this.input.executionEnvironmentVariables?.(threadId) ?? {};
  }
  toolSource(threadId: string, workspaceId: string): AntigravityToolSource {
    return { scope: this.input.scope, applicationThreadId: threadId, workspaceId, executionEnvironmentId: this.connection.executionEnvironmentId };
  }
  nativeBinding(sessionId: string, cwd: string): AntigravityBinding {
    return parseAntigravityBinding(serializeAntigravityBinding({ version: 1, sessionId, canonicalWorkspacePath: cwd,
      tenantId: this.input.scope.tenantId, principalId: this.input.scope.principalId, backendInstanceId: this.instance.id,
      connectionProfileId: this.connection.id, executionEnvironmentId: this.connection.executionEnvironmentId, nativeNamespaceKey: this.input.nativeNamespaceKey }));
  }
  validate(input: ReadConversationInput | AttachConversationInput | ReleaseConversationResidencyInput): AntigravityBinding {
    this.assertScope(input.scope);
    let detail: AntigravityBinding;
    try { detail = parseAntigravityBinding(input.opaqueBindingDetail); }
    catch { throw unavailable("The Antigravity session binding is invalid."); }
    const expected = this.nativeBinding(input.binding.backendConversationId, input.workspace.canonicalPath);
    if (serializeAntigravityBinding(detail) !== serializeAntigravityBinding(expected) || input.binding.tenantId !== input.scope.tenantId ||
      input.binding.ownerPrincipalId !== input.scope.principalId || input.binding.backendInstanceId !== this.instance.id ||
      input.binding.connectionProfileId !== this.connection.id || input.binding.executionEnvironmentId !== this.connection.executionEnvironmentId)
      throw unavailable("The Antigravity binding does not match this target.");
    return detail;
  }
  async health() {
    try { await this.input.port.connect(); return { available: true, checkedAt: new Date().toISOString() }; }
    catch { return { available: false, checkedAt: new Date().toISOString(), diagnostic: boundDisplayText("Antigravity is unavailable on its execution host.") }; }
  }
  async catalog(context: BackendCatalogContext) {
    this.assertScope(context.scope);
    if (!this.#catalog || this.#catalog.expires <= Date.now()) {
      const observe = this.input.modeCatalog.beginProbe();
      const setup = await this.input.port.catalog({ cwd: context.workspace.canonicalPath }).catch(error => { throw antigravityReadError(error); });
      observe(setup);
      this.#catalog = { setup, expires: Date.now() + ANTIGRAVITY_CATALOG_TTL_MS };
    }
    return antigravityCatalog(this.#catalog.setup, this.connection.id, this.input.modelPolicy);
  }
  async discover(input: DiscoverConversationsInput) {
    this.assertScope(input.scope); input.signal.throwIfAborted();
    if (!Number.isSafeInteger(input.limit) || input.limit < 1) throw unavailable("The Antigravity discovery page size is invalid.");
    const cwd = input.workspace.canonicalPath;
    let key: string | undefined, offset = 0, providerCursor: string | undefined;
    if (input.cursor) {
      const match = /^([a-f0-9-]{36}):(\d{1,6})$/u.exec(input.cursor);
      const cached = match && this.#discoveryPages.get(match[1]!);
      if (!cached || cached.cwd !== cwd || cached.expires <= Date.now()) throw unavailable("The Antigravity discovery page expired. Start a fresh scan.");
      key = match![1]!; offset = Number(match![2]);
      if (offset > cached.page.sessions.length) throw unavailable("The Antigravity discovery cursor is invalid.");
      cached.expires = Date.now() + 120_000;
      if (offset === cached.page.sessions.length) {
        if (!cached.page.cursor) throw unavailable("The Antigravity discovery cursor is invalid.");
        providerCursor = cached.page.cursor; key = undefined; offset = 0;
      }
    }
    if (!key) {
      const page = await this.input.port.listSessions({ cwd, ...(providerCursor ? { cursor: providerCursor } : {}) }, input.signal)
        .catch(error => { throw antigravityReadError(error, input.signal); });
      input.signal.throwIfAborted();
      const bytes = Buffer.byteLength(JSON.stringify(page));
      if (bytes > 8 * 1024 * 1024 || page.sessions.length > 500) throw unavailable("The Antigravity discovery page exceeds its supported bound.");
      for (const [id, entry] of this.#discoveryPages) if (entry.expires <= Date.now()) this.#discoveryPages.delete(id);
      let retainedBytes = [...this.#discoveryPages.values()].reduce((sum, entry) => sum + entry.bytes, 0);
      while (this.#discoveryPages.size >= 32 || retainedBytes + bytes > 8 * 1024 * 1024) {
        const oldest = this.#discoveryPages.entries().next().value!;
        this.#discoveryPages.delete(oldest[0]); retainedBytes -= oldest[1].bytes;
      }
      key = randomUUID(); this.#discoveryPages.set(key, { cwd, page, bytes, expires: Date.now() + 120_000 });
    }
    const page = this.#discoveryPages.get(key)!.page;
    const conversations = [];
    let fallbackReads = 0;
    for (; offset < page.sessions.length; offset++) {
      if (conversations.length >= Math.min(100, input.limit)) break;
      const session = page.sessions[offset]!;
      input.signal.throwIfAborted();
      if (session.cwd !== cwd) continue;
      let date = session.updatedAt;
      if (!date) {
        if (fallbackReads >= 4) break;
        fallbackReads++;
        const history = await this.input.port.readHistory({ sessionId: session.sessionId, cwd: session.cwd }, input.signal).then(requireHistory).catch(error => { throw antigravityReadError(error, input.signal); });
        date = history.native.steps.at(-1)?.completedAt ?? history.native.steps.at(-1)?.createdAt;
      }
      if (!date) continue;
      conversations.push({ backendConversationId: session.sessionId, canonicalWorkspacePath: session.cwd, updatedAt: date,
        ...(session.title ? { title: session.title } : {}), opaqueBindingDetail: serializeAntigravityBinding(this.nativeBinding(session.sessionId, session.cwd)) });
    }
    return { conversations, ...(offset < page.sessions.length || page.cursor ? { nextCursor: `${key}:${offset}` } : {}) };
  }
  async create(input: CreateConversationInput) {
    this.assertScope(input.scope);
    this.input.settings.assertConnection(input.scope, input.applicationThreadId, this.connection);
    if (input.requestedBackendConversationId !== undefined || !input.creationCorrelation) throw unsupported("Antigravity assigns its own session identity.");
    const launch = await this.#launch(input.applicationThreadId, input.workspace.summary.id);
    // A session update can revoke a mode after the first-input preflight.
    const { modeId } = this.input.settings.get(input.scope, input.applicationThreadId);
    const reason = this.input.modeCatalog.unavailableReason(modeId);
    if (reason) throw antigravitySettingRejection(reason);
    const identity = await this.input.port.create({ cwd: input.workspace.canonicalPath, operationId: input.applicationOperationId,
      ...launch, ...(input.title ? { title: input.title } : {}) })
      .catch(error => { throw antigravityTransportError(error); });
    return { backendConversationId: identity.sessionId, reconciliationToken: input.creationCorrelation,
      opaqueBindingDetail: serializeAntigravityBinding(this.nativeBinding(identity.sessionId, identity.cwd)) };
  }
  async attach(input: AttachConversationInput) {
    const detail = this.validate(input);
    this.input.settings.assertConnection(input.scope, input.binding.applicationThreadId, this.connection);
    // A failed-load peer can be replaced by a normal attach. Preserve the
    // original generation's durable facts before this admission if it is idle.
    await settleObservedAntigravityArchive(this, input);
    const threadId = input.binding.applicationThreadId;
    const identity = { sessionId: detail.sessionId, cwd: detail.canonicalWorkspacePath };
    const attachment = await this.input.port.attach({ ...identity, ...await this.#launch(threadId, input.workspace.summary.id) })
      .catch(error => { throw antigravityReadError(error); });
    if (attachment.sessionId !== identity.sessionId || attachment.cwd !== identity.cwd)
      throw unavailable("The Antigravity session does not match this thread.");
    try {
      this.assertPermissionLaunch(threadId, attachment.skipToolPermissions);
    }
    catch (error) {
      await this.input.port.release({ handleId: attachment.handleId }).catch(() => undefined);
      throw error;
    }
    const handle = new AntigravityHandle(this, input, detail, attachment);
    this.handles.add(handle);
    try {
      if (attachment.createdByOperationId) await this.input.port.acknowledgeCreation({ sessionId: detail.sessionId,
        cwd: detail.canonicalWorkspacePath, operationId: attachment.createdByOperationId });
      await handle.initialize(); return handle;
    }
    catch (error) { await handle.close().catch(() => undefined); throw antigravityReadError(error); }
  }
  async #launch(threadId: string, workspaceId: string) {
    let agentTools, executionEnvironment;
    try {
      agentTools = await this.input.agentTools?.prepareLaunch(this.toolSource(threadId, workspaceId));
      executionEnvironment = await this.environment(threadId);
    }
    catch { throw unavailable("Antigravity could not prepare the thread's scoped tools or execution environment. No session was started."); }
    const { skipToolPermissions } = this.input.settings.get(this.input.scope, threadId);
    return { agentTools, executionEnvironment, skipToolPermissions };
  }
  assertPermissionLaunch(threadId: string, launchedSkipToolPermissions: boolean): void {
    if (this.input.settings.get(this.input.scope, threadId).skipToolPermissions !== launchedSkipToolPermissions)
      throw antigravityReadError(new AntigravityError("antigravity_permission_launch_mismatch"));
  }
  async openHistory(input: ReadConversationInput): Promise<ConversationHistoryReader> {
    const detail = this.validate(input);
    const projection = await this.input.port.readHistory({ sessionId: detail.sessionId, cwd: detail.canonicalWorkspacePath }, input.signal)
      .then(requireHistory).then(native => projectAntigravityHistory(native.native, { binding: detail, key: this.input.correlationKey }))
      .catch(error => { throw antigravityReadError(error, input.signal); });
    const capabilities: BackendCapabilityDocument = antigravityCapabilities(undefined, this.connection.id);
    let closed = false;
    const check = (signal?: AbortSignal) => { signal?.throwIfAborted(); if (closed) throw unavailable("History reader is closed."); };
    return {
      readSnapshot: async ({ signal }) => { check(signal); const page = antigravityHistoryPage(projection.snapshot, { limit: 50, signal });
        const { previousCursor } = page;
        return { snapshot: backendConversationSnapshotSchema.parse(antigravityWindowSnapshot(projection.snapshot, page)),
          history: { operational: true, ...(previousCursor ? { previousCursor } : {}) } }; },
      history: async request => { check(request.signal); return antigravityHistoryPage(projection.snapshot, request); },
      locateTurn: async request => { check(request.signal); return locateAntigravityTurn(projection.snapshot, request); },
      backendCapabilities: async () => { check(); return capabilities; }, usage: async () => { check(); return projection.usage; },
      close: async () => { closed = true; },
    };
  }
  async resolveBranchCheckpoint(): Promise<never> { throw unsupported("Antigravity conversation branching is unsupported."); }
  async branchConversation(): Promise<never> { throw unsupported("Antigravity conversation branching is unsupported."); }
  async reconcileSubmission(input: ReconcileSubmissionInput): Promise<SubmissionReconciliation> {
    this.assertScope(input.scope);
    if (!input.binding || !input.opaqueBindingDetail) return { status: "unresolved", diagnostic: boundDisplayText("The native session identity is not yet known.") };
    const detail = this.validate({ ...input, binding: input.binding, opaqueBindingDetail: input.opaqueBindingDetail });
    const identity = { sessionId: detail.sessionId, cwd: detail.canonicalWorkspacePath };
    const scope = { binding: detail, key: this.input.correlationKey };
    const operationId = input.applicationOperationId;
    const steer = input.steerTarget?.kind === "conversation";
    const unresolved = { status: "unresolved" as const, diagnostic: boundDisplayText("Antigravity has not yet provided exact durable acceptance evidence. The message has not been resent.") };
    const trackingLost = { status: "failed_unknown" as const, diagnostic: boundDisplayText("Antigravity can no longer confirm whether this input was used. Review the conversation before sending it again.") };
    const read = () => this.input.port.readHistory(identity).then(requireHistory);
    const tag = input.reconciliationToken && antigravityReconciliationTag(scope, operationId, input.reconciliationToken);
    const evidence = (history: AntigravityHistory): SubmissionReconciliation | undefined => {
      for (const step of history.native.steps) {
        if (!step.user) continue;
        const marker = inspectAntigravityInput(scope, step.user.text);
        if (marker.operationId !== operationId || tag && marker.reconciliation !== tag) continue;
        const projection = projectAntigravityHistory(history.native, scope);
        const turnId = projection.stepTurns.get(step.index);
        if (turnId) return { status: "accepted", backendTurn: projection.snapshot.turnsById[turnId], completionIdentity: operationId };
        if (steer && projection.stagedSteers.has(operationId)) return { status: "pending_materialization" };
      }
    };
    // An ordinary submission can be proven directly from history, independently
    // of host availability. For a steer, read the native cut *after* looking up
    // the callback so a pre-settlement cut cannot be used as terminal evidence.
    if (!steer) {
      const observed = evidence(await read().catch(error => { throw antigravityReadError(error); }));
      if (observed) return observed;
    }
    let retained: Awaited<ReturnType<AntigravityPort["attachExisting"]>> | undefined;
    let receipt: AntigravityOutcome | undefined;
    let operationMissing = false;
    try {
      retained = await this.input.port.attachExisting(identity);
      if (retained && (retained.sessionId !== identity.sessionId || retained.cwd !== identity.cwd)) return unresolved;
      if (retained) receipt = antigravityInputOutcome(await this.input.port.outcome({ handleId: retained.handleId, operationId }));
    } catch (error) { operationMissing = error instanceof AntigravityError && error.code === "antigravity_operation_unknown"; }
    const cancelled = receipt?.status === "completed" && !!receipt.cancelledAtNativeRevision && (receipt.result as { stopReason?: string })?.stopReason === "cancelled";
    const unknownFailure = receipt?.status === "failed" && receipt.failure.delivery === "sent_outcome_unknown";
    const history = steer || cancelled || unknownFailure ? await read().catch(() => undefined) : undefined;
    const observed = history && evidence(history);
    if (observed?.status === "accepted") return observed;
    const acknowledge = async () => {
      if (!retained) return;
      await this.input.port.acknowledgeOperation({ handleId: retained.handleId, operationId });
      for (const handle of this.handles) if (handle.attachment.handleId === retained.handleId &&
        handle.attachment.generation === retained.generation) handle.releaseOperationTracking(operationId);
    };
    try {
      if (receipt?.status === "failed" && receipt.failure.delivery !== "sent_outcome_unknown") {
        await acknowledge();
        return receipt.failure.delivery === "not_sent"
          ? { status: "not_accepted", retryable: true, delivery: "not_sent" }
          : { status: "not_accepted", retryable: false };
      }
      if (cancelled && history) {
        await acknowledge();
        return { status: "not_accepted", retryable: false, diagnostic: boundDisplayText("Antigravity withdrew this input when the execution was cancelled.") };
      }
      if (!steer) {
        // A failed callback can race native consumption. Require a new quiet
        // inventory after the receipt, and keep the proof for explicit recovery
        // when the queue is only checking for acceptance or withdrawal.
        if (!unknownFailure || input.preserveUnknownOutcome || !history ||
            !projectAntigravityHistory(history.native, scope).quiescent) return unresolved;
        await acknowledge();
        return trackingLost;
      }
      // A pinned sidecar cannot read history through its successor. Explicit
      // service replacement nevertheless proves that every old tracker ended.
      if (this.input.port.serviceReplaced || history && (retained === null || operationMissing || retained?.closed && receipt && receipt.status !== "pending")) {
        if (receipt) await acknowledge();
        else for (const handle of this.handles) if (handle.binding.applicationThreadId === input.binding.applicationThreadId)
          handle.releaseOperationTracking(operationId);
        return trackingLost;
      }
      if (retained === null || retained?.closed || operationMissing) return unresolved;
      // A reconciliation RPC can fail without disturbing the live observation
      // channel. Let its next healthy read retry this exact operation.
      if (!receipt || !history) {
        for (const handle of this.handles) {
          if (handle.binding.applicationThreadId !== input.binding.applicationThreadId || handle.detail.sessionId !== detail.sessionId ||
            handle.detail.canonicalWorkspacePath !== detail.canonicalWorkspacePath) continue;
          if (!retained || handle.attachment.handleId === retained.handleId && handle.attachment.generation === retained.generation)
            handle.recheckSteerAfterHistoryRead(operationId);
        }
      }
      if (!retained || !receipt) return unresolved;
      if (receipt.status === "pending") {
        if (receipt.strandedAfterPermissionRejection)
          return { status: "unresolved", diagnostic: boundDisplayText("Antigravity still holds this steer after the permission was denied. Stop the execution to resolve delivery.") };
        return observed ?? { status: "dispatched" };
      }
      // A durable queued input can still materialize across a turn boundary.
      if (observed) return observed;
      // A failed or completed callback can precede a native commit. The
      // tracker is exhausted only once the independent inventory is quiet.
      // A cancellation without exact drain proof remains recoverable.
      const ended = receipt.status === "failed" || (receipt.result as { stopReason?: string })?.stopReason !== "cancelled";
      if (ended && history && projectAntigravityHistory(history.native, scope).quiescent) {
        await acknowledge();
        return trackingLost;
      }
      return { status: "dispatched" };
    } catch { /* Keep the receipt recoverable if its terminal acknowledgement fails. */ }
    return unresolved;
  }
  prepareArchive(input: PrepareConversationArchiveInput) { return prepareAntigravityArchive(this, input); }
  async releaseConversationResidency(input: ReleaseConversationResidencyInput) {
    const detail = this.validate(input);
    const retained = await this.input.port.attachExisting({ sessionId: detail.sessionId, cwd: detail.canonicalWorkspacePath });
    if (retained) await this.acknowledgeAbandonedOperations(input.binding.applicationThreadId, retained.handleId, retained.retainedOperationIds);
    const result = await this.input.port.retireSession({ sessionId: detail.sessionId, cwd: detail.canonicalWorkspacePath });
    return result === "absent" || result === "retired" ? "released" as const : result;
  }
  async acknowledgeAbandonedOperations(threadId: string, handleId: string, operationIds: Iterable<string>, signal?: AbortSignal): Promise<{ acknowledged: string[]; pending: string[] }> {
    const acknowledged: string[] = [], pending: string[] = [];
    for (const operationId of operationIds) {
      if (!this.input.isOperationAbandoned?.(threadId, operationId)) continue;
      let outcome;
      try { outcome = await this.input.port.outcome({ handleId, operationId }, signal); }
      catch (error) {
        if (error instanceof AntigravityError && error.code === "antigravity_operation_unknown") {
          acknowledged.push(operationId); continue;
        }
        throw error;
      }
      // Force Reset abandons application recovery, never ongoing native work.
      // A pending callback still owns its provider receipt until it settles.
      if (outcome.status === "pending") { pending.push(operationId); continue; }
      await this.input.port.acknowledgeOperation({ handleId, operationId }, signal);
      acknowledged.push(operationId);
    }
    return { acknowledged, pending };
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#discoveryPages.clear();
    const results = await Promise.allSettled([...this.handles].map(handle => handle.close()));
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Antigravity handles could not all be released.");
  }
}
function requireHistory(history: AntigravityHistory | null): AntigravityHistory {
  if (history === null) throw new Error("antigravity_unconditional_history_missing");
  return history;
}
export function unsupported(message: string): BackendError {
  return new BackendError({ category: "invalid_state", retryable: false, crossedSubmissionBoundary: false, safeMessage: message });
}
export function unavailable(message: string): BackendError {
  return new BackendError({ category: "unavailable", retryable: true, crossedSubmissionBoundary: false, safeMessage: message });
}
