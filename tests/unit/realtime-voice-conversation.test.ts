import { afterEach, describe, expect, it, vi } from "vitest";
import { RealtimeVoiceConversation } from "../../src/server/domain/realtime-voice-conversation.js";
import type { RealtimeVoiceTurnOutcome } from "../../src/server/domain/realtime-voice-thread-port.js";
import type { RealtimeDelegationSpeech } from "../../src/shared/protocol/application-preferences.js";

type ConversationOptions = ConstructorParameters<typeof RealtimeVoiceConversation>[0];

function fixture(delegationSpeech: RealtimeDelegationSpeech = "all_since_last_delegation") {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const submit = vi.fn<ConversationOptions["submit"]>().mockResolvedValue({ status: "completed", text: "Done." });
  const send = vi.fn<ConversationOptions["send"]>();
  const conversation = new RealtimeVoiceConversation({
    signal: new AbortController().signal,
    delegationSpeech,
    submit,
    send,
    disconnect: vi.fn(),
  });
  return {
    submit,
    send,
    transcript(eventId: string, delta: string, startMs: number, endMs: number, role: "input" | "output" = "input") {
      conversation.receive({ type: `session.${role}_transcript.delta`, event_id: eventId, delta, start_ms: startMs, end_ms: endMs });
    },
    delegate(id: string, offsetMs: number) {
      conversation.receive({ type: "session.delegation.created", offset_ms: offsetMs, delegation: { target: "client", id } });
    },
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("Realtime voice speech selection", () => {
  it.each([
    ["latest_utterance", "Then send it."],
    ["all_since_last_delegation", "Update the report. Then send it."],
  ] as const)("selects transcript around a pause using %s", async (mode, expected) => {
    const f = fixture(mode);
    f.transcript("opening", "Update the report.", 100, 400);
    f.transcript("assistant", "Sure.", 800, 1_300, "output");
    f.transcript("ending", " Then send it.", 2_100, 2_400);
    f.delegate("report", 2_450);

    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith(expected, expect.any(Function));
  });

  it("does not delegate the latest utterance if an assistant turn ended after it", async () => {
    const f = fixture("latest_utterance");
    f.transcript("caller", "What can you do?", 100, 300);
    f.transcript("assistant", "I can relay your requests.", 350, 800, "output");
    f.delegate("stale", 900);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "session.commentary.append", delegation_id: "stale", content: expect.stringContaining("repeat"),
    }));
  });

  it("settles late fragments, including speech across the delegation offset once", async () => {
    const f = fixture();
    f.transcript("opening", "Build", 100, 250);
    f.delegate("build", 300);
    await vi.advanceTimersByTimeAsync(250);
    f.transcript("next", "Check the logs.", 1_400, 1_600);
    f.transcript("straddles", " the project.", 290, 900);
    f.transcript("straddles", " the project.", 290, 900);

    await vi.advanceTimersByTimeAsync(499);
    expect(f.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Build the project.", expect.any(Function));

    f.transcript("late-closed", "The previous request.", 800, 900);
    f.delegate("logs", 1_700);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit.mock.calls.map(([text]) => text)).toEqual(["Build the project.", "Check the logs."]);
  });

  it.each(["latest_utterance", "all_since_last_delegation"] as const)("includes a close continuation after the delegation offset using %s", async mode => {
    const f = fixture(mode);
    f.transcript("opening", "Build", 100, 250);
    f.delegate("build", 300);
    await vi.advanceTimersByTimeAsync(250);
    f.transcript("continuation", " the project.", 320, 900);
    f.transcript("new", "Check the logs.", 1_500, 1_800);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Build the project.", expect.any(Function));

    f.delegate("logs", 1_900);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit.mock.calls.map(([text]) => text)).toEqual(["Build the project.", "Check the logs."]);
  });

  it("uses delivery order for text when fragment timestamps overlap", async () => {
    const f = fixture();
    f.delegate("version", 400);
    f.transcript("prefix", "Test API", 110, 300);
    f.transcript("suffix", " v2.", 100, 360);

    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Test API v2.", expect.any(Function));
  });

  it("closes the audio range when the transcript deadline expires", async () => {
    const f = fixture();
    f.delegate("missing", 300);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ delegation_id: "missing", content: expect.stringContaining("repeat") }));

    f.transcript("too-late", "Old request.", 100, 300);
    f.transcript("new", "New request.", 500, 800);
    f.delegate("new", 900);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("New request.", expect.any(Function));
  });

  it.each(["settling", "awaiting a reply"] as const)("fences a declined handoff and its late continuation while %s", async phase => {
    const f = fixture();
    let finish!: (result: RealtimeVoiceTurnOutcome) => void;
    const reply = new Promise<RealtimeVoiceTurnOutcome>(resolve => { finish = resolve; });
    f.submit.mockImplementationOnce((_text, onAdmitted) => {
      onAdmitted("queue");
      return reply;
    });
    f.transcript("first", "Build the project.", 100, 250);
    f.delegate("build", 300);
    await vi.advanceTimersByTimeAsync(phase === "settling" ? 100 : 500);

    f.transcript("refused", "Run the full suite.", 1_800, 2_100);
    f.delegate("full-suite", 2_150);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      delegation_id: "full-suite", content: expect.stringMatching(/wasn't sent.*repeat/i),
    }));
    await vi.advanceTimersByTimeAsync(250);
    f.transcript("refused-tail", "including the slow lane.", 2_100, 2_150);
    f.transcript("late-continuation", " and publish the results.", 2_200, 2_500);
    f.transcript("fresh", "Check the build log.", 3_400, 3_600);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Build the project.", expect.any(Function));

    finish({ status: "completed", text: "Build passed." });
    await vi.advanceTimersByTimeAsync(0);
    f.transcript("late-refused-tail", "and publish the results.", 2_130, 2_150);
    f.delegate("log", 3_700);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit.mock.calls.map(([text]) => text)).toEqual(["Build the project.", "Check the build log."]);
  });

  it("keeps new speech after the declined continuation window expires", async () => {
    const f = fixture();
    let finish!: (result: RealtimeVoiceTurnOutcome) => void;
    f.submit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.transcript("first", "Build the project.", 100, 250);
    f.delegate("build", 300);
    await vi.advanceTimersByTimeAsync(500);
    f.transcript("refused", "Run the full suite.", 1_800, 2_100);
    f.delegate("full-suite", 2_150);
    await vi.advanceTimersByTimeAsync(2_001);
    f.transcript("fresh", "Check the build log.", 2_200, 2_500);
    finish({ status: "completed", text: "Build passed." });
    await vi.advanceTimersByTimeAsync(0);
    f.delegate("log", 2_600);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit.mock.calls.map(([text]) => text)).toEqual(["Build the project.", "Check the build log."]);
  });

  it("asks for a repeat instead of replaying the suffix of a declined handoff", async () => {
    const f = fixture();
    let finish!: (result: RealtimeVoiceTurnOutcome) => void;
    f.submit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    f.transcript("opening", "Build the project.", 100, 250);
    f.delegate("build", 300);
    await vi.advanceTimersByTimeAsync(500);
    f.delegate("tests", 1_000);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      delegation_id: "tests", content: expect.stringMatching(/wasn't sent.*repeat/i),
    }));

    f.transcript("late-declined", "Run the tests", 800, 1_400);
    f.transcript("overlapping-tail", " in the slow lane.", 1_200, 1_600);
    finish({ status: "completed", text: "Build passed." });
    await vi.advanceTimersByTimeAsync(0);
    f.delegate("ambiguous", 1_700);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Build the project.", expect.any(Function));
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ delegation_id: "ambiguous", content: expect.stringContaining("repeat") }));

    f.transcript("fresh", "Check the build log.", 2_100, 2_300);
    f.delegate("log", 2_400);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit.mock.calls.map(([text]) => text)).toEqual(["Build the project.", "Check the build log."]);
  });

  it("asks for a repeat when new words overlap speech that was already submitted", async () => {
    const f = fixture();
    f.transcript("opening", "Build the project.", 100, 610);
    f.delegate("build", 300);
    await vi.advanceTimersByTimeAsync(500);

    f.transcript("overlap", "Then check the logs", 600, 1_400);
    f.transcript("tail", " and fix them.", 1_400, 1_800);
    f.delegate("ambiguous", 1_900);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Build the project.", expect.any(Function));
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ delegation_id: "ambiguous", content: expect.stringContaining("repeat") }));

    f.transcript("fresh", "Check the build log.", 2_200, 2_500);
    f.delegate("log", 2_600);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit.mock.calls.map(([text]) => text)).toEqual(["Build the project.", "Check the build log."]);
  });

  it("asks for a repeat when a close continuation could belong to a later handoff", async () => {
    const f = fixture();
    f.transcript("opening", "Build", 100, 250);
    f.delegate("build", 300);
    f.transcript("continuation", " the project.", 320, 900);
    f.delegate("next", 1_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ delegation_id: "build", content: expect.stringContaining("repeat") }));

    f.transcript("fresh", "Check the build log.", 2_200, 2_500);
    f.delegate("log", 2_600);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Check the build log.", expect.any(Function));
  });

  it("asks for a repeat when a fragment overlaps two pending handoffs", async () => {
    const f = fixture();
    f.delegate("first", 300);
    f.delegate("second", 400);
    f.transcript("overlap", "First request and then another.", 100, 450);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ delegation_id: "first", content: expect.stringContaining("repeat") }));

    f.transcript("fresh", "Check the build log.", 1_500, 1_650);
    f.delegate("log", 1_700);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Check the build log.", expect.any(Function));
  });

  it.each(["busy", "not_sent", "resolution_required"] as const)("closes %s thread input and asks the caller to repeat", async status => {
    const f = fixture();
    f.submit.mockResolvedValueOnce({ status });
    f.transcript("old", "Send the report.", 100, 400);
    f.delegate("report", 300);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      delegation_id: "report", content: expect.stringMatching(/(?:wasn't sent|couldn't send).*repeat/i),
    }));

    f.transcript("old-tail", "and the draft.", 350, 400);
    f.transcript("new", "Open the draft.", 600, 800);
    f.delegate("draft", 900);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit.mock.calls.map(([text]) => text)).toEqual(["Send the report.", "Open the draft."]);
  });

  it("retains ordinary fragmentation and deduplicates events beyond the recent-ID window", async () => {
    const f = fixture();
    const delta = " one";
    for (let index = 0; index < 600; index++) f.transcript(`${index}`, delta, index * 10, index * 10 + 10);
    f.transcript("0", delta, 0, 10);
    f.delegate("long", 6_100);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith(delta.repeat(600).trim(), expect.any(Function));
  });

  it.each(["retention limit", "request text limit"] as const)("requests a shorter repeat after exceeding the %s", async limit => {
    const f = fixture();
    if (limit === "retention limit") {
      for (let index = 0; index < 3; index++) f.transcript(`${index}`, " word".repeat(600), index * 100, index * 100 + 100);
    } else {
      f.transcript("long1", "x".repeat(2_500), 100, 400);
      f.transcript("long2", "y".repeat(1_501), 500, 800);
    }
    f.delegate("large", 1_200);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      delegation_id: "large", content: expect.stringMatching(/too long.*shorter/i),
    }));

    f.transcript("small", "Open the draft.", 1_300, 1_500);
    f.delegate("small", 1_600);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith("Open the draft.", expect.any(Function));
  });
});
