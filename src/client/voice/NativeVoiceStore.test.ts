import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeVoiceStore, recentVoiceErrors, type VoiceComposerAdoption, type VoiceDetachedComposerContext } from "./NativeVoiceStore.js";
import { NATIVE_VOICE_BRIDGE_VERSION, type NativeVoiceState } from "./native-voice-plugin.js";
import { disconnectedVoiceSnapshot, fakeVoicePlugin, recordingRecovery, VOICE_CONNECTION, VOICE_IDENTITY, voiceComposerHandoffSnapshot, voiceSettings, voiceSnapshot as snapshot } from "./native-voice-test-fixture.js";

function fixture() {
  const { plugin, listeners, remove, asPlugin } = fakeVoicePlugin();
  const open = vi.fn();
  const store = new NativeVoiceStore(asPlugin, VOICE_CONNECTION, open);
  return { store, plugin, listeners, open, remove };
}
const openEvent = (threadId: string, profileId = "profile") => ({ threadId, profileId,
  serverOrigin: "https://sedes.test", identity: VOICE_IDENTITY, connectionGeneration: 1 });
const runtimeError = (message: string, connectionGeneration = 1) => ({ code: "voice_error", message, connectionGeneration, ...VOICE_CONNECTION });
const submittedEvent = (patch = {}) => ({ ...VOICE_CONNECTION, connectionGeneration: 1,
  threadId: "c61b5d8b-4a77-43c6-bd72-12e23fe42e38", operationId: "618f73db-b94d-4538-8ed9-7566313eb807", text: "Finalized voice transcript", queuedInputId: "queue-1", ...patch });
const handoffEvent = (patch = {}) => ({ ...VOICE_CONNECTION, connectionGeneration: 1,
  handoffId: "handoff-1", recordingId: "recording-1", threadId: "named", text: "Finalized voice transcript", mode: "queue" as const, ...patch });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("saved dictation to composer", () => {
  const context = { expectedConnectionGeneration: 1, recordingId: "saved-recording", expectedRecoveryRevision: 1 };
  async function recovery() {
    const f = fixture();
    const saved = recordingRecovery({ stage: "ready", hasUnrecognizedAudio: false, canCopyRecognizedText: true });
    const native = snapshot({ recordingRecovery: saved });
    f.plugin.setConnection.mockResolvedValue(native);
    await f.store.initialize();
    return { ...f, saved, native };
  }
  it("opens the original thread, waits for its composer, and adds once without discarding or sending", async () => {
    const f = await recovery();
    const reveal = vi.fn();
    const unregisterOpener = f.store.registerNativeThreadOpener(reveal);
    const wrong = vi.fn(), append = vi.fn();
    f.store.registerComposer("other-thread", wrong);
    const work = f.store.addRecordingToComposer(context);
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledExactlyOnceWith("named"));
    expect(wrong).not.toHaveBeenCalled();
    expect(f.store.getSnapshot().pending).toBe(true);
    const unregister = f.store.registerComposer("named", append);
    await work;
    expect(append).toHaveBeenCalledExactlyOnceWith("Recovered dictation text.");
    expect(f.store.getSnapshot().native?.recordingRecovery).toEqual(f.saved);
    expect(f.store.getSnapshot().addedRecording).toEqual(context);
    expect(f.plugin.discardRecording).not.toHaveBeenCalled();
    expect(f.plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    await f.store.addRecordingToComposer(context);
    expect(append).toHaveBeenCalledTimes(1);
    expect(reveal).not.toHaveBeenCalled();
    unregisterOpener();
    unregister(); f.store.dispose();
  });
  it("rejects a text response from an earlier connection before navigation", async () => {
    const f = await recovery();
    let release!: (value: Awaited<ReturnType<typeof f.plugin.readRecognizedRecordingText>>) => void;
    f.plugin.readRecognizedRecordingText.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const work = f.store.addRecordingToComposer(context);
    const result = expect(work).rejects.toThrow("Saved dictation changed");
    f.listeners.get("stateChanged")!(disconnectedVoiceSnapshot(2));
    release({ recordingId: "saved-recording", revision: 1, threadId: "named", text: "Old connection text" });
    await result;
    expect(f.open).not.toHaveBeenCalled();
    expect(f.store.getSnapshot().addedRecording).toBeUndefined();
    f.store.dispose();
  });
  it.each(["connection", "revision", "dispose"])("cancels a pending composer handoff on %s change", async change => {
    const f = await recovery();
    const work = f.store.addRecordingToComposer(context);
    const result = expect(work).rejects.toThrow("Saved dictation changed");
    await vi.waitFor(() => expect(f.open).toHaveBeenCalled());
    if (change === "dispose") f.store.dispose();
    else f.listeners.get("stateChanged")!(change === "connection" ? disconnectedVoiceSnapshot(2)
      : { ...f.native, stateRevision: 2, recordingRecovery: { ...f.saved, revision: 2 } });
    const append = vi.fn();
    f.store.registerComposer("named", append);
    await result;
    expect(append).not.toHaveBeenCalled();
    expect(f.store.getSnapshot().addedRecording).toBeUndefined();
    f.store.dispose();
  });
  it("keeps the saved recording after a composer refuses the text", async () => {
    const f = await recovery();
    f.store.registerComposer("named", () => { throw new Error("Resolve the draft conflict first."); });
    await expect(f.store.addRecordingToComposer(context)).rejects.toThrow("Resolve the draft conflict first");
    expect(f.store.getSnapshot().error).toBe("Resolve the draft conflict first.");
    expect(f.store.getSnapshot().pending).toBe(false);
    expect(f.store.getSnapshot().native?.recordingRecovery).toEqual(f.saved);
    expect(f.store.getSnapshot().addedRecording).toBeUndefined();
    f.store.dispose();
  });
  it("times out an unavailable composer without changing the recording", async () => {
    vi.useFakeTimers();
    const f = await recovery();
    const work = f.store.addRecordingToComposer(context);
    const result = expect(work).rejects.toThrow("composer is unavailable");
    await vi.advanceTimersByTimeAsync(10_001);
    await result;
    expect(f.store.getSnapshot().native?.recordingRecovery).toEqual(f.saved);
    expect(f.store.getSnapshot().pending).toBe(false);
    f.store.dispose();
  });
});

describe("local voice submission events", () => {
  it("delivers each exact live operation once without retaining it in state or replaying to new listeners", async () => {
    const { store, listeners } = fixture();
    const receive = vi.fn();
    const unsubscribe = store.subscribeInputSubmitted(receive);
    await store.initialize();
    const before = store.getSnapshot();
    const event = submittedEvent();
    listeners.get("inputSubmitted")!(event);
    listeners.get("inputSubmitted")!(event);
    expect(receive).toHaveBeenCalledExactlyOnceWith(event);
    expect(store.getSnapshot()).toBe(before);
    unsubscribe();
    const later = vi.fn();
    store.subscribeInputSubmitted(later);
    expect(later).not.toHaveBeenCalled();
    store.dispose();
    listeners.get("inputSubmitted")!(submittedEvent({ operationId: crypto.randomUUID() }));
    expect(later).not.toHaveBeenCalled();
  });

  it("drops unhydrated, wrong-binding, stale, future and malformed events", async () => {
    const { store, listeners, plugin } = fixture();
    const receive = vi.fn();
    store.subscribeInputSubmitted(receive);
    plugin.setConnection.mockImplementationOnce(async () => {
      listeners.get("inputSubmitted")!(submittedEvent());
      return snapshot();
    });
    await store.initialize();
    for (const patch of [
      { profileId: "other" }, { serverOrigin: "https://other.test" }, { identity: "f".repeat(64) },
      { connectionGeneration: 0 }, { connectionGeneration: 2 }, { threadId: "not-a-uuid" },
      { operationId: "not-a-uuid" }, { unexpected: true }, { text: undefined }, { text: " " }, { text: "é".repeat(131073) },
      { queuedInputId: undefined }, { queuedInputId: "" }, { queuedInputId: "a".repeat(129) },
    ]) listeners.get("inputSubmitted")!(submittedEvent(patch));
    expect(receive).not.toHaveBeenCalled();
    listeners.get("inputSubmitted")!(submittedEvent());
    expect(receive).toHaveBeenCalledOnce();
    listeners.get("stateChanged")!(disconnectedVoiceSnapshot(2));
    listeners.get("inputSubmitted")!(submittedEvent({ connectionGeneration: 2, operationId: crypto.randomUUID() }));
    expect(receive).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("does not defer hidden-window events until the app becomes visible", async () => {
    const { store, listeners } = fixture();
    const receive = vi.fn();
    store.subscribeInputSubmitted(receive);
    await store.initialize();
    vi.stubGlobal("document", { visibilityState: "hidden" });
    listeners.get("inputSubmitted")!(submittedEvent());
    expect(receive).not.toHaveBeenCalled();
    vi.stubGlobal("document", { visibilityState: "visible" });
    expect(receive).not.toHaveBeenCalled();
    listeners.get("inputSubmitted")!(submittedEvent({ operationId: crypto.randomUUID() }));
    expect(receive).toHaveBeenCalledOnce();
    store.dispose();
  });
});

describe("foreground submission to composer", () => {
  const context = { expectedConnectionGeneration: 1, handoffId: "handoff-1" };
  it("publishes live composer availability and does not remove a replacement registration", () => {
    const { store } = fixture();
    const changed = vi.fn();
    const unsubscribe = store.subscribeSubmissionComposers(changed);
    expect(store.hasSubmissionComposer(null)).toBe(false);
    expect(store.hasSubmissionComposer("named")).toBe(false);
    const unregisterOld = store.registerSubmissionComposer("named", vi.fn(), true, {});
    expect(store.hasSubmissionComposer("named")).toBe(true);
    expect(store.hasSubmissionComposer("other")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    const unregisterLatest = store.registerSubmissionComposer("named", vi.fn(), true, {});
    unregisterOld();
    expect(store.hasSubmissionComposer("named")).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);
    unregisterLatest();
    expect(store.hasSubmissionComposer("named")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(3);
    unsubscribe();
    store.registerSubmissionComposer("named", vi.fn(), true, {});
    expect(changed).toHaveBeenCalledTimes(3);
    store.dispose();
    expect(store.hasSubmissionComposer("named")).toBe(false);
  });

  it("retains native composer intent for a present unready composer while using its saved draft", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const accept = vi.fn(), detached = vi.fn(async (_event, context: VoiceDetachedComposerContext) => { context.beginSave(); });
    store.registerSubmissionComposer("named", accept, false, {});
    expect(store.hasSubmissionComposer("named")).toBe(true);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(accept).not.toHaveBeenCalled();
    expect(detached).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("claims before capturing the complete live offer and accepts it only once", async () => {
    const { store, plugin, listeners, open } = fixture();
    await store.initialize();
    let release!: (value: NativeVoiceState) => void;
    plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const accept = vi.fn(() => {
      expect(plugin.claimComposerHandoff).toHaveBeenCalledExactlyOnceWith(context);
      expect(plugin.completeComposerHandoff).not.toHaveBeenCalled();
    });
    store.registerSubmissionComposer("named", accept, true, {});
    const offer = handoffEvent({ mode: "steer" });
    listeners.get("composerHandoff")!(offer);
    listeners.get("composerHandoff")!(offer);
    expect(plugin.claimComposerHandoff).toHaveBeenCalledExactlyOnceWith(context);
    expect(accept).not.toHaveBeenCalled();
    release(voiceComposerHandoffSnapshot(offer, { stateRevision: 2 }));
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context, outcome: "accepted", submissionPending: false }));
    expect(accept).toHaveBeenCalledExactlyOnceWith(offer);
    listeners.get("composerHandoff")!(offer);
    expect(plugin.claimComposerHandoff).toHaveBeenCalledOnce();
    expect(accept).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(plugin.sendRecording).not.toHaveBeenCalled();
    expect(plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    expect(plugin.settleComposerSubmission).not.toHaveBeenCalled();
    store.dispose();
  });

  it("drops unhydrated, wrong-binding, stale, future and malformed offers before claim", async () => {
    const { store, plugin, listeners } = fixture();
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    plugin.setConnection.mockImplementationOnce(async () => {
      listeners.get("composerHandoff")!(handoffEvent());
      return snapshot();
    });
    await store.initialize();
    for (const patch of [
      { profileId: "other" }, { serverOrigin: "https://other.test" }, { identity: "f".repeat(64) },
      { connectionGeneration: 0 }, { connectionGeneration: 2 }, { connectionGeneration: -1 },
      { recordingId: "" }, { handoffId: "" }, { threadId: "" }, { mode: "send" },
      { text: undefined }, { text: " " }, { text: "é".repeat(131073) }, { unexpected: true },
    ]) listeners.get("composerHandoff")!(handoffEvent(patch));
    expect(plugin.claimComposerHandoff).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(accept).toHaveBeenCalledOnce());
    expect(plugin.claimComposerHandoff).toHaveBeenCalledOnce();
    listeners.get("stateChanged")!(disconnectedVoiceSnapshot(2));
    listeners.get("composerHandoff")!(handoffEvent({ connectionGeneration: 2, handoffId: "disconnected" }));
    expect(plugin.claimComposerHandoff).toHaveBeenCalledOnce();
    store.dispose();
    listeners.get("composerHandoff")!(handoffEvent({ handoffId: "disposed" }));
    expect(plugin.claimComposerHandoff).toHaveBeenCalledOnce();
  });

  it("declines a hidden view without deferring speech until visibility returns", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    vi.stubGlobal("document", { visibilityState: "hidden" });
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false, message: "Open the recording's live Chat to send it with the composer." }));
    expect(accept).not.toHaveBeenCalled();
    vi.stubGlobal("document", { visibilityState: "visible" });
    listeners.get("composerHandoff")!(handoffEvent());
    expect(accept).not.toHaveBeenCalled();
    expect(plugin.claimComposerHandoff).toHaveBeenCalledOnce();
    store.dispose();
  });

  it.each(["resolve", "reject"] as const)("holds adopted speech until its attempt settles with %s, after ownership acknowledgement", async outcome => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let acknowledge!: (state: NativeVoiceState) => void;
    plugin.completeComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
    let resolve!: () => void, reject!: (error: Error) => void;
    const submission = new Promise<"submit">((success, failure) => { resolve = () => success("submit"); reject = failure; });
    store.registerSubmissionComposer("named", () => ({ submission }), true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: true }));
    expect(plugin.settleComposerSubmission).not.toHaveBeenCalled();
    if (outcome === "resolve") resolve(); else reject(new Error("Admission response lost."));
    await Promise.resolve();
    expect(plugin.settleComposerSubmission).not.toHaveBeenCalled();
    acknowledge(snapshot());
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: outcome === "resolve" ? "submit" : null }));
    if (outcome === "reject") expect(store.getSnapshot().error).toBe("Admission response lost.");
    expect(plugin.completeComposerHandoff).toHaveBeenCalledOnce();
    expect(plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    store.dispose();
  });

  it("settles a captured attempt after a lost ownership acknowledgement without declining adopted speech", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finish!: () => void;
    const submission = new Promise<"submit">(resolve => { finish = () => resolve("submit"); });
    plugin.completeComposerHandoff.mockRejectedValueOnce(new Error("Ownership response lost."));
    store.registerSubmissionComposer("named", () => ({ submission }), true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().error).toBe("Ownership response lost."));
    expect(plugin.settleComposerSubmission).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: "submit" }));
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: true });
    store.dispose();
  });

  it.each(["unregister", "dispose", "connection"] as const)("settles the original attempt after %s without accepting foreign state", async change => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finish!: () => void;
    const submission = new Promise<"submit">(resolve => { finish = () => resolve("submit"); });
    const unregister = store.registerSubmissionComposer("named", () => ({ submission }), true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledOnce());
    if (change === "unregister") unregister();
    else if (change === "dispose") store.dispose();
    else listeners.get("stateChanged")!(snapshot({ connectionGeneration: 2, stateRevision: 3 }));
    const before = store.getSnapshot();
    plugin.settleComposerSubmission.mockResolvedValueOnce(snapshot({ profileId: "foreign", connectionGeneration: 3, stateRevision: 5 }));
    finish();
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: "submit" }));
    expect(store.getSnapshot()).toBe(before);
    expect(plugin.setConnection).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("reports settlement bridge failures without returning speech to native recovery", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    plugin.settleComposerSubmission.mockRejectedValueOnce(new Error("Settlement unavailable."));
    store.registerSubmissionComposer("named", () => ({ submission: Promise.resolve("submit" as const) }), true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().error).toBe("Settlement unavailable."));
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: true });
    expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: "submit" });
    store.dispose();
  });

  it("uses the latest composer callback when the view changes during claim", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let release!: (value: NativeVoiceState) => void;
    plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const old = vi.fn(), latest = vi.fn();
    const unregisterOld = store.registerSubmissionComposer("named", old, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    store.registerSubmissionComposer("named", latest, true, {});
    unregisterOld();
    release(voiceComposerHandoffSnapshot(handoffEvent()));
    await vi.waitFor(() => expect(latest).toHaveBeenCalledExactlyOnceWith(handoffEvent()));
    expect(old).not.toHaveBeenCalled();
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context, outcome: "accepted", submissionPending: false });
    store.dispose();
  });

  it("declines navigation away during claim rather than opening or modifying another thread", async () => {
    const { store, plugin, listeners, open } = fixture();
    await store.initialize();
    let release!: (value: NativeVoiceState) => void;
    plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const original = vi.fn(), other = vi.fn();
    const unregister = store.registerSubmissionComposer("named", original, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    unregister();
    store.registerSubmissionComposer("other", other, true, {});
    release(voiceComposerHandoffSnapshot(handoffEvent()));
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false, message: "Open the recording's live Chat to send it with the composer." }));
    expect(original).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    store.dispose();
  });

  it("waits for the departing thread's latest draft flush before detached adoption without opening either thread", async () => {
    const { store, plugin, listeners, open } = fixture();
    await store.initialize();
    let claim!: (value: NativeVoiceState) => void;
    plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { claim = resolve; }));
    let finishFirst!: () => void, finishLatest!: () => void;
    const first = new Promise<void>(resolve => { finishFirst = resolve; });
    const latest = new Promise<void>(resolve => { finishLatest = resolve; });
    const original = vi.fn(), other = vi.fn();
    const originalOwner = {};
    const unregister = store.registerSubmissionComposer("named", original, true, originalOwner);
    const detached = vi.fn(async (_event, context: VoiceDetachedComposerContext) => { context.assertCurrent(); });
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    store.publishComposerDraftFlush("named", first, originalOwner);
    unregister();
    store.registerSubmissionComposer("other", other, true, {});
    claim(voiceComposerHandoffSnapshot(handoffEvent(), { stateRevision: 2,
      foreground: { visible: true, threadId: "other", threadTitle: null, composerAvailable: true } }));
    await Promise.resolve();
    store.publishComposerDraftFlush("named", latest, {});
    finishFirst();
    await Promise.resolve();
    expect(detached).not.toHaveBeenCalled();
    finishLatest();
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(detached).toHaveBeenCalledExactlyOnceWith(handoffEvent(), expect.objectContaining({ signal: expect.any(AbortSignal), assertCurrent: expect.any(Function) }));
    expect(original).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    store.dispose();
  });

  it("retains an old owner's pending write when a clean remount publishes a resolved flush before the offer", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finishOriginal!: () => void;
    store.publishComposerDraftFlush("named", new Promise<void>(resolve => { finishOriginal = resolve; }), {});
    store.publishComposerDraftFlush("named", Promise.resolve(), {});
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
    await Promise.resolve();
    expect(detached).not.toHaveBeenCalled();
    expect(plugin.completeComposerHandoff).not.toHaveBeenCalled();
    finishOriginal();
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(detached).toHaveBeenCalledOnce();
    store.dispose();
  });

  it.each(["before claim", "during draft wait"] as const)("does not let the latest owner skip an older owner's pending write when ready %s", async ready => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finishOriginal!: () => void;
    const originalOwner = {}, latestOwner = {};
    store.publishComposerDraftFlush("named", new Promise<void>(resolve => { finishOriginal = resolve; }), originalOwner);
    store.publishComposerDraftFlush("named", Promise.resolve(), latestOwner);
    const detached = vi.fn(async () => undefined), accept = vi.fn();
    store.registerDetachedSubmissionHandler(detached);
    if (ready === "before claim") store.registerSubmissionComposer("named", accept, true, latestOwner);
    listeners.get("composerHandoff")!(handoffEvent());
    if (ready === "during draft wait") {
      await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
      await Promise.resolve();
      store.registerSubmissionComposer("named", accept, true, latestOwner);
    }
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false,
      message: "The original composer's draft is still saving. Wait for it to finish, then retry the saved dictation." }));
    expect(accept).not.toHaveBeenCalled();
    expect(detached).not.toHaveBeenCalled();
    finishOriginal();
    await Promise.resolve();
    expect(accept).not.toHaveBeenCalled();
    expect(detached).not.toHaveBeenCalled();
    store.dispose();
  });

  it("retains native recovery when a different owner's pending write fails despite a newer clean flush", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let failOriginal!: (error: Error) => void;
    const latestOwner = {};
    store.publishComposerDraftFlush("named", new Promise<void>((_resolve, reject) => { failOriginal = reject; }), {});
    store.publishComposerDraftFlush("named", Promise.resolve(), latestOwner);
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
    failOriginal(new Error("The previous composer's final edits could not be saved."));
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false, message: "The previous composer's final edits could not be saved." }));
    expect(detached).not.toHaveBeenCalled();
    // A subsequent known-new save can clear the settled failure; the clean
    // remount published while it was pending was insufficient to do so.
    store.publishComposerDraftFlush("named", Promise.resolve(), latestOwner);
    listeners.get("composerHandoff")!(handoffEvent({ handoffId: "handoff-2" }));
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith({ ...context,
      handoffId: "handoff-2", outcome: "accepted", submissionPending: false }));
    expect(detached).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("lets the current ready composer accept after a foreign mixed-owner save has settled with failure", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let failOriginal!: (error: Error) => void;
    const currentOwner = {};
    store.publishComposerDraftFlush("named", new Promise<void>((_resolve, reject) => { failOriginal = reject; }), {});
    store.publishComposerDraftFlush("named", Promise.resolve(), currentOwner);
    const detached = vi.fn(async () => undefined), accept = vi.fn();
    store.registerDetachedSubmissionHandler(detached);
    store.registerSubmissionComposer("named", accept, true, currentOwner);
    failOriginal(new Error("The departed composer's save failed."));
    await vi.advanceTimersByTimeAsync(0);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.advanceTimersByTimeAsync(0);
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false });
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent());
    expect(detached).not.toHaveBeenCalled();
    store.dispose();
  });

  it("restores the same-owner shortcut for a new publication after a mixed-owner chain settles", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finishOriginal!: () => void;
    const latestOwner = {};
    store.publishComposerDraftFlush("named", new Promise<void>(resolve => { finishOriginal = resolve; }), {});
    store.publishComposerDraftFlush("named", Promise.resolve(), latestOwner);
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    finishOriginal();
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    let finishLatest!: () => void;
    store.publishComposerDraftFlush("named", new Promise<void>(resolve => { finishLatest = resolve; }), latestOwner);
    const accept = vi.fn();
    const unregisterUnready = store.registerSubmissionComposer("named", accept, false, latestOwner);
    listeners.get("composerHandoff")!(handoffEvent({ handoffId: "handoff-2" }));
    await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
    await Promise.resolve();
    store.registerSubmissionComposer("named", accept, true, latestOwner);
    unregisterUnready();
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith({ ...context,
      handoffId: "handoff-2", outcome: "accepted", submissionPending: false }));
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent({ handoffId: "handoff-2" }));
    expect(detached).toHaveBeenCalledOnce();
    finishLatest();
    store.dispose();
  });

  it("uses a frozen original-thread offer after navigation completed before the event", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const other = vi.fn(), detached = vi.fn(async () => undefined);
    store.registerSubmissionComposer("other", other, true, {});
    store.registerDetachedSubmissionHandler(detached);
    plugin.claimComposerHandoff.mockResolvedValueOnce(voiceComposerHandoffSnapshot(handoffEvent(), {
      foreground: { visible: true, threadId: "other", threadTitle: null, composerAvailable: true },
    }));
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(detached).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    store.dispose();
  });

  it.each(["composer unavailable", "different thread"] as const)("uses the registered live composer when the native foreground snapshot still says %s", async lag => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const accept = vi.fn(), detached = vi.fn(async () => undefined);
    store.registerSubmissionComposer("named", accept, true, {});
    store.registerDetachedSubmissionHandler(detached);
    plugin.claimComposerHandoff.mockResolvedValueOnce(voiceComposerHandoffSnapshot(handoffEvent(), {
      foreground: { visible: true, threadId: lag === "different thread" ? "other" : "named", threadTitle: null,
        composerAvailable: lag !== "composer unavailable" },
    }));
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent());
    expect(detached).not.toHaveBeenCalled();
    store.dispose();
  });

  it("declines a returned composer while its old departure flush is pending instead of racing its new draft queue", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finish!: () => void;
    const departedOwner = {}, remountedOwner = {};
    store.publishComposerDraftFlush("named", new Promise<void>(resolve => { finish = resolve; }), departedOwner);
    const detached = vi.fn(async () => undefined), accept = vi.fn();
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
    await Promise.resolve();
    store.registerSubmissionComposer("named", accept, true, remountedOwner);
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false,
      message: "The original composer's draft is still saving. Wait for it to finish, then retry the saved dictation." }));
    expect(accept).not.toHaveBeenCalled();
    expect(detached).not.toHaveBeenCalled();
    finish();
    await Promise.resolve();
    expect(accept).not.toHaveBeenCalled();
    store.dispose();
  });

  it("returns to the same mounted composer's draft queue when readiness returns during its pending flush", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const owner = {};
    let finish!: () => void;
    const flush = new Promise<void>(resolve => { finish = resolve; });
    const delivered = vi.fn();
    const submission = flush.then(() => { delivered(); return "submit" as const; });
    const accept = vi.fn(() => ({ submission }));
    const unregisterReady = store.registerSubmissionComposer("named", accept, true, owner);
    store.publishComposerDraftFlush("named", flush, owner);
    unregisterReady();
    const unregisterUnready = store.registerSubmissionComposer("named", accept, false, owner);
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
    await Promise.resolve();
    store.registerSubmissionComposer("named", accept, true, owner);
    unregisterUnready();
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: true }));
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent());
    expect(detached).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    expect(plugin.settleComposerSubmission).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: "submit" }));
    expect(delivered).toHaveBeenCalledOnce();
    expect(accept).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("cancels a detached read when the original composer returns and uses its latest local draft exactly once", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let guard!: VoiceDetachedComposerContext;
    const detached = vi.fn(async (_event, context: VoiceDetachedComposerContext) => {
      guard = context;
      await new Promise<void>((_resolve, reject) => context.signal.addEventListener("abort", () => reject(new Error("Read cancelled")), { once: true }));
      context.beginSave();
    });
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(detached).toHaveBeenCalledOnce());
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(guard.signal.aborted).toBe(true);
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent());
    expect(detached).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("continues a detached read through an unready remount and yields only when that composer becomes ready", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let guard!: VoiceDetachedComposerContext;
    const detached = vi.fn(async (_event, context: VoiceDetachedComposerContext) => {
      guard = context;
      await new Promise<void>((_resolve, reject) => context.signal.addEventListener("abort", () => reject(new Error("Read cancelled")), { once: true }));
      context.beginSave();
    });
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(detached).toHaveBeenCalledOnce());
    const accept = vi.fn();
    const owner = {};
    const unregisterUnready = store.registerSubmissionComposer("named", accept, false, owner);
    expect(store.hasSubmissionComposer("named")).toBe(true);
    expect(guard.signal.aborted).toBe(false);
    expect(() => guard.assertCurrent()).not.toThrow();
    expect(accept).not.toHaveBeenCalled();
    store.registerSubmissionComposer("named", accept, true, owner);
    unregisterUnready();
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(guard.signal.aborted).toBe(true);
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent());
    expect(detached).toHaveBeenCalledOnce();
    expect(store.hasSubmissionComposer("named")).toBe(true);
    store.dispose();
  });

  it("does not dispatch to a remounted composer after the detached draft write has started", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finish!: () => void;
    let guard!: VoiceDetachedComposerContext;
    const detached = vi.fn(async (_event, context: VoiceDetachedComposerContext) => {
      guard = context;
      context.beginSave();
      await new Promise<void>(resolve => { finish = resolve; });
    });
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(detached).toHaveBeenCalledOnce());
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    expect(guard.signal.aborted).toBe(false);
    finish();
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(accept).not.toHaveBeenCalled();
    expect(detached).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("does not turn a live composer refusal or an adopted delivery failure into a detached send", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    store.registerSubmissionComposer("named", () => { throw new Error("Resolve the draft conflict first."); }, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ outcome: "declined" })));
    store.registerSubmissionComposer("named", () => ({ submission: Promise.reject(new Error("Delivery response lost.")) }), true, {});
    listeners.get("composerHandoff")!(handoffEvent({ handoffId: "handoff-2" }));
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledWith({ ...context, handoffId: "handoff-2", admittedMode: null }));
    expect(store.getSnapshot().error).toBe("Delivery response lost.");
    expect(detached).not.toHaveBeenCalled();
    store.dispose();
  });

  it("leaves dictation recoverable when the departure draft cannot be saved", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    store.publishComposerDraftFlush("named", Promise.reject(new Error("An attachment has not finished uploading.")), {});
    // Observe the rejected departure before the native offer arrives, as happens
    // when recognition completes after the user has already changed threads.
    await Promise.resolve();
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false, message: "An attachment has not finished uploading." }));
    expect(detached).not.toHaveBeenCalled();
    expect(plugin.sendRecording).not.toHaveBeenCalled();
    store.dispose();
  });

  it("lets a newer successful flush from the same queue supersede an older failure while waiting", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let fail!: (error: Error) => void;
    const owner = {};
    store.publishComposerDraftFlush("named", new Promise<void>((_resolve, reject) => { fail = reject; }), owner);
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
    await Promise.resolve();
    store.publishComposerDraftFlush("named", Promise.resolve(), owner);
    fail(new Error("Earlier save failed."));
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "accepted", submissionPending: false }));
    expect(detached).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("bounds the wait for a departing draft without starting a detached send later", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finish!: () => void;
    store.publishComposerDraftFlush("named", new Promise<void>(resolve => { finish = resolve; }), {});
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.advanceTimersByTimeAsync(30_001);
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false,
      message: "The saved composer draft is taking too long. Open the original thread to review the message." });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(detached).not.toHaveBeenCalled();
    store.dispose();
  });

  it.each(["stopped", "connection", "hidden", "dispose"] as const)("cancels a detached draft wait when %s", async change => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finish!: () => void;
    store.publishComposerDraftFlush("named", new Promise<void>(resolve => { finish = resolve; }), {});
    const detached = vi.fn(async () => undefined);
    store.registerDetachedSubmissionHandler(detached);
    listeners.get("composerHandoff")!(handoffEvent());
    // Claim has completed, but the saved draft still belongs to the departing composer.
    await vi.waitFor(() => expect(store.getSnapshot().native?.phase).toBe("submitting"));
    await Promise.resolve();
    if (change === "dispose") store.dispose();
    else listeners.get("stateChanged")!(voiceComposerHandoffSnapshot(handoffEvent(), { stateRevision: 2,
      ...(change === "stopped" ? { active: null } : {}),
      ...(change === "connection" ? { connectionGeneration: 2 } : {}),
      ...(change === "hidden" ? { foreground: { visible: false, threadId: null, threadTitle: null, composerAvailable: false } } : {}),
    }));
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({
      ...context, outcome: "declined", submissionPending: false,
    })));
    finish();
    await Promise.resolve();
    expect(detached).not.toHaveBeenCalled();
    store.dispose();
  });

  it("keeps durable detached adoption after cancellation during its save and settles the original attempt", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finishSave!: (adoption: VoiceComposerAdoption) => void;
    let guard!: VoiceDetachedComposerContext;
    store.registerDetachedSubmissionHandler(async (_event, context) => {
      guard = context;
      context.assertCurrent();
      return new Promise(resolve => { finishSave = resolve; });
    });
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(finishSave).toBeDefined());
    listeners.get("stateChanged")!(voiceComposerHandoffSnapshot(handoffEvent(), { stateRevision: 2, active: null }));
    expect(guard.signal.aborted).toBe(true);
    expect(() => guard.assertCurrent()).toThrow("recording changed");
    expect(plugin.completeComposerHandoff).not.toHaveBeenCalled();
    finishSave({ submission: Promise.resolve("submit" as const) });
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: "submit" }));
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context, outcome: "accepted", submissionPending: true });
    store.dispose();
  });

  it("keeps cancellation active while an adopted detached delivery is still preparing its request", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let finish!: () => void;
    let guard!: VoiceDetachedComposerContext;
    plugin.completeComposerHandoff.mockResolvedValueOnce(snapshot({ stateRevision: 2,
      foreground: { visible: true, threadId: "other", threadTitle: null, composerAvailable: true } }));
    store.registerDetachedSubmissionHandler(async (_event, context) => {
      guard = context;
      return { submission: new Promise<"submit">(resolve => { finish = () => resolve("submit"); }) };
    });
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ outcome: "accepted" })));
    // Acceptance retires the recording; this must not cancel the adopted send.
    await vi.waitFor(() => expect(store.getSnapshot().native?.active).toBeNull());
    expect(guard.signal.aborted).toBe(false);
    // Like the live composer path, an adopted send continues in the background.
    vi.stubGlobal("document", { visibilityState: "hidden" });
    listeners.get("stateChanged")!(snapshot({ stateRevision: 3,
      foreground: { visible: false, threadId: null, threadTitle: null, composerAvailable: false } }));
    expect(guard.signal.aborted).toBe(false);
    expect(() => guard.assertCurrent()).not.toThrow();
    listeners.get("stateChanged")!(disconnectedVoiceSnapshot(2));
    expect(guard.signal.aborted).toBe(true);
    finish();
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: "submit" }));
    expect(plugin.completeComposerHandoff).toHaveBeenCalledOnce();
    store.dispose();
  });

  it.each(["connection", "dispose"])("does not invoke a stale composer after %s changes during claim", async change => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let release!: (value: NativeVoiceState) => void;
    plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    if (change === "dispose") store.dispose();
    else listeners.get("stateChanged")!(snapshot({ connectionGeneration: 2 }));
    release(voiceComposerHandoffSnapshot(handoffEvent()));
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false, message: "Open the recording's live Chat to send it with the composer." }));
    expect(accept).not.toHaveBeenCalled();
    if (change === "connection") expect(store.getSnapshot().native?.connectionGeneration).toBe(2);
    store.dispose();
  });

  it.each(["stopped", "replacement recording", "new interaction for the same recording", "retargeted", "no longer submitting"])(
    "does not stage speech when native is %s before the claim reply arrives", async change => {
      const { store, plugin, listeners } = fixture();
      await store.initialize();
      let release!: (value: NativeVoiceState) => void;
      plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      const accept = vi.fn();
      store.registerSubmissionComposer("named", accept, true, {});
      const offer = handoffEvent();
      const claimed = voiceComposerHandoffSnapshot(offer, { stateRevision: 2 });
      listeners.get("composerHandoff")!(offer);
      const newer = voiceComposerHandoffSnapshot(offer, { stateRevision: 3,
        ...(change === "stopped" ? { active: null } : {}),
        ...(change === "replacement recording" ? { active: { ...claimed.active!,
          recording: { ...claimed.active!.recording!, id: "replacement-recording" } } } : {}),
        ...(change === "new interaction for the same recording" ? { active: { ...claimed.active!, id: "new-interaction" } } : {}),
        ...(change === "retargeted" ? { active: { ...claimed.active!, recognitionThreadId: "other-thread" } } : {}),
        ...(change === "no longer submitting" ? { phase: "cancelling" } : {}),
      });
      listeners.get("stateChanged")!(newer);
      release(claimed);
      await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({
        ...context, outcome: "declined", submissionPending: false,
      })));
      expect(accept).not.toHaveBeenCalled();
      expect(store.getSnapshot().native).toEqual(newer);
      expect(plugin.sendRecording).not.toHaveBeenCalled();
      store.dispose();
    },
  );

  it("leaves a refused recording with native and reports the composer refusal", async () => {
    const { store, plugin, listeners } = fixture();
    const saved = recordingRecovery({ stage: "ready", hasUnrecognizedAudio: false, canSend: true, canCopyRecognizedText: true });
    const native = snapshot({ recordingRecovery: saved });
    plugin.setConnection.mockResolvedValue(native);
    plugin.claimComposerHandoff.mockResolvedValue(voiceComposerHandoffSnapshot(handoffEvent(), { recordingRecovery: saved }));
    plugin.completeComposerHandoff.mockResolvedValue(snapshot({ stateRevision: 2, recordingRecovery: saved }));
    await store.initialize();
    store.registerSubmissionComposer("named", () => { throw new Error("Resolve the draft conflict first."); }, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false, message: "Resolve the draft conflict first." }));
    expect(store.getSnapshot().native?.recordingRecovery).toEqual(saved);
    expect(plugin.discardRecording).not.toHaveBeenCalled();
    expect(plugin.sendRecording).not.toHaveBeenCalled();
    expect(plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    store.dispose();
  });

  it.each(["not visible"])(
    "declines a delayed claim when the latest native foreground is %s", async change => {
      const { store, plugin, listeners } = fixture();
      await store.initialize();
      let release!: (value: NativeVoiceState) => void;
      plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      const accept = vi.fn();
      store.registerSubmissionComposer("named", accept, true, {});
      const offer = handoffEvent();
      const claimed = voiceComposerHandoffSnapshot(offer, { stateRevision: 2 });
      listeners.get("composerHandoff")!(offer);
      const newer = { ...claimed, stateRevision: 3, foreground: { ...claimed.foreground,
        ...(change === "not visible" ? { visible: false } : {}),
        ...(change === "composer unavailable" ? { composerAvailable: false } : {}),
        ...(change === "different thread" ? { threadId: "other-thread" } : {}),
      } };
      listeners.get("stateChanged")!(newer);
      release(claimed);
      await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith({ ...context,
        outcome: "declined", submissionPending: false, message: "Open the recording's live Chat to send it with the composer." }));
      expect(accept).not.toHaveBeenCalled();
      expect(store.getSnapshot().native).toEqual(newer);
      store.dispose();
    },
  );

  it("does not capture speech after native rejects the claim", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    plugin.claimComposerHandoff.mockRejectedValue(new Error("The recording is no longer current."));
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().error).toBe("The recording is no longer current."));
    expect(accept).not.toHaveBeenCalled();
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context,
      outcome: "declined", submissionPending: false, message: "The recording is no longer current." });
    store.dispose();
  });

  it("releases a possibly claimed offer when the claim response is malformed without adopting speech", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    plugin.claimComposerHandoff.mockResolvedValueOnce({ version: NATIVE_VOICE_BRIDGE_VERSION } as NativeVoiceState);
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledOnce());
    expect(plugin.completeComposerHandoff).toHaveBeenCalledWith({ ...context, outcome: "declined", submissionPending: false,
      message: store.getSnapshot().error!.slice(0, 1024) });
    expect(accept).not.toHaveBeenCalled();
    expect(plugin.sendRecording).not.toHaveBeenCalled();
    expect(plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    expect(store.getSnapshot().error!.length).toBeGreaterThan(1024);
    store.dispose();
  });

  it("keeps a failed claim recoverable even when releasing the cancelled offer also rejects", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    plugin.claimComposerHandoff.mockRejectedValueOnce(new Error("Claim response lost."));
    plugin.completeComposerHandoff.mockRejectedValueOnce(new Error("The offer was already cancelled."));
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledWith({ ...context,
      outcome: "declined", submissionPending: false, message: "Claim response lost." }));
    expect(store.getSnapshot().error).toBe("Claim response lost.");
    expect(accept).not.toHaveBeenCalled();
    store.dispose();
  });

  it.each([
    ["disposal", "rejected"], ["disposal", "malformed"],
    ["connection change", "rejected"], ["connection change", "malformed"],
  ] as const)("releases the original unadopted reservation after %s and a %s claim response", async (change, failure) => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let resolve!: (value: NativeVoiceState) => void;
    let reject!: (error: Error) => void;
    plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise((success, rejected) => { resolve = success; reject = rejected; }));
    plugin.completeComposerHandoff.mockResolvedValueOnce(snapshot({ profileId: "other-profile", connectionGeneration: 2 }));
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    if (change === "disposal") store.dispose();
    else listeners.get("stateChanged")!(snapshot({ connectionGeneration: 2, stateRevision: 3 }));
    const before = store.getSnapshot();
    if (failure === "rejected") reject(new Error("Claim response lost."));
    else resolve({ version: NATIVE_VOICE_BRIDGE_VERSION } as NativeVoiceState);
    await vi.waitFor(() => expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...context, outcome: "declined", submissionPending: false, message: expect.any(String),
    })));
    expect(accept).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(before);
    expect(store.getSnapshot().error).toBeUndefined();
    if (change === "connection change") expect(store.getSnapshot().native?.connectionGeneration).toBe(2);
    expect(plugin.sendRecording).not.toHaveBeenCalled();
    store.dispose();
  });

  it("repairs a lost draft-only ownership acknowledgement without adopting a repeated offer twice", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    plugin.completeComposerHandoff.mockRejectedValue(new Error("Native acknowledgement failed."));
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.waitFor(() => expect(store.getSnapshot().error).toBe("Native acknowledgement failed."));
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context, outcome: "accepted", submissionPending: false });
    await vi.waitFor(() => expect(plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({ ...context, admittedMode: null }));
    listeners.get("composerHandoff")!(handoffEvent());
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent());
    expect(plugin.claimComposerHandoff).toHaveBeenCalledOnce();
    expect(plugin.completeComposerHandoff).toHaveBeenCalledOnce();
    expect(plugin.settleComposerSubmission).toHaveBeenCalledOnce();
    store.dispose();
  });

  it.each([
    { profileId: "other-profile", connectionGeneration: 2 },
    { serverOrigin: "https://other.test", connectionGeneration: 2 },
    { identity: "f".repeat(64), connectionGeneration: 2 },
    { connectionGeneration: 2 },
  ])("settles an adopted handoff without accepting a foreign completion response %j or reconnecting the old profile", async patch => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    const claimed = voiceComposerHandoffSnapshot(handoffEvent(), { stateRevision: 2 });
    plugin.claimComposerHandoff.mockResolvedValueOnce(claimed);
    plugin.completeComposerHandoff.mockResolvedValueOnce(snapshot(patch));
    const accept = vi.fn();
    store.registerSubmissionComposer("named", accept, true, {});
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.advanceTimersByTimeAsync(0);
    expect(accept).toHaveBeenCalledExactlyOnceWith(handoffEvent());
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context, outcome: "accepted", submissionPending: false });
    expect(store.getSnapshot().native).toEqual(claimed);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(plugin.setConnection).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("releases an unadopted claim without accepting another binding's completion response", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    plugin.claimComposerHandoff.mockRejectedValueOnce(new Error("Claim response lost."));
    plugin.completeComposerHandoff.mockResolvedValueOnce(snapshot({ profileId: "other-profile", connectionGeneration: 2 }));
    listeners.get("composerHandoff")!(handoffEvent());
    await vi.advanceTimersByTimeAsync(0);
    expect(plugin.completeComposerHandoff).toHaveBeenCalledExactlyOnceWith({ ...context, outcome: "declined", submissionPending: false, message: "Claim response lost." });
    expect(store.getSnapshot().native?.profileId).toBe("profile");
    expect(store.getSnapshot().error).toBe("Claim response lost.");
    await vi.advanceTimersByTimeAsync(2_001);
    expect(plugin.setConnection).toHaveBeenCalledOnce();
    store.dispose();
  });
});
describe("native voice state authority", () => {
  it.each(["stopPlayback", "stopInteraction"] as const)("%s interrupts a pending action, deduplicates taps, and rejects its late state", async action => {
    const { store, plugin } = fixture();
    await store.initialize();
    let releaseRecord!: (state: NativeVoiceState) => void;
    let releaseStop!: (state: NativeVoiceState) => void;
    plugin.recordDuringPlayback.mockImplementationOnce(() => new Promise(resolve => { releaseRecord = resolve; }));
    const stop = action === "stopPlayback" ? plugin.stopPlayback : plugin.stopCurrentInteraction;
    stop.mockImplementationOnce(() => new Promise(resolve => { releaseStop = resolve; }));
    const recording = store.run(() => plugin.recordDuringPlayback());
    const context = { expectedConnectionGeneration: 1, interactionId: "playing" };
    const stopping = store[action](context);
    expect(store[action](context)).toBe(stopping);
    expect(stop).toHaveBeenCalledExactlyOnceWith(context);
    const idle = snapshot({ stateRevision: 3, phase: "idle" });
    releaseStop(idle);
    await stopping;
    expect(store.getSnapshot().pending).toBe(true);
    releaseRecord(snapshot({ stateRevision: 2, phase: "listening" }));
    await recording;
    expect(store.getSnapshot()).toMatchObject({ native: idle, pending: false });
    store.dispose();
  });
  it("retains a notification open until native hydration and supports retry after transient startup failure", async () => {
    const { store, plugin, listeners, open } = fixture();
    plugin.setConnection.mockImplementationOnce(async () => {
      listeners.get("openThread")!(openEvent("notification-target"));
      throw new Error("Server unavailable");
    });
    await store.initialize();
    expect(open).not.toHaveBeenCalled();
    expect(store.getSnapshot().error).toBe("Server unavailable");
    await store.reconnect();
    expect(open).toHaveBeenCalledExactlyOnceWith("notification-target");
    expect(store.getSnapshot().native?.originClientId).toBeDefined();
    expect(store.getSnapshot().error).toBeUndefined();
    store.dispose();
  });
  it("rejects a stale resume read after a newer native playback/settings event", async () => {
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    let resolve!: (state: NativeVoiceState) => void;
    plugin.getState.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const refresh = store.refresh();
    const newer = snapshot({ stateRevision: 7, settingsRevision: 3, phase: "speaking" });
    listeners.get("stateChanged")!(newer);
    resolve(snapshot({ stateRevision: 2 }));
    await refresh;
    expect(store.getSnapshot().native).toEqual(newer);
    store.dispose();
  });
  it("refreshes the native settings revision and sends only the user's patch", async () => {
    const { store, plugin } = fixture();
    await store.initialize();
    const latest = snapshot({ stateRevision: 8, settingsRevision: 5 });
    plugin.getState.mockResolvedValue(latest);
    plugin.updateSettings.mockResolvedValue(snapshot({ ...latest, stateRevision: 9, settingsRevision: 6 }));
    await store.update({ autoListen: false });
    expect(plugin.updateSettings).toHaveBeenCalledWith({ expectedConnectionGeneration: 1, expectedRevision: 5, patch: { autoListen: false } });
    expect(store.getSnapshot().pending).toBe(false);
    store.dispose();
  });
  it("does not apply settings after the active native profile changes during hydration", async () => {
    const { store, plugin } = fixture();
    await store.initialize();
    plugin.getState.mockResolvedValue(snapshot({ profileId: "other", connectionGeneration: 2 }));
    await expect(store.update({ audioMode: "speak" })).rejects.toThrow("no longer active");
    expect(plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("fences old-profile callbacks and does not stop native work on WebView disposal", async () => {
    const { store, plugin, listeners, remove, open } = fixture();
    await store.initialize();
    listeners.get("stateChanged")!(snapshot({ profileId: "other", connectionGeneration: 0, stateRevision: 99 }));
    expect(store.getSnapshot().native?.stateRevision).toBe(1);
    listeners.get("openThread")!(openEvent("foreign", "other"));
    listeners.get("openThread")!(openEvent("own"));
    expect(open).toHaveBeenCalledExactlyOnceWith("own");
    store.dispose();
    expect(remove).toHaveBeenCalledTimes(6);
    expect(plugin.disconnect).not.toHaveBeenCalled();
    await expect(store.update({ autoListen: false })).rejects.toThrow("no longer active");
  });
  it("clears stale controls on native disconnect and fences older queued snapshots", async () => {
    const { store, listeners } = fixture();
    await store.initialize();
    listeners.get("stateChanged")!(snapshot({ connectionGeneration: 2, stateRevision: 1, profileId: null, serverOrigin: null, identity: null, originClientId: null }));
    expect(store.getSnapshot().native).toBeUndefined();
    expect(() => store.commandContext()).toThrow("no longer active");
    listeners.get("stateChanged")!(snapshot({ connectionGeneration: 1, stateRevision: 200, ready: true }));
    expect(store.getSnapshot().native).toBeUndefined();
    store.dispose();
  });
  it("keeps an admitted bridge command bound to its original native generation", async () => {
    const { store, listeners } = fixture();
    await store.initialize();
    const admitted = store.commandContext();
    listeners.get("stateChanged")!(snapshot({ connectionGeneration: 2, stateRevision: 1 }));
    expect(admitted).toEqual({ expectedConnectionGeneration: 1 });
    expect(store.commandContext()).toEqual({ expectedConnectionGeneration: 2 });
    store.dispose();
    expect(() => store.commandContext()).toThrow("no longer active");
  });
  it("never adopts settings from a different authenticated identity at the same endpoint", async () => {
    const { store, listeners, plugin } = fixture();
    await store.initialize();
    listeners.get("stateChanged")!(snapshot({ connectionGeneration: 2, identity: "f".repeat(64) }));
    expect(store.getSnapshot().native).toBeUndefined();
    plugin.getState.mockResolvedValue(snapshot({ connectionGeneration: 2, identity: "f".repeat(64) }));
    await expect(store.update({ audioMode: "speak" })).rejects.toThrow("no longer active");
    expect(plugin.updateSettings).not.toHaveBeenCalled();
    store.dispose();
  });
  it("retries a failed startup connection with capped backoff and stops once native state returns", async () => {
    vi.useFakeTimers();
    const { store, plugin } = fixture();
    plugin.setConnection.mockRejectedValue(new Error("Server unavailable"));
    await store.initialize();
    expect(plugin.setConnection).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(plugin.setConnection).toHaveBeenCalledTimes(1);
    let calls = 1;
    for (const delay of [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      await vi.advanceTimersByTimeAsync(delay - (calls === 1 ? 1_999 : 0));
      expect(plugin.setConnection).toHaveBeenCalledTimes(++calls);
    }
    expect(store.getSnapshot().native).toBeUndefined();
    expect(store.getSnapshot()).toMatchObject({ error: "Server unavailable", loading: false });
    plugin.setConnection.mockResolvedValue(snapshot());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(plugin.setConnection).toHaveBeenCalledTimes(++calls);
    expect(store.getSnapshot().native?.originClientId).toBeDefined();
    expect(store.getSnapshot().error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(plugin.setConnection).toHaveBeenCalledTimes(calls);
    store.dispose();
  });
  it("anchors the recording timer at Listening, across remounted controls, until this recording ends", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    const recording = snapshot({ settings: voiceSettings({ audioMode: "input" }), phase: "listening",
      active: { id: "first", eventKind: "manual", threadId: "a", threadTitle: null, recognitionThreadId: "a",
        recognitionThreadTitle: null, automatic: false, recording: { id: "capture", keepListening: false, reconnecting: false } } });
    plugin.setConnection.mockResolvedValue({ ...recording, phase: "arming" });
    await store.initialize();
    expect(store.getSnapshot().recordingStartedAt).toBeUndefined();
    listeners.get("stateChanged")!(recording);
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(5000);
    listeners.get("stateChanged")!(recording);
    expect(store.getSnapshot().recordingStartedAt).toBe(start);
    listeners.get("stateChanged")!({ ...recording, connectionGeneration: 2 });
    expect(store.getSnapshot().recordingStartedAt).toBe(Date.now());
    listeners.get("stateChanged")!({ ...recording, connectionGeneration: 2, phase: "recognizing" });
    expect(store.getSnapshot().recordingStartedAt).toBeUndefined();
    store.dispose();
  });
  it("keeps the call clock across repeated snapshots and resamples on foreground without polling", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    const call = snapshot({ settings: voiceSettings({ audioMode: "realtime" }),
      realtime: { phase: "active", generation: 3, target: { kind: "responses" } } });
    plugin.setConnection.mockResolvedValue(call);
    await store.initialize();
    const clock = store.getSnapshot().realtimeClock;
    expect(clock).toEqual({ activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0, phase: "audio", sampledAt: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(plugin.getState).not.toHaveBeenCalled();
    listeners.get("stateChanged")!(call);
    expect(store.getSnapshot().realtimeClock).toBe(clock);
    const timing = { activeMilliseconds: 90_000, standbyMilliseconds: 0, videoMilliseconds: 0 };
    plugin.getState.mockResolvedValue({ ...call, realtime: { ...call.realtime, timing } });
    store.foreground();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().realtimeClock).toEqual({ ...timing, phase: "audio", sampledAt: 60_000 });
    listeners.get("stateChanged")!(call);
    expect(store.getSnapshot().realtimeClock).toMatchObject(timing);
    listeners.get("stateChanged")!({ ...call, stateRevision: 2, realtime: { ...call.realtime, generation: 4 } });
    expect(store.getSnapshot().realtimeClock).toEqual({ activeMilliseconds: 0, standbyMilliseconds: 0, videoMilliseconds: 0, phase: "audio", sampledAt: 60_000 });
    listeners.get("stateChanged")!(snapshot({ stateRevision: 3 }));
    expect(store.getSnapshot().realtimeClock).toBeUndefined();
    store.dispose();
  });
  it("resamples on camera transitions and video duration changes even when audio totals match", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    const timing = { activeMilliseconds: 30_000, standbyMilliseconds: 0, videoMilliseconds: 0 };
    const call = snapshot({ settings: voiceSettings({ audioMode: "realtime" }),
      realtime: { phase: "active", generation: 3, target: { kind: "responses" }, videoAvailable: true, timing } });
    plugin.setConnection.mockResolvedValue(call);
    await store.initialize();
    const emit = (stateRevision: number, videoSharing: boolean, videoMilliseconds: number, standby = false) =>
      listeners.get("stateChanged")!({ ...call, stateRevision, realtime: {
        ...call.realtime, videoSharing, standby, timing: { ...timing, videoMilliseconds },
      } });
    await vi.advanceTimersByTimeAsync(1);
    emit(2, true, 0);
    expect(store.getSnapshot().realtimeClock).toMatchObject({ phase: "video", sampledAt: 1, videoMilliseconds: 0 });
    await vi.advanceTimersByTimeAsync(1);
    emit(3, true, 1);
    const sharing = store.getSnapshot().realtimeClock;
    expect(sharing).toMatchObject({ phase: "video", sampledAt: 2, videoMilliseconds: 1 });
    await vi.advanceTimersByTimeAsync(1);
    emit(3, true, 0);
    expect(store.getSnapshot().realtimeClock).toBe(sharing);
    emit(4, false, 1);
    expect(store.getSnapshot().realtimeClock).toMatchObject({ phase: "audio", sampledAt: 3, videoMilliseconds: 1 });
    emit(5, false, 1, true);
    emit(3, true, 1);
    expect(store.getSnapshot().realtimeClock).toMatchObject({ phase: "standby", videoMilliseconds: 1 });
    store.dispose();
  });
  it("reconnects at once on foreground, rehydrates a live connection, and retries after native drops this binding", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    plugin.setConnection.mockRejectedValueOnce(new Error("offline"));
    await store.initialize();
    store.foreground();
    await vi.advanceTimersByTimeAsync(0);
    expect(plugin.setConnection).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().native).toBeDefined();
    store.foreground();
    await vi.advanceTimersByTimeAsync(0);
    expect(plugin.getState).toHaveBeenCalledTimes(1);
    expect(plugin.setConnection).toHaveBeenCalledTimes(2);
    plugin.setConnection.mockResolvedValue(snapshot({ connectionGeneration: 3 }));
    listeners.get("stateChanged")!(disconnectedVoiceSnapshot(2));
    expect(store.getSnapshot().native).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(plugin.setConnection).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot().native?.connectionGeneration).toBe(3);
    store.dispose();
  });
  it("cancels a pending reconnect when the WebView store is disposed", async () => {
    vi.useFakeTimers();
    const { store, plugin, listeners } = fixture();
    await store.initialize();
    listeners.get("stateChanged")!(disconnectedVoiceSnapshot(2));
    store.dispose();
    store.foreground();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(plugin.setConnection).toHaveBeenCalledTimes(1);
  });
  it.each(["speaking", "announcing"] as const)("keeps a runtime error until %s begins or the user acts", async phase => {
    const { store, plugin, listeners } = fixture();
    const ready = (patch: Parameters<typeof snapshot>[0]) => snapshot({ ready: true, readiness: "ready", settings: voiceSettings({ audioMode: "speak" }), ...patch });
    plugin.setConnection.mockResolvedValue(ready({ phase: "recognizing" }));
    await store.initialize();
    const failure = { code: "voice_error", message: "Recognition failed." };
    listeners.get("stateChanged")!(ready({ stateRevision: 2, phase: "recognizing", errors: [failure] }));
    listeners.get("runtimeError")!(runtimeError(failure.message));
    listeners.get("stateChanged")!(ready({ stateRevision: 3, phase: "idle", errors: [failure] }));
    expect(store.getSnapshot().error).toBe("Recognition failed.");
    expect(store.getSnapshot().uncertainInputWarning).toBeUndefined();
    listeners.get("stateChanged")!(ready({ stateRevision: 4, phase, errors: [failure] }));
    expect(store.getSnapshot().error).toBeUndefined();
    expect(store.getSnapshot().uncertainInputWarning).toBeUndefined();
    listeners.get("runtimeError")!(runtimeError("Playback failed."));
    listeners.get("stateChanged")!(ready({ stateRevision: 5, phase: "idle" }));
    expect(store.getSnapshot().error).toBe("Playback failed.");
    await store.run(async () => ready({ stateRevision: 6, phase: "idle" }));
    expect(store.getSnapshot().error).toBeUndefined();
    store.dispose();
  });
  it("lists recent distinct errors newest first and hides cleared ones until native reports another", async () => {
    const { store, listeners } = fixture();
    await store.initialize();
    const timeout = { code: "adapter_handshake_timeout", message: "The voice adapter did not respond." };
    const microphone = { code: "microphone_failed", message: "The microphone failed." };
    const a = { code: "a", message: "A" }, b = { code: "b", message: "B" };
    listeners.get("stateChanged")!(snapshot({ stateRevision: 2, errors: [timeout, microphone, timeout, timeout, a, b] }));
    expect(recentVoiceErrors(store.getSnapshot())).toEqual(["B", "A", timeout.message]);
    store.dismissErrors();
    expect(recentVoiceErrors(store.getSnapshot())).toEqual([]);
    listeners.get("stateChanged")!(snapshot({ stateRevision: 3, errors: [microphone, timeout, timeout, a, b, timeout] }));
    expect(recentVoiceErrors(store.getSnapshot())).toEqual([timeout.message]);
    listeners.get("runtimeError")!(runtimeError(microphone.message));
    expect(recentVoiceErrors(store.getSnapshot())).toEqual([microphone.message, timeout.message]);
    listeners.get("stateChanged")!(snapshot({ connectionGeneration: 2, stateRevision: 1, errors: [a, b] }));
    expect(recentVoiceErrors(store.getSnapshot())).toEqual(["B", "A"]);
    store.dispose();
  });
  it("builds a function patch from refreshed native state and skips the write when it no longer applies", async () => {
    const { store, plugin } = fixture();
    await store.initialize();
    const resume = (current: NativeVoiceState) => current.settings.audioMode !== "off" && current.actions.canResume ? { audioMode: current.settings.audioMode } : null;
    plugin.getState.mockResolvedValue(snapshot({ stateRevision: 4, settingsRevision: 3, settings: voiceSettings({ audioMode: "input" }),
      actions: { ...snapshot().actions, canResume: true } }));
    await store.update(resume);
    expect(plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, expectedRevision: 3, patch: { audioMode: "input" } });
    plugin.getState.mockResolvedValue(snapshot({ stateRevision: 5, settingsRevision: 4 }));
    await store.update(resume);
    expect(plugin.updateSettings).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toMatchObject({ pending: false, native: { settingsRevision: 4 } });
    store.dispose();
  });
});

describe("uncertain desktop input warning", () => {
  const failure = { code: "input_submission_uncertain", message: "The send could not be confirmed. Check the thread before sending again. Nothing will be resent." };
  const ready = (patch: Partial<NativeVoiceState> = {}) => snapshot({ ready: true, readiness: "ready", phase: "idle",
    settings: voiceSettings({ audioMode: "speak" }), ...patch });

  it("keeps the runtime warning through automatic reconnect's empty snapshot, restored error, and ready progress", async () => {
    const { store, plugin, listeners } = fixture();
    plugin.setConnection.mockResolvedValue(ready({ phase: "submitting" }));
    await store.initialize();
    listeners.get("runtimeError")!({ ...runtimeError(failure.message), code: failure.code });
    expect(store.getSnapshot().uncertainInputWarning).toBe(failure.message);
    listeners.get("stateChanged")!(ready({ stateRevision: 2, ready: false, readiness: "clientDisconnected", errors: [failure] }));
    for (const state of [
      ready({ connectionGeneration: 2, stateRevision: 1, ready: false, readiness: "starting", phase: "starting" }),
      ready({ connectionGeneration: 2, stateRevision: 2, ready: false, readiness: "starting", phase: "starting", errors: [failure] }),
      ready({ connectionGeneration: 2, stateRevision: 3, errors: [failure] }),
      ready({ connectionGeneration: 2, stateRevision: 4, phase: "speaking", errors: [failure] }),
    ]) {
      listeners.get("stateChanged")!(state);
      expect(store.getSnapshot().uncertainInputWarning).toBe(failure.message);
      expect(recentVoiceErrors(store.getSnapshot())).toEqual([failure.message]);
    }
    expect(store.getSnapshot().error).toBeUndefined();
    store.dispose();
  });

  it("hydrates the warning when native retained the error before this store subscribed", async () => {
    const { store, plugin } = fixture();
    plugin.setConnection.mockResolvedValue(ready({ errors: [failure] }));
    await store.initialize();
    expect(store.getSnapshot().uncertainInputWarning).toBe(failure.message);
    expect(recentVoiceErrors(store.getSnapshot())).toEqual([failure.message]);
    store.dispose();
  });

  it.each(["dismiss", "action"] as const)("keeps the warning acknowledged after %s across repeated snapshots and reconnects", async acknowledgement => {
    const { store, plugin, listeners } = fixture();
    plugin.setConnection.mockResolvedValue(ready({ errors: [failure] }));
    await store.initialize();
    if (acknowledgement === "dismiss") store.dismissErrors();
    else await store.run(async () => ready({ stateRevision: 2, errors: [failure] }));
    expect(store.getSnapshot().uncertainInputWarning).toBeUndefined();
    for (const generation of [2, 3]) {
      for (const state of [
        ready({ connectionGeneration: generation, stateRevision: 1, ready: false, readiness: "starting", phase: "starting" }),
        ready({ connectionGeneration: generation, stateRevision: 2, ready: false, readiness: "starting", phase: "starting", errors: [failure] }),
        ready({ connectionGeneration: generation, stateRevision: 3, errors: [failure] }),
      ]) {
        listeners.get("stateChanged")!(state);
        expect(store.getSnapshot().uncertainInputWarning).toBeUndefined();
        if (acknowledgement === "dismiss") expect(recentVoiceErrors(store.getSnapshot())).toEqual([]);
      }
    }
    // A separate send can fail with exactly the same message after acknowledgement.
    listeners.get("runtimeError")!({ ...runtimeError(failure.message, 3), code: failure.code });
    listeners.get("stateChanged")!(ready({ connectionGeneration: 3, stateRevision: 4, errors: [failure, failure] }));
    expect(store.getSnapshot().uncertainInputWarning).toBe(failure.message);
    expect(recentVoiceErrors(store.getSnapshot())).toEqual([failure.message]);
    store.dispose();
  });

  it("shows a new identical runtime failure even when the bounded native error list no longer changes", async () => {
    const { store, plugin, listeners } = fixture();
    const errors = Array.from({ length: 16 }, () => failure);
    plugin.setConnection.mockResolvedValue(ready({ errors }));
    await store.initialize();
    store.dismissErrors();
    expect(recentVoiceErrors(store.getSnapshot())).toEqual([]);
    listeners.get("runtimeError")!({ ...runtimeError(failure.message), code: failure.code });
    listeners.get("stateChanged")!(ready({ stateRevision: 2, errors }));
    expect(store.getSnapshot().uncertainInputWarning).toBe(failure.message);
    expect(recentVoiceErrors(store.getSnapshot())).toEqual([failure.message]);
    store.dispose();
  });
});

describe("turn reply replay", () => {
  const reply = { threadId: "thread-1", turnId: "turn-1", threadTitle: "Release review", variant: "full" as const, text: "Stored final answer." };
  it("sends the reply with the current connection generation and accepts native's published snapshot", async () => {
    const { store, plugin } = fixture();
    await store.initialize();
    const queued = snapshot({ stateRevision: 4, phase: "speaking", active: { id: "replay", eventKind: "replay", threadId: "thread-1",
      threadTitle: null, recognitionThreadId: null, recognitionThreadTitle: null, automatic: false, recording: null } });
    plugin.speakReply.mockResolvedValue(queued);
    await store.speakReply(reply);
    expect(plugin.speakReply).toHaveBeenCalledExactlyOnceWith({ expectedConnectionGeneration: 1, ...reply });
    expect(store.getSnapshot()).toMatchObject({ native: queued, pending: false });
    store.dispose();
  });
  it("rejects with native's error and reports it like any voice action", async () => {
    const { store, plugin } = fixture();
    await store.initialize();
    const failure = Object.assign(new Error("Voice is not ready to record yet."), { code: "voice_not_ready" });
    plugin.speakReply.mockRejectedValue(failure);
    await expect(store.speakReply(reply)).rejects.toBe(failure);
    expect(store.getSnapshot()).toMatchObject({ error: "Voice is not ready to record yet.", pending: false });
    store.dispose();
    await expect(store.speakReply(reply)).rejects.toThrow("no longer active");
    expect(plugin.speakReply).toHaveBeenCalledOnce();
  });
});
