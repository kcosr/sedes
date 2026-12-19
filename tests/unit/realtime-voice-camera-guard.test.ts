import { afterEach, describe, expect, it, vi } from "vitest";
import type { RealtimeDelegationSpeech, RealtimeReplyMode } from "../../src/shared/protocol/application-preferences.js";
import { RealtimeVoiceConversation } from "../../src/server/domain/realtime-voice-conversation.js";
import { MAX_PENDING_VOICE_REQUESTS } from "../../src/server/domain/realtime-voice-reply-tools-port.js";
import { RealtimeVoiceToolConversation } from "../../src/server/domain/realtime-voice-tool-conversation.js";
import type { RealtimeVoiceToolAdmission, RealtimeVoiceTurnOutcome } from "../../src/server/domain/realtime-voice-thread-port.js";

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(replyMode: RealtimeReplyMode, delegationSpeech: RealtimeDelegationSpeech, acknowledgeHandoffs = false) {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const spoken: unknown[] = [];
  const suppressed: unknown[] = [];
  const updates: Readonly<Record<string, unknown>>[] = [];
  const shared = {
    signal: new AbortController().signal, cameraCapable: true, delegationSpeech, disconnect: vi.fn(),
    send(event: Readonly<Record<string, unknown>>) {
      if (event.content !== "") updates.push(event);
      if (event.type === "session.commentary.append") spoken.push(event.content);
      if (event.type === "session.thinking.append" && event.content === "") suppressed.push(event.delegation_id);
    },
  };
  const submit = vi.fn<ConstructorParameters<typeof RealtimeVoiceConversation>[0]["submit"]>()
    .mockResolvedValue({ status: "completed", text: "Done." });
  const admit = vi.fn<ConstructorParameters<typeof RealtimeVoiceToolConversation>[0]["admit"]>()
    .mockResolvedValue({ status: "admitted", mode: "submit" });
  const conversation = replyMode === "automatic"
    ? new RealtimeVoiceConversation({ ...shared, submit })
    : new RealtimeVoiceToolConversation({
      ...shared, admit, acknowledgeHandoffs, canSubmitResult: () => true, readDelivery: () => "delivered",
    });
  let sequence = 0;
  return {
    conversation, submit, admit, spoken, suppressed,
    expectQuiet(...ids: string[]) {
      for (const id of ids) expect(updates.filter(event => event.delegation_id === id)).toMatchObject([{
        type: "session.thinking.append", content: expect.stringMatching(/nothing was sent.*silently/i),
      }]);
    },
    expectBusy(id: string) {
      expect(updates.filter(event => event.delegation_id === id)).toMatchObject([{
        type: "session.commentary.append", content: expect.stringMatching(/(?:wasn't sent|too many pending).*repeat/i),
      }]);
    },
    sent: () => replyMode === "automatic"
      ? submit.mock.calls.map(([text]) => text) : admit.mock.calls.map(([, text]) => text),
    speech(delta: string, start_ms: number, end_ms: number, role: "input" | "output" = "input") {
      conversation.receive({ type: `session.${role}_transcript.delta`, event_id: String(++sequence), delta, start_ms, end_ms });
    },
    delegate(offset_ms: number) {
      const id = String(++sequence);
      conversation.receive({ type: "session.delegation.created", offset_ms, delegation: { target: "client", id } });
      return id;
    },
  };
}

afterEach(() => { vi.useRealTimers(); });

describe.each(["automatic", "agent_tool"] as const)("camera guard with %s replies", replyMode => {
  describe.each(["latest_utterance", "all_since_last_delegation"] as const)("%s", selection => {
    it("quietly closes empty, stale and already answered handoffs from the first Share through standby", async () => {
      const f = fixture(replyMode, selection);
      f.speech("What color is it?", 100, 300);
      f.speech("Blue.", 320, 440, "output");
      f.conversation.enableCameraGuard();
      const answered = f.delegate(500);
      await vi.advanceTimersByTimeAsync(2_000);

      f.conversation.receive({ type: "session.paused" });
      f.conversation.receive({ type: "session.resumed" });
      const empty = f.delegate(1_000);
      await vi.advanceTimersByTimeAsync(2_000);
      f.speech("An old remark.", 1_200, 1_400);
      f.speech(" ", 2_600, 2_800);
      const stale = f.delegate(2_901);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(f.sent()).toEqual([]);
      expect(f.spoken).toEqual([]);
      f.expectQuiet(answered, empty, stale);
      f.speech("Check the logs.", 3_000, 3_600);
      f.delegate(5_100);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.sent()).toEqual(["Check the logs."]);
    });

    it("recognizes a late terse answer without punctuation and leaves later speech for its own handoff", async () => {
      const f = fixture(replyMode, selection);
      f.conversation.enableCameraGuard();
      f.speech("Which switch?", 100, 300);
      const id = f.delegate(600);
      await vi.advanceTimersByTimeAsync(250);
      f.speech("42", 320, 480, "output");
      f.speech("Check the build.", 700, 1_000);
      await vi.advanceTimersByTimeAsync(1_750);
      expect(f.sent()).toEqual([]);
      expect(f.spoken).toEqual([]);
      f.expectQuiet(id);

      f.delegate(1_100);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.sent()).toEqual(["Check the build."]);
    });

    it("keeps a new spoken handoff while a silent handoff is still waiting for transcripts", async () => {
      const f = fixture(replyMode, selection);
      f.conversation.enableCameraGuard();
      const silent = f.delegate(500);
      await vi.advanceTimersByTimeAsync(250);
      f.speech("Check the logs.", 700, 1_000);
      f.delegate(1_100);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.sent()).toEqual(["Check the logs."]);
      expect(f.spoken).not.toContainEqual(expect.stringMatching(/repeat/i));
      f.expectQuiet(silent);
    });

    it("asks for a repeat if a late fragment overlaps the end of a silent interval", async () => {
      const f = fixture(replyMode, selection);
      f.conversation.enableCameraGuard();
      f.delegate(500);
      await vi.advanceTimersByTimeAsync(2_000);
      f.speech(" the build.", 700, 950);
      f.delegate(1_000);
      f.speech("Check", 400, 750);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.sent()).toEqual([]);
      expect(f.spoken).toContainEqual(expect.stringMatching(/repeat/i));
    });

    it("waits for late fresh speech, keeping the selected grouping and ignoring subsequent replies", async () => {
      const f = fixture(replyMode, selection);
      f.conversation.enableCameraGuard();
      f.speech("Earlier aside.", 100, 300);
      f.speech("I see.", 450, 950, "output");
      f.delegate(3_000);
      await vi.advanceTimersByTimeAsync(800);
      f.speech(" Check the build.", 2_100, 2_600);
      f.speech(" ", 2_650, 2_820, "output");
      f.speech("The last task succeeded.", 3_050, 3_700, "output");
      await vi.advanceTimersByTimeAsync(500);
      expect(f.sent()).toEqual([
        selection === "latest_utterance" ? "Check the build." : "Earlier aside. Check the build.",
      ]);
    });

    it("accepts straddling speech and still requests a shorter repeat for clipped input", async () => {
      const f = fixture(replyMode, selection);
      f.conversation.enableCameraGuard();
      f.speech("Run the tests.", 120, 680);
      f.delegate(400);
      await vi.advanceTimersByTimeAsync(500);
      f.speech("x".repeat(4_001), 900, 1_800);
      f.delegate(2_000);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.sent()).toEqual(["Run the tests."]);
      expect(f.spoken.at(-1)).toMatch(/too long.*repeat/i);
    });

    it("rejects speech overlapping two handoffs without submitting a partial request", async () => {
      const f = fixture(replyMode, selection);
      f.conversation.enableCameraGuard();
      f.delegate(400);
      f.delegate(600);
      f.speech("Check the build and report it.", 100, 700);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.sent()).toEqual([]);
      expect(f.spoken).toContainEqual(expect.stringMatching(/repeat/i));
    });
  });

  it("keeps the All speech budget separate from assistant transcript fragments", async () => {
    const f = fixture(replyMode, "all_since_last_delegation");
    f.conversation.enableCameraGuard();
    f.speech("The context.", 100, 200);
    for (let i = 1; i <= 150; i++) f.speech("Answer.", i * 500, i * 500 + 450, "output");
    f.speech(" Check the build.", 76_000, 76_500);
    f.delegate(76_550);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.sent()).toEqual(["The context. Check the build."]);
  });

  it("does not use a new utterance at the next interval boundary to admit older words", async () => {
    const f = fixture(replyMode, "all_since_last_delegation");
    f.conversation.enableCameraGuard();
    f.speech("An earlier remark.", 100, 200);
    f.delegate(4_500);
    f.speech("Check the logs.", 4_500, 4_900);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.sent()).toEqual([]);
    expect(f.spoken).toEqual([]);
    f.delegate(5_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.sent()).toEqual(["Check the logs."]);
  });

  it("keeps a pre-Share All speech request that is still waiting for its transcript", async () => {
    const f = fixture(replyMode, "all_since_last_delegation");
    f.delegate(4_500);
    f.conversation.enableCameraGuard();
    await vi.advanceTimersByTimeAsync(250);
    f.speech("An earlier question.", 100, 200);
    f.speech("Answer.", 300, 700, "output");
    await vi.advanceTimersByTimeAsync(500);
    expect(f.sent()).toEqual(["An earlier question."]);
  });
});

it.each(["latest_utterance", "all_since_last_delegation"] as const)(
  "keeps a silent trigger quiet while Automatic replies is busy with %s", async selection => {
    const f = fixture("automatic", selection);
    const reply = deferred<RealtimeVoiceTurnOutcome>();
    f.submit.mockReturnValueOnce(reply.promise);
    f.conversation.enableCameraGuard();
    f.speech("Build.", 100, 250);
    f.delegate(300);
    await vi.advanceTimersByTimeAsync(500);
    const silent = f.delegate(800);
    expect(f.suppressed).toContain(silent);
    expect(f.spoken).toEqual([]);
    f.speech("Run the tests.", 1_100, 1_500);
    f.delegate(1_600);
    expect(f.spoken).toEqual([expect.stringMatching(/wasn't sent.*repeat/i)]);
    reply.resolve({ status: "completed", text: "Done." });
    await vi.advanceTimersByTimeAsync(0);
    f.delegate(1_700);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.sent()).toEqual(["Build."]);
    f.expectQuiet(silent);
  },
);

it.each(["latest_utterance", "all_since_last_delegation"] as const)(
  "keeps an Automatic continuation across a silent second handoff with %s", async selection => {
    const f = fixture("automatic", selection);
    f.conversation.enableCameraGuard();
    f.speech("Check the build", 100, 250);
    f.delegate(300);
    const silent = f.delegate(600);
    await vi.advanceTimersByTimeAsync(250);
    f.speech(" on staging.", 400, 800);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.sent()).toEqual(["Check the build on staging."]);
    f.expectQuiet(silent);
  },
);

it("settles the first request before a silent busy handoff with the same deadline", async () => {
  const f = fixture("automatic", "all_since_last_delegation");
  f.conversation.enableCameraGuard();
  f.speech("Check the build", 100, 250);
  f.delegate(300);
  const silent = f.delegate(600);
  await vi.advanceTimersByTimeAsync(400);
  f.speech(" on", 400, 550);
  await vi.advanceTimersByTimeAsync(400);
  f.speech(" the", 550, 620);
  await vi.advanceTimersByTimeAsync(400);
  f.speech(" staging", 700, 800);
  await vi.advanceTimersByTimeAsync(400);
  f.speech(" machine.", 850, 1_000);
  await vi.advanceTimersByTimeAsync(400);
  expect(f.sent()).toEqual(["Check the build on the staging machine."]);
  f.expectQuiet(silent);
});

it.each(["latest_utterance", "all_since_last_delegation"] as const)(
  "waits for late caller speech and answers before reporting an Automatic busy handoff with %s", async selection => {
    const f = fixture("automatic", selection);
    f.conversation.enableCameraGuard();
    f.submit.mockReturnValueOnce(new Promise(() => {}));
    f.speech("Build.", 100, 250);
    f.delegate(300);
    await vi.advanceTimersByTimeAsync(500);
    const busy = f.delegate(2_000);
    const answered = f.delegate(3_500);
    await vi.advanceTimersByTimeAsync(1_700);
    f.speech("Check the logs.", 1_000, 1_900);
    f.speech("What color?", 2_200, 2_500);
    f.speech("Red", 2_600, 2_750, "output");
    expect(f.spoken).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    f.expectBusy(busy);
    f.expectQuiet(answered);
    expect(f.sent()).toEqual(["Build."]);
    f.conversation.close();
  },
);

it("preserves All speech across a silent trigger while Automatic replies is working", async () => {
  const f = fixture("automatic", "all_since_last_delegation");
  f.conversation.enableCameraGuard();
  const reply = deferred<RealtimeVoiceTurnOutcome>();
  f.submit.mockReturnValueOnce(reply.promise);
  f.speech("Build.", 100, 250);
  f.delegate(300);
  await vi.advanceTimersByTimeAsync(500);
  f.speech("For staging.", 500, 700);
  const silent = f.delegate(3_000);
  await vi.advanceTimersByTimeAsync(2_000);
  f.expectQuiet(silent);
  reply.resolve({ status: "completed", text: "Done." });
  await vi.advanceTimersByTimeAsync(0);
  f.speech(" Check the build.", 3_500, 4_000);
  f.delegate(4_100);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.sent()).toEqual(["Build.", "For staging. Check the build."]);
});

it("cannot replay late busy speech in a newer All speech request when the previous reply finishes early", async () => {
  const f = fixture("automatic", "all_since_last_delegation");
  const reply = deferred<RealtimeVoiceTurnOutcome>();
  f.submit.mockReturnValueOnce(reply.promise);
  f.conversation.enableCameraGuard();
  f.speech("Build.", 100, 250);
  f.delegate(300);
  await vi.advanceTimersByTimeAsync(500);
  const busy = f.delegate(2_000);
  f.speech("Run tests.", 1_100, 1_800);
  reply.resolve({ status: "completed", text: "Done." });
  await vi.advanceTimersByTimeAsync(100);
  f.speech(" Check the logs.", 2_200, 2_600);
  f.delegate(2_800);
  await vi.advanceTimersByTimeAsync(2_000);
  f.expectBusy(busy);
  expect(f.spoken).toContainEqual(expect.stringContaining("the previous one was still running"));
  expect(f.sent()).toEqual(["Build.", "Check the logs."]);
});

it("closes an out-of-order camera handoff with one silent update", async () => {
  const f = fixture("agent_tool", "latest_utterance");
  f.conversation.enableCameraGuard();
  const first = f.delegate(2_000);
  const earlier = f.delegate(1_500);
  await vi.advanceTimersByTimeAsync(2_000);
  f.expectQuiet(earlier, first);
  expect(f.suppressed).toEqual([first]);
  expect(f.sent()).toEqual([]);
});

it("keeps pre-Share Agent tool admissions queued even if Share starts before delivery", async () => {
  const f = fixture("agent_tool", "all_since_last_delegation");
  const first = deferred<RealtimeVoiceToolAdmission>();
  f.admit.mockReturnValueOnce(first.promise);
  f.speech("Build.", 100, 250);
  f.delegate(300);
  f.speech("An old remark.", 1_200, 1_400);
  f.delegate(3_000);
  f.speech("Which switch?", 3_100, 3_300);
  f.delegate(3_800);
  f.speech("Check the logs.", 4_100, 4_300);
  f.delegate(4_400);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.sent()).toEqual(["Build."]);
  f.conversation.enableCameraGuard();
  f.speech("Left.", 3_500, 3_700, "output");
  f.speech("The build succeeded.", 4_500, 5_000, "output");
  first.resolve({ status: "admitted", mode: "submit" });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.sent()).toEqual(["Build.", "An old remark.", "Which switch?", "Check the logs."]);
  expect(f.spoken).toEqual([]);
});

it.each([true, false])("closes an answered post-Share Agent tool request awaiting admission, acknowledgment %s", async acknowledge => {
  const f = fixture("agent_tool", "all_since_last_delegation", acknowledge);
  const first = deferred<RealtimeVoiceToolAdmission>();
  f.admit.mockReturnValueOnce(first.promise);
  f.conversation.enableCameraGuard();
  f.speech("Build.", 100, 250);
  f.delegate(300);
  f.speech("Which switch?", 1_000, 1_300);
  const answered = f.delegate(1_800);
  f.speech("Check the logs.", 2_000, 2_300);
  f.delegate(2_400);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.sent()).toEqual(["Build."]);
  f.speech("Left", 1_500, 1_700, "output");
  f.speech("The build succeeded.", 2_500, 3_000, "output");
  first.resolve({ status: "admitted", mode: "submit" });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.sent()).toEqual(["Build.", "Check the logs."]);
  f.expectQuiet(answered);
});

it.each([true, false])("closes each silent Agent tool handoff once in a burst, acknowledgment %s", async acknowledge => {
  const f = fixture("agent_tool", "all_since_last_delegation", acknowledge);
  f.conversation.enableCameraGuard();
  const burst = MAX_PENDING_VOICE_REQUESTS + 4;
  const ids = Array.from({ length: burst }, (_, index) => f.delegate((index + 1) * 500));
  f.speech("Check the logs.", burst * 500 + 100, burst * 500 + 500);
  f.delegate(burst * 500 + 600);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.sent()).toEqual(["Check the logs."]);
  expect(f.spoken).toEqual([]);
  f.expectQuiet(...ids);
});

it.each([true, false])("preserves handoff acknowledgment %s at the pending request limit", async acknowledge => {
  const f = fixture("agent_tool", "latest_utterance", acknowledge);
  f.conversation.enableCameraGuard();
  for (let i = 1; i <= MAX_PENDING_VOICE_REQUESTS; i++) {
    f.speech("Build.", i * 2_000, i * 2_000 + 300);
    f.delegate(i * 2_000 + 400);
  }
  await vi.advanceTimersByTimeAsync(500);
  const silent = f.delegate((MAX_PENDING_VOICE_REQUESTS + 1) * 2_000);
  expect(f.suppressed.includes(silent)).toBe(!acknowledge);
  const offset = (MAX_PENDING_VOICE_REQUESTS + 2) * 2_000;
  const busy = f.delegate(offset);
  const answered = f.delegate(offset + 1_000);
  await vi.advanceTimersByTimeAsync(1_500);
  f.speech("Check the logs.", offset - 500, offset - 100);
  f.speech("Which color?", offset + 100, offset + 400);
  f.speech("Red", offset + 500, offset + 700, "output");
  expect(f.spoken).toEqual([]);
  await vi.advanceTimersByTimeAsync(2_000);
  f.expectQuiet(silent, answered);
  f.expectBusy(busy);
  expect(f.sent()).toHaveLength(MAX_PENDING_VOICE_REQUESTS);
});
