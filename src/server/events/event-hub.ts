import { randomUUID } from "node:crypto";

export interface SequencedEvent<T> {
  readonly id: string;
  readonly sequence: number;
  readonly type: string;
  readonly data: T;
}

export interface EventSubscription<T> {
  readonly watermark: number;
  readonly replay: readonly SequencedEvent<T>[];
  close(): void;
}

interface Subscriber<T> {
  readonly listener: (event: SequencedEvent<T>) => void;
}

export interface EventHubOptions {
  readonly replayLimit?: number;
  readonly replayByteLimit?: number;
  readonly supersedesReplay?: (type: string, data: unknown) => boolean;
  /**
   * Bounds replay by what a subscriber could still accept. `costFloor` is a
   * lower bound on what replaying one event costs any subscriber, and
   * `servableBytes` the most a retained suffix may cost before every
   * subscriber would take a current snapshot instead. The oldest events are
   * dropped while the retained suffix's floor exceeds it: a cursor needing
   * them could never be replayed.
   */
  readonly servableReplay?: {
    readonly costFloor: (type: string, data: unknown, bytes: number) => number;
    readonly servableBytes: () => number;
  };
}

/**
 * Thread hubs materialize a complete current snapshot separately, so
 * this buffer can devote its 32 MiB to the contiguous incremental suffix while
 * still allowing bursty provider output during a disconnect.
 */
export const DEFAULT_EVENT_HUB_REPLAY_LIMIT = 4_096;
export const DEFAULT_EVENT_HUB_REPLAY_BYTE_LIMIT = 32 * 1_024 * 1_024;

export class EventHub<T> {
  readonly generation = randomUUID();
  private sequence = 0;
  private events: ({
    readonly event: SequencedEvent<T>;
    readonly bytes: number;
    readonly costFloor: number;
  } | undefined)[] = [];
  private eventsHead = 0;
  private readonly subscribers = new Set<Subscriber<T>>();
  private readonly replayLimit: number;
  private readonly replayByteLimit: number;
  private readonly supersedesReplay: (type: string, data: T) => boolean;
  private readonly servableReplay: EventHubOptions["servableReplay"];
  private replayBytes = 0;
  private replayCostFloor = 0;

  constructor(options: EventHubOptions = {}) {
    this.replayLimit = options.replayLimit ?? DEFAULT_EVENT_HUB_REPLAY_LIMIT;
    this.replayByteLimit =
      options.replayByteLimit ?? DEFAULT_EVENT_HUB_REPLAY_BYTE_LIMIT;
    this.supersedesReplay =
      (options.supersedesReplay as
        | ((type: string, data: T) => boolean)
        | undefined) ?? (() => false);
    this.servableReplay = options.servableReplay;
    if (!Number.isSafeInteger(this.replayLimit) || this.replayLimit <= 0) {
      throw new Error("event_hub_replay_limit_invalid");
    }
    if (
      !Number.isSafeInteger(this.replayByteLimit) ||
      this.replayByteLimit <= 0
    ) {
      throw new Error("event_hub_replay_byte_limit_invalid");
    }
  }

  get watermark(): number {
    return this.sequence;
  }

  publish(
    type: string,
    data: T,
    commit?: {
      readonly bytes: number;
      readonly retain: boolean;
      readonly beforeFanout?: (event: SequencedEvent<T>) => void;
    },
  ): SequencedEvent<T> {
    const event: SequencedEvent<T> = {
      id: `${this.generation}.${this.sequence + 1}`,
      sequence: this.sequence + 1,
      type,
      data,
    };
    const eventBytes =
      commit?.bytes ?? Buffer.byteLength(JSON.stringify(event), "utf8");
    this.sequence = event.sequence;
    if (this.supersedesReplay(type, data)) this.clearReplay();
    if (commit?.retain === false || eventBytes > this.replayByteLimit) {
      // Replay storage represents only a contiguous suffix. Retaining events
      // from before an individually oversized event would make the preceding
      // cursor appear replayable even though that event was omitted.
      this.clearReplay();
    } else {
      const costFloor = this.servableReplay?.costFloor(type, data, eventBytes) ?? 0;
      this.events.push({ event, bytes: eventBytes, costFloor });
      this.replayBytes += eventBytes;
      this.replayCostFloor += costFloor;
      const servableBytes = this.servableReplay?.servableBytes() ?? Number.POSITIVE_INFINITY;
      while (
        this.events.length - this.eventsHead > this.replayLimit ||
        this.replayBytes > this.replayByteLimit ||
        this.replayCostFloor > servableBytes
      ) {
        if (this.eventsHead >= this.events.length) break;
        const removed = this.events[this.eventsHead]!;
        this.events[this.eventsHead] = undefined;
        this.eventsHead += 1;
        // Reuse the publication-time byte count; eviction must not serialize
        // retained output a second time.
        this.replayBytes -= removed.bytes;
        this.replayCostFloor -= removed.costFloor;
      }
      if (this.eventsHead === this.events.length) {
        this.events.length = 0;
        this.eventsHead = 0;
      } else if (this.eventsHead > 256 && this.eventsHead * 2 >= this.events.length) {
        this.events = this.events.slice(this.eventsHead);
        this.eventsHead = 0;
      }
    }

    commit?.beforeFanout?.(event);
    const subscriberCount = this.subscribers.size;
    if (subscriberCount === 1) {
      const subscriber = this.subscribers.values().next().value!;
      try {
        subscriber.listener(event);
      } catch {
        this.subscribers.delete(subscriber);
      }
    } else if (subscriberCount > 1) {
      for (const subscriber of [...this.subscribers]) {
        try {
          subscriber.listener(event);
        } catch {
          // A transport/subscriber failure cannot interrupt publication to the
          // remaining clients. Remove the failed subscriber so it cannot keep
          // throwing on later authoritative events.
          this.subscribers.delete(subscriber);
        }
      }
    }

    return event;
  }

  close(): void {
    this.subscribers.clear();
    this.clearReplay();
  }

  private clearReplay(): void {
    this.events.length = 0;
    this.eventsHead = 0;
    this.replayBytes = 0;
    this.replayCostFloor = 0;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get retainedEventCount(): number {
    return this.events.length - this.eventsHead;
  }

  get retainedBytes(): number {
    return this.replayBytes;
  }

  subscribe(
    listener: (event: SequencedEvent<T>) => void,
    lastEventId?: string,
  ): EventSubscription<T> {
    const subscriber: Subscriber<T> = {
      listener,
    };
    this.subscribers.add(subscriber);

    const requestedSequence = this.parseEventId(lastEventId);
    const oldest = this.events[this.eventsHead]?.event.sequence ?? this.sequence + 1;
    const replay: SequencedEvent<T>[] = [];
    if (requestedSequence !== undefined && requestedSequence >= oldest - 1) {
      for (let index = this.eventsHead; index < this.events.length; index += 1) {
        const entry = this.events[index]!;
        if (entry.event.sequence > requestedSequence) {
          replay.push(entry.event);
        }
      }
    }

    return {
      watermark: this.sequence,
      replay,
      close: () => this.subscribers.delete(subscriber),
    };
  }

  canReplay(lastEventId: string | undefined): boolean {
    const requestedSequence = this.parseEventId(lastEventId);
    if (requestedSequence === undefined) {
      return false;
    }
    const oldest = this.events[this.eventsHead]?.event.sequence ?? this.sequence + 1;
    return (
      requestedSequence >= oldest - 1 && requestedSequence <= this.sequence
    );
  }

  /** Publication-time byte counts avoid serializing retained output again. */
  replayBytesAfter(lastEventId: string | undefined): number | undefined {
    if (!this.canReplay(lastEventId)) return undefined;
    const requestedSequence = this.parseEventId(lastEventId)!;
    let bytes = 0;
    for (let index = this.eventsHead; index < this.events.length; index += 1) {
      const retained = this.events[index]!;
      if (retained.event.sequence > requestedSequence) bytes += retained.bytes;
    }
    return bytes;
  }

  /** Visits only enough retained events to compare a projected suffix cost. */
  replayCostExceeds(
    lastEventId: string,
    budget: number,
    cost: (event: SequencedEvent<T>) => number,
  ): boolean | undefined {
    if (!this.canReplay(lastEventId)) return undefined;
    const requestedSequence = this.parseEventId(lastEventId)!;
    let total = 0;
    for (let index = this.eventsHead; index < this.events.length; index += 1) {
      const { event } = this.events[index]!;
      if (event.sequence <= requestedSequence) continue;
      total += cost(event);
      if (total > budget) return true;
    }
    return false;
  }

  private parseEventId(eventId: string | undefined): number | undefined {
    if (!eventId) {
      return undefined;
    }
    const match = /^([0-9a-f-]+)\.(\d+)$/.exec(eventId);
    if (!match || match[1] !== this.generation) {
      return undefined;
    }
    const sequence = Number(match[2]);
    return Number.isSafeInteger(sequence) && sequence >= 0
      ? sequence
      : undefined;
  }
}
