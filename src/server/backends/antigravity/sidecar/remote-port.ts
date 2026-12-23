import { z } from "zod";
import { withAbort } from "../../../runtime/with-abort.js";
import { isSidecarRevisionChanged, type SidecarRuntimeLease, type SidecarRuntimeProvider } from "../../../sidecar/runtime-channel.js";
import { AntigravityError, type AntigravityPort, type AntigravityQuotaRequest, type AntigravityRuntimeConfiguration } from "../port.js";
import { antigravityRuntimeOperations, antigravityHostCommandSchema, antigravityHostCommandLane, antigravityQuotaOperation,
  antigravityHostResponseSchema, antigravityExecuteOperation, antigravityControlOperation,
  antigravitySetupSchema, antigravityIdentitySchema, antigravityListSchema, antigravityHistorySchema,
  antigravityAttachmentSchema, antigravityOutcomeSchema, antigravityObservationSchema,
  antigravityArchiveProbeSchema, antigravityArchiveStateSchema, antigravityRetiredArchiveSchema, antigravityInspectionSchema, antigravityRetirementSchema, antigravitySuccessSchema, type AntigravityHostCommandInput,
} from "./wire.js";
type Attachment = { readonly lease: SidecarRuntimeLease; readonly runtimeId: string; retained: boolean; released: boolean };
const runtimeSchema = z.strictObject({ runtimeId: z.string().uuid() });

/** Disposable controller proxy. Provider work belongs to the persistent service. */
export class AntigravityRemotePort implements AntigravityPort {
  #attachment?: Attachment;
  #opening?: { readonly existingOnly: boolean; readonly promise: Promise<Attachment> };
  #identity?: { readonly runtimeId: string; readonly serviceIncarnation: string };
  #closed = false;
  #serviceReplaced = false;
  readonly #handles = new Set<string>();
  readonly #lifetime = new AbortController();
  readonly #temporaryProbes = new Set<Promise<unknown>>();
  constructor(readonly input: { readonly configuration: AntigravityRuntimeConfiguration;
    readonly assertNativeOwner?: (backendInstanceId: string) => void;
    readonly confirmNativeOwner?: (id: string | null, expectedOwner?: string) => void; readonly sidecarRuntime: SidecarRuntimeProvider; readonly existingOnly?: boolean }) {}
  async #get(signal?: AbortSignal, existingOnly = false): Promise<Attachment> {
    signal?.throwIfAborted(); if (this.#closed) throw new AntigravityError("antigravity_remote_closed");
    const normal = !existingOnly && !this.input.existingOnly;
    const attachment = this.#attachment;
    if (attachment && (!attachment.retained || !normal)) return attachment;
    const opening = this.#opening ??= { existingOnly, promise: this.#open(existingOnly).then(result => {
      if (attachment) this.#release(attachment);
      return result;
    }).finally(() => { this.#opening = undefined; }) };
    const result = await (signal ? withAbort(opening.promise, signal) : opening.promise); signal?.throwIfAborted();
    // Join an in-flight recovery lookup, then acquire normal authority once.
    // This also covers the interval after #open publishes its attachment but
    // before its promise settles. A normal open may deliberately return a
    // retained lease on configuration drift; that is not another retry.
    if (opening.existingOnly && normal) return this.#get(signal, false);
    return result;
  }
  async #open(existingOnly: boolean): Promise<Attachment> {
    let retained = existingOnly || (this.input.existingOnly ?? false);
    const lease = retained ? await this.input.sidecarRuntime.acquireExisting(this.#lifetime.signal)
      : await this.input.sidecarRuntime.acquire(this.#lifetime.signal).catch(async error => {
        if (!this.#identity || !isSidecarRevisionChanged(error)) throw error;
        retained = true; return this.input.sidecarRuntime.acquire(this.#lifetime.signal, { existingOnly: true });
      });
    try {
      const runtimeId = await this.#resolveRuntime(lease, retained, this.#lifetime.signal);
      if (this.#closed) throw new AntigravityError("antigravity_remote_closed");
      if (this.#serviceReplaced) throw new AntigravityError("antigravity_runtime_incarnation_changed", "sent_outcome_unknown");
      this.#identity = { runtimeId, serviceIncarnation: lease.serviceIncarnation };
      const attachment = { lease, runtimeId, retained, released: false }; this.#attachment = attachment;
      void lease.closed.then(() => this.#discard(attachment), () => this.#discard(attachment)); return attachment;
    } catch (error) { lease.release(); throw error; }
  }
  async #resolveRuntime(lease: SidecarRuntimeLease, retained: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    lease.channel.assertReady();
    if (!antigravityRuntimeOperations.every(operation => lease.channel.supportsOperation(operation))) throw new AntigravityError("antigravity_remote_unsupported");
    if (this.#identity && lease.serviceIncarnation !== this.#identity.serviceIncarnation) {
      // A successor service starts only after its predecessor and every
      // process it launched are retired; the bound runtime ended with it.
      this.#serviceReplaced = true;
      throw new AntigravityError("antigravity_runtime_incarnation_changed", "sent_outcome_unknown");
    }
    // A fresh normal proxy must check its configured native profile even on
    // an existing-only lease. Recovery of a previously bound runtime can
    // rely on its pinned incarnation and runtime ID across configuration drift.
    let value = await call(lease, retained && (this.#identity || this.input.existingOnly)
      ? { action: "lookup_retained", backendInstanceId: this.input.configuration.backendInstanceId }
      : { action: "lookup", configuration: this.input.configuration }, this.#lifetime.signal);
    signal.throwIfAborted();
    if (value === null && !this.#identity && !retained) {
      this.input.assertNativeOwner?.(this.input.configuration.backendInstanceId);
      value = await call(lease, { action: "ensure", configuration: this.input.configuration }, this.#lifetime.signal);
    }
    if (value === null) throw new AntigravityError("antigravity_retained_runtime_missing");
    const { runtimeId } = runtimeSchema.parse(value);
    if (this.#identity && runtimeId !== this.#identity.runtimeId) throw new AntigravityError("antigravity_runtime_incarnation_changed", "sent_outcome_unknown");
    if (this.#closed) throw new AntigravityError("antigravity_remote_closed");
    this.input.confirmNativeOwner?.(this.input.configuration.backendInstanceId);
    return runtimeId;
  }
  #release(attachment: Attachment) { if (!attachment.released) { attachment.released = true; attachment.lease.release(); } }
  #discard(attachment: Attachment) { if (this.#attachment === attachment) this.#attachment = undefined; this.#release(attachment); }
  async #invoke(action: string, input: unknown, signal?: AbortSignal, existingOnly = false): Promise<unknown> {
    const attachment = await this.#get(signal, existingOnly);
    return call(attachment.lease, { action, runtimeId: attachment.runtimeId, input } as AntigravityHostCommandInput, signal);
  }
  async readAccountUsage(input: AntigravityQuotaRequest, signal: AbortSignal) {
    if (this.#closed || this.input.existingOnly) return null;
    signal.throwIfAborted();
    const attachment = this.#attachment;
    if (!attachment || attachment.retained) {
      if (input.scope !== "profile") return null;
      // Only an explicit probe can acquire a temporary, normal lease. Never
      // replace a retained attachment or bind future work to the probe's host.
      const probe = this.#probeProfile(input, AbortSignal.any([signal, this.#lifetime.signal]))
        .finally(() => this.#temporaryProbes.delete(probe));
      this.#temporaryProbes.add(probe);
      return withAbort(probe, signal);
    }
    if (!attachment.lease.channel.supportsOperation(antigravityQuotaOperation)) return null;
    const result = await withAbort(this.#quota(attachment.lease, attachment.runtimeId, input), signal);
    return this.#attachment === attachment ? result : null;
  }
  async #probeProfile(input: AntigravityQuotaRequest, signal: AbortSignal) {
    const lease = await this.input.sidecarRuntime.acquire(signal);
    try {
      if (!lease.channel.supportsOperation(antigravityQuotaOperation)) return null;
      const runtimeId = await this.#resolveRuntime(lease, false, signal);
      signal.throwIfAborted();
      const result = await this.#quota(lease, runtimeId, input);
      signal.throwIfAborted();
      return result;
    } finally { lease.release(); }
  }
  #quota(lease: SidecarRuntimeLease, runtimeId: string, input: AntigravityQuotaRequest) {
    // Drain the bounded RPC on this carrier. Cancelling a partial frame would disconnect unrelated conversations.
    return lease.channel.call(antigravityQuotaOperation, {
      controllerEpoch: lease.controllerEpoch, serviceIncarnation: lease.serviceIncarnation, runtimeId,
      scope: input.scope, handles: [...input.handles], observationId: input.observationId,
    });
  }
  async catalog(input: Parameters<AntigravityPort["catalog"]>[0], signal?: AbortSignal) { return antigravitySetupSchema.parse(await this.#invoke("catalog", input, signal)); }
  async connect(signal?: AbortSignal) { return z.strictObject({ runtimeId: z.string().uuid(), version: z.string().min(1).max(128) }).parse(await this.#invoke("connect", {}, signal)); }
  async create(input: Parameters<AntigravityPort["create"]>[0], signal?: AbortSignal) {
    return antigravityIdentitySchema.parse(await this.#invoke("create", { ...input, skipToolPermissions: input.skipToolPermissions === true }, signal));
  }
  async acknowledgeCreation(input: Parameters<AntigravityPort["acknowledgeCreation"]>[0], signal?: AbortSignal) { antigravitySuccessSchema.parse(await this.#invoke("acknowledge_creation", input, signal, true)); }
  async listSessions(input: Parameters<AntigravityPort["listSessions"]>[0], signal?: AbortSignal) { return antigravityListSchema.parse(await this.#invoke("list", input, signal)); }
  async readHistory(input: Parameters<AntigravityPort["readHistory"]>[0], signal?: AbortSignal) {
    const history = antigravityHistorySchema.nullable().parse(await this.#invoke("history", input, signal));
    if (history === null && input.knownRevision === undefined) throw new AntigravityError("antigravity_history_revision_unproven", "sent_outcome_unknown");
    return history;
  }
  async attach(input: Parameters<AntigravityPort["attach"]>[0], signal?: AbortSignal) {
    const result = antigravityAttachmentSchema.parse(await this.#invoke("attach", { ...input, skipToolPermissions: input.skipToolPermissions === true }, signal));
    this.#handles.add(result.handleId); return result;
  }
  async probeArchiveOwner(input: Parameters<AntigravityPort["probeArchiveOwner"]>[0], signal?: AbortSignal) {
    try { return antigravityArchiveProbeSchema.nullable().parse(await this.#invoke("probe_archive_owner", input, signal, true)); }
    catch (error) { if (error instanceof AntigravityError && error.code === "antigravity_retained_runtime_missing") return null; throw error; }
  }
  async releaseArchiveClaim(input: Parameters<AntigravityPort["releaseArchiveClaim"]>[0], signal?: AbortSignal) {
    antigravitySuccessSchema.parse(await this.#invoke("release_archive_claim", input, signal, true));
  }
  async readRetiredArchive(input: Parameters<AntigravityPort["readRetiredArchive"]>[0], signal?: AbortSignal) {
    return antigravityRetiredArchiveSchema.nullable().parse(await this.#invoke("read_retired_archive", input, signal, true));
  }
  async confirmArchiveCut(input: Parameters<AntigravityPort["confirmArchiveCut"]>[0], signal?: AbortSignal) {
    return z.boolean().parse(await this.#invoke("confirm_archive_cut", input, signal, true));
  }
  async readArchiveState(input: Parameters<AntigravityPort["readArchiveState"]>[0], signal?: AbortSignal) {
    return antigravityArchiveStateSchema.parse(await this.#invoke("read_archive_state", input, signal, true));
  }
  async attachExisting(input: Parameters<AntigravityPort["attachExisting"]>[0], signal?: AbortSignal) {
    try { const result = antigravityAttachmentSchema.nullable().parse(await this.#invoke("attach_existing", input, signal, true)); if (result && !input.expected) this.#handles.add(result.handleId); return result; }
    catch (error) { if (error instanceof AntigravityError && error.code === "antigravity_retained_runtime_missing") return null; throw error; }
  }
  async request(input: Parameters<AntigravityPort["request"]>[0], signal?: AbortSignal) {
    // Reject/cancel may drain retained work. A selected permission option can
    // grant execution and must reacquire normal, configuration-checked authority.
    const retained = input.command.type === "cancel" || input.command.type === "permission" && input.command.response.outcome.outcome === "cancelled";
    return antigravityOutcomeSchema.parse(await this.#invoke("request", input, signal, retained));
  }
  async outcome(input: Parameters<AntigravityPort["outcome"]>[0], signal?: AbortSignal) { return antigravityOutcomeSchema.parse(await this.#invoke("outcome", input, signal, true)); }
  async acknowledgeOperation(input: Parameters<AntigravityPort["acknowledgeOperation"]>[0], signal?: AbortSignal) { antigravitySuccessSchema.parse(await this.#invoke("acknowledge_operation", input, signal, true)); }
  async observe(input: Parameters<AntigravityPort["observe"]>[0], signal?: AbortSignal) { return antigravityObservationSchema.parse(await this.#invoke("observe", input, signal, true)); }
  async acknowledge(input: Parameters<AntigravityPort["acknowledge"]>[0], signal?: AbortSignal) { antigravitySuccessSchema.parse(await this.#invoke("acknowledge", input, signal, true)); }
  get serviceReplaced(): boolean { return this.#serviceReplaced; }
  get boundServiceIncarnation(): string | undefined { return this.#identity?.serviceIncarnation; }
  confirmServiceRetired(incarnation: string): void {
    if (this.#identity?.serviceIncarnation !== incarnation) return;
    this.#serviceReplaced = true;
    if (this.#attachment) this.#discard(this.#attachment);
  }
  async release(input: Parameters<AntigravityPort["release"]>[0], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const identity = this.#identity;
    if (!identity) throw new AntigravityError("antigravity_runtime_not_attached");
    const owned = this.#handles.has(input.handleId);
    if (this.#serviceReplaced) {
      if (!owned) throw new AntigravityError("antigravity_runtime_incarnation_changed", "sent_outcome_unknown");
      return;
    }
    if (this.#closed) { if (!owned) throw new AntigravityError("antigravity_session_unknown", "sent_outcome_unknown"); return; }
    // Stop may already have removed the runtime. Only release by the pinned
    // runtime and handle IDs can consult the original service's retirement record.
    const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
    const attachment = this.#attachment;
    const lease = attachment?.lease ?? await this.input.sidecarRuntime.acquireExisting(combined);
    try {
      combined.throwIfAborted();
      lease.channel.assertReady();
      if (lease.serviceIncarnation !== identity.serviceIncarnation) this.#serviceReplaced = true;
      if (this.#serviceReplaced) {
        if (!owned) throw new AntigravityError("antigravity_runtime_incarnation_changed", "sent_outcome_unknown");
        return;
      }
      if (!owned) throw new AntigravityError("antigravity_session_unknown", "sent_outcome_unknown");
      if (!lease.channel.supportsOperation(antigravityControlOperation)) throw new AntigravityError("antigravity_remote_unsupported");
      antigravitySuccessSchema.parse(await call(lease, { action: "release", input, runtimeId: identity.runtimeId }, combined));
    } finally { if (!attachment) lease.release(); }
  }
  async retireSession(input: Parameters<AntigravityPort["retireSession"]>[0], signal?: AbortSignal) {
    try { return antigravityRetirementSchema.parse(await this.#invoke("retire_session", input, signal, true)); }
    catch (error) { if (error instanceof AntigravityError && error.code === "antigravity_retained_runtime_missing") return "absent" as const; throw error; }
  }
  async inspect(signal?: AbortSignal) { return antigravityInspectionSchema.parse(await this.#invoke("inspect", {}, signal, true)); }
  async stop(input: Parameters<AntigravityPort["stop"]>[0], signal?: AbortSignal) { antigravitySuccessSchema.parse(await this.#invoke("stop", input, signal, true)); this.input.confirmNativeOwner?.(null, this.input.configuration.backendInstanceId); }
  async close() {
    if (this.#closed) return; this.#closed = true; this.#lifetime.abort();
    if (this.#attachment) this.#discard(this.#attachment);
    await Promise.allSettled([this.#opening?.promise, ...this.#temporaryProbes]);
  }
}
/** Inspect an exact migrated candidate even when its saved launch definition is gone. */
export async function inspectRetainedAntigravityOwner(lease: SidecarRuntimeLease, backendInstanceId: string, signal: AbortSignal): Promise<boolean> {
  lease.channel.assertReady();
  if (!lease.channel.supportsOperation(antigravityControlOperation)) throw new AntigravityError("antigravity_remote_unsupported");
  const retained = await call(lease, { action: "lookup_retained", backendInstanceId }, signal);
  if (retained === null) return false;
  runtimeSchema.parse(retained);
  return true;
}
async function call(lease: SidecarRuntimeLease, input: AntigravityHostCommandInput, signal?: AbortSignal): Promise<unknown> {
  let crossed = false;
  try {
    const command = antigravityHostCommandSchema.parse({ ...input, controllerEpoch: lease.controllerEpoch, serviceIncarnation: lease.serviceIncarnation });
    const body = await lease.channel.encodeBody(command, `antigravity_runtime/${command.action}`); signal?.throwIfAborted(); crossed = true;
    const invoke = async (wireSignal?: AbortSignal) => {
      const encoded = await lease.channel.call(antigravityHostCommandLane(command) === "control" ? antigravityControlOperation : antigravityExecuteOperation,
        body, wireSignal ? { signal: wireSignal } : undefined);
      return antigravityHostResponseSchema.parse(await lease.channel.decodeBody(encoded));
    };
    // Observation cancellation ends the caller wait after the admitted bounded
    // exchange drains; aborting an in-flight write would destroy a shared carrier.
    const observation = ["lookup_retained", "probe_archive_owner", "read_archive_state", "read_retired_archive", "observe", "outcome", "acknowledge", "acknowledge_operation", "inspect"].includes(command.action);
    const response = observation && signal ? await drainObservation(signal, invoke) : await invoke(signal);
    if (response.status === "failed") throw new AntigravityError(response.failure.code, response.failure.delivery);
    return response.value;
  } catch (error) {
    if (error instanceof AntigravityError) throw error;
    const delivery = (error as { delivery?: unknown } | null)?.delivery;
    throw new AntigravityError("antigravity_sidecar_unavailable", !crossed || delivery === "not_sent" ? "not_sent" : "sent_outcome_unknown", { cause: error });
  }
}
async function drainObservation<T>(signal: AbortSignal, invoke: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted(); const wire = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectDeadline!: (reason: unknown) => void;
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  const abort = () => { timer ??= setTimeout(() => { wire.abort(signal.reason); rejectDeadline(new AntigravityError("antigravity_observation_cancelled", "sent_outcome_unknown")); }, 5000); };
  signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
  try { const result = await Promise.race([invoke(wire.signal), deadline]); signal.throwIfAborted(); return result; }
  finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}
