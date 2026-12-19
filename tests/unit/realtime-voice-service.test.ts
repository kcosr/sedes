import { get_encoding } from "tiktoken";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../../src/server/domain/errors.js";
import type { RealtimeVoiceProvider, RealtimeVoiceProviderConnection } from "../../src/server/domain/realtime-voice-provider.js";
import { RealtimeVoiceService } from "../../src/server/domain/realtime-voice-service.js";
import type { RealtimeVoiceThread, RealtimeVoiceToolThread, RealtimeVoiceTurnOutcome } from "../../src/server/domain/realtime-voice-thread-port.js";
import {
  defaultRealtimeCallVoice, defaultRealtimeResponsesModel, realtimeInactivityMinutes, realtimeStandbySeconds,
  type RealtimeDelegationSpeech, type RealtimeReplyMode, type RealtimeResponsesReasoningEffort, type RealtimeSpeechEagerness,
} from "../../src/shared/protocol/application-preferences.js";

const scope = { tenantId: "tenant", principalId: "person" };
const threadId = "default-thread";
const request = { callId: "call-id", clientId: "phone", deviceName: "Phone", platform: "android" as const, target: { kind: "thread", threadId } as const, offerSdp: "offer" };
const responsesRequest = { ...request, target: { kind: "responses" } as const };
const settle = () => vi.advanceTimersByTimeAsync(0);
const transcript = (id: string, delta: string, start: number, end: number) => ({
  type: "session.input_transcript.delta", event_id: id, delta, start_ms: start, end_ms: end,
});
const delegate = (id: string, offset: number) => ({
  type: "session.delegation.created", offset_ms: offset, delegation: { target: "client", id },
});
const preferences = (minutes: number = realtimeInactivityMinutes.default, speech: RealtimeDelegationSpeech = "latest_utterance", replyMode: RealtimeReplyMode = "automatic") => ({
  realtimeInactivityMinutes: minutes, realtimeDelegationSpeech: speech, realtimeReplyMode: replyMode,
  realtimeAnswerCasualQuestions: false, realtimeHandoffAcknowledgment: false,
  realtimeResponsesModel: defaultRealtimeResponsesModel,
  realtimeResponsesReasoningEffort: null as RealtimeResponsesReasoningEffort | null,
  realtimeSpeechEagerness: "medium" as RealtimeSpeechEagerness,
  realtimeCallVoice: defaultRealtimeCallVoice,
  realtimeStandbyEnabled: true, realtimeStandbySeconds: realtimeStandbySeconds.default,
});
function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(options?: {
  close?: () => Promise<boolean>;
  prepare?: Promise<RealtimeVoiceProviderConnection>;
  submit?: RealtimeVoiceThread["submit"];
  validate?: RealtimeVoiceThread["checkTarget"];
  readPreferences?: ConstructorParameters<typeof RealtimeVoiceService>[0]["readPreferences"];
  agentReplies?: ConstructorParameters<typeof RealtimeVoiceService>[0]["agentReplies"];
}) {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const send = vi.fn<RealtimeVoiceProviderConnection["send"]>();
  const appendNotice = vi.fn<RealtimeVoiceProviderConnection["appendNotice"]>().mockResolvedValue("accepted");
  const close = vi.fn(options?.close ?? (async () => true));
  const setCameraSharing = vi.fn<RealtimeVoiceProviderConnection["setCameraSharing"]>().mockResolvedValue("accepted");
  const connection = { send, appendNotice, setCameraSharing, close, answerSdp: "answer" };
  const start = vi.fn<RealtimeVoiceProvider["start"]>(async () => options?.prepare ?? connection);
  const submit = vi.fn<RealtimeVoiceThread["submit"]>(options?.submit ?? (async () => ({ status: "completed", text: "Done." })));
  const checkTarget = vi.fn<RealtimeVoiceThread["checkTarget"]>(options?.validate ?? (async () => undefined));
  const untrack = vi.fn();
  const trackOwner = vi.fn((_id: string, _onRevoked: () => void) => untrack);
  const readPreferences = vi.fn(options?.readPreferences ?? (() => preferences()));
  const service = new RealtimeVoiceService({ provider: { start }, thread: { checkTarget, submit }, readPreferences, trackOwner,
    ...(options?.agentReplies ? { agentReplies: options.agentReplies } : {}) });
  const event = (value: Record<string, unknown>) => start.mock.calls[0]![0].onEvent(value);
  const elapseConnected = async (milliseconds: number, call: Pick<typeof request, "clientId" | "callId"> = request) => {
    for (let remaining = milliseconds; remaining > 0;) {
      service.heartbeat(scope, call.clientId, call.callId, true);
      const interval = Math.min(remaining, 10_000);
      await vi.advanceTimersByTimeAsync(interval);
      remaining -= interval;
    }
  };
  return { service, send, appendNotice, close, connection, start, checkTarget, submit, untrack, trackOwner, event, readPreferences, elapseConnected };
}

afterEach(() => { vi.useRealTimers(); });

describe("Android Realtime camera authority", () => {
  const video = "m=video 9 UDP/TLS/RTP/SAVPF 96 97\r\na=mid:1\r\na=sendonly\r\na=rtpmap:96 H264/90000\r\na=rtpmap:97 rtx/90000\r\n";
  const offerSdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendrecv\r\n" + video +
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:2\r\n";
  const answer = offerSdp.replace("sendonly", "recvonly");
  const share = { revision: 1, pauseRevision: 0, sharing: true };
  const stop = { ...share, sharing: false, revision: 2 };
  type Fixture = ReturnType<typeof fixture>;

  const change = (f: Fixture, value = share) => f.service.camera(scope, request.clientId, request.callId, value);
  const beat = (f: Fixture) => f.service.heartbeat(scope, request.clientId, request.callId, true);
  async function connect(f: Fixture, target = request.target as typeof request.target | typeof responsesRequest.target) {
    f.connection.answerSdp = answer;
    await f.service.start(scope, { ...request, offerSdp, target });
    expect(f.start).toHaveBeenCalledWith(expect.objectContaining({ video: true }));
    expect(beat(f).camera).toEqual({ ready: false, pauseRevision: 0 });
  }

  it("keeps audio calls unmodified and never accepts camera controls on them", async () => {
    const f = fixture();
    await f.service.start(scope, request);
    expect(f.start.mock.calls[0]![0]).not.toHaveProperty("video");
    expect(beat(f)).toEqual({ standby: false, leaseMilliseconds: 15_000 });
    f.event({ type: "session.resumed" });
    await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
    expect(f.connection.setCameraSharing).not.toHaveBeenCalled();
    await f.service.close();
  });

  it("rejects non-Android and invalid video offers before opening the paid session", async () => {
    const f = fixture();
    for (const input of [
      { ...request, platform: "electron" as const, offerSdp },
      ...[video + video, video.replace("sendonly", "sendrecv"), video.replace("H264", "VP8"),
        video.replace("rtpmap:96", "rtpmap:99"), video + "a=rid:1 send", video.replace("a=mid:1", "")].map(offerSdp => ({ ...request, offerSdp })),
    ]) {
      await expect(f.service.start(scope, input)).rejects.toMatchObject({ code: "bad_request" });
      await settle();
    }
    expect(f.start).not.toHaveBeenCalled();
    await f.service.close();
  });

  it.each([answer.replace("video 9", "video 0"), answer.replace("recvonly", "inactive"),
    answer.replace("a=mid:1", "a=mid:4"), answer.replace("H264", "VP8"), answer.replaceAll("96", "104")])(
    "keeps accepted audio when the video answer is unusable [%#]", async answerSdp => {
      const f = fixture();
      f.connection.answerSdp = answerSdp;
      await f.service.start(scope, { ...request, offerSdp });
      expect(beat(f)).not.toHaveProperty("camera");
      expect(f.service.status(scope, request.clientId).call?.phase).toBe("active");
      await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
      await f.service.close();
    });

  it.each([request.target, responsesRequest.target])("authorizes only the active owner of a negotiated $kind call", async target => {
    const f = fixture();
    await connect(f, target);
    await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
    f.event(transcript("wake", "Hi", 0, 80));
    expect(beat(f).camera).toEqual({ ready: true, pauseRevision: 0 });
    await expect(f.service.camera(scope, "other", request.callId, share)).rejects.toMatchObject({ code: "not_found" });
    await expect(f.service.camera(scope, request.clientId, "old", share)).rejects.toMatchObject({ code: "not_found" });
    for (const other of [{ ...scope, principalId: "other" }, { ...scope, tenantId: "other" }]) {
      await expect(f.service.camera(other, request.clientId, request.callId, share)).rejects.toMatchObject({ code: "not_found" });
    }
    expect(f.connection.setCameraSharing).not.toHaveBeenCalled();
    await change(f);
    await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
    await change(f, stop);
    await change(f, stop);
    await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
    await change(f, { ...share, revision: 3 });
    expect(f.connection.setCameraSharing.mock.calls).toEqual([[true], [false], [true]]);
    await f.service.close();
  });

  it("lets a new Share supersede an unacknowledged Stop and ignores late signals", async () => {
    const f = fixture();
    await connect(f);
    f.event({ type: "session.resumed" });
    const late = deferred<"accepted">();
    f.connection.setCameraSharing.mockImplementationOnce(() => late.promise);
    const original = change(f);
    await change(f, { ...share, revision: 3 });
    await expect(change(f, stop)).rejects.toMatchObject({ code: "conflict" });
    late.resolve("accepted");
    await expect(original).rejects.toMatchObject({ code: "conflict" });
    expect(f.connection.setCameraSharing.mock.calls).toEqual([[true], [true]]);
    await f.service.close();
  });

  it("fences delayed starts after Stop, standby and owner revocation", async () => {
    const f = fixture();
    await connect(f);
    f.event({ type: "session.resumed" });
    for (const [i, transition] of ["stop", "standby", "revoke"].entries()) {
      const receipt = deferred<"accepted">();
      f.connection.setCameraSharing.mockImplementationOnce(() => receipt.promise);
      const pending = change(f, { ...share, revision: i * 2 + 1, pauseRevision: i === 2 ? 1 : 0 });
      if (transition === "stop") await change(f, stop);
      if (transition === "standby") {
        f.event({ type: "session.paused" });
        f.event({ type: "session.resumed" });
        expect(beat(f).camera).toEqual({ ready: true, pauseRevision: 1 });
      }
      if (transition === "revoke") f.trackOwner.mock.calls[0]![1]();
      receipt.resolve("accepted");
      await expect(pending).rejects.toMatchObject({ code: transition === "revoke" ? "not_found" : "conflict" });
    }
    expect(f.connection.setCameraSharing.mock.calls).toEqual([[true], [false], [true], [false], [true]]);
    await f.service.close();
  });

  it("keeps the camera off until speech wakes the call and only resends deferred changes", async () => {
    const f = fixture();
    await connect(f);
    f.event({ type: "session.paused" });
    f.event(transcript("late", "Hi", 20, 100));
    expect(beat(f).camera).toEqual({ ready: false, pauseRevision: 1 });
    f.event({ type: "session.resumed" });
    expect(f.connection.setCameraSharing).not.toHaveBeenCalled();
    await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
    await change(f, { ...share, pauseRevision: 1 });
    f.event({ type: "session.paused" });
    expect(f.connection.setCameraSharing.mock.calls).toEqual([[true]]);
    f.event({ type: "session.resumed" });
    await settle();
    f.event({ type: "session.paused" });
    f.event({ type: "session.resumed" });
    expect(f.connection.setCameraSharing.mock.calls).toEqual([[true], [false]]);
    await f.service.close();
  });

  it("retries a lost camera-off update once while awake and never across a new Share", async () => {
    const f = fixture();
    await connect(f);
    f.event({ type: "session.resumed" });
    await change(f);
    const send = f.connection.setCameraSharing;
    const delayed = deferred<"uncertain">();
    send.mockResolvedValueOnce("uncertain").mockImplementationOnce(() => delayed.promise);
    await change(f, stop);
    await settle();
    beat(f);
    beat(f);
    expect(send.mock.calls).toEqual([[true], [false], [false]]);
    await change(f, { ...share, revision: 3 });
    delayed.resolve("uncertain");
    await settle();
    beat(f);
    expect(send.mock.calls).toEqual([[true], [false], [false], [true]]);
    send.mockResolvedValue("unavailable");
    await change(f, { ...stop, revision: 4 });
    for (let i = 0; i < 4; i++) { await settle(); beat(f); }
    expect(send.mock.calls).toEqual([[true], [false], [false], [true], [false], [false]]);
    await f.service.close();
  });

  it("declines an uncertain Share without terminating voice or accepting a late start", async () => {
    const f = fixture();
    await connect(f);
    f.event({ type: "session.resumed" });
    f.connection.setCameraSharing.mockResolvedValueOnce("uncertain");
    await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
    await expect(change(f)).rejects.toMatchObject({ code: "conflict" });
    expect(beat(f).camera?.ready).toBe(true);
    expect(f.connection.setCameraSharing.mock.calls).toEqual([[true], [false]]);
    await f.service.close();
  });

  it("keeps All speech until Share and guards the remainder of the call, including after Stop", async () => {
    const f = fixture({ readPreferences: () => preferences(5, "all_since_last_delegation") });
    await connect(f);
    f.event(transcript("old", "The first part.", 20, 100));
    f.event(delegate("ordinary", 4_000));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.submit).toHaveBeenCalledWith(expect.objectContaining({ text: "The first part." }));
    await change(f);
    await change(f, stop);
    f.event(transcript("silent", "Earlier aside.", 5_000, 5_500));
    f.event(delegate("unrelated", 9_000));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.submit).toHaveBeenCalledTimes(1);
    f.event(transcript("start", "Check", 10_000, 10_500));
    f.event(transcript("end", " the build.", 12_000, 12_500));
    f.event(delegate("work", 12_600));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.submit).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Check the build." }));
    await f.service.close();
  });
});

describe("Realtime voice call authority", () => {
  it("reports a disabled installation without validating a target or allocating a call", async () => {
    const checkTarget = vi.fn();
    const readPreferences = vi.fn(() => preferences());
    const service = new RealtimeVoiceService({ thread: { checkTarget, submit: vi.fn() }, readPreferences });
    expect(service.status(scope, "phone")).toEqual({ available: false, call: null });
    await expect(service.start(scope, request)).rejects.toMatchObject({ code: "runtime_unavailable" });
    expect(checkTarget).not.toHaveBeenCalled();
    expect(readPreferences).not.toHaveBeenCalled();
  });

  it("reserves before target validation and rejects foreign device, scope, and call commands", async () => {
    const target = deferred<void>();
    const f = fixture({ validate: () => target.promise });
    const starting = f.service.start(scope, request);
    expect(f.service.status(scope, "tablet")).toEqual({
      available: true, call: { phase: "connecting", standby: false, deviceName: "Phone", ownedByClient: false },
    });
    const otherScope = { ...scope, principalId: "other" };
    expect(f.service.status(otherScope, "phone").call).toBeNull();
    await expect(f.service.start(scope, { ...responsesRequest, clientId: "tablet", callId: "other-call" })).rejects.toMatchObject({ code: "conflict" });
    expect(f.start).not.toHaveBeenCalled();
    target.resolve();
    const answer = await starting;
    expect(answer).toEqual({ answerSdp: "answer", leaseMilliseconds: 15_000 });
    expect(() => f.service.heartbeat(otherScope, "phone", request.callId, true)).toThrowError(DomainError);
    expect(() => f.service.heartbeat(scope, "tablet", request.callId, true)).toThrowError(DomainError);
    expect(() => f.service.end(scope, "tablet", request.callId)).toThrowError(DomainError);
    expect(f.service.heartbeat(scope, "phone", request.callId, true)).toEqual({ leaseMilliseconds: 15_000, standby: false });
    expect(f.service.status(scope, "phone").call).toMatchObject({ phase: "active", ownedByClient: true });
    f.service.end(scope, "phone", "stale-call-id");
    expect(f.close).not.toHaveBeenCalled();
    await f.service.close();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.untrack).toHaveBeenCalledOnce();
  });

  it("declines an unavailable default before creating a provider session", async () => {
    const f = fixture({ validate: async () => { throw new DomainError("not_found", "Default thread unavailable."); } });
    await expect(f.service.start(scope, request)).rejects.toThrow("Default thread unavailable.");
    await settle();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.service.status(scope, "phone").call).toBeNull();
  });

  it("reserves a thread-independent GPT call with the principal's model and reasoning snapshot", async () => {
    let saved = { ...preferences(5, "all_since_last_delegation", "agent_tool"),
      realtimeAnswerCasualQuestions: true, realtimeHandoffAcknowledgment: true };
    const unavailableReason = vi.fn(() => ({
      code: "realtime_reply_tools_unavailable" as const,
      message: "Enable the voice tools on the default thread.",
    }));
    const admit = vi.fn();
    const f = fixture({
      readPreferences: () => saved,
      validate: async () => { throw new DomainError("not_found", "Default thread unavailable."); },
      agentReplies: { unavailableReason, thread: { admit, readDelivery: vi.fn() } },
    });
    const starting = f.service.start(scope, responsesRequest);
    saved = { ...saved, realtimeResponsesModel: "gpt-6-sol", realtimeResponsesReasoningEffort: "high",
      realtimeSpeechEagerness: "low", realtimeCallVoice: "willow" };
    await expect(starting).resolves.toEqual({ answerSdp: "answer", leaseMilliseconds: 15_000 });
    expect(f.readPreferences).toHaveBeenCalledWith(scope);
    expect(f.start.mock.calls[0]![0].delegation).toEqual({ type: "responses", model: "gpt-6-luna", reasoningEffort: null });
    expect(f.start.mock.calls[0]![0]).toMatchObject({ speechEagerness: "medium", callVoice: "marin" });
    const otherScope = { ...scope, principalId: "other" };
    expect(f.service.status(otherScope, "phone").call).toBeNull();
    expect(() => f.service.heartbeat(otherScope, "phone", responsesRequest.callId, true)).toThrowError(DomainError);
    expect(() => f.service.heartbeat(scope, "tablet", responsesRequest.callId, true)).toThrowError(DomainError);
    expect(() => f.service.end(scope, "tablet", responsesRequest.callId)).toThrowError(DomainError);
    await expect(f.service.start(scope, { ...request, clientId: "tablet", callId: "another" })).rejects.toMatchObject({ code: "conflict" });

    expect(f.service.heartbeat(scope, "phone", responsesRequest.callId, true)).toEqual({ leaseMilliseconds: 15_000, standby: false });
    f.event(transcript("weather", "What is the weather in Lexington?", 100, 400));
    f.event(delegate("unexpected-client-delegation", 500));
    f.event({ type: "session.delegation.created", offset_ms: 500,
      delegation: { id: "lookup", target: "responses", response_id: "resp" } });
    await vi.advanceTimersByTimeAsync(500);
    expect(f.service.listPendingVoiceRequests(scope, threadId)).toEqual({ requests: [] });
    await expect(f.service.submitVoiceResult(scope, threadId, ["lookup"], "Sunny.")).rejects.toMatchObject({ code: "not_found" });
    expect(f.checkTarget).not.toHaveBeenCalled();
    expect(unavailableReason).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();

    f.service.end(scope, "phone", responsesRequest.callId);
    await settle();
    const next = { ...responsesRequest, clientId: "tablet", callId: "next" };
    await f.service.start(scope, next);
    expect(f.start.mock.calls[1]![0].delegation).toEqual({ type: "responses", model: "gpt-6-sol", reasoningEffort: "high" });
    expect(f.start.mock.calls[1]![0]).toMatchObject({ speechEagerness: "low", callVoice: "willow" });
    await f.service.close();
  });

  it.each([
    { stage: "create", code: "runtime_unavailable", message: "Could not start the GPT-Live call.", reason: null },
    { stage: "sideband", code: "realtime_responses_unavailable", reason: "responses_unavailable",
      message: "The selected GPT call model or web search is unavailable. Check the server’s OpenAI project access or choose another model." },
  ] as const)("reports the confirmed GPT setup outcome at $stage and releases the reservation", async ({ stage, code, message, reason }) => {
    const f = fixture();
    f.start.mockImplementationOnce(async ({ onDisconnect }) => {
      if (stage === "create") throw new Error("Provider-only configuration and credential details");
      onDisconnect("responses_validation_failed");
      return f.connection;
    });
    await expect(f.service.start(scope, responsesRequest)).rejects.toMatchObject({ code, message });
    await settle();
    expect(f.service.status(scope, "phone").call).toBeNull();
    expect(f.untrack).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledTimes(stage === "sideband" ? 1 : 0);
    expect(f.service.end(scope, "phone", responsesRequest.callId)).toEqual({ reason });
    await f.service.start(scope, request);
    await f.service.close();
  });

  it("keeps confirmed validation rejection available to the call owner after provider teardown", async () => {
    const providerClose = deferred<boolean>();
    const f = fixture({ close: () => providerClose.promise });
    const { clientId, callId } = responsesRequest;
    const otherScope = { ...scope, principalId: "other" };
    const heartbeat = () => f.service.heartbeat(scope, clientId, callId, true);
    await f.service.start(scope, responsesRequest);
    heartbeat();
    f.start.mock.calls[0]![0].onDisconnect("responses_validation_failed");
    expect(f.service.status(scope, clientId).call?.phase).toBe("ending");
    expect(heartbeat).toThrow(expect.objectContaining({ code: "realtime_responses_unavailable" }));
    expect(f.service.end(scope, clientId, callId)).toEqual({ reason: "responses_unavailable" });
    providerClose.resolve(true);
    await settle();

    expect(f.service.status(scope, clientId).call).toBeNull();
    expect(heartbeat).toThrow(expect.objectContaining({ code: "realtime_responses_unavailable" }));
    expect(f.service.end(scope, clientId, callId)).toEqual({ reason: "responses_unavailable" });
    expect(f.service.end(scope, "tablet", callId)).toEqual({ reason: null });
    expect(f.service.end(otherScope, clientId, callId)).toEqual({ reason: null });
    expect(f.service.end(scope, clientId, "other-call")).toEqual({ reason: null });
    expect(() => f.service.heartbeat(otherScope, clientId, callId, true)).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(() => f.service.heartbeat(scope, "tablet", callId, true)).toThrow(expect.objectContaining({ code: "not_found" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(heartbeat).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(f.service.end(scope, clientId, callId)).toEqual({ reason: null });
  });

  it.each(["automatic", "agent_tool"] as const)("applies the casual-question preference when reserving the next %s call", async replyMode => {
    let saved = { ...preferences(), realtimeReplyMode: replyMode };
    const validation = deferred<void>();
    const f = fixture({
      readPreferences: () => saved,
      validate: () => validation.promise,
      agentReplies: { unavailableReason: () => null, thread: { admit: vi.fn(), readDelivery: vi.fn() } },
    });

    const starting = f.service.start(scope, request);
    await settle();
    expect(f.start).not.toHaveBeenCalled();
    saved = { ...saved, realtimeAnswerCasualQuestions: true };
    validation.resolve();
    await starting;
    expect(f.start.mock.calls[0]![0].delegation).toMatchObject({ type: "client", replyMode, answerCasualQuestions: false });
    f.service.end(scope, request.clientId, request.callId);
    await settle();

    await f.service.start(scope, { ...request, callId: "next" });
    expect(f.start.mock.calls[1]![0].delegation).toMatchObject({ type: "client", replyMode, answerCasualQuestions: true });
    await f.service.close();
  });

  it.each(["End", "HTTP abort"])("closes a late provider session after %s without returning an SDP answer", async reason => {
    const late = deferred<RealtimeVoiceProviderConnection>();
    const f = fixture({ prepare: late.promise });
    const http = new AbortController();
    const starting = f.service.start(scope, request, http.signal);
    const denied = expect(starting).rejects.toMatchObject({ code: "not_found" });
    await settle();
    if (reason === "End") f.service.end(scope, "phone", request.callId);
    else http.abort();
    await denied;
    await expect(f.service.start(scope, { ...request, callId: "new" })).rejects.toMatchObject({ code: "conflict" });
    late.resolve(f.connection);
    await settle();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.service.status(scope, "phone").call).toBeNull();
  });

  it("keeps the call independent of its HTTP request after returning the answer", async () => {
    const f = fixture();
    const http = new AbortController();
    await f.service.start(scope, request, http.signal);
    http.abort();
    expect(f.service.heartbeat(scope, "phone", request.callId, true)).toEqual({ leaseMilliseconds: 15_000, standby: false });
    expect(f.service.status(scope, "phone").call?.phase).toBe("active");
    await f.service.close();
  });

  it("retains the reservation until the last local lease expires if OpenAI does not confirm closure", async () => {
    const f = fixture({ close: async () => false });
    await f.service.start(scope, request);
    await vi.advanceTimersByTimeAsync(10_000);
    f.service.heartbeat(scope, "phone", request.callId, true);
    f.service.end(scope, "phone", request.callId);
    await vi.advanceTimersByTimeAsync(15_999);
    expect(f.service.status(scope, "tablet").call?.phase).toBe("ending");
    expect(() => f.service.heartbeat(scope, "phone", request.callId, true)).toThrowError(DomainError);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.service.status(scope, "tablet").call).toBeNull();
  });

  it("reports provider standby and resume through the connected lease and call status", async () => {
    const f = fixture();
    await f.service.start(scope, request);
    expect(f.service.heartbeat(scope, request.clientId, request.callId, false).standby).toBe(false);
    const heartbeat = () => f.service.heartbeat(scope, request.clientId, request.callId, true);
    expect(heartbeat()).toEqual({ leaseMilliseconds: 15_000, standby: false });
    expect(f.service.status(scope, "tablet").call).toMatchObject({ phase: "active", standby: false, ownedByClient: false });
    f.event({ type: "session.paused" });
    expect(heartbeat().standby).toBe(true);
    expect(f.service.status(scope, "tablet").call).toMatchObject({ phase: "active", standby: true, ownedByClient: false });
    await expect(f.service.start(scope, { ...request, clientId: "tablet", callId: "other-call" })).rejects.toMatchObject({ code: "conflict" });
    expect(f.start).toHaveBeenCalledOnce();
    f.event({ type: "session.resumed" });
    expect(heartbeat().standby).toBe(false);
    expect(f.close).not.toHaveBeenCalled();
    await f.service.close();
  });

  it.each(["session.input_transcript.delta", "session.output_transcript.delta"])(
    "clears standby on speech from %s without a resume event", async type => {
      const f = fixture();
      await f.service.start(scope, request);
      const heartbeat = () => f.service.heartbeat(scope, request.clientId, request.callId, true);
      heartbeat();
      f.event({ type: "session.paused" });
      f.event({ ...transcript("empty", " ", 1_000, 1_100), type });
      expect(heartbeat().standby).toBe(true);

      f.event({ ...transcript("speech", "Hello.", 1_200, 1_500), type });
      expect(heartbeat().standby).toBe(false);
      expect(f.service.status(scope, "tablet").call).toMatchObject({ phase: "active", standby: false });
      await f.service.close();
    },
  );

  it("retains a pre-connect resume and ignores sideband events from a closed call", async () => {
    const f = fixture();
    await f.service.start(scope, request);
    f.event({ type: "session.paused" });
    f.event({ type: "session.resumed" });
    expect(f.service.status(scope, request.clientId).call).toMatchObject({ phase: "connecting", standby: false });
    expect(f.service.heartbeat(scope, request.clientId, request.callId, true)).toEqual({ leaseMilliseconds: 15_000, standby: false });

    f.service.end(scope, request.clientId, request.callId);
    f.event({ type: "session.paused" });
    expect(f.service.status(scope, request.clientId).call).toMatchObject({ phase: "ending", standby: false });
    await settle();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.service.status(scope, request.clientId).call).toBeNull();

    const replacement = { ...request, callId: "replacement" };
    await f.service.start(scope, replacement);
    f.start.mock.calls[1]![0].onEvent({ type: "session.paused" });
    f.event({ type: "session.resumed" });
    expect(f.service.heartbeat(scope, replacement.clientId, replacement.callId, true).standby).toBe(true);
    await f.service.close();
  });

  it("times out stalled startup and revokes the device-owned lease", async () => {
    const stalled = deferred<void>();
    const f = fixture({ validate: () => stalled.promise });
    const starting = f.service.start(scope, request);
    const expired = expect(starting).rejects.toMatchObject({ code: "not_found" });
    await vi.advanceTimersByTimeAsync(25_000);
    await expired;
    stalled.resolve();
    await settle();
    expect(f.start).not.toHaveBeenCalled();
    await f.service.start(scope, { ...request, callId: "fresh" });
    f.trackOwner.mock.calls.at(-1)![1]();
    await settle();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.untrack).toHaveBeenCalledTimes(2);
    expect(f.service.status(scope, "phone").call).toBeNull();
  });
});

describe("Realtime voice updates", () => {
  const notice = "The build passed.";
  const signal = () => new AbortController().signal;

  it.each(["automatic", "agent_tool"] as const)("sends an update with zero pending requests in %s reply mode", async replyMode => {
    const admit = vi.fn<RealtimeVoiceToolThread["admit"]>();
    const f = fixture({
      readPreferences: () => preferences(5, "latest_utterance", replyMode),
      agentReplies: { unavailableReason: () => null, thread: { admit, readDelivery: () => "pending" } },
    });
    await f.service.start(scope, request);
    f.event({ type: "session.resumed" });
    await expect(f.service.sendVoiceUpdate(scope, notice, signal())).resolves.toEqual({ status: "noop", reason: "not_ready" });
    f.service.heartbeat(scope, request.clientId, request.callId, true);

    for (const otherScope of [{ ...scope, principalId: "other" }, { ...scope, tenantId: "other" }]) {
      await expect(f.service.sendVoiceUpdate(otherScope, notice, signal())).resolves.toEqual({ status: "noop", reason: "no_call" });
    }
    await expect(f.service.sendVoiceUpdate(scope, notice, signal())).resolves.toEqual({ status: "accepted" });
    expect(f.appendNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ context: expect.stringContaining(notice) }), expect.any(AbortSignal), expect.any(Function),
    );
    expect(f.service.listPendingVoiceRequests(scope, threadId)).toEqual({ requests: [] });
    expect(admit).not.toHaveBeenCalled();
    expect(f.submit).not.toHaveBeenCalled();
    await f.service.close();
  });

  it("requires a default-thread call for the caller's scope", async () => {
    const f = fixture();
    await expect(f.service.sendVoiceUpdate(scope, notice, signal())).resolves.toEqual({ status: "noop", reason: "no_call" });
    await f.service.start(scope, responsesRequest);
    f.service.heartbeat(scope, responsesRequest.clientId, responsesRequest.callId, true);
    f.event({ type: "session.resumed" });
    await expect(f.service.sendVoiceUpdate(scope, notice, signal())).resolves.toEqual({ status: "noop", reason: "no_call" });
    expect(f.appendNotice).not.toHaveBeenCalled();
    await f.service.close();
  });

  it("requires first speech and renewed inference after a provider pause", async () => {
    const f = fixture();
    await f.service.start(scope, request);
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    const update = () => f.service.sendVoiceUpdate(scope, notice, signal());

    f.event(transcript("invalid", "Hello", 1_500, 1_200));
    await expect(update()).resolves.toEqual({ status: "noop", reason: "not_ready" });
    f.event(transcript("valid", "Hello", 1_200, 1_500));
    await expect(update()).resolves.toEqual({ status: "accepted" });
    const canSpeak = f.appendNotice.mock.calls[0]![2];
    expect(canSpeak()).toBe(true);

    const preparing = update();
    f.event({ type: "session.paused" });
    expect(canSpeak()).toBe(false);
    await expect(preparing).resolves.toEqual({ status: "noop", reason: "not_ready" });
    f.event({ ...transcript("late", "Yes?", 1_600, 1_800), type: "session.output_transcript.delta" });
    expect(f.service.heartbeat(scope, request.clientId, request.callId, true).standby).toBe(false);
    await expect(update()).resolves.toEqual({ status: "noop", reason: "not_ready" });
    f.event({ type: "session.resumed" });
    await expect(update()).resolves.toEqual({ status: "accepted" });
    expect(f.appendNotice).toHaveBeenCalledTimes(2);
    await f.service.close();
  });

  it("does not carry a notice into another call when the original ends during preparation", async () => {
    const f = fixture();
    await f.service.start(scope, request);
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event({ type: "session.resumed" });

    const preparing = f.service.sendVoiceUpdate(scope, notice, signal());
    f.service.end(scope, request.clientId, request.callId);
    await settle();
    const replacement = { ...request, callId: "replacement", clientId: "tablet" };
    await f.service.start(scope, replacement);
    f.service.heartbeat(scope, replacement.clientId, replacement.callId, true);
    f.start.mock.calls[1]![0].onEvent({ type: "session.resumed" });

    await expect(preparing).resolves.toEqual({ status: "noop", reason: "no_call" });
    expect(f.appendNotice).not.toHaveBeenCalled();
    await f.service.close();
  });

  it.each([false, true])("handles hangup when an update's speech was requested %s", async speechRequested => {
    const f = fixture();
    await f.service.start(scope, request);
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event({ type: "session.resumed" });
    f.appendNotice.mockImplementationOnce((_content, sendSignal) => new Promise(resolve => {
      sendSignal.addEventListener("abort", () => resolve(speechRequested ? "uncertain" : "unavailable"), { once: true });
    }));

    const pending = f.service.sendVoiceUpdate(scope, notice, signal());
    const code = speechRequested ? "operation_outcome_uncertain" : "runtime_unavailable";
    const outcome = expect(pending).rejects.toMatchObject({ code, retryable: false });
    await settle();
    expect(f.appendNotice).toHaveBeenCalledOnce();
    f.service.end(scope, request.clientId, request.callId);
    expect(f.appendNotice.mock.calls[0]![2]()).toBe(false);
    await outcome;
    await f.service.close();
  });

  it("validates the full labeled notice against the provider's 500-token limit", async () => {
    const f = fixture();
    await f.service.start(scope, request);
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event({ type: "session.resumed" });
    const fitsWithLabel = "word" + " word".repeat(486);
    await expect(f.service.sendVoiceUpdate(scope, `${fitsWithLabel} more`, signal())).rejects.toMatchObject({ code: "bad_request" });
    expect(f.appendNotice).not.toHaveBeenCalled();
    await expect(f.service.sendVoiceUpdate(scope, fitsWithLabel, signal())).resolves.toEqual({ status: "accepted" });
    expect(f.appendNotice).toHaveBeenCalledOnce();
    const [{ label, context }] = f.appendNotice.mock.calls[0]!;
    expect(context).toBe(`${label}\n${fitsWithLabel}`);
    const encoding = get_encoding("o200k_base");
    try { expect(encoding.encode_ordinary(context)).toHaveLength(500); }
    finally { encoding.free(); }
    await f.service.close();
  });

  it.each([false, true])("uses normal inactivity timing for an accepted update with spoken transcript %s", async spoken => {
    const f = fixture({ readPreferences: () => preferences(1) });
    await f.service.start(scope, request);
    f.event({ type: "session.resumed" });
    await f.elapseConnected(55_000);
    await expect(f.service.sendVoiceUpdate(scope, notice, signal())).resolves.toEqual({ status: "accepted" });
    if (spoken) {
      f.event({ ...transcript("notice", notice, 55_100, 55_500), type: "session.output_transcript.delta" });
    }
    await f.elapseConnected(6_000);
    expect(f.close).toHaveBeenCalledTimes(spoken ? 0 : 1);
    await f.service.close();
  });
});

describe("Realtime agent tool replies", () => {
  it("snapshots reply mode and checks the voice tool grant only for a call in tool mode", async () => {
    const thread: RealtimeVoiceToolThread = { admit: vi.fn(), readDelivery: vi.fn() };
    const unavailableReason = vi.fn(() => ({
      code: "realtime_reply_tools_unavailable" as const,
      message: "Enable the voice tools on the default thread.",
    }));
    const validation = deferred<void>();
    let saved = { ...preferences(), realtimeHandoffAcknowledgment: true };
    const f = fixture({ agentReplies: { thread, unavailableReason }, validate: () => validation.promise, readPreferences: () => saved });
    const starting = f.service.start(scope, request);
    saved = { ...saved, realtimeReplyMode: "agent_tool" };
    validation.resolve();
    await starting;
    expect(f.start.mock.calls[0]![0].delegation).toMatchObject({ type: "client", replyMode: "automatic", acknowledgeHandoffs: false });
    expect(unavailableReason).not.toHaveBeenCalled();
    f.service.end(scope, request.clientId, request.callId);
    await settle();

    await expect(f.service.start(scope, { ...request, callId: "next" })).rejects.toMatchObject({
      code: "realtime_reply_tools_unavailable", message: "Enable the voice tools on the default thread.",
    });
    expect(unavailableReason).toHaveBeenCalledWith(scope, threadId);
    expect(f.start).toHaveBeenCalledOnce();
    await f.service.close();
  });

  it("applies the spoken acknowledgment preference only on the next agent tool replies call", async () => {
    let saved = preferences(5, "latest_utterance", "agent_tool");
    const f = fixture({
      readPreferences: () => saved,
      agentReplies: {
        unavailableReason: () => null,
        thread: { admit: async () => ({ status: "admitted", mode: "steer" }), readDelivery: () => "delivered" },
      },
    });

    await f.service.start(scope, request);
    saved = { ...saved, realtimeHandoffAcknowledgment: true };
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event(transcript("speech", "Build the project.", 100, 400));
    f.event(delegate("build", 500));
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "build", content: "",
    }));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.start.mock.calls[0]![0].delegation).toMatchObject({ type: "client", acknowledgeHandoffs: false });
    expect(f.send.mock.calls.map(([event]) => event.type)).toEqual(["session.thinking.append", "session.thinking.append"]);
    f.service.end(scope, request.clientId, request.callId);
    await settle();
    f.send.mockClear();

    const next = { ...request, callId: "next" };
    await f.service.start(scope, next);
    f.service.heartbeat(scope, next.clientId, next.callId, true);
    const provider = f.start.mock.calls[1]![0];
    expect(provider.delegation).toMatchObject({ type: "client", acknowledgeHandoffs: true });
    provider.onEvent(transcript("speech", "Run the tests.", 100, 400));
    provider.onEvent(delegate("test", 500));
    expect(f.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "test", content: "Request accepted as a Steer to the default thread.",
    }));
    await f.service.close();
  });

  it("scopes pending requests and grouped results to the default thread and originating call", async () => {
    const delivered = new Set<string>();
    const admit = vi.fn<RealtimeVoiceToolThread["admit"]>(async input => {
      delivered.add(input.requestId);
      return { status: "admitted", mode: delivered.size === 1 ? "submit" : "steer" };
    });
    const f = fixture({
      readPreferences: () => preferences(5, "latest_utterance", "agent_tool"),
      agentReplies: {
        unavailableReason: () => null,
        thread: { admit, readDelivery: (_scope, _threadId, requestId) => delivered.has(requestId) ? "delivered" : "pending" },
      },
    });
    await f.service.start(scope, request);
    expect(f.start.mock.calls[0]![0].delegation).toMatchObject({ type: "client", replyMode: "agent_tool" });
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event(transcript("first", "Check Linux.", 100, 450));
    f.event(delegate("one", 500));
    await vi.advanceTimersByTimeAsync(500);
    f.event(transcript("second", "Check Windows.", 1900, 2200));
    f.event(delegate("two", 2250));
    await vi.advanceTimersByTimeAsync(500);
    expect(admit.mock.calls.map(([input]) => input.text)).toEqual(["Check Linux.", "Check Windows."]);
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.send.mock.calls.every(([event]) => event.type === "session.thinking.append")).toBe(true);
    const requestIds = [...delivered];
    expect(f.service.listPendingVoiceRequests(scope, threadId)).toEqual({ requests: [
      { requestId: requestIds[0], text: "Check Linux." }, { requestId: requestIds[1], text: "Check Windows." },
    ] });
    expect(f.service.listPendingVoiceRequests({ ...scope, principalId: "other" }, threadId)).toEqual({ requests: [] });
    await expect(f.service.submitVoiceResult(scope, "other-thread", requestIds, "Both passed.")).rejects.toMatchObject({ code: "not_found" });

    await expect(f.service.sendVoiceUpdate(scope, "The deployment started.", new AbortController().signal)).resolves.toEqual({
      status: "accepted",
    });
    expect(f.service.listPendingVoiceRequests(scope, threadId).requests.map(({ requestId }) => requestId)).toEqual(requestIds);
    f.event({ type: "session.paused" });
    await expect(f.service.submitVoiceResult(scope, threadId, requestIds, "Both passed.")).resolves.toEqual({ status: "submitted" });
    expect(f.send.mock.calls.flatMap(([event]) => event.type === "session.commentary.append" ? [event.content] : [])).toEqual(["Both passed."]);
    expect(f.service.listPendingVoiceRequests(scope, threadId)).toEqual({ requests: [] });

    f.service.end(scope, request.clientId, request.callId);
    await settle();
    const replacement = { ...request, callId: "replacement" };
    await f.service.start(scope, replacement);
    f.service.heartbeat(scope, replacement.clientId, replacement.callId, true);
    await expect(f.service.submitVoiceResult(scope, threadId, requestIds, "Both passed.")).rejects.toThrow();
    expect(f.send.mock.calls.flatMap(([event]) => event.type === "session.commentary.append" ? [event.content] : [])).toEqual(["Both passed."]);
    await f.service.close();
  });

  it.each([
    { code: "realtime_reply_tools_unavailable", message: "The voice tool grants were removed." },
    { code: "realtime_reply_runtime_unavailable", message: "The backend disconnected." },
  ] as const)("ends the call and retires delivered requests when $code", async reason => {
    let unavailable = false;
    const admit = vi.fn<RealtimeVoiceToolThread["admit"]>(async () => ({ status: "admitted", mode: "submit" }));
    const f = fixture({
      readPreferences: () => preferences(5, "latest_utterance", "agent_tool"),
      agentReplies: {
        unavailableReason: () => unavailable ? reason : null,
        thread: { admit, readDelivery: () => "delivered" },
      },
    });
    const heartbeat = () => f.service.heartbeat(scope, request.clientId, request.callId, true);
    await f.service.start(scope, request);
    heartbeat();
    f.event(transcript("first", "Check Linux.", 100, 450));
    f.event(delegate("one", 500));
    await vi.advanceTimersByTimeAsync(500);
    const pending = f.service.listPendingVoiceRequests(scope, threadId).requests;
    expect(pending).toHaveLength(1);

    const submitting = f.service.submitVoiceResult(scope, threadId, [pending[0]!.requestId], "Done.");
    unavailable = true;
    await expect(submitting).rejects.toMatchObject({ code: "not_found" });
    expect(f.service.listPendingVoiceRequests(scope, threadId)).toEqual({ requests: [] });
    await expect(f.service.submitVoiceResult(scope, threadId, [pending[0]!.requestId], "Done."))
      .rejects.toMatchObject({ code: "not_found" });
    expect(heartbeat).toThrow(expect.objectContaining(reason));
    await settle();
    expect(admit).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.service.status(scope, request.clientId).call).toBeNull();
    expect(f.send.mock.calls.every(([event]) => event.type === "session.thinking.append")).toBe(true);
    await f.service.close();
  });
});

describe("Realtime voice inactivity", () => {
  it("shares standby, transcript activity, and inactivity hangup with a GPT call", async () => {
    const f = fixture({ readPreferences: () => preferences(1) });
    const heartbeat = () => f.service.heartbeat(scope, "phone", responsesRequest.callId, true);
    await f.service.start(scope, responsesRequest);
    await f.elapseConnected(50_000, responsesRequest);
    f.event({ type: "session.paused" });
    expect(heartbeat().standby).toBe(true);
    f.event({ ...transcript("reply", "The current temperature is 62 degrees.", 49_000, 50_000), type: "session.output_transcript.delta" });
    expect(heartbeat().standby).toBe(false);

    await f.elapseConnected(59_999, responsesRequest);
    expect(f.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.service.end(scope, "phone", responsesRequest.callId)).toEqual({ reason: "inactivity" });
  });

  it("snapshots call voice, speech eagerness and standby at reservation and keeps the separate disconnect timeout", async () => {
    const target = deferred<void>();
    let saved = { ...preferences(1), realtimeStandbySeconds: 20 };
    const f = fixture({ readPreferences: () => saved, validate: () => target.promise });
    const starting = f.service.start(scope, request);
    saved = { ...saved, realtimeStandbyEnabled: false, realtimeSpeechEagerness: "high", realtimeCallVoice: "aabha" };
    target.resolve();
    await starting;
    expect(f.start.mock.calls[0]![0]).toMatchObject({ speechEagerness: "medium", callVoice: "marin", standbySeconds: 20 });
    expect(f.service.end(scope, request.clientId, request.callId)).toEqual({ reason: null });
    await settle();

    const next = { ...request, callId: "next" };
    await f.service.start(scope, next);
    expect(f.start.mock.calls[1]![0]).toMatchObject({ speechEagerness: "high", callVoice: "aabha", standbySeconds: null });
    await f.elapseConnected(60_000, next);
    expect(f.service.end(scope, next.clientId, next.callId)).toEqual({ reason: "inactivity" });
    await f.service.close();
  });

  it("reports confirmed inactivity to the owning client during and after provider teardown", async () => {
    const providerClose = deferred<boolean>();
    const f = fixture({ readPreferences: () => preferences(1), close: () => providerClose.promise });
    const end = (clientId = request.clientId, callId = request.callId) => f.service.end(scope, clientId, callId);
    await f.service.start(scope, request);
    await f.elapseConnected(60_000);
    expect(f.service.status(scope, request.clientId).call?.phase).toBe("ending");
    expect(() => f.service.heartbeat(scope, request.clientId, request.callId, true)).toThrowError(DomainError);
    expect(() => end("tablet")).toThrowError(DomainError);
    expect(end()).toEqual({ reason: "inactivity" });
    providerClose.resolve(true);
    await settle();
    expect(f.service.status(scope, request.clientId).call).toBeNull();
    expect(end()).toEqual({ reason: "inactivity" });
    expect(end("tablet")).toEqual({ reason: null });
    expect(f.service.end({ ...scope, principalId: "other" }, request.clientId, request.callId))
      .toEqual({ reason: null });
    await f.service.start(scope, { ...request, callId: "next" });
    expect(end()).toEqual({ reason: "inactivity" });
    expect(f.service.status(scope, request.clientId).call?.phase).toBe("connecting");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(end()).toEqual({ reason: null });
  });

  it.each([false, true])("ends a silent call five minutes after connecting (standby %s)", async standby => {
    const f = fixture();
    await f.service.start(scope, request);
    await vi.advanceTimersByTimeAsync(10_000);
    await f.elapseConnected(60_000);
    f.event({ type: "session.paused" });
    await f.elapseConnected(5_000);
    f.event({ type: "session.resumed" });
    f.event({ type: "session.input_audio.append", audio: "noise" });
    f.event(transcript("blank", " ", 64_000, 65_000));
    if (standby) f.event({ type: "session.paused" });
    await f.elapseConnected(234_999);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.service.status(scope, request.clientId).call).toMatchObject({ phase: "active", standby });

    await vi.advanceTimersByTimeAsync(1);
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.service.status(scope, request.clientId).call).toBeNull();
    expect(() => f.service.heartbeat(scope, request.clientId, request.callId, true)).toThrowError(DomainError);
  });

  it.each(["session.input_transcript.delta", "session.output_transcript.delta"])("renews inactivity only for fresh %s", async type => {
    const f = fixture({ readPreferences: () => preferences(1) });
    await f.service.start(scope, request);
    await f.elapseConnected(50_000);
    const speech = { ...transcript("speech", "New words.", 49_000, 50_000), type };
    f.event(speech);
    await f.elapseConnected(50_000);
    f.event(speech);
    f.event({ ...transcript("replayed", "Earlier words.", 48_000, 49_000), type });
    f.event({ ...transcript("blank", " ", 99_000, 100_000), type });
    await f.elapseConnected(9_999);
    expect(f.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(f.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])("gives only an admitted delegation a bounded reply grace period (admitted %s)", async admitted => {
    const reply = deferred<RealtimeVoiceTurnOutcome>();
    const f = fixture({
      readPreferences: () => preferences(1),
      submit: ({ onAdmitted }) => {
        if (admitted) onAdmitted("queue");
        return reply.promise;
      },
    });
    await f.service.start(scope, request);
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event(transcript("request", "Review the build.", 100, 350));
    f.event(delegate("review", 400));
    await f.elapseConnected(59_999 + (admitted ? 120_000 : 0));
    expect(f.submit).toHaveBeenCalledOnce();
    const [{ signal }] = f.submit.mock.calls[0]!;
    expect(signal.aborted).toBe(false);
    expect(f.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(f.close).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
    reply.resolve({ status: "completed", text: "Done." });
    await settle();
    expect(f.send).not.toHaveBeenCalledWith(expect.objectContaining({ content: "Done." }));
  });

  it("keeps an earned grace period when the reply finishes and renews on spoken output", async () => {
    const reply = deferred<RealtimeVoiceTurnOutcome>();
    const f = fixture({
      readPreferences: () => preferences(1),
      submit: ({ onAdmitted }) => { onAdmitted("steer"); return reply.promise; },
    });
    await f.service.start(scope, request);
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event(transcript("request", "Review the build.", 100, 350));
    f.event(delegate("review", 400));
    await f.elapseConnected(160_000);
    reply.resolve({ status: "completed", text: "Done." });
    await settle();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ content: "Done." }));
    await f.elapseConnected(15_000);
    f.event({ ...transcript("reply", "Done.", 174_000, 175_000), type: "session.output_transcript.delta" });
    await f.elapseConnected(59_999);
    expect(f.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(f.close).toHaveBeenCalledOnce();
  });

  it.each(["session.input_transcript.delta", "session.output_transcript.delta"])("gives a reply sent just before the deadline time to be spoken and resets on %s", async type => {
    const reply = deferred<RealtimeVoiceTurnOutcome>();
    const f = fixture({
      readPreferences: () => preferences(1),
      submit: ({ onAdmitted }) => { onAdmitted("submit"); return reply.promise; },
    });
    await f.service.start(scope, request);
    f.service.heartbeat(scope, request.clientId, request.callId, true);
    f.event(transcript("request", "Review the build.", 100, 350));
    f.event(delegate("review", 400));
    await f.elapseConnected(59_900);
    reply.resolve({ status: "completed", text: "Done." });
    await settle();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ content: "Done." }));

    await f.elapseConnected(200);
    expect(f.close).not.toHaveBeenCalled();
    f.event({ ...transcript("speech", "New words.", 60_000, 60_100), type });
    await f.elapseConnected(59_999);
    expect(f.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(f.close).toHaveBeenCalledOnce();
  });
});

describe("Realtime voice delegation", () => {
  describe.each(["automatic", "agent_tool"] as const)("Low speech eagerness with %s replies", replyMode => {
    it.each([
      ["latest_utterance", 2_000, "run the tests."],
      ["all_since_last_delegation", 2_000, "Check the build and run the tests."],
      ["latest_utterance", 4_300, null],
      ["all_since_last_delegation", 4_300, "Check the build and run the tests."],
    ] as const)("uses %s across a pause with a handoff at %i ms", async (speech, offset, expected) => {
      const admit = vi.fn<RealtimeVoiceToolThread["admit"]>().mockResolvedValue({ status: "admitted", mode: "submit" });
      const f = fixture({
        readPreferences: () => ({ ...preferences(5, speech, replyMode), realtimeSpeechEagerness: "low" }),
        agentReplies: { unavailableReason: () => null, thread: { admit, readDelivery: () => "delivered" } },
      });
      await f.service.start(scope, request);
      expect(f.start.mock.calls[0]![0].speechEagerness).toBe("low");
      f.service.heartbeat(scope, request.clientId, request.callId, true);
      f.event(transcript("opening", "Check the build and ", 100, 400));
      f.event(transcript("ending", "run the tests.", 1_600, 1_900));
      f.event(delegate("request", offset));
      await vi.advanceTimersByTimeAsync(2_000);
      if (expected === null) {
        expect(f.submit).not.toHaveBeenCalled();
        expect(admit).not.toHaveBeenCalled();
        expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
          type: "session.commentary.append", content: expect.stringContaining("repeat"),
        }));
      } else {
        expect(replyMode === "automatic" ? f.submit : admit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expected }));
      }
      await f.service.close();
    });
  });

  it("uses the signed-in user's settings at call start and applies edits to the next device call", async () => {
    const target = deferred<void>();
    let saved = preferences();
    const f = fixture({ readPreferences: () => saved, validate: () => target.promise });
    const starting = f.service.start(scope, request);
    saved = preferences(1, "all_since_last_delegation");
    target.resolve();
    await starting;
    const speak = (event: typeof f.event) => {
      event(transcript("opening", "Check the build ", 100, 300));
      event(transcript("ending", "and run the tests.", 1_600, 1_900));
      event(delegate("request", 2_000));
    };

    f.service.heartbeat(scope, request.clientId, request.callId, true);
    speak(f.event);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.readPreferences.mock.calls).toEqual([[scope]]);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "and run the tests." }));
    await f.elapseConnected(60_000);
    expect(f.close).not.toHaveBeenCalled();
    f.service.end(scope, request.clientId, request.callId);
    await settle();

    const next = { ...request, clientId: "desktop", deviceName: "Desktop", callId: "next" };
    await f.service.start(scope, next);
    f.service.heartbeat(scope, next.clientId, next.callId, true);
    speak(f.start.mock.calls[1]![0].onEvent);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.readPreferences.mock.calls).toEqual([[scope], [scope]]);
    expect(f.submit).toHaveBeenLastCalledWith(expect.objectContaining({
      clientId: "desktop", text: "Check the build and run the tests.",
    }));
    await f.elapseConnected(59_500, next);
    expect(f.close).toHaveBeenCalledTimes(2);
    expect(f.service.status(scope, next.clientId).call).toBeNull();
    await f.service.close();
  });

  const fivePointReply = `
1. Confirm the current settings and identify the defaults that each environment should use after the change.
2. Review the source data with its owner and document which fields are required for the initial rollout.
3. Apply the migration to a test workspace and compare the generated results against the baseline.
4. Ask the support team to verify the updated workflow with representative accounts and capture their feedback.
5. Write down the approval criteria, the rollout order, and the steps to recover if any of the checks fail.
`;
  const atTokenLimit = " check".repeat(500);
  const beforeSplitCharacter = " note".repeat(499);
  it.each([
    { scenario: "forwards all five points above the old byte cap", text: fivePointReply, expected: fivePointReply, fits: true },
    { scenario: "forwards a reply at the token limit", text: atTokenLimit, expected: atTokenLimit, fits: true },
    { scenario: "clips a reply above the token limit", text: atTokenLimit + " check", expected: atTokenLimit, fits: false },
    { scenario: "clips at a complete UTF-8 character", text: beforeSplitCharacter + "🛠️ continued", expected: beforeSplitCharacter, fits: false },
  ])("$scenario", async ({ text, expected, fits }) => {
    const encoding = get_encoding("o200k_base");
    try {
      expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(500);
      expect(encoding.encode_ordinary(text).length <= 500).toBe(fits);
      expect(encoding.encode_ordinary(expected).length).toBeLessThanOrEqual(500);
    } finally {
      encoding.free();
    }

    const f = fixture({ submit: async () => ({ status: "completed", text }) });
    await f.service.start(scope, request);
    f.service.heartbeat(scope, "phone", request.callId, true);
    f.event(transcript("one", "Please read the reply.", 100, 200));
    f.event(delegate("test", 220));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "session.commentary.append", delegation_id: "test", content: expected,
    }));
    await f.service.close();
  });

  it("assembles late fragments, accepts one delegation, and replies only to its owning call", async () => {
    const result = deferred<RealtimeVoiceTurnOutcome>();
    const f = fixture({ submit: () => result.promise });
    await f.service.start(scope, request);
    f.event(transcript("old", "Old.", 100, 250));
    f.event(delegate("early", 300));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.submit).not.toHaveBeenCalled();
    f.service.heartbeat(scope, "phone", request.callId, true);
    f.event(transcript("a", "Build", 4_000, 4_200));
    f.event(delegate("first", 4_300));
    await vi.advanceTimersByTimeAsync(250);
    f.event(transcript("b", " the project.", 4_250, 4_700));
    f.event(transcript("b", " the project.", 4_250, 4_700));
    f.event(delegate("first", 4_300));
    await vi.advanceTimersByTimeAsync(499);
    expect(f.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      scope, threadId: "default-thread", clientId: "phone", text: "Build the project.",
    }));
    expect(f.send).toHaveBeenCalledTimes(1);
    f.submit.mock.calls[0]![0].onAdmitted("submit");
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "session.thinking.append", delegation_id: "first", content: expect.stringContaining("received") }));
    f.event(transcript("c", "Run the tests too.", 6_700, 7_200));
    f.event(delegate("second", 7_300));
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "session.commentary.append", delegation_id: "second", content: expect.stringContaining("still working") }));
    result.resolve({ status: "completed", text: "The build passed." });
    await settle();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ delegation_id: "first", content: "The build passed." }));
    f.event(delegate("stale", 7_400));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ delegation_id: "stale", content: expect.stringContaining("repeat") }));
    await f.service.close();
  });

  it("keeps a long-running delegation on its original call while the provider pauses", async () => {
    const result = deferred<RealtimeVoiceTurnOutcome>();
    const f = fixture({ submit: async ({ onAdmitted }) => {
      onAdmitted("queue");
      return result.promise;
    } });
    await f.service.start(scope, request);
    const renewLease = () => f.service.heartbeat(scope, request.clientId, request.callId, true);
    renewLease();
    f.event({ type: "session.resumed" });
    f.event(transcript("request", "Build the project.", 100, 280));
    f.event(delegate("build", 300));
    for (let elapsed = 0; elapsed < 90_000; elapsed += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      renewLease();
    }
    f.event({ type: "session.paused" });
    result.resolve({ status: "completed", text: "The build passed." });
    await settle();
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "session.commentary.append", delegation_id: "build", content: "The build passed.",
    }));
    expect(f.service.status(scope, request.clientId).call).toMatchObject({ phase: "active", standby: true });
    expect(f.close).not.toHaveBeenCalled();
    await f.service.close();
  });

  it("reports Busy without saying an unaccepted turn started and drops replies after disconnection", async () => {
    const f = fixture({ submit: async () => ({ status: "busy" }) });
    await f.service.start(scope, request);
    f.service.heartbeat(scope, "phone", request.callId, true);
    f.event(transcript("one", "Do something.", 100, 200));
    f.event(delegate("busy", 220));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.send.mock.calls.map(([message]) => message.content)).toEqual(["", expect.stringContaining("busy")]);
    const late = deferred<RealtimeVoiceTurnOutcome>();
    f.submit.mockImplementationOnce(() => late.promise);
    f.event(transcript("two", "Do another thing.", 1_700, 1_800));
    f.event(delegate("late", 1_820));
    await vi.advanceTimersByTimeAsync(500);
    const input = f.submit.mock.calls.at(-1)![0];
    f.start.mock.calls[0]![0].onDisconnect();
    expect(input.signal.aborted).toBe(true);
    const updates = f.send.mock.calls.length;
    input.onAdmitted("submit");
    late.resolve({ status: "completed", text: "Late reply." });
    await settle();
    expect(f.send).toHaveBeenCalledTimes(updates);
    expect(f.service.status(scope, "phone").call).toBeNull();
  });

  it.each([
    ["queue", "Queued in your default thread."],
    ["steer", "Your steering request is in the default thread."],
  ] as const)("acknowledges %s and keeps the single slot through its final reply", async (mode, acknowledgement) => {
    const result = deferred<RealtimeVoiceTurnOutcome>();
    const f = fixture({ submit: async ({ onAdmitted }) => {
      onAdmitted(mode);
      return result.promise;
    } });
    await f.service.start(scope, request);
    f.service.heartbeat(scope, "phone", request.callId, true);
    f.event(transcript("one", "Revise the draft.", 100, 200));
    f.event(delegate("first", 220));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "session.commentary.append", delegation_id: "first", content: acknowledgement,
    }));

    f.event(transcript("two", "Read the draft.", 2_000, 2_400));
    f.event(delegate("second", 2_500));
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      delegation_id: "second", content: expect.stringContaining("still working"),
    }));
    result.resolve({ status: "completed", text: "The draft is updated." });
    await settle();
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "session.commentary.append", delegation_id: "first", content: "The draft is updated.",
    }));
    await f.service.close();
  });

  it.each([
    ["not_sent", /couldn.t send.*available/iu],
    ["resolution_required", /resolve the pending input/iu],
    ["unconfirmed", /could not confirm.*check the thread/iu],
  ] as const)("gives the caller distinct feedback for a %s delegation", async (status, content) => {
    const f = fixture({ submit: async () => ({ status }) });
    await f.service.start(scope, request);
    f.service.heartbeat(scope, "phone", request.callId, true);
    f.event(transcript("one", "Do something.", 100, 200));
    f.event(delegate("test", 220));
    await vi.advanceTimersByTimeAsync(500);
    expect(f.send.mock.calls.map(([message]) => message.content)).toEqual(["", expect.stringMatching(content)]);
    await f.service.close();
  });
});
