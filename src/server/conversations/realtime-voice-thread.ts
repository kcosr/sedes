import { randomUUID } from "node:crypto";
import type { RealtimeVoiceInputOrigin } from "../../shared/protocol/conversation.js";
import { queuedSendDisposition } from "../db/repositories/queued-input-repository.js";
import type { SubmissionCompletionRepository } from "../db/repositories/submission-completion-repository.js";
import type {
  RealtimeVoiceThread,
  RealtimeVoiceToolAdmission,
  RealtimeVoiceToolDelivery,
  RealtimeVoiceToolThread,
  RealtimeVoiceTurnOutcome,
} from "../domain/realtime-voice-thread-port.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { QueuedInputDispatcher } from "./queued-input-dispatcher.js";
import type { ThreadMutationGateway } from "./thread-mutation-gateway.js";

const SETTLEMENT_CHECK_INTERVAL_MS = 1_000;

function operationKey(scope: RequestScope, threadId: string, operationId: string): string {
  return JSON.stringify([scope.tenantId, scope.principalId, threadId, operationId]);
}

/** Observes the ordinary scoped completion rail without owning the admitted turn. */
export class RealtimeVoiceThreadService implements RealtimeVoiceThread, RealtimeVoiceToolThread {
  readonly #waiters = new Map<string, () => void>();

  constructor(readonly input: {
    readonly mutations: Pick<ThreadMutationGateway, "checkRealtimeInputTarget" | "submitRealtimeInput" | "admitRealtimeInput">;
    readonly completions: Pick<SubmissionCompletionRepository, "find">;
    readonly queue: Pick<QueuedInputDispatcher, "findAdmittedInput">;
  }) {}

  checkTarget(scope: RequestScope, threadId: string): Promise<void> {
    return this.input.mutations.checkRealtimeInputTarget(scope, threadId);
  }

  observeCompletion(scope: RequestScope, threadId: string, operationId: string): void {
    this.#waiters.get(operationKey(scope, threadId, operationId))?.();
  }

  async submit(input: Parameters<RealtimeVoiceThread["submit"]>[0]): Promise<RealtimeVoiceTurnOutcome> {
    const { scope, threadId, signal, isCurrent } = input;
    const operationId = randomUUID();
    const admission = await this.#admit(input, operationId);
    if (signal.aborted || !isCurrent()) return { status: "interrupted" };
    if (admission.status !== "admitted") return admission;
    input.onAdmitted(admission.mode);
    return this.#waitForCompletion(scope, threadId, operationId, signal, isCurrent);
  }

  admit(input: Parameters<RealtimeVoiceToolThread["admit"]>[0]): Promise<RealtimeVoiceToolAdmission> {
    return this.#admit(input, input.requestId, { kind: "realtime_voice", requestId: input.requestId });
  }

  readDelivery(scope: RequestScope, threadId: string, requestId: string): RealtimeVoiceToolDelivery {
    const item = this.input.queue.findAdmittedInput(scope, threadId, requestId);
    if (item?.inputOrigin?.kind !== "realtime_voice" || item.inputOrigin.requestId !== requestId) return "unconfirmed";
    switch (item.state) {
      case "accepted": {
        // A manual Steer can accept the same row under a different operation ID.
        const correlation = item.backendCorrelation;
        const accepted = correlation ? this.input.completions.find(scope, threadId, correlation) : undefined;
        return accepted && accepted.backendCorrelation === correlation ? "delivered" : "unconfirmed";
      }
      case "cancelled":
        return "cancelled";
      case "failed":
        if (item.failureReason === "not_sent" || item.dispatchStartedAt === null) return "not_sent";
        return item.failureAcknowledgedAt !== null ? "cancelled" : "unconfirmed";
      case "combined": // Voice input never authorizes a shared delivery.
      case "uncertain":
        return "unconfirmed";
      case "pending":
      case "dispatching":
      case "retry_wait":
        return "pending";
    }
  }

  async #admit(
    input: Omit<Parameters<RealtimeVoiceThread["submit"]>[0], "onAdmitted">,
    operationId: string,
    inputOrigin?: RealtimeVoiceInputOrigin,
  ): Promise<Exclude<RealtimeVoiceToolAdmission, { status: "reply_tools_unavailable" }>> {
    const { scope, threadId, clientId, text, signal, isCurrent } = input;
    const current = () => !signal.aborted && isCurrent();
    if (!current()) return { status: "interrupted" };
    const request = {
      mutationId: operationId, origin: { clientId }, text, signal,
      // The thread mailbox and dispatcher may wait while the call pauses
      // or a late transcript disqualifies an as-yet uncommitted handoff.
      isCurrent: () => isCurrent() && input.eligible?.() !== false,
      ...(inputOrigin ? { inputOrigin } : {}),
    };
    const immediate = await this.input.mutations.submitRealtimeInput(scope, threadId, request);
    if (!current()) return { status: "interrupted" };
    const admission = immediate === "accepted" ? "submit"
      : immediate === "busy" ? await this.input.mutations.admitRealtimeInput(scope, threadId, request)
      : immediate;
    if (!current()) return { status: "interrupted" };
    if (admission !== "submit" && admission !== "steer" && admission !== "queue") return { status: admission };
    return { status: "admitted", mode: admission };
  }

  #waitForCompletion(scope: RequestScope, threadId: string, operationId: string, signal: AbortSignal,
    isCurrent: () => boolean): Promise<RealtimeVoiceTurnOutcome> {
    const key = operationKey(scope, threadId, operationId);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearInterval(timer);
        this.#waiters.delete(key);
        signal.removeEventListener("abort", abort);
      };
      const finish = (outcome: RealtimeVoiceTurnOutcome) => {
        cleanup();
        resolve(outcome);
      };
      const abort = () => {
        finish({ status: "interrupted" });
      };
      const read = () => {
        try {
          if (signal.aborted || !isCurrent()) { abort(); return; }
          let completion = this.input.completions.find(scope, threadId, operationId);
          const item = !completion?.completionOutcome || !completion.applicationTurnId
            ? this.input.queue.findAdmittedInput(scope, threadId, operationId) : undefined;
          if (item?.state === "accepted" && item.backendCorrelation && item.backendCorrelation !== operationId) {
            // A manual Steer of this queue item records the sole completion
            // under the Steer's operation ID and links it to this exact row.
            completion = this.input.completions.find(scope, threadId, item.steerOriginalOperationId ?? item.backendCorrelation);
          }
          if (completion?.completionOutcome && completion.applicationTurnId) {
            if (completion.completionOutcome !== "completed") {
              finish({ status: completion.completionOutcome });
              return;
            }
            const text = [
              completion.classifiedResult?.final?.text,
              completion.classifiedResult?.unclassified?.text,
              completion.assistantResult?.text,
            ].find(candidate => candidate?.trim()) ?? "";
            finish({ status: "completed", text });
          } else {
            if (!item && !completion) finish({ status: "unconfirmed" });
            else if (item?.state === "cancelled") finish({ status: "cancelled" });
            else if (item?.state === "failed") {
              finish({ status: queuedSendDisposition(item) === "aborted" ? "failed" : "unconfirmed" });
            }
          }
        } catch (error) {
          cleanup();
          reject(error);
        }
      };

      // Input cancellation or rejection may settle the request without a turn event.
      const timer = setInterval(read, SETTLEMENT_CHECK_INTERVAL_MS);
      timer.unref();
      // Subscribe before reading to cover a completion that followed fast admission.
      this.#waiters.set(key, read);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else read();
    });
  }
}
