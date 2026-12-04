import { randomUUID } from "node:crypto";
import type { SubmissionCompletionRepository } from "../db/repositories/submission-completion-repository.js";
import type { RealtimeVoiceThread, RealtimeVoiceTurnOutcome } from "../domain/realtime-voice-thread-port.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { ThreadMutationGateway } from "./thread-mutation-gateway.js";

function operationKey(scope: RequestScope, threadId: string, operationId: string): string {
  return JSON.stringify([scope.tenantId, scope.principalId, threadId, operationId]);
}

/** Observes the ordinary scoped completion rail without owning the admitted turn. */
export class RealtimeVoiceThreadService implements RealtimeVoiceThread {
  readonly #waiters = new Map<string, () => void>();

  constructor(readonly input: {
    readonly mutations: Pick<ThreadMutationGateway, "checkRealtimeInputTarget" | "submitRealtimeInput">;
    readonly completions: Pick<SubmissionCompletionRepository, "find">;
  }) {}

  checkTarget(scope: RequestScope, threadId: string): Promise<void> {
    return this.input.mutations.checkRealtimeInputTarget(scope, threadId);
  }

  observeCompletion(scope: RequestScope, threadId: string, operationId: string): void {
    this.#waiters.get(operationKey(scope, threadId, operationId))?.();
  }

  async submit(input: Parameters<RealtimeVoiceThread["submit"]>[0]): Promise<RealtimeVoiceTurnOutcome> {
    const { scope, threadId, clientId, text, signal, isCurrent } = input;
    if (signal.aborted || !isCurrent()) return { status: "interrupted" };
    const operationId = randomUUID();
    const admission = await this.input.mutations.submitRealtimeInput(scope, threadId, {
      mutationId: operationId, origin: { clientId }, text, signal, isCurrent,
    });
    if (signal.aborted || !isCurrent()) return { status: "interrupted" };
    if (admission !== "accepted") return { status: admission };
    input.onSubmitted();
    return this.#waitForCompletion(scope, threadId, operationId, signal, isCurrent);
  }

  #waitForCompletion(scope: RequestScope, threadId: string, operationId: string, signal: AbortSignal,
    isCurrent: () => boolean): Promise<RealtimeVoiceTurnOutcome> {
    const key = operationKey(scope, threadId, operationId);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.#waiters.delete(key);
        signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        resolve({ status: "interrupted" });
      };
      const read = () => {
        try {
          if (signal.aborted || !isCurrent()) { abort(); return; }
          const completion = this.input.completions.find(scope, threadId, operationId);
          if (!completion?.completionOutcome || !completion.applicationTurnId) return;
          cleanup();
          if (completion.completionOutcome !== "completed") {
            resolve({ status: completion.completionOutcome });
            return;
          }
          const text = completion.classifiedResult?.final?.text.trim() ||
            completion.classifiedResult?.unclassified?.text.trim() ||
            completion.assistantResult?.text.trim() || "";
          resolve({ status: "completed", text });
        } catch (error) {
          cleanup();
          reject(error);
        }
      };

      // Subscribe before reading to cover a completion that followed a fast Submit.
      this.#waiters.set(key, read);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else read();
    });
  }
}
