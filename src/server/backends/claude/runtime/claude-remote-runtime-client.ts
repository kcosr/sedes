import { runtimeLaunchDigest } from "../../provider-launch-digest.js";
import { withRecoveryRequest } from "../../../../internal/sidecar-protocol/recovery-context.js";
import { SidecarProtocolDeliveryError } from "../../../../internal/sidecar-protocol/contracts.js";
import type { EnvironmentVariableOverrides } from "../../../../shared/protocol/environment-variables.js";
import { createHash } from "node:crypto";
import { readClaudeSessionHistory, type ClaudeHistoryPage, type ClaudeHistoryPageOptions } from "../claude-session-history.js";
import { BackendError } from "../../contracts.js";
import { assertClaudeCompactReceiptScope, ClaudeRuntimeCompactError, type ClaudeRuntimeCompactDisposition, type ClaudeRuntimeCompactInput, type ClaudeRuntimeCompactResult } from "../claude-compact-operation.js";
import { attachmentDiagnostic } from "../../../diagnostics/attachment-diagnostics.js";
import type { BackgroundActivity } from "../../../../shared/protocol/background-activity.js";
import { z } from "zod";
import type { CanUseTool, SDKMessage, SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import type { EnvironmentChannelScope } from "../../../execution/environment-channel.js";
import { withAbort } from "../../../runtime/with-abort.js";
import type { ClaudeQuotaRefresh } from "../claude-runtime-client.js";
import { existingSidecarIsOffline, isSidecarRevisionChanged, type SidecarRuntimeLease, type SidecarRuntimeProvider } from "../../../sidecar/runtime-channel.js";
import type { ClaudeRuntimeClient, ClaudeRuntimeForkOptions, ClaudeRuntimeForkResult, ClaudeRuntimeProbeInput, ClaudeRuntimeProbeResult, ClaudeRuntimeSession, ClaudeRuntimeSessionOptions, ClaudeSubmissionDisposition } from "../claude-runtime-client.js";
import { claudeForkLaunchFailure } from "../claude-fork-launch.js";
import { SidecarOperationError } from "../../../../internal/sidecar-protocol/operation-registry.js";
import type { ClaudeSdkSessionInitialization } from "../claude-sdk-session.js";
import { verifyClaudeRuntimeVersion } from "../claude-release-guard.js";
import { resolveClaudeSafeSkills, type ClaudeSafeSkill } from "../claude-skills.js";
import * as worker from "../worker/claude-runtime-v5.js";
import { CLAUDE_PERSISTENT_MAXIMUM_SESSIONS, claudeArchivePreparationSchema, claudePersistentCompactResponseSchema, claudePersistentCompactDispositionResponseSchema, claudePersistentOpenRequestSchema, claudePersistentRetireResponseSchema, claudePersistentSubmissionDispositionResponseSchema, claudePersistentConfigurationSchema, claudePersistentAttachmentSchema, claudePersistentSendResponseSchema, type ClaudePersistentConfiguration, type ClaudePersistentCommand, type ClaudePersistentEvent } from "./claude-persistent-runtime-wire.js";
import { ClaudeSidecarRuntimeConnection, claudePersistentRuntimeOperations } from "./claude-sidecar-runtime.js";
import { CLAUDE_CONTEXT_USAGE_TIMEOUT_MS } from "../claude-context-usage.js";

type Command = ClaudePersistentCommand extends infer C ? C extends ClaudePersistentCommand ? Omit<C, "runtimeId" | "controllerEpoch"> : never : never;
/** Acknowledgements in flight per client; the sidecar peer admits 128 requests. */
export const CLAUDE_PERSISTENT_PIPELINED_ACKNOWLEDGEMENTS = 16;
interface Attachment { readonly lease: SidecarRuntimeLease; readonly connection: ClaudeSidecarRuntimeConnection; readonly runtimeId: string; readonly unsubscribe: () => void }
interface CachedCompaction {
  readonly fingerprint: string; promise?: Promise<ClaudeRuntimeCompactResult>;
  result?: ClaudeRuntimeCompactResult; accepted?: true; needsRead?: boolean;
  notApplied?: ClaudeRuntimeCompactDisposition; lightweight?: boolean;
}

/** Main owns subscriptions; the authenticated sidecar owns persistent SDK queries. */
const archiveOwnerSchema = z.tuple([z.string(), z.string().uuid(), z.string().uuid(), z.number().int().nonnegative()]);

function archiveCarrierClosed(error: unknown): boolean {
  if (error instanceof SidecarProtocolDeliveryError) {
    return error.message === "sidecar_protocol_peer_closed" || error.message === "sidecar_transport_closed" ||
      error.message === "sidecar_transport_closed_during_write" || error.message === "sidecar_stream_write_failed" ||
      error.message.startsWith("sidecar_transport_closed:");
  }
  return error instanceof Error && error.constructor === Error &&
    (error.message === "sidecar_protocol_peer_closed" || error.message === "sidecar_runtime_body_channel_closed");
}

export class ClaudePersistentRuntimeClient implements ClaudeRuntimeClient {
  readonly #sessions = new Map<string, PersistentSession>();
  readonly #controller = new AbortController();
  readonly #temporaryProbes = new Set<Promise<unknown>>();
  #attachment: Attachment | undefined;
  #lastConfiguration?: ClaudePersistentConfiguration;
  #connecting: Promise<Attachment> | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #retainedIdentity: { readonly runtimeId: string; readonly serviceIncarnation: string } | undefined;
  #acknowledgementsInFlight = 0;
  readonly #acknowledgementWaiters: (() => void)[] = [];
  constructor(readonly input: {
    readonly scope: EnvironmentChannelScope;
    readonly sidecarRuntime: SidecarRuntimeProvider;
    readonly executablePath: string;
    readonly configDirectory?: string;
    readonly startupEnvironmentVariables?: EnvironmentVariableOverrides;
    readonly readLaunchConfiguration?: () => ClaudePersistentConfiguration | undefined;
    readonly initializationTimeoutMs: number;
    readonly archiveObserver?: {
      retained(threadId: string): string | null | undefined;
      settle(threadId: string, owner: string, ...facts: Parameters<import("../claude-runtime-client.js").ClaudeArchiveSnapshotSink>): void;
      release(threadId: string, owner: string): void;
    };
    readonly onBackgroundError?: (error: unknown) => void;
  }) {
    claudePersistentConfigurationSchema.parse({ ...input.scope, executablePath: input.executablePath, configDirectory: input.configDirectory, startupEnvironmentVariables: input.startupEnvironmentVariables, initializationTimeoutMs: input.initializationTimeoutMs });
  }

  async startupEnvironmentState(): Promise<"not_started" | "started" | "unknown"> {
    return this.#retainedIdentity ? "started" : "unknown";
  }

  async readAccountUsage(signal: AbortSignal, observationId?: string, refresh?: ClaudeQuotaRefresh) {
    signal.throwIfAborted();
    if (refresh) {
      if (observationId !== undefined) throw new Error("claude_quota_refresh_requires_new_observation");
      const active = AbortSignal.any([signal, this.#controller.signal]);
      const probe = this.#refreshAccountUsage(active).finally(() => this.#temporaryProbes.delete(probe));
      this.#temporaryProbes.add(probe);
      return withAbort(probe, active);
    }
    const attachment = this.#attachment;
    if (this.#closed || !attachment) return null;
    const operation = worker.claudeRuntimeAccountUsageOperation;
    // Passive telemetry never initiates attachment or retries.
    const reply = await withAbort(attachment.connection.execute({
      action: "account_usage", request: observationId === undefined ? {} : { observationId }, runtimeId: attachment.runtimeId, controllerEpoch: attachment.lease.controllerEpoch,
    }, { deadlineMilliseconds: worker.CLAUDE_ACCOUNT_USAGE_TIMEOUT_MS }), signal);
    if (this.#attachment !== attachment) return null;
    return operation.responseSchema.parse(reply).observation;
  }

  async #refreshAccountUsage(signal: AbortSignal) {
    this.#assertOpen();
    // Acquire a normal, independently releasable lease. A quota probe cannot
    // adopt a recovery-only carrier or leave a conversation subscription behind.
    this.#desiredConfiguration();
    const retainedAtStart = this.#retainedIdentity;
    const lease = await this.input.sidecarRuntime.acquire(signal);
    try {
      signal.throwIfAborted();
      const sameOwner = (runtimeId?: string) => [retainedAtStart, this.#retainedIdentity].every(owner =>
        !owner || (owner.serviceIncarnation === lease.serviceIncarnation && (!runtimeId || owner.runtimeId === runtimeId)));
      if (!sameOwner()) return null;
      lease.channel.assertReady();
      if (!claudePersistentRuntimeOperations.every(operation => lease.channel.supportsOperation(operation))) return null;
      const connection = new ClaudeSidecarRuntimeConnection(lease.channel, this.input.scope.backendInstanceId);
      const configuration = this.#desiredConfiguration();
      // Drain each bounded RPC under the lease. Cancelling a partially written
      // frame could disconnect other conversations sharing this carrier.
      const deadlineMilliseconds = worker.CLAUDE_ACCOUNT_USAGE_TIMEOUT_MS;
      let runtimeId = await connection.lookup(configuration, lease.controllerEpoch, { deadlineMilliseconds });
      signal.throwIfAborted();
      const sameLaunch = () => {
        const current = this.#desiredConfiguration();
        return runtimeLaunchDigest.claude_agent_sdk(current, current.startupEnvironmentVariables) ===
          runtimeLaunchDigest.claude_agent_sdk(configuration, configuration.startupEnvironmentVariables);
      };
      if (!runtimeId) {
        // A missing retained runtime is a loss of authority, never a cold start.
        if (retainedAtStart || this.#retainedIdentity || !sameLaunch()) return null;
        runtimeId = await connection.ensure(configuration, deadlineMilliseconds);
        signal.throwIfAborted();
      }
      if (!sameOwner(runtimeId) || !sameLaunch()) return null;
      const reply = await connection.execute({
        action: "account_usage", request: { onDemand: true }, runtimeId, controllerEpoch: lease.controllerEpoch,
      }, { deadlineMilliseconds });
      signal.throwIfAborted();
      if (!sameOwner(runtimeId) || !sameLaunch()) return null;
      return worker.claudeRuntimeAccountUsageOperation.responseSchema.parse(reply).observation;
    } finally {
      lease.release();
    }
  }

  async probe(input: ClaudeRuntimeProbeInput): Promise<ClaudeRuntimeProbeResult> {
    this.#assertIdentity(input);
    assertEmptyEnvironment(input.environment);
    const result = worker.claudeRuntimeProbeResponseSchema.parse(
      await this.execute({
        action: "probe",
        request: {
          cwd: input.cwd,
          ...(input.cache === "allow" ? { cache: "allow" as const } : {}),
        },
      }),
    ) as ClaudeRuntimeProbeResult;
    verifyClaudeRuntimeVersion(result.cliRelease, input);
    return result;
  }
  async submissionDisposition(input: { sessionId: string; operationId: string; cwd: string }): Promise<ClaudeSubmissionDisposition> {
    return claudePersistentSubmissionDispositionResponseSchema.parse(await this.execute({ action: "submission_disposition", request: input })).disposition;
  }
  createSession(options: ClaudeRuntimeSessionOptions): ClaudeRuntimeSession {
    this.#assertOpen();
    this.#assertIdentity(options);
    worker.claudeRuntimeQueryEnvironmentSchema.parse(Object.fromEntries(Object.entries(options.environment).filter(([, value]) => value !== undefined)));
    // Fork launches are one-shot host operations; a session never adopts one.
    if (options.launch === "fork") throw new Error("claude_persistent_fork_launch_requires_fork_session");
    if (this.#sessions.has(options.sessionId)) throw new Error("claude_persistent_session_already_attached");
    const session = new PersistentSession(this, options);
    this.#sessions.set(options.sessionId, session);
    return session;
  }
  /**
   * The persistent host runs the whole fork launch and proves its exit before
   * answering. Failing to reach the host proves nothing was launched.
   */
  async forkSession(options: ClaudeRuntimeForkOptions): Promise<ClaudeRuntimeForkResult> {
    this.#assertIdentity(options);
    assertEmptyEnvironment(options.environment);
    const request = worker.claudeRuntimeForkRequestSchema.parse({
      sessionId: options.sessionId, sourceSessionId: options.sourceSessionId, resumeSessionAt: options.resumeSessionAt,
      cwd: options.cwd, ...(options.title ? { title: options.title } : {}), model: options.model,
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.executionEnvironment ? { executionEnvironment: options.executionEnvironment } : {}),
    });
    let attachment: Attachment;
    try { attachment = await this.attachment(); }
    catch (error) { options.onVersionAssessmentFailed?.(); throw claudeForkLaunchFailure("claude_fork_launch_refused", error); }
    let result: ClaudeRuntimeForkResult;
    try { result = worker.claudeRuntimeForkResponseSchema.parse(await this.execute({ action: "fork", request }, attachment)); }
    catch (error) { options.onVersionAssessmentFailed?.(); throw error; }
    verifyClaudeRuntimeVersion(result.cliRelease, options);
    return result;
  }
  /**
   * Retire the service-owned query of a thread main has no runtime for. The
   * host retires it only when nothing is outstanding, so running provider
   * work is never stopped here.
   */
  async retireSession(input: { readonly sessionId: string; readonly cwd: string }): Promise<"retired" | "absent" | "busy" | "undelivered"> {
    if (this.#sessions.has(input.sessionId)) return "busy";
    return claudePersistentRetireResponseSchema.parse(await this.execute({ action: "retire", request: input })).outcome;
  }
  async recoverArchiveBeforeOpen(input: Parameters<NonNullable<ClaudeRuntimeClient["recoverArchiveBeforeOpen"]>>[0]): Promise<void> {
    const observer = this.input.archiveObserver;
    const retained = observer?.retained(input.applicationThreadId);
    if (!observer || !retained) return;
    // The host can adopt the earlier cut and continue delivering a newer turn.
    // Unproven effects stay in the journal for a subsequent maintenance attempt.
    try {
      await this.#prepareArchive({
        ...input, retainedOwner: retained, signal: AbortSignal.timeout(15_000),
        markObserved() {}, markRetained() {}, markSettled: owner => observer.release(input.applicationThreadId, owner),
        apply: cut => input.apply(cut, (snapshot, turns) => observer.settle(input.applicationThreadId, retained, snapshot, turns)),
      }, true);
    } catch (error) { this.report(error); }
  }
  async prepareArchive(input: Parameters<NonNullable<ClaudeRuntimeClient["prepareArchive"]>>[0]): Promise<"released" | "busy" | "offline"> {
    return this.#prepareArchive(input, false);
  }

  async #prepareArchive(
    input: Parameters<NonNullable<ClaudeRuntimeClient["prepareArchive"]>>[0], recoveryOnly: boolean,
    reconnect?: { serviceIncarnation: string; runtimeId?: string; configuration: ClaudePersistentConfiguration },
  ): Promise<"released" | "busy" | "offline"> {
    this.#assertOpen();
    if (this.#sessions.has(input.sessionId)) return "busy";
    const signal = AbortSignal.any([input.signal, this.#controller.signal]);
    const retainedAtStart = this.#retainedIdentity;
    let lease: SidecarRuntimeLease;
    input.onStage?.(reconnect ? "reconnect" : "acquire_connection");
    try { lease = await this.input.sidecarRuntime.acquireExisting(signal); }
    catch (error) {
      signal.throwIfAborted();
      if (reconnect) throw error;
      // No per-query evidence has been observed here. A previously recorded
      // obligation makes even this offline result inconclusive to the caller.
      if (error instanceof Error && error.message === "sidecar_service_absent" && !input.retainedOwner) return "released";
      if (existingSidecarIsOffline(error)) return "offline";
      throw error;
    }
    const configuration = reconnect?.configuration ?? this.#lastConfiguration ?? this.#capturedConfiguration();
    let runtimeId: string | undefined;
    let receivedObservation = false;
    try {
      input.onStage?.("provider_check");
      signal.throwIfAborted();
      if (reconnect && reconnect.serviceIncarnation !== lease.serviceIncarnation) throw new Error("claude_archive_owner_changed");
      lease.channel.assertReady();
      if (!claudePersistentRuntimeOperations.every(operation => lease.channel.supportsOperation(operation))) throw new Error("claude_remote_runtime_unsupported");
      const connection = new ClaudeSidecarRuntimeConnection(lease.channel, this.input.scope.backendInstanceId);
      runtimeId = await connection.lookup(configuration, lease.controllerEpoch, { signal });
      if (!runtimeId) {
        if (input.retainedOwner || reconnect) throw new Error("claude_archive_owner_changed");
        return "released";
      }
      if (reconnect?.runtimeId && reconnect.runtimeId !== runtimeId) throw new Error("claude_archive_owner_changed");
      if (this.#retainedIdentity && (this.#retainedIdentity.runtimeId !== runtimeId ||
          this.#retainedIdentity.serviceIncarnation !== lease.serviceIncarnation)) throw new Error("claude_archive_owner_changed");
      const authority = { runtimeId, controllerEpoch: lease.controllerEpoch };
      const binding = { sessionId: input.sessionId, cwd: input.cwd, applicationThreadId: input.applicationThreadId };
      const previousOwner = input.retainedOwner && archiveOwnerSchema.parse(JSON.parse(input.retainedOwner));
      if (previousOwner && (previousOwner[0] !== lease.serviceIncarnation || previousOwner[1] !== runtimeId)) throw new Error("claude_archive_owner_changed");
      let observedOwner = input.retainedOwner;
      let expectedStartupProbeUuid: string | undefined;
      let expectedGeneration = previousOwner ? { startupProbeUuid: previousOwner[2], throughSequence: previousOwner[3] } : undefined;
      const prepare = async (applied?: Extract<ClaudePersistentCommand, {action: "archive_prepare"}>["request"]["applied"]) => {
        signal.throwIfAborted();
        input.onStage?.(applied ? "acknowledge_output" : "provider_check");
        return claudeArchivePreparationSchema.parse(await connection.execute({ ...authority, action: "archive_prepare",
          request: { ...binding, expectedStartupProbeUuid, expectedGeneration, ...(applied ? { applied } : {}) } }, { signal }));
      };
      let observation = await prepare();
      receivedObservation = true;
      while (observation.outcome !== "released" && observation.outcome !== "busy" && observation.outcome !== "absent") {
        if (observation.outcome === "settled") {
          if (!observedOwner || !expectedGeneration) throw new Error("claude_archive_settlement_unproven");
          input.markSettled(observedOwner);
          expectedGeneration = undefined;
          expectedStartupProbeUuid = undefined;
          observedOwner = undefined;
          if (recoveryOnly) {
            // The durable owner marker has been cleared. This existing query
            // check also allows the host to forget the confirmed cut receipt.
            await prepare();
            return "released";
          }
          observation = await prepare();
          continue;
        }
        if (observation.outcome === "found") {
          observedOwner = JSON.stringify([lease.serviceIncarnation, runtimeId, observation.startupProbeUuid, observation.throughSequence]);
          input.markRetained(observedOwner);
          expectedGeneration = { startupProbeUuid: observation.startupProbeUuid, throughSequence: observation.throughSequence };
          expectedStartupProbeUuid = undefined;
          observation = await prepare();
          continue;
        }
        if (observation.outcome === "idle") {
          input.markObserved();
          expectedStartupProbeUuid = observation.startupProbeUuid;
          observation = await prepare();
          continue;
        }
        const { cut } = observation;
        if (!expectedGeneration || cut.startupProbeUuid !== expectedGeneration.startupProbeUuid ||
            cut.throughSequence !== expectedGeneration.throughSequence) throw new Error("claude_archive_owner_changed");
        const outstanding = new Set(observation.outstandingSequences);
        if (cut.queryId !== binding.sessionId || !cut.reattached) throw new Error("claude_archive_cut_invalid");
        input.onStage?.("apply_output");
        await input.apply({
          createSession: options => new PersistentSession(this, options, { cut, signal, outstanding }),
          readHistory: () => readClaudeSessionHistory(async page => {
            signal.throwIfAborted();
            const result = await connection.execute({ ...authority, action: "archive_history",
              request: { ...binding, startupProbeUuid: cut.startupProbeUuid, page } }, { signal });
            return worker.claudeRuntimeSessionMessagesResponseSchema.parse(result) as ClaudeHistoryPage;
          }, { maintenance: true }),
        });
        observation = await prepare({ startupProbeUuid: cut.startupProbeUuid, throughSequence: cut.throughSequence,
          sequences: [...outstanding] });
      }
      if (observation.outcome === "busy") input.markObserved();
      if (observedOwner && observation.outcome !== "busy") throw new Error("claude_archive_owner_changed");
      return observation.outcome === "absent" ? "released" : observation.outcome;
    } catch (error) {
      signal.throwIfAborted();
      if (recoveryOnly || reconnect || receivedObservation || !archiveCarrierClosed(error)) throw error;
      if (retainedAtStart && (retainedAtStart.serviceIncarnation !== lease.serviceIncarnation ||
          (runtimeId && retainedAtStart.runtimeId !== runtimeId))) throw new Error("claude_archive_owner_changed");
    } finally { lease.release(); }
    // acquireExisting can lend the dying carrier until its teardown completes.
    // Only the initial inspection can be repeated without replaying settlement.
    input.onStage?.("await_connection_close");
    await withAbort(lease.closed, signal);
    return this.#prepareArchive(input, recoveryOnly, {
      serviceIncarnation: lease.serviceIncarnation, runtimeId: runtimeId ?? retainedAtStart?.runtimeId, configuration,
    });
  }
  async listSessions(options: Parameters<ClaudeRuntimeClient["listSessions"]>[0], environment: Readonly<Record<string, string | undefined>>) {
    assertEmptyEnvironment(environment);
    return worker.claudeRuntimeSessionListResponseSchema.parse(await this.execute({ action: "list", request: options })).sessions as SDKSessionInfo[];
  }
  async getSessionInfo(sessionId: string, options: Parameters<ClaudeRuntimeClient["getSessionInfo"]>[1], environment: Readonly<Record<string, string | undefined>>) {
    assertEmptyEnvironment(environment);
    return (worker.claudeRuntimeSessionInfoResponseSchema.parse(await this.execute({ action: "info", request: { sessionId, ...options } })).session ?? undefined) as SDKSessionInfo | undefined;
  }
  async getSessionMessages(sessionId: string, options: Parameters<ClaudeRuntimeClient["getSessionMessages"]>[1], environment: Readonly<Record<string, string | undefined>>) {
    assertEmptyEnvironment(environment);
    return readClaudeSessionHistory(page => this.getSessionMessagesPage(sessionId, page, environment), options);
  }
  async getSessionMessagesPage(sessionId: string, options: ClaudeHistoryPageOptions, environment: Readonly<Record<string, string | undefined>>): Promise<ClaudeHistoryPage> {
    assertEmptyEnvironment(environment);
    return worker.claudeRuntimeSessionMessagesResponseSchema.parse(await this.execute({ action: "messages", request: { sessionId, ...options } })) as ClaudeHistoryPage;
  }
  async hasSessionTranscript(sessionId: string, options: { readonly dir: string }, environment: Readonly<Record<string, string | undefined>>) {
    assertEmptyEnvironment(environment);
    return worker.claudeRuntimeSessionTranscriptResponseSchema.parse(await this.execute({ action: "transcript", request: { sessionId, dir: options.dir } })).present;
  }
  async renameSession(sessionId: string, title: string, options: { readonly dir: string }, environment: Readonly<Record<string, string | undefined>>) {
    assertEmptyEnvironment(environment);
    worker.claudeRuntimeSessionRenameResponseSchema.parse(await this.execute({ action: "rename", request: { sessionId, title, dir: options.dir } }));
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#controller.abort();
    if (this.#retry) clearTimeout(this.#retry);
    try {
      await Promise.all([...this.#sessions.values()].map(session => session.close()));
    } finally {
      this.#discard();
      await Promise.allSettled([this.#connecting, ...this.#temporaryProbes]);
    }
  }
  forget(session: PersistentSession): void {
    if (this.#sessions.get(session.options.sessionId) === session) this.#sessions.delete(session.options.sessionId);
  }
  current(): Attachment | undefined { return this.#attachment; }
  report(error: unknown): void { try { this.input.onBackgroundError?.(error); } catch { /* Diagnostics do not own runtime lifecycle. */ } }
  /** Bounds pipelined event acknowledgements across this client's sessions. */
  async acquireAcknowledgement(): Promise<void> {
    if (this.#acknowledgementsInFlight < CLAUDE_PERSISTENT_PIPELINED_ACKNOWLEDGEMENTS) {
      this.#acknowledgementsInFlight++;
      return;
    }
    await new Promise<void>(resolve => this.#acknowledgementWaiters.push(resolve));
  }
  releaseAcknowledgement(): void {
    const next = this.#acknowledgementWaiters.shift();
    if (next) next(); else this.#acknowledgementsInFlight--;
  }
  async execute(command: Command, attachment?: Attachment): Promise<unknown> {
    const started = performance.now();
    let stage = "attachment";
    try {
      const attached = attachment ?? await this.attachment();
      stage = "execute";
      const request = { ...command, runtimeId: attached.runtimeId, controllerEpoch: attached.lease.controllerEpoch } as ClaudePersistentCommand;
      // Fresh operations may need to wake a native worker. Preserve existing query recovery
      // when the backend is disabled, and offer a changed launch contract before any new dispatch.
      if (this.input.readLaunchConfiguration && ["open", "fork", "probe", "list", "info", "messages", "transcript", "rename"].includes(command.action)) {
        const desired = this.input.readLaunchConfiguration();
        if (!desired) return withRecoveryRequest(() => attached.connection.execute(request));
        const previous = this.#lastConfiguration ?? this.#capturedConfiguration();
        if (runtimeLaunchDigest.claude_agent_sdk(previous, previous.startupEnvironmentVariables) !==
            runtimeLaunchDigest.claude_agent_sdk(desired, desired.startupEnvironmentVariables)) {
          try { await this.#ensureLaunch(attached, desired); }
          catch (error) {
            if (!(error instanceof SidecarOperationError) || error.code !== "claude_persistent_configuration_restart_required" ||
                previous.configDirectory !== desired.configDirectory) throw error;
            // While the acknowledged old worker is still running it can serve ordinary requests.
          }
        }
      }
      try { return await attached.connection.execute(request); }
      catch (error) {
        if (!(error instanceof SidecarOperationError) || error.code !== "claude_persistent_launch_configuration_expired") throw error;
        const configuration = this.#desiredConfiguration();
        await this.#ensureLaunch(attached, configuration);
        return await attached.connection.execute(request);
      }
    } catch (error) {
      attachmentDiagnostic("claude_runtime_command_failed", {
        backendInstanceId: this.input.scope.backendInstanceId,
        executionEnvironmentId: this.input.scope.executionEnvironmentId,
        method: command.action,
        stage,
        durationMs: performance.now() - started,
      }, error);
      throw error;
    }
  }
  async attachment(): Promise<Attachment> {
    this.#assertOpen();
    if (this.#attachment) return this.#attachment;
    return this.#connecting ??= this.#connect().finally(() => { this.#connecting = undefined; });
  }
  async #connect(): Promise<Attachment> {
    let existingOnly = false;
    const lease = await this.input.sidecarRuntime.acquire(this.#controller.signal).catch(async error => {
      if (!this.#retainedIdentity || !isSidecarRevisionChanged(error)) throw error;
      existingOnly = true;
      return await this.input.sidecarRuntime.acquire(this.#controller.signal, { existingOnly: true });
    });
    let connection: ClaudeSidecarRuntimeConnection | undefined;
    try {
      this.#assertOpen();
      lease.channel.assertReady();
      if (!claudePersistentRuntimeOperations.every(operation => lease.channel.supportsOperation(operation))) {
        throw new Error("claude_remote_runtime_unsupported");
      }
      connection = new ClaudeSidecarRuntimeConnection(lease.channel, this.input.scope.backendInstanceId);
      const configuration = this.#lastConfiguration ?? this.#capturedConfiguration();
      const existing = await connection.lookup(configuration, lease.controllerEpoch);
      let runtimeId = existing;
      if (!runtimeId && !existingOnly && !this.#retainedIdentity) {
        const desired = this.#desiredConfiguration();
        runtimeId = await connection.ensure(desired);
        this.#lastConfiguration = desired;
      }
      if (!runtimeId || (existingOnly && (runtimeId !== this.#retainedIdentity!.runtimeId || lease.serviceIncarnation !== this.#retainedIdentity!.serviceIncarnation))) {
        throw new Error("claude_persistent_retained_runtime_unavailable");
      }
      this.#retainedIdentity = { runtimeId, serviceIncarnation: lease.serviceIncarnation };
      this.#assertOpen();
      const unsubscribe = connection.onEvent(runtimeId, event => {
        if (this.#attachment?.lease === lease) this.#sessions.get(event.sessionId)?.event(event);
      });
      const attachment = { lease, connection, runtimeId, unsubscribe };
      this.#attachment = attachment;
      void lease.closed.then(() => this.#lost(attachment), () => this.#lost(attachment));
      return attachment;
    } catch (error) { connection?.close(); lease.release(); throw error; }
  }
  #lost(attachment: Attachment): void {
    if (this.#attachment !== attachment) return;
    this.#discard();
    this.#scheduleRetry();
  }
  #discard(): void {
    if (this.#attachment) for (const session of this.#sessions.values()) session.observationLost();
    this.#attachment?.unsubscribe();
    this.#attachment?.connection.close();
    this.#attachment?.lease.release();
    this.#attachment = undefined;
  }
  #scheduleRetry(): void {
    if (this.#closed || this.#retry || this.#sessions.size === 0) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      void this.attachment().then(async attachment => {
        await Promise.all([...this.#sessions.values()].filter(session => session.started).map(session => session.attach(attachment)));
      }).catch(async error => {
        if (attachmentDisabled(error)) {
          // Stop/Disconnect deliberately forbids automatic attachment. End
          // local handles and permission waiters; remote ownership is unchanged.
          await Promise.all([...this.#sessions.values()].map(session => session.attachmentDisabled(error)));
          return;
        }
        this.report(error); this.#scheduleRetry();
      });
    }, 1000);
    this.#retry.unref();
  }
  async #ensureLaunch(attached: Attachment, configuration: ClaudePersistentConfiguration): Promise<void> {
    if (configuration.configDirectory !== this.input.configDirectory)
      throw new SidecarOperationError("claude_persistent_configuration_restart_required");
    const runtimeId = await attached.connection.ensure(configuration);
    if (runtimeId !== attached.runtimeId) throw new Error("claude_persistent_runtime_replaced");
    this.#lastConfiguration = configuration;
  }
  #capturedConfiguration(): ClaudePersistentConfiguration {
    return { ...this.input.scope, executablePath: this.input.executablePath, configDirectory: this.input.configDirectory,
      startupEnvironmentVariables: this.input.startupEnvironmentVariables, initializationTimeoutMs: this.input.initializationTimeoutMs };
  }
  #desiredConfiguration(): ClaudePersistentConfiguration {
    if (!this.input.readLaunchConfiguration) return this.#capturedConfiguration();
    const configuration = this.input.readLaunchConfiguration();
    if (!configuration) throw new SidecarOperationError("backend_policy_denied");
    if (configuration.configDirectory !== this.input.configDirectory)
      throw new SidecarOperationError("claude_persistent_configuration_restart_required");
    return configuration;
  }
  #assertIdentity(input: { executablePath: string; initializationTimeoutMs?: number; timeoutMs?: number }): void {
    if (input.executablePath !== this.input.executablePath || (input.initializationTimeoutMs ?? input.timeoutMs) !== this.input.initializationTimeoutMs) throw new Error("claude_persistent_runtime_identity_mismatch");
  }
  #assertOpen(): void { if (this.#closed) throw new Error("claude_persistent_runtime_client_closed"); }
}

class PersistentSession implements ClaudeRuntimeSession {
  #closed = false;
  #started = false;
  #reattached = false;
  #backgroundActivity: BackgroundActivity | undefined;
  #pendingBackgroundTaskIds: readonly string[] = [];
  #confirmedEffort: Parameters<ClaudeRuntimeSession["setEffort"]>[0] | null;
  #reopenEffort: Parameters<ClaudeRuntimeSession["setEffort"]>[0] | null;
  #modelSelection: string | null | undefined;
  #permissionSelection: ClaudeRuntimeSessionOptions["permissionMode"];
  #initialization: ClaudeSdkSessionInitialization | undefined;
  #startupProbeUuid: string | undefined;
  #safeSkills: readonly ClaudeSafeSkill[] = [];
  #attached: Attachment | undefined;
  #runtimeIdentity: string | undefined;
  #serviceIncarnation: string | undefined;
  readonly #earlyEvents = new Map<number, ClaudePersistentEvent>();
  #evicted = false;
  #opening: { attachment: Attachment; promise: Promise<ClaudeSdkSessionInitialization> } | undefined;
  #delivery: Promise<void> = Promise.resolve();
  #deliveryFailure: unknown;
  readonly #delivered = new Set<number>();
  readonly #acknowledged = new Set<number>();
  readonly #pending = new Set<number>();
  readonly #acknowledgements = new Set<Promise<void>>();
  readonly #permissionControllers = new Map<string, AbortController>();
  readonly #permissionResponses = new Map<string, worker.ClaudeRuntimeCanUseToolResponse>();
  readonly #settledPermissions = new Set<string>();
  readonly #compactions = new Map<string, CachedCompaction>();
  #observedThrough = 0;
  #observationGeneration = 0;
  #archiveThrough: number | undefined;
  readonly #sequenceWaiters = new Set<{ through: number; resolve(): void; reject(error: unknown): void }>();
  constructor(readonly client: ClaudePersistentRuntimeClient, readonly options: ClaudeRuntimeSessionOptions,
    readonly archive?: { readonly cut: z.infer<typeof claudePersistentAttachmentSchema>; readonly signal: AbortSignal; readonly outstanding: ReadonlySet<number> }) {}
  get lifetime() { return "persistent_service" as const; }
  get closed() { return this.#closed; }
  get started() { return this.#started; }
  get reattached() { return this.#reattached; }
  get backgroundActivity() { return this.#backgroundActivity; }
  get pendingBackgroundTaskIds() { return this.#pendingBackgroundTaskIds; }
  get confirmedEffort() { return this.#confirmedEffort; }
  get initialization() { return this.#initialization; }
  get startupProbeUuid() { return this.#startupProbeUuid; }
  get safeSkills() { return this.#safeSkills; }
  async flushMessages(): Promise<void> {
    if (this.archive) {
      if (this.archive.cut.failureCode === "claude_persistent_event_capacity_exceeded") throw new Error("claude_archive_output_incomplete");
      // Apply the entire captured cut in provider order. The caller still has
      // to commit the application projection before the host accepts any ACK.
      for (const event of this.archive.cut.events) {
        this.archive.signal.throwIfAborted();
        if (this.#closed) throw new Error("claude_archive_delivery_closed");
        if (event.sessionId !== this.options.sessionId || event.sequence > this.archive.cut.throughSequence) throw new Error("claude_archive_cut_invalid");
        const payload = event.payload;
        if (payload.kind === "message") {
          const applied = await this.options.onMessage(payload.message as SDKMessage, {
            archiveOwnerEvent: this.archive.outstanding.has(event.sequence),
            completionProvenance: "recovered", consumedTurnRootUuid: payload.consumedTurnRootUuid,
          });
          if (applied === false || this.#closed) throw new Error("claude_archive_event_unapplied");
        } else if (payload.kind === "permission") {
          throw new Error("claude_archive_permission_pending");
        } else if (payload.kind === "permission_delivered" || payload.kind === "permission_failed") {
          const identity = { requestId: payload.requestId, toolUseID: payload.toolUseID };
          if (payload.kind === "permission_delivered") await this.options.onPermissionResponseDelivered?.(identity);
          else await this.options.onPermissionResponseDeliveryFailed?.({ ...identity, error: new Error("claude_permission_response_not_adopted") });
        } else if (payload.kind === "failed" && payload.code !== this.archive.cut.failureCode) {
          throw new Error("claude_archive_failure_unproven");
        }
      }
      return;
    }
    await this.#delivery;
    await Promise.all([...this.#acknowledgements]);
    if (this.#deliveryFailure !== undefined) throw this.#deliveryFailure;
  }
  async start() {
    this.#assertOpen();
    this.#started = true;
    if (this.archive) {
      this.archive.signal.throwIfAborted();
      const { cut } = this.archive;
      this.#reattached = true;
      this.#initialization = cut.initialization as ClaudeSdkSessionInitialization;
      this.#startupProbeUuid = cut.startupProbeUuid;
      this.#backgroundActivity = cut.backgroundActivity;
      this.#pendingBackgroundTaskIds = cut.pendingBackgroundTaskIds;
      this.#confirmedEffort = cut.confirmedEffort;
      return this.#initialization;
    }
    return this.attach(await this.client.attachment());
  }
  attach(attachment: Attachment): Promise<ClaudeSdkSessionInitialization> {
    this.#assertOpen();
    if (this.#attached === attachment && this.#initialization) return Promise.resolve(this.#initialization);
    if (this.#opening?.attachment === attachment) return this.#opening.promise;
    const promise = this.#open(attachment);
    this.#opening = { attachment, promise };
    void promise.finally(() => { if (this.#opening?.promise === promise) this.#opening = undefined; }).catch(() => undefined);
    return promise;
  }
  async #open(attachment: Attachment) {
    const options = this.options;
    if (this.#runtimeIdentity !== undefined && (this.#runtimeIdentity !== attachment.runtimeId || this.#serviceIncarnation !== attachment.lease.serviceIncarnation)) {
      const error = new Error("claude_persistent_runtime_replaced");
      this.#failure(error);
      await this.close();
      throw error;
    }
    this.#runtimeIdentity = attachment.runtimeId;
    this.#serviceIncarnation = attachment.lease.serviceIncarnation;
    this.#earlyEvents.clear();
    // A previous successful open established this native identity. If the
    // detached idle worker was retired, resume it without repeating creation
    // or the source fork operation.
    const launch = this.#initialization ? "resume" : options.launch;
    const model = this.#initialization ? this.#modelSelection : options.model;
    const effort = this.#reopenEffort !== undefined ? this.#reopenEffort : options.effort;
    const permissionMode = this.#initialization ? this.#permissionSelection : options.permissionMode;
    const request = claudePersistentOpenRequestSchema.parse({
      queryId: options.sessionId, sessionId: options.sessionId, cwd: options.cwd, launch,
      ...(!this.#initialization && options.title ? { title: options.title } : {}), ...(model ? { model } : {}),
      ...(effort ? { effort } : {}), ...(permissionMode ? { permissionMode } : {}),
      ...(options.allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
      enableCanUseTool: options.canUseTool !== undefined,
      environment: Object.fromEntries(Object.entries(options.environment).filter(([, value]) => value !== undefined)),
      ...(options.agentToolMcp ? { agentToolMcp: options.agentToolMcp } : {}),
          ...(options.executionEnvironment ? { executionEnvironment: options.executionEnvironment } : {}),
    });
    let opened: unknown;
    try { opened = await this.client.execute({ action: "open", request, applicationThreadId: options.applicationThreadId, replay: this.#initialization ? "unacknowledged" : "full" }, attachment); }
    catch (error) {
      if (!(error instanceof SidecarOperationError) || error.code !== "claude_persistent_session_capacity_exceeded") throw error;
      throw new BackendError({
        category: "overloaded", retryable: true, crossedSubmissionBoundary: false, backendCode: error.code,
        safeMessage: `The remote Claude runtime already holds its maximum of ${CLAUDE_PERSISTENT_MAXIMUM_SESSIONS} sessions. Archive or close idle Claude threads in this environment, then try again.`,
      }, { cause: error });
    }
    const response = claudePersistentAttachmentSchema.parse(opened);
    if (response.queryId !== options.sessionId) throw new Error("claude_runtime_query_identity_mismatch");
    if (this.#closed) {
      await this.client.execute({ action: this.#evicted ? "evict" : "detach", request: { sessionId: options.sessionId, startupProbeUuid: response.startupProbeUuid } }, attachment).catch(() => undefined);
      throw new Error("claude_persistent_session_closed");
    }
    if (this.client.current() !== attachment) throw new Error("claude_persistent_attachment_lost");
    verifyClaudeRuntimeVersion(response.initialization.cliRelease, options);
    if (this.#initialization && !response.reattached) {
      // Idle retirement ends the old worker's event sequence. Only the host's
      // explicit fresh-query response permits resetting client deduplication.
      this.#delivered.clear();
      this.#acknowledged.clear();
      this.#pending.clear();
      this.#settledPermissions.clear();
      this.#permissionResponses.clear();
      this.#observedThrough = 0;
    }
    this.#reattached = response.reattached;
    this.#backgroundActivity = response.backgroundActivity;
    this.#pendingBackgroundTaskIds = response.pendingBackgroundTaskIds;
    this.#modelSelection = response.initialization.actualModel ?? model;
    this.#permissionSelection = response.initialization.actualPermissionMode ?? permissionMode;
    // Existing queries ignore requested launch settings. Only retained evidence
    // can confirm their effort; preserve the next fresh worker's selection
    // separately so a later idle retirement does not revert it.
    this.#reopenEffort = response.confirmedEffort !== undefined ? response.confirmedEffort : effort;
    this.#confirmedEffort = response.confirmedEffort !== undefined ? response.confirmedEffort : response.reattached ? undefined : effort;
    this.#initialization = response.initialization as ClaudeSdkSessionInitialization;
    const previousOwner = this.#startupProbeUuid;
    this.#startupProbeUuid = response.startupProbeUuid;
    const retained = this.options.applicationThreadId && this.client.input.archiveObserver?.retained(this.options.applicationThreadId);
    this.#archiveThrough = undefined;
    if (retained) {
      const [incarnation, runtimeId, generation, through] = archiveOwnerSchema.parse(JSON.parse(retained));
      if (incarnation === attachment.lease.serviceIncarnation && runtimeId === attachment.runtimeId &&
          generation === response.startupProbeUuid) this.#archiveThrough = through;
    }
    if (previousOwner !== undefined && previousOwner !== this.#startupProbeUuid) {
      this.options.onControlAuthorityChanged?.();
    }
    this.#safeSkills = resolveClaudeSafeSkills(this.#initialization);
    this.#attached = attachment;
    const snapshotSequence = Math.max(0, ...response.events.map(event => event.sequence));
    const pendingEvents = [...response.events, ...[...this.#earlyEvents.values()].filter(event => event.sequence > snapshotSequence)].sort((a, b) => a.sequence - b.sequence);
    this.#earlyEvents.clear();
    // Both retained output and events buffered before the attachment cut are
    // recovery. Preserve that evidence when asynchronous delivery runs after
    // the live carrier has resumed.
    for (const event of pendingEvents) this.event(event, "recovered");
    // This attachment offers every outstanding event through the cut. Missing
    // sequences were already adopted or reclaimed by the owning host.
    this.#observeThrough(response.throughSequence);
    // Failure is retained owner state, not merely an event that disappears on ACK.
    // Drain retained output before failing hydration; never advertise a dead query.
    if (response.failureCode !== null) {
      const error = retainedQueryFailure(response.failureCode);
      this.#delivery = this.#delivery.then(() => {
        if (this.#deliveryFailure !== undefined) return;
        this.#deliveryFailure = error;
        if (!this.#closed) this.#failure(error);
      });
    }
    return this.#initialization;
  }
  async send(input: Parameters<ClaudeRuntimeSession["send"]>[0]): Promise<void> {
    this.#assertReady();
    const request = worker.claudeRuntimeQuerySendRequestSchema.parse({ queryId: this.options.sessionId, ...input });
    let response: z.infer<typeof claudePersistentSendResponseSchema>;
    try {
      response = claudePersistentSendResponseSchema.parse(await this.#execute({ action: "send", request }));
    } catch (error) {
      // A missing/invalid response still has an unknown delivery outcome.
      this.#failure(error);
      throw error;
    }
    if (!response.accepted) {
      const busy = response.code === "claude_persistent_query_busy";
      // The persistent owner checks both limits before recording the input ID.
      const steerCapacity = request.priority === "next" && (response.code === "claude_persistent_input_capacity_exceeded" ||
        response.code === "claude_persistent_operation_capacity_exceeded");
      if (response.code === "claude_persistent_query_closed") this.#failure(retainedQueryFailure(response.code));
      throw new BackendError({
        category: busy ? "invalid_state" : "unavailable", retryable: busy || steerCapacity,
        crossedSubmissionBoundary: false, backendCode: response.code,
        ...(steerCapacity ? { delivery: "not_sent" as const, steerRejectionReason: "queue_fallback_available" as const, steerRetryAvailable: true as const } : {}),
        safeMessage: busy ? "Claude is still working. The input was not sent."
          : response.code === "claude_persistent_query_closed"
            ? "The retained Claude session has ended. Reopen the thread to start a new Claude session. The input was not sent."
            : "The Claude runtime cannot retain another input. The input was not sent.",
      });
    }
  }
  compact(input: ClaudeRuntimeCompactInput): Promise<ClaudeRuntimeCompactResult> {
    const fingerprint = compactInputFingerprint(input);
    const previous = this.#compactions.get(input.operationId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return Promise.reject(new ClaudeRuntimeCompactError("claude_compact_operation_conflict", false));
      if (!previous.needsRead && previous.promise) return previous.promise;
    }
    if (!previous && (this.#compactions.size >= 16_384 || [...this.#compactions.values()].filter(entry => !entry.lightweight).length >= 256)) return Promise.reject(new ClaudeRuntimeCompactError("claude_compact_receipt_capacity", false));
    const entry: CachedCompaction = previous ?? { fingerprint };
    const promise = this.#compact(input).then(result => {
      entry.result = result; entry.accepted = true; entry.needsRead = false;
      return result;
    }, error => {
      if (entry.accepted) entry.needsRead = true;
      else if (error instanceof ClaudeRuntimeCompactError && !error.crossedSubmissionBoundary) {
        entry.lightweight = !error.nativeResult;
        entry.notApplied = { outcome: "not_applied", pending: false,
          ...(error.nativeResult ? { nativeResult: error.nativeResult } : {}) };
      }
      throw error;
    });
    entry.promise = promise;
    this.#compactions.set(input.operationId, entry);
    return promise;
  }
  async #compact(input: ClaudeRuntimeCompactInput): Promise<ClaudeRuntimeCompactResult> {
    let attachment: Attachment;
    let request: Extract<ClaudePersistentCommand, { action: "compact" }>["request"];
    try {
      this.#assertReady();
      attachment = await this.client.attachment();
      await this.attach(attachment);
      this.#assertReady();
      request = worker.claudeRuntimeQueryCompactRequestSchema.extend({ startupProbeUuid: z.string().uuid() }).parse({
        queryId: this.options.sessionId, startupProbeUuid: this.#startupProbeUuid, ...input,
      });
    } catch {
      // No compact command has been issued. Keep its exact negative identity
      // locally so recovery can finish even if this owner never saw the ID.
      throw new ClaudeRuntimeCompactError("claude_compact_not_admitted", false);
    }
    const response = claudePersistentCompactResponseSchema.parse(await this.client.execute({ action: "compact", request }, attachment));
    assertClaudeCompactReceiptScope(response.response, input, this.options.sessionId);
    await this.#applyThrough(response.throughSequence);
    if (response.response.outcome === "failed") {
      throw new ClaudeRuntimeCompactError(response.response.code, response.response.crossedSubmissionBoundary,
        response.response.nativeResult);
    }
    return response.response;
  }
  async reconcileCompact(input: ClaudeRuntimeCompactInput): Promise<ClaudeRuntimeCompactDisposition> {
    const prior = this.#compactions.get(input.operationId);
    if (prior && prior.fingerprint !== compactInputFingerprint(input)) return { outcome: "unknown", pending: true };
    if (prior?.notApplied) return prior.notApplied;
    if (prior?.accepted) return { outcome: "accepted", pending: false,
      ...(prior.result?.nativeResult ? { nativeResult: prior.result.nativeResult } : {}) };
    this.#assertReady();
    const attachment = await this.client.attachment();
    await this.attach(attachment);
    this.#assertReady();
    const request = worker.claudeRuntimeQueryCompactRequestSchema.extend({ startupProbeUuid: z.string().uuid() }).parse({
      queryId: this.options.sessionId, startupProbeUuid: this.#startupProbeUuid, ...input,
    });
    const response = claudePersistentCompactDispositionResponseSchema.parse(await this.client.execute({ action: "compact_disposition", request }, attachment));
    assertClaudeCompactReceiptScope(response, input, this.options.sessionId);
    if (!response.pending) await this.#applyThrough(response.throughSequence);
    if (response.outcome === "accepted") {
      // Retain accepted proof while a subsequent compact reads its terminal
      // result. A failed read cannot reclassify the original native command.
      const entry: CachedCompaction = prior ?? { fingerprint: compactInputFingerprint(input) };
      entry.accepted = true; entry.needsRead = !entry.result;
      this.#compactions.set(input.operationId, entry);
    } else if (response.outcome === "not_applied") {
      const promise = Promise.reject<ClaudeRuntimeCompactResult>(new ClaudeRuntimeCompactError("claude_compact_not_applied", false, response.nativeResult));
      void promise.catch(() => undefined);
      this.#compactions.set(input.operationId, { fingerprint: compactInputFingerprint(input), promise,
        lightweight: !response.nativeResult, notApplied: { outcome: "not_applied", pending: false,
          ...(response.nativeResult ? { nativeResult: response.nativeResult } : {}) } });
    }
    return { outcome: response.outcome, pending: response.pending,
      ...(response.nativeResult ? { nativeResult: response.nativeResult } : {}) };
  }
  async #applyThrough(through: number): Promise<void> {
    if (this.#observedThrough < through) {
      let waiter!: { through: number; resolve(): void; reject(error: unknown): void };
      let timeout!: ReturnType<typeof setTimeout>;
      try {
        await new Promise<void>((resolve, reject) => {
          waiter = { through, resolve, reject }; this.#sequenceWaiters.add(waiter);
          timeout = setTimeout(() => reject(new ClaudeRuntimeCompactError("claude_compact_replay_timeout", true)), 30_000);
          timeout.unref();
        });
      } finally { clearTimeout(timeout); this.#sequenceWaiters.delete(waiter); }
    }
    await this.#delivery;
    if (this.#deliveryFailure !== undefined) throw this.#deliveryFailure;
    this.#assertOpen();
  }
  #observeThrough(sequence: number): void {
    this.#observedThrough = Math.max(this.#observedThrough, sequence);
    for (const waiter of this.#sequenceWaiters) if (waiter.through <= this.#observedThrough) waiter.resolve();
  }
  async interrupt(input: Parameters<ClaudeRuntimeSession["interrupt"]>[0]) {
    this.#assertReady();
    const remaining = input.deadlineAt - Date.now();
    if (remaining <= 0 || input.signal?.aborted) throw new Error("claude_interrupt_deadline");
    return worker.claudeRuntimeQueryInterruptOperation.responseSchema.parse(await this.#executeControl({
      action: "interrupt", request: { queryId: this.options.sessionId,
        startupProbeUuid: this.#startupProbeUuid!, operationId: input.applicationOperationId,
        timeoutMilliseconds: Math.min(30_000, remaining) },
    }, input)).receipt ?? undefined;
  }
  async reconcileInterrupt(input: Parameters<ClaudeRuntimeSession["interrupt"]>[0]): Promise<"accepted" | "unknown"> {
    this.#assertReady();
    if (input.deadlineAt <= Date.now() || input.signal?.aborted) return "unknown";
    return worker.claudeRuntimeQueryInterruptDispositionResponseSchema.parse(await this.#executeControl({
      action: "interrupt_disposition", request: { queryId: this.options.sessionId,
        startupProbeUuid: this.#startupProbeUuid!, operationId: input.applicationOperationId },
    }, input)).outcome;
  }
  async #executeControl(command: Command, input: Parameters<ClaudeRuntimeSession["interrupt"]>[0]) {
    const attachment = this.client.current();
    // Stop never creates a carrier, native runtime or query, and never waits
    // for replay/history. Ordinary reconnect may restore this same authority.
    if (!attachment || attachment.runtimeId !== this.#runtimeIdentity ||
        attachment.lease.serviceIncarnation !== this.#serviceIncarnation || !this.#startupProbeUuid) {
      throw new Error("claude_persistent_control_unavailable");
    }
    const remaining = input.deadlineAt - Date.now();
    if (remaining <= 0 || input.signal?.aborted) throw new Error("claude_interrupt_deadline");
    return attachment.connection.execute({ ...command, runtimeId: attachment.runtimeId,
      controllerEpoch: attachment.lease.controllerEpoch } as ClaudePersistentCommand,
    { signal: input.signal, deadlineMilliseconds: Math.min(30_000, remaining) });
  }
  async setModel(model?: string) {
    this.#assertReady();
    worker.claudeRuntimeQuerySetModelOperation.responseSchema.parse(await this.#execute({ action: "set_model", request: { queryId: this.options.sessionId, model: model ?? null } }));
    this.#modelSelection = model ?? null;
  }
  async contextUsage(signal?: AbortSignal) {
    this.#assertReady();
    const attachment = this.client.current();
    // Reading the meter never launches a carrier/query or waits for replay.
    if (!attachment || attachment.runtimeId !== this.#runtimeIdentity ||
        attachment.lease.serviceIncarnation !== this.#serviceIncarnation || !this.#startupProbeUuid) {
      throw new Error("claude_context_usage_unavailable");
    }
    return worker.claudeRuntimeQueryContextUsageOperation.responseSchema.parse(await attachment.connection.execute({
      action: "context_usage", runtimeId: attachment.runtimeId, controllerEpoch: attachment.lease.controllerEpoch,
      request: { queryId: this.options.sessionId, startupProbeUuid: this.#startupProbeUuid },
    }, { signal, deadlineMilliseconds: CLAUDE_CONTEXT_USAGE_TIMEOUT_MS }));
  }
  async setEffort(effort?: Parameters<ClaudeRuntimeSession["setEffort"]>[0]) {
    this.#assertReady();
    worker.claudeRuntimeQuerySetEffortOperation.responseSchema.parse(await this.#execute({ action: "set_effort", request: { queryId: this.options.sessionId, effort: effort ?? null } }));
    this.#confirmedEffort = effort ?? null;
    this.#reopenEffort = effort ?? null;
  }
  async setPermissionMode(permissionMode: Parameters<ClaudeRuntimeSession["setPermissionMode"]>[0]) {
    this.#assertReady();
    worker.claudeRuntimeQuerySetPermissionModeOperation.responseSchema.parse(await this.#execute({ action: "set_permission_mode", request: { queryId: this.options.sessionId, permissionMode } }));
    this.#permissionSelection = permissionMode;
  }
  async #execute(command: Command) {
    if (this.archive) throw new Error("claude_archive_read_only");
    this.#assertOpen();
    const attachment = await this.client.attachment();
    await this.attach(attachment);
    this.#assertOpen();
    return this.client.execute(command, attachment);
  }
  async close(options?: { readonly reason: "evicted" }) {
    if (this.#closed) return;
    this.#closed = true;
    if (this.archive) return;
    for (const waiter of this.#sequenceWaiters) waiter.reject(new ClaudeRuntimeCompactError("claude_compact_attachment_closed", true));
    this.#evicted = options?.reason === "evicted";
    if (this.#evicted) await this.#opening?.promise.catch(() => undefined);
    for (const controller of this.#permissionControllers.values()) controller.abort();
    const attachment = this.client.current();
    try {
      if (attachment && this.#started && this.#startupProbeUuid && attachment.runtimeId === this.#runtimeIdentity) {
        await this.client.execute({ action: options?.reason === "evicted" ? "evict" : "detach", request: { sessionId: this.options.sessionId, startupProbeUuid: this.#startupProbeUuid } }, attachment);
      }
    } catch (error) {
      if (!this.#evicted) throw error;
      // A missing acknowledgement never proves host retirement. Leave its
      // retained query recoverable; main's idle presentation is already gone.
      this.client.report(error);
      console.warn("claude_idle_release_deferred", { sessionId: this.options.sessionId,
        reason: error instanceof Error ? error.message.slice(0, 240) : "unknown" });
    } finally { this.client.forget(this); }
  }
  async attachmentDisabled(error: unknown): Promise<void> {
    if (this.#closed) return;
    this.#failure(error);
    await this.close().catch(closeError => this.client.report(closeError));
  }
  observationLost(): void {
    this.#observationGeneration++;
    this.options.onObservationLost?.();
  }
  event(event: ClaudePersistentEvent, completionProvenance?: "recovered"): void {
    if (this.#closed || event.sessionId !== this.options.sessionId) return;
    if (!this.#initialization || this.#attached !== this.client.current()) {
      if (this.#earlyEvents.size >= 8192) { this.#failure(new Error("claude_persistent_initial_event_capacity_exceeded")); void this.close().catch(error => this.client.report(error)); return; }
      this.#earlyEvents.set(event.sequence, event);
      return;
    }
    if (this.#delivered.has(event.sequence) || this.#acknowledged.has(event.sequence)) { this.#observeThrough(event.sequence); void this.#ack(event.sequence).catch(error => this.client.report(error)); return; }
    if (this.#pending.has(event.sequence)) return;
    const gap = !completionProvenance && event.sequence !== this.#observedThrough + 1;
    if (gap) this.observationLost();
    const generation = this.#observationGeneration;
    this.#pending.add(event.sequence);
    if (event.payload.kind === "permission") {
      void this.#permission(event).catch(error => this.client.report(error)).finally(() => this.#pending.delete(event.sequence));
      this.#observeThrough(event.sequence);
      return;
    }
    const receivedAttachment = this.#attached;
    const receivedOwner = this.#startupProbeUuid;
    this.#delivery = this.#delivery.then(async () => {
      if (this.#closed || receivedOwner !== this.#startupProbeUuid) return;
      const payload = event.payload;
      if (payload.kind === "message") {
        const message = payload.message as SDKMessage;
        if (message.type === "system" && message.subtype === "commands_changed") this.#safeSkills = [];
        // A live event can wait behind earlier application/ACK work until
        // after its carrier was lost. Its later application is catch-up too.
        const provenance = completionProvenance ?? (receivedAttachment !== this.client.current() ? "recovered" : undefined);
        const incompleteReplyObservation = !provenance && (gap || generation !== this.#observationGeneration);
        const committed = payload.consumedTurnRootUuid || provenance || incompleteReplyObservation
          ? await this.options.onMessage(message, {
            ...(incompleteReplyObservation ? { incompleteReplyObservation: true as const } : {}),
            ...(payload.consumedTurnRootUuid ? { consumedTurnRootUuid: payload.consumedTurnRootUuid } : {}),
            ...(provenance ? { completionProvenance: provenance } : {}),
          })
          : await this.options.onMessage(message);
        // ACKs identify exact events, not a cumulative cursor. A failed main
        // accounting write retains only this original in the existing host
        // journal; later events and provider work continue normally. Existing
        // reattachment replays the unacknowledged evidence.
        if (committed === false || this.#closed || receivedOwner !== this.#startupProbeUuid) return;
      } else if (payload.kind === "failed") {
        this.#deliveryFailure = retainedQueryFailure(payload.code);
        this.#failure(this.#deliveryFailure);
      } else if (payload.kind === "permission_delivered" || payload.kind === "permission_failed") {
        const identity = { requestId: payload.requestId, toolUseID: payload.toolUseID };
        this.#settledPermissions.add(payload.requestId);
        if (this.#settledPermissions.size > 8192) this.#settledPermissions.delete(this.#settledPermissions.values().next().value!);
        this.#permissionResponses.delete(payload.requestId);
        if (payload.kind === "permission_delivered") await this.options.onPermissionResponseDelivered?.(identity);
        else await this.options.onPermissionResponseDeliveryFailed?.({ ...identity, error: new Error("claude_permission_response_not_adopted") });
        // The provider can cancel a request before main has a user decision.
        // Abort its local waiter even when there was no submitted response for
        // the delivery observer to settle.
        this.#permissionControllers.get(payload.requestId)?.abort();
      }
      this.#rememberDelivered(event.sequence);
      await this.#pipelineAck(event.sequence, receivedOwner);
    }).catch(error => {
      this.#deliveryFailure = error;
      this.#failure(error);
      void this.close().catch(error => this.client.report(error));
    }).finally(() => this.#pending.delete(event.sequence));
    this.#observeThrough(event.sequence);
  }
  async #permission(event: ClaudePersistentEvent) {
    if (event.payload.kind !== "permission") return;
    const request = event.payload.request;
    const requestId = request.options.requestId;
    if (this.#settledPermissions.has(requestId)) {
      this.#rememberDelivered(event.sequence);
      await this.#ack(event.sequence);
      return;
    }
    let response = this.#permissionResponses.get(requestId);
    if (!response) {
      const controller = new AbortController();
      this.#permissionControllers.set(requestId, controller);
      try {
        response = worker.claudeRuntimeCanUseToolResponseSchema.parse(this.options.canUseTool
          ? await this.options.canUseTool(request.toolName, request.input as Record<string, unknown>, { ...request.options, signal: controller.signal } as Parameters<CanUseTool>[2])
          : { behavior: "deny", message: "Permission request unavailable.", toolUseID: request.options.toolUseID, decisionClassification: "user_reject" });
        controller.signal.throwIfAborted();
        this.#permissionResponses.set(requestId, response);
      } catch (error) {
        if (controller.signal.aborted) {
          if (!this.#closed) {
            this.#rememberDelivered(event.sequence);
            await this.#ack(event.sequence);
          }
          return;
        }
        if (!this.#closed) {
          await this.options.onPermissionResponseDeliveryFailed?.({ requestId, toolUseID: request.options.toolUseID, error });
          this.#failure(error);
          void this.close().catch(error => this.client.report(error));
        }
        throw error;
      } finally { this.#permissionControllers.delete(requestId); }
    }
    if (this.#closed) return;
    await this.#execute({ action: "respond_permission", request: { sessionId: this.options.sessionId, requestId, toolUseID: request.options.toolUseID, response } });
    this.#rememberDelivered(event.sequence);
    await this.#ack(event.sequence);
  }
  /** Apply events strictly in order without one sidecar round trip each. ACKs
   * name exact sequences, so their completion order does not matter. */
  async #pipelineAck(sequence: number, owner: string | undefined): Promise<void> {
    await this.client.acquireAcknowledgement();
    const acknowledgement: Promise<void> = this.#ack(sequence, owner)
      .catch(error => this.client.report(error))
      .finally(() => {
        this.client.releaseAcknowledgement();
        this.#acknowledgements.delete(acknowledgement);
      });
    this.#acknowledgements.add(acknowledgement);
  }
  #rememberDelivered(sequence: number): void {
    // Pin applied events until exact ACK succeeds, even across arbitrarily many
    // later successful deliveries. The service bounds outstanding journal entries.
    this.#delivered.add(sequence);
  }
  async #ack(sequence: number, owner = this.#startupProbeUuid) {
    const attachment = this.client.current();
    if (!attachment || !owner || owner !== this.#startupProbeUuid) return;
    // A pinned owner whose maintenance read failed can still be viewed and
    // accept new prompts. The original cut remains unacknowledged for recovery.
    if (this.#archiveThrough !== undefined && sequence <= this.#archiveThrough) return;
    await this.client.execute({ action: "acknowledge", request: { sessionId: this.options.sessionId, startupProbeUuid: owner, sequence } }, attachment);
    if (this.#startupProbeUuid !== owner) return;
    this.#delivered.delete(sequence);
    this.#acknowledged.add(sequence);
    // Same-session attachments request only unacknowledged originals. Keep a
    // full journal window for duplicates already queued before an ACK succeeded.
    if (this.#acknowledged.size > 8192) this.#acknowledged.delete(this.#acknowledged.values().next().value!);
  }
  #assertOpen(): void { if (this.#closed) throw new Error("claude_persistent_session_closed"); }
  #assertReady(): void { this.#assertOpen(); if (this.archive) throw new Error("claude_archive_read_only"); if (!this.#initialization) throw new Error("claude_runtime_session_not_ready"); }
  #failure(error: unknown): void { try { this.options.onFailure?.(error); } catch (observerError) { this.client.report(observerError); } this.client.report(error); }
}

function attachmentDisabled(error: unknown): boolean {
  for (let depth = 0; error instanceof Error && depth < 8; depth++, error = error.cause) {
    if (["sidecar_intentionally_disconnected", "sidecar_automatic_connection_disabled", "sidecar_runtime_closed", "claude_remote_runtime_unsupported", "claude_persistent_retained_runtime_unavailable", "sidecar_service_absent"].includes(error.message)) return true;
  }
  return false;
}

function assertEmptyEnvironment(environment: Readonly<Record<string, string | undefined>>): void {
  if (Object.values(environment).some(value => value !== undefined)) throw new Error("claude_persistent_runtime_environment_invalid");
}
function compactInputFingerprint(input: ClaudeRuntimeCompactInput): string {
  return createHash("sha256").update(JSON.stringify([input.operationId, input.instructions ?? null])).digest("hex");
}

function retainedQueryFailure(code: string): BackendError {
  return new BackendError({
    category: "unavailable", retryable: false, crossedSubmissionBoundary: true,
    backendCode: code,
    safeMessage: "The retained Claude session has ended. Reopen the thread to start a new Claude session; review any unresolved inputs before sending again.",
  });
}
