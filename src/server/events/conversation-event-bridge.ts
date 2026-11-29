import { isDeepStrictEqual } from "node:util";
import type { BackendConversationEvent } from "../../shared/protocol/backend.js";
import type {
  ConversationTurn,
  NormalizedThreadEvent,
  NormalizedThreadSnapshot,
  ThreadCapabilityDocument,
  ThreadForkSourceCapability,
  ThreadEventEnvelope,
  TurnForkCapability,
} from "../../shared/protocol/conversation.js";
import type {
  InteractionBrokerPublisher,
} from "../conversations/interaction-broker.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type {
  ConversationActorEvent,
  ConversationActorListener,
  ConversationActorSnapshotState,
} from "../conversations/conversation-actor.js";
import { SupersededSummarySourceError } from "../conversations/conversation-actor.js";
import { SerializedMailbox } from "../conversations/serialized-mailbox.js";
import { interactionRunState } from "../conversations/thread-interaction-run-state.js";
import type { ActorThreadEvent } from "../conversations/conversation-projector.js";
import type { ThreadEventHub } from "./thread-event-hub.js";

type AncillaryBackendEvent = Extract<
  BackendConversationEvent,
  {
    readonly type:
      | "interaction_opened"
      | "interaction_resolved"
      | "capabilities_changed"
      | "usage_changed"
      | "notice";
  }
>;

const MAX_CAPABILITY_COMPOSITION_ATTEMPTS = 3;

export interface ConversationEventBridgeSource {
  peekSnapshotState?(): ConversationActorSnapshotState | undefined;
  assertCurrentSummarySource?(generation: string, source: Pick<NormalizedThreadSnapshot, "turnsById" | "itemsById">,
    ids: readonly string[]): void;
  subscribe(listener: ConversationActorListener): () => void;
}

export interface ConversationEventBridgeProjection {
  /** Refresh provider-backed presentation before entering the publication queue. */
  prepareSnapshot(
    scope: RequestScope,
    applicationThreadId: string,
    state: ConversationActorSnapshotState,
  ): Promise<void>;
  /** Capture current application state using only the prepared catalog cache. */
  snapshot(
    scope: RequestScope,
    applicationThreadId: string,
    state: ConversationActorSnapshotState,
  ): Promise<NormalizedThreadSnapshot>;
  /**
   * Capability document, provider feature envelopes, and the settings
   * snapshot composed together from one targeted-state pass —
   * capabilities_changed is the frequent
   * backend-driven feature transition signal, so each normalized publication
   * carries both values and costs one authorization and one composition.
   */
  capabilitiesAndProviderFeatures(
    scope: RequestScope,
    applicationThreadId: string,
    state: ConversationActorSnapshotState,
  ): Promise<{
    readonly threadRevision: number;
    readonly capabilities: ThreadCapabilityDocument;
    readonly providerFeatures: NormalizedThreadSnapshot["providerFeatures"];
    readonly interactions: NormalizedThreadSnapshot["interactions"];
    readonly settings: NormalizedThreadSnapshot["settings"];
  }>;
  forkSource(
    scope: RequestScope,
    applicationThreadId: string,
    state: ConversationActorSnapshotState,
  ): Promise<ThreadForkSourceCapability>;
  ancillary(
    scope: RequestScope,
    applicationThreadId: string,
    generation: string,
    event: AncillaryBackendEvent,
  ): Promise<readonly NormalizedThreadEvent[]>;
}

export interface ConversationEventBridgeBinding
  extends InteractionBrokerPublisher {
  readonly ready: Promise<void>;
  publishAuthoritativeReplacement(): Promise<ThreadEventEnvelope>;
  /** Local shutdown detachment; does not wait for provider-facing work. */
  detach(): void;
  release(): Promise<void>;
}

/**
 * Serializes actor callbacks into one validated thread-event publication
 * stream. Projection replacement always publishes a complete snapshot before
 * any incremental event in that generation.
 */
export class ConversationEventBridge {
  readonly #projection: ConversationEventBridgeProjection;
  readonly #registerUsageTurns: (scope: RequestScope, threadId: string, turns: readonly ConversationTurn[]) => void;
  /**
   * The runtime coordinator owns exactly one binding per process-wide actor,
   * but its release path drains asynchronously: an evicted binding's queued
   * publications can still run while a replacement establishment binds the
   * same actor. Fencing the prior binding at bind time is the fail-closed
   * backstop: without it, the stale backlog drains behind the new binding's
   * freshly captured snapshot and poisons the hub's retained event order
   * (a publication-order inversion every later attach must reject).
   */
  readonly #activeBindings = new WeakMap<
    ConversationEventBridgeSource,
    ConversationEventBridgeBinding
  >();

  constructor(
    projection: ConversationEventBridgeProjection,
    registerUsageTurns: (scope: RequestScope, threadId: string, turns: readonly ConversationTurn[]) => void,
  ) {
    this.#projection = projection;
    this.#registerUsageTurns = registerUsageTurns;
  }

  bind(input: {
    readonly scope: RequestScope;
    readonly applicationThreadId: string;
    readonly actor: ConversationEventBridgeSource;
    readonly hub: ThreadEventHub;
    readonly captureAuthoritativeState?: () => Promise<ConversationActorSnapshotState>;
    readonly onFailure?: (error: unknown) => void | Promise<void>;
  }): ConversationEventBridgeBinding {
    this.#activeBindings.get(input.actor)?.detach();
    const mailbox = new SerializedMailbox();
    const detachedController = new AbortController();
    let bindingValid = true;
    let initialSeen = false;
    let startupEvents = 0;
    let eventsCoveredBySeed = 0;
    let readyResolve!: () => void;
    let readyReject!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    void ready.catch(() => undefined);
    const reportFailure = (error: unknown): void => {
      if (!bindingValid) return;
      if (!initialSeen) readyReject(error);
      try {
        const reported = input.onFailure?.(error);
        if (reported) void reported.catch(() => undefined);
      } catch {
        // Failure observers cannot poison bridge settlement.
      }
    };
    // A backend observation (for example a confirmed effective tuple) can
    // advance the settings revision without an application mutation. Publish
    // the composed settings through the application publication queue, and
    // only while they remain newer than the published ones, so they never
    // overtake an in-flight application capture or replace a newer one.
    const publishNewerSettings = async (
      generation: string,
      settings: NormalizedThreadSnapshot["settings"],
    ): Promise<void> => {
      await input.hub.serializeApplicationPublication(() => {
        if (!bindingValid || input.hub.projectionGeneration !== generation) return;
        if (settings.revision > input.hub.snapshot!.settings.revision) {
          input.hub.publish({ type: "settings_changed", generation, settings });
        }
      });
    };
    const publishCurrentControls = async (generation: string): Promise<void> => {
      if (!bindingValid || input.hub.projectionGeneration !== generation) return;
      if (!input.captureAuthoritativeState) {
        throw new Error("conversation_event_bridge_capture_unavailable");
      }
      for (
        let attempt = 0;
        attempt < MAX_CAPABILITY_COMPOSITION_ATTEMPTS;
        attempt += 1
      ) {
        const state = await input.captureAuthoritativeState();
        if (state.timeline.generation !== generation) return;
        const {
          threadRevision,
          capabilities,
          providerFeatures,
          interactions,
          settings,
        } = await this.#projection.capabilitiesAndProviderFeatures(
            input.scope,
            input.applicationThreadId,
            state,
          );
        // A replacement generation makes this backend event obsolete.
        // Otherwise compare and publish synchronously so another
        // application-owned transition cannot interleave between them.
        if (!bindingValid || input.hub.projectionGeneration !== generation) return;
        const publishedRevision = input.hub.threadSummary?.threadRevision;
        if (publishedRevision === undefined) {
          throw new Error("conversation_event_bridge_snapshot_missing");
        }
        if (threadRevision < publishedRevision) {
          if (attempt + 1 === MAX_CAPABILITY_COMPOSITION_ATTEMPTS) {
            throw new Error("conversation_event_bridge_capability_revision_churn");
          }
          continue;
        }
        const snapshot = input.hub.snapshot!;
        // Publish the gate and the controls from the same composition.
        // Keep capabilities last: clients remain fail-closed while the
        // run-state transition is being delivered.
        if (snapshot.runState !== capabilities.runState) {
          input.hub.publish({
            type: "run_state",
            generation,
            state: capabilities.runState,
            ...(snapshot.activeTurnId
              ? { activeTurnId: snapshot.activeTurnId }
              : {}),
          });
        }
        for (const pending of snapshot.interactions) {
          if (!interactions.some(({ id }) => id === pending.id)) {
            input.hub.publish({
              type: "interaction_resolved",
              generation,
              interactionId: pending.id,
            });
          }
        }
        for (const interaction of interactions) {
          if (
            !isDeepStrictEqual(
              snapshot.interactions.find(({ id }) => id === interaction.id),
              interaction,
            )
          ) {
            input.hub.publish({
              type: "interaction_opened",
              generation,
              interaction,
            });
          }
        }
        input.hub.publish({
          type: "capabilities_changed",
          generation,
          threadRevision,
          capabilities,
          providerFeatures,
        });
        if (settings.revision > snapshot.settings.revision) {
          await publishNewerSettings(generation, settings);
        }
        return;
      }
    };

    const accept = (event: ConversationActorEvent): void => {
      const startupPosition = initialSeen ? undefined : ++startupEvents;
      const operation = mailbox.enqueue(async () => {
        if (!bindingValid) return;
        // The recaptured state includes the queued projection and usage
        // changes. Same-generation transient notices still need delivery.
        if (startupPosition !== undefined && startupPosition <= eventsCoveredBySeed &&
          !(event.type === "backend_event" && event.event.type === "notice" && event.generation === input.hub.projectionGeneration)) return;
        if (!initialSeen && event.type !== "projection_replaced") {
          throw new Error("conversation_event_bridge_snapshot_missing");
        }
        switch (event.type) {
          case "authoritative_completion":
            return;
          case "projection_replaced": {
            let state = event.state;
            while (bindingValid) {
              await abortable(
                this.#projection.prepareSnapshot(input.scope, input.applicationThreadId, state),
                detachedController.signal,
              );
              const newer = await input.hub.serializeApplicationPublication(async () => {
                if (!bindingValid) return;
                const snapshot = await abortable(
                  this.#projection.snapshot(input.scope, input.applicationThreadId, state),
                  detachedController.signal,
                );
                if (!bindingValid) return;
                const { timeline } = state;
                try {
                  input.actor.assertCurrentSummarySource?.(timeline.generation, timeline, timeline.orderedTurnIds);
                } catch (error) {
                  if (initialSeen || !(error instanceof SupersededSummarySourceError)) throw error;
                  const latest = input.actor.peekSnapshotState?.();
                  if (!latest || latest === state) throw error;
                  // Capture the state and the exact callback prefix it covers
                  // synchronously, before releasing the publication queue.
                  eventsCoveredBySeed = startupEvents;
                  return latest;
                }
                input.hub.publish({ type: "snapshot", generation: timeline.generation, snapshot }, timeline);
                if (!initialSeen) {
                  initialSeen = true;
                  readyResolve();
                }
              });
              if (!newer) return;
              state = newer;
            }
            return;
          }
          case "projection_events": {
            let pending: Extract<ActorThreadEvent, { type: "item_upsert" | "turn_upsert" }>[] = [];
            const flush = () => {
              input.hub.publishBatch(pending, (source, ids) =>
                input.actor.assertCurrentSummarySource?.(event.generation, source, ids));
              pending = [];
            };
            for (const normalizedEvent of event.events) {
              if (normalizedEvent.generation !== event.generation) {
                throw new Error(
                  "conversation_event_bridge_generation_mismatch",
                );
              }
              const currentForkSource = input.hub.snapshot?.forkSource;
              if (!currentForkSource) {
                throw new Error("conversation_event_bridge_snapshot_missing");
              }
              if (normalizedEvent.type === "turn_upsert") {
                if (input.hub.projectionGeneration !== normalizedEvent.generation) {
                  throw new Error("conversation_event_bridge_generation_mismatch");
                }
                this.#registerUsageTurns(input.scope, input.applicationThreadId, [normalizedEvent.turn]);
                pending.push({
                  ...normalizedEvent,
                  fork: clampTurnFork(normalizedEvent.fork, currentForkSource),
                });
                continue;
              }
              if (normalizedEvent.type === "item_upsert") {
                pending.push(normalizedEvent);
                continue;
              }
              flush();
              if (normalizedEvent.type === "fork_source_state_changed") {
                if (
                  forkSourceBecameAvailable(
                    currentForkSource,
                    normalizedEvent.forkSource,
                  ) &&
                  input.captureAuthoritativeState
                ) {
                  const state = await input.captureAuthoritativeState();
                  if (state.timeline.generation !== event.generation) {
                    throw new Error(
                      "conversation_event_bridge_generation_mismatch",
                    );
                  }
                  const forkSource = await this.#projection.forkSource(
                    input.scope,
                    input.applicationThreadId,
                    state,
                  );
                  input.hub.publish({
                    type: "fork_source_state_changed",
                    generation: event.generation,
                    forkSource,
                  });
                  continue;
                }
                const forkSource = clampForkSourceAvailability(
                  normalizedEvent.forkSource,
                  currentForkSource,
                );
                input.hub.publish({ ...normalizedEvent, forkSource });
                continue;
              }
              input.hub.publish(
                normalizedEvent.type === "run_state"
                  ? {
                      ...normalizedEvent,
                      state: interactionRunState(
                        normalizedEvent.state,
                        input.hub.snapshot!.interactions,
                      ),
                    }
                  : normalizedEvent,
              );
            }
            flush();
            return;
          }
          case "backend_event": {
            if (event.event.type === "capabilities_changed") {
              await publishCurrentControls(event.generation);
              return;
            }
            const normalizedEvents = await this.#projection.ancillary(
              input.scope,
              input.applicationThreadId,
              event.generation,
              event.event,
            );
            for (const normalizedEvent of normalizedEvents) {
              if (normalizedEvent.generation !== event.generation) {
                throw new Error(
                  "conversation_event_bridge_generation_mismatch",
                );
              }
              input.hub.publish(normalizedEvent);
            }
          }
        }
      });
      void operation.catch(reportFailure);
    };

    let unsubscribe: () => void;
    try {
      unsubscribe = input.actor.subscribe(accept);
    } catch (error) {
      bindingValid = false;
      void mailbox.close().catch(() => undefined);
      throw error;
    }

    let releasePromise: Promise<void> | undefined;
    let detached = false;
    let unsubscribed = false;
    let unsubscribeError: unknown;
    const unsubscribeOnly = (): void => {
      if (unsubscribed) return;
      unsubscribed = true;
      try {
        unsubscribe();
      } catch (error) {
        unsubscribeError = error;
      }
    };
    const detach = (): void => {
      if (detached) return;
      detached = true;
      unsubscribeOnly();
      bindingValid = false;
      // Cancel both provider preparation and queued composition on detachment
      // so a replacement binding cannot wait for work whose result no longer
      // has publication authority.
      detachedController.abort(new Error("conversation_event_bridge_detached"));
      if (!initialSeen) {
        readyReject(new Error("conversation_event_bridge_detached"));
      }
      void mailbox.close().catch(() => undefined);
    };
    const binding: ConversationEventBridgeBinding = {
      ready,
      failed: (scope, applicationThreadId, generation, message) => {
        this.#assertPublisherOwner(input, scope, applicationThreadId);
        const operation = mailbox.enqueue(() => {
          if (!bindingValid || input.hub.projectionGeneration !== generation) return;
          input.hub.publish({ type: "notice", generation,
            notice: { id: "interaction-cleanup-unconfirmed", tone: "error", message: { text: message }, createdAt: new Date().toISOString() } });
        });
        void operation.catch(reportFailure);
      },
      opened: (
        scope,
        applicationThreadId,
        generation,
        _interaction,
      ) => {
        this.#assertPublisherOwner(input, scope, applicationThreadId);
        const operation = mailbox.enqueue(() =>
          publishCurrentControls(generation),
        );
        void operation.catch(reportFailure);
      },
      resolved: (
        scope,
        applicationThreadId,
        generation,
        _interactionId,
      ) => {
        this.#assertPublisherOwner(input, scope, applicationThreadId);
        const operation = mailbox.enqueue(() =>
          publishCurrentControls(generation),
        );
        void operation.catch(reportFailure);
      },
      publishAuthoritativeReplacement: () =>
        mailbox.enqueue(async () => {
          if (!bindingValid || !input.captureAuthoritativeState) {
            throw new Error(
              "conversation_event_bridge_replacement_unavailable",
            );
          }
          const state = await input.captureAuthoritativeState();
          if (!bindingValid) {
            throw new Error("conversation_event_bridge_replacement_unavailable");
          }
          await abortable(
            this.#projection.prepareSnapshot(
              input.scope,
              input.applicationThreadId,
              state,
            ),
            detachedController.signal,
          );
          return input.hub.serializeApplicationPublication(async () => {
            if (!bindingValid) {
              throw new Error("conversation_event_bridge_replacement_unavailable");
            }
            const snapshot = await abortable(
              this.#projection.snapshot(
                input.scope,
                input.applicationThreadId,
                state,
              ),
              detachedController.signal,
            );
            if (!bindingValid) {
              throw new Error("conversation_event_bridge_replacement_unavailable");
            }
            input.actor.assertCurrentSummarySource?.(state.timeline.generation, state.timeline, state.timeline.orderedTurnIds);
            const envelope = input.hub.publish({
              type: "snapshot",
              generation: state.timeline.generation,
              snapshot,
            }, state.timeline);
            return envelope;
          });
        }),
      detach,
      release: () => {
        releasePromise ??= (async () => {
          unsubscribeOnly();
          await mailbox.close();
          bindingValid = false;
          if (unsubscribeError !== undefined) throw unsubscribeError;
        })();
        return releasePromise;
      },
    };
    this.#activeBindings.set(input.actor, binding);
    return binding;
  }

  #assertPublisherOwner(
    input: {
      readonly scope: RequestScope;
      readonly applicationThreadId: string;
    },
    scope: RequestScope,
    applicationThreadId: string,
  ): void {
    if (
      input.scope.tenantId !== scope.tenantId ||
      input.scope.principalId !== scope.principalId ||
      input.applicationThreadId !== applicationThreadId
    ) {
      throw new Error("conversation_event_bridge_publisher_scope_mismatch");
    }
  }
}

async function abortable<T>(value: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      value,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

function clampTurnFork(
  fork: TurnForkCapability,
  forkSource: ThreadForkSourceCapability,
): TurnForkCapability {
  if (!fork.available || forkSource.selectedCompletedTurn.available) {
    return fork;
  }
  return {
    sourceTurnId: fork.sourceTurnId,
    expectedTurnRevision: fork.expectedTurnRevision,
    available: false,
    unavailableReason: forkSource.selectedCompletedTurn.unavailableReason!,
  };
}

function forkSourceBecameAvailable(
  current: ThreadForkSourceCapability,
  next: ThreadForkSourceCapability,
): boolean {
  return (
    (!current.selectedCompletedTurn.available &&
      next.selectedCompletedTurn.available) ||
    (!current.latestProviderSnapshot.available &&
      next.latestProviderSnapshot.available)
  );
}

function clampForkSourceAvailability(
  next: ThreadForkSourceCapability,
  current: ThreadForkSourceCapability,
): ThreadForkSourceCapability {
  return {
    selectedCompletedTurn:
      !current.selectedCompletedTurn.available &&
      next.selectedCompletedTurn.available
        ? current.selectedCompletedTurn
        : next.selectedCompletedTurn,
    latestProviderSnapshot:
      !current.latestProviderSnapshot.available &&
      next.latestProviderSnapshot.available
        ? current.latestProviderSnapshot
        : next.latestProviderSnapshot,
  };
}
