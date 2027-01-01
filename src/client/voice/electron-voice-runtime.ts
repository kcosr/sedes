import type { PluginListenerHandle } from "@capacitor/core";
import { z } from "zod";
import { clientVoiceSettingsSchema, type ClientActionResult, type ClientCommand, type ClientState } from "../../shared/protocol/client-controls.js";
import { notificationPolicySchema, progressParkedSchema, selectedAssistantResultSchema, turnSummaryBodySchema, voiceNotificationSchema, type NotificationPolicy, type VoiceNotification } from "../../shared/protocol/notification.js";
import { earlyReplyFrameSchema, type EarlyReplyFrame } from "../../shared/protocol/early-reply.js";
import { hasVisibleText } from "../../shared/visible-text.js";
import { ElectronEarlyReply, type EarlySpeechChunk } from "./electron-early-reply.js";
import { ElectronEarlyOutput } from "./electron-early-output.js";
import { threadPlaybackChangedSchema } from "../../shared/protocol/thread-playback.js";
import { directInputReceiptSchema, directInputRequestBodySchema, threadInputContextSchema, type ThreadInputContext } from "../../shared/protocol/thread-input.js";
import { configuredSedesServer } from "../app/server-endpoint.js";
import { ElectronVoiceAudio, type ElectronVoiceCaptureOptions, type ElectronVoicePlayback, type ElectronVoicePlaybackOptions } from "./electron-voice-audio.js";
import { ElectronVoiceConnection, type ElectronVoiceConnectionCallbacks, type ElectronVoiceConnectionLike } from "./electron-voice-connection.js";
import { electronSpeech, type ElectronSpeechCatalog } from "./electron-speech-plugin.js";
import { automaticTargetCurrent, finalReplyBody, ElectronVoiceQueue, notificationEligible, notificationListens, readsThreadFinal, sameReplay, summarySourceCurrent, stopCommand, voiceChunks, voiceItemText, type ElectronVoiceQueueItem } from "./electron-voice-policy.js";
import { base64Pcm, MemoryVoiceRecording } from "./electron-voice-recording.js";
import { ElectronRealtimeVoice, type ElectronRealtimeMedia } from "./electron-voice-realtime.js";
import { desktopVoiceSettings, ElectronVoicePreferences, emptyElectronVoiceState, type ElectronVoiceBinding, type VoicePreferenceStorage } from "./electron-voice-state.js";
import { DISPLAYED_REPLY_MAX_BYTES, nativeThreadTitle, type DesktopWidgetIdleInput, type NativeRealtimeVoiceTarget, type NativeVoiceCommandContext, type NativeVoiceComposerHandoff, type NativeVoicePlugin, type NativeVoiceSettings, type NativeVoiceState } from "./native-voice-plugin.js";
import { isSpeechMode } from "./voice-session.js";

interface DesktopAudio {
  listInputDevices(): Promise<Array<{ id: string; label: string }>>;
  startCapture(options: ElectronVoiceCaptureOptions): Promise<void>;
  stopCapture(): Promise<void>;
  createPlayback(options?: ElectronVoicePlaybackOptions): Promise<ElectronVoicePlayback>;
  playCue(kind: "start" | "success" | "failure", gain?: number, signal?: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}
export interface ElectronVoiceRuntimeDependencies {
  speech?: typeof electronSpeech;
  audio?: DesktopAudio;
  realtimeMedia?: ElectronRealtimeMedia;
  realtimeNow?: () => number;
  storage?: VoicePreferenceStorage;
  connection?: (binding: ElectronVoiceBinding, callbacks: ElectronVoiceConnectionCallbacks, resumeToken?: string) => ElectronVoiceConnectionLike;
  uuid?: () => string;
  now?: () => number;
}
interface ActiveInteraction {
  id: string;
  generation: number;
  abort: AbortController;
  item?: ElectronVoiceQueueItem;
  target: string | null;
  title: string | null;
  automatic: boolean;
  /** Widget input stays separate from any Chat draft, through retargets and Hands-free. */
  speechOnly?: boolean;
  continuous?: boolean;
  nextDestination?: { threadId: string; threadTitle: string | null };
  firstUpdate?: { revision: number; previousTurnId?: string; started: boolean; predecessors?: Set<string> };
  silentCompletionTurn?: string;
  recordingId?: string;
  recording?: MemoryVoiceRecording;
  recordingSettings?: NativeVoiceSettings;
  followupBodyDrained?: boolean;
  held: boolean;
  finishing: false | "automatic" | "send" | "no_speech";
  retargeting: false | "manual" | AbortController;
  finalized: boolean;
  captureStarted: boolean;
  captureEnding?: Promise<void>;
  limitTimer?: ReturnType<typeof setTimeout>;
  composer?: { threadId: string; mode: "queue" | "steer" };
  inputContext?: ThreadInputContext;
  pendingFinish?: boolean;
  clientTarget?: string;
  directInputPending?: boolean;
}
function isSourceSummary(item: ElectronVoiceQueueItem | undefined, command: ClientCommand): boolean {
  return item?.event === "turn.summary_published" && item.threadId === command.sourceThreadId &&
    item.notification?.payload.turn?.id === command.sourceTurnId;
}

function progressParkRevision(item: ElectronVoiceQueueItem): number | undefined {
  return item.event === "turn.progress" ? item.early?.identity.progressParkRevision ?? item.notification?.progressParkRevision : undefined;
}

interface SpeechPlayback {
  active: ActiveInteraction;
  playback: ElectronVoicePlayback;
  pending: Promise<void>;
  nextSequence: number;
  staged?: boolean;
  onError?: (error: unknown) => void;
}
interface ComposerOffer {
  event: NativeVoiceComposerHandoff;
  active: ActiveInteraction;
  claimed: boolean;
  accepted: boolean;
  timer: ReturnType<typeof setTimeout>;
}
interface DeferredControl {
  command: ClientCommand;
  settled?: ClientCommand;
  navigationRevision: number;
  voiceOnly: boolean;
  timer: ReturnType<typeof setTimeout>;
}
const playbackPhases = new Set<NativeVoiceState["phase"]>(["synthesizing", "speaking", "waiting_for_reply_text"]);
const firstUpdateTimeoutMs = 8_000;
const navigationTimeoutMs = 10_000;
const admittedModeSchema = directInputReceiptSchema.shape.admittedMode.nullable();
const bindingSchema = z.strictObject({ profileId: z.string().min(1).max(160), serverOrigin: z.string(), identity: z.string().regex(/^[a-f0-9]{64}$/u), reconnect: z.boolean().optional() });
const replayFields = { expectedConnectionGeneration: z.number().int().nonnegative(), threadId: z.uuid(), turnId: z.string().min(1).max(160),
  threadTitle: z.string().max(512).nullable().optional() };
const replaySchema = z.discriminatedUnion("variant", [
  z.strictObject({ ...replayFields, variant: z.literal("full"), truncated: z.literal(true).optional(),
    text: z.string().min(1).max(DISPLAYED_REPLY_MAX_BYTES)
      .refine(text => new TextEncoder().encode(text).byteLength <= DISPLAYED_REPLY_MAX_BYTES) }),
  z.strictObject({ ...replayFields, variant: z.literal("summary"), revision: z.number().int().positive(),
    text: turnSummaryBodySchema }),
  z.strictObject({ ...replayFields, variant: z.literal("phases"), assistantResult: selectedAssistantResultSchema }),
]);
const messageOf = (error: unknown): string => error instanceof Error ? error.message : "Voice could not complete this action.";
const uncertainInputMessage = "The send could not be confirmed. Check the thread before sending again. Nothing will be resent.";
const uncertainInputError = () => Object.assign(new Error(uncertainInputMessage), { code: "input_submission_uncertain" });

/** Owns voice only for this running desktop renderer. No audio, transcript or pending input is persisted. */
export class ElectronVoiceRuntime implements NativeVoicePlugin {
  readonly #speech: typeof electronSpeech;
  readonly #audio: DesktopAudio;
  readonly #realtime: ElectronRealtimeVoice;
  readonly #preferences: ElectronVoicePreferences;
  readonly #connectionFactory: NonNullable<ElectronVoiceRuntimeDependencies["connection"]>;
  readonly #uuid: () => string;
  readonly #now: () => number;
  readonly #listeners = new Map<string, Set<(value: any) => void>>();
  readonly #queue = new ElectronVoiceQueue();
  readonly #playbacks = new Map<string, SpeechPlayback>();
  readonly #offers = new Map<string, ComposerOffer>();
  readonly #controls = new Map<string, DeferredControl>();
  readonly #early = new Map<string, ElectronEarlyReply>();
  #lastAudibleOwner?: string;
  readonly #drained = new Set<string>();
  // A later summary can speak, but cannot reopen a source interaction that already listened or was ended.
  readonly #closedSummaryFollowups = new Set<string>();
  // A deferred final or its late seal may speak, but continuous dictation already owns its follow-up.
  readonly #continuedReplies = new WeakSet<ElectronEarlyReply | VoiceNotification>();
  #state: NativeVoiceState;
  #binding: ElectronVoiceBinding | undefined;
  #connection: ElectronVoiceConnectionLike | undefined;
  #resumeToken: string | undefined;
  #active: ActiveInteraction | undefined;
  #policy: NotificationPolicy | null = null;
  #notificationsConnected = false;
  #notificationsFailed = false;
  #connectionFailed = false;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #initialized: Promise<void> | undefined;
  #catalog: ElectronSpeechCatalog | undefined;
  #catalogRequest = 0;
  #speechGeneration = 0;
  #windowState = { visible: true, focused: false };
  #reportedForeground: NativeVoiceState["foreground"] = { visible: false, threadId: null, threadTitle: null, composerAvailable: false };
  #composerMode: "queue" | "steer" = "queue";
  #lastViewedThread: string | null = null;
  #lastVisibleThread: string | null = null;
  #navigationRevision = 0;
  #drainScheduled = false;
  #captureStopped: Promise<void> = Promise.resolve();
  #retainedRevision = 0;
  #diagnosticsEnabled = false;
  #diagnostics: unknown[] = [];
  #diagnosticSequence = 0;
  readonly #startedAt: number;

  constructor(dependencies: ElectronVoiceRuntimeDependencies = {}) {
    this.#speech = dependencies.speech ?? electronSpeech;
    this.#audio = dependencies.audio ?? new ElectronVoiceAudio({ onDevicesChanged: () => {
      void this.listInputDevices().then(devices => this.#emit("inputDevicesChanged", devices)).catch(() => undefined);
    } });
    this.#preferences = new ElectronVoicePreferences(dependencies.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage));
    this.#connectionFactory = dependencies.connection ?? ((binding, callbacks, resumeToken) => new ElectronVoiceConnection(binding, callbacks, resumeToken));
    this.#uuid = dependencies.uuid ?? (() => crypto.randomUUID()); this.#now = dependencies.now ?? Date.now; this.#startedAt = this.#now();
    this.#state = emptyElectronVoiceState(this.#preferences.get(), this.#preferences.early);
    this.#state.settingsRevision = this.#preferences.revision;
    this.#realtime = new ElectronRealtimeVoice({
      changed: () => this.#publish(),
      setAudioActive: active => this.#speech.setAudioActive({ active }),
      uuid: this.#uuid, now: dependencies.realtimeNow, media: dependencies.realtimeMedia,
    });
  }

  async #initialize(): Promise<void> {
    if (this.#initialized) return this.#initialized;
    const handles: PluginListenerHandle[] = [];
    this.#initialized = (async () => {
      handles.push(await this.#speech.addAudioListener(event => {
        const output = this.#playbacks.get(event.requestId);
        if (!output || !this.#current(output.active)) return;
        const fail = (error: unknown) => {
          if (this.#playbacks.get(event.requestId) === output) {
            if (output.onError) output.onError(error); else this.#fail(output.active, error);
          }
        };
        if (event.sequence !== output.nextSequence++) { fail(new Error("Speech audio arrived out of order.")); return; }
        output.pending = output.pending.then(async () => {
          if (!this.#current(output.active) || this.#playbacks.get(event.requestId) !== output) return;
          await output.playback.append(base64Pcm(event.pcm));
          if (!this.#current(output.active) || this.#playbacks.get(event.requestId) !== output) return;
          if (!output.staged) this.#audible(output.active);
          await this.#speech.acknowledgeAudio({ requestId: event.requestId, sequence: event.sequence });
        }).catch(fail);
      }));
      handles.push(await this.#speech.addInterruptedListener(() => {
        this.#realtime.end(undefined, "Realtime audio was interrupted.");
        this.#discardQueuedReplies(); this.#clearControls();
        if (this.#active?.directInputPending) { this.#cancelActive(); this.#publish(); }
        else if (this.#active) this.#fail(this.#active, new Error("Desktop audio was interrupted. The recording was not saved or resent."));
      }));
      handles.push(await this.#speech.addRecognitionErrorListener(event => {
        const active = this.#active;
        if (active?.recording?.requestId === event.requestId) active.recording.fail(new Error(event.message));
      }));
      // Subscribe first so a blur during startup cannot leave a stale focused snapshot.
      let changed = false;
      handles.push(await this.#speech.addWindowStateListener(state => {
        changed = true;
        this.#windowState = state;
        this.#foregroundChanged();
      }));
      const initial = await this.#speech.getWindowState();
      if (!changed) this.#windowState = initial;
    })().catch(async error => {
      await Promise.allSettled(handles.map(handle => handle.remove()));
      this.#initialized = undefined; throw error;
    });
    return this.#initialized;
  }

  #emit(event: string, value: unknown): void {
    for (const listener of this.#listeners.get(event) ?? []) {
      try { listener(structuredClone(value)); } catch { /* A consumer cannot stop the audio owner. */ }
    }
  }
  async addListener(event: string, listener: (value: any) => void): Promise<PluginListenerHandle> {
    const listeners = this.#listeners.get(event) ?? new Set();
    this.#listeners.set(event, listeners); listeners.add(listener);
    return { remove: async () => { listeners.delete(listener); } };
  }
  #trace(event: string): void {
    if (!this.#diagnosticsEnabled) return;
    this.#diagnostics.push({ event, sequence: ++this.#diagnosticSequence,
      wallTimeMilliseconds: this.#now(), elapsedMilliseconds: Math.max(0, this.#now() - this.#startedAt),
      connectionGeneration: this.#state.connectionGeneration, streamGeneration: this.#state.connectionGeneration,
      policyGeneration: this.#policy?.generation ?? -1, queueCount: this.#queue.items.length, queueBytes: this.#queue.bytes(this.#state.settings) });
    if (this.#diagnostics.length > 512) this.#diagnostics.shift();
  }
  async setDiagnosticsEnabled(input: { enabled: boolean }): Promise<void> { this.#diagnosticsEnabled = z.boolean().parse(input.enabled); }
  async readDiagnostics(): Promise<unknown> { return { enabled: this.#diagnosticsEnabled, maximumEntries: 512, entries: structuredClone(this.#diagnostics) }; }
  async clearDiagnostics(): Promise<void> { this.#diagnostics = []; }
  #configured(): boolean {
    const settings = this.#state.settings;
    return this.#state.speech.credentialConfigured && !!settings.speechEndpoint && !!settings.sttModel && !!settings.ttsModel && !!settings.ttsVoice;
  }
  #sessionReady(): boolean { return isSpeechMode(this.#state.settings.audioMode) && !!this.#connection?.registration && this.#configured(); }
  #syncRealtime(): void {
    this.#realtime.bind(this.#state.settings.audioMode === "realtime" && this.#connection?.registration ? this.#connection : undefined);
  }
  #snapshot(): NativeVoiceState {
    const state = this.#state, active = this.#active;
    const session = this.#sessionReady(), playing = !!active && playbackPhases.has(state.phase);
    const capturing = !!active?.recording && state.phase === "listening" && !active.finishing;
    state.realtime = this.#realtime.state;
    state.foreground = { ...this.#reportedForeground, visible: this.#reportedForeground.visible && this.#windowState.visible };
    state.ready = session && this.#policy !== null && this.#notificationsConnected;
    state.readiness = !this.#binding ? "disconnected" : !this.#connection?.registration ? this.#connectionFailed ? "error" : "connecting" :
      !isSpeechMode(state.settings.audioMode) ? "off" : !this.#configured() ? "speechConfigurationRequired" :
      !this.#policy || !this.#notificationsConnected ? this.#notificationsFailed ? "notificationsUnavailable" : "notificationsConnecting" : "ready";
    state.active = active ? { id: active.id, eventKind: active.item?.event ?? "manual",
      threadId: active.item?.threadId ?? active.target, threadTitle: active.item?.threadTitle ?? active.title,
      recognitionThreadId: active.target, recognitionThreadTitle: active.title, automatic: active.automatic,
      ...(active.continuous && { continuous: true as const }),
      recording: active.recordingId ? { id: active.recordingId, keepListening: active.held, reconnecting: false,
        ...(state.phase === "listening" && active.recording?.policy.sawSpeech && { speechDetected: true as const }) } : null } : null;
    state.queue = { count: this.#queue.items.length, audibleCount: this.#queue.audibleCount(state.settings), bytes: this.#queue.bytes(state.settings),
      droppedReasons: { ...this.#queue.dropped }, droppedCount: Object.values(this.#queue.dropped).reduce((sum, count) => sum + count, 0) };
    state.actions = { canStart: session && !active, canStop: !!active, canSkip: playing || !!active?.firstUpdate,
      canRecordDuringPlayback: session && playing && !!active?.item?.threadId,
      canReleaseRetainedTarget: state.settings.audioMode !== "realtime" && !active && state.retainedVoiceTarget !== null,
      canRetarget: capturing && active!.retargeting !== "manual" && active!.pendingFinish === undefined,
      canResume: isSpeechMode(state.settings.audioMode) && (this.#connectionFailed || this.#notificationsFailed),
      canSetKeepListening: capturing && !active!.retargeting, canSend: capturing && !active!.retargeting,
      keepListeningBlockedReason: capturing ? active!.retargeting ? "operation_pending" : null : "not_capturing" };
    return structuredClone(state);
  }
  #publish(settingsChanged = false): NativeVoiceState {
    this.#state.stateRevision++;
    const state = this.#snapshot();
    this.#emit("stateChanged", state);
    if (settingsChanged) this.#emit("settingsChanged", state);
    return state;
  }
  #error(code: string, error: unknown): void {
    const message = messageOf(error).slice(0, 1024);
    this.#state.errors = [...this.#state.errors.slice(-15), { code, message }];
    this.#emit("runtimeError", { code, message, connectionGeneration: this.#state.connectionGeneration,
      profileId: this.#state.profileId, serverOrigin: this.#state.serverOrigin, identity: this.#state.identity });
  }
  #assertGeneration(input: NativeVoiceCommandContext): void {
    if (!Number.isSafeInteger(input.expectedConnectionGeneration) || input.expectedConnectionGeneration !== this.#state.connectionGeneration)
      throw new Error("The Sedes connection changed before this voice action arrived.");
  }
  #assertIdleChoice(input: NativeVoiceCommandContext & DesktopWidgetIdleInput): void {
    this.#assertGeneration(input);
    const { desktopWidget } = input;
    if (desktopWidget && (desktopWidget.expectedIdleTargetRevision !== this.#state.idleTargetRevision ||
        desktopWidget.expectedSettingsRevision !== this.#state.settingsRevision))
      throw new Error("Voice settings or destination changed. Check the current widget.");
  }
  #current(active: ActiveInteraction): boolean { return this.#active === active && !active.abort.signal.aborted && active.generation === this.#state.connectionGeneration; }
  #assertActive(input: { expectedConnectionGeneration: number; interactionId: string }): ActiveInteraction {
    this.#assertGeneration(input);
    if (!this.#active || this.#active.id !== input.interactionId) throw new Error("This voice interaction has ended.");
    return this.#active;
  }
  #assertRecording(input: { expectedConnectionGeneration: number; recordingId: string }): ActiveInteraction {
    this.#assertGeneration(input);
    if (!this.#active || this.#active.recordingId !== input.recordingId) throw new Error("This recording has ended.");
    return this.#active;
  }
  #assertCurrent(active: ActiveInteraction): void { if (!this.#current(active)) throw new Error("Voice interaction cancelled."); }
  async getState(): Promise<NativeVoiceState> { return this.#snapshot(); }

  #clearReconnect(): void {
    clearTimeout(this.#reconnectTimer); this.#reconnectTimer = undefined;
  }
  /** Restore the application's control registration, never an interrupted voice interaction. */
  #scheduleReconnect(): void {
    if (!this.#binding || this.#reconnectTimer !== undefined) return;
    const binding = this.#binding, generation = this.#state.connectionGeneration;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#binding !== binding || this.#state.connectionGeneration !== generation) return;
      const foreground = { ...this.#reportedForeground };
      const uncertain = this.#state.errors.filter(error => error.code === "input_submission_uncertain");
      const connecting = this.setConnection({ ...binding, reconnect: true });
      // setConnection resets synchronously before its first await. Seed the new
      // registration with the current view without overwriting later navigation.
      if (this.#state.connectionGeneration === generation + 1) {
        this.#reportedForeground = foreground; this.#lastViewedThread = foreground.threadId;
        this.#state.errors = uncertain; this.#foregroundChanged();
      }
      void connecting.catch(() => undefined);
    }, 5_000);
  }

  async setConnection(input: Parameters<NativeVoicePlugin["setConnection"]>[0]): Promise<NativeVoiceState> {
    const parsed = bindingSchema.parse(input);
    const binding = { profileId: parsed.profileId, serverOrigin: configuredSedesServer(parsed.serverOrigin).baseUrl!, identity: parsed.identity };
    const sameBinding = this.#binding && Object.keys(binding).every(key => binding[key as keyof ElectronVoiceBinding] === this.#binding![key as keyof ElectronVoiceBinding]);
    if (!parsed.reconnect && sameBinding) return this.#snapshot();
    this.#retireOpenReplies();
    if (!sameBinding) { this.#closedSummaryFollowups.clear(); this.#resumeToken = undefined; this.#early.clear(); this.#lastAudibleOwner = undefined; }
    this.#clearReconnect();
    this.#realtime.bind(undefined);
    this.#connection?.close(); this.#connection = undefined;
    this.#cancelActive(); this.#clearControls(); this.#queue.reset(); this.#drained.clear();
    this.#binding = binding;
    this.#state = { ...emptyElectronVoiceState(this.#preferences.get(binding), this.#preferences.early), ...binding,
      connectionGeneration: this.#state.connectionGeneration + 1, stateRevision: this.#state.stateRevision,
      settingsRevision: this.#preferences.revision, phase: "starting" };
    this.#policy = null; this.#notificationsConnected = false; this.#notificationsFailed = false; this.#connectionFailed = false;
    this.#reportedForeground = { visible: false, threadId: null, threadTitle: null, composerAvailable: false };
    this.#lastViewedThread = null; this.#lastVisibleThread = null; this.#catalog = undefined;
    const generation = this.#state.connectionGeneration;
    this.#publish();
    try {
      await this.#initialize();
      if (generation !== this.#state.connectionGeneration) return this.#snapshot();
      const connection = this.#connectionFactory(binding, {
        state: () => this.#clientState(), command: command => this.#executeControl(command),
        registered: registration => {
          if (generation !== this.#state.connectionGeneration) return;
          this.#state.originClientId = registration?.clientId ?? null;
          this.#state.clientConnectionToken = registration?.connectionToken ?? null;
          if (registration) this.#resumeToken = registration.resumeToken;
          this.#syncRealtime();
          this.#publish();
        },
        frame: (event, value, stream) => {
          if (generation === this.#state.connectionGeneration && isSpeechMode(this.#state.settings.audioMode) &&
              stream && stream === this.#connection?.voiceStreamId) this.#frame(event, value);
        },
        notificationsChanged: connected => {
          if (generation !== this.#state.connectionGeneration) return;
          this.#notificationsConnected = connected;
          if (!connected) { this.#policy = null; this.#cancelAutomatic(); }
          this.#publish();
        },
        failed: code => {
          if (generation !== this.#state.connectionGeneration) return;
          if (code.startsWith("notification_")) {
            this.#notificationsFailed = true; this.#policy = null; this.#cancelAutomatic();
            this.#error(code, new Error("Sedes notifications stopped. Resume voice to reconnect."));
          } else {
            const reconnects = code === "client_connection_unavailable" || code === "client_session_expired";
            if (code !== "client_connection_unavailable") this.#resumeToken = undefined;
            if (!reconnects) this.#clearReconnect();
            this.#connectionFailed = true;
            const uncertainInput = this.#cancelActive();
            this.#clearControls(); this.#discardQueuedReplies();
            this.#state.phase = "error";
            if (!uncertainInput) this.#error(code, new Error(code === "client_connection_replaced"
              ? "Client controls are active in another window. Reconnect to use this window."
              : reconnects ? "The Sedes connection stopped. Reconnecting client controls."
              : "The Sedes voice connection stopped. Reconnect to continue."));
            if (reconnects) this.#scheduleReconnect();
          }
          this.#publish();
        },
      }, this.#resumeToken);
      this.#connection = connection;
      connection.earlyReplyInterest(this.#earlyEnabled());
      await connection.connect();
      if (generation !== this.#state.connectionGeneration) { connection.close(); return this.#snapshot(); }
      if (isSpeechMode(this.#state.settings.audioMode)) connection.notifications(true);
      if (this.#state.settings.audioMode !== "realtime") await this.#configureSpeech();
      if (generation !== this.#state.connectionGeneration) return this.#snapshot();
      if (!this.#active) this.#state.phase = isSpeechMode(this.#state.settings.audioMode) ? "idle" : "off";
      this.#scheduleDrain();
      if (this.#preferences.reset) this.#error("voice_settings_reset", new Error("Desktop voice settings were reset because their saved format was invalid."));
    } catch (error) {
      if (generation !== this.#state.connectionGeneration) return this.#snapshot();
      if (!this.#connectionFailed) {
        this.#connectionFailed = !this.#connection?.registration;
        this.#state.phase = "error"; this.#error("voice_connection_unavailable", error);
      }
    }
    return this.#publish();
  }
  async disconnect(input: Parameters<NativeVoicePlugin["disconnect"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    this.#clearReconnect();
    this.#resumeToken = undefined;
    this.#realtime.bind(undefined);
    this.#connection?.close(); this.#connection = undefined; this.#cancelActive(); this.#clearControls(); this.#queue.reset();
    this.#retireOpenReplies(); this.#early.clear(); this.#lastAudibleOwner = undefined;
    this.#binding = undefined; this.#policy = null; this.#catalogRequest++; this.#speechGeneration++;
    const generation = this.#state.connectionGeneration + 1, revision = this.#state.stateRevision;
    this.#state = { ...emptyElectronVoiceState(this.#preferences.get(), this.#preferences.early), connectionGeneration: generation, stateRevision: revision,
      settingsRevision: this.#preferences.revision };
    this.#trace("disconnected");
    await this.#speech.cancelAll().catch(() => undefined);
    return this.#publish();
  }

  async #configureSpeech(): Promise<void> {
    const generation = this.#state.connectionGeneration, request = ++this.#speechGeneration;
    const { speechProvider: provider, speechEndpoint: endpoint } = this.#state.settings;
    this.#catalog = undefined; this.#catalogRequest++;
    this.#state.speech = { ...this.#preferences.early, audioQuality: "original", audioQualityRevision: 0, dictationEnvironment: null, credentialConfigured: false, catalogStatus: "idle", catalog: null, error: null };
    if (!endpoint) { await this.#speech.cancelAll(); return; }
    const configured = await this.#speech.configure({ provider, endpoint });
    if (generation !== this.#state.connectionGeneration || request !== this.#speechGeneration) return;
    this.#state.settings.speechEndpoint = configured.endpoint;
    this.#state.speech.credentialConfigured = configured.credentialConfigured;
    if (configured.credentialConfigured) await this.#refreshCatalog();
  }
  async #refreshCatalog(): Promise<void> {
    const { speechProvider: provider, speechEndpoint: endpoint } = this.#state.settings;
    if (!endpoint || !this.#state.speech.credentialConfigured) return;
    const request = ++this.#catalogRequest, generation = this.#state.connectionGeneration;
    this.#state.speech.catalogStatus = "loading"; this.#publish();
    try {
      const catalog = await this.#speech.getCapabilities({ provider, endpoint });
      if (request !== this.#catalogRequest || generation !== this.#state.connectionGeneration) return;
      this.#catalog = catalog;
      const selected = catalog.speechModels.find(model => model.id === this.#state.settings.ttsModel);
      this.#state.speech.catalog = { source: provider, sttModels: catalog.transcriptionModels.map(model => model.id),
        ttsModels: catalog.speechModels.map(model => model.id), voices: selected?.voices.map(voice => voice.id) ?? [],
        speed: selected ? { min: selected.speed.min, max: selected.speed.max } : null, formats: ["pcm"], audioInputFormats: {} };
      this.#state.speech.catalogStatus = "ready"; this.#state.speech.error = null;
    } catch (error) {
      if (request !== this.#catalogRequest || generation !== this.#state.connectionGeneration) return;
      this.#state.speech.catalogStatus = "error"; this.#state.speech.error = messageOf(error);
    }
    this.#publish();
  }
  async setDictationEnvironment(input: Parameters<NativeVoicePlugin["setDictationEnvironment"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    throw new Error("Dictation environments are only supported by the Android client.");
  }
  async setSpeechAudioQuality(input: Parameters<NativeVoicePlugin["setSpeechAudioQuality"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    throw new Error("Upload quality selection is only supported by the Android client.");
  }
  async refreshSpeechCatalog(input: Parameters<NativeVoicePlugin["refreshSpeechCatalog"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    if (input.force || !this.#catalog) await this.#refreshCatalog();
    return this.#snapshot();
  }
  async openSpeechCredentialDialog(input: Parameters<NativeVoicePlugin["openSpeechCredentialDialog"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    const revision = this.#state.settingsRevision;
    const { speechProvider: provider, speechEndpoint: endpoint } = this.#state.settings;
    if (!endpoint) throw new Error("Set the speech server API URL first.");
    await this.#initialize();
    const result = await this.#speech.openCredentialDialog({ provider, endpoint });
    this.#assertGeneration(input);
    if (revision !== this.#state.settingsRevision || provider !== this.#state.settings.speechProvider || endpoint !== this.#state.settings.speechEndpoint)
      throw new Error("Speech settings changed while the credential dialog was open.");
    this.#cancelActive(); this.#discardQueuedReplies();
    this.#state.speech.credentialConfigured = result.credentialConfigured;
    await this.#configureSpeech();
    this.#assertGeneration(input);
    if (revision !== this.#state.settingsRevision || provider !== this.#state.settings.speechProvider || endpoint !== this.#state.settings.speechEndpoint) return this.#snapshot();
    if (!this.#active) this.#state.phase = isSpeechMode(this.#state.settings.audioMode) ? "idle" : "off";
    this.#scheduleDrain();
    return this.#publish();
  }
  #earlyEnabled(): boolean {
    const settings = this.#state.settings;
    return this.#state.speech.earlyReplyPlayback !== "off" && settings.audioMode === "speak" && settings.readAloud === "messages";
  }
  async setEarlyReplyPlayback(input: Parameters<NativeVoicePlugin["setEarlyReplyPlayback"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    this.#preferences.setEarly(input.earlyReplyPlayback, input.expectedEarlyReplyRevision);
    Object.assign(this.#state.speech, this.#preferences.early);
    this.#connection?.earlyReplyInterest(this.#earlyEnabled());
    if (!this.#earlyEnabled()) this.#retireOpenReplies();
    else this.#active?.item?.early?.changed?.();
    return this.#publish(true);
  }

  async updateSettings(input: Parameters<NativeVoicePlugin["updateSettings"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    if (!this.#binding) throw new Error("Connect to Sedes first.");
    if (input.expectedRevision !== this.#state.settingsRevision) throw new Error("Voice settings changed. Try the action again.");
    const old = this.#state.settings;
    const next = desktopVoiceSettings({ ...old, ...input.patch });
    if (next.audioMode === "realtime" && old.audioMode !== "realtime" && this.#active &&
        (this.#active.recordingId || !playbackPhases.has(this.#state.phase))) {
      throw new Error("Finish or cancel the current recording before switching to Realtime.");
    }
    this.#preferences.save(this.#binding, next);
    this.#state.settings = next; this.#state.settingsRevision = this.#preferences.revision;
    const savedRevision = this.#state.settingsRevision;
    const realtime = this.#realtime.state;
    if (old.voiceThreadId !== next.voiceThreadId && realtime.phase === "connecting" && realtime.target?.kind === "thread") {
      this.#realtime.end(undefined, "The default thread changed. Start another Realtime call to use it.");
    }
    this.#syncRealtime();
    if (old.realtimeGain !== next.realtimeGain) this.#realtime.setGain(next.realtimeGain);
    this.#connection?.earlyReplyInterest(this.#earlyEnabled());
    for (const reply of this.#early.values()) {
      if (!reply.retired && !this.#earlyEligible(reply)) this.#releaseEarly(reply);
      else reply.changed?.();
    }
    for (const item of this.#queue.reconfigure(next)) this.#discardQueuedItem(item);
    if (old.pinDefaultVoiceThread !== next.pinDefaultVoiceThread || old.voiceThreadId !== next.voiceThreadId) {
      this.#state.retainedVoiceTarget = null; this.#state.idleTargetRevision++;
    }
    const speechChanged = (["speechProvider", "speechEndpoint", "sttModel", "ttsModel", "ttsVoice", "ttsSpeed"] as const).some(key => old[key] !== next[key]);
    if (!isSpeechMode(next.audioMode)) {
      this.#cancelActive(); this.#clearControls(); this.#discardQueuedReplies();
      this.#state.nextRecordingTarget = null; this.#state.retainedVoiceTarget = null;
      this.#connection?.notifications(false); this.#state.phase = "off";
    } else if (old.audioMode !== next.audioMode) this.#cancelAutomatic();
    if (speechChanged || old.audioMode === "realtime" && next.audioMode !== "realtime") {
      // Finalized text already belongs to its one Sedes submission, independently of the speech provider.
      if (this.#active && !this.#active.finalized) this.#cancelActive();
      this.#discardQueuedReplies();
      await this.#configureSpeech();
      this.#assertGeneration(input);
      if (this.#state.settingsRevision !== savedRevision) return this.#snapshot();
    }
    if (isSpeechMode(next.audioMode)) {
      if (!this.#connection?.registration) return this.setConnection({ ...this.#binding, reconnect: true });
      if (!isSpeechMode(old.audioMode) || this.#notificationsFailed) {
        this.#notificationsFailed = false;
        this.#connection.notifications(false); this.#connection.notifications(true);
      }
      if (!this.#active) this.#state.phase = "idle";
    }
    if (!next.autoListen && this.#active?.automatic && this.#active.recordingId && !this.#active.finalized) this.#cancelActive();
    if (this.#active?.automatic && this.#active.item && !this.#active.finalized && !this.#policyAllows(this.#active.item)) this.#cancelActive();
    if (next.audioMode === "realtime" && !this.#connection?.registration) return this.setConnection({ ...this.#binding, reconnect: true });
    this.#rememberIdleTarget(); this.#scheduleDrain();
    return this.#publish(true);
  }

  async listInputDevices(): Promise<Awaited<ReturnType<NativeVoicePlugin["listInputDevices"]>>> {
    return { devices: (await this.#audio.listInputDevices()).map(device => ({ ...device, platform: "electron" as const })) };
  }
  async setForegroundContext(input: Parameters<NativeVoicePlugin["setForegroundContext"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    const parsed = z.strictObject({ expectedConnectionGeneration: z.number(), visible: z.boolean(), threadId: z.string().min(1).nullable().optional(),
      threadTitle: z.string().max(512).nullable().optional(), composerMode: z.enum(["queue", "steer"]).optional(), composerAvailable: z.boolean() }).parse(input);
    const threadId = parsed.threadId ?? null;
    this.#reportedForeground = { visible: parsed.visible, threadId, threadTitle: parsed.threadTitle ?? null, composerAvailable: parsed.composerAvailable };
    this.#composerMode = parsed.composerMode ?? "queue";
    this.#foregroundChanged();
    return this.#snapshot();
  }
  #foregroundChanged(): void {
    const { visible, threadId, threadTitle } = this.#reportedForeground;
    // A cancelled silent start leaves navigation free to choose the idle destination.
    if (this.#state.settings.audioMode === "input") this.#retireUnseenInputRequests();
    if (visible && threadId !== this.#lastViewedThread) {
      this.#navigationRevision++;
      if (this.#active?.clientTarget !== threadId) {
        this.#clearControls();
        if (this.#active?.clientTarget && !this.#active.captureStarted) { this.#cancelActive(); this.#scheduleDrain(); }
      }
      if (this.#state.settings.audioMode !== "realtime" && !this.#active && !this.#state.nextRecordingTarget &&
          !this.#state.settings.pinDefaultVoiceThread) this.#retain(threadId, threadTitle);
      this.#lastViewedThread = threadId;
    }
    if (!visible || !this.#windowState.visible) {
      for (const action of this.#controls.values()) action.voiceOnly = true;
    } else if (threadId && threadId !== this.#lastVisibleThread) {
      // Visiting a non-thread page and returning to the same thread is not a new destination.
      this.#lastVisibleThread = threadId;
      if (this.#active?.continuous) this.#followThread(this.#active, threadId, threadTitle);
    }
    this.#rememberIdleTarget(); this.#publish();
  }
  #retireUnseenInputRequests(): void {
    const active = this.#active, pending = this.#queue.items.length;
    for (let i = pending - 1; i >= 0; i--) {
      const item = this.#queue.items[i]!;
      if (item.notification && !this.#viewingTarget(item.notification)) {
        this.#queue.items.splice(i, 1);
        this.#discardQueuedItem(item);
        this.#queue.drop("ineligible");
      }
    }
    if (active?.automatic && active.item?.notification && !active.captureStarted && !active.finishing &&
        !this.#viewingTarget(active.item.notification)) this.#cancelActive();
    if (pending !== this.#queue.items.length || active !== this.#active) this.#scheduleDrain();
  }
  #followThread(active: ActiveInteraction, threadId: string, threadTitle: string | null): void {
    if (active.retargeting === "manual") return;
    active.nextDestination = threadId === active.target ? undefined : { threadId, threadTitle };
    // Once speech belongs to a thread, only the explicit destination picker may move it.
    if (!active.nextDestination || active.finishing || active.recording?.hasSpeech || active.firstUpdate?.started) return;
    if (!active.captureStarted || !active.recording) {
      this.#resumeContinuous(active, "defer");
      return;
    }
    // Keep the microphone open across silent navigation. Bind subsequent speech to the
    // new destination immediately, but block Send and endpoint delivery until validation.
    if (active.retargeting) active.retargeting.abort();
    const change = new AbortController();
    active.retargeting = change;
    active.target = threadId; active.title = threadTitle;
    active.nextDestination = undefined;
    const signal = AbortSignal.any([active.abort.signal, change.signal]);
    const navigation = this.#watchNavigation(active, signal);
    void this.#listenContext(threadId, signal, { navigation }).then(context => {
      if (!this.#current(active) || active.retargeting !== change || active.finishing) return;
      if (!context) { this.#finish(active); return; }
      if (context.manualListenStatus !== "ready") throw new Error("The selected thread cannot accept voice input.");
      this.#confirmTarget(active, context);
      this.#finishRetarget(active);
    }).catch(error => {
      // A failed destination must never fall back to the previous thread.
      if (active.retargeting === change) this.#fail(active, error);
    }).finally(navigation.finish);
  }
  #retain(threadId: string | null, threadTitle: string | null): void {
    this.#retainedRevision++;
    this.#state.retainedVoiceTarget = !this.#state.settings.pinDefaultVoiceThread && threadId
      ? { threadId, threadTitle: threadTitle ? nativeThreadTitle(threadTitle) : null, revision: this.#retainedRevision } : null;
    this.#state.idleTargetRevision++;
  }
  #rememberIdleTarget(): void {
    if (this.#state.settings.audioMode !== "realtime" && !this.#active && !this.#state.retainedVoiceTarget &&
        !this.#state.nextRecordingTarget && !this.#state.settings.pinDefaultVoiceThread && this.#reportedForeground.threadId)
      this.#retain(this.#reportedForeground.threadId, this.#reportedForeground.threadTitle);
  }
  #target(explicit?: { threadId?: string; threadTitle?: string }): { threadId: string; threadTitle: string | null } {
    const settings = this.#state.settings;
    if (explicit?.threadId) return { threadId: z.uuid().parse(explicit.threadId), threadTitle: explicit.threadTitle ?? null };
    if (this.#state.nextRecordingTarget) return this.#state.nextRecordingTarget;
    if (settings.pinDefaultVoiceThread) {
      if (!settings.voiceThreadId) throw new Error("Choose a default voice thread for this connection.");
      return { threadId: settings.voiceThreadId, threadTitle: settings.voiceThreadTitle };
    }
    if (this.#state.retainedVoiceTarget) return this.#state.retainedVoiceTarget;
    if (this.#reportedForeground.threadId) return { threadId: this.#reportedForeground.threadId, threadTitle: this.#reportedForeground.threadTitle };
    if (settings.voiceThreadId) return { threadId: settings.voiceThreadId, threadTitle: settings.voiceThreadTitle };
    throw new Error("Choose a thread before recording.");
  }
  async setNextRecordingTarget(input: Parameters<NativeVoicePlugin["setNextRecordingTarget"]>[0]): Promise<NativeVoiceState> {
    this.#assertIdleChoice(input);
    if (this.#active || !isSpeechMode(this.#state.settings.audioMode)) throw new Error("Choose the next thread while voice is idle.");
    this.#state.nextRecordingTarget = { threadId: z.uuid().parse(input.threadId), threadTitle: input.threadTitle ? nativeThreadTitle(input.threadTitle) : null };
    this.#state.idleTargetRevision++;
    return this.#publish();
  }
  async releaseRetainedVoiceTarget(input: Parameters<NativeVoicePlugin["releaseRetainedVoiceTarget"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    if (!this.#active && this.#state.retainedVoiceTarget?.revision === input.expectedRetainedRevision) {
      this.#state.retainedVoiceTarget = null; this.#state.idleTargetRevision++; this.#rememberIdleTarget();
    }
    return this.#publish();
  }
  #activate(target: string | null, title: string | null, item?: ElectronVoiceQueueItem): ActiveInteraction {
    const active: ActiveInteraction = { id: item?.id ?? this.#uuid(), generation: this.#state.connectionGeneration,
      abort: new AbortController(), item, target, title, automatic: !!(item?.notification || item?.early), held: false,
      finishing: false, retargeting: false, finalized: false, captureStarted: false };
    this.#active = active;
    void this.#speech.setAudioActive({ active: true }).catch(error => this.#fail(active, error));
    return active;
  }
  async startManualListen(input: Parameters<NativeVoicePlugin["startManualListen"]>[0]): Promise<NativeVoiceState> {
    this.#assertIdleChoice(input);
    if (!this.#sessionReady() || this.#active) throw new Error("Voice is not ready to record.");
    if (input.desktopWidget && this.#target().threadId !== input.threadId)
      throw new Error("The recording destination changed. Check the current widget.");
    const continuous = z.boolean().optional().parse(input.continuous);
    const target = this.#target(input);
    this.#clearControls(); this.#state.nextRecordingTarget = null;
    const active = this.#activate(target.threadId, target.threadTitle);
    active.speechOnly = !!input.desktopWidget;
    active.continuous = continuous;
    this.#state.phase = "validating";
    void this.#listen(active).catch(error => this.#fail(active, error));
    return this.#publish();
  }
  async startRealtimeCall(input: Parameters<NativeVoicePlugin["startRealtimeCall"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    if (input.video !== undefined || input.keepSharingWithScreenOff !== undefined)
      throw new Error("Camera sharing is only available on Android.");
    if (input.expectedSettingsRevision !== this.#state.settingsRevision) throw new Error("Voice settings changed. Try the action again.");
    const { audioMode, voiceThreadId, voiceThreadTitle, inputDevice, realtimeGain } = this.#state.settings;
    if (audioMode !== "realtime" || this.#active) throw new Error("Select Realtime before starting a call.");
    const widget = input.desktopWidget;
    if (!widget && !this.#windowState.visible) throw new Error("Open the Sedes window before starting a call.");
    const kind = z.enum(["thread", "responses"]).parse(input.target);
    if (kind === "thread" && !voiceThreadId) throw new Error("Choose a default thread before starting a call.");
    // A conventional capture may still be releasing its worklet after user cancellation.
    await this.#captureStopped;
    if (widget) {
      // Only a fresh command from a visible, unlocked widget can substitute
      // for the visible main window. The host owns both windows and the lock.
      this.#assertGeneration(input);
      const action = kind === "thread" ? "start-thread" : "start-gpt";
      const granted = await globalThis.window?.sedesDesktop?.canStartCall(widget.scope, widget.token, action);
      if (granted !== true) throw new Error("Open the desktop widget before starting a call.");
    }
    this.#assertGeneration(input);
    if (input.expectedSettingsRevision !== this.#state.settingsRevision || (!widget && !this.#windowState.visible))
      throw new Error("Voice settings or window visibility changed. Try the action again.");
    if (widget && (!widget.isCurrent() || this.#realtime.state.generation !== widget.expectedRealtimeGeneration ||
        widget.expectedThreadId !== (kind === "thread" ? this.#state.settings.voiceThreadId : null)))
      throw new Error("The call or default thread changed. Check the current widget.");
    const target: NativeRealtimeVoiceTarget = kind === "thread"
      ? { kind, threadId: z.uuid().parse(voiceThreadId), threadTitle: voiceThreadTitle } : { kind };
    this.#realtime.start(target, realtimeGain, inputDevice && "deviceId" in inputDevice ? inputDevice.deviceId : undefined);
    return this.#snapshot();
  }
  async openRealtimeCamera(input: Parameters<NativeVoicePlugin["openRealtimeCamera"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    throw new Error("Camera sharing is only available on Android.");
  }
  async setRealtimeMuted(input: Parameters<NativeVoicePlugin["setRealtimeMuted"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    this.#realtime.setMuted(input.expectedRealtimeGeneration, z.boolean().parse(input.muted));
    return this.#snapshot();
  }
  async endRealtimeCall(input: Parameters<NativeVoicePlugin["endRealtimeCall"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    this.#realtime.end(z.number().int().nonnegative().parse(input.expectedRealtimeGeneration));
    return this.#snapshot();
  }
  async #context(threadId: string, signal?: AbortSignal): Promise<ThreadInputContext> {
    const connection = this.#connection, generation = this.#state.connectionGeneration;
    if (!connection?.registration) throw new Error("The Sedes connection is unavailable.");
    const response = await connection.request(`/api/threads/${encodeURIComponent(threadId)}/input-context`, { signal });
    if (generation !== this.#state.connectionGeneration || connection !== this.#connection) throw new Error("The Sedes connection changed.");
    if (!response.ok) throw new Error("The selected thread is unavailable for voice input.");
    const context = threadInputContextSchema.parse(await response.json());
    if (generation !== this.#state.connectionGeneration || connection !== this.#connection) throw new Error("The Sedes connection changed.");
    if (context.threadId !== threadId) throw new Error("Sedes returned a different voice thread.");
    return context;
  }
  #captureAllowed(active: ActiveInteraction, context: ThreadInputContext, previous?: ThreadInputContext): boolean {
    if (!this.#sessionReady()) return false;
    if (active.automatic && active.item?.notification) {
      const notice = active.item.notification;
      return this.#eligible(active.item) && this.#mayListen(notice, active.followupBodyDrained) && automaticTargetCurrent(notice, context) &&
        (notice.payload.event !== "turn.summary_published" || summarySourceCurrent(notice, context));
    }
    // A freshly admitted turn can start or finish while the mic opens. New input still supersedes the check.
    return context.manualListenStatus === "ready" && (!previous || (active.continuous
      ? context.userInputRevision === previous.userInputRevision : context.activityToken === previous.activityToken));
  }
  // One deadline spans navigation, including a stalled request, the cue and recording startup.
  #watchNavigation(active: ActiveInteraction, signal: AbortSignal) {
    const deadline = performance.now() + navigationTimeoutMs;
    const error = new Error("The selected thread took too long to become ready for voice input.");
    const timer = setTimeout(() => this.#fail(active, error), navigationTimeoutMs);
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); };
    signal.addEventListener("abort", finish, { once: true });
    return { finish, check: () => { if (performance.now() >= deadline) throw error; } };
  }
  async #listenContext(threadId: string, signal: AbortSignal,
    options: { navigation?: { check(): void }; rearm?: boolean; expectedRevision?: number }): Promise<ThreadInputContext | undefined> {
    const { navigation } = options;
    let revision = options.expectedRevision;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      navigation?.check();
      const context = await this.#context(threadId, signal);
      signal.throwIfAborted();
      navigation?.check();
      revision ??= context.userInputRevision;
      if (context.userInputRevision !== revision) return;
      if (navigation) {
        if (context.manualListenStatus !== "initializing") return context;
      } else if (!options.rearm || context.manualListenStatus === "ready" || attempt === 6) return context;
      // Same-thread rearm keeps its short grace period for a newly submitted turn.
      await new Promise(resolve => setTimeout(resolve, navigation && attempt > 0 ? 500 : 250));
    }
  }
  async #listen(active: ActiveInteraction, restart?: { navigation: boolean; expectedRevision: number | undefined; blankRetry: boolean }): Promise<void> {
    if (!active.target) throw new Error("This reply has no recording destination.");
    this.#state.phase = "validating"; this.#publish();
    const navigation = restart?.navigation ? this.#watchNavigation(active, active.abort.signal) : undefined;
    const initial = await this.#listenContext(active.target, active.abort.signal, {
      navigation, rearm: !!restart && !restart.navigation, expectedRevision: restart?.expectedRevision,
    });
    this.#assertCurrent(active);
    if (!initial) { this.#finish(active); return; }
    if (!this.#captureAllowed(active, initial)) { if (active.automatic || active.item?.replay) this.#finish(active); else throw new Error("The selected thread cannot accept voice input."); return; }
    active.title = nativeThreadTitle(initial.threadTitle); active.inputContext = initial;
    active.recordingId = this.#uuid(); active.recordingSettings = structuredClone(this.#state.settings);
    // An empty result continues the same unheld message, even if the saved default changed.
    if (restart?.blankRetry) active.recordingSettings.keepListeningByDefault = false;
    active.held = active.recordingSettings.keepListeningByDefault;
    this.#retain(active.target, active.title);
    this.#state.phase = "arming"; this.#publish();
    if (active.recordingSettings.recognitionCues && !restart?.blankRetry) { await this.#audio.playCue("start", active.recordingSettings.cueGain / 100, active.abort.signal); this.#assertCurrent(active); }
    const recheck = () => navigation
      ? this.#listenContext(initial.threadId, active.abort.signal, { navigation, expectedRevision: initial.userInputRevision })
      : this.#context(initial.threadId, active.abort.signal);
    const afterCue = await recheck(); this.#assertCurrent(active);
    if (!afterCue || !this.#captureAllowed(active, afterCue, initial)) { this.#finish(active); return; }
    const recording = new MemoryVoiceRecording({ speech: this.#speech, settings: active.recordingSettings,
      uuid: this.#uuid, now: this.#now, failed: error => this.#fail(active, error) });
    active.recording = recording;
    await recording.start(); this.#assertCurrent(active);
    await this.#captureStopped; this.#assertCurrent(active);
    const ready = await recheck(); this.#assertCurrent(active);
    if (!ready || !this.#captureAllowed(active, ready, initial)) { this.#finish(active); return; }
    navigation?.finish();
    active.inputContext = ready;
    const device = active.recordingSettings.inputDevice;
    if (device && !("platform" in device)) throw new Error("Choose a desktop microphone.");
    await this.#audio.startCapture({ ...(device && "deviceId" in device ? { deviceId: device.deviceId } : {}),
      onPcm: pcm => {
        if (!this.#current(active)) return;
        try {
          const hadSpeech = recording.policy.sawSpeech;
          const endpoint = recording.accept(pcm);
          if (active.finishing || active.pendingFinish !== undefined) return;
          if (!hadSpeech && recording.policy.sawSpeech && this.#state.phase === "listening") this.#publish();
          if (endpoint === "no_speech") {
            if (!(active.retargeting instanceof AbortController)) void this.#finishNoSpeech(active);
          } else if (endpoint !== "continue") void this.#finishRecording(active, false);
        } catch (error) { this.#fail(active, error); }
      },
      onEnded: error => this.#fail(active, error),
    });
    if (!this.#current(active) || active.finishing) return;
    active.captureStarted = true;
    this.#closeItemFollowup(active.item);
    if (active.held) { active.automatic = false; this.#startHeldDeadline(active); }
    this.#state.phase = "listening"; this.#publish();
  }
  async #finishNoSpeech(active: ActiveInteraction): Promise<void> {
    if (!this.#current(active) || active.finishing) return;
    active.finishing = "no_speech"; clearTimeout(active.limitTimer); active.recording?.cancel();
    this.#state.phase = "recognizing"; this.#publish();
    try {
      this.#captureStopped = this.#audio.stopCapture();
      await this.#captureStopped; this.#assertCurrent(active);
      if (this.#state.settings.recognitionCues) {
        try { await this.#audio.playCue("failure", this.#state.settings.cueGain / 100, active.abort.signal); } catch { /* No speech is a normal completion even when its feedback cue cannot play. */ }
        this.#assertCurrent(active);
      }
      this.#finish(active);
    } catch (error) { this.#fail(active, error); }
  }
  #startHeldDeadline(active: ActiveInteraction): void {
    if (active.limitTimer) return;
    active.limitTimer = setTimeout(() => {
      if (!this.#current(active)) return;
      active.continuous = false;
      void this.#finishRecording(active, true);
    }, active.recordingSettings!.longDictationTimeoutMs);
  }
  async setKeepListening(input: Parameters<NativeVoicePlugin["setKeepListening"]>[0]): Promise<NativeVoiceState> {
    const active = this.#assertRecording(input);
    if (!active.recording || this.#state.phase !== "listening" || active.finishing || active.retargeting) throw new Error("This recording cannot change Keep listening now.");
    active.held = z.boolean().parse(input.enabled); active.recording.setHeld(active.held);
    if (active.held) { active.automatic = false; this.#clearControls(); this.#startHeldDeadline(active); }
    return this.#publish();
  }
  async retargetActiveRecognition(input: Parameters<NativeVoicePlugin["retargetActiveRecognition"]>[0]): Promise<NativeVoiceState> {
    const active = this.#assertRecording(input);
    if (!active.recording || this.#state.phase !== "listening" || active.finishing || active.retargeting === "manual" ||
        active.pendingFinish !== undefined) throw new Error("This recording cannot change thread now.");
    const target = z.uuid().parse(input.threadId);
    const replacing = active.retargeting;
    if (replacing) {
      replacing.abort();
      // Silence accumulated while the previous destination loaded belongs to that wait.
      active.recording.policy.restartSpeechWait();
    }
    active.retargeting = "manual"; this.#publish();
    try {
      const context = await this.#context(target, active.abort.signal); this.#assertCurrent(active);
      if (context.manualListenStatus !== "ready" || active.finishing) throw new Error("The selected thread cannot accept this recording.");
      this.#confirmTarget(active, context);
    } catch (error) {
      // A superseded navigation left no validated destination to return to.
      if (replacing) this.#fail(active, error);
      throw error;
    } finally {
      if (this.#current(active)) this.#finishRetarget(active);
    }
    return this.#publish();
  }
  #confirmTarget(active: ActiveInteraction, context: ThreadInputContext): void {
    active.target = context.threadId; active.title = nativeThreadTitle(context.threadTitle);
    active.automatic = false; active.inputContext = context;
    if (active.retargeting === "manual") active.nextDestination = undefined;
    this.#retain(active.target, active.title); this.#clearControls();
  }
  #finishRetarget(active: ActiveInteraction): void {
    if (active.retargeting instanceof AbortController) active.recording?.policy.restartSpeechWait();
    active.retargeting = false;
    this.#publish();
    if (active.pendingFinish !== undefined) void this.#finishRecording(active, active.pendingFinish);
  }
  async setContinuousDictation(input: Parameters<NativeVoicePlugin["setContinuousDictation"]>[0]): Promise<NativeVoiceState> {
    const active = this.#assertRecording(input);
    const enabled = z.boolean().parse(input.enabled);
    if (active.finishing || active.pendingFinish !== undefined) {
      // A hold begun before a speech endpoint can still change the next mic start.
      if (enabled && active.finishing !== "automatic" && active.pendingFinish !== false) return this.#snapshot();
    } else {
      if (!active.recording || this.#state.phase !== "listening" || active.retargeting)
        throw new Error("You can’t change Hands-free for this recording right now.");
      if (enabled === !!active.continuous) return this.#snapshot();
      active.recording.policy.restartSpeechWait();
    }
    active.automatic = false;
    active.continuous = enabled;
    if (!enabled) active.nextDestination = undefined;
    return this.#publish();
  }
  async sendRecording(input: Parameters<NativeVoicePlugin["sendRecording"]>[0]): Promise<NativeVoiceState> {
    const active = this.#assertRecording(input);
    if (input.desktopWidget && input.desktopWidget.expectedThreadId !== active.target)
      throw new Error("The recording destination changed. Check the current widget.");
    if (active.finishing) return this.#snapshot();
    if (!active.recording || this.#state.phase !== "listening" || active.retargeting) throw new Error("The recording is not ready to send.");
    if (input.desktopWidget) active.speechOnly = true;
    void this.#finishRecording(active, true);
    return this.#snapshot();
  }
  async #finishRecording(active: ActiveInteraction, explicitSend: boolean): Promise<void> {
    if (!this.#current(active) || active.finishing || !active.recording) return;
    if (active.retargeting) {
      active.pendingFinish = active.pendingFinish || explicitSend;
      if (active.retargeting !== "manual" && !active.captureEnding) {
        // The utterance ended. Stop collecting audio even if its destination is still starting.
        clearTimeout(active.limitTimer);
        this.#state.phase = "recognizing"; this.#publish();
        active.captureEnding = this.#audio.stopCapture();
        this.#captureStopped = active.captureEnding.catch(error => this.#fail(active, error));
      }
      return;
    }
    active.finishing = explicitSend ? "send" : "automatic"; clearTimeout(active.limitTimer);
    const foreground = this.#snapshot().foreground;
    const mode = active.recordingSettings!.followComposerMode && foreground.threadId === active.target ? this.#composerMode : "queue";
    if (!active.speechOnly && foreground.visible && foreground.composerAvailable && foreground.threadId === active.target)
      active.composer = { threadId: active.target!, mode };
    this.#state.phase = "recognizing"; this.#publish();
    try {
      // Normal stop flushes the worklet's accepted tail before the segmenter is finalized.
      active.captureEnding ??= this.#audio.stopCapture();
      this.#captureStopped = active.captureEnding.catch(() => undefined);
      await active.captureEnding; this.#assertCurrent(active); active.captureEnding = undefined;
      const text = await active.recording.finish(); this.#assertCurrent(active);
      active.finalized = true;
      if (!text.trim()) {
        if (active.continuous && !explicitSend && !active.held && active.recording.policy.sawSpeech) this.#resumeContinuous(active, "blank");
        else this.#finish(active);
        return;
      }
      if (!explicitSend && active.recordingSettings!.recognizeStopCommand && stopCommand(text)) { this.#finish(active); return; }
      if (this.#state.settings.recognitionCues) {
        try { await this.#audio.playCue("success", this.#state.settings.cueGain / 100, active.abort.signal); } catch { /* Captured text still proceeds after feedback failure. */ }
        this.#assertCurrent(active);
      }
      if (active.composer) {
        // Snapshot the revision just before handoff, since another input may have landed while recording.
        // A failed optional lookup must not block the composer's own send.
        active.inputContext = undefined;
        if (active.continuous && this.#canWaitForUpdate(active.target)) {
          const signal = AbortSignal.any([active.abort.signal, AbortSignal.timeout(2_000)]);
          active.inputContext = await this.#context(active.composer.threadId, signal).catch(() => undefined);
          this.#assertCurrent(active);
        }
        if (!this.#snapshot().foreground.visible) throw new Error("The composer was hidden before it could accept the recording. Nothing was sent.");
        this.#offerComposer(active, text, active.composer.mode);
      } else await this.#submit(active, text, mode);
    } catch (error) { this.#fail(active, error); }
  }
  #offerComposer(active: ActiveInteraction, text: string, mode: "queue" | "steer"): void {
    if (!this.#binding || !active.recordingId || !active.target) throw new Error("Recording binding unavailable.");
    const event: NativeVoiceComposerHandoff = { ...this.#binding, connectionGeneration: active.generation,
      handoffId: this.#uuid(), recordingId: active.recordingId, threadId: active.target, text, mode };
    const offer: ComposerOffer = { event, active, claimed: false, accepted: false,
      timer: setTimeout(() => { if (this.#offers.has(event.handoffId)) this.#fail(active, new Error("The composer did not accept this recording. It was not sent.")); }, 15_000) };
    this.#offers.set(event.handoffId, offer); this.#state.phase = "submitting"; this.#publish();
    this.#emit("composerHandoff", event);
  }
  #offer(input: { expectedConnectionGeneration: number; handoffId: string }): ComposerOffer {
    this.#assertGeneration(input);
    const offer = this.#offers.get(input.handoffId);
    if (!offer || !this.#current(offer.active)) throw new Error("This composer handoff has ended.");
    return offer;
  }
  async claimComposerHandoff(input: Parameters<NativeVoicePlugin["claimComposerHandoff"]>[0]): Promise<NativeVoiceState> {
    const offer = this.#offer(input);
    if (!offer.claimed) {
      offer.claimed = true; clearTimeout(offer.timer);
      offer.timer = setTimeout(() => this.#fail(offer.active, new Error("The composer send did not settle. Check the thread before sending again.")), 90_000);
    }
    return this.#publish();
  }
  async completeComposerHandoff(input: Parameters<NativeVoicePlugin["completeComposerHandoff"]>[0]): Promise<NativeVoiceState> {
    const offer = this.#offer(input);
    if (!offer.claimed && input.outcome === "accepted") throw new Error("Claim the composer handoff before accepting it.");
    if (input.outcome === "declined") {
      this.#error("composer_handoff_declined", new Error(input.message || "The composer could not accept this recording. It was not sent."));
      this.#finish(offer.active);
    } else {
      offer.accepted = true;
      // The composer owns its text now. Only the playback hold remains until its one send attempt settles.
      offer.event = { ...offer.event, text: "" };
      if (!input.submissionPending) this.#finish(offer.active);
    }
    return this.#publish();
  }
  async settleComposerSubmission(input: Parameters<NativeVoicePlugin["settleComposerSubmission"]>[0]): Promise<NativeVoiceState> {
    this.#assertGeneration(input);
    const offer = this.#offers.get(input.handoffId);
    if (offer?.claimed && this.#current(offer.active)) this.#finishSubmission(offer.active, offer.accepted ? admittedModeSchema.parse(input.admittedMode) : null);
    return this.#publish();
  }
  async #submit(active: ActiveInteraction, text: string, mode: "queue" | "steer"): Promise<void> {
    this.#assertCurrent(active);
    const context = await this.#context(active.target!, active.abort.signal); this.#assertCurrent(active);
    active.inputContext = context;
    const mutationId = this.#uuid();
    const body = directInputRequestBodySchema.parse({ mutationId, text, runningPolicy: mode === "steer" && context.steer.availability === "available"
      ? { mode: "steer", target: context.steer.target, onUnavailable: "queue" } : { mode: "queue" } });
    this.#state.phase = "submitting"; this.#publish();
    this.#assertCurrent(active);
    let receipt: ReturnType<typeof directInputReceiptSchema.parse>;
    active.directInputPending = true;
    try {
      let response: Response;
      try {
        response = await this.#connection!.request(`/api/threads/${encodeURIComponent(active.target!)}/inputs`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: active.abort.signal });
      } catch { throw uncertainInputError(); }
      this.#assertCurrent(active);
      if (!response.ok) throw response.status >= 500 || response.status === 408
        ? uncertainInputError() : new Error("Sedes did not accept the voice input. Check the thread before recording again.");
      try { receipt = directInputReceiptSchema.parse(await response.json()); } catch { throw uncertainInputError(); }
      this.#assertCurrent(active);
      if (receipt.mutationId !== mutationId || receipt.threadId !== active.target) throw uncertainInputError();
    } finally { active.directInputPending = false; }
    if (["failed", "cancelled", "recovery_required"].includes(receipt.status)) this.#error("input_delivery_failed", new Error("Sedes received the input but delivery needs attention in the thread."));
    const foreground = this.#snapshot().foreground;
    if (receipt.admittedMode === "submit" && foreground.visible && foreground.threadId === active.target && this.#binding)
      this.#emit("inputSubmitted", { ...this.#binding, connectionGeneration: active.generation, threadId: active.target,
        operationId: receipt.operationId, text, queuedInputId: receipt.queuedInputId ?? null });
    this.#finishSubmission(active, ["queued", "submitting", "accepted"].includes(receipt.status) ? receipt.admittedMode : null);
  }

  #finishSubmission(active: ActiveInteraction, admittedMode: z.infer<typeof admittedModeSchema>): void {
    if (!this.#current(active)) return;
    if (!admittedMode || !active.continuous || !active.target || !this.#sessionReady()) { this.#finish(active); return; }
    const update = admittedMode === "submit" && this.#expectedUpdate(active);
    if (!update) {
      this.#resumeContinuous(active);
      return;
    }
    // The first matching update may have arrived before the send receipt. Keep
    // all other playback queued until continuous dictation releases the slot.
    this.#trace("interaction_finished");
    this.#cancelActive();
    const wait = this.#activate(active.target, active.title);
    wait.speechOnly = active.speechOnly;
    wait.continuous = true;
    wait.firstUpdate = update;
    wait.silentCompletionTurn = active.silentCompletionTurn;
    wait.limitTimer = setTimeout(() => this.#resumeContinuous(wait, "defer"), firstUpdateTimeoutMs);
    this.#state.phase = "waiting_for_update";
    this.#publish(); this.#scheduleDrain();
  }
  #canWaitForUpdate(threadId: string | null): boolean {
    const settings = this.#state.settings, policy = this.#policy?.settings;
    return settings.waitForFirstUpdate && settings.audioMode === "speak" && settings.readAloud === "messages" &&
      (!settings.onlyVoiceThread || settings.voiceThreadId === threadId) && this.#notificationsConnected &&
      !!policy?.enabled && !policy.silenced && policy.delivery["turn.progress"].voice === "speak";
  }
  #expectedUpdate(active: ActiveInteraction): ActiveInteraction["firstUpdate"] {
    const previous = active.inputContext;
    if (!active.continuous || active.nextDestination || !previous || previous.progressMuted || !this.#canWaitForUpdate(active.target)) return;
    return { revision: previous.userInputRevision + 1, previousTurnId: previous.sourceTurnId, started: false };
  }
  #matchesUpdate(active: ActiveInteraction, item: ElectronVoiceQueueItem): boolean {
    // A silent completion can arrive while the send receipt is still in flight.
    const wait = active.firstUpdate ?? (this.#state.phase === "submitting" && this.#expectedUpdate(active));
    const source = item.notification ?? item.early?.identity;
    const turn = item.notification?.payload.turn?.id ?? item.early?.identity.turnId;
    return !!wait && item.threadId === active.target && (item.event === "turn.progress" || item.event === "turn.completed") &&
      !!turn && turn !== wait.previousTurnId && source?.userInputRevision === wait.revision &&
      (!source.origin || source.origin.clientId === this.#state.originClientId) && this.#eligible(item) &&
      (item.event === "turn.completed" || !item.notification || !!voiceItemText(item, this.#state.settings));
  }
  #resumeContinuous(active: ActiveInteraction, reason: "consume" | "defer" | "blank" = "consume"): void {
    if (!this.#current(active)) return;
    if (!this.#sessionReady() || !active.target) { this.#finish(active); return; }
    const destination = active.nextDestination ?? { threadId: active.target, threadTitle: active.title };
    const { firstUpdate, item } = active;
    if (firstUpdate && item?.event === "turn.completed") {
      this.#closeItemFollowup(item);
      if (item.early) this.#continuedReplies.add(item.early);
      if (item.notification) this.#continuedReplies.add(item.notification);
    }
    const predecessors = firstUpdate?.predecessors;
    if (reason === "defer" && predecessors && !firstUpdate?.started && item?.notification &&
        this.#eligible(item) && voiceItemText(item, this.#state.settings)) {
      // Keep the original FIFO position, including when earlier progress was evicted during synthesis.
      active.item = undefined;
      item.early?.detach();
      const index = this.#queue.items.findIndex(other => !predecessors.has(other.id));
      this.#queue.items.splice(index < 0 ? this.#queue.items.length : index, 0, item);
      for (const dropped of this.#queue.fitSealed(item, this.#state.settings)) this.#discardQueuedItem(dropped);
    }
    // Reserve the next manual recording before the local FIFO or a deferred listen can drain.
    this.#trace("interaction_finished");
    this.#cancelActive();
    const next = this.#activate(destination.threadId, destination.threadTitle);
    next.speechOnly = active.speechOnly;
    next.continuous = true;
    const blankRetry = reason === "blank";
    const expectedRevision = blankRetry ? active.inputContext?.userInputRevision : firstUpdate?.revision;
    void this.#listen(next, { navigation: !!active.nextDestination, blankRetry,
      expectedRevision: active.nextDestination ? undefined : expectedRevision }).catch(error => this.#fail(next, error));
  }

  #audible(active: ActiveInteraction): void {
    if (!this.#current(active)) return;
    if (active.firstUpdate) { active.firstUpdate.started = true; clearTimeout(active.limitTimer); }
    this.#lastAudibleOwner = active.item?.id ?? active.id;
    this.#state.phase = "speaking"; this.#publish();
  }
  #earlyEligible(reply: ElectronEarlyReply): boolean {
    const policy = this.#policy, settings = this.#state.settings, source = reply.identity;
    return this.#earlyEnabled() && this.#sessionReady() && !!policy && this.#notificationsConnected && policy.settings.enabled &&
      !policy.settings.silenced && (source.event === "turn.progress" || policy.settings.assistantResultPhases.includes("final")) &&
      policy.settings.delivery[source.event].voice !== "none" && policy.generation === source.generation &&
      !(settings.ignoreOtherDevices && source.origin && source.origin.clientId !== this.#state.originClientId) &&
      (!settings.onlyVoiceThread || settings.voiceThreadId === source.threadId);
  }
  #releaseEarly(reply: ElectronEarlyReply): void {
    if (reply.retired && (this.#active?.item?.early !== reply || this.#active.item.notification)) return;
    reply.detach();
    const index = this.#queue.items.findIndex(item => item.early === reply && !item.notification);
    if (index >= 0) this.#queue.items.splice(index, 1);
    if (this.#active?.item?.early === reply && !this.#active.item.notification) this.#endPlayback(this.#active);
    this.#scheduleDrain(); this.#publish();
  }
  #retireOpenReplies(): void {
    for (const reply of this.#early.values()) this.#releaseEarly(reply);
  }
  #earlyFrame(frame: EarlyReplyFrame): void {
    let reply = this.#early.get(frame.replyId);
    if (!reply) {
      if (frame.kind !== "begin" || this.#early.size >= 4096 || this.#queue.seen.has(frame.replyId) || this.#drained.has(frame.replyId)) return;
      reply = new ElectronEarlyReply(frame, performance.now(), this.#connection!.voiceStreamId!);
      if (!this.#earlyEligible(reply)) return;
      const item = { id: frame.replyId, early: reply, event: frame.event, threadId: frame.threadId, threadTitle: nativeThreadTitle(frame.threadTitle) };
      if (!this.#enqueue(item)) return;
      this.#early.set(frame.replyId, reply); this.#trace("early_begin");
      reply.timer = setTimeout(() => this.#releaseEarly(reply!), 600_000);
    } else {
      if (this.#connection?.voiceStreamId !== reply.streamId) return;
      const source = reply.identity;
      if (reply.retired) {
        if (frame.kind === "cancel" && frame.reason === "publication_suppressed" && frame.threadId === source.threadId &&
            frame.turnId === source.turnId && frame.itemId === source.itemId && frame.generation === source.generation) this.#early.delete(frame.replyId);
        return;
      }
      if (this.#active?.item?.early === reply && this.#active.item.notification ||
          this.#queue.items.some(item => item.early === reply && item.notification)) return;
      if (!this.#earlyEligible(reply)) { this.#releaseEarly(reply); return; }
      const result = reply.receive(frame, performance.now());
      if (result === "ignored") return;
      if (result === "invalid" || this.#queue.bytes(this.#state.settings) > 256 * 1024) {
        this.#releaseEarly(reply); return;
      }
      this.#trace(`early_${frame.kind}`);
      if (frame.kind === "cancel") {
        if (frame.reason === "superseded" && this.#active?.item?.early === reply && this.#state.phase === "speaking") {
          reply.detach();
        } else this.#releaseEarly(reply);
        if (frame.reason === "publication_suppressed") this.#early.delete(frame.replyId);
        return;
      }
      reply.changed?.();
    }
    this.#scheduleDrain(); this.#publish();
  }
  #viewingTarget(notice: VoiceNotification): boolean {
    const { visible, threadId } = this.#reportedForeground;
    return this.#windowState.visible && this.#windowState.focused && visible && threadId !== null && threadId === notice.recognitionTarget?.threadId;
  }
  #eligible(item: ElectronVoiceQueueItem): boolean {
    return this.#policyAllows(item) && (!item.notification || this.#state.settings.audioMode !== "input" ||
      this.#viewingTarget(item.notification));
  }
  #policyAllows(item: ElectronVoiceQueueItem): boolean {
    if (item.early && !item.notification) return this.#earlyEligible(item.early);
    if (item.event === "turn.summary_published" && [...this.#controls.values()].some(action =>
      action.command.expiresAt > this.#now() && isSourceSummary(item, action.command))) return false;
    return !item.notification || notificationEligible(item.notification, this.#policy, this.#state.settings, this.#state.originClientId);
  }
  #discardParkedProgress(threadId: string, revision: number): void {
    const stale = (itemThreadId: string | null, itemRevision: number | undefined) =>
      itemThreadId === threadId && itemRevision !== undefined && itemRevision < revision;
    // Next suppresses the ordinary seal of an early item, even if it already yielded its queue position.
    for (const reply of this.#early.values()) {
      if (stale(reply.identity.threadId, reply.identity.progressParkRevision)) reply.suppressed = true;
    }
    for (let index = this.#queue.items.length - 1; index >= 0; index--) {
      const item = this.#queue.items[index]!;
      if (stale(item.threadId, progressParkRevision(item))) {
        this.#queue.items.splice(index, 1);
        this.#discardQueuedItem(item);
        this.#queue.drop("progress_parked");
      }
    }
    const active = this.#active;
    if (active?.item && stale(active.item.threadId, progressParkRevision(active.item))) this.#endPlayback(active);
    else if (active?.firstUpdate && !active.item && active.target === threadId) this.#resumeContinuous(active);
    this.#scheduleDrain(); this.#publish();
  }
  #discardThreadPlayback(threadId: string | null): void {
    const affected = (item: ElectronVoiceQueueItem) => !item.replay &&
      (threadId === null ? !!item.notification?.playbackOverride : item.threadId === threadId);
    for (const [id, reply] of this.#early) {
      if (reply.identity.threadId === threadId) {
        this.#releaseEarly(reply);
        this.#early.delete(id);
      }
    }
    for (let index = this.#queue.items.length - 1; index >= 0; index--) {
      if (affected(this.#queue.items[index]!)) {
        this.#discardQueuedItem(this.#queue.items.splice(index, 1)[0]!);
        this.#queue.drop("thread_playback_changed");
      }
    }
    const active = this.#active;
    if (active?.firstUpdate && (active.target === threadId || active.item && affected(active.item))) this.#resumeContinuous(active);
    else if (active?.automatic && active.item && affected(active.item) && !active.captureStarted && !active.finalized) this.#cancelActive();
    this.#scheduleDrain();
    this.#publish();
  }
  #frame(event: Parameters<ElectronVoiceConnectionCallbacks["frame"]>[0], raw: unknown): void {
    if (event === "voice_early_reply") {
      const parsed = earlyReplyFrameSchema.safeParse(raw);
      if (parsed.success) this.#earlyFrame(parsed.data);
      else if (raw && typeof raw === "object" && "replyId" in raw && typeof raw.replyId === "string") {
        const reply = this.#early.get(raw.replyId);
        if (reply) this.#releaseEarly(reply);
      }
      return;
    }
    try {
      if (event === "thread_playback_changed") {
        this.#discardThreadPlayback(threadPlaybackChangedSchema.parse(raw).threadId);
        return;
      }
      if (event === "progress_parked") {
        const { threadId, progressParkRevision } = progressParkedSchema.parse(raw);
        this.#discardParkedProgress(threadId, progressParkRevision);
        return;
      }
      if (event === "notification_policy") {
        const policy = notificationPolicySchema.parse(raw);
        if (this.#policy && policy.generation < this.#policy.generation) return;
        if (!this.#policy || policy.generation !== this.#policy.generation) this.#cancelAutomatic();
        this.#policy = policy; this.#notificationsFailed = false; this.#trace("policy_received"); this.#publish(); this.#scheduleDrain(); return;
      }
      const notice = voiceNotificationSchema.parse(raw);
      let item: ElectronVoiceQueueItem = { id: notice.sourceEventId, notification: notice, event: notice.payload.event,
        threadId: notice.payload.thread?.id ?? null, threadTitle: notice.payload.thread ? nativeThreadTitle(notice.payload.thread.title) : null };
      this.#trace("received");
      // Definitive suppression releases the receipt while previously submitted audio can still be draining.
      const playing = this.#active?.item;
      const reply = this.#early.get(item.id) ?? (playing?.id === item.id && !playing.notification ? playing.early : undefined);
      if (reply && item.threadId === reply.identity.threadId && notice.payload.turn?.id === reply.identity.turnId) {
        const existing = this.#queue.items.find(other => other.early === reply) ?? (this.#active?.item?.early === reply ? this.#active.item : undefined);
        if (existing?.notification || this.#queue.seen.has(item.id)) return;
        const reserved = this.#active?.firstUpdate && this.#active.item?.early === reply ? this.#active : undefined;
        if ((!reserved || this.#matchesUpdate(reserved, item)) && !notice.playbackOverride && notice.payload.event === reply.identity.event &&
            (notice.payload.event !== "turn.progress" || notice.payload.progress?.itemId === reply.identity.itemId)) {
          this.#trace("early_sealed");
          if (reply.suppressed || !this.#eligible(item) || !voiceItemText(item, this.#state.settings) && !notificationListens(notice, this.#state.settings)) {
            this.#queue.remember(item.id); this.#releaseEarly(reply); this.#early.delete(item.id); this.#rememberDrained(item.id); this.#scheduleDrain(); return;
          }
          // Seal in place, including when a physical request has already reached the speaker.
          if (existing) {
            clearTimeout(reply.timer);
            existing.notification = notice;
            this.#queue.remember(item.id);
            if (this.#queue.items.includes(existing)) {
              reply.detach();
              for (const dropped of this.#queue.fitSealed(existing, this.#state.settings)) this.#discardQueuedItem(dropped);
            } else {
              if (this.#active?.item === existing) {
                this.#active.target = notice.recognitionTarget?.threadId ?? item.threadId;
                this.#active.title = this.#active.target === item.threadId ? item.threadTitle : null;
              }
              reply.changed?.();
            }
            this.#scheduleDrain(); this.#publish(); return;
          }
          item = { ...item, early: reply };
        } else { this.#releaseEarly(reply); this.#early.delete(item.id); }
      }
      if (!this.#eligible(item)) {
        this.#queue.remember(item.id); this.#rememberDrained(item.id); this.#queue.drop("ineligible"); this.#scheduleDrain(); this.#publish(); return;
      }
      if (!voiceItemText(item, this.#state.settings) && !notificationListens(notice, this.#state.settings)) {
        if (this.#queue.seen.has(item.id)) return;
        this.#queue.remember(item.id); this.#rememberDrained(item.id);
        // Release an existing Hands-free wait without enqueueing a silent playback interaction.
        const active = this.#active;
        if (active && item.event === "turn.completed" && (!active.firstUpdate || !active.item) && this.#matchesUpdate(active, item)) {
          active.silentCompletionTurn = notice.payload.turn!.id;
          if (active.firstUpdate) this.#scheduleDrain();
        }
        if (this.#controls.size) this.#scheduleDrain();
        return;
      }
      if (this.#active?.item?.id !== item.id && this.#enqueue(item)) this.#trace("queued");
      if (this.#active?.item?.id !== item.id && !this.#queue.items.some(queued => queued.id === item.id)) this.#rememberDrained(item.id);
      this.#active?.item?.early?.changed?.();
      this.#publish(); this.#scheduleDrain();
    } catch (error) {
      this.#connection?.notifications(false); this.#notificationsFailed = true; this.#policy = null; this.#cancelAutomatic();
      this.#error("invalid_notification_frame", error); this.#publish();
    }
  }
  #cancelAutomatic(): void {
    this.#retireOpenReplies();
    for (const item of this.#queue.items) if (item.notification) this.#rememberDrained(item.id);
    this.#queue.clearAutomatic("notification_policy_changed");
    if (this.#active?.firstUpdate) this.#resumeContinuous(this.#active);
    else if (this.#active?.automatic && !this.#active.finalized) this.#cancelActive();
    this.#scheduleDrain();
  }
  #discardQueuedItem(item: ElectronVoiceQueueItem): void {
    // Only an actual terminal delivery can fulfill its stream's drain barrier.
    if (item.early && !item.notification) item.early.detach();
    else this.#rememberDrained(item.id);
  }
  #enqueue(item: ElectronVoiceQueueItem): boolean {
    const previous = this.#queue.items.slice();
    const added = this.#queue.add(item, this.#state.settings);
    for (const old of previous) if (!this.#queue.items.includes(old)) this.#discardQueuedItem(old);
    return added;
  }
  #discardQueuedReplies(): void {
    for (const item of this.#queue.items.splice(0)) this.#discardQueuedItem(item);
  }
  async speakReply(input: Parameters<NativeVoicePlugin["speakReply"]>[0]): Promise<NativeVoiceState> {
    const request = replaySchema.parse(input); this.#assertGeneration(request);
    if (!this.#sessionReady()) throw new Error("Voice is not ready to play this reply.");
    if (sameReplay(this.#active?.item?.replay, request)) return this.#snapshot();
    const item: ElectronVoiceQueueItem = { id: this.#uuid(), event: "replay", threadId: request.threadId,
      threadTitle: request.threadTitle ?? null, replay: request };
    if (!voiceItemText(item, this.#state.settings)) throw new Error("This reply has no text to speak.");
    this.#enqueue(item); this.#scheduleDrain();
    return this.#publish();
  }
  #scheduleDrain(): void {
    if (this.#drainScheduled) return;
    this.#drainScheduled = true;
    queueMicrotask(() => { this.#drainScheduled = false; this.#drain(); });
  }
  #drain(): void {
    const active = this.#active;
    if (active?.firstUpdate) {
      // Once audible, only the playing item's own eligibility applies. Wait settings govern the next send.
      if (active.firstUpdate.started) {
        if (active.item && !this.#eligible(active.item)) this.#resumeContinuous(active);
        return;
      }
      if (!this.#canWaitForUpdate(active.target)) {
        this.#resumeContinuous(active, this.#state.settings.waitForFirstUpdate ? "consume" : "defer");
        return;
      }
      if (active.item) return;
      const index = this.#queue.items.findIndex(item => this.#matchesUpdate(active, item));
      if (index < 0) {
        if (active.silentCompletionTurn) {
          this.#closeSummaryFollowup(active.target!, active.silentCompletionTurn);
          this.#resumeContinuous(active);
        }
        return;
      }
      active.firstUpdate.predecessors = new Set(this.#queue.items.slice(0, index).map(item => item.id));
      active.item = this.#queue.items.splice(index, 1)[0]!;
      if (active.item.notification && !voiceItemText(active.item, this.#state.settings)) this.#resumeContinuous(active);
      else this.#play(active);
      return;
    }
    if (this.#active || !this.#connection?.registration) return;
    if (this.#applyControls()) return;
    if (!this.#sessionReady()) return;
    for (let item = this.#queue.items.shift(); item; item = this.#queue.items.shift()) {
      if (!this.#eligible(item)) { this.#queue.drop("ineligible"); if (item.early && !item.notification) this.#releaseEarly(item.early); else this.#rememberDrained(item.id); continue; }
      const target = item.notification?.recognitionTarget?.threadId ?? item.threadId;
      this.#play(this.#activate(target, target === item.threadId ? item.threadTitle : null, item));
      return;
    }
    this.#state.phase = "idle"; this.#publish();
  }
  #play(active: ActiveInteraction): void {
    this.#trace("dequeued");
    void this.#playItem(active).catch(error => {
      if (this.#current(active) && active.firstUpdate) {
        this.#error("voice_interaction_failed", error);
        this.#resumeContinuous(active);
      } else this.#fail(active, error);
    });
    this.#publish();
  }
  #endPlayback(active: ActiveInteraction): void {
    if (active.firstUpdate) this.#resumeContinuous(active);
    else this.#finish(active);
  }
  async #turnSpeechCurrent(active: ActiveInteraction, revision: number | undefined): Promise<boolean> {
    const item = active.item!;
    if (item.event === "turn.summary_published" && (!item.threadId || revision === undefined)) return false;
    if (!item.threadId || revision === undefined) return true;
    if (item.event === "turn.summary_published") {
      try {
        const context = await this.#context(item.threadId, active.abort.signal);
        this.#assertCurrent(active);
        return summarySourceCurrent(item.notification!, context);
      } catch { return false; }
    }
    const context = await this.#context(item.threadId, active.abort.signal);
    this.#assertCurrent(active);
    if (active.firstUpdate && (!this.#matchesUpdate(active, item) || context.userInputRevision !== active.firstUpdate.revision ||
        context.sourceTurnId && context.sourceTurnId !== (item.notification?.payload.turn?.id ?? item.early?.identity.turnId))) return false;
    if (item.event === "turn.progress" && (context.progressMuted || progressParkRevision(item) !== context.progressParkRevision)) {
      if (item.early) item.early.suppressed = true;
      return false;
    }
    if (context.userInputRevision <= revision) return true;
    if (item.event !== "turn.progress") this.#discardSourceControls(item.threadId, item.notification?.payload.turn?.id ?? item.early?.identity.turnId);
    return false;
  }

  #sealedSpeechParts(item: ElectronVoiceQueueItem, settings: NativeVoiceSettings): string[] {
    return item.early!.continuation(item.notification!, settings, this.#lastAudibleOwner) ?? [voiceItemText(item, settings)];
  }

  async #playItem(active: ActiveInteraction): Promise<void> {
    const item = active.item!;
    const revision = item.notification?.userInputRevision ?? item.early?.identity.userInputRevision;
    if (item.event === "turn.summary_published" || revision !== undefined && item.threadId) {
      this.#state.phase = "synthesizing"; this.#publish();
      if (!await this.#turnSpeechCurrent(active, revision)) { this.#endPlayback(active); return; }
    }
    if (!this.#eligible(item)) { this.#endPlayback(active); return; }
    const settings = structuredClone(item.early?.presentationSettings(this.#state.settings) ?? this.#state.settings);
    const text = voiceItemText(item, settings);
    if (text) this.#retain(item.threadId, item.threadTitle);
    const modelLimit = this.#catalog?.speechModels.find(model => model.id === settings.ttsModel)?.maxTextLength ?? 4096;
    const limit = Math.min(settings.speechTextLimit, modelLimit);
    let chunks = item.early ? [] : voiceChunks(text, limit);
    if (item.early) {
      // The seal authorizes both a matching lookahead and the remaining terminal speech.
      let sealCheck: Promise<boolean> | undefined;
      const validateSeal = () => sealCheck ??= this.#turnSpeechCurrent(active, item.notification!.userInputRevision ?? item.early!.identity.userInputRevision);
      if (!item.notification) {
        try { await this.#playEarly(active, settings, modelLimit, validateSeal); }
        catch (error) {
          this.#assertCurrent(active);
          // If the ordinary seal arrived during a failed early request, it still
          // receives one normal attempt from the preceding drained frontier.
          if (!item.notification) throw error;
        }
      }
      this.#assertCurrent(active);
      if (!item.notification || !this.#eligible(item)) { this.#endPlayback(active); return; }
      const fresh = await validateSeal();
      this.#assertCurrent(active);
      if (!fresh || !this.#eligible(item)) { this.#endPlayback(active); return; }
      const { audioMode, readAloud, announceEvents, cleanSpeechText } = item.early.presentationSettings(this.#state.settings);
      Object.assign(settings, { audioMode, readAloud, announceEvents, cleanSpeechText });
      const parts = this.#sealedSpeechParts(item, settings);
      chunks = parts.flatMap(part => voiceChunks(part, Math.min(settings.speechTextLimit, modelLimit)));
      item.early.detach();
      await this.#playEarly(active, settings, modelLimit, validateSeal, chunks);
      chunks = [];
    }
    for (const chunk of chunks) {
      this.#assertCurrent(active);
      const requestId = this.#uuid();
      this.#state.phase = "synthesizing"; this.#publish();
      const playback = await this.#audio.createPlayback({ gain: settings.ttsGain / 100, signal: active.abort.signal });
      this.#assertCurrent(active);
      const output: SpeechPlayback = { active, playback, pending: Promise.resolve(), nextSequence: 0 };
      this.#playbacks.set(requestId, output);
      try {
        await this.#speech.speak({ requestId, provider: settings.speechProvider, endpoint: settings.speechEndpoint, model: settings.ttsModel,
          voice: settings.ttsVoice, speed: settings.ttsSpeed, text: chunk });
        await output.pending; this.#assertCurrent(active);
        await playback.finish(); this.#assertCurrent(active);
        this.#trace("playback_drained");
      } finally { this.#playbacks.delete(requestId); playback.cancel(); }
    }
    this.#assertCurrent(active);
    if (active.firstUpdate) { this.#resumeContinuous(active); return; }
    const listenReserved = [...this.#controls.values()].some(action => action.command.listen && action.command.expiresAt > this.#now());
    const endingSource = [...this.#controls.values()].some(action => action.command.action === "end_interaction" &&
      action.command.sourceThreadId === item.threadId && action.command.sourceTurnId === item.notification?.payload.turn?.id && action.command.expiresAt > this.#now());
    const notice = item.notification;
    if (notice) active.followupBodyDrained = item.event === "turn.summary_published" ? notificationListens(notice, settings)
      : readsThreadFinal(notice, settings) && !!finalReplyBody(notice, settings.cleanSpeechText);
    const continued = item.early && this.#continuedReplies.has(item.early) || notice && this.#continuedReplies.has(notice);
    const listens = !listenReserved && !endingSource && !continued && (item.replay ? this.#state.settings.autoListen
      : notice && this.#eligible(item) && this.#mayListen(notice, active.followupBodyDrained));
    if (listens && active.target && this.#sessionReady()) await this.#listen(active);
    else this.#finish(active);
  }
  async #playEarly(active: ActiveInteraction, settings: NativeVoiceSettings, modelLimit: number,
    validateSeal: () => Promise<boolean>, continuation?: string[]): Promise<void> {
    const item = active.item!, reply = item.early!;
    let mode: NativeVoiceState["speech"]["earlyReplyPlayback"] | undefined;
    let blockingSince: number | undefined;
    let terminalIndex = 0;
    const next = () => {
      if (continuation) {
        const text = continuation[terminalIndex++];
        return text === undefined ? undefined : { text };
      }
      if (item.notification || reply.retired || !this.#earlyEligible(reply) || performance.now() - reply.openedAt >= 600_000) return;
      const preference = mode ?? this.#state.speech.earlyReplyPlayback;
      if (mode === undefined) Object.assign(settings, this.#state.settings);
      const chunk = reply.next(settings, preference, Math.min(settings.speechTextLimit, modelLimit));
      if (chunk) mode = preference;
      return chunk;
    };
    const start = (chunk: EarlySpeechChunk) => {
      const requestId = this.#uuid();
      const buffer = new ElectronEarlyOutput(() => this.#audible(active));
      const output: SpeechPlayback = { active, playback: buffer, staged: true, pending: Promise.resolve(), nextSequence: 0 };
      this.#playbacks.set(requestId, output);
      let stopped = false, onStop!: () => void;
      const stopping = new Promise<void>((resolve, reject) => { onStop = resolve; output.onError = reject; });
      const receiving = this.#speech.speak({ requestId, provider: settings.speechProvider, endpoint: settings.speechEndpoint,
        model: settings.ttsModel, voice: settings.ttsVoice, speed: settings.ttsSpeed, text: chunk.text }).then(() => output.pending);
      const arrived = Promise.race([receiving, stopping]);
      // A staged transport can fail while the preceding speaker drains. Never promote its buffered PCM.
      let failed = false;
      void arrived.catch(() => { failed = true; });
      const close = (cancel: boolean) => {
        if (stopped) return;
        stopped = true; this.#playbacks.delete(requestId); buffer.cancel(); onStop();
        if (cancel) void this.#speech.cancel({ requestId }).catch(() => undefined);
      };
      return { chunk, buffer, arrived, close, stopping, stopped: () => stopped, failed: () => failed };
    };
    let current: ReturnType<typeof start> | undefined, staged: typeof current;
    let waitingDrain = false, wake: (() => void) | undefined;
    const cancelStaged = () => { staged?.close(true); staged = undefined; };
    const changed = () => {
      if (item.notification && current?.chunk.frontier &&
          !reply.matches(reply.sealedSection(item.notification)?.text ?? "", settings.cleanSpeechText, current.chunk.frontier)) {
        current.close(true); cancelStaged();
      }
      if (item.notification && staged?.chunk.frontier &&
          !reply.matches(reply.sealedSection(item.notification)?.text ?? "", settings.cleanSpeechText, staged.chunk.frontier)) cancelStaged();
      if (waitingDrain && !staged && current && !current.stopped()) {
        const chunk = next();
        if (chunk) { staged = start(chunk); this.#trace("early_prefetched"); }
      }
      wake?.();
    };
    const abort = () => { cancelStaged(); current?.close(true); wake?.(); };
    reply.changed = changed; reply.cancelLookahead = cancelStaged;
    active.abort.signal.addEventListener("abort", abort, { once: true });
    try {
      while (this.#current(active)) {
        if (!current) {
          const chunk = next();
          if (!chunk) {
            if (continuation || item.notification || reply.retired) break;
            const now = performance.now();
            const blocking = this.#queue.items.some(other => ["approval.requested", "input.requested"].includes(other.event));
            if (blocking) blockingSince ??= now; else blockingSince = undefined;
            const deadline = Math.min(reply.openedAt + 600_000, reply.lastSpanAt + 60_000, (blockingSince ?? Infinity) + 2_000);
            if (reply.yielded || deadline <= now || !this.#earlyEligible(reply)) break;
            if (this.#state.phase !== "waiting_for_reply_text") this.#trace("early_waiting");
            this.#state.phase = "waiting_for_reply_text"; this.#publish();
            let timer: ReturnType<typeof setTimeout> | undefined;
            await new Promise<void>(resolve => { wake = resolve; timer = setTimeout(resolve, deadline - now); });
            clearTimeout(timer); wake = undefined; continue;
          }
          current = start(chunk);
        }
        blockingSince = undefined;
        // The preceding physical request may have drained before promotion.
        // Supersession may only drain a request that itself reached the speaker.
        this.#state.phase = "synthesizing"; this.#publish();
        const sink = await this.#audio.createPlayback({ gain: settings.ttsGain / 100, signal: active.abort.signal });
        try {
          // A seal may arrive during the preceding drain or while this sink is opening.
          // Reuse private PCM only when it is the next authorized speech after the drained frontier.
          if (item.notification && !continuation && !current.stopped()) {
            const fresh = await validateSeal();
            this.#assertCurrent(active);
            const presentation = reply.presentationSettings(this.#state.settings);
            const nextPart = this.#sealedSpeechParts(item, presentation).find(hasVisibleText);
            if (!fresh || reply.retired || !this.#eligible(item) || presentation.audioMode !== "speak" ||
                (current.chunk.frontier && !reply.canPromoteBody(item.notification, presentation, this.#lastAudibleOwner)) ||
                !nextPart?.trimStart().startsWith(current.chunk.text.trim())) current.close(true);
          }
          if (current.failed()) await current.arrived;
          this.#assertCurrent(active);
          current.buffer.promote(sink);
        } catch (error) { sink.cancel(); throw error; }
        await current.arrived; this.#assertCurrent(active);
        if (!current.stopped()) {
          waitingDrain = true; changed();
          await Promise.race([current.buffer.finish(), current.stopping]);
          this.#assertCurrent(active);
          if (!current.stopped()) {
            if (current.chunk.frontier) reply.frontier = current.chunk.frontier;
            if (current.chunk.preambleEnd !== undefined) reply.preambleEnd = current.chunk.preambleEnd;
            this.#trace("playback_drained");
          }
          waitingDrain = false;
        }
        current.close(false); current = staged; staged = undefined;
        if (current) this.#trace("early_promoted");
      }
    } finally {
      active.abort.signal.removeEventListener("abort", abort);
      cancelStaged(); current?.close(true); reply.changed = undefined; reply.cancelLookahead = undefined;
    }
  }
  async retargetInterruption(_input: Parameters<NativeVoicePlugin["retargetInterruption"]>[0]): Promise<NativeVoiceState> {
    throw new Error("Voice interruption is only available on Android.");
  }
  async recordDuringPlayback(input: Parameters<NativeVoicePlugin["recordDuringPlayback"]>[0]): Promise<NativeVoiceState> {
    const old = this.#assertActive(input);
    if (!playbackPhases.has(this.#state.phase) || !this.#sessionReady() || !old.item?.threadId) throw new Error("This playback cannot start a recording.");
    if (input.desktopWidget && input.desktopWidget.expectedThreadId !== old.item.threadId)
      throw new Error("The speaking thread changed. Check the current widget.");
    if (old.firstUpdate) {
      if (input.desktopWidget) {
        // Record reply names the speaking thread, even after navigation during the update.
        old.nextDestination = undefined;
        old.speechOnly = true;
      }
      return this.skipCurrentPlayback(input);
    }
    const target = old.item.threadId, title = old.item.threadTitle;
    if (old.item?.early) old.item.early.suppressed = true;
    this.#closeItemFollowup(old.item);
    this.#cancelActive(); this.#clearControls(); this.#state.nextRecordingTarget = null;
    const active = this.#activate(target, title); this.#state.phase = "validating";
    active.speechOnly = !!input.desktopWidget;
    void this.#listen(active).catch(error => this.#fail(active, error));
    return this.#publish();
  }
  async skipCurrentPlayback(input: Parameters<NativeVoicePlugin["skipCurrentPlayback"]>[0]): Promise<NativeVoiceState> {
    const active = this.#assertActive(input);
    if (active.firstUpdate) {
      if (active.item?.early) active.item.early.suppressed = true;
      this.#resumeContinuous(active);
      return this.#publish();
    }
    if (!active.item || active.finalized) return this.#snapshot();
    if (active.item.early) active.item.early.suppressed = true;
    this.#closeItemFollowup(active.item);
    this.#cancelActive(); this.#scheduleDrain();
    return this.#publish();
  }
  async stopPlayback(input: Parameters<NativeVoicePlugin["stopPlayback"]>[0]): Promise<NativeVoiceState> {
    const active = this.#assertActive(input);
    if (active.firstUpdate) return this.stopCurrentInteraction(input);
    for (const item of [active.item, ...this.#queue.items]) {
      this.#closeItemFollowup(item);
      if (item?.early && !item.notification) item.early.suppressed = true;
    }
    this.#cancelActive(); this.#clearControls(); this.#discardQueuedReplies();
    this.#state.retainedVoiceTarget = null; this.#state.idleTargetRevision++; this.#rememberIdleTarget();
    return this.#publish();
  }
  async stopCurrentInteraction(input: Parameters<NativeVoicePlugin["stopCurrentInteraction"]>[0]): Promise<NativeVoiceState> {
    const active = this.#assertActive(input); this.#closeItemFollowup(active.item);
    if (active.item?.early) active.item.early.suppressed = true;
    this.#cancelActive(); this.#scheduleDrain(); return this.#publish();
  }
  #rememberDrained(id: string): void {
    const reply = this.#early.get(id); if (reply) { reply.detach(); this.#early.delete(id); }
    this.#drained.add(id); if (this.#drained.size > 4096) this.#drained.delete(this.#drained.values().next().value!);
  }
  #finish(active: ActiveInteraction): void {
    if (!this.#current(active)) return;
    this.#trace("interaction_finished"); this.#cancelActive(); this.#scheduleDrain(); this.#publish();
  }
  #fail(active: ActiveInteraction, error: unknown): void {
    if (!this.#current(active)) return;
    if (!active.directInputPending) this.#error(error instanceof Error && "code" in error && error.code === "input_submission_uncertain"
      ? "input_submission_uncertain" : "voice_interaction_failed", error);
    this.#finish(active);
  }
  #cancelActive(): boolean {
    const active = this.#active;
    if (!active) return false;
    const uncertainInput = !!active.directInputPending;
    if (active.directInputPending) {
      active.directInputPending = false;
      this.#error("input_submission_uncertain", new Error(uncertainInputMessage));
    }
    this.#active = undefined; active.abort.abort(); clearTimeout(active.limitTimer); active.recording?.cancel();
    if (active.item?.early && !active.item.notification) active.item.early.detach();
    else if (active.item) this.#rememberDrained(active.item.id);
    for (const [requestId, output] of this.#playbacks) if (output.active === active) {
      output.playback.cancel(); this.#playbacks.delete(requestId);
      void this.#speech.cancel({ requestId }).catch(() => undefined);
    }
    for (const [id, offer] of this.#offers) if (offer.active === active) { clearTimeout(offer.timer); this.#offers.delete(id); }
    this.#captureStopped = this.#audio.stopCapture().catch(() => undefined);
    void this.#speech.setAudioActive({ active: false }).catch(() => undefined);
    this.#state.phase = isSpeechMode(this.#state.settings.audioMode) ? "idle" : "off";
    return uncertainInput;
  }

  #clientState(): ClientState {
    const state = this.#snapshot();
    return { runtime: { foreground: state.foreground.visible, voiceReady: this.#sessionReady(),
      interactionActive: !!this.#active || state.realtime.phase !== "idle" },
      settings: { revision: state.settingsRevision, voice: clientVoiceSettingsSchema.parse({ audioMode: state.settings.audioMode,
        voiceThreadId: state.settings.voiceThreadId, pinDefaultVoiceThread: state.settings.pinDefaultVoiceThread,
        autoListen: state.settings.autoListen, onlyVoiceThread: state.settings.onlyVoiceThread,
        ignoreOtherDevices: state.settings.ignoreOtherDevices, followComposerMode: state.settings.followComposerMode }) } };
  }
  async #executeControl(command: ClientCommand): Promise<ClientActionResult> {
    const generation = this.#state.connectionGeneration;
    const result = (status: ClientActionResult["status"], reason?: string): ClientActionResult => ({ status, ...(reason ? { reason } : {}), state: this.#clientState() });
    if (command.expiresAt <= this.#now()) return result("noop", "expired");
    if (this.#state.settings.audioMode === "realtime" &&
        (command.action === "replay_turn" || command.action === "end_interaction" || command.action === "switch_thread" && command.listen)) {
      return result("noop", "voice_mode_realtime");
    }
    try {
      switch (command.action) {
        case "open_url": return result("noop", "open_url_unsupported");
        case "settings.get": return result("applied");
        case "settings.update": {
          if (!command.patch || command.expectedRevision === undefined) return result("failed", "invalid_settings_update");
          const patch: Partial<NativeVoiceSettings> = { ...command.patch };
          if (patch.voiceThreadId) patch.voiceThreadTitle = nativeThreadTitle((await this.#context(patch.voiceThreadId)).threadTitle);
          else if (patch.voiceThreadId === null) patch.voiceThreadTitle = null;
          await this.updateSettings({ expectedConnectionGeneration: generation, expectedRevision: command.expectedRevision, patch });
          return result("applied");
        }
        case "replay_turn":
          if (!command.threadId || !command.turnId || !command.assistantResult) return result("failed", "invalid_replay");
          await this.speakReply({ expectedConnectionGeneration: this.#state.connectionGeneration, threadId: command.threadId,
            turnId: command.turnId, threadTitle: command.threadTitle, variant: "phases", assistantResult: command.assistantResult });
          return result("accepted");
        case "end_interaction":
        case "switch_thread": {
          if (command.action === "switch_thread" && !command.threadId) return result("failed", "invalid_thread");
          const foreground = this.#snapshot().foreground.visible;
          if (command.action === "switch_thread" && !foreground && !command.listen) return result("noop", "client_in_background");
          this.#discardSourceControls(command.sourceThreadId, command.sourceTurnId);
          if (this.#controls.size >= 32) return result("failed", "client_busy");
          const timer = setTimeout(() => { this.#controls.delete(command.id); this.#scheduleDrain(); }, Math.max(0, command.expiresAt - this.#now()));
          this.#closeSummaryFollowup(command.sourceThreadId, command.sourceTurnId);
          this.#controls.set(command.id, { command, navigationRevision: this.#navigationRevision, voiceOnly: !foreground, timer });
          // A source summary already queued when its control arrives cannot outlive that control.
          const queuedBefore = this.#queue.items.length;
          for (let i = this.#queue.items.length - 1; i >= 0; i--) {
            if (isSourceSummary(this.#queue.items[i], command)) {
              this.#discardQueuedItem(this.#queue.items.splice(i, 1)[0]!);
              this.#queue.drop("client_action_superseded");
            }
          }
          if (queuedBefore !== this.#queue.items.length) this.#publish();
          return result("accepted", "after_turn_completion");
        }
        case "turn_cancelled": {
          const pending = this.#controls.get(command.id);
          if (!pending || pending.command.sourceThreadId !== command.sourceThreadId || pending.command.sourceTurnId !== command.sourceTurnId) return result("noop", "superseded");
          clearTimeout(pending.timer); this.#controls.delete(command.id); this.#scheduleDrain(); return result("applied");
        }
        case "turn_settled": {
          const pending = this.#controls.get(command.id);
          if (!pending || pending.command.sourceThreadId !== command.sourceThreadId || pending.command.sourceTurnId !== command.sourceTurnId) return result("noop", "superseded");
          pending.settled = command;
          if (playbackPhases.has(this.#state.phase) && isSourceSummary(this.#active?.item, pending.command)) {
            this.#cancelActive();
            this.#publish();
          }
          pending.command = { ...pending.command, expiresAt: command.expiresAt };
          clearTimeout(pending.timer);
          pending.timer = setTimeout(() => { this.#controls.delete(command.id); this.#scheduleDrain(); }, Math.max(0, command.expiresAt - this.#now()));
          this.#scheduleDrain(); return result("accepted", "after_reply_playback");
        }
      }
    } catch { return result("failed", "voice_action_unavailable"); }
  }
  #mayListen(notice: VoiceNotification, bodyDrained = false): boolean {
    const current = this.#state.settings;
    if (!notificationListens(notice, current)) return false;
    const { thread, turn, event } = notice.payload;
    // A setting changed during playback or arming cannot retroactively supply an audible final reply or summary.
    if (!bodyDrained) return event !== "turn.summary_published" && !readsThreadFinal(notice, current);
    return !!thread && !!turn && !this.#closedSummaryFollowups.has(JSON.stringify([thread.id, turn.id]));
  }
  #closeSummaryFollowup(threadId: string, turnId: string): void {
    this.#closedSummaryFollowups.add(JSON.stringify([threadId, turnId]));
    if (this.#closedSummaryFollowups.size > 4096) this.#closedSummaryFollowups.delete(this.#closedSummaryFollowups.keys().next().value!);
  }
  #closeItemFollowup(item: ElectronVoiceQueueItem | undefined): void {
    const turn = item?.notification?.payload.turn?.id ?? item?.early?.identity.turnId ?? item?.replay?.turnId;
    if (item?.threadId && turn) this.#closeSummaryFollowup(item.threadId, turn);
  }
  #discardSourceControls(threadId: string, turnId?: string): void {
    for (const [id, action] of this.#controls) if (action.command.sourceThreadId === threadId && (!turnId || action.command.sourceTurnId === turnId)) {
      clearTimeout(action.timer); this.#controls.delete(id);
    }
  }
  #clearControls(): void { for (const action of this.#controls.values()) clearTimeout(action.timer); this.#controls.clear(); }
  #applyControls(): boolean {
    for (const [id, action] of this.#controls) {
      if (!action.settled) continue;
      const reply = action.settled.replyEventId;
      if (reply && !this.#drained.has(reply) && (this.#queue.items.some(item => item.id === reply) ||
          this.#connection?.voiceStreamId && action.settled.replyStreamIds?.includes(this.#connection.voiceStreamId))) continue;
      clearTimeout(action.timer); this.#controls.delete(id);
      if (action.command.expiresAt <= this.#now()) continue;
      if (action.command.action === "end_interaction") continue;
      const navigate = !action.voiceOnly && action.navigationRevision === this.#navigationRevision && this.#snapshot().foreground.visible;
      if (navigate && this.#binding) this.#emit("openThread", { ...this.#binding, connectionGeneration: this.#state.connectionGeneration, threadId: action.command.threadId! });
      if (action.command.listen && this.#sessionReady()) {
        const active = this.#activate(action.command.threadId!, action.command.threadTitle ?? null);
        active.clientTarget = action.command.threadId!;
        this.#state.phase = "validating";
        void this.#listen(active).catch(error => this.#fail(active, error)); this.#publish(); return true;
      }
    }
    return false;
  }

  #unsupported(): never { throw new Error("Saved recording recovery is not supported by desktop voice. Recordings exist only during the current interaction."); }
  async retryRecordingRecognition(_input: Parameters<NativeVoicePlugin["retryRecordingRecognition"]>[0]): Promise<NativeVoiceState> { return this.#unsupported(); }
  async sendRecoveredRecording(_input: Parameters<NativeVoicePlugin["sendRecoveredRecording"]>[0]): Promise<NativeVoiceState> { return this.#unsupported(); }
  async readRecognizedRecordingText(_input: Parameters<NativeVoicePlugin["readRecognizedRecordingText"]>[0]): Promise<never> { return this.#unsupported(); }
  async copyRecognizedRecordingText(_input: Parameters<NativeVoicePlugin["copyRecognizedRecordingText"]>[0]): Promise<NativeVoiceState> { return this.#unsupported(); }
  async discardRecording(_input: Parameters<NativeVoicePlugin["discardRecording"]>[0]): Promise<NativeVoiceState> { return this.#unsupported(); }
  async resumeInput(_input: Parameters<NativeVoicePlugin["resumeInput"]>[0]): Promise<NativeVoiceState> { return this.#unsupported(); }
  async discardInput(_input: Parameters<NativeVoicePlugin["discardInput"]>[0]): Promise<NativeVoiceState> { return this.#unsupported(); }
}

export function createElectronVoice(): NativeVoicePlugin { return new ElectronVoiceRuntime(); }
