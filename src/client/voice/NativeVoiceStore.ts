import { canEnableVoice, lastEnabledVoiceMode, rememberEnabledVoiceMode } from "./voice-session.js";
import type { PluginListenerHandle } from "@capacitor/core";
import type { DirectInputReceipt } from "../../shared/protocol/thread-input.js";
import { initialThreadDeliveryPreference } from "../../shared/protocol/conversation.js";
import { recordVoiceSendDiagnostic } from "./voice-send-diagnostics.js";
import { beginResumeWork } from "../app/android-resume-timing.js";
import type { RealtimeClock } from "./realtime-voice-cost.js";
import { nativeRecordingTextSchema, nativeVoiceComposerHandoffSchema, nativeVoiceInputSubmittedSchema, nativeVoiceStateSchema, type DesktopWidgetCall, type NativeDictationEnvironment, type NativeRecordingRecoveryCommandContext, type NativeReplySpeech, type NativeVoiceCommandContext, type NativeVoiceComposerHandoff, type NativeVoiceInputSubmitted, type NativeVoiceInteractionCommandContext, type NativeVoicePlugin, type NativeVoiceSettings, type NativeVoiceState } from "./native-voice-plugin.js";

type NativeVoiceError = NativeVoiceState["errors"][number];
export interface VoiceClientState {
  readonly native?: NativeVoiceState;
  readonly realtimeClock?: RealtimeClock;
  /** Keep the same recording clock when voice controls are hidden and reopened. */
  readonly recordingStartedAt?: number;
  readonly loading: boolean;
  readonly pending: boolean;
  /** Keep the requested call available for the host's final authorization. */
  readonly startingDesktopCall?: boolean;
  /** The latest action, connection, or runtime failure. It stays until the next user action, a reconnect, or progress. */
  readonly error?: string;
  /** A desktop send may have reached Sedes. Automatic reconnect or progress cannot acknowledge this warning. */
  readonly uncertainInputWarning?: string;
  /** Copying into a composer leaves the native recovery item intact. */
  readonly addedRecording?: NativeRecordingRecoveryCommandContext;
  /** Native errors the user cleared on this device; native keeps its own bounded list. */
  readonly dismissedErrors?: { readonly connectionGeneration: number; readonly errors: readonly NativeVoiceError[] };
}
export type VoiceSettingsPatch = Partial<NativeVoiceSettings> | ((current: NativeVoiceState) => Partial<NativeVoiceSettings> | null);
/** The captured submission outlives the composer. Only a confirmed receipt authorizes another recording. */
export type VoiceComposerAdoption = { readonly submission?: Promise<DirectInputReceipt["admittedMode"] | null> } | void;
/** Only pre-adoption work is cancellable. Once speech is saved, return ownership even if this guard changed during the write. */
export interface VoiceDetachedComposerContext {
  readonly signal: AbortSignal;
  assertCurrent(): void;
  /** Final synchronous check before the first draft write; a returning live composer can take over only before this boundary. */
  beginSave(): void;
}
type DetachedSubmissionHandler = (event: NativeVoiceComposerHandoff, context: VoiceDetachedComposerContext) => Promise<VoiceComposerAdoption>;
interface ComposerDraftFlush {
  readonly promise: Promise<void>;
  /** Mixed pending queues cannot use the same-composer shortcut. */
  readonly owner: object | undefined;
  settled?: PromiseSettledResult<void>;
}
class ComposerReturnedBeforeSave extends Error {
  constructor() { super("The original message composer is available again."); }
}
const COMPOSER_HANDOFF_WAIT_MS = 30_000;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const UNCERTAIN_INPUT_CODE = "input_submission_uncertain";
/** Entering one of these phases means a new interaction is under way, so an earlier failure no longer describes the bar. */
const PROGRESS_PHASES = new Set<NativeVoiceState["phase"]>(["starting", "synthesizing", "speaking", "waiting_for_reply_text", "waiting_for_update", "validating", "announcing", "arming", "listening", "recognizing", "submitting"]);

/** Native snapshots are authoritative, including changes made while the WebView was suspended. */
export class NativeVoiceStore {
  #state: VoiceClientState = { loading: true, pending: false };
  #listeners = new Set<() => void>();
  #inputSubmittedListeners = new Set<(event: NativeVoiceInputSubmitted) => void>();
  #seenSubmissions = new Set<string>();
  #handles: PluginListenerHandle[] = [];
  #disposed = false;
  #listening = false;
  #connected = false;
  #connecting: Promise<NativeVoiceState> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryAttempt = 0;
  #pendingOpenThread: string | undefined;
  #generation = -1;
  #revision = -1;
  #pendingActions = 0;
  #actionSequence = 0;
  #stopping = new Map<string, Promise<void>>();
  #composers = new Map<string, (text: string) => void>();
  #composerListeners = new Set<() => void>();
  #submissionComposers = new Map<string, { readonly accept: (event: NativeVoiceComposerHandoff) => VoiceComposerAdoption; readonly ready: boolean; readonly owner: object; mode: "steer" | "queue" }>();
  #detachedSubmissionHandler: DetachedSubmissionHandler | undefined;
  #composerDraftFlushes = new Map<string, ComposerDraftFlush>();
  #handoffControllers = new Set<AbortController>();
  #submissionComposerListeners = new Set<() => void>();
  #seenHandoffs = new Set<string>();
  #seenUncertainInputs: readonly NativeVoiceError[] = [];
  #openFromNative: (threadId: string) => void;
  constructor(readonly plugin: NativeVoicePlugin, readonly connection: { profileId: string; serverOrigin: string; identity: string }, readonly openThread: (threadId: string) => void) {
    this.#openFromNative = openThread;
  }
  /** The mounted card can reveal Chat behind the drawer. Saved dictation closes it only after a successful append. */
  registerNativeThreadOpener(open: (threadId: string) => void): () => void {
    this.#openFromNative = open;
    return () => { if (this.#openFromNative === open) this.#openFromNative = this.openThread; };
  }
  getSnapshot = (): VoiceClientState => this.#state;
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; };
  /** Live UI intent only: new subscribers do not receive earlier submissions. */
  subscribeInputSubmitted = (listener: (event: NativeVoiceInputSubmitted) => void): (() => void) => {
    this.#inputSubmittedListeners.add(listener);
    return () => { this.#inputSubmittedListeners.delete(listener); };
  };
  get disposed(): boolean { return this.#disposed; }
  commandContext(): NativeVoiceCommandContext {
    const current = this.#state.native;
    if (this.#disposed || !current) throw new Error("This voice connection is no longer active.");
    return { expectedConnectionGeneration: current.connectionGeneration };
  }

  /** Active views register their composer, or an error when no composer is available. Composers own drafts and autosave. */
  registerComposer(threadId: string, append: (text: string) => void): () => void {
    this.#composers.set(threadId, append);
    for (const listener of this.#composerListeners) listener();
    return () => { if (this.#composers.get(threadId) === append) this.#composers.delete(threadId); };
  }
  /** Presence freezes native composer intent independently of readiness to capture the live draft. */
  registerSubmissionComposer(threadId: string, accept: (event: NativeVoiceComposerHandoff) => VoiceComposerAdoption, ready: boolean, owner: object,
    mode: "steer" | "queue" = initialThreadDeliveryPreference.mode): () => void {
    const registration = { accept, ready, owner, mode };
    this.#submissionComposers.set(threadId, registration);
    this.#notifySubmissionComposers();
    return () => {
      if (this.#submissionComposers.get(threadId) !== registration) return;
      this.#submissionComposers.delete(threadId);
      this.#notifySubmissionComposers();
    };
  }
  /** Mounted above thread navigation, this submits the original thread's saved composer after its departing view has flushed. */
  registerDetachedSubmissionHandler(handler: DetachedSubmissionHandler): () => void {
    this.#detachedSubmissionHandler = handler;
    return () => { if (this.#detachedSubmissionHandler === handler) this.#detachedSubmissionHandler = undefined; };
  }
  /** Publish synchronously before unregistering, including rejected flushes that must prevent an incomplete draft from sending. */
  publishComposerDraftFlush(threadId: string, flush: Promise<unknown>, owner: object): void {
    const previous = this.#composerDraftFlushes.get(threadId);
    const current = flush.then(() => undefined);
    const pendingPrevious = previous && !previous.settled ? previous : undefined;
    const pendingOwner = pendingPrevious && pendingPrevious.owner !== owner ? undefined : owner;
    // A clean remount can publish an already-resolved flush while the old view's
    // final PUT is still pending. Retain every unfinished write before reading.
    const pending = pendingPrevious ? Promise.allSettled([pendingPrevious.promise, current]).then(([earlier, latest]) => {
      if (latest.status === "rejected") throw latest.reason;
      // One queue's corrected successor can supersede its earlier failure. A
      // different queue's clean flush cannot prove those unsaved edits survived.
      if (earlier.status === "rejected" && pendingOwner === undefined) throw earlier.reason;
    }) : current;
    const record: ComposerDraftFlush = { promise: pending, owner: pendingOwner };
    // Departure can happen long before a voice handoff. Observe failures now,
    // retaining the rejection for a later handoff to report through recovery.
    void pending.then(() => { record.settled = { status: "fulfilled", value: undefined }; }, reason => { record.settled = { status: "rejected", reason }; });
    this.#composerDraftFlushes.set(threadId, record);
  }
  updateSubmissionComposerMode(threadId: string, owner: object, mode: "steer" | "queue"): void {
    const current = this.#submissionComposers.get(threadId);
    if (current?.owner === owner && current.mode !== mode) {
      current.mode = mode;
      this.#notifySubmissionComposers();
    }
  }
  submissionComposerMode = (threadId: string | null) => threadId ? this.#submissionComposers.get(threadId)?.mode : undefined;
  hasSubmissionComposer = (threadId: string | null): boolean => threadId !== null && this.#submissionComposers.has(threadId);
  subscribeSubmissionComposers = (listener: () => void): (() => void) => {
    this.#submissionComposerListeners.add(listener);
    return () => { this.#submissionComposerListeners.delete(listener); };
  };
  #notifySubmissionComposers(): void {
    for (const listener of this.#submissionComposerListeners) listener();
  }
  #matchesHandoff(event: NativeVoiceComposerHandoff): boolean {
    return !this.#disposed && this.#connected && this.#state.native !== undefined &&
      event.profileId === this.connection.profileId && event.serverOrigin === this.connection.serverOrigin &&
      event.identity === this.connection.identity && event.connectionGeneration === this.#generation;
  }
  #acceptHandoffCompletion(event: NativeVoiceComposerHandoff, raw: NativeVoiceState): void {
    const state = nativeVoiceStateSchema.parse(raw);
    // Native can settle the original reservation after a connection switch,
    // returning that new session's state. It does not belong to this handoff.
    if (this.#matchesHandoff(event) && state.connectionGeneration === event.connectionGeneration &&
        state.profileId === event.profileId && state.serverOrigin === event.serverOrigin && state.identity === event.identity)
      this.#accept(state);
  }
  #assertHandoffBinding(event: NativeVoiceComposerHandoff): void {
    if (!this.#matchesHandoff(event))
      throw new Error("Open the recording's live Chat to send it with the composer.");
  }
  #assertHandoffCurrent(event: NativeVoiceComposerHandoff, interactionId: string | undefined): void {
    this.#assertHandoffBinding(event);
    const current = this.#state.native!;
    if ((typeof document !== "undefined" && document.visibilityState === "hidden") || !current.foreground.visible)
      throw new Error("Open the recording's live Chat to send it with the composer.");
    if (current.phase !== "submitting" || current.active?.id !== interactionId ||
        current.active?.recording?.id !== event.recordingId || current.active.recognitionThreadId !== event.threadId)
      throw new Error("The recording changed before the composer could accept it.");
  }
  #readySubmissionComposer(threadId: string): ((event: NativeVoiceComposerHandoff) => VoiceComposerAdoption) | undefined {
    const composer = this.#submissionComposers.get(threadId);
    if (!composer?.ready) return;
    // The newest record includes every preceding unfinished write. One queue
    // can serialize its own flush, but cannot overtake another queue's edits.
    const flush = this.#composerDraftFlushes.get(threadId);
    if (flush && !flush.settled && composer.owner !== flush.owner)
      throw new Error("The original composer's draft is still saving. Wait for it to finish, then retry the saved dictation.");
    return composer.accept;
  }
  async #adoptDetached(event: NativeVoiceComposerHandoff, interactionId: string | undefined): Promise<VoiceComposerAdoption> {
    const handler = this.#detachedSubmissionHandler;
    if (!handler) throw new Error("Open the recording's live Chat to send it with the composer.");
    const controller = new AbortController();
    this.#handoffControllers.add(controller);
    let speechAdopted = false;
    let saveStarted = false;
    const assertCurrent = () => {
      if (controller.signal.aborted) throw controller.signal.reason;
      // Native retires the recording once ownership is acknowledged. A send
      // already adopted into its draft still belongs to the original connection.
      if (speechAdopted) this.#assertHandoffBinding(event);
      else this.#assertHandoffCurrent(event, interactionId);
      if (!speechAdopted && !saveStarted && this.#submissionComposers.get(event.threadId)?.ready) throw new ComposerReturnedBeforeSave();
    };
    const beginSave = () => { assertCurrent(); saveStarted = true; };
    const check = () => {
      try { assertCurrent(); }
      catch (error) { controller.abort(error); }
    };
    const unsubscribe = this.subscribe(check);
    const unsubscribeComposers = this.subscribeSubmissionComposers(check);
    const timer = setTimeout(() => controller.abort(new Error("The saved composer draft is taking too long. Open the original thread to review the message.")), COMPOSER_HANDOFF_WAIT_MS);
    if (typeof document !== "undefined") document.addEventListener?.("visibilitychange", check);
    const cleanup = () => {
      clearTimeout(timer);
      unsubscribe();
      unsubscribeComposers();
      if (typeof document !== "undefined") document.removeEventListener?.("visibilitychange", check);
      this.#handoffControllers.delete(controller);
    };
    let submissionOwnsGuard = false;
    try {
      let flush: ComposerDraftFlush | undefined;
      // A new departure can supersede a flush while an earlier save is pending.
      // Do not read the server draft until the latest published write settles.
      do {
        assertCurrent();
        flush = this.#composerDraftFlushes.get(event.threadId);
        if (flush) {
          try {
            await this.#awaitHandoffFlush(flush.promise, controller.signal);
          }
          catch (error) {
            // A subsequent departure may already be saving a corrected draft.
            // Only the current flush's failure fences this handoff.
            if (controller.signal.aborted || flush === this.#composerDraftFlushes.get(event.threadId)) throw error;
          }
        }
      } while (flush !== this.#composerDraftFlushes.get(event.threadId));
      assertCurrent();
      // Do not race this promise against cancellation: a write already in flight
      // may have durably adopted speech and must settle ownership exactly once.
      const adopted = await handler(event, { signal: controller.signal, assertCurrent, beginSave });
      speechAdopted = true;
      if (adopted?.submission) {
        submissionOwnsGuard = true;
        // Delivery may still be preparing its authenticated request. Keep
        // cancellation live until it settles, but the adoption deadline is over.
        void adopted.submission.then(cleanup, cleanup);
      }
      return adopted;
    } catch (error) {
      if (!saveStarted && controller.signal.reason instanceof ComposerReturnedBeforeSave) {
        // The detached read/flush was cancelled before any mutation. Capture the
        // returned composer's current local contents synchronously, just like an
        // original live handoff. Its own refusal remains final.
        this.#assertHandoffCurrent(event, interactionId);
        const accept = this.#readySubmissionComposer(event.threadId);
        if (accept) return accept(event);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (!submissionOwnsGuard) cleanup();
    }
  }
  #awaitHandoffFlush(flush: Promise<void>, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      void flush.then(() => { signal.removeEventListener("abort", abort); resolve(); }, error => {
        signal.removeEventListener("abort", abort); reject(error);
      });
    });
  }
  async #handoff(event: NativeVoiceComposerHandoff): Promise<void> {
    const diagnostic = { recordingId: event.recordingId, connectionGeneration: event.connectionGeneration };
    recordVoiceSendDiagnostic("handoff_received", diagnostic);
    const context = { expectedConnectionGeneration: event.connectionGeneration, handoffId: event.handoffId };
    let claimed: NativeVoiceState;
    try {
      claimed = nativeVoiceStateSchema.parse(await this.plugin.claimComposerHandoff(context));
      this.#accept(claimed);
      recordVoiceSendDiagnostic("handoff_claimed", diagnostic);
    } catch (error) {
      recordVoiceSendDiagnostic("handoff_claim_failed", diagnostic);
      if (this.#matchesHandoff(event)) this.#error(error);
      // A failed bridge response can still follow a successful native claim.
      // No composer adopted it, so release the original reservation even if
      // this store was disposed or its connection changed while claiming.
      const message = (error instanceof Error ? error.message : "The composer handoff could not be confirmed.").slice(0, 1024);
      try {
        this.#acceptHandoffCompletion(event, await this.plugin.completeComposerHandoff({ ...context, outcome: "declined", submissionPending: false, message }));
      } catch { /* An already cancelled offer needs no further action. */ }
      return;
    }
    let outcome: "accepted" | "declined" = "declined";
    let message: string | undefined;
    let submission: Promise<{ admittedMode: DirectInputReceipt["admittedMode"] | null; error?: unknown }> | undefined;
    try {
      this.#assertHandoffCurrent(event, claimed.active?.id);
      // Layout registration is the current view's authority. Native foreground
      // thread/composer snapshots may still describe the preceding navigation.
      const accept = this.#readySubmissionComposer(event.threadId);
      recordVoiceSendDiagnostic("handoff_route_selected", { ...diagnostic, source: accept ? "live" : "saved" });
      // No await between checking the latest view and capturing its live draft.
      // A ready composer's refusal is final. An absent or resuming view uses the saved draft.
      const adopted = accept ? accept(event) : await this.#adoptDetached(event, claimed.active?.id);
      // Observe rejection immediately, including while native ownership acknowledgement
      // is pending. Delivery failure cannot return already adopted speech to recovery.
      submission = adopted?.submission?.then(admittedMode => ({ admittedMode }), error => ({ admittedMode: null, error }));
      outcome = "accepted";
      recordVoiceSendDiagnostic("handoff_adopted", { ...diagnostic, submissionPending: submission !== undefined });
    } catch (error) {
      recordVoiceSendDiagnostic("handoff_declined", diagnostic);
      message = (error instanceof Error ? error.message : "The composer could not accept this dictation.").slice(0, 1024);
    }
    let ownershipUnconfirmed = false;
    try {
      this.#acceptHandoffCompletion(event, await this.plugin.completeComposerHandoff({ ...context, outcome, submissionPending: submission !== undefined, ...(message ? { message } : {}) }));
      recordVoiceSendDiagnostic("handoff_completed", { ...diagnostic, outcome, submissionPending: submission !== undefined });
    } catch (error) {
      recordVoiceSendDiagnostic("handoff_completion_failed", diagnostic);
      ownershipUnconfirmed = outcome === "accepted";
      if (this.#matchesHandoff(event)) this.#error(error);
    }
    if (submission || ownershipUnconfirmed) {
      const result = await submission;
      if (result) recordVoiceSendDiagnostic("submission_settled", diagnostic);
      if (result && !result.admittedMode) recordVoiceSendDiagnostic("submission_failed", diagnostic);
      if (result && "error" in result && this.#matchesHandoff(event)) this.#error(result.error);
      // Settle the original reservation even after navigation, disposal, or a lost
      // ownership acknowledgement, including draft-only adoption. Never bind this
      // completion to a newer connection.
      try {
        this.#acceptHandoffCompletion(event, await this.plugin.settleComposerSubmission({ ...context, admittedMode: result?.admittedMode ?? null }));
      } catch (error) {
        if (this.#matchesHandoff(event)) this.#error(error);
      }
    }
  }
  async addRecordingToComposer(context: NativeRecordingRecoveryCommandContext): Promise<void> {
    await this.run(async () => {
      const current = () => {
        const native = this.#state.native, saved = native?.recordingRecovery;
        if (this.#disposed || native?.connectionGeneration !== context.expectedConnectionGeneration ||
            saved?.recordingId !== context.recordingId || saved.revision !== context.expectedRecoveryRevision)
          throw new Error("Saved dictation changed. Open it again.");
        return native;
      };
      current();
      const result = nativeRecordingTextSchema.parse(await this.plugin.readRecognizedRecordingText(context));
      const native = current();
      if (result.recordingId !== context.recordingId || result.revision !== context.expectedRecoveryRevision ||
          result.threadId !== native.recordingRecovery?.threadId) throw new Error("Saved dictation changed. Open it again.");
      const added = this.#state.addedRecording;
      if (added?.recordingId === context.recordingId && added.expectedRecoveryRevision === context.expectedRecoveryRevision &&
          added.expectedConnectionGeneration === context.expectedConnectionGeneration) return native;
      this.openThread(result.threadId);
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); unsubscribe(); this.#composerListeners.delete(check); };
        const check = () => {
          try {
            current();
            if (!this.#composers.has(result.threadId)) return;
            cleanup(); resolve();
          } catch (error) { cleanup(); reject(error); }
        };
        const unsubscribe = this.subscribe(check);
        const timer = setTimeout(() => { cleanup(); reject(new Error("The composer is unavailable. You can still copy the text.")); }, 10_000);
        this.#composerListeners.add(check);
        check();
      });
      current();
      const append = this.#composers.get(result.threadId);
      if (!append) throw new Error("The composer is unavailable. You can still copy the text.");
      // Synchronous insertion reads the composer's current draft. No delayed callback can add to another connection.
      append(result.text);
      this.#set({ ...this.#state, addedRecording: context });
      return current();
    });
  }

  async initialize(): Promise<void> {
    try {
      const accept = (state: NativeVoiceState) => {
        const finish = beginResumeWork("voiceUpdate");
        try { this.#accept(state); } catch (error) { this.#error(error); }
        finally { finish?.(); }
      };
      const results = await Promise.allSettled([
        this.plugin.addListener("stateChanged", accept),
        this.plugin.addListener("settingsChanged", accept),
        this.plugin.addListener("runtimeError", error => {
          if (error.connectionGeneration < this.#generation || error.profileId !== this.connection.profileId ||
            error.serverOrigin !== this.connection.serverOrigin || (error.identity !== null && error.identity !== this.connection.identity)) return;
          if (error.code === UNCERTAIN_INPUT_CODE)
            this.#set({ ...this.#state, error: error.message, uncertainInputWarning: error.message });
          else this.#error(new Error(error.message));
        }),
        this.plugin.addListener("openThread", event => {
          if (this.#disposed || event.profileId !== this.connection.profileId || event.serverOrigin !== this.connection.serverOrigin ||
            event.identity !== this.connection.identity || event.connectionGeneration < this.#generation) return;
          if (this.#connected) this.#openFromNative(event.threadId);
          else this.#pendingOpenThread = event.threadId;
        }),
        this.plugin.addListener("inputSubmitted", raw => {
          const parsed = nativeVoiceInputSubmittedSchema.safeParse(raw);
          if (!parsed.success || this.#disposed || !this.#connected || !this.#state.native ||
              (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
          const event = parsed.data;
          if (event.profileId !== this.connection.profileId || event.serverOrigin !== this.connection.serverOrigin ||
              event.identity !== this.connection.identity || event.connectionGeneration !== this.#generation ||
              this.#seenSubmissions.has(event.operationId)) return;
          this.#seenSubmissions.add(event.operationId);
          if (this.#seenSubmissions.size > 128) this.#seenSubmissions.delete(this.#seenSubmissions.values().next().value!);
          for (const listener of this.#inputSubmittedListeners) listener(event);
        }),
        this.plugin.addListener("composerHandoff", raw => {
          const parsed = nativeVoiceComposerHandoffSchema.safeParse(raw);
          if (!parsed.success || !this.#matchesHandoff(parsed.data) || this.#seenHandoffs.has(parsed.data.handoffId)) return;
          this.#seenHandoffs.add(parsed.data.handoffId);
          if (this.#seenHandoffs.size > 128) this.#seenHandoffs.delete(this.#seenHandoffs.values().next().value!);
          void this.#handoff(parsed.data);
        }),
      ]);
      const handles = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") {
        for (const handle of handles) void handle.remove();
        throw failed.reason;
      }
      if (this.#disposed) { for (const handle of handles) void handle.remove(); return; }
      this.#handles = handles;
      this.#listening = true;
      await this.#attemptConnect();
    } catch (error) { this.#error(error); }
    finally { this.#set({ ...this.#state, loading: false }); }
  }
  async reconnect(): Promise<void> {
    await this.run(() => this.#attemptConnect(true));
  }
  /** The app became visible, came back online, or resumed: reconnect a missing connection now, otherwise rehydrate. */
  foreground(): void {
    if (this.#disposed || !this.#listening) return;
    if (this.#state.native) {
      const finish = beginResumeWork("voiceRefresh");
      void this.refresh().then(() => finish?.(), () => finish?.());
    } else {
      const finish = beginResumeWork("voiceConnect");
      void this.#attemptConnect().then(() => finish?.(), error => { finish?.(); this.#error(error); });
    }
  }
  /** One connection attempt at a time; a failure retries with capped exponential backoff until native state is restored. */
  #attemptConnect(reconnect = false): Promise<NativeVoiceState> {
    this.#clearRetry();
    if (!this.#connecting) {
      const attempt: Promise<NativeVoiceState> = this.#connect(reconnect)
        .then(state => { this.#retryAttempt = 0; return state; }, (error: unknown) => { this.#scheduleRetry(); throw error; })
        .finally(() => { if (this.#connecting === attempt) this.#connecting = undefined; });
      this.#connecting = attempt;
    }
    return this.#connecting;
  }
  #scheduleRetry(): void {
    if (this.#disposed || this.#retryTimer !== undefined) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** this.#retryAttempt);
    this.#retryAttempt = Math.min(this.#retryAttempt + 1, 8);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      // A hidden or offline app waits for the foreground and online signals instead of polling.
      if (this.#disposed || this.#state.native || (typeof document !== "undefined" && document.visibilityState === "hidden") ||
        (typeof navigator !== "undefined" && navigator.onLine === false)) return;
      void this.#attemptConnect().catch(error => this.#error(error));
    }, delay);
  }
  #clearRetry(): void {
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }
  async #connect(reconnect: boolean): Promise<NativeVoiceState> {
    const state = nativeVoiceStateSchema.parse(await this.plugin.setConnection({ ...this.connection, ...(reconnect ? { reconnect: true } : {}) }));
    if (this.#disposed || state.profileId !== this.connection.profileId || state.serverOrigin !== this.connection.serverOrigin || state.identity !== this.connection.identity)
      throw new Error("This voice connection is no longer active.");
    this.#accept(state);
    if (!this.#state.native) throw new Error("This voice connection is no longer active.");
    this.#connected = true;
    const threadId = this.#pendingOpenThread;
    this.#pendingOpenThread = undefined;
    if (threadId) this.#openFromNative(threadId);
    return state;
  }
  async refresh(): Promise<void> {
    if (this.#disposed) throw new Error("This voice connection is no longer active.");
    const snapshot = await this.plugin.getState();
    this.#accept(snapshot);
    if (this.#disposed || snapshot.profileId !== this.connection.profileId || snapshot.serverOrigin !== this.connection.serverOrigin || snapshot.identity !== this.connection.identity)
      throw new Error("This voice connection is no longer active.");
  }
  /** Check native catalog freshness in the background without clearing a user-action error or locking controls. */
  async checkSpeechCatalog(): Promise<void> {
    this.#accept(await this.plugin.refreshSpeechCatalog({ ...this.commandContext(), force: false }));
  }
  /** A function patch is built from the refreshed native state, so it never writes back a stale rendered value; `null` skips the write. */
  async update(patch: VoiceSettingsPatch): Promise<void> {
    await this.run(async () => {
      await this.refresh();
      const state = this.#state.native;
      if (!state) throw new Error("Voice settings are unavailable. Reconnect to this server.");
      const next = typeof patch === "function" ? patch(state) : patch;
      return next ? this.plugin.updateSettings({ ...this.commandContext(), expectedRevision: state.settingsRevision, patch: next }) : state;
    });
  }
  setVoiceEnabled(enabled: boolean): Promise<void> {
    return this.update(current => {
      if ((current.settings.audioMode !== "off") === enabled) return null;
      const audioMode = enabled ? lastEnabledVoiceMode() : "off";
      if (enabled && audioMode !== "realtime" && !canEnableVoice(current.settings, current.speech.credentialConfigured))
        throw new Error("Set up speech in Voice settings.");
      return { audioMode };
    });
  }
  async setEarlyReplyPlayback(earlyReplyPlayback: NativeVoiceState["speech"]["earlyReplyPlayback"]): Promise<void> {
    await this.run(async () => {
      await this.refresh();
      const state = this.#state.native;
      if (!state) throw new Error("Voice settings are unavailable. Reconnect to this server.");
      return this.plugin.setEarlyReplyPlayback({ ...this.commandContext(),
        expectedEarlyReplyRevision: state.speech.earlyReplyRevision, earlyReplyPlayback });
    });
  }
  async setDictationEnvironment(preset: NativeDictationEnvironment): Promise<void> {
    await this.run(async () => {
      await this.refresh();
      const state = this.#state.native;
      const environment = state?.speech.dictationEnvironment;
      if (!state || !environment) throw new Error("Dictation environments are unavailable on this device.");
      if (environment.preset === preset) return state;
      return this.plugin.setDictationEnvironment({ ...this.commandContext(), expectedEnvironmentRevision: environment.revision, preset });
    });
  }
  async setSpeechAudioQuality(audioQuality: NativeVoiceState["speech"]["audioQuality"]): Promise<void> {
    await this.run(async () => {
      await this.refresh();
      const state = this.#state.native;
      if (!state) throw new Error("Voice settings are unavailable. Reconnect to this server.");
      return this.plugin.setSpeechAudioQuality({ ...this.commandContext(),
        expectedAudioQualityRevision: state.speech.audioQualityRevision, audioQuality });
    });
  }
  async run(action: () => Promise<NativeVoiceState>): Promise<void> {
    return this.#perform(action, false);
  }
  startDesktopCall(input: Parameters<NativeVoicePlugin["startRealtimeCall"]>[0] & { desktopWidget: DesktopWidgetCall }): Promise<void> {
    return this.#perform(() => this.plugin.startRealtimeCall(input), false, true);
  }
  /** Queues one ended turn's reply with current Auto-listen applying afterward; native rejects when voice is not ready, the text is empty, or the queue is full. */
  speakReply(reply: NativeReplySpeech): Promise<void> {
    return this.run(() => {
      if (this.#state.native?.settings.audioMode === "realtime") throw new Error("Select Input or Speak to play a reply.");
      return this.plugin.speakReply({ ...this.commandContext(), ...reply });
    });
  }
  /** End can interrupt an action in progress. Native validates the connection and call identity. */
  endRealtimeCall(context: Parameters<NativeVoicePlugin["endRealtimeCall"]>[0]): Promise<void> {
    return this.#interrupt(JSON.stringify(["endRealtimeCall", context.expectedConnectionGeneration, context.expectedRealtimeGeneration]),
      () => this.plugin.endRealtimeCall(context));
  }
  /** Mute can interrupt other actions for the current connection and call. */
  setRealtimeMuted(context: Parameters<NativeVoicePlugin["setRealtimeMuted"]>[0]): Promise<void> {
    const action = () => this.plugin.setRealtimeMuted(context);
    return context.muted
      ? this.#interrupt(JSON.stringify(["setRealtimeMuted", context.expectedConnectionGeneration, context.expectedRealtimeGeneration]), action)
      : this.run(action);
  }
  /** Cancel may stop capture while a durable Keep listening write is pending. Native fences both commands by identity. */
  stopInteraction(context: NativeVoiceInteractionCommandContext): Promise<void> {
    return this.#stop("stopCurrentInteraction", context);
  }
  /** Explicit playback Stop clears the queue; recording Cancel and headset taps retain their own behavior. */
  stopPlayback(context: NativeVoiceInteractionCommandContext): Promise<void> {
    return this.#stop("stopPlayback", context);
  }
  #stop(command: "stopCurrentInteraction" | "stopPlayback", context: NativeVoiceInteractionCommandContext): Promise<void> {
    return this.#interrupt(JSON.stringify([command, context.expectedConnectionGeneration, context.interactionId]), () => this.plugin[command](context));
  }
  #interrupt(key: string, action: () => Promise<NativeVoiceState>): Promise<void> {
    const pending = this.#stopping.get(key);
    if (pending) return pending;
    const stopping = this.#perform(action, true)
      .finally(() => { if (this.#stopping.get(key) === stopping) this.#stopping.delete(key); });
    this.#stopping.set(key, stopping);
    return stopping;
  }
  async #perform(action: () => Promise<NativeVoiceState>, interrupt: boolean, startingDesktopCall = false): Promise<void> {
    if (this.#disposed) throw new Error("This voice connection is no longer active.");
    if (this.#state.pending && !interrupt) throw new Error("A voice action is already in progress.");
    const sequence = ++this.#actionSequence;
    this.#pendingActions++;
    this.#set({ ...this.#state, pending: true, startingDesktopCall, error: undefined, uncertainInputWarning: undefined });
    try { this.#accept(await action()); }
    catch (error) { if (sequence === this.#actionSequence) this.#error(error); throw error; }
    finally { this.#pendingActions--; this.#set({ ...this.#state, pending: this.#pendingActions > 0, startingDesktopCall: false }); }
  }
  /** Hides the current native errors on this device until native reports a newer one. Native state is unchanged. */
  dismissErrors(): void {
    const native = this.#state.native;
    this.#set({ ...this.#state, error: undefined, uncertainInputWarning: undefined, dismissedErrors: native ? { connectionGeneration: native.connectionGeneration, errors: native.errors } : undefined });
  }
  dispose(): void {
    this.#disposed = true;
    for (const controller of this.#handoffControllers) controller.abort(new Error("This voice connection is no longer active."));
    this.#handoffControllers.clear();
    this.#composerDraftFlushes.clear();
    this.#detachedSubmissionHandler = undefined;
    for (const listener of this.#composerListeners) listener();
    this.#composers.clear();
    this.#submissionComposers.clear();
    this.#notifySubmissionComposers();
    this.#submissionComposerListeners.clear();
    this.#seenHandoffs.clear();
    this.#clearRetry();
    for (const handle of this.#handles) void handle.remove();
    this.#handles = [];
    this.#listeners.clear();
    this.#inputSubmittedListeners.clear();
    this.#seenSubmissions.clear();
    // Native owns the session beyond this WebView's lifetime.
  }
  #accept(raw: NativeVoiceState): void {
    if (this.#disposed) return;
    const state = nativeVoiceStateSchema.parse(raw);
    if (state.connectionGeneration < this.#generation ||
      (state.connectionGeneration === this.#generation && state.stateRevision < this.#revision)) return;
    if (state.connectionGeneration !== this.#generation) {
      this.#seenSubmissions.clear();
      this.#seenHandoffs.clear();
    }
    this.#generation = state.connectionGeneration;
    this.#revision = state.stateRevision;
    if (state.profileId !== this.connection.profileId || state.serverOrigin !== this.connection.serverOrigin || state.identity !== this.connection.identity) {
      this.#connected = false;
      this.#set({ loading: this.#state.loading, pending: this.#state.pending, uncertainInputWarning: this.#state.uncertainInputWarning,
        error: "Voice is disconnected. Retry the connection to use voice." });
      if (!this.#connecting) this.#scheduleRetry();
      return;
    }
    const previous = this.#state.native;
    const mode = state.settings.audioMode;
    if (mode !== "off" && mode !== previous?.settings.audioMode) rememberEnabledVoiceMode(mode);
    const progressed = !previous || previous.connectionGeneration !== state.connectionGeneration || (!previous.ready && state.ready) ||
      (previous.phase !== state.phase && PROGRESS_PHASES.has(state.phase));
    const uncertain = state.errors.filter(error => error.code === UNCERTAIN_INPUT_CODE);
    const newUncertain = errorsAfter(uncertain, this.#seenUncertainInputs).at(-1);
    // Automatic re-registration first publishes an empty error list and then
    // restores uncertain sends. Keep the observed list across that empty frame
    // so an acknowledged warning cannot reappear just because its generation changed.
    if (uncertain.length) this.#seenUncertainInputs = uncertain;
    const dismissed = this.#state.dismissedErrors;
    const dismissedErrors = dismissed && dismissed.connectionGeneration !== state.connectionGeneration
      ? { connectionGeneration: state.connectionGeneration, errors: dismissed.errors.filter(error => error.code === UNCERTAIN_INPUT_CODE) }
      : dismissed;
    // A command reply can repeat a published snapshot. Don't restart the running phase on a duplicate.
    const { timing, generation, standby, videoSharing } = state.realtime;
    const phase: RealtimeClock["phase"] = standby ? "standby" : videoSharing ? "video" : "audio";
    const clock = this.#state.realtimeClock;
    const samePhase = previous?.connectionGeneration === state.connectionGeneration &&
      previous.realtime.generation === generation && clock?.phase === phase;
    const realtimeClock = !timing ? undefined : samePhase && clock &&
      timing.activeMilliseconds <= clock.activeMilliseconds && timing.standbyMilliseconds <= clock.standbyMilliseconds &&
      timing.videoMilliseconds <= clock.videoMilliseconds
      ? clock : { ...timing, phase, sampledAt: Math.floor(performance.now()) };
    const recording = state.phase === "listening" && state.active?.recording;
    const recordingStartedAt = !recording ? undefined :
      previous?.connectionGeneration === state.connectionGeneration && previous.active?.recording?.id === recording.id
        ? this.#state.recordingStartedAt ?? Date.now() : Date.now();
    this.#set({ ...this.#state, native: state, realtimeClock, recordingStartedAt, error: progressed ? undefined : this.#state.error, dismissedErrors,
      uncertainInputWarning: newUncertain?.message ?? this.#state.uncertainInputWarning });
  }
  #error(error: unknown): void {
    this.#set({ ...this.#state, error: error instanceof Error ? error.message : "Voice is unavailable." });
  }
  #set(state: VoiceClientState): void {
    if (this.#disposed) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

/** Most recent distinct messages first: the store's latest failure, then native errors not cleared on this device. */
export function recentVoiceErrors(state: VoiceClientState, limit = 3): string[] {
  const native = state.native;
  const dismissed = native && state.dismissedErrors?.connectionGeneration === native.connectionGeneration ? state.dismissedErrors.errors : [];
  const fresh = native ? errorsAfter(native.errors, dismissed).map(error => error.message).reverse() : [];
  return [...new Set([...(state.uncertainInputWarning ? [state.uncertainInputWarning] : []), ...(state.error ? [state.error] : []), ...fresh])].slice(0, limit);
}
/** Native appends to a bounded list without identities; the cleared list's longest suffix that still prefixes the current list was already seen. */
function errorsAfter(current: readonly NativeVoiceError[], dismissed: readonly NativeVoiceError[]): readonly NativeVoiceError[] {
  for (let overlap = Math.min(current.length, dismissed.length); overlap > 0; overlap--) {
    const offset = dismissed.length - overlap;
    if (current.slice(0, overlap).every((error, index) => error.code === dismissed[offset + index]!.code && error.message === dismissed[offset + index]!.message))
      return current.slice(overlap);
  }
  return current;
}
