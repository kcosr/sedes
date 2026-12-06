import { afterEach, describe, expect, it, vi } from "vitest";
import type { RealtimeDelegationSpeech } from "../../src/shared/protocol/application-preferences.js";
import { MAX_PENDING_VOICE_REQUESTS } from "../../src/server/domain/realtime-voice-reply-tools-port.js";
import type { RealtimeVoiceToolAdmission, RealtimeVoiceToolDelivery } from "../../src/server/domain/realtime-voice-thread-port.js";
import { RealtimeVoiceToolConversation } from "../../src/server/domain/realtime-voice-tool-conversation.js";

type Options = ConstructorParameters<typeof RealtimeVoiceToolConversation>[0];

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(delegationSpeech: RealtimeDelegationSpeech = "all_since_last_delegation", acknowledgeHandoffs = false) {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const lifetime = new AbortController();
  const admit = vi.fn<Options["admit"]>().mockResolvedValue({ status: "admitted", mode: "steer" });
  const send = vi.fn<Options["send"]>();
  const disconnect = vi.fn<Options["disconnect"]>();
  const delivery = new Map<string, RealtimeVoiceToolDelivery>();
  const conversation = new RealtimeVoiceToolConversation({
    canSubmitResult: () => true,
    delegationSpeech, acknowledgeHandoffs, signal: lifetime.signal, admit, send, disconnect,
    readDelivery: requestId => delivery.get(requestId) ?? "pending",
  });
  function transcript(eventId: string, delta: string, startMs: number, endMs: number) {
    conversation.receive({ type: "session.input_transcript.delta", event_id: eventId, delta, start_ms: startMs, end_ms: endMs });
  }
  function delegate(id: string, offsetMs: number) {
    conversation.receive({ type: "session.delegation.created", offset_ms: offsetMs, delegation: { target: "client", id } });
  }
  return {
    admit, send, disconnect, conversation, delivery, lifetime, transcript, delegate,
    say(id: string, text: string, offsetMs: number) {
      transcript(`speech-${id}`, text, offsetMs - 200, offsetMs - 50);
      delegate(id, offsetMs);
    },
    requestIds() { return admit.mock.calls.map(([requestId]) => requestId); },
    spoken() { return send.mock.calls.map(([event]) => event).filter(event => event.type === "session.commentary.append"); },
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("Realtime agent tool replies", () => {
  it.each(["submit", "steer", "queue"] as const)("requests a short acknowledgment only after %s is accepted", async mode => {
    const f = fixture("latest_utterance", true);
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockReturnValueOnce(admission.promise);
    f.say("build", "Build the project.", 500);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "build", content: "",
    }));

    await vi.advanceTimersByTimeAsync(500);
    expect(f.admit).toHaveBeenCalledOnce();
    expect(f.spoken()).toEqual([]);
    admission.resolve({ status: "admitted", mode });
    await vi.advanceTimersByTimeAsync(0);

    expect(f.send.mock.calls.map(([event]) => event.type)).toEqual([
      "session.thinking.append", "session.thinking.append", "session.commentary.append",
    ]);
    expect(f.spoken()).toMatchObject([{ delegation_id: "build", content: "Handoff accepted." }]);
    expect(f.conversation.awaitingReply).toBe(true);
  });

  it("acknowledges a burst of accepted Steers once and acknowledges later work separately", async () => {
    const f = fixture("latest_utterance", true);
    f.say("build", "Build the project.", 500);
    await vi.advanceTimersByTimeAsync(500);
    f.say("test", "Run the tests.", 2_500);
    await vi.advanceTimersByTimeAsync(500);
    f.say("check", "Check the logs.", 4_500);
    await vi.advanceTimersByTimeAsync(500);

    expect(f.admit).toHaveBeenCalledTimes(3);
    expect(f.spoken()).toMatchObject([{ delegation_id: "build", content: "Handoff accepted." }]);

    await vi.advanceTimersByTimeAsync(1_000);
    f.say("report", "Prepare a report.", 6_500);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.spoken()).toMatchObject([
      { delegation_id: "build", content: "Handoff accepted." },
      { delegation_id: "report", content: "Handoff accepted." },
    ]);
    f.conversation.close();
  });

  it("keeps an acknowledgment out of a follow-up already in progress", async () => {
    const f = fixture("latest_utterance", true);
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockReturnValueOnce(admission.promise);
    f.send.mockImplementation(event => {
      if (event.type === "session.commentary.append" && event.delegation_id === "build" && event.content === "Handoff accepted.") {
        f.conversation.receive({
          type: "session.output_transcript.delta", event_id: "ack", delta: "Got it.", start_ms: 2_200, end_ms: 2_430,
        });
      }
    });
    f.say("build", "Build the project.", 500);
    await vi.advanceTimersByTimeAsync(500);
    f.transcript("followup-start", "Run the", 1_900, 2_100);
    admission.resolve({ status: "admitted", mode: "steer" });
    await vi.advanceTimersByTimeAsync(0);
    f.transcript("followup-finish", " tests.", 2_450, 2_750);
    f.delegate("test", 2_850);
    await vi.advanceTimersByTimeAsync(500);

    expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build the project.", "Run the tests."]);
    expect(f.spoken()).toMatchObject([{ delegation_id: "test", content: "Handoff accepted." }]);
    f.conversation.close();
  });

  it("acknowledges accepted work when the next handoff is already waiting for admission", async () => {
    const f = fixture("latest_utterance", true);
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockReturnValueOnce(admission.promise);
    f.say("build", "Build the project.", 500);
    f.say("test", "Run the tests.", 2_500);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.admit).toHaveBeenCalledOnce();
    admission.resolve({ status: "admitted", mode: "steer" });
    await vi.advanceTimersByTimeAsync(0);

    expect(f.admit).toHaveBeenCalledTimes(2);
    expect(f.spoken()).toMatchObject([{ delegation_id: "build", content: "Handoff accepted." }]);
    f.conversation.close();
  });

  it("acknowledges accepted work after a duplicate handoff", async () => {
    const f = fixture("latest_utterance", true);
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockReturnValueOnce(admission.promise);
    f.transcript("opening", "Build", 100, 230);
    f.delegate("build", 300);
    f.transcript("tail", " the project.", 320, 900);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Build the project.");

    f.delegate("duplicate", 1_100);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "duplicate", content: expect.stringContaining("overlaps"),
    }));

    admission.resolve({ status: "admitted", mode: "steer" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.admit).toHaveBeenCalledOnce();
    expect(f.spoken()).toMatchObject([{ delegation_id: "build", content: "Handoff accepted." }]);
    f.conversation.close();
  });

  it("acknowledges accepted work even if a later handoff asks for a repeat", async () => {
    const f = fixture("latest_utterance", true);
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockReturnValueOnce(admission.promise);
    f.say("build", "Build the project.", 500);
    await vi.advanceTimersByTimeAsync(500);
    f.delegate("unmatched", 2_500);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.admit).toHaveBeenCalledOnce();

    admission.resolve({ status: "admitted", mode: "steer" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spoken()).toMatchObject([
      { delegation_id: "unmatched", content: expect.stringMatching(/repeat/i) },
      { delegation_id: "build", content: "Handoff accepted." },
    ]);
    f.conversation.close();
  });

  it.each([
    ["cancelled", /cancelled/],
    ["not_sent", /couldn't deliver/],
    ["unconfirmed", /could not confirm/],
  ] as const)("skips acknowledgment when delivery is already %s", async (status, problem) => {
    const f = fixture("latest_utterance", true);
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockReturnValueOnce(admission.promise);
    f.say("build", "Build the project.", 500);
    await vi.advanceTimersByTimeAsync(500);
    f.delivery.set(f.requestIds()[0]!, status);
    admission.resolve({ status: "admitted", mode: "queue" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spoken()).toMatchObject([{ delegation_id: "build", content: expect.stringMatching(problem) }]);

    f.say("test", "Run the tests.", 2_500);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.spoken()).toHaveLength(2);
    expect(f.spoken()[1]).toMatchObject({ delegation_id: "test", content: "Handoff accepted." });
    f.conversation.close();
  });

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "seals later speech without waiting for slow admission using %s",
    async mode => {
      const f = fixture(mode);
      const first = deferred<RealtimeVoiceToolAdmission>();
      f.admit.mockImplementationOnce(() => first.promise);
      f.transcript("first-opening", "Build", 100, 200);
      f.delegate("build", 300);
      f.delegate("tests", 2_100);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("second-late", "Run the suite.", 1_900, 2_050);
      f.transcript("first-late", " the project.", 200, 280);

      await vi.advanceTimersByTimeAsync(750);
      expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build the project."]);
      await vi.advanceTimersByTimeAsync(2_000);
      first.resolve({ status: "admitted", mode: "submit" });
      await vi.advanceTimersByTimeAsync(0);

      expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build the project.", "Run the suite."]);
      expect(f.send.mock.calls.map(([event]) => [event.type, event.delegation_id, event.content])).toEqual([
        ["session.thinking.append", "build", ""],
        ["session.thinking.append", "tests", ""],
        ["session.thinking.append", "build", "Request accepted for delivery to the default thread."],
        ["session.thinking.append", "tests", "Request accepted as a Steer to the default thread."],
      ]);
      expect(f.conversation.awaitingReply).toBe(true);
    },
  );

  it.each([
    ["latest_utterance", "before"],
    ["latest_utterance", "after"],
    ["all_since_last_delegation", "before"],
    ["all_since_last_delegation", "after"],
  ] as const)(
    "separates closely spaced requests using %s when the second handoff arrives %s the normal wait",
    async (mode, arrives) => {
      const f = fixture(mode);
      f.transcript("first", "Build the project.", 100, 1_000);
      f.delegate("build", 1_100);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("second", "Run the tests.", 1_500, 2_500);
      if (arrives === "before") f.delegate("test", 2_600);

      await vi.advanceTimersByTimeAsync(250);
      if (arrives === "after") {
        expect(f.admit).not.toHaveBeenCalled();
        f.delegate("test", 2_600);
      }
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Build the project.");
      await vi.advanceTimersByTimeAsync(500);

      expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build the project.", "Run the tests."]);
      expect(f.spoken()).toEqual([]);
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "waits for a competing handoff and includes a lone request's continuation once using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("opening", "Delete", 100, 250);
      f.delegate("delete", 300);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("tail", " the temp files.", 320, 900);

      await vi.advanceTimersByTimeAsync(1_749);
      expect(f.admit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Delete the temp files.");

      f.delegate("covered", 1_100);
      f.say("fresh", "Run the tests.", 2_700);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Delete the temp files.", "Run the tests."]);
      expect(f.spoken()).toEqual([]);
      expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
        type: "session.thinking.append", delegation_id: "covered", content: expect.stringContaining("overlaps"),
      }));
    },
  );

  it.each([
    ["latest_utterance", "near the deadline"],
    ["latest_utterance", "beyond the continuation window"],
    ["all_since_last_delegation", "near the deadline"],
    ["all_since_last_delegation", "beyond the continuation window"],
  ] as const)(
    "preserves all speech for a late second handoff using %s when its transcript continues %s",
    async (mode, continuation) => {
      const f = fixture(mode);
      f.transcript("first", "Build the project.", 100, 1_000);
      f.delegate("build", 1_100);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("second-start", "Run", 1_300, 1_500);

      if (continuation === "near the deadline") await vi.advanceTimersByTimeAsync(1_500);
      f.transcript("second-middle", " the integration", 1_500, 2_350);
      if (continuation === "beyond the continuation window") f.transcript("second-end", " tests.", 2_350, 3_900);
      await vi.advanceTimersByTimeAsync(continuation === "near the deadline" ? 250 : 1_750);

      expect(f.admit).not.toHaveBeenCalled();
      expect(f.spoken()).toMatchObject([{ delegation_id: "build", content: expect.stringContaining("repeat") }]);

      f.delegate("test", 4_200);
      if (continuation === "near the deadline") {
        await vi.advanceTimersByTimeAsync(250);
        f.transcript("second-end", " tests.", 2_350, 3_900);
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Run the integration tests.");
      expect(f.spoken()).toHaveLength(1);
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "omits a declined continuation when the caller repeats after a pause using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("first", "Build the project.", 100, 1_000);
      f.delegate("first", 1_100);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("declined-start", "Run the", 1_300, 1_500);
      await vi.advanceTimersByTimeAsync(1_500);
      f.transcript("declined-middle", " integration", 1_500, 2_300);
      await vi.advanceTimersByTimeAsync(250);
      expect(f.admit).not.toHaveBeenCalled();
      expect(f.spoken()).toMatchObject([{ delegation_id: "first", content: expect.stringContaining("repeat") }]);

      f.transcript("fresh", "Run only the unit tests.", 5_000, 7_000);
      f.delegate("retry", 7_100);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("old-end", " slow jobs.", 3_500, 3_700);
      f.transcript("old-bridge", " tests including the", 2_300, 3_200);
      await vi.advanceTimersByTimeAsync(250);
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Run only the unit tests.");
      expect(f.spoken()).toHaveLength(1);
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "withholds a close suffix that arrived after a presumed complete continuation using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("first", "Build the project.", 100, 1_000);
      f.delegate("build", 1_100);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("second-start", " Then run", 1_300, 1_500);
      await vi.advanceTimersByTimeAsync(1_750);
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Build the project. Then run");

      f.transcript("second-end", " the integration tests.", 1_550, 3_300);
      f.delegate("test", 3_400);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.admit).toHaveBeenCalledTimes(1);
      expect(f.spoken()).toMatchObject([{ delegation_id: "test", content: expect.stringMatching(/overlap.*check your default thread/i) }]);

      f.say("fresh", "Check the logs.", 4_800);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build the project. Then run", "Check the logs."]);
      expect(f.spoken()).toHaveLength(1);
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "does not delay the first request when the later speech arrives after it settles using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("first", "Build the project.", 100, 1_000);
      f.delegate("build", 1_100);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Build the project.");

      f.transcript("second", "Run the tests.", 1_500, 2_500);
      f.delegate("test", 2_600);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build the project.", "Run the tests."]);
      expect(f.spoken()).toEqual([]);
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "includes a late fragment crossing just one offset using %s and settles it once",
    async mode => {
      const f = fixture(mode);
      f.transcript("opening", "Build", 100, 250);
      f.delegate("build", 300);
      await vi.advanceTimersByTimeAsync(250);
      f.transcript("tail", " the project.", 270, 600);
      f.transcript("tail", " the project.", 270, 600);
      f.transcript("next", "Run the tests.", 600, 750);
      f.delegate("test", 800);

      await vi.advanceTimersByTimeAsync(500);
      expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build the project.", "Run the tests."]);
      expect(f.spoken()).toEqual([]);
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "declines and fences a fragment that crosses two known handoff offsets using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("opening", "Build", 100, 250);
      f.delegate("build", 300);
      f.delegate("ambiguous", 700);
      f.transcript("tail", " the project.", 270, 800);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(f.admit).not.toHaveBeenCalled();
      expect(f.spoken()).toMatchObject([
        { delegation_id: "build", content: expect.stringMatching(/repeat/i) },
        { delegation_id: "ambiguous", content: expect.stringMatching(/repeat/i) },
      ]);
      f.say("later", "Check the logs.", 2_600);
      await vi.advanceTimersByTimeAsync(500);
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Check the logs.");
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "quietly closes a later handoff inside a fragment already assigned to the first using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("opening", "Build", 100, 250);
      f.delegate("build", 300);
      f.transcript("tail", " the project.", 270, 800);
      await vi.advanceTimersByTimeAsync(500);

      f.delegate("covered", 700);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Build the project.");
      expect(f.spoken()).toEqual([]);
      expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
        type: "session.thinking.append", delegation_id: "covered", content: expect.stringContaining("overlaps"),
      }));
    },
  );

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "keeps a second handoff quiet when its only fragment was delivered with the first using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("opening", "Build", 100, 250);
      f.delegate("build", 300);
      f.transcript("tail", " the project.", 270, 600);
      f.delegate("covered", 750);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Build the project.");
      expect(f.spoken()).toEqual([]);
      expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
        type: "session.thinking.append", delegation_id: "covered", content: expect.stringContaining("overlaps"),
      }));
    },
  );

  it("ignores a late old tail when the latest utterance is well separated from it", async () => {
    const f = fixture("latest_utterance");
    f.transcript("first", "Build.", 100, 200);
    f.delegate("build", 300);
    await vi.advanceTimersByTimeAsync(500);

    f.transcript("late-old-tail", "Old tail.", 250, 600);
    f.transcript("new", "Run the tests.", 5_000, 5_800);
    f.delegate("test", 6_000);
    await vi.advanceTimersByTimeAsync(500);

    expect(f.admit.mock.calls.map(([, text]) => text)).toEqual(["Build.", "Run the tests."]);
    expect(f.spoken()).toEqual([]);
  });

  it.each(["latest_utterance", "all_since_last_delegation"] as const)(
    "asks for a repeat of new speech that could continue a genuinely late crossing fragment using %s",
    async mode => {
      const f = fixture(mode);
      f.transcript("first", "Build.", 100, 200);
      f.delegate("build", 300);
      await vi.advanceTimersByTimeAsync(500);
      f.transcript("late-old-tail", "Old tail.", 250, 600);
      f.transcript("new", "Run the tests.", 650, 800);
      f.delegate("test", 900);
      await vi.advanceTimersByTimeAsync(500);

      expect(f.admit).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Build.");
      expect(f.spoken()).toMatchObject([{ delegation_id: "test", content: expect.stringMatching(/repeat/i) }]);
    },
  );

  it("keeps delivered requests available across later turns and emits one grouped result", async () => {
    const f = fixture();
    f.say("first", "Build the project.", 500);
    f.say("second", "Run the tests.", 2_500);
    await vi.advanceTimersByTimeAsync(500);
    const [first, second] = f.requestIds();
    for (const id of f.requestIds()) f.delivery.set(id, "delivered");
    await vi.advanceTimersByTimeAsync(21_000);
    f.delivery.clear();
    expect(f.spoken()).toEqual([]);
    expect(f.conversation.listPending()).toEqual({
      requests: [{ requestId: first, text: "Build the project." }, { requestId: second, text: "Run the tests." }],
    });

    const receipts = await Promise.all([
      f.conversation.submitResult([first!, second!], "The build and tests passed."),
      f.conversation.submitResult([second!, first!], "The build and tests passed."),
    ]);
    expect(receipts).toEqual([{ status: "submitted" }, { status: "submitted" }]);
    expect(f.spoken()).toHaveLength(1);
    const [spoken] = f.spoken();
    expect(spoken).toMatchObject({ content: "The build and tests passed." });
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "session.thinking.append",
      delegation_id: spoken?.delegation_id === "first" ? "second" : "first",
      content: expect.stringContaining("combined answer"),
    }));
    expect(f.conversation.listPending()).toEqual({ requests: [] });
    expect(f.conversation.awaitingReply).toBe(true);
    f.conversation.observeFreshTranscript();
    expect(f.conversation.awaitingReply).toBe(false);
    await expect(f.conversation.submitResult([first!], "Different result")).rejects.toMatchObject({ code: "conflict" });
  });

  it("checks all grouped IDs before claiming them and permits a fast retry after exact delivery", async () => {
    const f = fixture("all_since_last_delegation", true);
    const secondAdmission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockResolvedValueOnce({ status: "admitted", mode: "submit" })
      .mockImplementationOnce(() => secondAdmission.promise);
    f.say("first", "Build.", 500);
    await vi.advanceTimersByTimeAsync(500);
    f.say("second", "Test.", 2_500);
    await vi.advanceTimersByTimeAsync(500);
    const [first, second] = f.requestIds();
    f.delivery.set(first!, "delivered");

    await expect(f.conversation.submitResult([first!, second!], "Done"))
      .rejects.toMatchObject({ code: "invalid_transition", retryable: true });
    expect(f.conversation.listPending()).toEqual({ requests: [{ requestId: first, text: "Build." }] });
    expect(f.spoken()).toMatchObject([{ delegation_id: "first", content: "Handoff accepted." }]);

    f.delivery.set(second!, "delivered");
    await expect(f.conversation.submitResult([first!, second!], "Done")).resolves.toEqual({ status: "submitted" });
    secondAdmission.resolve({ status: "admitted", mode: "steer" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spoken().map(event => event.content)).toEqual(["Handoff accepted.", "Done"]);
    expect(f.conversation.listPending()).toEqual({ requests: [] });
  });

  it("keeps a request replyable when exact delivery is already known before an uncertain admission outcome", async () => {
    const f = fixture();
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockImplementationOnce(() => admission.promise);
    f.say("sent", "Build.", 500);
    await vi.advanceTimersByTimeAsync(500);
    const [requestId] = f.requestIds();
    f.delivery.set(requestId!, "delivered");

    admission.resolve({ status: "unconfirmed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spoken()).toEqual([]);
    expect(f.conversation.awaitingReply).toBe(true);
    await expect(f.conversation.submitResult([requestId!], "Done")).resolves.toEqual({ status: "submitted" });
  });

  it("bounds one explicit result to 500 tokens and never replays a failed transport write", async () => {
    const f = fixture();
    f.say("sent", "Build.", 500);
    f.say("next", "Test.", 2_500);
    await vi.advanceTimersByTimeAsync(500);
    const [first, second] = f.requestIds();
    f.delivery.set(first!, "delivered");
    f.delivery.set(second!, "delivered");
    const atLimit = " check".repeat(500);
    await expect(f.conversation.submitResult([first!], atLimit + " check")).resolves.toEqual({ status: "submitted" });
    expect(f.spoken()).toMatchObject([{ delegation_id: "sent", content: atLimit }]);

    f.send.mockImplementationOnce(() => { throw new Error("write failed"); });
    await expect(f.conversation.submitResult([second!], "Done")).rejects.toMatchObject({ code: "not_found" });
    await expect(f.conversation.submitResult([second!], "Done")).rejects.toMatchObject({ code: "not_found" });
    expect(f.disconnect).toHaveBeenCalledTimes(1);
    expect(f.spoken()).toHaveLength(2);
  });

  it("keeps uncertain deliveries pending and reports a cancelled queue item exactly once", async () => {
    const f = fixture();
    f.say("queue", "Build.", 500);
    await vi.advanceTimersByTimeAsync(500);
    const [requestId] = f.requestIds();
    f.delivery.set(requestId!, "unconfirmed");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.spoken()).toMatchObject([{ delegation_id: "queue", content: expect.stringMatching(/confirm delivery/) }]);
    f.delivery.set(requestId!, "cancelled");
    expect(f.conversation.listPending()).toEqual({ requests: [] });
    expect(f.spoken()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.spoken()).toMatchObject([
      { delegation_id: "queue", content: expect.stringMatching(/confirm delivery/) },
      { delegation_id: "queue", content: expect.stringMatching(/cancelled/) },
    ]);
    expect(f.conversation.awaitingReply).toBe(false);
    await expect(f.conversation.submitResult([requestId!], "Done")).rejects.toMatchObject({ code: "not_found" });
  });

  it("reports unavailable reply tools once and releases the undelivered request", async () => {
    const f = fixture("all_since_last_delegation", true);
    f.admit.mockResolvedValueOnce({ status: "reply_tools_unavailable" });
    f.say("tools", "Build.", 500);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(f.spoken()).toMatchObject([{ delegation_id: "tools", content: expect.stringMatching(/unavailable.*agent tools/i) }]);
    expect(f.conversation.listPending()).toEqual({ requests: [] });
    expect(f.conversation.awaitingReply).toBe(false);
  });

  it("rejects excess pending requests and fences their speech before admitting another", async () => {
    const f = fixture();
    for (let index = 0; index < MAX_PENDING_VOICE_REQUESTS; index++) {
      f.say(`wanted-${index}`, `Wanted request ${index}.`, 500 + 3_000 * index);
    }
    f.say("refused-first", "This request won't be sent.", 26_500);
    f.say("refused-last", "Neither will this one", 29_500);
    f.transcript("refused-tail", " including the late tail.", 29_470, 29_950);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.admit).toHaveBeenCalledTimes(MAX_PENDING_VOICE_REQUESTS);
    expect(f.spoken()).toMatchObject([
      { delegation_id: "refused-first", content: expect.stringMatching(/too many pending/) },
      { delegation_id: "refused-last", content: expect.stringMatching(/too many pending/) },
    ]);

    const [first] = f.requestIds();
    f.delivery.set(first!, "delivered");
    await f.conversation.submitResult([first!], "Done");
    f.say("accepted", "This is fresh.", 32_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.admit).toHaveBeenLastCalledWith(expect.any(String), "This is fresh.");
  });

  it("abandons results when the caller authority or call lifetime expires before sending", async () => {
    const f = fixture();
    f.say("live", "Build.", 500);
    await vi.advanceTimersByTimeAsync(500);
    const [requestId] = f.requestIds();
    f.delivery.set(requestId!, "delivered");
    const caller = new AbortController();
    const result = f.conversation.submitResult([requestId!], "Done", caller.signal);
    caller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(f.conversation.listPending().requests).toHaveLength(1);

    const afterEnd = f.conversation.submitResult([requestId!], "Done");
    f.lifetime.abort();
    f.conversation.close();
    await expect(afterEnd).rejects.toMatchObject({ code: "not_found" });
    expect(f.spoken()).toEqual([]);
    expect(f.conversation.listPending()).toEqual({ requests: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves an in-flight admission quiet after hangup", async () => {
    const f = fixture("latest_utterance", true);
    const admission = deferred<RealtimeVoiceToolAdmission>();
    f.admit.mockReturnValueOnce(admission.promise);
    f.say("build", "Build the project.", 500);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.admit).toHaveBeenCalledOnce();

    f.lifetime.abort();
    f.conversation.close();
    admission.resolve({ status: "admitted", mode: "steer" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spoken()).toEqual([]);
  });
});
