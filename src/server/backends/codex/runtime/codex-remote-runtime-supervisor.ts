import { runtimeLaunchDigest } from "../../provider-launch-digest.js";
import { SidecarOperationError } from "../../../../internal/sidecar-protocol/operation-registry.js";
import { RetainedRuntimeLifecycle } from "../../retained-runtime-lifecycle.js";
import { codexManagedTuiOperations } from "./codex-runtime-managed-tui.js";
import { randomUUID } from "node:crypto";
import { attachmentDiagnostic, type AttachmentDiagnosticFields } from "../../../diagnostics/attachment-diagnostics.js";
import type { BackendRuntimeAdministration } from "../../module.js";
import type { VerifiedCodexRuntimeVersion } from "../codex-release-guard.js";
import { existingSidecarIsOffline, isSidecarRevisionChanged, type SidecarRuntimeProvider, type SidecarRuntimeLease } from "../../../sidecar/runtime-channel.js";
import type { ProviderTransportScope } from "../../../provider-protocol/transport/assured-framed-transport.js";
import { CodexSharedClientFacade, type CodexReadyClientGeneration } from "../codex-client-facade.js";
import type { CodexServerRequestRouter } from "../codex-server-request-router.js";
import { CodexRegisteredArchiveRelease, type CodexRuntimeReceiptSink } from "./codex-runtime-receipt-store.js";
import type { CodexRuntimeConfiguration } from "./codex-runtime-host-registry.js";
import { CodexRuntimeClient, type CodexRuntimeAttachmentFailure } from "./codex-runtime-client.js";
import { CodexSidecarRuntimeConnection } from "./codex-sidecar-runtime.js";

/** Main owns only attachment/recovery. Its provider implementation, native
 * sockets and subprocesses remain in the sidecar across main shutdown. */
export class CodexRemoteRuntimeSupervisor {
  readonly client: CodexSharedClientFacade;
  readonly administration: BackendRuntimeAdministration;
  readonly #controller = new AbortController();
  readonly #scope: ProviderTransportScope;
  #current: CodexReadyClientGeneration | undefined;
  #remote: CodexRuntimeClient | undefined;
  #connection: CodexSidecarRuntimeConnection | undefined;
  #lease: SidecarRuntimeLease | undefined;
  #generation = 0;
  #runtimeId: string | undefined;
  #lookupConfiguration: CodexRuntimeConfiguration;
  #replacingParkedLaunch = false;
  #retainedIdentity: { readonly runtimeId: string; readonly serviceIncarnation: string } | undefined;
  #generationOffset = 0;
  #started = false;
  #closed = false;
  #retainedUnavailable = false;
  #serviceReplaced = false;
  #idleRequested = false;
  #connecting: Promise<void> | undefined;
  #retry: { timer: ReturnType<typeof setTimeout>; completion: Promise<void>; settle(): void } | undefined;
  #subscriptions: (() => void)[] = [];
  #attachmentAttempt = 0;
  #confirmedStops = 0;
  constructor(readonly input: {
    scope: ProviderTransportScope; provider: SidecarRuntimeProvider;
    configuration: CodexRuntimeConfiguration;
    readCurrentLaunchConfiguration?: () => CodexRuntimeConfiguration;
    serverRequests: CodexServerRequestRouter; receipts: CodexRuntimeReceiptSink;
    onRuntimeVersionAssessment?: (assessment: VerifiedCodexRuntimeVersion) => void;
  }) {
    this.#scope = input.scope;
    this.#lookupConfiguration = input.configuration;
    const stopRuntime: BackendRuntimeAdministration["stop"] = async ({ expectedRevision, force }) => {
      const attachment = await this.attachment();
      const authority = { scope: this.#scope, runtimeId: attachment.runtimeId, controllerId: String(attachment.controllerEpoch) };
      const retirementOperationId = randomUUID();
      await this.#connection!.stop(authority, expectedRevision, force);
      this.#confirmedStops++;
      this.input.receipts.reconcileRecordedApplicationState(authority);
      if (this.input.receipts.pending(authority).length === 0) this.input.receipts.compactRetiredRuntime(authority, {
        disposition: "confirmed_retired", runtimeId: attachment.runtimeId, retirementOperationId, retiredAt: Date.now(),
      });
    };
    this.administration = {
      inspect: async () => {
        const attachment = await this.attachment();
        return await this.#connection!.inspect({ scope: this.#scope, runtimeId: attachment.runtimeId, controllerId: String(attachment.controllerEpoch) });
      },
      stop: async options => {
        await stopRuntime(options);
        await this.close();
      },
      restart: async options => {
        await stopRuntime(options);
        const remote = this.#remote;
        this.#discardAttachment("operator_restart");
        // Closing also clears client timers and listeners on a reused carrier.
        // The stop may already have removed the native attachment.
        await remote?.close().catch(() => undefined);
        this.#retainedIdentity = undefined;
        await this.#connect();
      },
    };
    this.client = new CodexSharedClientFacade({
      residency: new RetainedRuntimeLifecycle({
        wake: () => {
          if (this.#idleRequested || this.client.lifecycleSnapshot().state === "idle") return this.#wake();
        },
        retire: async () => {
          const lease = this.#lease;
          const connection = this.#connection;
          const remote = this.#remote;
          const runtimeId = this.#runtimeId;
          if (this.#closed || !lease || !connection || !runtimeId || !remote) return;
          this.#idleRequested = true;
          try {
            await remote.drainAcknowledgements();
            if (this.#lease !== lease || this.#closed) return;
            await connection.idle({ scope: this.#scope, runtimeId, controllerId: String(lease.controllerEpoch) },
              remote.client.lifecycleSnapshot().generation - this.#generationOffset);
          } catch (error) {
            this.#reportIdleReleaseError(error);
            this.#lost(lease, "idle_release", error);
          }
        },
      }),
      inspectExistingArchive: async ({ applicationThreadId, connectionProfileId, threadId, workspace, signal, markObserved }) => {
        signal.throwIfAborted();
        const lookupConfiguration = this.#lookupConfiguration;
        const confirmedStops = this.#confirmedStops;
        // The registered owner's launch configuration may predate newly
        // installed profiles. The module exposes the current scoped roster.
        const findTarget = (profiles: CodexRuntimeConfiguration["connections"]) => profiles.find(profile =>
          profile.id === connectionProfileId && profile.enabled && profile.kind === "codex_app_server" &&
          profile.tenantId === this.#scope.tenantId && profile.ownerPrincipalId === this.#scope.principalId &&
          profile.backendInstanceId === this.#scope.backendInstanceId && profile.executionEnvironmentId === this.#scope.executionEnvironmentId);
        const target = findTarget(this.input.configuration.connections);
        if (!target) return { outcome: "inconclusive" };
        const targetIsCurrent = () => !this.#closed && this.#confirmedStops === confirmedStops && this.#lookupConfiguration === lookupConfiguration &&
          findTarget(this.input.configuration.connections)?.templateId === target.templateId;
        let lease: SidecarRuntimeLease;
        try { lease = await this.input.provider.acquireExisting(signal); }
        catch (error) {
          signal.throwIfAborted();
          if (existingSidecarIsOffline(error)) return { outcome: !targetIsCurrent() || lookupConfiguration.connection.ownership === "external" ? "inconclusive" : "offline" };
          throw error;
        }
        const connection = new CodexSidecarRuntimeConnection(lease.channel);
        try {
          const runtimeId = await connection.lookup(lookupConfiguration, signal);
          if (!targetIsCurrent()) return { outcome: "inconclusive" };
          const previous = this.#retainedIdentity;
          const attachedConnection = this.#connection;
          const verifyTarget = async (inspection: Promise<"busy" | "inconclusive" | "offline" | "released">, ownerIsCurrent: () => boolean) => {
            let outcome: Awaited<typeof inspection>;
            try { outcome = await inspection; }
            catch (error) {
              // An initial policy denial precedes any native read. A lost response or
              // an authority change during inspection can conceal target-specific work.
              if (!(error instanceof SidecarOperationError && error.code === "backend_policy_denied")) markObserved();
              throw error;
            }
            if (!targetIsCurrent()) outcome = "inconclusive";
            if (outcome === "busy" || outcome === "inconclusive") markObserved();
            signal.throwIfAborted();
            const releaseIsCurrent = () => !signal.aborted && targetIsCurrent() && ownerIsCurrent() &&
              !this.#replacingParkedLaunch && (!attachedConnection || this.#connection === attachedConnection);
            if (!releaseIsCurrent()) {
              return { outcome: "inconclusive" as const };
            }
            if (outcome === "released") {
              try { lease.channel.assertReady(); }
              catch { return { outcome: "inconclusive" as const }; }
              const inspected = { applicationThreadId, nativeThreadId: threadId, connectionProfileId };
              if (!this.input.receipts.reconcileReleasedThread(this.#scope, inspected, runtimeId)) {
                return { outcome: "inconclusive" as const };
              }
              if (runtimeId) {
                return { outcome, releaseEvidence: new CodexRegisteredArchiveRelease(this.#scope, inspected, runtimeId, releaseIsCurrent) };
              }
            }
            return { outcome };
          };
          if (!runtimeId) {
            const retainedTargetPending = () => previous && this.input.receipts.pending({ scope: this.#scope, runtimeId: previous.runtimeId })
              .some(receipt => receipt.correlation.applicationThreadId === applicationThreadId);
            if (retainedTargetPending()) {
              markObserved();
              return { outcome: "inconclusive" };
            }
            if (lookupConfiguration.connection.ownership === "owned") return { outcome: "offline" };
            // A missing thread on a newly configured endpoint cannot release the old binding.
            const endpoint = runtimeLaunchDigest.codex_app_server(lookupConfiguration, lookupConfiguration.startupEnvironmentVariables);
            const currentSource = () => {
              const desired = this.#desiredLaunchConfiguration();
              return desired.connection.ownership === "external" &&
                runtimeLaunchDigest.codex_app_server(desired, desired.startupEnvironmentVariables) === endpoint &&
                findTarget(desired.connections)?.templateId === target.templateId
                ? desired : undefined;
            };
            const source = currentSource();
            if (!source) return { outcome: "inconclusive" };
            const attempt = this.#attachmentAttempt;
            const serviceReplaced = this.#serviceReplaced;
            return await verifyTarget(connection.inspectUnregisteredExternalArchive(source, connectionProfileId, threadId, workspace, signal),
              () => !this.#connecting && this.#attachmentAttempt === attempt && this.#retainedIdentity === previous &&
                this.#serviceReplaced === serviceReplaced &&
                currentSource() !== undefined && !retainedTargetPending());
          }
          const ownerIsCurrent = () => {
            const retained = this.#retainedIdentity;
            if (this.#serviceReplaced) return false;
            if (!retained) return !previous;
            return runtimeId === retained.runtimeId && lease.serviceIncarnation === retained.serviceIncarnation;
          };
          if (!ownerIsCurrent()) return { outcome: "inconclusive" };
          const authority = { scope: this.#scope, runtimeId, controllerId: String(lease.controllerEpoch) };
          return await verifyTarget(connection.prepareThreadArchive(authority,
            { applicationThreadId, threadId, workspace, targetId: target.templateId }, signal),
            () => ownerIsCurrent() && (!this.#connecting || this.#retainedIdentity !== undefined));
        } finally { connection.close(); lease.release(); }
      },
      pendingInitialization: options => this.#connecting ?? (options?.includeScheduledReconnect ? this.#retry?.completion : undefined),
      replacedServiceReceiptsPending: applicationThreadId => this.#replacedServiceReceiptsPending(applicationThreadId),
      current: () => this.#current, latestGeneration: () => this.#generation,
      retireGeneration: async (generation, reason) => { await this.#remote?.client.retireGeneration(generation, reason); },
      persistentSessions: {
        confirmTimedOutSteer: (threadId, operationId) =>
          this.#remote?.client.persistentSessions?.confirmTimedOutSteer?.(threadId, operationId) === true,
        reattachThread: async (threadId, options) => await this.#remote?.client.persistentSessions?.reattachThread(threadId, options),
        detachThread: async (threadId, generation, evicted) => { await this.#remote?.client.persistentSessions?.detachThread(threadId, generation, evicted); },
      },
    });
  }
  #desiredLaunchConfiguration(): CodexRuntimeConfiguration {
    return this.input.readCurrentLaunchConfiguration ? this.input.readCurrentLaunchConfiguration() : this.input.configuration;
  }

  async #wake(): Promise<void> {
    const attachment = await this.attachment();
    const authority = { scope: this.#scope, runtimeId: attachment.runtimeId, controllerId: String(attachment.controllerEpoch) };
    const connection = this.#connection!;
    try { await connection.wake(authority); }
    catch (error) {
      if (!(error instanceof SidecarOperationError) || error.code !== "codex_runtime_relaunch_required" || this.#connection !== connection) throw error;
      // The host has proved that the exact owned process is gone, with no
      // retained work or TUI. Main must finish its own receipt settlement too.
      this.input.receipts.reconcileRecordedApplicationState(authority);
      if (this.input.receipts.pending(authority).length) throw new SidecarOperationError("codex_runtime_configuration_restart_required");
      const desired = this.#desiredLaunchConfiguration();
      this.#replacingParkedLaunch = true;
      let runtimeId: string;
      try { runtimeId = await connection.ensure(desired); }
      catch (cause) {
        // A refusal before retirement leaves the old owner attached for
        // receipt recovery or administration. If cleanup succeeded and the
        // new bootstrap failed, a fresh normal acquisition may retry it.
        if (this.#connection === connection) {
          const stillResident = await connection.lookup(this.#lookupConfiguration).catch(() => undefined);
          if (stillResident === authority.runtimeId) this.#replacingParkedLaunch = false;
          else {
            this.#remote?.disconnected();
            this.#discardAttachment("parked_launch_interrupted");
            this.#scheduleRetry();
          }
        }
        throw cause;
      }
      if (this.#connection !== connection || this.#closed) throw new Error("codex_remote_runtime_unavailable");
      this.#replacingParkedLaunch = false;
      if (runtimeId === authority.runtimeId) {
        // The desired contract reverted before ensure. The original parked
        // owner is once again permitted to open its own generation.
        await connection.wake(authority);
      } else {
        this.#lookupConfiguration = desired;
        this.#retainedIdentity = { runtimeId, serviceIncarnation: this.#lease!.serviceIncarnation };
        this.#remote?.disconnected();
        this.#discardAttachment("parked_launch_replaced");
        try {
          this.input.receipts.compactRetiredRuntime(authority, { disposition: "confirmed_retired", runtimeId: authority.runtimeId,
            retirementOperationId: randomUUID(), retiredAt: Date.now() });
          await this.#connect();
        }
        catch (cause) { this.#scheduleRetry(); throw cause; }
      }
    }
    this.#idleRequested = false;
  }

  managedTuiAvailable(): boolean {
    return !this.#closed && this.#lease !== undefined && codexManagedTuiOperations.every(operation => this.#lease!.channel.supportsOperation(operation));
  }
  async appliedOwnedPath(): Promise<string> {
    const attachment = await this.attachment();
    return await this.#connection!.appliedOwnedPath({ scope: this.#scope, runtimeId: attachment.runtimeId, controllerId: String(attachment.controllerEpoch) });
  }
  async attachment() {
    if (!this.#lease || !this.#remote || !this.#runtimeId) await this.#connect();
    if (!this.#lease || !this.#remote || !this.#runtimeId) throw new Error("codex_remote_runtime_unavailable");
    return { channel: this.#lease.channel, runtimeId: this.#runtimeId, controllerEpoch: this.#lease.controllerEpoch, closed: this.#lease.closed,
      providerGeneration: this.#remote.client.lifecycleSnapshot().generation - this.#generationOffset, generationOffset: this.#generationOffset };
  }
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    // Remote startup cannot hold HTTP/Settings readiness behind an unavailable
    // host. The lifecycle stays reconciling until the attachment is ready.
    void this.#connect().catch(() => this.#scheduleRetry());
  }
  async close(): Promise<void> {
    this.#closed = true;
    this.#controller.abort();
    if (this.#retry) {
      clearTimeout(this.#retry.timer);
      this.#retry.settle();
      this.#retry = undefined;
    }
    await this.#connecting?.catch(() => undefined);
    const remote = this.#remote;
    this.#discardAttachment("supervisor_close");
    await remote?.close().catch(() => undefined);
    this.client.updateLifecycle({ state: "closed", generation: this.#generation });
  }
  async #connect(): Promise<void> {
    const scheduled = this.#retry;
    if (scheduled) { clearTimeout(scheduled.timer); this.#retry = undefined; }
    this.#connecting ??= this.#performConnect().finally(() => { this.#connecting = undefined; });
    // A waiter joins just this authorized attempt, including when another
    // normal caller consumes the scheduled reconnect before its timer fires.
    if (scheduled) void this.#connecting.then(scheduled.settle, scheduled.settle);
    return this.#connecting;
  }
  async #performConnect(): Promise<void> {
    if (this.#closed) return;
    if (this.#serviceReplaced) throw new Error("codex_runtime_service_replaced");
    if (this.#retainedUnavailable) throw new Error("codex_retained_runtime_unavailable");
    this.client.updateLifecycle({ state: "reconciling", generation: this.#generation });
    let lease: SidecarRuntimeLease | undefined;
    let existingOnly = false;
    const attempt = ++this.#attachmentAttempt;
    const started = performance.now();
    let stage = "lease_acquire";
    let stageStarted = started;
    this.#diagnostic("connect_start", { stage });
    try {
      lease = await this.input.provider.acquire(this.#controller.signal).catch(async error => {
        if (!this.#retainedIdentity || !isSidecarRevisionChanged(error)) throw error;
        this.#diagnostic("retained_acquire", { stage, durationMs: performance.now() - stageStarted }, error);
        existingOnly = true;
        return await this.input.provider.acquire(this.#controller.signal, { existingOnly: true });
      });
      this.#diagnostic("stage_complete", { stage, controllerEpoch: lease.controllerEpoch, durationMs: performance.now() - stageStarted });
      if (this.#closed) { lease.release(); return; }
      const connection = new CodexSidecarRuntimeConnection(lease.channel);
      stage = existingOnly ? "runtime_lookup" : "runtime_ensure";
      stageStarted = performance.now();
      const existing = await connection.lookup(this.#lookupConfiguration);
      let runtimeId = existing;
      const retryParkedLaunch = this.#replacingParkedLaunch && this.#retainedIdentity?.serviceIncarnation === lease.serviceIncarnation;
      if (!runtimeId && !existingOnly && (!this.#retainedIdentity || retryParkedLaunch)) {
        const desired = this.#desiredLaunchConfiguration();
        runtimeId = await connection.ensure(desired);
        this.#lookupConfiguration = desired;
      }
      this.#diagnostic("stage_complete", { stage, controllerEpoch: lease.controllerEpoch, durationMs: performance.now() - stageStarted });
      const retained = this.#retainedIdentity;
      if (!runtimeId && !existingOnly && retained && lease.serviceIncarnation !== retained.serviceIncarnation) {
        // A successor service starts only after its predecessor and every
        // process it launched are retired. The bound runtime ended with it;
        // never ensure a replacement under this module's retained identity.
        connection.close();
        this.#serviceReplaced = true;
        this.input.receipts.reconcileRecordedApplicationState({ scope: this.#scope, runtimeId: retained.runtimeId });
        throw new Error("codex_runtime_service_replaced");
      }
      if (!runtimeId || (existingOnly && (runtimeId !== this.#retainedIdentity!.runtimeId || lease.serviceIncarnation !== this.#retainedIdentity!.serviceIncarnation))) {
        connection.close();
        throw new Error("codex_retained_runtime_unavailable");
      }
      this.#retainedIdentity = { runtimeId, serviceIncarnation: lease.serviceIncarnation };
      if (this.#closed) { connection.close(); lease.release(); return; }
      this.#runtimeId = runtimeId;
      this.#generationOffset = this.#generation;
      const remote = new CodexRuntimeClient({
        connection, authority: { scope: this.#scope, runtimeId, controllerId: String(lease.controllerEpoch) },
        nativeOwnership: this.#lookupConfiguration.connection.ownership,
        generationOffset: this.#generation, serverRequests: this.input.serverRequests, receipts: this.input.receipts,
        ...(this.input.onRuntimeVersionAssessment ? { onRuntimeVersionAssessment: this.input.onRuntimeVersionAssessment } : {}),
        onAttachmentFailure: failure => this.#lost(lease!, failure.stage, failure.error, failure),
        onIdleReleaseError: error => this.#reportIdleReleaseError(error),
      });
      this.#remote = remote; this.#connection = connection; this.#lease = lease;
      void lease.closed.then(value => this.#lost(lease!, "lease_closed", value), error => this.#lost(lease!, "lease_rejected", error));
      this.#subscriptions = [
        remote.client.subscribeLifecycle(lifecycle => {
          this.#generation = Math.max(this.#generation, lifecycle.generation);
          this.#current = lifecycle.state === "ready" ? {
            generation: lifecycle.generation, recoveryOnly: existingOnly, request: remote.client.request.bind(remote.client), requestWithReceipt: remote.client.requestWithReceipt.bind(remote.client),
          } : undefined;
          this.client.updateLifecycle({ ...lifecycle, generation: this.#generation });
        }),
        remote.client.subscribeNotifications(notification => this.client.forwardNotification(notification.generation, notification)),
      ];
      stage = "runtime_start";
      stageStarted = performance.now();
      await remote.start();
      this.#replacingParkedLaunch = false;
      this.#diagnostic("connect_complete", { stage, durationMs: performance.now() - started });
    } catch (error) {
      this.#diagnostic("connect_failed", { stage, attachmentAttempt: attempt, controllerEpoch: lease?.controllerEpoch,
        durationMs: performance.now() - stageStarted }, error);
      this.#remote?.disconnected();
      if (this.#lease === lease) this.#discardAttachment("connection_failed"); else lease?.release();
      if (this.#serviceReplaced) {
        this.client.updateLifecycle({ state: "unavailable", generation: this.#generation, unavailableReason: "provider_service_replaced" });
        throw error;
      }
      for (let cause: unknown = error, depth = 0; existingOnly && cause instanceof Error && depth < 8; cause = cause.cause, depth++) {
        if (cause.message === "codex_retained_runtime_unavailable" || cause.message === "sidecar_service_absent") {
          this.#retainedUnavailable = true;
          this.client.updateLifecycle({ state: "unavailable", generation: this.#generation, unavailableReason: "runtime_configuration_unavailable" });
          break;
        }
      }
      throw error;
    }
  }
  #reportIdleReleaseError(error: unknown): void {
    console.warn("codex_idle_release_deferred", {
      backendInstanceId: this.#scope.backendInstanceId,
      executionEnvironmentId: this.#scope.executionEnvironmentId,
      reason: error instanceof Error ? error.message.slice(0, 240) : "unknown",
    });
  }
  #lost(lease: SidecarRuntimeLease, reason: string, error?: unknown, failure?: CodexRuntimeAttachmentFailure): void {
    if (this.#lease !== lease) return;
    this.#diagnostic("attachment_lost", { reason, stage: failure?.stage, operationId: failure?.operationId,
      method: failure?.method, controllerEpoch: lease.controllerEpoch }, error);
    this.#remote?.disconnected();
    this.#discardAttachment(reason);
    if (!this.#closed) this.#scheduleRetry();
  }
  #discardAttachment(reason: string): void {
    this.#diagnostic("attachment_discard", { reason });
    for (const remove of this.#subscriptions.splice(0)) remove();
    this.#current = undefined;
    this.#connection?.close(); this.#connection = undefined;
    this.#lease?.release(); this.#lease = undefined;
    this.#remote = undefined;
    this.#runtimeId = undefined;
  }
  #diagnostic(event: string, fields: AttachmentDiagnosticFields, error?: unknown): void {
    attachmentDiagnostic(event, { backendInstanceId: this.#scope.backendInstanceId,
      executionEnvironmentId: this.#scope.executionEnvironmentId, generation: this.#generation,
      attachmentAttempt: this.#attachmentAttempt, controllerEpoch: this.#lease?.controllerEpoch, ...fields }, error);
  }
  #replacedServiceReceiptsPending(applicationThreadId: string): boolean {
    const retained = this.#retainedIdentity;
    if (!this.#serviceReplaced || !retained) return false;
    return this.input.receipts.pending({ scope: this.#scope, runtimeId: retained.runtimeId })
      .some(receipt => receipt.correlation.applicationThreadId === applicationThreadId);
  }
  #scheduleRetry(): void {
    if (this.#closed || this.#retainedUnavailable || this.#serviceReplaced || this.#retry) return;
    let settle!: () => void;
    const completion = new Promise<void>(resolve => { settle = () => resolve(); });
    const timer = setTimeout(() => {
      void this.#connect().catch(() => this.#scheduleRetry());
    }, 1000);
    timer.unref();
    this.#retry = { timer, completion, settle };
    this.client.updateLifecycle({ state: "reconciling", generation: this.#generation });
  }
}
