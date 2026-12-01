import { describe, expect, it, vi } from "vitest";
import type { ConversationBinding, ConversationHandle } from "../../src/server/backends/contracts.js";
import type { SequencedBackendEvent } from "../../src/shared/protocol/backend.js";

export interface ProviderStartedReplyFixture {
  handle: ConversationHandle;
  binding: ConversationBinding;
  close(): Promise<void>;
  /** Launch two tasks in one submitted turn and finish the two distinct replies in order. */
  answerTasks(texts: readonly [string, string]): Promise<string>;
  /** Deliver the previous terminal a second time and wait for native processing. */
  duplicateTerminal(): Promise<void>;
  /** Consume a task notice during the original submitted turn and settle that turn. */
  absorbTask(): Promise<string>;
}

export const historicalProviderReply = "Previously completed background reply";

export function describeProviderStartedReplyConformance(
  name: string,
  open: (initial: "empty" | "historical") => Promise<ProviderStartedReplyFixture>,
) {
  async function observe(initial: "empty" | "historical") {
    const fixture = await open(initial);
    const projection = await fixture.handle.establishProjection({ signal: new AbortController().signal });
    const events: SequencedBackendEvent[] = [];
    const unsubscribe = projection.subscribeFromNext(event => events.push(event));
    expect(fixture.handle.binding).toEqual(fixture.binding);
    expect(fixture.handle.supportsProviderStartedReplies).toBe(true);
    return {
      ...fixture,
      baseline: projection.snapshot,
      proofs: () => events.flatMap(({ event }) => {
        if ((event.type === "turn_completed" || event.type === "resnapshot_required") && event.providerStartedReply) {
          return [event.providerStartedReply];
        }
        return [];
      }),
      async close() { unsubscribe(); await fixture.close(); },
    };
  }

  describe(`${name} provider-started replies`, () => {
    it("publishes two distinct replies with their own final items and shared launch, once each", async () => {
      const observed = await observe("empty");
      try {
        const texts = ["First background reply", "Second background reply"] as const;
        const launch = await observed.answerTasks(texts);
        await vi.waitFor(() => expect(observed.proofs()).toHaveLength(2));
        await observed.duplicateTerminal();
        const page = await observed.handle.history({ limit: 10 });
        const answers = texts.map(text => {
          const items = Object.values(page.itemsById).filter(item =>
            item.semanticKind === "assistant_message" && item.markdown.text === text);
          expect(items).toHaveLength(1);
          const item = items[0]!;
          expect(item.status).toBe("completed");
          const turn = page.turnsById[item.backendTurnId]!;
          expect(turn.status).toBe("completed");
          expect(turn.orderedBackendItemIds).toContain(item.backendItemId);
          expect(turn.completionCorrelations ?? []).toEqual([]);
          return { backendTurnId: item.backendTurnId, backendItemIds: [item.backendItemId], launchBackendTurnIds: [launch] };
        });
        expect(page.orderedBackendTurnIds).toEqual([launch, ...answers.map(answer => answer.backendTurnId)]);
        expect(observed.proofs()).toEqual(answers);
      } finally { await observed.close(); }
    });

    it("keeps a notice absorbed during a submitted turn on its original completion", async () => {
      const observed = await observe("empty");
      try {
        const launch = await observed.absorbTask();
        const history = await observed.handle.history({ limit: 10 });
        expect(history.orderedBackendTurnIds).toEqual([launch]);
        expect(history.turnsById[launch]?.status).toBe("completed");
        expect(observed.proofs()).toEqual([]);
      } finally { await observed.close(); }
    });

    it("opens an already answered background turn as history without publishing it", async () => {
      const observed = await observe("historical");
      try {
        const answer = Object.values(observed.baseline.itemsById).find(item =>
          item.semanticKind === "assistant_message" && item.markdown.text === historicalProviderReply);
        expect(answer).toBeDefined();
        expect(observed.baseline.turnsById[answer!.backendTurnId]?.status).toBe("completed");
        await observed.handle.history({ limit: 10 });
        expect(observed.proofs()).toEqual([]);
      } finally { await observed.close(); }
    });
  });
}
