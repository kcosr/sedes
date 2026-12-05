import { threadPayloadTooLarge } from "../domain/errors.js";
import { isDeepStrictEqual } from "node:util";
import type { SseResponseWriter } from "./sse-response-writer.js";
import type { Request } from "express";
import { ZodError } from "zod";
import {
  threadLoadErrorSchema,
  type ThreadLoadError,
} from "../../shared/protocol/api.js";
import {
  threadEventEnvelopeSchema,
  type ActivityDetailMode,
  type ThreadEventEnvelope,
  type ThreadCheckpoint,
} from "../../shared/protocol/conversation.js";
import {
  threadCheckpointFrame,
  threadEventFrame,
  type ThreadFrame,
} from "./thread-event-frames.js";
import {
  threadLoadServerDiagnosticSchema,
  threadHandshakeServerDiagnosticSchema,
  threadReplayServerDiagnosticSchema,
  type ThreadLoadServerDiagnostic,
  type ThreadReplayServerDiagnostic,
} from "../../shared/protocol/diagnostics.js";
import { THREAD_SSE_SMALL_REPLAY_BYTES, type ThreadEventHub } from "./thread-event-hub.js";
import { ApiError, projectApiError } from "../http/errors.js";
import { assertBoundedSseFrame, assertBoundedSseFrameBytes } from "./sse-frame.js";

export interface ThreadSnapshotCapture {
  /**
   * Publishes a complete replacement through the owning serialization
   * boundary and returns that exact hub envelope.
   */
  publishAuthoritativeReplacement(): Promise<ThreadEventEnvelope>;
}

export interface ThreadEventStreamOptions {
  readonly requestId?: string;
  readonly threadId?: string;
  readonly activityDetail?: ActivityDetailMode;
  readonly explicitReplayCursor?: string;
  readonly pendingEventLimit?: number;
  readonly pendingByteLimit?: number;
  readonly drainTimeoutMilliseconds?: number;
  readonly heartbeatMilliseconds?: number;
  readonly loadDiagnostics?: {
    readonly requestStartedAt: number;
    readonly routeSetupMilliseconds: number;
    readonly runtimeAcquireMilliseconds: number;
  };
}

export const DEFAULT_THREAD_SSE_PENDING_EVENT_LIMIT = 2_048;
export const DEFAULT_THREAD_SSE_PENDING_BYTE_LIMIT = 16 * 1_024 * 1_024;
export const DEFAULT_THREAD_SSE_DRAIN_TIMEOUT_MILLISECONDS = 30_000;
const DEFAULT_HEARTBEAT_MILLISECONDS = 20_000;
const LIVE_FRAME = "event: thread-live\ndata: {}\n\n";

type SnapshotHandshake = ThreadLoadServerDiagnostic["handshake"];

function roundedMilliseconds(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(86_400_000, Math.max(0, value)) * 10) / 10;
}

/** Enforces the transport limit for one subscriber; the hub never rejects a large event. */
function boundedFrame(encoded: ThreadFrame): ThreadFrame {
  assertBoundedSseFrameBytes(encoded.bytes);
  return encoded;
}

function encodeLoadDiagnostic(diagnostic: ThreadLoadServerDiagnostic): string {
  return assertBoundedSseFrame(
    [
      "event: thread-load-diagnostic",
      `data: ${JSON.stringify(threadLoadServerDiagnosticSchema.parse(diagnostic))}`,
      "",
      "",
    ].join("\n"),
  );
}

function encodeLoadError(error: ThreadLoadError): string {
  return assertBoundedSseFrame(
    [
      "event: thread-load-error",
      `data: ${JSON.stringify(threadLoadErrorSchema.parse(error))}`,
      "",
      "",
    ].join("\n"),
  );
}

/**
 * Completes one pre-live thread stream attempt with a bounded classified
 * error. Native EventSource cannot inspect a non-2xx JSON response, so every
 * server-declared bootstrap failure crosses this SSE control boundary.
 */
export function serveThreadLoadError(
  writer: SseResponseWriter,
  error: unknown,
  requestId = "unavailable",
): void {
  if (writer.destroyed || writer.writableEnded) return;
  const projected = projectApiError(error);
  const frame = encodeLoadError({
    format: "sedes-thread-load-error-v1",
    requestId,
    error: projected.body.error,
  });
  try {
    writer.start();
    writer.write(frame);
  } finally {
    writer.end();
  }
}

function classifyThreadStreamLoadError(error: unknown): unknown {
  if (error instanceof ZodError) {
    return new ApiError(
      409,
      "backend_incompatible_protocol",
      "The backend returned incomplete or invalid thread history.",
      false,
    );
  }
  if (
    error instanceof Error &&
    error.message === "sse_event_frame_byte_limit_exceeded"
  ) {
    return threadPayloadTooLarge();
  }
  return error;
}

function encodeReplayDiagnostic(
  diagnostic: ThreadReplayServerDiagnostic,
): string {
  return assertBoundedSseFrame(
    [
      "event: thread-replay-diagnostic",
      `data: ${JSON.stringify(threadReplayServerDiagnosticSchema.parse(diagnostic))}`,
      "",
      "",
    ].join("\n"),
  );
}

function writeOptionalFrame(writer: SseResponseWriter, frame: string): void {
  const frameBytes = Buffer.byteLength(frame, "utf8");
  const bufferedBytes = writer.writableLength;
  const highWaterMark = writer.writableHighWaterMark;
  if (
    Number.isFinite(bufferedBytes) &&
    Number.isFinite(highWaterMark) &&
    bufferedBytes + frameBytes >= highWaterMark
  ) {
    return;
  }
  try {
    writer.write(frame);
  } catch {
    // Optional observability cannot close a valid authoritative stream.
  }
}

function sequenceOf(
  hub: ThreadEventHub,
  envelope: Pick<ThreadEventEnvelope, "eventId">,
): number {
  const sequence = hub.sequenceOf(envelope.eventId);
  if (sequence === undefined) {
    throw new Error("thread_event_envelope_transport_invalid");
  }
  return sequence;
}

function assertPositiveLimit(value: number, code: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(code);
}

/**
 * Serves the end-state normalized thread stream.
 *
 * Attachments use a point-in-time checkpoint of already-published hub state,
 * followed only by newer events. A small retained suffix remains cheaper to
 * replay. Checkpoints neither publish replacements nor disturb other viewers.
 * Only an empty hub requires the source to establish an initial projection.
 */
export async function serveThreadEventStream(
  request: Request,
  writer: SseResponseWriter,
  hub: ThreadEventHub,
  source: ThreadSnapshotCapture,
  options: ThreadEventStreamOptions = {},
): Promise<void> {
  const activityDetail = options.activityDetail ?? "full";
  // Hub envelopes and checkpoints are validated once at the hub and shared
  // by every subscriber, which also share their encoded frames.
  const encode = (envelope: ThreadEventEnvelope): ThreadFrame =>
    boundedFrame(threadEventFrame(envelope, activityDetail));
  const checkpointEncodeMilliseconds = new WeakMap<ThreadCheckpoint, number>();
  const encodeCurrent = (checkpoint: ThreadCheckpoint) => {
    const startedAt = performance.now();
    const encoded = boundedFrame(threadCheckpointFrame(checkpoint, activityDetail));
    let encodeMilliseconds = checkpointEncodeMilliseconds.get(checkpoint);
    if (encodeMilliseconds === undefined) {
      encodeMilliseconds = performance.now() - startedAt;
      checkpointEncodeMilliseconds.set(checkpoint, encodeMilliseconds);
    }
    return { ...encoded, encodeMilliseconds };
  };
  const pendingEventLimit =
    options.pendingEventLimit ?? DEFAULT_THREAD_SSE_PENDING_EVENT_LIMIT;
  const pendingByteLimit =
    options.pendingByteLimit ?? DEFAULT_THREAD_SSE_PENDING_BYTE_LIMIT;
  const drainTimeoutMilliseconds =
    options.drainTimeoutMilliseconds ??
    DEFAULT_THREAD_SSE_DRAIN_TIMEOUT_MILLISECONDS;
  const heartbeatMilliseconds =
    options.heartbeatMilliseconds ?? DEFAULT_HEARTBEAT_MILLISECONDS;
  assertPositiveLimit(pendingEventLimit, "thread_sse_event_limit_invalid");
  assertPositiveLimit(pendingByteLimit, "thread_sse_byte_limit_invalid");
  assertPositiveLimit(
    drainTimeoutMilliseconds,
    "thread_sse_drain_timeout_invalid",
  );
  assertPositiveLimit(
    heartbeatMilliseconds,
    "thread_sse_heartbeat_interval_invalid",
  );

  writer.start();
  if (options.loadDiagnostics) {
    try {
      const requestId =
        threadHandshakeServerDiagnosticSchema.shape.requestId.safeParse(
          options.requestId ?? null,
        );
      const diagnostic = threadHandshakeServerDiagnosticSchema.parse({
        format: "sedes-thread-handshake-server-v1",
        requestId: requestId.success ? requestId.data : null,
        routeSetupMilliseconds: roundedMilliseconds(
          options.loadDiagnostics.routeSetupMilliseconds,
        ),
        runtimeAcquireMilliseconds: roundedMilliseconds(
          options.loadDiagnostics.runtimeAcquireMilliseconds,
        ),
        requestToHeadersMilliseconds: roundedMilliseconds(
          performance.now() - options.loadDiagnostics.requestStartedAt,
        ),
      });
      writeOptionalFrame(
        writer,
        assertBoundedSseFrame(
          `event: thread-handshake-diagnostic\ndata: ${JSON.stringify(diagnostic)}\n\n`,
        ),
      );
      if (process.env.SEDES_DEBUG_DELIVERY) {
        console.error(
          `[delivery-thread-handshake] ${JSON.stringify(diagnostic)}`,
        );
      }
    } catch {
      // Optional diagnostics must not change stream delivery or recovery.
    }
  }

  // TEMPORARY DIAGNOSTIC (SEDES_DEBUG_DELIVERY): stream lifecycle.
  const streamStartedAt = Date.now();
  const debugStream = process.env.SEDES_DEBUG_DELIVERY
    ? (detail: string) =>
        console.error(
          `[delivery-stream] thread=${options.threadId ?? "unknown"} ${detail}`,
        )
    : undefined;

  type PendingEnvelope = {
    readonly envelope: ThreadEventEnvelope;
    readonly encoded: ThreadFrame;
  };
  let pending: PendingEnvelope[] = [];
  let pendingBytes = 0;
  let overflowed = false;
  let live = false;
  let lastSnapshotFrameBytes = 0;
  let lastSnapshotHandshake: SnapshotHandshake | undefined;
  let closed = false;
  let waitingForDrain = false;
  let drainTimer: NodeJS.Timeout | undefined;
  let finishInitialDrain: ((drained: boolean) => void) | undefined;
  let flushIndex = 0;
  let drainIndex = 0;
  let recoveringOverflow = false;
  let summaryRecoveryRequired = false;
  let recoverSummaries: (() => Promise<boolean>) | undefined;
  let removeInvalidationListener: (() => void) | undefined;
  let overflowCheckpointAttempted = false;
  let recoverPendingOverflow: (() => Promise<boolean>) | undefined;
  const recoverySnapshots = new Map<string, ThreadEventEnvelope>();
  let subscription: ReturnType<ThreadEventHub["subscribe"]> | undefined;
  let heartbeat!: NodeJS.Timeout;

  const clearDrainTimer = (): void => {
    if (!drainTimer) return;
    clearTimeout(drainTimer);
    drainTimer = undefined;
  };

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    request.removeListener("close", onClientClose);
    writer.removeListener("close", onClientClose);
    clearDrainTimer();
    finishInitialDrain?.(false);
    writer.removeDrainListener(flushAfterDrain);
    removeInvalidationListener?.();
    subscription?.close();
  };

  const pendingCount = (): number => (live ? pending.length : pending.length - drainIndex);
  const compactDrainPending = (): void => {
    if (drainIndex >= pending.length) {
      pending = [];
      pendingBytes = 0;
      drainIndex = 0;
    } else if (drainIndex > 64 && drainIndex * 2 >= pending.length) {
      pending = pending.slice(drainIndex);
      drainIndex = 0;
    }
  };

  const logClose = (reason: string): void => {
    debugStream?.(
      `close reason=${reason} live=${live ? 1 : 0} pendingEvents=${pendingCount()} pendingBytes=${pendingBytes}`,
    );
  };

  const onClientClose = (): void => {
    if (!closed) logClose("client_closed");
    cleanup();
  };
  writer.once("close", onClientClose);
  request.once("close", onClientClose);

  const close = (reason: string): void => {
    if (closed) return;
    logClose(reason);
    cleanup();
    writer.destroy();
  };

  const armDrain = (): void => {
    if (closed || waitingForDrain) return;
    debugStream?.(
      `drain_wait pendingEvents=${pendingCount()} pendingBytes=${pendingBytes}`,
    );
    waitingForDrain = true;
    writer.onceDrain(flushAfterDrain);
    drainTimer = setTimeout(
      () => close("drain_timeout"),
      drainTimeoutMilliseconds,
    );
    drainTimer.unref();
  };

  const write = (encoded: ThreadFrame): boolean => {
    if (closed) return false;
    return writer.write(encoded.frame);
  };

  // A complete replacement is independently bounded by the normalized
  // snapshot and full SSE-frame limits. It may exceed the much smaller
  // incremental buffer, so only incrementals queued behind it count against
  // `pendingByteLimit`; at most one replacement is retained.
  const pendingIncrementalBytes = ({ envelope, encoded }: PendingEnvelope): number =>
    envelope.event.type === "snapshot" ? 0 : encoded.bytes;

  const resetPendingAtReplacement = (envelope: ThreadEventEnvelope): void => {
    // Encoding enforces the frame bound before the replacement is retained.
    const encoded = encode(envelope);
    pending = [{ envelope, encoded }];
    pendingBytes = 0;
    // A replacement supersedes the entire pending array. The prior flush/drain
    // indices belong to that discarded array and must never skip the new
    // authoritative anchor after backpressure drains.
    flushIndex = 0;
    drainIndex = 0;
    overflowed = pending.length > pendingEventLimit;
  };

  const queue = (envelope: ThreadEventEnvelope): void => {
    if (envelope.event.type === "snapshot") {
      // A replacement is authoritative over everything before it, including
      // any events already discarded by an overflow.
      resetPendingAtReplacement(envelope);
      return;
    }
    if (overflowed) return;
    const encoded = encode(envelope);
    const bytes = encoded.bytes;
    if (
      pendingCount() + 1 > pendingEventLimit ||
      pendingBytes + bytes > pendingByteLimit
    ) {
      overflowed = true;
      debugStream?.(
        `overflow pendingEvents=${pendingCount()} pendingBytes=${pendingBytes}`,
      );
      return;
    }
    pending.push({ envelope, encoded });
    pendingBytes += bytes;
  };

  function flushAfterDrain(): void {
    if (closed) return;
    waitingForDrain = false;
    clearDrainTimer();
    if (summaryRecoveryRequired) {
      live = false;
      void recoverSummaries?.().catch(() => close("summary_recovery_error"));
      return;
    }
    if (overflowed) {
      live = false;
      void recoverPendingOverflow?.().catch(() =>
        close("overflow_recovery_error"),
      );
      return;
    }
    while (flushIndex < pending.length) {
      const { encoded } = pending[flushIndex]!;
      flushIndex += 1;
      if (!write(encoded)) {
        armDrain();
        return;
      }
    }
    pending = [];
    pendingBytes = 0;
    flushIndex = 0;
  }

  const waitForInitialDrain = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (closed) {
        resolve(false);
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const onDrain = (): void => finish(true);
      const finish = (drained: boolean): void => {
        if (finishInitialDrain !== finish) return;
        finishInitialDrain = undefined;
        writer.removeDrainListener(onDrain);
        if (timer) clearTimeout(timer);
        resolve(drained);
      };
      finishInitialDrain = finish;
      writer.onceDrain(onDrain);
      timer = setTimeout(() => {
        finish(false);
        close("initial_drain_timeout");
      }, drainTimeoutMilliseconds);
      timer.unref();
    });

  const writeInitial = async (
    envelope: ThreadEventEnvelope | ThreadCheckpoint,
    handshake: SnapshotHandshake = "queued_replacement",
    snapshotCaptureMilliseconds = 0,
    encodedEnvelope?: ThreadFrame,
  ): Promise<boolean> => {
    const encodeStartedAt = performance.now();
    const encodedCheckpoint =
      "event" in envelope ? undefined : encodeCurrent(envelope);
    const resolvedFrame =
      encodedCheckpoint ??
      encodedEnvelope ??
      encode(envelope as ThreadEventEnvelope);
    const frame = resolvedFrame.frame;
    const frameBytes = resolvedFrame.bytes;
    const snapshot =
      "event" in envelope
        ? envelope.event.type === "snapshot"
          ? envelope.event.snapshot
          : undefined
        : envelope.snapshot;
    if (snapshot) {
      lastSnapshotFrameBytes = frameBytes;
      lastSnapshotHandshake = handshake;
    }
    // Adaptive selection may have encoded this checkpoint before writeInitial.
    // Attribute the actual encoding work, not just the later cache lookup.
    const snapshotEncodeMilliseconds =
      encodedCheckpoint?.encodeMilliseconds ??
      performance.now() - encodeStartedAt;
    const writeStartedAt = performance.now();
    const snapshotWritten =
      writer.write(frame, frameBytes) || (await waitForInitialDrain());
    const snapshotWriteMilliseconds = performance.now() - writeStartedAt;
    if (!snapshotWritten || !snapshot) {
      return snapshotWritten;
    }
    const loadDiagnostics = options.loadDiagnostics;
    if (!loadDiagnostics) return true;
    let diagnosticFrame: string;
    try {
      const summaryStartedAt = performance.now();
      const itemCount = Object.keys(snapshot.itemsById).length;
      const largestTurnItemCount = snapshot.orderedTurnIds.reduce(
        (largest, turnId) =>
          Math.max(
            largest,
            snapshot.turnsById[turnId]?.orderedItemIds.length ?? 0,
          ),
        0,
      );
      const snapshotSummaryMilliseconds = performance.now() - summaryStartedAt;
      const diagnostic = threadLoadServerDiagnosticSchema.parse({
        format: "sedes-thread-load-server-v1",
        handshake,
        routeSetupMilliseconds: roundedMilliseconds(
          loadDiagnostics.routeSetupMilliseconds,
        ),
        runtimeAcquireMilliseconds: roundedMilliseconds(
          loadDiagnostics.runtimeAcquireMilliseconds,
        ),
        requestToSnapshotWriteMilliseconds: roundedMilliseconds(
          performance.now() - loadDiagnostics.requestStartedAt,
        ),
        snapshotCaptureMilliseconds: roundedMilliseconds(
          snapshotCaptureMilliseconds,
        ),
        snapshotEncodeMilliseconds: roundedMilliseconds(
          snapshotEncodeMilliseconds,
        ),
        snapshotSummaryMilliseconds: roundedMilliseconds(
          snapshotSummaryMilliseconds,
        ),
        snapshotWriteMilliseconds: roundedMilliseconds(
          snapshotWriteMilliseconds,
        ),
        snapshotFrameBytes: frameBytes,
        turnCount: snapshot.orderedTurnIds.length,
        itemCount,
        largestTurnItemCount,
      });
      diagnosticFrame = encodeLoadDiagnostic(diagnostic);
    } catch {
      // Optional observability must never invalidate an otherwise valid
      // authoritative stream.
      return true;
    }
    writeOptionalFrame(writer, diagnosticFrame);
    return true;
  };

  const headerReplayCursor = request.header("Last-Event-ID");
  const replayCursor =
    headerReplayCursor !== undefined
      ? headerReplayCursor
      : options.explicitReplayCursor;
  const replayCursorSource =
    headerReplayCursor !== undefined
      ? ("last_event_id" as const)
      : options.explicitReplayCursor !== undefined
        ? ("explicit_query" as const)
        : undefined;
  const canReplay = replayCursor !== undefined && hub.canReplay(replayCursor);
  let replayDiagnosticOutcome:
    ThreadReplayServerDiagnostic["outcome"] | undefined = replayCursorSource
    ? canReplay
      ? "caught_up"
      : "snapshot_fallback"
    : undefined;
  let replayedEventCount = 0;
  let replayDiagnosticWritten = false;
  const writeReplayDiagnostic = (): void => {
    if (
      replayDiagnosticWritten ||
      !options.loadDiagnostics ||
      !replayCursorSource ||
      !replayDiagnosticOutcome
    ) {
      return;
    }
    replayDiagnosticWritten = true;
    try {
      writeOptionalFrame(
        writer,
        encodeReplayDiagnostic({
          format: "sedes-thread-replay-server-v1",
          cursorSource: replayCursorSource,
          outcome: replayDiagnosticOutcome,
          replayedEventCount,
        }),
      );
    } catch {
      // Optional observability cannot close a valid authoritative stream.
    }
  };
  const receive = (envelope: ThreadEventEnvelope): void => {
    if (closed) return;
    try {
      if (recoveringOverflow && envelope.event.type === "snapshot") {
        recoverySnapshots.set(envelope.eventId, envelope);
      }
      if (!live || waitingForDrain) {
        queue(envelope);
        return;
      }
      if (!write(encode(envelope))) {
        pending = [];
        pendingBytes = 0;
        flushIndex = 0;
        armDrain();
      }
    } catch (error) {
      close(
        error instanceof Error &&
          error.message === "sse_event_frame_byte_limit_exceeded"
          ? "frame_byte_limit_exceeded"
          : "stream_error",
      );
    }
  };
  let initialCheckpoint: ThreadCheckpoint | undefined;
  let initialCheckpointCaptureMilliseconds = 0;
  const captureInitialCheckpoint = (): ThreadCheckpoint | undefined => {
    const startedAt = performance.now();
    const checkpoint = hub.currentCheckpoint();
    initialCheckpointCaptureMilliseconds += performance.now() - startedAt;
    return checkpoint;
  };
  let useReplay = canReplay;
  let preencodedReplayFrames: Map<ThreadEventEnvelope, ThreadFrame> | undefined;
  try {
    let candidate: ThreadCheckpoint | undefined;
    const replayBytes = hub.replayBytesAfter(replayCursor);
    if (
      canReplay &&
      replayBytes !== undefined &&
      replayBytes > THREAD_SSE_SMALL_REPLAY_BYTES
    ) {
      candidate = captureInitialCheckpoint();
      if (candidate) {
        const checkpointBytes = encodeCurrent(candidate).bytes;
        if (activityDetail === "full") {
          // Full replay bytes are already tracked exactly at publish time.
          useReplay = replayBytes <= checkpointBytes;
        } else {
          // Raw tool/reasoning updates can shrink substantially in summary mode.
          // Stop costing as soon as the actual projected suffix exceeds a checkpoint,
          // and reuse the encoded frames if replay wins so each event serializes once.
          const cachedFrames = new Map<ThreadEventEnvelope, ThreadFrame>();
          useReplay =
            hub.replayCostExceeds(replayCursor!, checkpointBytes, (event) => {
              const encoded = encode(event);
              cachedFrames.set(event, encoded);
              return encoded.bytes;
            }) !== true;
          if (useReplay) preencodedReplayFrames = cachedFrames;
        }
      }
    }
    if (useReplay) {
      subscription = hub.subscribe(receive, replayCursor);
      replayedEventCount = subscription.replay.length;
      replayDiagnosticOutcome =
        replayedEventCount === 0 ? "caught_up" : "replayed";
    } else {
      // Measure capture separately from subscriber callbacks. No asynchronous
      // work intervenes, so the atomic subscription reuses this cached capture.
      if (!candidate) captureInitialCheckpoint();
      const initial = hub.subscribeFromCurrentSnapshot(receive);
      subscription = initial;
      initialCheckpoint = initial.checkpoint;
      if (replayCursorSource) replayDiagnosticOutcome = "snapshot_fallback";
    }
  } catch (error) {
    cleanup();
    serveThreadLoadError(
      writer,
      classifyThreadStreamLoadError(error),
      options.requestId,
    );
    return;
  }
  if (closed) {
    subscription.close();
    return;
  }

  heartbeat = setInterval(() => {
    if (
      live &&
      !closed &&
      !waitingForDrain &&
      !writer.write(": heartbeat\n\n")
    ) {
      armDrain();
    }
  }, heartbeatMilliseconds);
  heartbeat.unref();
  try {
    const recoverFromOverflow = async (isOverflow = true): Promise<boolean> => {
      summaryRecoveryRequired = false;
      if (isOverflow && overflowCheckpointAttempted) {
        close("overflow");
        return false;
      }
      if (isOverflow) overflowCheckpointAttempted = true;
      if (replayCursorSource) {
        replayDiagnosticOutcome = "snapshot_fallback";
        replayedEventCount = 0;
      }
      pending = [];
      pendingBytes = 0;
      flushIndex = 0;
      overflowed = false;
      const captureStartedAt = performance.now();
      if (!hub.snapshot) {
        recoveringOverflow = true;
        recoverySnapshots.clear();
        const replacement = threadEventEnvelopeSchema.parse(
          await hub.recoverSummaryProjection(() => source.publishAuthoritativeReplacement()),
        );
        const observedReplacement = recoverySnapshots.get(replacement.eventId);
        if (
          replacement.event.type !== "snapshot" ||
          !observedReplacement ||
          !isDeepStrictEqual(observedReplacement, replacement)
        ) {
          throw new Error("thread_sse_replacement_not_published");
        }
        recoveringOverflow = false;
      }
      const baseline = hub.currentCheckpoint();
      if (!baseline) throw new Error("thread_sse_checkpoint_unavailable");
      const snapshotCaptureMilliseconds = performance.now() - captureStartedAt;
      const baselineSequence = sequenceOf(hub, baseline);
      // Every pending event through this exact checkpoint is represented by it.
      pending = [];
      pendingBytes = 0;
      flushIndex = 0;
      drainIndex = 0;
      overflowed = false;
      if (
        closed ||
        !(await writeInitial(
          baseline,
          isOverflow ? "overflow_checkpoint" : "current_checkpoint",
          snapshotCaptureMilliseconds,
        ))
      ) {
        return false;
      }
      pending = pending.slice(drainIndex).filter(
        ({ envelope }) => sequenceOf(hub, envelope) > baselineSequence,
      );
      drainIndex = 0;
      pendingBytes = pending.reduce(
        (total, item) => total + pendingIncrementalBytes(item),
        0,
      );
      return drainPending(baselineSequence);
    };

    const drainPending = async (
      minimumExclusive?: number,
    ): Promise<boolean> => {
      if (summaryRecoveryRequired) return recoverFromOverflow(false);
      if (overflowed) return recoverFromOverflow();
      while (drainIndex < pending.length) {
        const item = pending[drainIndex]!;
        drainIndex += 1;
        const { envelope, encoded } = item;
        pendingBytes = Math.max(0, pendingBytes - pendingIncrementalBytes(item));
        if (
          minimumExclusive !== undefined &&
          sequenceOf(hub, envelope) <= minimumExclusive
        ) {
          compactDrainPending();
          continue;
        }
        if (closed || !(await writeInitial(envelope, undefined, 0, encoded))) return false;
        if (summaryRecoveryRequired) return recoverFromOverflow(false);
        if (overflowed) return recoverFromOverflow();
        compactDrainPending();
      }
      pending = [];
      pendingBytes = 0;
      flushIndex = 0;
      drainIndex = 0;
      if (overflowed) return recoverFromOverflow();
      live = true;
      const openHandshake =
        lastSnapshotHandshake ??
        (replayedEventCount > 0 ? "replayed" : "caught_up");
      debugStream?.(
        `open handshake=${openHandshake} ms=${Date.now() - streamStartedAt} snapshotBytes=${lastSnapshotFrameBytes}`,
      );
      writeReplayDiagnostic();
      if (!writer.write(LIVE_FRAME)) armDrain();
      return true;
    };
    recoverPendingOverflow = () => recoverFromOverflow();
    recoverSummaries = () => recoverFromOverflow(false);
    removeInvalidationListener = hub.onSummaryInvalidated(() => {
      summaryRecoveryRequired = true;
      if (!live || waitingForDrain || closed) return;
      live = false;
      void recoverSummaries!().catch(() => close("summary_recovery_error"));
    }, subscription.watermark);

    if (summaryRecoveryRequired) {
      await recoverSummaries();
      return;
    }

    if (useReplay) {
      for (const envelope of subscription.replay) {
        if (summaryRecoveryRequired) break;
        const cached = preencodedReplayFrames?.get(envelope);
        if (closed || !(await writeInitial(envelope, undefined, 0, cached))) return;
      }
      preencodedReplayFrames?.clear();
      if (!(await drainPending(subscription.watermark))) return;
      return;
    } else if (initialCheckpoint) {
      if (
        closed ||
        !(await writeInitial(
          initialCheckpoint,
          "current_checkpoint",
          initialCheckpointCaptureMilliseconds,
        ))
      ) {
        return;
      }
      if (!(await drainPending(subscription.watermark))) return;
      return;
    } else {
      // A new, empty hub still needs one real source-owned initialization.
      await recoverFromOverflow(false);
      return;
    }
  } catch (error) {
    if (!live && !closed) {
      try {
        serveThreadLoadError(
          writer,
          classifyThreadStreamLoadError(error),
          options.requestId,
        );
      } finally {
        if (!closed) logClose("load_error");
        cleanup();
      }
      return;
    }
    close("unexpected_error");
  }
}
